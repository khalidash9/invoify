import { NextResponse } from "next/server";

import { envValue, runExclusive } from "@/lib/notion/client";
import {
    PAYMENT_STATUS,
    SMS_PAYMENT_SOURCE,
    type OrderRecord,
    attachSmsEvidence,
    findAdoptableOrdersForAmount,
    findOpenOrdersForAmount,
    findOrderByPaymentRef,
    findOrderBySmsEvidence,
    markOrderAwaitingOwner,
} from "@/lib/notion/registry";
import { notifyOwnerOfTransfer } from "@/lib/payments/notifyTransferReview";
import {
    type SettleDetails,
    fileInvoice,
    settleOrderPaid,
} from "@/lib/payments/settle";
import type { TransferReviewReason } from "@/lib/payments/transferReviewEmail";
import { namesMatch, namesMatchStrict } from "@/lib/rajhi/names";
import {
    autoConfirmMaxHalalas,
    buildAuditNote,
    smsRef,
    storeAccountLast4,
} from "@/lib/rajhi/flow";
import {
    type SmsAnalysis,
    analyzeRajhiSms,
    isAllowedHalalas,
    normalizeSmsText,
    parseAllowedHalalas,
} from "@/lib/rajhi/parseSms";
import { readLimitedJson } from "@/lib/server/limitedJson";
import { logRouteError } from "@/lib/server/logError";
import { secretsMatch } from "@/lib/server/secretAuth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
// The notice to Make (with the invoice PDF made first) runs after the answer
// but inside this limit; same as the PDF route's.
export const maxDuration = 60;

/** A bank SMS is a few hundred bytes. */
const MAX_BODY_BYTES = 8 * 1024;
const MAX_TEXT_LENGTH = 4000;
const MAX_REMITTER_LENGTH = 120;

const json = (body: Record<string, unknown>, status = 200) =>
    NextResponse.json(body, { status });

type Incoming = Extract<SmsAnalysis, { kind: "incoming" }>;

type Transfer = {
    analysis: Incoming;
    normalizedText: string;
    ref: string;
    /**
     * The name read from the SMS, else the optional `sender` of the request. It
     * goes into the audit notes only: matching uses the SMS's own name.
     */
    remitter: string | null;
};

/**
 * Turns the bank's "money received" SMS, forwarded by the owner's phone, into
 * an invoice link.
 *
 * Anyone can text a forged message to that phone, and a transfer can belong to
 * someone other than the person whose order has the same price, so the
 * matching is deliberately cautious:
 *   - only the real Al Rajhi formats are read; anything else is ignored or
 *     reported as unparsed, never guessed at;
 *   - the amount must be one of the catalogue prices;
 *   - an invoice is issued on its own only when ALL of these hold: the amount
 *     is no more than AUTO_CONFIRM_MAX_AMOUNT, the SMS names the sender (a name,
 *     not an account number), and EXACTLY ONE open order has that amount and a
 *     customer name that strictly matches the sender (at least two shared name
 *     words, see `namesMatchStrict`);
 *   - an SMS that matches no open order but exactly one order the owner already
 *     confirmed by hand in the last 72 hours (same amount, strict name match,
 *     no bank SMS attached yet) is linked to that order as evidence: a note is
 *     added, no invoice is issued and no other order is touched;
 *   - everything else (no name, no match, several matches, an open order and a
 *     hand-confirmed one both matching) is left for the owner: nothing is
 *     issued, and the owner is emailed the amount, the sender, the SMS time and
 *     the open orders of that amount, each with its own confirm button. A single
 *     strict match above the maximum amount is also marked "بانتظار تأكيد
 *     المالك" on the order itself.
 *
 * Idempotency: an SMS has a reference, "SMS-" plus the first 16 hex digits of
 * the SHA-256 of its normalised text. It is stored on the order the SMS settles
 * or parks, or inside the notes of the order it is linked to; the same SMS
 * again finds it and changes nothing. An SMS left for the owner with nothing
 * written is covered by the review page that goes with its email (one email
 * per SMS).
 *
 * Notion has no transactions. Two identical SMS arriving at the same moment
 * could both pass the reference check before either has written it. Requests
 * to the same instance are serialised on the reference (see `runExclusive`),
 * which covers the usual double delivery; across instances the risk is
 * accepted, and the reference check keeps it small.
 */
export async function POST(request: Request) {
    const expected = envValue("WEBHOOK_SECRET");
    if (!expected) return json({ success: false, error: "unavailable" }, 503);

    const last4 = storeAccountLast4();
    if (!last4) return json({ success: false, error: "unavailable" }, 503);

    const body = await readLimitedJson(request, {
        maxBytes: MAX_BODY_BYTES,
        lenient: true,
    });
    if (!body.ok) return body.response;
    if (
        typeof body.value !== "object" ||
        body.value === null ||
        Array.isArray(body.value)
    ) {
        return json({ success: false, error: "invalid_payload" }, 400);
    }
    const payload = body.value as Record<string, unknown>;

    // The secret may come in the header or in the body; either one is enough.
    const authorized =
        secretsMatch(request.headers.get("x-webhook-secret"), expected) ||
        secretsMatch(payload.secret, expected);
    if (!authorized)
        return json({ success: false, error: "unauthorized" }, 401);

    const text = payload.text;
    if (
        typeof text !== "string" ||
        text.trim() === "" ||
        text.length > MAX_TEXT_LENGTH
    ) {
        return json({ success: false, error: "invalid_payload" }, 400);
    }
    const requestSender =
        typeof payload.sender === "string" && payload.sender.trim()
            ? payload.sender.trim().slice(0, MAX_REMITTER_LENGTH)
            : null;

    try {
        const normalizedText = normalizeSmsText(text);
        const analysis = analyzeRajhiSms(normalizedText, last4);

        if (analysis.kind === "ignored") {
            return json({
                success: false,
                ignored: true,
                reason: `Not an incoming transfer to account ${last4}`,
            });
        }
        if (analysis.kind === "unparsed") {
            return json({ success: false, reason: "unparsed" });
        }

        const allowed = parseAllowedHalalas(envValue("ALLOWED_AMOUNTS"));
        if (!isAllowedHalalas(analysis.amountHalalas, allowed)) {
            return json({
                success: false,
                ignored: true,
                reason: "Amount does not match any allowed product or service price",
            });
        }

        const ref = smsRef(normalizedText);
        const transfer: Transfer = {
            analysis,
            normalizedText,
            ref,
            remitter: analysis.senderName ?? requestSender,
        };
        return await runExclusive(`sms:${ref}`, () => settle(transfer));
    } catch (error) {
        logRouteError("rajhi-webhook", error);
        return json({ success: false, error: "internal" }, 500);
    }
}

async function settle(transfer: Transfer) {
    const { analysis, ref } = transfer;

    const already = await findOrderByPaymentRef(ref);
    if (already) return alreadyProcessed(already, transfer);

    // An earlier delivery of this SMS was linked to an order the owner had
    // confirmed by hand (see `adopt`): nothing more to do.
    const linked = await findOrderBySmsEvidence(ref);
    if (linked) {
        return json({
            success: true,
            alreadyProcessed: true,
            adopted: true,
            orderNumber: linked.orderNumber,
        });
    }

    const amountSar = analysis.amountHalalas / 100;
    const open = await findOpenOrdersForAmount(amountSar);

    // Only the name the SMS itself carries counts. The request's own `sender`
    // is the bank's sender id, never a person.
    const name = analysis.senderName;
    const matching = name
        ? open.filter((order) => namesMatchStrict(order.customerName, name))
        : [];
    // Only looked up when it can change the outcome: with two matching open
    // orders the SMS is left for the owner either way.
    const adoptable =
        name && matching.length <= 1
            ? (
                  await findAdoptableOrdersForAmount(amountSar, new Date())
              ).filter((order) => namesMatchStrict(order.customerName, name))
            : [];

    if (name && matching.length === 1 && adoptable.length === 0) {
        return settleOpenOrder(transfer, matching[0], open);
    }

    let reason: LeftReason = "no_match";
    if (!name) {
        reason = "no_name";
    } else if (matching.length === 0 && adoptable.length === 1) {
        const linkedTo = await adopt(transfer, adoptable[0]);
        if (linkedTo) return linkedTo;
    } else if (matching.length >= 1 && adoptable.length >= 1) {
        reason = "manual_also";
    } else if (matching.length + adoptable.length >= 2) {
        reason = "several";
    }

    return leaveForOwner(transfer, open, reason);
}

/** Why an SMS is left for the owner with nothing written (the amount cap parks an order instead). */
type LeftReason = Exclude<TransferReviewReason, "above_max">;

/** What the reply says for each of those reasons. */
const REASON_TEXT: Record<LeftReason, string> = {
    no_name: "The SMS has no sender name",
    no_match: "No open order matches both the amount and the sender name",
    several: "More than one order matches the amount and the sender name",
    manual_also:
        "An order confirmed by hand also matches the amount and the sender name",
};

/** The orders whose customer name loosely matches the sender's (the ranking, never a selection). */
function likelyOrders(
    orders: OrderRecord[],
    name: string | null
): OrderRecord[] {
    return name
        ? orders.filter((order) => namesMatch(order.customerName, name))
        : [];
}

/** Open orders with the likeliest matches for the sender's name first. */
function rankByName(orders: OrderRecord[], name: string | null): OrderRecord[] {
    const likely = likelyOrders(orders, name);
    return [...likely, ...orders.filter((order) => !likely.includes(order))];
}

/**
 * Leaves the SMS for the owner: nothing is written to any order, the owner is
 * emailed (once per SMS) and the reply says what to review. The name only
 * points the owner at the likeliest orders; it never picks one here.
 */
async function leaveForOwner(
    transfer: Transfer,
    open: OrderRecord[],
    reason: LeftReason
) {
    const { analysis, ref } = transfer;

    const emailSent = await notifyOwnerOfTransfer({
        ref,
        amountHalalas: analysis.amountHalalas,
        senderName: analysis.senderName,
        transferTime: analysis.transferTime,
        reason,
        candidates: rankByName(open, analysis.senderName),
    });

    const likely = likelyOrders(open, analysis.senderName).map(
        (order) => order.orderNumber
    );
    return json({
        success: false,
        needsOwnerReview: true,
        reason:
            reason === "no_match" && open.length === 0
                ? "No matching open order found in Notion"
                : REASON_TEXT[reason],
        candidates: open.map((order) => order.orderNumber),
        ...(likely.length > 0 ? { likelyOrderNumbers: likely } : {}),
        emailSent,
    });
}

/**
 * Links the SMS to an order the owner confirmed by hand: a note is added and
 * nothing else changes (no invoice, no other order). Null when the order took
 * a bank SMS in the meantime, and the SMS is left for the owner instead.
 */
async function adopt(transfer: Transfer, order: OrderRecord) {
    const result = await attachSmsEvidence({
        order,
        auditNote: auditNote(
            transfer,
            "تم ربط الرسالة بطلب أكّده المالك يدوياً (بدون إصدار فاتورة جديدة)"
        ),
    });
    if (result === "taken") return null;
    return json({
        success: true,
        adopted: true,
        orderNumber: order.orderNumber,
    });
}

/**
 * The one order with this amount and a strictly matching name: parked for the
 * owner when the amount is above the automatic maximum, settled otherwise.
 * `open` is every open order of the amount, for the owner's email.
 */
async function settleOpenOrder(
    transfer: Transfer,
    order: OrderRecord,
    open: OrderRecord[]
) {
    const { analysis, ref } = transfer;

    if (analysis.amountHalalas > autoConfirmMaxHalalas()) {
        await markOrderAwaitingOwner({
            order,
            ref,
            auditNote: auditNote(transfer, "بانتظار تأكيد المالك"),
        });
        const emailSent = await notifyOwnerOfTransfer({
            ref,
            amountHalalas: analysis.amountHalalas,
            senderName: analysis.senderName,
            transferTime: analysis.transferTime,
            reason: "above_max",
            candidates: rankByName(open, analysis.senderName),
        });
        return json({
            success: true,
            needsOwnerReview: true,
            orderNumber: order.orderNumber,
            emailSent,
        });
    }

    // Shared with the owner's email button: sets the invoice link, the proof
    // reference and source, the confirmation time and حالة الدفع "مدفوع ومؤكد",
    // then files the invoice and refreshes the client.
    const settled = await settleOrderPaid(
        order,
        SMS_PAYMENT_SOURCE,
        ref,
        details(transfer, "تم إصدار رابط الفاتورة")
    );

    if (settled.status === "already") {
        // Another request settled this order between our lookup and our turn.
        return json({
            success: true,
            alreadyProcessed: true,
            orderNumber: order.orderNumber,
            invoiceUrl: settled.invoiceUrl,
        });
    }

    return json({
        success: true,
        orderNumber: order.orderNumber,
        clientName: settled.clientName,
        amount: analysis.amountHalalas / 100,
        invoiceUrl: settled.invoiceUrl,
        archivePath: settled.archivePath,
    });
}

/** The reply for an SMS that has been settled before. */
async function alreadyProcessed(order: OrderRecord, transfer: Transfer) {
    if (order.paymentStatus === PAYMENT_STATUS.awaitingOwner) {
        return json({
            success: true,
            alreadyProcessed: true,
            needsOwnerReview: true,
            orderNumber: order.orderNumber,
        });
    }

    // A first run may have stopped after writing the order and before filing
    // it. Filing is find-or-create, so repeating it is safe and completes the
    // archive; a failure here must not turn the reply into an error.
    if (order.invoiceUrl) {
        try {
            const confirmedAt = order.paymentConfirmedAt
                ? new Date(order.paymentConfirmedAt)
                : new Date();
            await fileInvoice(
                order,
                order.invoiceUrl,
                confirmedAt,
                SMS_PAYMENT_SOURCE,
                details(transfer, "")
            );
        } catch (error) {
            logRouteError("rajhi-webhook:archive-repair", error);
        }
    }

    return json({
        success: true,
        alreadyProcessed: true,
        orderNumber: order.orderNumber,
        invoiceUrl: order.invoiceUrl,
    });
}

/** What the SMS tells about the payment, as the shared settle code takes it. */
function details(transfer: Transfer, outcome: string): SettleDetails {
    return {
        amountHalalas: transfer.analysis.amountHalalas,
        remitter: transfer.remitter,
        transferTime: transfer.analysis.transferTime,
        evidenceText: transfer.normalizedText,
        outcome,
    };
}

function auditNote(transfer: Transfer, outcome: string): string {
    return buildAuditNote({
        source: SMS_PAYMENT_SOURCE,
        ref: transfer.ref,
        ...details(transfer, outcome),
    });
}
