/**
 * The signed "payment received" link in the owner's email.
 *
 *     {INVOICE_BASE_URL}/api/payments/confirm?o=<order id>&e=<expiry>&t=<token>
 *
 *   o  the order id, as in the "رقم الطلب" column
 *   e  when the link stops working, in Unix seconds (30 days after it is made)
 *   t  base64url(HMAC-SHA256(PAYMENT_LINK_SECRET,
 *                            "v1|<order id>|<amount in halalas>|<expiry>"))
 *
 * The amount is signed but not in the URL: the server reads it from the order
 * when the link is opened, so a link only works while the order still has the
 * amount it had when the email was sent. Server only.
 */

import { createHmac, timingSafeEqual } from "node:crypto";

import { invoiceBaseUrl } from "../rajhi/flow";
import { envValue } from "../server/env";

export const LINK_VERSION = "v1";
export const LINK_TTL_SECONDS = 30 * 24 * 60 * 60;
export const CONFIRM_PATH = "/api/payments/confirm";

/** A shorter secret is too easy to guess for something that moves money. */
export const MIN_SECRET_LENGTH = 16;

/**
 * PAYMENT_LINK_SECRET, or undefined when it is not set or shorter than 16
 * characters; either way the link feature is switched off (the confirm page
 * answers 503, the email says the button is unavailable).
 */
export function paymentLinkSecret(): string | undefined {
    const secret = envValue("PAYMENT_LINK_SECRET");
    return secret && secret.length >= MIN_SECRET_LENGTH ? secret : undefined;
}

export function signPaymentToken(
    secret: string,
    orderId: string,
    amountHalalas: number,
    expiry: number
): string {
    return createHmac("sha256", secret)
        .update(`${LINK_VERSION}|${orderId}|${amountHalalas}|${expiry}`)
        .digest("base64url");
}

/** Constant-time check of a token against the order's id, amount and expiry. */
export function verifyPaymentToken(
    secret: string,
    orderId: string,
    amountHalalas: number,
    expiry: number,
    token: string
): boolean {
    const expected = Buffer.from(
        signPaymentToken(secret, orderId, amountHalalas, expiry)
    );
    const given = Buffer.from(token);
    return given.length === expected.length && timingSafeEqual(given, expected);
}

/** The full link for an order, valid for 30 days from `now`. */
export function buildPaymentLink(args: {
    secret: string;
    orderId: string;
    amountHalalas: number;
    now?: Date;
}): string {
    const expiry =
        Math.floor((args.now ?? new Date()).getTime() / 1000) +
        LINK_TTL_SECONDS;
    const params = new URLSearchParams();
    params.set("o", args.orderId);
    params.set("e", String(expiry));
    params.set(
        "t",
        signPaymentToken(args.secret, args.orderId, args.amountHalalas, expiry)
    );
    return `${invoiceBaseUrl()}${CONFIRM_PATH}?${params.toString()}`;
}

export type LinkParams = { orderId: string; expiry: number; token: string };

const ORDER_ID = /^[A-Za-z0-9-]{1,80}$/;
const EXPIRY = /^\d{1,12}$/;
const TOKEN = /^[A-Za-z0-9_-]{20,100}$/;

/** o, e and t from a query string or a form body; null if any is malformed. */
export function readLinkParams(params: URLSearchParams): LinkParams | null {
    const orderId = params.get("o") ?? "";
    const expiry = params.get("e") ?? "";
    const token = params.get("t") ?? "";
    if (!ORDER_ID.test(orderId) || !EXPIRY.test(expiry) || !TOKEN.test(token)) {
        return null;
    }
    return { orderId, expiry: Number(expiry), token };
}

export function isLinkExpired(expiry: number, now: Date): boolean {
    return now.getTime() > expiry * 1000;
}

/** The amount in halalas for a link, from the order's amount in SAR. */
export function halalasOf(amountSar: number): number {
    return Math.round(amountSar * 100);
}
