/**
 * The small Arabic pages of the "payment received" link: the confirmation
 * form, "already confirmed", the success page and the errors. Right to left,
 * inline CSS, no scripts and no outside assets. Every value that reaches the
 * markup goes through `escapeHtml`.
 */

import { escapeHtml, formatSar, isHttpUrl } from "./html";

const CHECK_MARK = String.fromCodePoint(0x2705);

const STYLE = `
*{box-sizing:border-box}
body{margin:0;padding:24px 14px;background:#f4f5f7;color:#14213d;font-family:Tahoma,Arial,sans-serif;line-height:1.7}
.card{max-width:520px;margin:0 auto;background:#fff;border:1px solid #e3e6ea;border-radius:14px;padding:24px}
h1{margin:0 0 12px;font-size:22px}
p{margin:0 0 12px}
dl{margin:16px 0;padding:0}
.row{display:flex;gap:12px;padding:9px 0;border-bottom:1px solid #eef0f3}
dt{color:#5b6472;min-width:38%}
dd{margin:0;font-weight:bold;overflow-wrap:anywhere}
.btn{display:block;width:100%;margin-top:18px;padding:16px 18px;border:0;border-radius:12px;background:#15803d;color:#fff;font:inherit;font-size:19px;font-weight:bold;text-align:center;text-decoration:none;cursor:pointer}
.note{margin-top:16px;padding:12px 14px;border-radius:10px;background:#fff7e6;border:1px solid #f5d79a;color:#7a4b00;font-size:14px}
.err{background:#fdecec;border-color:#f3b4b4;color:#8a1c1c}
.path{direction:rtl;overflow-wrap:anywhere;color:#5b6472;font-size:14px}
`;

function shell(title: string, body: string): string {
    return `<!DOCTYPE html>
<html lang="ar" dir="rtl">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<meta name="referrer" content="no-referrer">
<title>${escapeHtml(title)}</title>
<style>${STYLE}</style>
</head>
<body>
<main class="card">
${body}
</main>
</body>
</html>`;
}

/** What the pages show about an order. */
export type OrderSummary = {
    orderNumber: string;
    customerName: string;
    itemName: string;
    amountSar: number | null;
    invoiceUrl: string;
};

function summary(order: OrderSummary): string {
    const row = (label: string, value: string) =>
        `<div class="row"><dt>${escapeHtml(label)}</dt><dd>${escapeHtml(value)}</dd></div>`;
    return `<dl>
${row("رقم الطلب", order.orderNumber)}
${row("اسم العميل", order.customerName || "-")}
${row("الخدمة أو المنتج", order.itemName || "-")}
${row("المبلغ", order.amountSar === null ? "-" : `${formatSar(order.amountSar)} ريال`)}
</dl>`;
}

function invoiceButton(url: string): string {
    return isHttpUrl(url)
        ? `<a class="btn" href="${escapeHtml(url)}" rel="noopener noreferrer">فتح الفاتورة</a>`
        : "";
}

/** State (a): an open order whose amount matches the link; nothing has changed yet. */
export function confirmPage(
    order: OrderSummary,
    link: { orderId: string; expiry: number; token: string }
): string {
    const amount = order.amountSar === null ? "" : formatSar(order.amountSar);
    return shell(
        "تأكيد استلام الحوالة",
        `<h1>تأكيد استلام الحوالة</h1>
${summary(order)}
<form method="POST" action="/api/payments/confirm">
<input type="hidden" name="o" value="${escapeHtml(link.orderId)}">
<input type="hidden" name="e" value="${escapeHtml(link.expiry)}">
<input type="hidden" name="t" value="${escapeHtml(link.token)}">
<button class="btn" type="submit">تأكيد استلام ${escapeHtml(amount)} ريال</button>
</form>
<p class="note">لن يتغيّر شيء قبل ضغط الزر. اضغطه فقط بعد التأكد من وصول المبلغ في حسابك.</p>`
    );
}

/** State (b): the order already has its invoice link; no form. */
export function alreadyConfirmedPage(order: OrderSummary): string {
    return shell(
        "تم التأكيد سابقاً",
        `<h1>تم التأكيد سابقاً</h1>
${summary(order)}
<p>تم تأكيد هذا الطلب من قبل، ولن يتغيّر شيء.</p>
${invoiceButton(order.invoiceUrl)}`
    );
}

/** After a successful confirmation. */
export function successPage(
    order: OrderSummary,
    invoiceUrl: string,
    archivePath: string
): string {
    return shell(
        "تم تأكيد الدفع",
        `<h1>تم تأكيد الدفع ${CHECK_MARK}</h1>
${summary(order)}
${invoiceButton(invoiceUrl)}
<p class="path">${escapeHtml(archivePath)}</p>`
    );
}

export type ErrorKind =
    | "invalid"
    | "expired"
    | "unavailable"
    | "busy"
    | "bad_request"
    | "failed";

const ERRORS: Record<ErrorKind, { title: string; message: string }> = {
    invalid: {
        title: "رابط غير صالح",
        message:
            "هذا الرابط غير صالح، أو تغيّرت بيانات الطلب بعد إرساله. أكّد الدفع من Notion.",
    },
    expired: {
        title: "انتهت صلاحية الرابط",
        message:
            "مرّ أكثر من 30 يوماً على إرسال هذا الرابط. أكّد الدفع من Notion.",
    },
    unavailable: {
        title: "الخدمة غير متاحة",
        message:
            "لا يمكن تأكيد الدفع عبر هذا الرابط الآن. أكّد الدفع من Notion.",
    },
    busy: {
        title: "محاولات كثيرة",
        message: "حاول مرة أخرى بعد قليل.",
    },
    bad_request: {
        title: "طلب غير صالح",
        message: "تعذّر قراءة الطلب. افتح الرابط من الإيميل وحاول مرة أخرى.",
    },
    failed: {
        title: "حدث خطأ",
        message: "لم يكتمل التأكيد. حاول مرة أخرى بعد قليل.",
    },
};

export function errorPage(kind: ErrorKind): string {
    const { title, message } = ERRORS[kind];
    return shell(
        title,
        `<h1>${escapeHtml(title)}</h1>
<p class="note err">${escapeHtml(message)}</p>`
    );
}
