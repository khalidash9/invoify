/**
 * The email the owner gets for a bank transfer the webhook did not settle on
 * its own: what the SMS says, why it was left for the owner, and the open orders
 * of the same amount it may belong to, each with its own button (the same signed
 * "payment received" link as in the new-order email). Arabic, right to left,
 * inline styles only (mail clients drop everything else). Every value is
 * HTML-escaped on the way in; the template has no other input.
 */

import { formatRiyadh } from "../notion/archive";
import { escapeHtml, formatSar } from "./html";
import { CHECK_MARK, type OwnerEmail, row } from "./ownerEmail";

/** The most candidate orders listed in one email. */
export const MAX_EMAIL_CANDIDATES = 5;

/** Why a transfer was left for the owner. */
export type TransferReviewReason =
    | "no_name"
    | "no_match"
    | "several"
    | "manual_also"
    | "above_max";

const REASON_TEXT: Record<TransferReviewReason, string> = {
    no_name: "لا يوجد اسم محوِّل في الرسالة",
    no_match: "لا يوجد طلب مفتوح بنفس المبلغ يطابق اسم المحوِّل",
    several: "أكثر من طلب يطابق المبلغ واسم المحوِّل",
    manual_also: "يوجد طلب أكّدته يدوياً يطابق هذه الحوالة أيضاً",
    above_max: "المبلغ أعلى من حد التأكيد التلقائي",
};

export type TransferCandidate = {
    orderId: string;
    customerName: string;
    itemName: string;
    /** The signed confirm link; null when none could be made. */
    confirmUrl: string | null;
};

export type TransferReviewEmailInput = {
    amountSar: number;
    /** The name as the SMS writes it; null when the SMS has none. */
    senderName: string | null;
    /** The time printed on the SMS; null when it could not be read. */
    transferTime: Date | null;
    reason: TransferReviewReason;
    /** Open orders of the same amount, likeliest first; at most 5 are listed. */
    candidates: TransferCandidate[];
    /** Last four digits of the store account named in the warning. */
    storeLast4: string;
};

const TATWEEL = String.fromCharCode(0x0640);
const NOT_GIVEN = "غير مذكور";
const NO_BUTTON =
    "زر التأكيد غير متاح لهذا الطلب. أكّد الدفع يدوياً من Notion.";

export const TRANSFER_REVIEW_SUBJECT = "حوالة تحتاج مراجعتك";

const dash = (value: string) => value.trim() || "-";

function candidateHtml(candidate: TransferCandidate): string {
    const action = candidate.confirmUrl
        ? `<a href="${escapeHtml(candidate.confirmUrl)}" style="display:inline-block;background:#15803d;color:#ffffff;font-size:18px;font-weight:bold;text-decoration:none;padding:12px 32px;border-radius:10px;">${CHECK_MARK} هذا الطلب</a>`
        : `<p style="margin:0;padding:12px 14px;background:#fdecec;border:1px solid #f3b4b4;border-radius:10px;font-size:14px;line-height:1.8;color:#8a1c1c;">${escapeHtml(NO_BUTTON)}</p>`;
    return `<tr><td style="padding:0 24px 14px;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" dir="rtl" style="font-size:15px;border:1px solid #e3e6ea;border-radius:10px;">
<tr><td style="padding:4px 14px 0;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" dir="rtl" style="font-size:15px;">
${row("رقم الطلب", candidate.orderId)}
${row("اسم العميل", dash(candidate.customerName))}
${row("الخدمة أو المنتج", dash(candidate.itemName))}
</table>
</td></tr>
<tr><td align="center" style="padding:14px;">
${action}
</td></tr>
</table>
</td></tr>`;
}

export function buildTransferReviewEmail(
    input: TransferReviewEmailInput
): OwnerEmail {
    const listed = input.candidates.slice(0, MAX_EMAIL_CANDIDATES);
    const amountText = `${formatSar(input.amountSar)} ريال`;
    const senderText = input.senderName?.trim() || NOT_GIVEN;
    const timeText = input.transferTime
        ? `${formatRiyadh(input.transferTime)} (توقيت الرياض)`
        : NOT_GIVEN;
    const reasonText = REASON_TEXT[input.reason];
    const warning = `اضغط «هذا الطلب» فقط بعد ما تتأكد أن الحوالة تخص صاحبه ووصل المبلغ في حساب الراجحي المنتهي ب${TATWEEL} ${input.storeLast4}`;
    const none =
        "لا يوجد طلب مفتوح بنفس المبلغ. راجع الطلبات في Notion وأكّد الدفع يدوياً.";

    const candidatesHtml =
        listed.length > 0
            ? `<tr><td style="padding:20px 24px 10px;">
<h2 style="margin:0;font-size:17px;color:#14213d;">الطلبات المفتوحة بنفس المبلغ</h2>
</td></tr>
${listed.map(candidateHtml).join("\n")}`
            : `<tr><td style="padding:20px 24px 4px;">
<p style="margin:0;padding:14px 16px;background:#fdecec;border:1px solid #f3b4b4;border-radius:10px;font-size:15px;line-height:1.8;color:#8a1c1c;">${escapeHtml(none)}</p>
</td></tr>`;

    const html = `<!DOCTYPE html>
<html lang="ar" dir="rtl">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(TRANSFER_REVIEW_SUBJECT)}</title>
</head>
<body dir="rtl" style="margin:0;padding:0;background:#f4f5f7;font-family:Tahoma,Arial,sans-serif;direction:rtl;text-align:right;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" dir="rtl" style="background:#f4f5f7;padding:24px 12px;">
<tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" dir="rtl" style="max-width:560px;background:#ffffff;border:1px solid #e3e6ea;border-radius:14px;">
<tr><td style="padding:24px 24px 4px;">
<h1 style="margin:0;font-size:22px;color:#14213d;">${escapeHtml(TRANSFER_REVIEW_SUBJECT)}</h1>
</td></tr>
<tr><td style="padding:8px 24px 0;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" dir="rtl" style="font-size:15px;">
${row("المبلغ", amountText)}
${row("اسم المحوِّل", senderText)}
${row("وقت الرسالة", timeText)}
${row("السبب", reasonText)}
</table>
</td></tr>
${candidatesHtml}
<tr><td style="padding:12px 24px 24px;">
<p style="margin:0;padding:12px 14px;background:#fff7e6;border:1px solid #f5d79a;border-radius:10px;font-size:14px;line-height:1.8;color:#7a4b00;">${escapeHtml(warning)}</p>
</td></tr>
</table>
</td></tr>
</table>
</body>
</html>`;

    const text = [
        TRANSFER_REVIEW_SUBJECT,
        "",
        `المبلغ: ${amountText}`,
        `اسم المحوِّل: ${senderText}`,
        `وقت الرسالة: ${timeText}`,
        `السبب: ${reasonText}`,
        "",
        ...(listed.length > 0
            ? [
                  "الطلبات المفتوحة بنفس المبلغ:",
                  ...listed.flatMap((candidate, index) => [
                      "",
                      `${index + 1}) رقم الطلب: ${candidate.orderId}`,
                      `اسم العميل: ${dash(candidate.customerName)}`,
                      `الخدمة أو المنتج: ${dash(candidate.itemName)}`,
                      candidate.confirmUrl
                          ? `هذا الطلب (افتح الرابط ثم اضغط التأكيد): ${candidate.confirmUrl}`
                          : NO_BUTTON,
                  ]),
              ]
            : [none]),
        "",
        warning,
    ].join("\n");

    return { subject: TRANSFER_REVIEW_SUBJECT, html, text };
}
