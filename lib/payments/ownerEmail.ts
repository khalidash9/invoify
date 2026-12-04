/**
 * The email the owner gets for every new order: the order's details and one
 * big button that opens the signed "payment received" page. Arabic, right to
 * left, inline styles only (mail clients drop everything else). Every value is
 * HTML-escaped on the way in; the template has no other input.
 */

import { formatRiyadh } from "../notion/archive";
import { escapeHtml, formatSar } from "./html";

export type NewOrderEmailInput = {
    orderId: string;
    name: string;
    phone: string;
    email: string;
    itemName: string;
    /** From the catalogue; null when the item has no known price. */
    amountSar: number | null;
    orderedAt: Date;
    /** The signed confirm link; null when none could be made. */
    confirmUrl: string | null;
    /** Last four digits of the store account named in the warning. */
    storeLast4: string;
};

export type OwnerEmail = { subject: string; html: string; text: string };

export const CHECK_MARK = String.fromCodePoint(0x2705);
const TATWEEL = String.fromCharCode(0x0640);

export function newOrderSubject(orderId: string): string {
    return `طلب جديد بانتظار التحويل | ${orderId}`;
}

export function row(label: string, value: string): string {
    return `<tr>
<td style="padding:10px 0;border-bottom:1px solid #eef0f3;color:#5b6472;width:36%;vertical-align:top;">${escapeHtml(label)}</td>
<td style="padding:10px 0;border-bottom:1px solid #eef0f3;color:#14213d;font-weight:bold;vertical-align:top;">${escapeHtml(value)}</td>
</tr>`;
}

export function buildNewOrderEmail(input: NewOrderEmailInput): OwnerEmail {
    const amountText =
        input.amountSar === null
            ? "غير محدد"
            : `${formatSar(input.amountSar)} ريال`;
    const orderedAt = `${formatRiyadh(input.orderedAt)} (توقيت الرياض)`;
    const dash = (value: string) => value.trim() || "-";
    const warning = `اضغط فقط بعد ما تتأكد من وصول المبلغ في حساب الراجحي المنتهي ب${TATWEEL} ${input.storeLast4}`;

    const action = input.confirmUrl
        ? `<a href="${escapeHtml(input.confirmUrl)}" style="display:inline-block;background:#15803d;color:#ffffff;font-size:22px;font-weight:bold;text-decoration:none;padding:18px 44px;border-radius:12px;">${CHECK_MARK} وصلت الحوالة</a>`
        : `<p style="margin:0;padding:14px 16px;background:#fdecec;border:1px solid #f3b4b4;border-radius:10px;font-size:15px;line-height:1.8;color:#8a1c1c;">زر التأكيد غير متاح لهذا الطلب. أكّد الدفع يدوياً من Notion.</p>`;

    const html = `<!DOCTYPE html>
<html lang="ar" dir="rtl">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(newOrderSubject(input.orderId))}</title>
</head>
<body dir="rtl" style="margin:0;padding:0;background:#f4f5f7;font-family:Tahoma,Arial,sans-serif;direction:rtl;text-align:right;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" dir="rtl" style="background:#f4f5f7;padding:24px 12px;">
<tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" dir="rtl" style="max-width:560px;background:#ffffff;border:1px solid #e3e6ea;border-radius:14px;">
<tr><td style="padding:24px 24px 4px;">
<h1 style="margin:0;font-size:22px;color:#14213d;">طلب جديد بانتظار التحويل</h1>
</td></tr>
<tr><td style="padding:8px 24px 0;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" dir="rtl" style="font-size:15px;">
${row("رقم الطلب", input.orderId)}
${row("اسم العميل", dash(input.name))}
${row("الجوال", dash(input.phone))}
${row("البريد", dash(input.email))}
${row("الخدمة أو المنتج", dash(input.itemName))}
${row("المبلغ", amountText)}
${row("تاريخ الطلب", orderedAt)}
</table>
</td></tr>
<tr><td align="center" style="padding:28px 24px 8px;">
${action}
</td></tr>
<tr><td style="padding:12px 24px 24px;">
<p style="margin:0;padding:12px 14px;background:#fff7e6;border:1px solid #f5d79a;border-radius:10px;font-size:14px;line-height:1.8;color:#7a4b00;">${escapeHtml(warning)}</p>
</td></tr>
</table>
</td></tr>
</table>
</body>
</html>`;

    const text = [
        "طلب جديد بانتظار التحويل",
        "",
        `رقم الطلب: ${input.orderId}`,
        `اسم العميل: ${dash(input.name)}`,
        `الجوال: ${dash(input.phone)}`,
        `البريد: ${dash(input.email)}`,
        `الخدمة أو المنتج: ${dash(input.itemName)}`,
        `المبلغ: ${amountText}`,
        `تاريخ الطلب: ${orderedAt}`,
        "",
        input.confirmUrl
            ? `وصلت الحوالة (افتح الرابط ثم اضغط التأكيد): ${input.confirmUrl}`
            : "زر التأكيد غير متاح لهذا الطلب. أكّد الدفع يدوياً من Notion.",
        "",
        warning,
    ].join("\n");

    return { subject: newOrderSubject(input.orderId), html, text };
}
