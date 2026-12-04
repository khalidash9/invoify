/**
 * Tells the owner, by email, about a bank transfer the webhook did not settle on
 * its own, with one "this order" button for each open order it may belong to.
 * Server only.
 *
 * One email per SMS:
 *   1. nothing is sent when a review page titled with the SMS reference exists
 *      (see `hasReviewMarker`): nothing is written to any order when a transfer
 *      is parked, so that page is the only record that the mail went;
 *   2. the page is made right after a successful send. If it cannot be made the
 *      mail has still gone out, so the answer stays true.
 * A send that fails writes no page, so the same SMS arriving again tries again.
 * Nothing here throws: the webhook's answer never depends on the mail.
 */

import { hasReviewMarker, recordReviewMarker } from "../notion/archive";
import type { OrderRecord } from "../notion/registry";
import { amountParam, storeAccountLast4 } from "../rajhi/flow";
import { envValue } from "../server/env";
import { logRouteError } from "../server/logError";
import { sendMail } from "../server/mailer";
import { buildPaymentLink, halalasOf, paymentLinkSecret } from "./link";
import { OWNER_ADDRESS } from "./notifyOwner";
import {
    MAX_EMAIL_CANDIDATES,
    type TransferReviewReason,
    buildTransferReviewEmail,
} from "./transferReviewEmail";

export type TransferNotice = {
    /** The SMS reference ("SMS-" and 16 hex digits). */
    ref: string;
    amountHalalas: number;
    /** The name as the SMS writes it; null when it has none. */
    senderName: string | null;
    transferTime: Date | null;
    reason: TransferReviewReason;
    /** Open orders of the same amount, likeliest first; at most 5 are listed. */
    candidates: OrderRecord[];
};

/** True when the email went out. Never throws. */
export async function notifyOwnerOfTransfer(
    notice: TransferNotice
): Promise<boolean> {
    const to = envValue("OWNER_EMAIL");
    if (!to || !OWNER_ADDRESS.test(to)) return false;

    try {
        if (await hasReviewMarker(notice.ref)) return false;
    } catch (error) {
        // Whether it was sent is unknown: a second mail is better than a
        // transfer the owner was never told about.
        logRouteError("rajhi-webhook:review-marker", error);
    }

    const secret = paymentLinkSecret();
    const mail = buildTransferReviewEmail({
        amountSar: notice.amountHalalas / 100,
        senderName: notice.senderName,
        transferTime: notice.transferTime,
        reason: notice.reason,
        candidates: notice.candidates
            .slice(0, MAX_EMAIL_CANDIDATES)
            .map((order) => ({
                orderId: order.orderNumber,
                customerName: order.customerName,
                itemName: order.itemName,
                // The button needs the secret and a known amount (the amount is signed).
                confirmUrl:
                    secret && order.amount !== null
                        ? buildPaymentLink({
                              secret,
                              orderId: order.orderNumber,
                              amountHalalas: halalasOf(order.amount),
                          })
                        : null,
            })),
        storeLast4: storeAccountLast4() ?? "6812",
    });

    try {
        await sendMail({ to, ...mail });
    } catch (error) {
        logRouteError("rajhi-webhook:review-email", error);
        return false;
    }

    try {
        await recordReviewMarker(
            notice.ref,
            amountParam(notice.amountHalalas),
            new Date()
        );
    } catch (error) {
        logRouteError("rajhi-webhook:review-email-marker", error);
    }
    return true;
}
