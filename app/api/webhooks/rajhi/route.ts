import { NextResponse } from "next/server";

import { envValue, runExclusive } from "@/lib/notion/client";
import {
    PAYMENT_STATUS,
    SMS_PAYMENT_SOURCE,
    type OrderRecord,
    findOpenOrdersForAmount,
    findOrderByPaymentRef,
    markOrderAwaitingOwner,
} from "@/lib/notion/registry";
import {
    type SettleDetails,
    fileInvoice,
    settleOrderPaid,
} from "@/lib/payments/settle";
import { namesMatch } from "@/lib/rajhi/names";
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
    /** The name read from the SMS, else the optional `sender` of the request. */
    remitter: string | null;
};

/**
 * Turns the bank's "money received" SMS, forwarded by the owner's phone, into
 * an invoice link.
 *
 * Anyone can text a forged message to that phone, so the matching is
 * deliberately cautious:
 *   - only the real Al Rajhi formats are read; anything else is ignored or
 *     reported as unparsed, never guessed at;
 *   - the amount must be one of the catalogue prices;
 *   - an invoice is issued on its own only when EXACTLY ONE open order has
 *     that amount, and the amount is no more than AUTO_CONFIRM_MAX_AMOUNT;
 *   - otherwise nothing is issued and the owner is told what to review.
 * The remitter's name (often empty or cut short) never selects an order.
 *
 * Idempotency: every SMS has a reference, "SMS-" plus the first 16 hex digits
 * of the SHA-256 of its normalised text, stored on the order it settles. The
 * same SMS again finds that reference and changes nothing.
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

    const candidates = await findOpenOrdersForAmount(
        analysis.amountHalalas / 100
    );

    if (candidates.length !== 1) {
        // Nothing is written. The remitter's name only points the owner at the
        // likeliest orders; it never picks one.
        const likely = transfer.remitter
            ? candidates
                  .filter((order) =>
                      namesMatch(order.customerName, transfer.remitter)
                  )
                  .map((order) => order.orderNumber)
            : [];
        return json({
            success: false,
            needsOwnerReview: true,
            reason:
                candidates.length === 0
                    ? "No matching open order found in Notion"
                    : "More than one open order matches the amount",
            candidates: candidates.map((order) => order.orderNumber),
            ...(likely.length > 0 ? { likelyOrderNumbers: likely } : {}),
        });
    }

    const order = candidates[0];

    if (analysis.amountHalalas > autoConfirmMaxHalalas()) {
        await markOrderAwaitingOwner({
            order,
            ref,
            auditNote: auditNote(transfer, "بانتظار تأكيد المالك"),
        });
        return json({
            success: true,
            needsOwnerReview: true,
            orderNumber: order.orderNumber,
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
