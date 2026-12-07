/**
 * Settling a paid order, shared by the bank-SMS webhook and the owner's
 * "payment received" button, so both end in exactly the same state:
 *
 *   - the invoice is filed in the archive and the client's last contact is
 *     refreshed;
 *   - the order page gets رابط الفاتورة, مرجع إثبات الدفع, مصدر تأكيد الدفع,
 *     وقت تأكيد الدفع, حالة الدفع "مدفوع ومؤكد" and an audit note;
 *   - once that is written, Make is told, without waiting for it, so it can
 *     mark the order's row in the Google Sheet, with the invoice as a PDF (see
 *     `notifySheet.ts`).
 *
 * Server only.
 */

import { archiveInvoice } from "../notion/archive";
import { runExclusive } from "../notion/client";
import {
    type OrderRecord,
    findOrderByNumber,
    markOrderPaid,
    upsertClient,
} from "../notion/registry";
import { amountParam, buildAuditNote, buildInvoiceUrl } from "../rajhi/flow";
import { notifySheetOfPayment } from "./notifySheet";

const NO_NAME = "عميل";

/** What is known about the payment; the SMS fields are null for a manual one. */
export type SettleDetails = {
    amountHalalas: number;
    remitter: string | null;
    transferTime: Date | null;
    /** The normalised SMS text, kept as evidence. */
    evidenceText: string | null;
    /** What the audit note says was done, e.g. "تم إصدار رابط الفاتورة". */
    outcome: string;
};

export type SettleResult =
    | {
          status: "settled";
          invoiceUrl: string;
          archivePath: string;
          clientName: string;
      }
    | { status: "already"; invoiceUrl: string; order: OrderRecord };

/** The invoice link for an order, built from what the order page says. */
export function invoiceUrlFor(
    order: OrderRecord,
    amountHalalas: number
): string {
    return buildInvoiceUrl({
        orderNumber: order.orderNumber,
        name: order.customerName,
        phone: order.phone,
        email: order.email,
        city: order.city,
        item: order.itemName,
        amountHalalas,
    });
}

/**
 * Files an invoice in the archive and refreshes the client. Find-or-create all
 * the way down, so running it again changes nothing. Returns the archive path.
 */
export async function fileInvoice(
    order: OrderRecord,
    invoiceUrl: string,
    date: Date,
    source: string,
    details: SettleDetails
): Promise<string> {
    const filed = await archiveInvoice({
        date,
        orderNumber: order.orderNumber,
        clientName: order.customerName || NO_NAME,
        amountText: amountParam(details.amountHalalas),
        itemName: order.itemName,
        remitter: details.remitter,
        transferTime: details.transferTime,
        invoiceUrl,
        sourceLabel: source,
        evidenceText: details.evidenceText,
    });

    await upsertClient({
        name: order.customerName,
        phone: order.phone,
        email: order.email,
        service: order.itemName,
        contactAt: date.toISOString(),
    });

    return filed.path;
}

/**
 * Settles one order as paid. `source` is the "مصدر تأكيد الدفع" text and `ref`
 * the "مرجع إثبات الدفع" value ("SMS-..." or "MANUAL-<order id>").
 *
 * Calls for one order run one at a time, and the order is read again once its
 * turn comes: if it already has an invoice link, whoever got there first has
 * settled it and nothing is written ("already").
 */
export async function settleOrderPaid(
    order: OrderRecord,
    source: string,
    ref: string,
    details: SettleDetails,
    now: Date = new Date()
): Promise<SettleResult> {
    return runExclusive(`settle:${order.orderNumber}`, async () => {
        const current = await findOrderByNumber(order.orderNumber);
        if (!current) throw new Error("order no longer exists");
        if (current.invoiceUrl) {
            return {
                status: "already",
                invoiceUrl: current.invoiceUrl,
                order: current,
            } as const;
        }

        const invoiceUrl = invoiceUrlFor(current, details.amountHalalas);

        // The archive and the client come first and the order's own update
        // last. The invoice link on the order is what marks it as settled, so
        // if anything fails before it the order is still open and the very
        // same request can simply be repeated: filing is find-or-create.
        const archivePath = await fileInvoice(
            current,
            invoiceUrl,
            now,
            source,
            details
        );
        await markOrderPaid({
            order: current,
            invoiceUrl,
            ref,
            paymentSource: source,
            confirmedAt: now,
            auditNote: buildAuditNote({
                source,
                ref,
                amountHalalas: details.amountHalalas,
                remitter: details.remitter,
                transferTime: details.transferTime,
                evidenceText: details.evidenceText,
                outcome: details.outcome,
            }),
        });

        // Only here, once the order is written: an order that was already
        // settled, or whose settling failed above, tells Make nothing. Not
        // awaited and never throws, so it cannot hold up or fail the settle.
        notifySheetOfPayment({
            order: current,
            paymentSource: source,
            confirmedAt: now,
            invoiceUrl,
        });

        return {
            status: "settled",
            invoiceUrl,
            archivePath,
            clientName: current.customerName || NO_NAME,
        } as const;
    });
}
