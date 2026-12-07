/**
 * Offline end-to-end checks of /api/orders/sync and /api/webhooks/rajhi against
 * an in-memory fake of the Notion API (no network, no real credentials).
 *
 * Run with:  npx tsx scripts/test-notion-flows.ts
 *
 * The fake implements just the calls the registry makes, including property
 * filters, created_time sorting and pagination (two results per page, so every
 * cursor loop runs). Exits with status 1 when any check fails.
 */

import { type Client } from "@notionhq/client";

import { archiveFolders } from "../lib/notion/archive";
import { setNotionClientForTests } from "../lib/notion/client";
import {
    MANUAL_PAYMENT_SOURCE,
    findOrderByNumber,
} from "../lib/notion/registry";
import { setInvoicePdfRendererForTests } from "../lib/payments/invoicePdf";
import {
    type SheetPayload,
    setSheetSenderForTests,
} from "../lib/payments/notifySheet";
import { settleOrderPaid } from "../lib/payments/settle";
import { smsRef } from "../lib/rajhi/flow";
import { normalizeSmsText } from "../lib/rajhi/parseSms";
import {
    FakeNotion,
    type FakePage,
    type Json,
    textOfProp,
} from "./fakes/fakeNotion";

// ---------------------------------------------------------------------------
// Environment (dummy values; the Notion client is replaced below)
// ---------------------------------------------------------------------------

const SYNC_SECRET = "test-sync-secret";
const WEBHOOK_SECRET = "test-webhook-secret";
process.env.ORDER_SYNC_SECRET = SYNC_SECRET;
process.env.WEBHOOK_SECRET = WEBHOOK_SECRET;
process.env.NOTION_ORDERS_DATABASE_ID = "db-orders";
process.env.NOTION_CLIENTS_DATABASE_ID = "db-clients";
process.env.NOTION_CLIENTS_PAGE_ID = "root-page";
delete process.env.STORE_ACCOUNT_LAST4;
delete process.env.ALLOWED_AMOUNTS;
delete process.env.AUTO_CONFIRM_MAX_AMOUNT;
delete process.env.INVOICE_BASE_URL;
// No mail here (test-payment-confirm.ts covers the owner's emails): with no
// OWNER_EMAIL nothing is sent and nothing but the orders is written.
delete process.env.OWNER_EMAIL;
// The notice to Make (test-payment-confirm.ts covers it in full) is on for the
// whole run, so every order settled below is announced to a fake sender. These
// are dummy values; nothing here can reach a real webhook.
const MAKE_URL = "https://hook.eu2.make.com/flows-test-hook";
const MAKE_TOKEN = "flows-sheet-token-0123456789";
process.env.MAKE_SHEET_WEBHOOK_URL = MAKE_URL;
process.env.MAKE_SHEET_TOKEN = MAKE_TOKEN;

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

let failures = 0;
let checks = 0;

function check(label: string, actual: unknown, expected: unknown) {
    checks += 1;
    const ok = Object.is(actual, expected);
    if (!ok) failures += 1;
    const shown = (v: unknown) =>
        v === null || v === undefined
            ? String(v)
            : typeof v === "string"
              ? `"${v}"`
              : String(v);
    console.log(
        `  ${ok ? "PASS" : "FAIL"}  ${label}: ${shown(actual)}` +
            (ok ? "" : `  (expected ${shown(expected)})`)
    );
}

const fake = new FakeNotion();
setNotionClientForTests(fake.client as unknown as Client);

/** Every notice the fake sender (Make's side) was handed. */
const sheetCalls: Array<{ url: string; payload: SheetPayload }> = [];
setSheetSenderForTests(async (url, payload) => {
    sheetCalls.push({ url, payload });
});
const noticesFor = (orderId: string) =>
    sheetCalls.filter((call) => call.payload.order_id === orderId);

/**
 * The invoice numbers the fake renderer (in place of Chromium) was asked to
 * make an invoice for. Its "PDF" says which invoice it is.
 */
const pdfInvoices: string[] = [];
setInvoicePdfRendererForTests(async (body) => {
    pdfInvoices.push(body.details.invoiceNumber);
    return new TextEncoder().encode(
        `%PDF-1.4\n% fake invoice ${body.details.invoiceNumber}\n`
    );
});

/** A notice is made after the answer, once its PDF is: give it time to arrive. */
const drain = () => new Promise<void>((resolve) => setTimeout(resolve, 15));

async function main() {
    const sync = (await import("../app/api/orders/sync/route")).POST;
    const rajhi = (await import("../app/api/webhooks/rajhi/route")).POST;

    async function post(
        handler: (request: Request) => Promise<Response>,
        body: unknown,
        options: {
            headers?: Record<string, string>;
            contentType?: string;
            raw?: string;
        } = {}
    ) {
        const request = new Request("http://localhost/test", {
            method: "POST",
            headers: {
                "content-type": options.contentType ?? "application/json",
                ...(options.headers ?? {}),
            },
            body: options.raw ?? JSON.stringify(body),
        });
        const response = await handler(request);
        return {
            status: response.status,
            body: (await response.json()) as Json,
        };
    }
    const syncPost = (
        body: unknown,
        headers: Record<string, string> = { "x-sync-secret": SYNC_SECRET }
    ) => post(sync, body, { headers });
    const smsPost = async (text: string, extra: Json = {}) => {
        const answer = await post(
            rajhi,
            { text, ...extra },
            { headers: { "x-webhook-secret": WEBHOOK_SECRET } }
        );
        await drain();
        return answer;
    };

    const prop = (page: FakePage | undefined, name: string) =>
        textOfProp(page?.properties[name]);
    const flag = (page: FakePage | undefined, name: string) =>
        Boolean(page?.properties[name]?.checkbox);

    const sms = (
        amount: string,
        opts: { to?: string; from?: string; name?: string; time?: string } = {}
    ) =>
        [
            `حوالة داخلية واردة بـSR ${amount}`,
            `لـ${opts.to ?? "6812"}`,
            `من${opts.from ?? "5553"};${opts.name ?? "عبير العتيبي"}`,
            opts.time ?? "26/12/1 01:52",
        ].join("\n");

    const order = (id: string, item: string, extra: Json = {}) => ({
        order_id: id,
        Name: "محمد أحمد",
        Phone: "0501234567",
        Email: "client@example.com",
        Service: "الخدمة",
        order_type: "product",
        item_id: item,
        "Created at": "2026-12-01T10:00:00.000Z",
        ...extra,
    });

    /**
     * Settles an order the way the owner's email button does (the same function,
     * reference "MANUAL-<order id>"), as if it had been pressed `hoursAgo` hours
     * ago.
     */
    const confirmByHand = async (orderId: string, hoursAgo: number) => {
        const current = await findOrderByNumber(orderId);
        if (!current || current.amount === null) throw new Error(orderId);
        await settleOrderPaid(
            current,
            MANUAL_PAYMENT_SOURCE,
            `MANUAL-${orderId}`,
            {
                amountHalalas: current.amount * 100,
                remitter: null,
                transferTime: null,
                evidenceText: null,
                outcome: "تم إصدار رابط الفاتورة",
            },
            new Date(Date.now() - hoursAgo * 3_600_000)
        );
        await drain();
    };

    // -----------------------------------------------------------------------
    console.log("Sync: authentication and request limits\n");
    {
        const saved = process.env.ORDER_SYNC_SECRET;
        delete process.env.ORDER_SYNC_SECRET;
        check(
            "missing ORDER_SYNC_SECRET: 503",
            (await syncPost(order("A-1", "P1"))).status,
            503
        );
        process.env.ORDER_SYNC_SECRET = saved;

        check(
            "no secret header: 401",
            (await syncPost(order("A-1", "P1"), {})).status,
            401
        );
        check(
            "wrong secret: 401",
            (await syncPost(order("A-1", "P1"), { "x-sync-secret": "nope" }))
                .status,
            401
        );
        const unauthorized = await syncPost(order("A-1", "P1"), {
            "x-sync-secret": "nope",
        });
        check(
            "401 carries no detail",
            JSON.stringify(unauthorized.body),
            '{"success":false,"error":"unauthorized"}'
        );

        const headers = { "x-sync-secret": SYNC_SECRET };
        check(
            "not JSON: 415",
            (
                await post(sync, null, {
                    headers,
                    contentType: "text/plain",
                    raw: "x",
                })
            ).status,
            415
        );
        check(
            "broken JSON: 400",
            (await post(sync, null, { headers, raw: "{not json" })).status,
            400
        );
        check(
            "over 16 KB: 413",
            (
                await post(sync, null, {
                    headers,
                    raw: JSON.stringify({
                        order_id: "A",
                        pad: "x".repeat(17_000),
                    }),
                })
            ).status,
            413
        );
        check("nothing written so far", fake.writes, 0);
    }

    console.log("\nSync: validation");
    for (const [label, body] of [
        ["order_id with a space", order("A 1", "P1")],
        ["order_id too long", order("A".repeat(81), "P1")],
        ["bad phone", order("A-2", "P1", { Phone: "12345" })],
        ["unknown order_type", order("A-2", "P1", { order_type: "gift" })],
        ["Name is a number", order("A-2", "P1", { Name: 5 })],
        ["not an object", ["x"]],
    ] as Array<[string, unknown]>) {
        check(label, (await syncPost(body)).status, 400);
    }
    check("nothing written by invalid requests", fake.writes, 0);

    // -----------------------------------------------------------------------
    console.log("\nSync: excluded items never reach Notion");
    {
        const before = fake.calls.length;
        const result = await syncPost(order("EX-1", "family-financial-plan"));
        check("status", result.status, 200);
        check("skipped", result.body.skipped, true);
        check("no Notion calls", fake.calls.length, before);
    }

    // -----------------------------------------------------------------------
    console.log("\nSync: a new order");
    {
        const result = await syncPost(
            order("ORD-1", "P2", {
                Name: "محمد أحمد اختبار",
                Notes: "ملاحظة العميل",
                appointment_start: "2026-12-05T09:00:00.000Z",
                Channel: "WhatsApp",
                "Source URL": "https://qzzkc.com/x",
            })
        );
        check("status", result.status, 200);
        check("created", result.body.created, true);
        const page = fake.order("ORD-1");
        check("title", prop(page, "رقم الطلب"), "ORD-1");
        check(
            "amount comes from the catalogue",
            page?.properties["المبلغ"].number,
            149
        );
        check("item id", prop(page, "معرف المنتج أو الخدمة"), "P2");
        check("order status default", prop(page, "حالة الطلب"), "طلب جديد");
        check(
            "payment status default",
            prop(page, "حالة الدفع"),
            "بانتظار التحويل البنكي"
        );
        check("order type", prop(page, "نوع الطلب"), "product");
        check("notes", prop(page, "ملاحظات"), "ملاحظة العميل");
        check(
            "appointment",
            page?.properties["موعد الحجز"].date.start,
            "2026-12-05T09:00:00.000Z"
        );
        check(
            "sheet time",
            page?.properties["آخر تحديث في الشيت"].date.start,
            "2026-12-01T10:00:00.000Z"
        );
        check('"اختبار" ticked by the name', flag(page, "اختبار"), true);
        check("no invoice link", prop(page, "رابط الفاتورة"), "");
        const client = fake.inSource("ds-db-clients")[0];
        check("client created", fake.inSource("ds-db-clients").length, 1);
        check("client key", prop(client, "مفتاح المزامنة"), "0501234567");
        check("client title", prop(client, "الاسم"), "محمد أحمد اختبار");
        check("client channel", prop(client, "القناة"), "WhatsApp");
    }

    console.log("\nSync: the same body twice makes one page");
    {
        const writesBefore = fake.writes;
        const callsBefore = fake.calls.length;
        const again = await syncPost(
            order("ORD-1", "P2", {
                Name: "محمد أحمد اختبار",
                Notes: "ملاحظة العميل",
            })
        );
        check("created", again.body.created, false);
        check("one order page", fake.inSource("ds-db-orders").length, 1);
        check("one client page", fake.inSource("ds-db-clients").length, 1);
        check(
            "still ticked as a test",
            flag(fake.order("ORD-1"), "اختبار"),
            true
        );
        check(
            "updates only",
            fake.calls.slice(callsBefore).includes("pages.create"),
            false
        );
        check("some writes happened", fake.writes > writesBefore, true);
    }

    console.log(
        "\nSync: an update never overwrites the owner's or the webhook's fields"
    );
    {
        const page = fake.order("ORD-1") as FakePage;
        page.properties["رابط الفاتورة"] = {
            type: "url",
            url: "https://invoice.example/1",
        };
        page.properties["المدينة"] = {
            type: "rich_text",
            rich_text: [{ plain_text: "الرياض" }],
        };
        page.properties["حالة الدفع"] = {
            type: "select",
            select: { name: "مدفوع ومؤكد" },
        };
        page.properties["حالة الطلب"] = {
            type: "select",
            select: { name: "قيد التنفيذ" },
        };
        page.properties["ملاحظات"] = {
            type: "rich_text",
            rich_text: [{ plain_text: "ملاحظة المالك" }],
        };
        const result = await syncPost(
            order("ORD-1", "P2", {
                Name: "اسم جديد",
                Notes: "ملاحظة أخرى",
                Email: "not-an-email",
            })
        );
        check("created", result.body.created, false);
        check("name refreshed", prop(page, "اسم العميل"), "اسم جديد");
        check(
            "invoice link kept",
            prop(page, "رابط الفاتورة"),
            "https://invoice.example/1"
        );
        check("city kept", prop(page, "المدينة"), "الرياض");
        check("payment status kept", prop(page, "حالة الدفع"), "مدفوع ومؤكد");
        check("order status kept", prop(page, "حالة الطلب"), "قيد التنفيذ");
        check("notes kept", prop(page, "ملاحظات"), "ملاحظة المالك");
        check(
            "invalid email not written over the old one",
            prop(page, "البريد الإلكتروني"),
            "client@example.com"
        );
        // put it back for the webhook scenarios
        page.properties["رابط الفاتورة"] = { type: "url", url: null };
        page.properties["حالة الدفع"] = {
            type: "select",
            select: { name: "بانتظار التحويل البنكي" },
        };
        page.properties["اختبار"] = { type: "checkbox", checkbox: false };
        fake.order("ORD-1")!.properties["اسم العميل"] = {
            type: "rich_text",
            rich_text: [{ plain_text: "محمد أحمد" }],
        };
    }

    console.log("\nSync: assessments only touch the client");
    {
        const ordersBefore = fake.inSource("ds-db-orders").length;
        const first = await syncPost({
            order_id: "AS-1",
            order_type: "assessment",
            Name: "",
            Phone: "0555555555",
            "Created at": "2026-12-02T08:00:00.000Z",
        });
        check("created", first.body.created, true);
        const client = fake
            .inSource("ds-db-clients")
            .find((p) => prop(p, "مفتاح المزامنة") === "0555555555");
        check(
            "title falls back to the phone",
            prop(client, "الاسم"),
            "0555555555"
        );
        check(
            "first contact",
            client?.properties["تاريخ أول تواصل"].date.start,
            "2026-12-02T08:00:00.000Z"
        );
        const second = await syncPost({
            order_id: "AS-2",
            order_type: "assessment",
            Name: "سلمى",
            Phone: "0555555555",
            "Created at": "2026-12-09T08:00:00.000Z",
        });
        check("second call updates", second.body.created, false);
        check(
            "first contact kept",
            client?.properties["تاريخ أول تواصل"].date.start,
            "2026-12-02T08:00:00.000Z"
        );
        check(
            "last contact moved",
            client?.properties["تاريخ آخر تواصل"].date.start,
            "2026-12-09T08:00:00.000Z"
        );
        check(
            "placeholder title replaced by the name",
            prop(client, "الاسم"),
            "سلمى"
        );
        check(
            "no order page",
            fake.inSource("ds-db-orders").length,
            ordersBefore
        );
    }

    console.log("\nSync: payment status events");
    {
        const reported = await syncPost({
            order_id: "ORD-1",
            order_type: "transfer_reported",
        });
        check("reported: updated", reported.body.updated, true);
        check(
            "reported: status",
            prop(fake.order("ORD-1"), "حالة الدفع"),
            "تحويل بانتظار المراجعة"
        );
        const missing = await syncPost({
            order_id: "NOPE-1",
            order_type: "transfer_approved",
        });
        check("unknown order: 200", missing.status, 200);
        check("unknown order: updated false", missing.body.updated, false);
        check("unknown order: not created", fake.order("NOPE-1"), undefined);
        // put it back
        fake.order("ORD-1")!.properties["حالة الدفع"] = {
            type: "select",
            select: { name: "بانتظار التحويل البنكي" },
        };
    }

    // -----------------------------------------------------------------------
    console.log("\nWebhook: authentication and request handling\n");
    {
        const saved = process.env.WEBHOOK_SECRET;
        delete process.env.WEBHOOK_SECRET;
        check(
            "missing WEBHOOK_SECRET: 503",
            (await smsPost(sms("149"))).status,
            503
        );
        process.env.WEBHOOK_SECRET = saved;

        check(
            "wrong header secret: 401",
            (
                await post(
                    rajhi,
                    { text: sms("149") },
                    { headers: { "x-webhook-secret": "nope" } }
                )
            ).status,
            401
        );
        check(
            "no secret at all: 401",
            (await post(rajhi, { text: sms("149") })).status,
            401
        );
        check(
            "wrong body secret: 401",
            (await post(rajhi, { text: sms("149"), secret: "nope" })).status,
            401
        );
        check(
            "not JSON: 415",
            (await post(rajhi, null, { contentType: "text/plain", raw: "x" }))
                .status,
            415
        );
        check(
            "over 8 KB: 413",
            (
                await post(
                    rajhi,
                    { text: "x".repeat(9000) },
                    { headers: { "x-webhook-secret": WEBHOOK_SECRET } }
                )
            ).status,
            413
        );
        check(
            "missing text: 400",
            (
                await post(
                    rajhi,
                    {},
                    { headers: { "x-webhook-secret": WEBHOOK_SECRET } }
                )
            ).status,
            400
        );
        const writes = fake.writes;
        const bodySecret = await post(rajhi, {
            text: "hello",
            secret: WEBHOOK_SECRET,
        });
        check("body secret accepted", bodySecret.status, 200);
        check(
            "... and the text is just ignored",
            bodySecret.body.ignored,
            true
        );
        check("nothing written", fake.writes, writes);
    }

    console.log("\nWebhook: messages that are not payments");
    {
        const writes = fake.writes;
        const toOther = await smsPost(sms("149", { to: "5553", from: "6812" }));
        check("to another account: ignored", toOther.body.ignored, true);
        check(
            "exact reason",
            toOther.body.reason,
            "Not an incoming transfer to account 6812"
        );
        check("success false", toOther.body.success, false);

        const salary = await smsPost(
            "حوالة واردة راتب\nمبلغ:SAR 21000\nالى:6812"
        );
        check("salary: ignored", salary.body.ignored, true);

        const unparsed = await smsPost(
            "حوالة داخلية واردة بـSR 149\nمن5553;عبير العتيبي"
        );
        check(
            "no receiving account: unparsed",
            unparsed.body.reason,
            "unparsed"
        );
        check("... and not ignored", unparsed.body.ignored, undefined);

        const hundred = await smsPost(sms("100"));
        check("amount not allowed: ignored", hundred.body.ignored, true);
        check(
            "exact reason",
            hundred.body.reason,
            "Amount does not match any allowed product or service price"
        );
        check("nothing written", fake.writes, writes);
    }

    console.log("\nWebhook: no open order for the amount");
    {
        const writes = fake.writes;
        const none = await smsPost(sms("1610"));
        check("status", none.status, 200);
        check("needs the owner", none.body.needsOwnerReview, true);
        check("success false", none.body.success, false);
        check(
            "reason",
            none.body.reason,
            "No matching open order found in Notion"
        );
        check("no candidates", JSON.stringify(none.body.candidates), "[]");
        check("nothing written", fake.writes, writes);
    }

    console.log("\nWebhook: orders that must never match");
    {
        const seed = (id: string, extra: Json) =>
            fake.seed("ds-db-orders", {
                "رقم الطلب": { title: [{ text: { content: id } }] },
                المبلغ: { number: 299 },
                "حالة الدفع": { select: { name: "بانتظار التحويل البنكي" } },
                اختبار: { checkbox: false },
                ...extra,
            });
        seed("X-EXCLUDED", {
            "معرف المنتج أو الخدمة": {
                rich_text: [{ text: { content: "personal-financial-plan" } }],
            },
        });
        seed("X-TEST", { اختبار: { checkbox: true } });
        seed("X-INVOICED", {
            "رابط الفاتورة": { url: "https://invoice.example/x" },
        });
        seed("X-PAID", { "حالة الدفع": { select: { name: "مدفوع ومؤكد" } } });
        seed("X-OWNER", {
            "حالة الدفع": { select: { name: "بانتظار تأكيد المالك" } },
        });
        seed("X-OTHER-AMOUNT", { المبلغ: { number: 298 } });
        const writes = fake.writes;
        const none = await smsPost(sms("299"));
        check(
            "no candidate among them",
            JSON.stringify(none.body.candidates),
            "[]"
        );
        check("needs the owner", none.body.needsOwnerReview, true);
        check("nothing written", fake.writes, writes);
    }

    // -----------------------------------------------------------------------
    console.log(
        "\nWebhook: exactly one open order with the amount and the name is settled"
    );
    // the sender is the order's customer, so the names match strictly
    const firstSms = sms("149", { name: "محمد أحمد" });
    const ref = smsRef(normalizeSmsText(firstSms));
    {
        const result = await smsPost(firstSms);
        const { year, month } = archiveFolders(new Date());
        check("status", result.status, 200);
        check("success", result.body.success, true);
        check("order number", result.body.orderNumber, "ORD-1");
        check("client name", result.body.clientName, "محمد أحمد");
        check("amount", result.body.amount, 149);
        check(
            "archive path",
            result.body.archivePath,
            `سجل العملاء/فواتير العملاء/${year}/${month}/ORD-1 - محمد أحمد`
        );

        const url = new URL(result.body.invoiceUrl);
        check(
            "invoice base",
            `${url.origin}${url.pathname}`,
            "https://invoice.qzzkc.com/ar"
        );
        check(
            "invoice orderNumber",
            url.searchParams.get("orderNumber"),
            "ORD-1"
        );
        check("invoice name", url.searchParams.get("name"), "محمد أحمد");
        check("invoice phone", url.searchParams.get("phone"), "0501234567");
        check(
            "invoice email",
            url.searchParams.get("email"),
            "client@example.com"
        );
        check("invoice item", url.searchParams.get("item"), "الخدمة");
        check("invoice amount", url.searchParams.get("amount"), "149");
        check(
            "city passed through (the owner had filled it in)",
            url.searchParams.get("city"),
            "الرياض"
        );

        const page = fake.order("ORD-1");
        check(
            "invoice link stored",
            prop(page, "رابط الفاتورة"),
            result.body.invoiceUrl
        );
        check("reference stored", prop(page, "مرجع إثبات الدفع"), ref);
        check("reference format", /^SMS-[0-9a-f]{16}$/.test(ref), true);
        check(
            "source stored",
            prop(page, "مصدر تأكيد الدفع"),
            "رسالة بنك الراجحي"
        );
        check(
            "confirmation time stored",
            Boolean(page?.properties["وقت تأكيد الدفع"].date.start),
            true
        );
        check(
            "normalised SMS kept in the notes",
            prop(page, "ملاحظات").includes(normalizeSmsText(firstSms)),
            true
        );

        check(
            "one archive root",
            fake.childPagesTitled("فواتير العملاء").length,
            1
        );
        check("one year page", fake.childPagesTitled(year).length, 1);
        check("one month page", fake.childPagesTitled(month).length, 1);
        const leaf = fake.childPagesTitled("ORD-1 - محمد أحمد");
        check("one order page", leaf.length, 1);
        check(
            "order page has the summary and the SMS",
            leaf[0].children.length >= 6,
            true
        );
        const client = fake
            .inSource("ds-db-clients")
            .find((p) => prop(p, "مفتاح المزامنة") === "0501234567");
        check(
            "client last contact refreshed",
            Boolean(client?.properties["تاريخ آخر تواصل"].date.start),
            true
        );

        // Make is told, once, that this order is paid by a bank SMS
        const told = noticesFor("ORD-1");
        const sent = told[0];
        check("Make is told once", told.length, 1);
        check("... at the webhook", sent?.url, MAKE_URL);
        check(
            "... with exactly the agreed fields (the invoice PDF's two included)",
            Object.keys(sent?.payload ?? {})
                .sort()
                .join(","),
            "confirmed_at,invoice_filename,invoice_pdf_base64,order_id,order_type,payment_status,sheet_token,source"
        );
        check("... order_type", sent?.payload.order_type, "payment_confirmed");
        check("... order_id", sent?.payload.order_id, "ORD-1");
        check(
            "... payment_status",
            sent?.payload.payment_status,
            "مدفوع ومؤكد"
        );
        check("... source: a bank SMS", sent?.payload.source, "sms");
        check("... sheet_token", sent?.payload.sheet_token, MAKE_TOKEN);
        check(
            "... confirmed_at is the time written to the order",
            sent?.payload.confirmed_at,
            page?.properties["وقت تأكيد الدفع"].date.start
        );
        check(
            "... the invoice PDF is the one made for this order",
            Buffer.from(sent?.payload.invoice_pdf_base64 ?? "", "base64")
                .toString()
                .split("\n")[1],
            "% fake invoice ORD-1"
        );
        check(
            "... and is named after the order and the client",
            sent?.payload.invoice_filename,
            "ORD-1 - محمد أحمد.pdf"
        );
    }

    console.log("\nWebhook: the same SMS again changes nothing");
    {
        const pagesBefore = fake.pages.size;
        const again = await smsPost(firstSms);
        check("success", again.body.success, true);
        check("alreadyProcessed", again.body.alreadyProcessed, true);
        check("order number", again.body.orderNumber, "ORD-1");
        check(
            "invoice url",
            again.body.invoiceUrl,
            prop(fake.order("ORD-1"), "رابط الفاتورة")
        );
        check("no new pages", fake.pages.size, pagesBefore);

        // the same message with other line breaks is the same SMS
        const crlf = await smsPost(firstSms.split("\n").join("\r\n"));
        check("CRLF copy: alreadyProcessed", crlf.body.alreadyProcessed, true);
        check("no new pages", fake.pages.size, pagesBefore);
        check("neither tells Make again", noticesFor("ORD-1").length, 1);
    }

    console.log(
        "\nWebhook: an archive that was never filed is completed on a repeat"
    );
    {
        // pretend the first run died after writing the order
        for (const page of [...fake.pages.values()]) {
            if (page.parent.page_id) fake.pages.delete(page.id);
        }
        check(
            "archive gone",
            fake.childPagesTitled("فواتير العملاء").length,
            0
        );
        const again = await smsPost(firstSms);
        check("alreadyProcessed", again.body.alreadyProcessed, true);
        check(
            "archive rebuilt once",
            fake.childPagesTitled("فواتير العملاء").length,
            1
        );
        check(
            "order page rebuilt once",
            fake.childPagesTitled("ORD-1 - محمد أحمد").length,
            1
        );
        check(
            "completing the archive tells Make nothing",
            noticesFor("ORD-1").length,
            1
        );
    }

    console.log("\nWebhook: two identical SMS at the same moment");
    {
        await syncPost(order("ORD-9", "P1", { Name: "نورة السبيعي" }));
        const text = sms("89", {
            from: "7000",
            name: "نورة السبيعي",
            time: "26/12/3 10:00",
        });
        const [a, b] = await Promise.all([smsPost(text), smsPost(text)]);
        const settled = [a, b].filter((r) => r.body.alreadyProcessed !== true);
        check("one settles it", settled.length, 1);
        check(
            "the other is a repeat",
            [a, b].filter((r) => r.body.alreadyProcessed === true).length,
            1
        );
        check(
            "one order page in the archive",
            fake.childPagesTitled("ORD-9 - نورة السبيعي").length,
            1
        );
        check(
            "one archive root",
            fake.childPagesTitled("فواتير العملاء").length,
            1
        );
        check("Make is told once", noticesFor("ORD-9").length, 1);
        check(
            "... by a bank SMS",
            noticesFor("ORD-9")[0]?.payload.source,
            "sms"
        );
    }

    console.log(
        "\nWebhook: two open orders match the amount and the name strictly"
    );
    {
        await syncPost(order("ORD-2", "P3", { Name: "سارة" }));
        await syncPost(
            order("ORD-3", "P3", { Name: "عبير العتيبي", Phone: "0500000003" })
        );
        await syncPost(
            order("ORD-3B", "P3", {
                Name: "عبير محمد العتيبي",
                Phone: "0500000013",
            })
        );
        const writes = fake.writes;
        const result = await smsPost(
            sms("199", { name: "عبير العتيبي", time: "26/12/4 12:00" })
        );
        check("needs the owner", result.body.needsOwnerReview, true);
        check("success false", result.body.success, false);
        check(
            "reason",
            result.body.reason,
            "More than one order matches the amount and the sender name"
        );
        check(
            "candidates",
            JSON.stringify(result.body.candidates),
            '["ORD-2","ORD-3","ORD-3B"]'
        );
        check(
            "the name only points at the likely ones",
            JSON.stringify(result.body.likelyOrderNumbers),
            '["ORD-3","ORD-3B"]'
        );
        check("no mail configured: none sent", result.body.emailSent, false);
        check("nothing written", fake.writes, writes);
        for (const id of ["ORD-2", "ORD-3", "ORD-3B"]) {
            check(
                `no invoice link on ${id}`,
                prop(fake.order(id), "رابط الفاتورة"),
                ""
            );
            check(
                `${id} still waits for the transfer`,
                prop(fake.order(id), "حالة الدفع"),
                "بانتظار التحويل البنكي"
            );
            check(`Make is told nothing of ${id}`, noticesFor(id).length, 0);
        }
    }

    console.log("\nWebhook: one shared word is not enough to settle an order");
    {
        await syncPost(
            order("ORD-10", "P10", {
                Name: "ريم عبد الله الشمري",
                Phone: "0500000010",
            })
        );
        const writes = fake.writes;
        const oneWord = await smsPost(
            sms("99", { name: "ريم", time: "26/12/8 10:00" })
        );
        const page = fake.order("ORD-10");
        check("needs the owner", oneWord.body.needsOwnerReview, true);
        check("not settled", oneWord.body.success, false);
        check(
            "reason",
            oneWord.body.reason,
            "No open order matches both the amount and the sender name"
        );
        check(
            "the order is still listed as a candidate",
            JSON.stringify(oneWord.body.candidates),
            '["ORD-10"]'
        );
        check(
            "the loose ranking still points at it",
            JSON.stringify(oneWord.body.likelyOrderNumbers),
            '["ORD-10"]'
        );
        check("nothing written", fake.writes, writes);
        check("no invoice link", prop(page, "رابط الفاتورة"), "");
        check("no reference", prop(page, "مرجع إثبات الدفع"), "");
        check(
            "still waits for the transfer",
            prop(page, "حالة الدفع"),
            "بانتظار التحويل البنكي"
        );

        check(
            "one shared word: Make is told nothing",
            noticesFor("ORD-10").length,
            0
        );

        // two words are enough, even when "عبد الله" is written joined
        const twoWords = sms("99", {
            name: "ريم عبدالله",
            time: "26/12/8 10:05",
        });
        const settled = await smsPost(twoWords);
        check("two shared words: settled", settled.body.success, true);
        check("... the right order", settled.body.orderNumber, "ORD-10");
        check("... paid", prop(page, "حالة الدفع"), "مدفوع ومؤكد");
        check(
            "... with the SMS reference",
            prop(page, "مرجع إثبات الدفع"),
            smsRef(normalizeSmsText(twoWords))
        );
        check(
            "Make is told once, and only for the settling SMS",
            noticesFor("ORD-10").length,
            1
        );
    }

    console.log(
        "\nWebhook: no sender name, or only an account number, is left for the owner"
    );
    {
        await syncPost(
            order("ORD-11", "P8", { Name: "هدى الزهراني", Phone: "0500000011" })
        );
        const writes = fake.writes;
        const page = fake.order("ORD-11");

        // "من5553;" has no name; the request's own sender is never a name to match
        const emptyName = await smsPost(
            sms("179", { name: "", time: "26/12/9 10:00" }),
            { sender: "هدى الزهراني" }
        );
        check(
            "empty name: needs the owner",
            emptyName.body.needsOwnerReview,
            true
        );
        check("... not settled", emptyName.body.success, false);
        check(
            "... reason",
            emptyName.body.reason,
            "The SMS has no sender name"
        );
        check(
            "... the order is a candidate",
            JSON.stringify(emptyName.body.candidates),
            '["ORD-11"]'
        );

        const accountOnly = await smsPost(
            [
                "حوالة داخلية واردة",
                "مبلغ:SAR 179",
                "الى:6812",
                "من:9753",
                "في:26-12-9 10:30",
            ].join("\n")
        );
        check(
            "account number as the sender: needs the owner",
            accountOnly.body.needsOwnerReview,
            true
        );
        check("... not settled", accountOnly.body.success, false);
        check(
            "... reason",
            accountOnly.body.reason,
            "The SMS has no sender name"
        );
        check("nothing written", fake.writes, writes);
        check("no invoice link", prop(page, "رابط الفاتورة"), "");
        check(
            "still waits for the transfer",
            prop(page, "حالة الدفع"),
            "بانتظار التحويل البنكي"
        );
        check("Make is told nothing", noticesFor("ORD-11").length, 0);
    }

    console.log("\nWebhook: a relative's name does not settle the order");
    {
        await syncPost(
            order("ORD-12", "achievement-compass", {
                Name: "منيرة الدوسري",
                Phone: "0500000012",
            })
        );
        const writes = fake.writes;
        const result = await smsPost(
            sms("1190", { name: "سلطان الدوسري", time: "26/12/10 10:00" })
        );
        check("needs the owner", result.body.needsOwnerReview, true);
        check("not settled", result.body.success, false);
        check(
            "reason",
            result.body.reason,
            "No open order matches both the amount and the sender name"
        );
        check(
            "the order is a candidate",
            JSON.stringify(result.body.candidates),
            '["ORD-12"]'
        );
        check(
            "but not a likely one",
            result.body.likelyOrderNumbers,
            undefined
        );
        check("nothing written", fake.writes, writes);
        check(
            "no invoice link",
            prop(fake.order("ORD-12"), "رابط الفاتورة"),
            ""
        );
        check("Make is told nothing", noticesFor("ORD-12").length, 0);
    }

    console.log(
        "\nWebhook: a late SMS for an order the owner confirmed by hand is linked to it"
    );
    {
        // two open orders of the same price: the bank's SMS for the first one's
        // payer must not settle the second one
        await syncPost(
            order("ORD-A", "labor-consulting-individuals", {
                Name: "نوف القحطاني",
                Phone: "0500000021",
            })
        );
        await syncPost(
            order("ORD-B", "labor-consulting-individuals", {
                Name: "ريما الحربي",
                Phone: "0500000022",
            })
        );
        await confirmByHand("ORD-A", 2);
        const a = fake.order("ORD-A");
        const b = fake.order("ORD-B");
        const invoiceA = prop(a, "رابط الفاتورة");
        check(
            "the owner's confirmation issued an invoice link",
            invoiceA !== "",
            true
        );
        check(
            "... with the MANUAL- reference",
            prop(a, "مرجع إثبات الدفع"),
            "MANUAL-ORD-A"
        );
        check("... and Make was told once", noticesFor("ORD-A").length, 1);
        check(
            "... as the owner's own confirmation",
            noticesFor("ORD-A")[0]?.payload.source,
            "manual"
        );
        check(
            "... at the time written to the order (2 hours ago)",
            noticesFor("ORD-A")[0]?.payload.confirmed_at,
            a?.properties["وقت تأكيد الدفع"].date.start
        );
        check(
            "ORD-B, not confirmed: Make is told nothing",
            noticesFor("ORD-B").length,
            0
        );

        const late = sms("490", {
            name: "نوف القحطاني",
            time: "26/12/11 10:00",
        });
        const lateRef = smsRef(normalizeSmsText(late));
        const pagesBefore = fake.pages.size;
        const writesBefore = fake.writes;
        const result = await smsPost(late);
        check("status", result.status, 200);
        check("success", result.body.success, true);
        check("linked, not settled", result.body.adopted, true);
        check("to ORD-A", result.body.orderNumber, "ORD-A");
        check("no invoice in the reply", result.body.invoiceUrl, undefined);
        check(
            "no page was created (no invoice, no archive entry)",
            fake.pages.size,
            pagesBefore
        );
        check("one write: the notes of ORD-A", fake.writes - writesBefore, 1);
        check(
            "ORD-A: invoice link unchanged",
            prop(a, "رابط الفاتورة"),
            invoiceA
        );
        check(
            "ORD-A: reference unchanged",
            prop(a, "مرجع إثبات الدفع"),
            "MANUAL-ORD-A"
        );
        check(
            "ORD-A: source unchanged",
            prop(a, "مصدر تأكيد الدفع"),
            "تأكيد يدوي من المالك (إيميل)"
        );
        check("ORD-A: still paid", prop(a, "حالة الدفع"), "مدفوع ومؤكد");
        const notes = prop(a, "ملاحظات");
        check(
            "ORD-A: the SMS reference is in the notes",
            notes.includes(lateRef),
            true
        );
        check(
            "ORD-A: the SMS text is in the notes",
            notes.includes(normalizeSmsText(late)),
            true
        );
        check(
            "ORD-A: the owner's own audit line is kept",
            notes.includes("MANUAL-ORD-A"),
            true
        );
        check("ORD-B: no invoice link", prop(b, "رابط الفاتورة"), "");
        check(
            "ORD-B: still waits for the transfer",
            prop(b, "حالة الدفع"),
            "بانتظار التحويل البنكي"
        );
        check("ORD-B: no reference", prop(b, "مرجع إثبات الدفع"), "");
        check("ORD-B: no notes", prop(b, "ملاحظات"), "");

        // the same SMS again, and with other line breaks
        const writesAfter = fake.writes;
        const pagesAfter = fake.pages.size;
        const again = await smsPost(late);
        check("repeat: alreadyProcessed", again.body.alreadyProcessed, true);
        check("repeat: still linked to ORD-A", again.body.orderNumber, "ORD-A");
        const crlf = await smsPost(late.split("\n").join("\r\n"));
        check("CRLF copy: alreadyProcessed", crlf.body.alreadyProcessed, true);
        check("repeat: nothing written", fake.writes, writesAfter);
        check("repeat: no new pages", fake.pages.size, pagesAfter);
        check(
            "repeat: the reference is in the notes once",
            prop(a, "ملاحظات").split(lateRef).length - 1,
            1
        );

        // a second payment of the same amount from the same person is another
        // transfer: ORD-A already has its bank SMS, ORD-B is not hers
        const writesBeforeSecond = fake.writes;
        const second = await smsPost(
            sms("490", { name: "نوف القحطاني", time: "26/12/11 11:00" })
        );
        check(
            "a second SMS: needs the owner",
            second.body.needsOwnerReview,
            true
        );
        check("... not settled", second.body.success, false);
        check("... nothing written", fake.writes, writesBeforeSecond);
        check(
            "... ORD-B still untouched",
            prop(b, "رابط الفاتورة") + prop(b, "مرجع إثبات الدفع"),
            ""
        );
        check(
            "the late SMS, its repeats and the second one tell Make nothing more",
            noticesFor("ORD-A").length + noticesFor("ORD-B").length,
            1
        );
    }

    console.log(
        "\nWebhook: only a confirmation from the last 72 hours takes a late SMS"
    );
    {
        await syncPost(
            order("ORD-C", "decisive-choice", {
                Name: "هيفاء الغامدي",
                Phone: "0500000023",
            })
        );
        await syncPost(
            order("ORD-D", "decisive-choice", {
                Name: "جواهر العمري",
                Phone: "0500000024",
            })
        );
        await confirmByHand("ORD-C", 100);
        await confirmByHand("ORD-D", 70);

        const writes = fake.writes;
        const old = await smsPost(
            sms("990", { name: "هيفاء الغامدي", time: "26/12/12 10:00" })
        );
        check(
            "confirmed 100 hours ago: left for the owner",
            old.body.needsOwnerReview,
            true
        );
        check("... not linked", old.body.adopted, undefined);
        check("... nothing written", fake.writes, writes);
        check(
            "... no SMS text in ORD-C's notes",
            prop(fake.order("ORD-C"), "ملاحظات").includes("نص الرسالة:"),
            false
        );

        const recent = await smsPost(
            sms("990", { name: "جواهر العمري", time: "26/12/12 10:05" })
        );
        check("confirmed 70 hours ago: linked", recent.body.adopted, true);
        check("... to ORD-D", recent.body.orderNumber, "ORD-D");
        check(
            "... the SMS text is in ORD-D's notes",
            prop(fake.order("ORD-D"), "ملاحظات").includes("نص الرسالة:"),
            true
        );

        // each was announced once, when the owner confirmed it, and the SMS
        // (left for the owner, or linked) added nothing
        for (const id of ["ORD-C", "ORD-D"]) {
            const told = noticesFor(id);
            check(`${id}: Make was told once`, told.length, 1);
            check(
                `${id}: ... by the owner's confirmation`,
                told[0]?.payload.source,
                "manual"
            );
            check(
                `${id}: ... at the time written to the order`,
                told[0]?.payload.confirmed_at,
                fake.order(id)?.properties["وقت تأكيد الدفع"].date.start
            );
        }
    }

    console.log(
        "\nWebhook: an open order and a hand-confirmed one both matching is left for the owner"
    );
    {
        await syncPost(
            order("ORD-E", "career-graduate", {
                Name: "أمل الشهري",
                Phone: "0500000025",
            })
        );
        await syncPost(
            order("ORD-F", "career-graduate", {
                Name: "أمل الشهري",
                Phone: "0500000025",
            })
        );
        await confirmByHand("ORD-F", 5);
        const writes = fake.writes;
        const result = await smsPost(
            sms("1265", { name: "أمل الشهري", time: "26/12/13 10:00" })
        );
        check("needs the owner", result.body.needsOwnerReview, true);
        check("not settled", result.body.success, false);
        check(
            "reason",
            result.body.reason,
            "An order confirmed by hand also matches the amount and the sender name"
        );
        check(
            "the open order is the candidate",
            JSON.stringify(result.body.candidates),
            '["ORD-E"]'
        );
        check("nothing written", fake.writes, writes);
        check(
            "ORD-E: no invoice link",
            prop(fake.order("ORD-E"), "رابط الفاتورة"),
            ""
        );
        check(
            "ORD-F: no SMS text in the notes",
            prop(fake.order("ORD-F"), "ملاحظات").includes("نص الرسالة:"),
            false
        );
        check(
            "ORD-E (open): Make is told nothing",
            noticesFor("ORD-E").length,
            0
        );
        check(
            "ORD-F (confirmed by hand): Make was told once, by the owner",
            noticesFor("ORD-F").length === 1 &&
                noticesFor("ORD-F")[0].payload.source === "manual",
            true
        );
    }

    console.log("\nWebhook: above AUTO_CONFIRM_MAX_AMOUNT the owner decides");
    {
        process.env.AUTO_CONFIRM_MAX_AMOUNT = "100";
        await syncPost(
            order("ORD-4", "P4", { Name: "خالد سعد", Phone: "0500000004" })
        );
        const text = sms("149", {
            from: "4444",
            name: "خالد سعد",
            time: "26/12/5 02:00",
        });
        const result = await smsPost(text);
        const page = fake.order("ORD-4");
        check("success", result.body.success, true);
        check("needs the owner", result.body.needsOwnerReview, true);
        check("order number", result.body.orderNumber, "ORD-4");
        check("no invoice url in the reply", result.body.invoiceUrl, undefined);
        check(
            "payment status",
            prop(page, "حالة الدفع"),
            "بانتظار تأكيد المالك"
        );
        check("no invoice link written", prop(page, "رابط الفاتورة"), "");
        check(
            "reference written",
            prop(page, "مرجع إثبات الدفع"),
            smsRef(normalizeSmsText(text))
        );
        check(
            "details in the notes",
            prop(page, "ملاحظات").includes("خالد سعد"),
            true
        );
        check(
            "not archived",
            fake.childPagesTitled("ORD-4 - خالد سعد").length,
            0
        );

        const pagesBefore = fake.pages.size;
        const again = await smsPost(text);
        check("repeat: alreadyProcessed", again.body.alreadyProcessed, true);
        check(
            "repeat: still needs the owner",
            again.body.needsOwnerReview,
            true
        );
        check("repeat: no new pages", fake.pages.size, pagesBefore);

        const other = await smsPost(
            sms("149", { from: "4445", time: "26/12/5 03:00" })
        );
        check(
            "the parked order is no longer a candidate",
            other.body.reason,
            "No matching open order found in Notion"
        );
        check(
            "parked, repeated and passed over: Make is told nothing",
            noticesFor("ORD-4").length,
            0
        );
        delete process.env.AUTO_CONFIRM_MAX_AMOUNT;
    }

    console.log("\nWebhook: Notion failures");
    {
        await syncPost(
            order("ORD-5", "P9", { Name: "ليلى القحطاني", Phone: "0500000005" })
        );
        const text = sms("299", {
            from: "5000",
            name: "ليلى القحطاني",
            time: "26/12/6 09:00",
        });

        fake.failNext("dataSources.query", 429, 1);
        const retried = await smsPost(text);
        check("a 429 is retried and succeeds", retried.body.success, true);
        check(
            "settled once",
            fake.childPagesTitled("ORD-5 - ليلى القحطاني").length,
            1
        );
        check(
            "Make is told once, although a Notion call was retried",
            noticesFor("ORD-5").length,
            1
        );

        await syncPost(
            order("ORD-6", "P9", { Name: "هند الحربي", Phone: "0500000006" })
        );
        const failingText = sms("299", {
            from: "5001",
            name: "هند الحربي",
            time: "26/12/6 10:00",
        });
        const logged: unknown[][] = [];
        const original = console.error;
        console.error = (...args: unknown[]) => void logged.push(args);
        fake.failNext("dataSources.query", 500, 3);
        const failed = await smsPost(failingText);
        console.error = original;
        check("three 5xx in a row: 500", failed.status, 500);
        check(
            "internal error body",
            JSON.stringify(failed.body),
            '{"success":false,"error":"internal"}'
        );
        const logText = JSON.stringify(logged);
        check("logged once", logged.length, 1);
        check(
            "log has the error class and status",
            logText.includes("APIResponseError") && logText.includes("500"),
            true
        );
        check(
            "log has no SMS text",
            logText.includes("هند") || logText.includes("SR 299"),
            false
        );
        check(
            "log has no secret",
            logText.includes(WEBHOOK_SECRET) || logText.includes(SYNC_SECRET),
            false
        );
        check(
            "a request that failed tells Make nothing",
            noticesFor("ORD-6").length,
            0
        );
    }

    console.log(
        "\nWebhook: a body with raw line breaks inside the string is accepted"
    );
    {
        await syncPost(
            order("ORD-7", "P5", { Name: "رهف الغامدي", Phone: "0500000007" })
        );
        const text = sms("129", {
            from: "5002",
            name: "رهف الغامدي",
            time: "26/12/7 09:00",
        });
        const raw = `{"text":"${text}","sender":"AlRajhiBank"}`; // real newlines inside the string
        const result = await post(rajhi, null, {
            headers: { "x-webhook-secret": WEBHOOK_SECRET },
            raw,
        });
        check("status", result.status, 200);
        check("settled", result.body.orderNumber, "ORD-7");
        check(
            "an empty city is left out of the invoice link",
            new URL(result.body.invoiceUrl).searchParams.has("city"),
            false
        );
        const escapedTwice = `{"text":${JSON.stringify(text.split("\n").join("\\n"))}}`;
        const again = await post(rajhi, null, {
            headers: { "x-webhook-secret": WEBHOOK_SECRET },
            raw: escapedTwice,
        });
        check(
            "double-escaped copy is the same SMS",
            again.body.alreadyProcessed,
            true
        );
        check("Make is told once", noticesFor("ORD-7").length, 1);
    }

    console.log("\nNotice to Make: everything it was told in this run");
    {
        const told = sheetCalls.map((call) => call.payload.order_id);
        const page = (id: string) => fake.order(id);
        const excluded = [
            "family-financial-plan",
            "personal-financial-plan",
            "private-financial-consulting",
        ];
        check(
            "exactly the orders settled by the owner or by a bank SMS",
            [...told].sort().join(","),
            "ORD-1,ORD-10,ORD-5,ORD-7,ORD-9,ORD-A,ORD-C,ORD-D,ORD-F"
        );
        check("none twice", new Set(told).size, told.length);
        check(
            "an invoice was made for exactly those orders, once each",
            [...pdfInvoices].sort().join(","),
            [...told].sort().join(",")
        );
        check(
            "every notice carries the PDF of its own order",
            sheetCalls.filter(
                (call) =>
                    Buffer.from(call.payload.invoice_pdf_base64 ?? "", "base64")
                        .toString()
                        .split("\n")[1] !==
                        `% fake invoice ${call.payload.order_id}` ||
                    !call.payload.invoice_filename?.startsWith(
                        `${call.payload.order_id} - `
                    )
            ).length,
            0
        );
        check(
            "all to the one webhook with the one token",
            sheetCalls.filter(
                (call) =>
                    call.url !== MAKE_URL ||
                    call.payload.sheet_token !== MAKE_TOKEN
            ).length,
            0
        );
        check(
            "every one is paid, with an invoice link",
            told.filter(
                (id) =>
                    prop(page(id), "حالة الدفع") !== "مدفوع ومؤكد" ||
                    prop(page(id), "رابط الفاتورة") === ""
            ).length,
            0
        );
        check(
            "the source sent is the source written",
            sheetCalls.filter(
                (call) =>
                    call.payload.source !==
                    (prop(page(call.payload.order_id), "مصدر تأكيد الدفع") ===
                    "رسالة بنك الراجحي"
                        ? "sms"
                        : "manual")
            ).length,
            0
        );
        check(
            "none is a test order or an excluded item",
            told.filter(
                (id) =>
                    flag(page(id), "اختبار") ||
                    prop(page(id), "اسم العميل").includes("اختبار") ||
                    excluded.includes(prop(page(id), "معرف المنتج أو الخدمة"))
            ).length,
            0
        );
    }

    console.log(`\n${checks - failures}/${checks} checks passed`);
    if (failures > 0) {
        console.error(`${failures} check(s) failed`);
        process.exit(1);
    }
}

main().catch((error) => {
    console.error(
        "test run crashed:",
        error instanceof Error ? error.stack : error
    );
    process.exit(1);
});
