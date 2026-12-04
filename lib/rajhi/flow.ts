/**
 * Settings and text builders for the bank-SMS webhook. Server only (it reads
 * `process.env` and hashes with node:crypto); the parsing itself lives in
 * `parseSms.ts` and stays pure.
 */

import { envValue } from "../notion/client";
import { formatRiyadh } from "../notion/archive";
import { sha256Hex } from "../server/secretAuth";
import { normalizeLast4, parseSarToHalalas } from "./parseSms";

export const DEFAULT_STORE_ACCOUNT_LAST4 = "6812";
export const DEFAULT_INVOICE_BASE_URL = "https://invoice.qzzkc.com";
/** SAR. Above this a matched payment waits for the owner instead of auto-issuing. */
export const DEFAULT_AUTO_CONFIRM_MAX_AMOUNT = "3000";

/** The store account's last four digits (STORE_ACCOUNT_LAST4, default 6812); null if unusable. */
export function storeAccountLast4(): string | null {
    return normalizeLast4(
        envValue("STORE_ACCOUNT_LAST4") ?? DEFAULT_STORE_ACCOUNT_LAST4
    );
}

/** AUTO_CONFIRM_MAX_AMOUNT in halalas (default 3000 SAR). A value that is not a plain amount falls back to the default. */
export function autoConfirmMaxHalalas(): number {
    return (
        parseSarToHalalas(envValue("AUTO_CONFIRM_MAX_AMOUNT")) ??
        (parseSarToHalalas(DEFAULT_AUTO_CONFIRM_MAX_AMOUNT) as number)
    );
}

/** INVOICE_BASE_URL without a trailing slash; the default if unset or not an http(s) URL. */
export function invoiceBaseUrl(): string {
    const raw = envValue("INVOICE_BASE_URL") ?? DEFAULT_INVOICE_BASE_URL;
    try {
        const url = new URL(raw);
        if (url.protocol !== "https:" && url.protocol !== "http:") {
            return DEFAULT_INVOICE_BASE_URL;
        }
        return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
    } catch {
        return DEFAULT_INVOICE_BASE_URL;
    }
}

/**
 * The reference stored in "مرجع إثبات الدفع": "SMS-" and the first 16 hex
 * characters of the SHA-256 of the normalised text with its whitespace
 * collapsed, so a message resent with other line breaks hashes the same.
 */
export function smsRef(normalizedText: string): string {
    return `SMS-${sha256Hex(normalizedText.replace(/\s+/g, " ").trim()).slice(0, 16)}`;
}

/** 161000 halalas as "1610", 771480 as "7714.80". */
export function amountParam(halalas: number): string {
    return halalas % 100 === 0
        ? String(halalas / 100)
        : `${Math.trunc(halalas / 100)}.${String(halalas % 100).padStart(2, "0")}`;
}

/** The prefilled invoice link: base + "/ar?" + the non-empty order details. */
export function buildInvoiceUrl(args: {
    orderNumber: string;
    name: string;
    phone: string;
    email: string;
    city: string;
    item: string;
    amountHalalas: number;
}): string {
    const params = new URLSearchParams();
    const entries: Array<[string, string]> = [
        ["orderNumber", args.orderNumber],
        ["name", args.name],
        ["phone", args.phone],
        ["email", args.email],
        ["city", args.city],
        ["item", args.item],
        ["amount", amountParam(args.amountHalalas)],
    ];
    for (const [key, value] of entries) {
        if (value.trim()) params.set(key, value.trim());
    }
    return `${invoiceBaseUrl()}/ar?${params.toString()}`;
}

/**
 * The note added to the order's "ملاحظات": how the payment was confirmed, the
 * reference, the parsed details and, for a bank SMS, its normalised text, kept
 * as evidence of what was matched.
 */
export function buildAuditNote(args: {
    /** "رسالة بنك الراجحي" or "تأكيد يدوي من المالك (إيميل)". */
    source: string;
    ref: string;
    amountHalalas: number;
    remitter: string | null;
    transferTime: Date | null;
    /** The normalised SMS text; null when the payment was confirmed by hand. */
    evidenceText: string | null;
    outcome: string;
}): string {
    const details = [
        `المبلغ: ${amountParam(args.amountHalalas)}`,
        ...(args.remitter ? [`المحوِّل: ${args.remitter}`] : []),
        ...(args.transferTime
            ? [`وقت الرسالة: ${formatRiyadh(args.transferTime)}`]
            : []),
    ].join(" | ");
    return [
        `${args.source} (${args.ref}) - ${args.outcome}`,
        details,
        ...(args.evidenceText ? ["نص الرسالة:", args.evidenceText] : []),
    ].join("\n");
}
