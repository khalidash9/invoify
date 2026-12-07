/**
 * The invoice of a settled order as a PDF, to go with the "payment confirmed"
 * notice to Make (see `notifySheet.ts`). Server only.
 *
 * It is the same PDF the invoice page makes. The renderer is the one behind
 * /api/invoice/generate (`renderInvoicePdf`, in Arabic), and the body it gets is
 * what the order's invoice link fills in on the page: the link is read by the
 * page's own pre-fill code (`lib/urlPrefill`) and applied to the page's own
 * defaults (FORM_DEFAULT_VALUES), so the two cannot drift apart.
 *
 * Two things differ from a request to the route, on purpose:
 *   - The body is not held to InvoiceSchema. The route holds a stranger's input
 *     to the form's rules (a city, an email of at most 30 characters, ...); an
 *     order has what the customer typed on the website, which often has no city
 *     and sometimes a longer email, and an invoice without a city is better
 *     than none. What the schema would have done to the body (the date as
 *     text, numbers as numbers) is done here, and test-payment-confirm.ts
 *     checks that the two agree.
 *   - A failure is thrown, never answered or logged here: the caller logs its
 *     kind (never the order) and sends the notice without the PDF.
 */

import type { InvoiceType } from "@/types";

import { riyadhParts } from "../notion/archive";
import { invoiceBaseUrl } from "../rajhi/flow";
import { logRouteError } from "../server/logError";
import { applyPrefill, prefillFromQuery } from "../urlPrefill";
import { DATE_OPTIONS, FORM_DEFAULT_VALUES } from "../variables";

/** The invoice is printed in Arabic, like the link that opens it ("/ar"). */
const PDF_LOCALE = "ar";

/** How long the PDF gets before the notice goes without it. */
export const PDF_TIMEOUT_MS = 25_000;

/**
 * The most a PDF may be, in bytes, to be sent. As Base64 it grows by a third,
 * and Make's webhook takes 5 MB, so a larger one would lose the whole notice,
 * the sheet update with it; it is left out instead. A real invoice is a few
 * hundred kilobytes.
 */
export const MAX_PDF_BYTES = 3_000_000;

/** What an order without a name is called, as on its archive page. */
const NO_CLIENT_NAME = "عميل";

/** The client's name is cut to this many characters in the file name. */
const MAX_NAME_CHARS = 60;

const LOG_SCOPE = "settle:invoice-pdf";

/** Why there is no PDF; `code` is what a log shows. */
export class InvoicePdfError extends Error {
    readonly code: string;

    constructor(code: "TIMEOUT" | "TOO_LARGE" | "NOT_PDF") {
        super(`No invoice PDF: ${code}`);
        this.name = "InvoicePdfError";
        this.code = code;
    }
}

/** Makes the PDF of an invoice body. Throws on any failure. */
export type InvoicePdfRenderer = (
    body: InvoiceType,
    locale: string,
    origin: string
) => Promise<Uint8Array>;

let override: InvoicePdfRenderer | null = null;

/** Replaces the renderer (a fake in tests, which must never start Chromium). Pass null to restore it. */
export function setInvoicePdfRendererForTests(
    renderer: InvoicePdfRenderer | null
): void {
    override = renderer;
}

async function render(
    body: InvoiceType,
    locale: string,
    origin: string
): Promise<Uint8Array> {
    if (override) return override(body, locale, origin);
    // Loaded when the first PDF is wanted, not with the routes that settle
    // orders: the renderer brings React's server renderer and Chromium along.
    const { renderInvoicePdf } = await import(
        "@/services/invoice/server/generatePdfService"
    );
    return (await renderInvoicePdf(body, locale, origin)).pdf;
}

const pad = (n: number) => String(n).padStart(2, "0");

/**
 * The invoice the order's link fills in. `invoiceUrl` is the link
 * `settleOrderPaid` made; `now` is when the payment was confirmed, which dates
 * the invoice (the day it is in Riyadh, whatever the server's clock says).
 */
export function invoiceBodyFromLink(
    invoiceUrl: string,
    now: Date
): InvoiceType {
    const params = new URL(invoiceUrl).searchParams;
    const day = riyadhParts(now);
    params.set("date", `${day.year}-${pad(day.month)}-${pad(day.day)}`);

    const patch = prefillFromQuery(params.toString(), now);
    if (!patch) throw new Error("the invoice link carries nothing to fill in");

    const filled = applyPrefill(
        FORM_DEFAULT_VALUES as unknown as InvoiceType,
        patch
    );
    // The totals the page works out as the items change (one line, no charges).
    const total = patch.amount ?? 0;

    return {
        ...filled,
        details: {
            ...filled.details,
            // The schema turns the form's Date into this text.
            invoiceDate: patch.invoiceDate.toLocaleDateString(
                "en-US",
                DATE_OPTIONS
            ),
            // Not asked for or printed any more; the schema drops an empty one.
            dueDate: undefined,
            subTotal: total,
            totalAmount: total,
            totalAmountInWords: "",
        },
    };
}

const UNSAFE_IN_FILE_NAME = /[\\/:*?"<>|\u0000-\u001f\u007f]/g;

const cleanForFileName = (value: string) =>
    value.replace(UNSAFE_IN_FILE_NAME, "").replace(/\s+/g, " ").trim();

/** "<order id> - <client name>.pdf", safe to use as a file name. */
export function invoiceFilename(
    orderNumber: string,
    customerName: string
): string {
    const name =
        Array.from(cleanForFileName(customerName))
            .slice(0, MAX_NAME_CHARS)
            .join("")
            .trim() || NO_CLIENT_NAME;
    return `${cleanForFileName(orderNumber)} - ${name}.pdf`;
}

/** "%PDF-", the first bytes of every PDF file. */
const PDF_MAGIC = [0x25, 0x50, 0x44, 0x46, 0x2d];
const looksLikePdf = (bytes: Uint8Array) =>
    PDF_MAGIC.every((byte, index) => bytes[index] === byte);

/** `work`, or a rejection once `ms` have passed. */
async function within<T>(ms: number, work: Promise<T>): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new InvoicePdfError("TIMEOUT")), ms);
    });
    try {
        return await Promise.race([work, late]);
    } finally {
        clearTimeout(timer);
    }
}

/** What the PDF is made from. */
export type InvoicePdfInput = {
    /** The order's prefilled invoice link, as `settleOrderPaid` made it. */
    invoiceUrl: string;
    orderNumber: string;
    customerName: string;
    /** When the payment was confirmed. */
    now: Date;
};

/** The two fields of the notice that carry the PDF. */
export type InvoicePdfFields = {
    /** Standard Base64, no line breaks. */
    invoice_pdf_base64: string;
    invoice_filename: string;
};

/**
 * The PDF fields for the notice, or null when there is no PDF to send (it could
 * not be made, took longer than `timeoutMs`, is not a PDF, or is too large).
 * Never throws; a failure is logged by kind only: never the order, the client,
 * the address or the invoice.
 */
export async function makeInvoicePdf(
    input: InvoicePdfInput,
    options: { timeoutMs?: number } = {}
): Promise<InvoicePdfFields | null> {
    try {
        const body = invoiceBodyFromLink(input.invoiceUrl, input.now);
        // Where this deployment is served from, for its default logo and stamp.
        const origin = new URL(invoiceBaseUrl()).origin;

        const pdf = await within(
            options.timeoutMs ?? PDF_TIMEOUT_MS,
            render(body, PDF_LOCALE, origin)
        );
        if (!looksLikePdf(pdf)) throw new InvoicePdfError("NOT_PDF");
        if (pdf.byteLength > MAX_PDF_BYTES) {
            throw new InvoicePdfError("TOO_LARGE");
        }

        return {
            invoice_pdf_base64: Buffer.from(pdf).toString("base64"),
            invoice_filename: invoiceFilename(
                input.orderNumber,
                input.customerName
            ),
        };
    } catch (error) {
        logRouteError(LOG_SCOPE, error);
        return null;
    }
}
