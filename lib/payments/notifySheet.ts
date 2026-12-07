/**
 * Tells Make that an order has been confirmed as paid, so Make can mark the
 * order's row in the Google Sheet, with the order's invoice as a PDF. Server
 * only.
 *
 * One POST per settled order, sent from `settleOrderPaid`: the owner's email
 * button and a matching bank SMS both end there, and nothing else does. An SMS
 * that is only linked to an order the owner confirmed earlier, one parked for
 * the owner and one left for review settle nothing, and an order that was
 * already settled is not settled a second time, so none of them send anything.
 * A test order (the checkbox, or "اختبار" in the name or the notes) and an
 * excluded item send nothing either.
 *
 * Settings, read when the order is settled (nothing is sent without both):
 *   MAKE_SHEET_WEBHOOK_URL   the Make webhook; it must be an https URL
 *   MAKE_SHEET_TOKEN         sent as "sheet_token" so Make knows the call is ours
 *
 * The invoice (`invoicePdf.ts`) is made first, then sent in the same POST as
 * "invoice_pdf_base64" and "invoice_filename". If it cannot be made in time the
 * POST goes without those two fields: the sheet update never waits on a PDF.
 *
 * The notice never holds anything up and never fails the settle or the answer:
 *   - it starts once the response has gone out (Next's `after`, which keeps a
 *     serverless function alive until the work is done; outside a request, in
 *     a script or a test, it simply starts);
 *   - the PDF gets `PDF_TIMEOUT_MS`; the POST makes one attempt and gives up
 *     after `SHEET_TIMEOUT_MS`;
 *   - nothing here throws. A failure is logged with `logRouteError` (the error
 *     kind only, never the URL, the token, the order, the client or the PDF)
 *     and is not retried. The order is paid in Notion either way, and Make's
 *     update is idempotent.
 */

import { after } from "next/server";

import {
    type OrderRecord,
    PAYMENT_STATUS,
    SMS_PAYMENT_SOURCE,
    isTestOrder,
} from "../notion/registry";
import { isExcludedItem } from "../orders/catalog";
import { envValue } from "../server/env";
import { logRouteError } from "../server/logError";
import {
    type InvoicePdfFields,
    type InvoicePdfInput,
    makeInvoicePdf,
} from "./invoicePdf";

/** How long Make gets to answer before the attempt is given up. */
export const SHEET_TIMEOUT_MS = 8_000;

const LOG_SCOPE = "settle:sheet-webhook";

/** The JSON Make receives. */
export type SheetPayload = {
    order_type: "payment_confirmed";
    /** The order number. */
    order_id: string;
    payment_status: typeof PAYMENT_STATUS.paid;
    /** When the payment was confirmed: ISO 8601, UTC. */
    confirmed_at: string;
    /** "sms" for a bank SMS, "manual" for the owner's button. */
    source: "manual" | "sms";
    sheet_token: string;
} & (
    | InvoicePdfFields
    // No PDF: neither field is there, not even empty.
    | { invoice_pdf_base64?: undefined; invoice_filename?: undefined }
);

/** Makes the one POST. Throws on any failure; the caller logs it. */
export type SheetSender = (url: string, payload: SheetPayload) => Promise<void>;

/** A non-2xx answer from Make; the status is the code, so a log shows "HTTP_500". */
export class SheetWebhookError extends Error {
    readonly code: string;

    constructor(status: number) {
        super(`Make answered with status ${status}`);
        this.name = "SheetWebhookError";
        this.code = `HTTP_${status}`;
    }
}

let override: SheetSender | null = null;

/** Replaces the sender (a fake in tests). Pass null to restore it. */
export function setSheetSenderForTests(sender: SheetSender | null): void {
    override = sender;
}

/**
 * The real sender: one POST of `payload` as JSON, given up after `timeoutMs`.
 * Redirects are not followed, because the body carries the token. Throws when
 * the request fails, times out (a "TimeoutError") or Make does not answer 2xx.
 * `options` exist for tests only.
 */
export async function postToMake(
    url: string,
    payload: SheetPayload,
    options: { fetchImpl?: typeof fetch; timeoutMs?: number } = {}
): Promise<void> {
    const { fetchImpl = fetch, timeoutMs = SHEET_TIMEOUT_MS } = options;

    const response = await fetchImpl(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
    });
    // Only the status matters; closing the body lets the connection go.
    await response.body?.cancel().catch(() => undefined);
    if (!response.ok) throw new SheetWebhookError(response.status);
}

/** What the order's settling tells Make about. */
export type SheetNotice = {
    /** The order as it was read once its turn came, before it was marked paid. */
    order: OrderRecord;
    /** "مصدر تأكيد الدفع": the bank SMS source, or else the owner's button. */
    paymentSource: string;
    /** The time written to "وقت تأكيد الدفع". */
    confirmedAt: Date;
    /** The order's prefilled invoice link, the one written to "رابط الفاتورة". */
    invoiceUrl: string;
};

type SheetJob = {
    url: string;
    payload: SheetPayload;
    /** What the invoice PDF is made from. */
    invoice: InvoicePdfInput;
};

/** The webhook URL when it is set and is an https URL, else null. */
function webhookUrl(): string | null {
    const raw = envValue("MAKE_SHEET_WEBHOOK_URL");
    if (!raw) return null;
    try {
        return new URL(raw).protocol === "https:" ? raw : null;
    } catch {
        return null;
    }
}

/** What to send for this order, or null when it sends nothing. */
function prepare(notice: SheetNotice): SheetJob | null {
    const url = webhookUrl();
    const token = envValue("MAKE_SHEET_TOKEN");
    if (!url || !token) return null;

    const { order } = notice;
    if (
        order.test ||
        isTestOrder(order.customerName, order.notes) ||
        isExcludedItem(order.itemId)
    ) {
        return null;
    }

    return {
        url,
        payload: {
            order_type: "payment_confirmed",
            order_id: order.orderNumber,
            payment_status: PAYMENT_STATUS.paid,
            confirmed_at: notice.confirmedAt.toISOString(),
            source:
                notice.paymentSource === SMS_PAYMENT_SOURCE ? "sms" : "manual",
            sheet_token: token,
        },
        invoice: {
            invoiceUrl: notice.invoiceUrl,
            orderNumber: order.orderNumber,
            customerName: order.customerName,
            now: notice.confirmedAt,
        },
    };
}

async function deliver({ url, payload, invoice }: SheetJob): Promise<void> {
    try {
        // Never throws: without a PDF the notice goes without it.
        const pdf = await makeInvoicePdf(invoice);
        await (override ?? postToMake)(
            url,
            pdf ? { ...payload, ...pdf } : payload
        );
    } catch (error) {
        logRouteError(LOG_SCOPE, error);
    }
}

/** Runs `task` after the response, or at once when there is no request to wait for. */
function runAfterResponse(task: () => Promise<void>): void {
    try {
        after(task);
    } catch {
        void task();
    }
}

/**
 * Tells Make that the order is paid, when that is to be done (see the top of
 * this file). Returns at once and never throws.
 */
export function notifySheetOfPayment(notice: SheetNotice): void {
    try {
        const job = prepare(notice);
        if (job) runAfterResponse(() => deliver(job));
    } catch (error) {
        logRouteError(LOG_SCOPE, error);
    }
}
