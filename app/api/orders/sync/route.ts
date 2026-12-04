import { NextResponse } from "next/server";

import { isExcludedItem } from "@/lib/orders/catalog";
import { parseSyncPayload } from "@/lib/orders/payload";
import { envValue } from "@/lib/notion/client";
import {
    applyPaymentEvent,
    isTestOrder,
    upsertClient,
    upsertOrder,
} from "@/lib/notion/registry";
import { notifyOwnerOfNewOrder } from "@/lib/payments/notifyOwner";
import { readLimitedJson } from "@/lib/server/limitedJson";
import { logRouteError } from "@/lib/server/logError";
import { secretsMatch } from "@/lib/server/secretAuth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** The website sends a few hundred bytes; 16 KB leaves room and no more. */
const MAX_BODY_BYTES = 16 * 1024;

const json = (body: Record<string, unknown>, status = 200) =>
    NextResponse.json(body, { status });

/**
 * Receives each new order, and each payment status change, from the website's
 * Cloudflare function and mirrors it into Notion.
 *
 * Authenticated with the `x-sync-secret` header (constant-time comparison).
 * A missing ORDER_SYNC_SECRET is a 503 and a wrong secret a 401, with no
 * further detail. Repeating the same body yields the same single page.
 */
export async function POST(request: Request) {
    const expected = envValue("ORDER_SYNC_SECRET");
    if (!expected) return json({ success: false, error: "unavailable" }, 503);
    if (!secretsMatch(request.headers.get("x-sync-secret"), expected)) {
        return json({ success: false, error: "unauthorized" }, 401);
    }

    const body = await readLimitedJson(request, { maxBytes: MAX_BODY_BYTES });
    if (!body.ok) return body.response;

    const parsed = parseSyncPayload(body.value);
    if (!parsed.ok)
        return json({ success: false, error: "invalid_payload" }, 400);
    const payload = parsed.payload;

    try {
        if (payload.kind === "status") {
            const result = await applyPaymentEvent(
                payload.orderId,
                payload.event
            );
            return json({
                success: true,
                orderId: payload.orderId,
                updated: result === "updated",
            });
        }

        // Items sold outside this flow never reach Notion.
        if (isExcludedItem(payload.itemId)) {
            return json({ success: true, skipped: true });
        }

        const clientInput = {
            name: payload.name,
            phone: payload.phone,
            email: payload.email,
            channel: payload.channel,
            service: payload.service,
            notes: payload.notes,
            sourceUrl: payload.sourceUrl,
            sheetUpdatedAt: payload.createdAt,
        };

        if (payload.orderType === "assessment") {
            const client = await upsertClient(clientInput);
            return json({
                success: true,
                orderId: payload.orderId,
                created: client?.created ?? false,
                emailSent: false,
            });
        }

        const order = await upsertOrder({
            orderId: payload.orderId,
            name: payload.name,
            phone: payload.phone,
            email: payload.email,
            service: payload.service,
            itemId: payload.itemId,
            orderType: payload.orderType,
            notes: payload.notes,
            createdAt: payload.createdAt,
            appointmentStart: payload.appointmentStart,
        });

        // One email to the owner for a brand-new, real order, sent before the
        // client is written so a failure there (the website then retries) can
        // never cost the owner this email. A mail problem never fails the sync.
        const emailSent =
            order.created && !isTestOrder(payload.name, payload.notes)
                ? await notifyOwnerOfNewOrder({
                      pageId: order.pageId,
                      orderId: payload.orderId,
                      existingNotes: order.notes,
                      name: payload.name,
                      phone: payload.phone,
                      email: payload.email,
                      itemId: payload.itemId,
                      service: payload.service,
                      createdAt: payload.createdAt,
                  })
                : false;

        await upsertClient(clientInput);

        return json({
            success: true,
            orderId: payload.orderId,
            created: order.created,
            emailSent,
        });
    } catch (error) {
        logRouteError("orders-sync", error);
        return json({ success: false, error: "internal" }, 500);
    }
}
