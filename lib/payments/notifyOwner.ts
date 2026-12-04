/**
 * Tells the owner, by email, that a new order is waiting for its transfer, with
 * a button that confirms the payment. Server only.
 *
 * Exactly one email per order, by three safeguards:
 *   1. the caller only asks for one when `upsertOrder` reports the order as
 *      just created, which happens once per order (the lock and the lookup in
 *      `upsertOrder` see to that, and a create whose answer was lost and was
 *      then retried still counts as that one creation);
 *   2. nothing is sent when the order's notes already carry the marker
 *      "تم إرسال إيميل التأكيد";
 *   3. the marker, with the time, is written to the notes right after a
 *      successful send, so it also tells the owner in Notion that the mail went.
 * A send that fails writes no marker and is not retried: the response says
 * `emailSent: false`, the order is in Notion, and the owner can confirm it there.
 * If only the marker cannot be written the mail has still gone out, so the
 * answer stays true.
 */

import { priceFor, getCatalogItem } from "../orders/catalog";
import { EMAIL_SENT_MARKER, recordOwnerEmailSent } from "../notion/registry";
import { toIsoDate } from "../notion/client";
import { storeAccountLast4 } from "../rajhi/flow";
import { envValue } from "../server/env";
import { logRouteError } from "../server/logError";
import { sendMail } from "../server/mailer";
import { buildPaymentLink, halalasOf, paymentLinkSecret } from "./link";
import { buildNewOrderEmail } from "./ownerEmail";

/** What OWNER_EMAIL must look like before any mail is sent to it. */
export const OWNER_ADDRESS = /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/;

export type NewOrderNotice = {
    pageId: string;
    orderId: string;
    /** The order page's notes right now (checked for the marker). */
    existingNotes: string;
    name?: string;
    phone?: string;
    email?: string;
    itemId?: string;
    /** The display name the website sent. */
    service?: string;
    /** "Created at" from the website. */
    createdAt?: string;
};

/** True when the email went out. Never throws. */
export async function notifyOwnerOfNewOrder(
    notice: NewOrderNotice
): Promise<boolean> {
    const to = envValue("OWNER_EMAIL");
    if (!to || !OWNER_ADDRESS.test(to)) return false;
    if (notice.existingNotes.includes(EMAIL_SENT_MARKER)) return false;

    const price = priceFor(notice.itemId) ?? null;
    const secret = paymentLinkSecret();
    // The button needs the secret and a known amount (the amount is signed).
    const confirmUrl =
        secret && price !== null
            ? buildPaymentLink({
                  secret,
                  orderId: notice.orderId,
                  amountHalalas: halalasOf(price),
              })
            : null;

    const now = new Date();
    const mail = buildNewOrderEmail({
        orderId: notice.orderId,
        name: notice.name ?? "",
        phone: notice.phone ?? "",
        email: notice.email ?? "",
        itemName:
            notice.service?.trim() || getCatalogItem(notice.itemId)?.name || "",
        amountSar: price,
        orderedAt: new Date(toIsoDate(notice.createdAt) ?? now),
        confirmUrl,
        storeLast4: storeAccountLast4() ?? "6812",
    });

    try {
        await sendMail({ to, ...mail });
    } catch (error) {
        logRouteError("orders-sync:email", error);
        return false;
    }

    try {
        await recordOwnerEmailSent(notice.pageId, notice.existingNotes, now);
    } catch (error) {
        logRouteError("orders-sync:email-marker", error);
    }
    return true;
}
