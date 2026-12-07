import { NextResponse, type NextRequest } from "next/server";

import {
    MANUAL_PAYMENT_SOURCE,
    findOrderByNumber,
} from "@/lib/notion/registry";
import type { OrderRecord } from "@/lib/notion/registry";
import { isExcludedItem } from "@/lib/orders/catalog";
import {
    type LinkParams,
    halalasOf,
    isLinkExpired,
    paymentLinkSecret,
    readLinkParams,
    verifyPaymentToken,
} from "@/lib/payments/link";
import {
    type ErrorKind,
    type OrderSummary,
    alreadyConfirmedPage,
    confirmPage,
    errorPage,
    successPage,
} from "@/lib/payments/pages";
import { settleOrderPaid } from "@/lib/payments/settle";
import { readLimitedForm } from "@/lib/server/limitedJson";
import { logRouteError } from "@/lib/server/logError";
import { getClientKey, rateLimit } from "@/lib/server/rateLimit";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
// The notice to Make (with the invoice PDF made first) runs after the answer
// but inside this limit; same as the PDF route's.
export const maxDuration = 60;

/** Four hidden fields; 4 KB is far more than the form ever sends. */
const MAX_FORM_BYTES = 4 * 1024;

const WINDOW_MS = 10 * 60 * 1000;
const POST_LIMIT = 20;
const GET_LIMIT = 60;

/**
 * Pages here are for one person, are never to be cached or indexed, say nothing
 * to other sites about where they were opened, run no script and load nothing.
 */
const PAGE_HEADERS = {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    "x-robots-tag": "noindex",
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
    "content-security-policy":
        "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
};

function page(
    status: number,
    html: string,
    headers: Record<string, string> = {}
): NextResponse {
    return new NextResponse(html, {
        status,
        headers: { ...PAGE_HEADERS, ...headers },
    });
}

function failure(
    status: number,
    kind: ErrorKind,
    headers?: Record<string, string>
): NextResponse {
    return page(status, errorPage(kind), headers);
}

function summaryOf(order: OrderRecord): OrderSummary {
    return {
        orderNumber: order.orderNumber,
        customerName: order.customerName,
        itemName: order.itemName,
        amountSar: order.amount,
        invoiceUrl: order.invoiceUrl,
    };
}

type Verdict =
    | { kind: "ok"; order: OrderRecord; amountHalalas: number }
    | { kind: "expired" }
    | { kind: "invalid" };

/**
 * Checks a link against the order it names. The token covers the order's
 * amount, which is only known once the order is loaded, so the order is always
 * loaded first. A bad token, an unknown order, an amount that changed since the
 * email, a test order and an excluded item all give the same "invalid" answer:
 * someone without a valid token learns nothing about which orders exist.
 */
async function verifyLink(secret: string, link: LinkParams): Promise<Verdict> {
    if (isLinkExpired(link.expiry, new Date())) return { kind: "expired" };

    const order = await findOrderByNumber(link.orderId);
    const amountHalalas = order?.amount == null ? 0 : halalasOf(order.amount);
    const tokenValid = verifyPaymentToken(
        secret,
        link.orderId,
        amountHalalas,
        link.expiry,
        link.token
    );

    if (
        !order ||
        !tokenValid ||
        order.amount === null ||
        order.test ||
        isExcludedItem(order.itemId)
    ) {
        return { kind: "invalid" };
    }
    return { kind: "ok", order, amountHalalas };
}

/**
 * Opening the link shows the order and the confirm button. It changes nothing:
 * mail scanners and link previewers open links before the owner does.
 */
export async function GET(request: NextRequest) {
    const secret = paymentLinkSecret();
    if (!secret) return failure(503, "unavailable");

    const limit = rateLimit(
        `payment-confirm-get:${getClientKey(request)}`,
        GET_LIMIT,
        WINDOW_MS
    );
    if (!limit.allowed) {
        return failure(429, "busy", {
            "retry-after": String(limit.retryAfterSeconds),
        });
    }

    const link = readLinkParams(new URL(request.url).searchParams);
    if (!link) return failure(400, "invalid");

    try {
        const verdict = await verifyLink(secret, link);
        if (verdict.kind === "expired") return failure(410, "expired");
        if (verdict.kind === "invalid") return failure(400, "invalid");

        const { order } = verdict;
        return order.invoiceUrl
            ? page(200, alreadyConfirmedPage(summaryOf(order)))
            : page(200, confirmPage(summaryOf(order), link));
    } catch (error) {
        logRouteError("payments-confirm", error);
        return failure(500, "failed");
    }
}

/**
 * The owner pressed the button: everything is checked again, then the order is
 * settled exactly as a matching bank SMS settles it (same invoice link, same
 * archive, same client update, حالة الدفع "مدفوع ومؤكد"), with the reference
 * "MANUAL-<order id>" and the source "تأكيد يدوي من المالك (إيميل)". A second
 * press, or a second tab, finds the invoice link already there, shows
 * "already confirmed" and writes nothing.
 */
export async function POST(request: NextRequest) {
    const secret = paymentLinkSecret();
    if (!secret) return failure(503, "unavailable");

    const limit = rateLimit(
        `payment-confirm-post:${getClientKey(request)}`,
        POST_LIMIT,
        WINDOW_MS
    );
    if (!limit.allowed) {
        return failure(429, "busy", {
            "retry-after": String(limit.retryAfterSeconds),
        });
    }

    const form = await readLimitedForm(request, MAX_FORM_BYTES);
    if (!form.ok) return failure(form.status, "bad_request");

    const link = readLinkParams(form.params);
    if (!link) return failure(400, "invalid");

    try {
        const verdict = await verifyLink(secret, link);
        if (verdict.kind === "expired") return failure(410, "expired");
        if (verdict.kind === "invalid") return failure(400, "invalid");

        const { order, amountHalalas } = verdict;
        if (order.invoiceUrl) {
            return page(200, alreadyConfirmedPage(summaryOf(order)));
        }

        const settled = await settleOrderPaid(
            order,
            MANUAL_PAYMENT_SOURCE,
            `MANUAL-${order.orderNumber}`,
            {
                amountHalalas,
                remitter: null,
                transferTime: null,
                evidenceText: null,
                outcome: "تم إصدار رابط الفاتورة",
            }
        );

        if (settled.status === "already") {
            return page(200, alreadyConfirmedPage(summaryOf(settled.order)));
        }
        return page(
            200,
            successPage(
                summaryOf(order),
                settled.invoiceUrl,
                settled.archivePath
            )
        );
    } catch (error) {
        logRouteError("payments-confirm", error);
        return failure(500, "failed");
    }
}
