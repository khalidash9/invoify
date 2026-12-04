/**
 * Validation of the body the website sends to /api/orders/sync: the same JSON
 * it already sends to Make, plus the two payment status events. Pure.
 *
 * Identifiers (order id, item id, phone) are validated strictly and a bad one
 * rejects the request. Free text is trimmed and cut to a sensible length; a
 * value of the wrong type rejects the request.
 */

import type { PaymentEvent } from "../notion/registry";

export const ORDER_TYPES = [
    "product",
    "service",
    "partner_service",
    "assessment",
] as const;
export type OrderType = (typeof ORDER_TYPES)[number];

export type SyncPayload =
    | { kind: "status"; orderId: string; event: PaymentEvent }
    | {
          kind: "order";
          orderId: string;
          orderType: OrderType;
          itemId?: string;
          name?: string;
          phone?: string;
          email?: string;
          channel?: string;
          service?: string;
          createdAt?: string;
          sourceUrl?: string;
          notes?: string;
          appointmentStart?: string;
      };

export type ParsedSyncPayload =
    | { ok: true; payload: SyncPayload }
    | { ok: false };

const ORDER_ID = /^[A-Za-z0-9-]{1,80}$/;
const ITEM_ID = /^[A-Za-z0-9_-]{1,80}$/;
const SAUDI_MOBILE = /^05\d{8}$/;

const MAX_LENGTH = {
    name: 200,
    email: 254,
    channel: 100,
    service: 300,
    date: 64,
    url: 2000,
    notes: 2000,
} as const;

/** undefined when absent or blank; "invalid" for anything but a string. */
function optionalString(value: unknown): string | undefined | "invalid" {
    if (value === undefined || value === null) return undefined;
    if (typeof value !== "string") return "invalid";
    const trimmed = value.trim();
    return trimmed === "" ? undefined : trimmed;
}

export function parseSyncPayload(body: unknown): ParsedSyncPayload {
    if (typeof body !== "object" || body === null || Array.isArray(body)) {
        return { ok: false };
    }
    const raw = body as Record<string, unknown>;

    const orderId = optionalString(raw.order_id);
    if (
        orderId === undefined ||
        orderId === "invalid" ||
        !ORDER_ID.test(orderId)
    ) {
        return { ok: false };
    }

    const orderType = optionalString(raw.order_type);
    if (
        orderType === "transfer_reported" ||
        orderType === "transfer_approved"
    ) {
        return {
            ok: true,
            payload: { kind: "status", orderId, event: orderType },
        };
    }
    if (!orderType || !(ORDER_TYPES as readonly string[]).includes(orderType)) {
        return { ok: false };
    }

    const fields = {
        itemId: optionalString(raw.item_id),
        name: optionalString(raw.Name),
        phone: optionalString(raw.Phone),
        email: optionalString(raw.Email),
        channel: optionalString(raw.Channel),
        service: optionalString(raw.Service),
        createdAt: optionalString(raw["Created at"]),
        sourceUrl: optionalString(raw["Source URL"]),
        notes: optionalString(raw.Notes),
        appointmentStart: optionalString(raw.appointment_start),
    };
    if (Object.values(fields).includes("invalid")) return { ok: false };

    const text = (value: string | undefined, max: number) =>
        value === undefined || value === "invalid"
            ? undefined
            : value.slice(0, max);

    const itemId = fields.itemId === "invalid" ? undefined : fields.itemId;
    if (itemId !== undefined && !ITEM_ID.test(itemId)) return { ok: false };

    const phone = fields.phone === "invalid" ? undefined : fields.phone;
    if (phone !== undefined && !SAUDI_MOBILE.test(phone)) return { ok: false };

    const sourceUrl = text(fields.sourceUrl, MAX_LENGTH.url + 1);

    return {
        ok: true,
        payload: {
            kind: "order",
            orderId,
            orderType: orderType as OrderType,
            itemId,
            name: text(fields.name, MAX_LENGTH.name),
            phone,
            email: text(fields.email, MAX_LENGTH.email),
            channel: text(fields.channel, MAX_LENGTH.channel),
            service: text(fields.service, MAX_LENGTH.service),
            createdAt: text(fields.createdAt, MAX_LENGTH.date),
            // a URL cut short is worse than none
            sourceUrl:
                sourceUrl !== undefined && sourceUrl.length <= MAX_LENGTH.url
                    ? sourceUrl
                    : undefined,
            notes: text(fields.notes, MAX_LENGTH.notes),
            appointmentStart: text(fields.appointmentStart, MAX_LENGTH.date),
        },
    };
}
