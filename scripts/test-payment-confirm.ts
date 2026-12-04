/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * Offline checks of the owner's "payment received" flow: the email sent for a
 * new order, the signed link in it, and /api/payments/confirm (GET shows,
 * POST settles). Uses the in-memory fake Notion and a fake mailer: no network,
 * no credentials.
 *
 * Run with:  npx tsx scripts/test-payment-confirm.ts
 * Exits with status 1 when any check fails.
 */

import { createHmac } from "node:crypto";
import { writeFileSync } from "node:fs";

import { type Client } from "@notionhq/client";
import { NextRequest } from "next/server";

import { archiveFolders } from "../lib/notion/archive";
import { setNotionClientForTests } from "../lib/notion/client";
import { signPaymentToken } from "../lib/payments/link";
import { smsRef } from "../lib/rajhi/flow";
import { normalizeSmsText } from "../lib/rajhi/parseSms";
import { type Mail, setMailerForTests } from "../lib/server/mailer";
import { FakeNotion, type FakePage, textOfProp } from "./fakes/fakeNotion";

// ---------------------------------------------------------------------------
// Environment (dummy values; Notion and the mailer are replaced below)
// ---------------------------------------------------------------------------

const SYNC_SECRET = "test-sync-secret";
const WEBHOOK_SECRET = "test-webhook-secret";
const LINK_SECRET = "test-link-secret-0123456789abcdef";
const OWNER = "owner@example.com";

process.env.ORDER_SYNC_SECRET = SYNC_SECRET;
process.env.WEBHOOK_SECRET = WEBHOOK_SECRET;
process.env.PAYMENT_LINK_SECRET = LINK_SECRET;
process.env.OWNER_EMAIL = OWNER;
process.env.NOTION_ORDERS_DATABASE_ID = "db-orders";
process.env.NOTION_CLIENTS_DATABASE_ID = "db-clients";
process.env.NOTION_CLIENTS_PAGE_ID = "root-page";
for (const name of [
    "STORE_ACCOUNT_LAST4",
    "ALLOWED_AMOUNTS",
    "AUTO_CONFIRM_MAX_AMOUNT",
    "INVOICE_BASE_URL",
    "NODEMAILER_EMAIL",
    "NODEMAILER_PW",
]) {
    delete process.env[name];
}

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
              ? `"${v.replace(/\s+/g, " ").slice(0, 90)}${v.length > 90 ? "..." : ""}"`
              : String(v);
    console.log(
        `  ${ok ? "PASS" : "FAIL"}  ${label}: ${shown(actual)}` +
            (ok ? "" : `  (expected ${shown(expected)})`)
    );
}

const fake = new FakeNotion();
setNotionClientForTests(fake.client as unknown as Client);

/** Every mail the fake mailer was asked to send, and whether it should fail. */
const outbox: Mail[] = [];
let mailFails = false;
setMailerForTests(async (mail) => {
    if (mailFails) {
        throw Object.assign(new Error(`smtp refused ${mail.to}`), {
            code: "ECONNECTION",
        });
    }
    outbox.push(mail);
});

async function main() {
    const sync = (await import("../app/api/orders/sync/route")).POST;
    const rajhi = (await import("../app/api/webhooks/rajhi/route")).POST;
    const confirm = await import("../app/api/payments/confirm/route");

    // -- request helpers ------------------------------------------------------

    async function syncPost(body: unknown) {
        const response = await sync(
            new Request("http://localhost/api/orders/sync", {
                method: "POST",
                headers: {
                    "content-type": "application/json",
                    "x-sync-secret": SYNC_SECRET,
                },
                body: JSON.stringify(body),
            })
        );
        return {
            status: response.status,
            body: (await response.json()) as any,
        };
    }

    async function smsPost(text: string) {
        const response = await rajhi(
            new Request("http://localhost/api/webhooks/rajhi", {
                method: "POST",
                headers: {
                    "content-type": "application/json",
                    "x-webhook-secret": WEBHOOK_SECRET,
                },
                body: JSON.stringify({ text }),
            })
        );
        return {
            status: response.status,
            body: (await response.json()) as any,
        };
    }

    type Page = { status: number; html: string; headers: Headers };
    const DEFAULT_IP = "10.0.0.1";

    async function confirmGet(
        pathAndQuery: string,
        ip = DEFAULT_IP
    ): Promise<Page> {
        const response = await confirm.GET(
            new NextRequest(`http://localhost${pathAndQuery}`, {
                method: "GET",
                headers: { "x-forwarded-for": ip },
            })
        );
        return {
            status: response.status,
            html: await response.text(),
            headers: response.headers,
        };
    }

    async function confirmPost(
        form: Record<string, string> | string,
        options: { ip?: string; contentType?: string } = {}
    ): Promise<Page> {
        const body =
            typeof form === "string"
                ? form
                : new URLSearchParams(form).toString();
        const response = await confirm.POST(
            new NextRequest("http://localhost/api/payments/confirm", {
                method: "POST",
                headers: {
                    "content-type":
                        options.contentType ??
                        "application/x-www-form-urlencoded",
                    "x-forwarded-for": options.ip ?? DEFAULT_IP,
                },
                body,
            })
        );
        return {
            status: response.status,
            html: await response.text(),
            headers: response.headers,
        };
    }

    const order = (
        id: string,
        item: string,
        extra: Record<string, unknown> = {}
    ) => ({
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

    const prop = (page: FakePage | undefined, name: string) =>
        textOfProp(page?.properties[name]);

    /** The confirm link out of a mail's plain-text part. */
    function linkOf(mail: Mail): string {
        const match = /https:\/\/\S+\/api\/payments\/confirm\?\S+/.exec(
            mail.text
        );
        if (!match) throw new Error("no confirm link in the mail");
        return match[0];
    }
    /** Every confirm link in a mail's plain-text part, in the order listed. */
    const linksOf = (mail: Mail): string[] =>
        mail.text.match(/https:\/\/\S+\/api\/payments\/confirm\?\S+/g) ?? [];
    const pathOf = (link: string) => {
        const url = new URL(link);
        return `${url.pathname}${url.search}`;
    };
    const paramsOf = (link: string) => new URL(link).searchParams;
    const formOf = (link: string) => Object.fromEntries(paramsOf(link));

    // =========================================================================
    console.log("Email: a new order\n");
    const nastyName = 'محمد <script>alert(1)</script> & "x"';
    const nastyService = "<img src=x onerror=alert(1)> خدمة";
    let firstMail: Mail;
    let firstLink: string;
    {
        const result = await syncPost(
            order("ORD-E1", "P2", {
                Name: nastyName,
                Service: nastyService,
                Notes: "ملاحظة العميل",
            })
        );
        check("sync status", result.status, 200);
        check("created", result.body.created, true);
        check("emailSent", result.body.emailSent, true);
        check("one mail", outbox.length, 1);

        firstMail = outbox[0];
        firstLink = linkOf(firstMail);
        if (process.env.EMAIL_SAMPLE_PATH) {
            writeFileSync(
                process.env.EMAIL_SAMPLE_PATH,
                firstMail.html,
                "utf8"
            );
        }

        check("to the owner", firstMail.to, OWNER);
        check(
            "subject",
            firstMail.subject,
            "طلب جديد بانتظار التحويل | ORD-E1"
        );
        check(
            "right to left",
            firstMail.html.includes('<html lang="ar" dir="rtl">'),
            true
        );
        check("the button", firstMail.html.includes("وصلت الحوالة"), true);
        check(
            "the button links to the confirm page",
            firstMail.html.includes(
                'href="https://invoice.qzzkc.com/api/payments/confirm?o=ORD-E1&amp;e='
            ),
            true
        );
        check(
            "the warning names the account",
            firstMail.html.includes("المنتهي بـ 6812"),
            true
        );
        check("order number", firstMail.html.includes("ORD-E1"), true);
        check("phone", firstMail.html.includes("0501234567"), true);
        check(
            "email address",
            firstMail.html.includes("client@example.com"),
            true
        );
        check(
            "amount from the catalogue",
            firstMail.html.includes("149 ريال"),
            true
        );
        check(
            "order date in Riyadh time",
            firstMail.html.includes("2026-12-01 13:00"),
            true
        );
        check(
            "a plain-text part",
            firstMail.text.includes("ORD-E1") &&
                firstMail.text.includes("149 ريال"),
            true
        );

        check(
            "a script tag in the name is escaped",
            firstMail.html.includes("<script>"),
            false
        );
        check(
            "... as text",
            firstMail.html.includes("&lt;script&gt;alert(1)&lt;/script&gt;"),
            true
        );
        check(
            "quotes and ampersands too",
            firstMail.html.includes("&amp; &quot;x&quot;"),
            true
        );
        check(
            "an img tag in the service is escaped",
            firstMail.html.includes("<img"),
            false
        );
        check(
            "... as text",
            firstMail.html.includes("&lt;img src=x onerror=alert(1)&gt;"),
            true
        );

        const page = fake.order("ORD-E1");
        check(
            "the marker is in the notes",
            prop(page, "ملاحظات").includes("تم إرسال إيميل التأكيد | 2026-"),
            true
        );
        check(
            "the customer's note is kept",
            prop(page, "ملاحظات").startsWith("ملاحظة العميل"),
            true
        );
    }

    console.log("\nEmail: never twice for the same order");
    {
        const again = await syncPost(
            order("ORD-E1", "P2", {
                Name: nastyName,
                Service: nastyService,
                Notes: "ملاحظة العميل",
            })
        );
        check("a duplicate is not created", again.body.created, false);
        check("... and not mailed", again.body.emailSent, false);
        const changed = await syncPost(
            order("ORD-E1", "P2", {
                Name: nastyName,
                Service: nastyService,
                Email: "other@example.com",
            })
        );
        check("an update is not mailed", changed.body.emailSent, false);
        check("still one mail", outbox.length, 1);
        check(
            "the update did apply",
            prop(fake.order("ORD-E1"), "البريد الإلكتروني"),
            "other@example.com"
        );
    }

    console.log("\nEmail: orders that get none");
    {
        const before = outbox.length;
        const calls = fake.calls.length;
        const excluded = await syncPost(
            order("ORD-X1", "family-financial-plan")
        );
        check("excluded item: skipped", excluded.body.skipped, true);
        check("excluded item: no Notion calls", fake.calls.length, calls);
        const assessment = await syncPost({
            order_id: "AS-1",
            order_type: "assessment",
            Phone: "0555555555",
        });
        check("assessment: no email", assessment.body.emailSent, false);
        const test = await syncPost(
            order("ORD-T1", "P1", { Name: "عميل اختبار" })
        );
        check("test order: created", test.body.created, true);
        check("test order: no email", test.body.emailSent, false);
        const noteTest = await syncPost(
            order("ORD-T2", "P1", { Notes: "طلب اختبار" })
        );
        check("test notes: no email", noteTest.body.emailSent, false);
        const status = await syncPost({
            order_id: "ORD-E1",
            order_type: "transfer_reported",
        });
        check("status event: no email", status.body.emailSent, undefined);
        check("no mail for any of them", outbox.length, before);
        fake.order("ORD-E1")!.properties["حالة الدفع"] = {
            type: "select",
            select: { name: "بانتظار التحويل البنكي" },
        };
    }

    console.log("\nEmail: settings");
    {
        const owner = process.env.OWNER_EMAIL;
        delete process.env.OWNER_EMAIL;
        const none = await syncPost(order("ORD-N1", "P1", { Name: "أحمد" }));
        check("no OWNER_EMAIL: order still created", none.body.created, true);
        check("no OWNER_EMAIL: no email", none.body.emailSent, false);
        process.env.OWNER_EMAIL = "not an address";
        const bad = await syncPost(
            order("ORD-N2", "P1", { Name: "أحمد", Phone: "0500000002" })
        );
        check("invalid OWNER_EMAIL: no email", bad.body.emailSent, false);
        process.env.OWNER_EMAIL = owner;
        check("no mail was sent", outbox.length, 1);

        // the marker is also what stops a mail: put one on an order and re-send it
        const mailCount = outbox.length;
        const marked = await syncPost(
            order("ORD-N3", "P1", {
                Phone: "0500000003",
                Notes: "تم إرسال إيميل التأكيد | 2026-01-01 00:00",
            })
        );
        check(
            "a marker already in the notes: created",
            marked.body.created,
            true
        );
        check(
            "a marker already in the notes: no email",
            marked.body.emailSent,
            false
        );
        check("no mail was sent", outbox.length, mailCount);
    }

    console.log("\nEmail: a failing mail never fails the sync");
    {
        const logged: unknown[][] = [];
        const original = console.error;
        console.error = (...args: unknown[]) => void logged.push(args);
        mailFails = true;
        const failed = await syncPost(
            order("ORD-F1", "P3", { Name: "هند", Phone: "0500000011" })
        );
        mailFails = false;
        console.error = original;

        check("status", failed.status, 200);
        check("success", failed.body.success, true);
        check("created", failed.body.created, true);
        check("emailSent is false", failed.body.emailSent, false);
        check(
            "no marker without a mail",
            prop(fake.order("ORD-F1"), "ملاحظات").includes("تم إرسال"),
            false
        );
        const logText = JSON.stringify(logged);
        check("logged once", logged.length, 1);
        check(
            "only the error kind is logged",
            logText.includes("ECONNECTION") &&
                logText.includes('"errorClass":"Error"'),
            true
        );
        check("not the address", logText.includes("example.com"), false);
        check("not the customer", logText.includes("هند"), false);

        const again = await syncPost(
            order("ORD-F1", "P3", { Name: "هند", Phone: "0500000011" })
        );
        check(
            "a repeat of it sends nothing (not created)",
            again.body.emailSent,
            false
        );
        check("the outbox did not grow", outbox.length, 1);
    }

    console.log("\nEmail: mail not configured at all");
    {
        setMailerForTests(null);
        const logged: unknown[][] = [];
        const original = console.error;
        console.error = (...args: unknown[]) => void logged.push(args);
        const result = await syncPost(
            order("ORD-F2", "P3", { Name: "ريم", Phone: "0500000012" })
        );
        console.error = original;
        check("status", result.status, 200);
        check("emailSent is false", result.body.emailSent, false);
        check(
            "the kind is logged",
            JSON.stringify(logged).includes("MailerConfigError"),
            true
        );
        setMailerForTests(async (mail) => {
            if (mailFails) throw new Error("smtp");
            outbox.push(mail);
        });
    }

    console.log("\nEmail: a create whose answer was lost still mails once");
    {
        const before = outbox.length;
        fake.failNext("pages.create", 500, 1, true);
        const result = await syncPost(
            order("ORD-L1", "P4", { Name: "لجين", Phone: "0500000013" })
        );
        check("status", result.status, 200);
        check("counted as created", result.body.created, true);
        check("mailed", result.body.emailSent, true);
        check("one mail", outbox.length, before + 1);
        check(
            "one page",
            fake
                .inSource("ds-db-orders")
                .filter((p) => prop(p, "رقم الطلب") === "ORD-L1").length,
            1
        );
    }

    console.log("\nEmail: only the marker fails to save");
    {
        const before = outbox.length;
        const logged: unknown[][] = [];
        const original = console.error;
        console.error = (...args: unknown[]) => void logged.push(args);
        fake.failNext("pages.update", 500, 3);
        const result = await syncPost(
            order("ORD-L2", "P4", { Name: "لمى", Phone: "0500000014" })
        );
        console.error = original;
        check("status", result.status, 200);
        check(
            "the mail went, so emailSent is true",
            result.body.emailSent,
            true
        );
        check("one mail", outbox.length, before + 1);
        check(
            "the marker failure was logged by kind",
            JSON.stringify(logged).includes("APIResponseError"),
            true
        );
    }

    console.log("\nEmail: no link secret, or no known price");
    {
        const secret = process.env.PAYMENT_LINK_SECRET;
        delete process.env.PAYMENT_LINK_SECRET;
        const before = outbox.length;
        const result = await syncPost(
            order("ORD-K1", "P5", { Name: "كريم", Phone: "0500000015" })
        );
        process.env.PAYMENT_LINK_SECRET = secret;
        const mail = outbox[before];
        check("the mail is still sent", result.body.emailSent, true);
        check(
            "no confirm link in it",
            mail.html.includes("/api/payments/confirm"),
            false
        );
        check(
            "it says the button is unavailable",
            mail.html.includes("زر التأكيد غير متاح"),
            true
        );
        check("no button", mail.html.includes("وصلت الحوالة"), false);
        check(
            "the order details are there",
            mail.html.includes("ORD-K1") && mail.html.includes("129 ريال"),
            true
        );

        const unknown = await syncPost(
            order("ORD-K2", "ZZ-9", { Name: "كريم", Phone: "0500000015" })
        );
        const noPrice = outbox[outbox.length - 1];
        check("unknown item: mailed", unknown.body.emailSent, true);
        check(
            "unknown item: amount is not invented",
            noPrice.html.includes("غير محدد"),
            true
        );
        check(
            "unknown item: no button",
            noPrice.html.includes("وصلت الحوالة"),
            false
        );
    }

    // =========================================================================
    console.log("\nLink: format");
    const secret = LINK_SECRET;
    const expiry = Number(paramsOf(firstLink).get("e"));
    {
        const url = new URL(firstLink);
        check(
            "path",
            `${url.origin}${url.pathname}`,
            "https://invoice.qzzkc.com/api/payments/confirm"
        );
        check(
            "parameters, in order",
            [...url.searchParams.keys()].join(","),
            "o,e,t"
        );
        check("o", url.searchParams.get("o"), "ORD-E1");
        const wanted = Math.floor(Date.now() / 1000) + 30 * 24 * 60 * 60;
        check("e is 30 days from now", Math.abs(expiry - wanted) < 15, true);
        const expected = createHmac("sha256", secret)
            .update(`v1|ORD-E1|14900|${expiry}`)
            .digest("base64url");
        check(
            "t = base64url(HMAC-SHA256(secret, v1|order|halalas|expiry))",
            url.searchParams.get("t"),
            expected
        );
        check(
            "t is URL-safe and unpadded",
            /^[A-Za-z0-9_-]{43}$/.test(expected),
            true
        );
    }

    console.log("\nConfirm page: GET");
    const pathE1 = pathOf(firstLink);
    {
        const writesBefore = fake.writes;
        const snapshot = JSON.stringify(fake.order("ORD-E1")!.properties);
        const page = await confirmGet(pathE1);
        check("status", page.status, 200);
        check("right to left", page.html.includes('lang="ar" dir="rtl"'), true);
        check(
            "a POST form",
            page.html.includes(
                '<form method="POST" action="/api/payments/confirm">'
            ),
            true
        );
        check("hidden o", page.html.includes('name="o" value="ORD-E1"'), true);
        check(
            "hidden e",
            page.html.includes(`name="e" value="${expiry}"`),
            true
        );
        check(
            "hidden t",
            page.html.includes(
                `name="t" value="${paramsOf(firstLink).get("t")}"`
            ),
            true
        );
        check("the button", page.html.includes("تأكيد استلام 149 ريال"), true);
        check(
            "a script in the name is escaped",
            page.html.includes("<script>"),
            false
        );
        check("... as text", page.html.includes("&lt;script&gt;"), true);
        check("cache-control", page.headers.get("cache-control"), "no-store");
        check("x-robots-tag", page.headers.get("x-robots-tag"), "noindex");
        check(
            "referrer-policy",
            page.headers.get("referrer-policy"),
            "no-referrer"
        );
        check(
            "content type",
            page.headers.get("content-type"),
            "text/html; charset=utf-8"
        );
        check(
            "no outside assets",
            /(?:src|href)="https?:/.test(page.html),
            false
        );
        check("no scripts", /<script/i.test(page.html), false);
        check("GET writes nothing", fake.writes, writesBefore);
        check(
            "GET changes no property",
            JSON.stringify(fake.order("ORD-E1")!.properties),
            snapshot
        );
        const repeat = await confirmGet(pathE1);
        check("GET twice is the same", repeat.html, page.html);
    }

    console.log("\nConfirm page: links that must not work look alike");
    {
        const writes = fake.writes;
        const t = paramsOf(firstLink).get("t")!;
        const flipped = t.slice(0, -1) + (t.endsWith("A") ? "B" : "A");
        const tampered = await confirmGet(
            `/api/payments/confirm?o=ORD-E1&e=${expiry}&t=${flipped}`
        );
        const unknown = await confirmGet(
            `/api/payments/confirm?o=ORD-NOPE&e=${expiry}&t=${t}`
        );
        const otherOrder = await confirmGet(
            `/api/payments/confirm?o=ORD-F1&e=${expiry}&t=${t}`
        );
        const otherExpiry = await confirmGet(
            `/api/payments/confirm?o=ORD-E1&e=${expiry + 1}&t=${t}`
        );
        check("tampered token: 400", tampered.status, 400);
        check(
            "tampered token: says invalid",
            tampered.html.includes("رابط غير صالح"),
            true
        );
        check("unknown order: the same page", unknown.html, tampered.html);
        check(
            "unknown order: the same status",
            unknown.status,
            tampered.status
        );
        check(
            "token of another order: the same page",
            otherOrder.html,
            tampered.html
        );
        check("changed expiry: the same page", otherExpiry.html, tampered.html);
        check(
            "no form on an error page",
            tampered.html.includes("<form"),
            false
        );
        check(
            "error pages carry the same headers",
            tampered.headers.get("cache-control") === "no-store" &&
                tampered.headers.get("x-robots-tag") === "noindex",
            true
        );

        const missing = await confirmGet(
            `/api/payments/confirm?o=ORD-E1&e=${expiry}`
        );
        check("missing token: invalid", missing.html, tampered.html);
        const junk = await confirmGet(
            `/api/payments/confirm?o=ORD%20E1&e=abc&t=!!`
        );
        check("malformed parameters: invalid", junk.html, tampered.html);

        const past = Math.floor(Date.now() / 1000) - 60;
        const oldToken = signPaymentToken(secret, "ORD-E1", 14900, past);
        const expired = await confirmGet(
            `/api/payments/confirm?o=ORD-E1&e=${past}&t=${oldToken}`
        );
        check("expired: 410", expired.status, 410);
        check(
            "expired: says so",
            expired.html.includes("انتهت صلاحية الرابط"),
            true
        );

        // the amount changed after the email went out
        const page = fake.order("ORD-E1")!;
        page.properties["المبلغ"] = { type: "number", number: 199 };
        const changed = await confirmGet(pathE1);
        check("amount changed: invalid", changed.html, tampered.html);
        page.properties["المبلغ"] = { type: "number", number: 149 };
        check(
            "amount restored: works again",
            (await confirmGet(pathE1)).status,
            200
        );

        // validly signed links for orders that must not be settled
        const sign = (id: string, halalas: number) => {
            const e = Math.floor(Date.now() / 1000) + 3600;
            return `/api/payments/confirm?o=${id}&e=${e}&t=${signPaymentToken(secret, id, halalas, e)}`;
        };
        const seeded = (id: string, extra: Record<string, unknown>) =>
            fake.seed("ds-db-orders", {
                "رقم الطلب": { title: [{ text: { content: id } }] },
                المبلغ: { number: 149 },
                "حالة الدفع": { select: { name: "بانتظار التحويل البنكي" } },
                اختبار: { checkbox: false },
                ...extra,
            });
        seeded("ORD-X9", {
            "معرف المنتج أو الخدمة": {
                rich_text: [{ text: { content: "personal-financial-plan" } }],
            },
        });
        seeded("ORD-T9", { اختبار: { checkbox: true } });
        check(
            "a valid link for an excluded item: invalid",
            (await confirmGet(sign("ORD-X9", 14900))).html,
            tampered.html
        );
        check(
            "a valid link for a test order: invalid",
            (await confirmGet(sign("ORD-T9", 14900))).html,
            tampered.html
        );
        check(
            "a valid signature for an unknown order: invalid",
            (await confirmGet(sign("ORD-NOPE", 14900))).html,
            tampered.html
        );
        check("nothing was written", fake.writes, writes);
    }

    console.log("\nConfirm page: the link secret");
    {
        const saved = process.env.PAYMENT_LINK_SECRET;
        delete process.env.PAYMENT_LINK_SECRET;
        const get = await confirmGet(pathE1);
        const post = await confirmPost(formOf(firstLink));
        process.env.PAYMENT_LINK_SECRET = saved;
        check("GET without a secret: 503", get.status, 503);
        check("POST without a secret: 503", post.status, 503);
        check(
            "says it is unavailable",
            get.html.includes("الخدمة غير متاحة"),
            true
        );
        check(
            "the setting is not named",
            get.html.includes("PAYMENT_LINK_SECRET"),
            false
        );
        check(
            "nothing settled",
            prop(fake.order("ORD-E1"), "رابط الفاتورة"),
            ""
        );

        process.env.PAYMENT_LINK_SECRET = "too-short";
        const shortSecret = await confirmGet(pathE1);
        process.env.PAYMENT_LINK_SECRET = saved;
        check(
            "a secret under 16 characters counts as missing: 503",
            shortSecret.status,
            503
        );
    }

    // =========================================================================
    console.log("\nConfirm page: POST requests that must be refused");
    {
        const writes = fake.writes;
        const form = formOf(firstLink);
        const t = form.t;
        const bad = await confirmPost({
            ...form,
            t: t.slice(0, -1) + (t.endsWith("A") ? "B" : "A"),
        });
        check("tampered token: 400", bad.status, 400);
        check(
            "tampered token: invalid",
            bad.html.includes("رابط غير صالح"),
            true
        );
        const past = Math.floor(Date.now() / 1000) - 60;
        const expired = await confirmPost({
            o: "ORD-E1",
            e: String(past),
            t: signPaymentToken(secret, "ORD-E1", 14900, past),
        });
        check("expired: 410", expired.status, 410);
        check(
            "wrong amount in the signature: invalid",
            (
                await confirmPost({
                    o: "ORD-E1",
                    e: String(expiry),
                    t: signPaymentToken(secret, "ORD-E1", 19900, expiry),
                })
            ).status,
            400
        );
        check(
            "missing fields: 400",
            (await confirmPost({ o: "ORD-E1" })).status,
            400
        );
        check(
            "not a form: 415",
            (
                await confirmPost(JSON.stringify(form), {
                    contentType: "application/json",
                })
            ).status,
            415
        );
        check(
            "over 4 KB: 413",
            (
                await confirmPost(
                    `o=ORD-E1&e=${expiry}&t=${t}&pad=${"x".repeat(5000)}`
                )
            ).status,
            413
        );
        check("nothing was written", fake.writes, writes);
        check(
            "still not settled",
            prop(fake.order("ORD-E1"), "رابط الفاتورة"),
            ""
        );
    }

    console.log("\nConfirm page: POST settles once");
    const { year, month } = archiveFolders(new Date());
    {
        const form = formOf(firstLink);
        const done = await confirmPost(form);
        const page = fake.order("ORD-E1");

        check("status", done.status, 200);
        check("success heading", done.html.includes("تم تأكيد الدفع"), true);
        const invoiceUrl = prop(page, "رابط الفاتورة");
        check(
            "the invoice link is on the order",
            invoiceUrl.startsWith("https://invoice.qzzkc.com/ar?"),
            true
        );
        check(
            "the page offers it",
            done.html.includes(">فتح الفاتورة</a>"),
            true
        );
        check(
            "... as a link",
            done.html.includes(`href="${invoiceUrl.replace(/&/g, "&amp;")}"`),
            true
        );
        const inv = new URL(invoiceUrl);
        check(
            "invoice orderNumber",
            inv.searchParams.get("orderNumber"),
            "ORD-E1"
        );
        check("invoice amount", inv.searchParams.get("amount"), "149");
        check("invoice item", inv.searchParams.get("item"), nastyService);
        check(
            "the archive path is shown",
            done.html.includes(
                `سجل العملاء/فواتير العملاء/${year}/${month}/ORD-E1 - `
            ),
            true
        );
        check(
            "a script in the name is escaped",
            done.html.includes("<script>"),
            false
        );

        check("reference", prop(page, "مرجع إثبات الدفع"), "MANUAL-ORD-E1");
        check(
            "source",
            prop(page, "مصدر تأكيد الدفع"),
            "تأكيد يدوي من المالك (إيميل)"
        );
        check(
            "confirmation time",
            Boolean(page?.properties["وقت تأكيد الدفع"].date.start),
            true
        );
        check("payment status", prop(page, "حالة الدفع"), "مدفوع ومؤكد");
        check(
            "audit note",
            prop(page, "ملاحظات").includes(
                "تأكيد يدوي من المالك (إيميل) (MANUAL-ORD-E1)"
            ),
            true
        );
        check(
            "the email marker survived",
            prop(page, "ملاحظات").includes("تم إرسال إيميل التأكيد"),
            true
        );
        check(
            "the customer's note survived",
            prop(page, "ملاحظات").startsWith("ملاحظة العميل"),
            true
        );

        check(
            "one archive root",
            fake.childPagesTitled("فواتير العملاء").length,
            1
        );
        check("one year page", fake.childPagesTitled(year).length, 1);
        check("one month page", fake.childPagesTitled(month).length, 1);
        const leaf = fake.childPagesTitled(`ORD-E1 - ${nastyName}`);
        check("one order page", leaf.length, 1);
        check(
            "it has no SMS block",
            JSON.stringify(leaf[0].children).includes("نص رسالة البنك"),
            false
        );
        check(
            "it names the source",
            JSON.stringify(leaf[0].children).includes(
                "مصدر التأكيد: تأكيد يدوي من المالك (إيميل)"
            ),
            true
        );
        const client = fake
            .inSource("ds-db-clients")
            .find((p) => prop(p, "مفتاح المزامنة") === "0501234567");
        check(
            "the client's last contact is refreshed",
            Boolean(client?.properties["تاريخ آخر تواصل"].date.start),
            true
        );
    }

    console.log(
        "\nConfirm page: a second POST, and GET afterwards, are state (b)"
    );
    {
        const form = formOf(firstLink);
        const pages = fake.pages.size;
        const writes = fake.writes;
        const again = await confirmPost(form);
        check("status", again.status, 200);
        check(
            "says it was confirmed before",
            again.html.includes("تم التأكيد سابقاً"),
            true
        );
        check("no form", again.html.includes("<form"), false);
        check(
            "the invoice link",
            again.html.includes(">فتح الفاتورة</a>"),
            true
        );
        check(
            "no success heading",
            again.html.includes("تم تأكيد الدفع"),
            false
        );
        check("nothing new was created", fake.pages.size, pages);
        check("nothing was written", fake.writes, writes);

        const get = await confirmGet(pathE1);
        check("GET afterwards: status", get.status, 200);
        check(
            "GET afterwards: confirmed before",
            get.html.includes("تم التأكيد سابقاً"),
            true
        );
        check("GET afterwards: no form", get.html.includes("<form"), false);
        check(
            "GET afterwards: the invoice link",
            get.html.includes(">فتح الفاتورة</a>"),
            true
        );
        check("GET writes nothing", fake.writes, writes);
    }

    console.log("\nConfirm page: two presses at the same moment");
    {
        await syncPost(
            order("ORD-C1", "P1", { Name: "جود", Phone: "0500000021" })
        );
        const mail = outbox[outbox.length - 1];
        const form = formOf(linkOf(mail));
        const [a, b] = await Promise.all([
            confirmPost(form),
            confirmPost(form),
        ]);
        const settled = [a, b].filter((p) => p.html.includes("تم تأكيد الدفع"));
        const repeats = [a, b].filter((p) =>
            p.html.includes("تم التأكيد سابقاً")
        );
        check("one settles it", settled.length, 1);
        check("the other is a repeat", repeats.length, 1);
        check(
            "one order page in the archive",
            fake.childPagesTitled("ORD-C1 - جود").length,
            1
        );
        check(
            "one archive root",
            fake.childPagesTitled("فواتير العملاء").length,
            1
        );
        check(
            "reference",
            prop(fake.order("ORD-C1"), "مرجع إثبات الدفع"),
            "MANUAL-ORD-C1"
        );
    }

    console.log(
        "\nConfirm page: a failure leaves the order open and the press can be repeated"
    );
    {
        await syncPost(
            order("ORD-C2", "P1", { Name: "دانة", Phone: "0500000022" })
        );
        const form = formOf(linkOf(outbox[outbox.length - 1]));
        const logged: unknown[][] = [];
        const original = console.error;
        console.error = (...args: unknown[]) => void logged.push(args);
        fake.failNext("pages.create", 500, 3);
        const failed = await confirmPost(form);
        console.error = original;
        check("status", failed.status, 500);
        check("says it failed", failed.html.includes("حدث خطأ"), true);
        check(
            "no invoice link yet",
            prop(fake.order("ORD-C2"), "رابط الفاتورة"),
            ""
        );
        check(
            "still open",
            prop(fake.order("ORD-C2"), "حالة الدفع"),
            "بانتظار التحويل البنكي"
        );
        check(
            "only the kind was logged",
            JSON.stringify(logged).includes("APIResponseError") &&
                !JSON.stringify(logged).includes("دانة"),
            true
        );
        const retry = await confirmPost(form);
        check(
            "the repeat settles it",
            retry.html.includes("تم تأكيد الدفع"),
            true
        );
        check(
            "one order page in the archive",
            fake.childPagesTitled("ORD-C2 - دانة").length,
            1
        );
        check(
            "now paid",
            prop(fake.order("ORD-C2"), "حالة الدفع"),
            "مدفوع ومؤكد"
        );
    }

    console.log("\nConfirm page: rate limits");
    {
        const ip = "10.9.9.9";
        const form = { o: "ORD-NOPE", e: String(expiry), t: "x".repeat(43) };
        let last: Page | undefined;
        for (let i = 0; i < 20; i += 1) last = await confirmPost(form, { ip });
        check("20 POSTs are answered", last?.status, 400);
        const limited = await confirmPost(form, { ip });
        check("the 21st is refused", limited.status, 429);
        check(
            "with Retry-After",
            Number(limited.headers.get("retry-after")) > 0,
            true
        );
        check(
            "another address is not affected",
            (await confirmPost(form, { ip: "10.9.9.10" })).status,
            400
        );

        const getIp = "10.8.8.8";
        let lastGet: Page | undefined;
        for (let i = 0; i < 60; i += 1)
            lastGet = await confirmGet("/api/payments/confirm?o=x", getIp);
        check("60 GETs are answered", lastGet?.status, 400);
        check(
            "the 61st is refused",
            (await confirmGet("/api/payments/confirm?o=x", getIp)).status,
            429
        );
    }

    // =========================================================================
    console.log("\nSMS path: now sets مدفوع ومؤكد through the same function");
    {
        await syncPost(
            order("ORD-S1", "P10", {
                Name: "سلمى العتيبي",
                Phone: "0500000031",
            })
        );
        const mail = outbox[outbox.length - 1];
        const mailsBefore = outbox.length;
        const sms = [
            "حوالة داخلية واردة بـSR 99",
            "لـ6812",
            "من5553;سلمى العتيبي",
            "26/12/1 01:52",
        ].join("\n");
        const result = await smsPost(sms);
        const page = fake.order("ORD-S1");
        check("status", result.status, 200);
        check("settled", result.body.orderNumber, "ORD-S1");
        check(
            "a settled SMS sends the owner no review mail",
            outbox.length,
            mailsBefore
        );
        check("payment status", prop(page, "حالة الدفع"), "مدفوع ومؤكد");
        check(
            "reference",
            prop(page, "مرجع إثبات الدفع"),
            smsRef(normalizeSmsText(sms))
        );
        check("source", prop(page, "مصدر تأكيد الدفع"), "رسالة بنك الراجحي");
        check(
            "invoice link",
            prop(page, "رابط الفاتورة"),
            result.body.invoiceUrl
        );
        check(
            "the SMS text is in the notes",
            prop(page, "ملاحظات").includes("نص الرسالة:"),
            true
        );
        check(
            "the archive has the SMS text",
            JSON.stringify(
                fake.childPagesTitled("ORD-S1 - سلمى العتيبي")[0].children
            ).includes("نص رسالة البنك"),
            true
        );
        check(
            "archive path",
            result.body.archivePath,
            `سجل العملاء/فواتير العملاء/${year}/${month}/ORD-S1 - سلمى العتيبي`
        );

        const again = await smsPost(sms);
        check(
            "the same SMS again: alreadyProcessed",
            again.body.alreadyProcessed,
            true
        );

        const get = await confirmGet(pathOf(linkOf(mail)));
        check(
            "the email button afterwards: confirmed before",
            get.html.includes("تم التأكيد سابقاً"),
            true
        );
        const post = await confirmPost(formOf(linkOf(mail)));
        check(
            "... and pressing it changes nothing",
            post.html.includes("تم التأكيد سابقاً"),
            true
        );
        check(
            "reference is still the SMS one",
            prop(fake.order("ORD-S1"), "مرجع إثبات الدفع"),
            smsRef(normalizeSmsText(sms))
        );
    }

    console.log("\nSMS path: the owner can still confirm an order it parked");
    {
        process.env.AUTO_CONFIRM_MAX_AMOUNT = "100";
        await syncPost(
            order("ORD-P1", "P8", { Name: "بدر الشهري", Phone: "0500000041" })
        );
        const mail = outbox[outbox.length - 1];
        const sms = [
            "حوالة داخلية واردة بـSR 179",
            "لـ6812",
            "من4444;بدر الشهري",
            "26/12/2 02:00",
        ].join("\n");
        // no other open order costs 179, so ORD-P1 is the single candidate
        const parked = await smsPost(sms);
        delete process.env.AUTO_CONFIRM_MAX_AMOUNT;
        check("parked for the owner", parked.body.needsOwnerReview, true);
        check(
            "status is awaiting the owner",
            prop(fake.order("ORD-P1"), "حالة الدفع"),
            "بانتظار تأكيد المالك"
        );
        const review = outbox[outbox.length - 1];
        check(
            "the reply says the owner was emailed",
            parked.body.emailSent,
            true
        );
        check(
            "the owner is emailed about it",
            review.subject,
            "حوالة تحتاج مراجعتك"
        );
        check(
            "... the reason is the amount cap",
            review.html.includes("المبلغ أعلى من حد التأكيد التلقائي"),
            true
        );
        check(
            "... it lists the parked order, with one button",
            review.html.includes("ORD-P1") && linksOf(review).length === 1,
            true
        );
        check(
            "... whose link shows the confirm form",
            (await confirmGet(pathOf(linkOf(review)))).html.includes("<form"),
            true
        );
        const get = await confirmGet(pathOf(linkOf(mail)));
        check(
            "the link shows the confirm form",
            get.html.includes("<form"),
            true
        );
        const post = await confirmPost(formOf(linkOf(mail)));
        check(
            "pressing it settles the order",
            post.html.includes("تم تأكيد الدفع"),
            true
        );
        check(
            "payment status",
            prop(fake.order("ORD-P1"), "حالة الدفع"),
            "مدفوع ومؤكد"
        );
        check(
            "reference",
            prop(fake.order("ORD-P1"), "مرجع إثبات الدفع"),
            "MANUAL-ORD-P1"
        );
        check(
            "the SMS note is kept",
            prop(fake.order("ORD-P1"), "ملاحظات").includes(
                "بانتظار تأكيد المالك"
            ),
            true
        );
    }

    // =========================================================================
    // A bank SMS that does not settle an order by itself is left for the owner,
    // who gets one email with the candidate orders and a button for each.
    const REVIEW_SUBJECT = "حوالة تحتاج مراجعتك";
    const BUTTON = `${String.fromCodePoint(0x2705)} هذا الطلب`;
    const countOf = (text: string, part: string) => text.split(part).length - 1;
    const bankSms = (amount: string, name: string, time: string) =>
        [
            `حوالة داخلية واردة بـSR ${amount}`,
            "لـ6812",
            `من5553;${name}`,
            time,
        ].join("\n");
    const notesOf = (orderId: string) => prop(fake.order(orderId), "ملاحظات");
    const untouched = (orderId: string) =>
        prop(fake.order(orderId), "رابط الفاتورة") === "" &&
        prop(fake.order(orderId), "مرجع إثبات الدفع") === "" &&
        prop(fake.order(orderId), "حالة الدفع") === "بانتظار التحويل البنكي" &&
        !notesOf(orderId).includes("SMS-");

    console.log(
        "\nTransfer email: one shared word leaves the SMS for the owner"
    );
    {
        await syncPost(
            order("ORD-R1", "P9", {
                Name: "ريم عبد الله الشمري",
                Phone: "0500000051",
            })
        );
        await syncPost(
            order("ORD-R2", "P9", { Name: "سارة المطيري", Phone: "0500000052" })
        );
        const before = outbox.length;
        const sms = bankSms("299", "ريم", "26/12/20 10:00");
        const ref = smsRef(normalizeSmsText(sms));
        const result = await smsPost(sms);
        check("status", result.status, 200);
        check("left for the owner", result.body.needsOwnerReview, true);
        check("not settled", result.body.success, false);
        check("emailSent", result.body.emailSent, true);
        check("one mail", outbox.length, before + 1);

        const mail = outbox[outbox.length - 1];
        check("to the owner", mail.to, OWNER);
        check("subject", mail.subject, REVIEW_SUBJECT);
        check(
            "right to left",
            mail.html.includes('<html lang="ar" dir="rtl">'),
            true
        );
        check("the amount", mail.html.includes("299 ريال"), true);
        check("the sender as written", mail.html.includes(">ريم<"), true);
        check(
            "the SMS time in Riyadh time",
            mail.html.includes("2026-12-20 10:00 (توقيت الرياض)"),
            true
        );
        check(
            "the reason",
            mail.html.includes(
                "لا يوجد طلب مفتوح بنفس المبلغ يطابق اسم المحوِّل"
            ),
            true
        );
        check(
            "both open orders of that amount are listed",
            mail.html.includes("ORD-R1") && mail.html.includes("ORD-R2"),
            true
        );
        check(
            "the likelier one first",
            mail.html.indexOf("ORD-R1") < mail.html.indexOf("ORD-R2"),
            true
        );
        check(
            "with their customer names",
            mail.html.includes("ريم عبد الله الشمري") &&
                mail.html.includes("سارة المطيري"),
            true
        );
        check("and the service", mail.html.includes("الخدمة"), true);
        check("one button per order", countOf(mail.html, BUTTON), 2);
        check("... and a link in the plain-text part", linksOf(mail).length, 2);
        check(
            "no order was changed",
            untouched("ORD-R1") && untouched("ORD-R2"),
            true
        );

        check(
            "one review folder",
            fake.childPagesTitled("حوالات للمراجعة").length,
            1
        );
        const markers = fake.childPagesTitled(ref);
        check("one review page for this SMS", markers.length, 1);
        const markerText = JSON.stringify(markers[0].children);
        check(
            "... with no sender name and no SMS text",
            markerText.includes("ريم") || markerText.includes("SR 299"),
            false
        );

        const again = await smsPost(sms);
        check(
            "the same SMS again: still left",
            again.body.needsOwnerReview,
            true
        );
        check("... no second mail", outbox.length, before + 1);
        check("... the reply says none was sent", again.body.emailSent, false);
        check(
            "... still one review page",
            fake.childPagesTitled(ref).length,
            1
        );

        const links = linksOf(mail);
        check(
            "the first button is for ORD-R1",
            paramsOf(links[0]).get("o"),
            "ORD-R1"
        );
        check(
            "the second is for ORD-R2",
            paramsOf(links[1]).get("o"),
            "ORD-R2"
        );
        const get = await confirmGet(pathOf(links[0]));
        check(
            "a button shows the confirm form",
            get.html.includes("<form"),
            true
        );
        const post = await confirmPost(formOf(links[0]));
        check(
            "pressing it settles that order",
            post.html.includes("تم تأكيد الدفع"),
            true
        );
        check(
            "... by hand",
            prop(fake.order("ORD-R1"), "مرجع إثبات الدفع"),
            "MANUAL-ORD-R1"
        );
        check("... and only that one", untouched("ORD-R2"), true);

        // a sender name with markup is shown as text
        const nasty = await smsPost(
            bankSms(
                "299",
                'ريم <script>alert(1)</script> & "y" z',
                "26/12/20 11:00"
            )
        );
        const nastyMail = outbox[outbox.length - 1];
        check("markup in the name: mailed", nasty.body.emailSent, true);
        check("... no script tag", nastyMail.html.includes("<script>"), false);
        check(
            "... shown as text",
            nastyMail.html.includes("&lt;script&gt;alert(1)&lt;/script&gt;") &&
                nastyMail.html.includes("&amp; &quot;y&quot; z"),
            true
        );
    }

    console.log("\nTransfer email: an empty sender, or only an account number");
    {
        await syncPost(
            order("ORD-R3", "labor-consulting-individuals", {
                Name: "نوف القحطاني",
                Phone: "0500000053",
            })
        );
        const before = outbox.length;
        const empty = await smsPost(bankSms("490", "", "26/12/21 10:00"));
        const account = await smsPost(
            [
                "حوالة داخلية واردة",
                "مبلغ:SAR 490",
                "الى:6812",
                "من:9753",
                "في:26-12-21 10:30",
            ].join("\n")
        );
        check(
            "empty name: left for the owner",
            empty.body.needsOwnerReview,
            true
        );
        check(
            "account number: left for the owner",
            account.body.needsOwnerReview,
            true
        );
        check("one mail for each SMS", outbox.length, before + 2);
        for (const mail of outbox.slice(before)) {
            check("shown as not given", mail.html.includes("غير مذكور"), true);
            check(
                "the reason is the missing name",
                mail.html.includes("لا يوجد اسم محوِّل في الرسالة"),
                true
            );
            check(
                "the open order is listed with its button",
                mail.html.includes("ORD-R3") && linksOf(mail).length === 1,
                true
            );
        }
        check("ORD-R3 is untouched", untouched("ORD-R3"), true);
    }

    console.log("\nTransfer email: a relative's name");
    {
        await syncPost(
            order("ORD-R4", "achievement-compass", {
                Name: "منيرة الدوسري",
                Phone: "0500000054",
            })
        );
        const before = outbox.length;
        const result = await smsPost(
            bankSms("1190", "سلطان الدوسري", "26/12/22 10:00")
        );
        const mail = outbox[outbox.length - 1];
        check("left for the owner", result.body.needsOwnerReview, true);
        check("not settled", result.body.success, false);
        check("one mail", outbox.length, before + 1);
        check(
            "the sender as written",
            mail.html.includes("سلطان الدوسري"),
            true
        );
        check(
            "the order is listed with its button",
            mail.html.includes("ORD-R4") && linksOf(mail).length === 1,
            true
        );
        check("ORD-R4 is untouched", untouched("ORD-R4"), true);
    }

    console.log("\nTransfer email: two orders match the name strictly");
    {
        await syncPost(
            order("ORD-R5A", "decisive-choice", {
                Name: "عبير العتيبي",
                Phone: "0500000055",
            })
        );
        await syncPost(
            order("ORD-R5B", "decisive-choice", {
                Name: "عبير محمد العتيبي",
                Phone: "0500000056",
            })
        );
        const before = outbox.length;
        const result = await smsPost(
            bankSms("990", "عبير العتيبي", "26/12/23 10:00")
        );
        const mail = outbox[outbox.length - 1];
        check("left for the owner", result.body.needsOwnerReview, true);
        check("not settled", result.body.success, false);
        check("one mail", outbox.length, before + 1);
        check(
            "the reason",
            mail.html.includes("أكثر من طلب يطابق المبلغ واسم المحوِّل"),
            true
        );
        check(
            "both are listed, a button each",
            mail.html.includes("ORD-R5A") &&
                mail.html.includes("ORD-R5B") &&
                countOf(mail.html, BUTTON) === 2,
            true
        );
        check(
            "both are untouched",
            untouched("ORD-R5A") && untouched("ORD-R5B"),
            true
        );
    }

    console.log(
        "\nTransfer email: the SMS for an order the owner already confirmed (the original bug)"
    );
    {
        await syncPost(
            order("ORD-R6A", "career-graduate", {
                Name: "أمل الشهري",
                Phone: "0500000057",
            })
        );
        const buttonMail = outbox[outbox.length - 1];
        await syncPost(
            order("ORD-R6B", "career-graduate", {
                Name: "ريما الحربي",
                Phone: "0500000058",
            })
        );
        // the owner presses the button of the first order before the bank's SMS arrives
        const pressed = await confirmPost(formOf(linkOf(buttonMail)));
        check(
            "the owner confirmed ORD-R6A",
            pressed.html.includes("تم تأكيد الدفع"),
            true
        );
        const invoice = prop(fake.order("ORD-R6A"), "رابط الفاتورة");

        const mailsBefore = outbox.length;
        const pagesBefore = fake.pages.size;
        const sms = bankSms("1265", "أمل الشهري", "26/12/24 10:00");
        const result = await smsPost(sms);
        check("status", result.status, 200);
        check("linked, not settled", result.body.adopted, true);
        check("to ORD-R6A", result.body.orderNumber, "ORD-R6A");
        check("no invoice in the reply", result.body.invoiceUrl, undefined);
        check("no mail for the owner", outbox.length, mailsBefore);
        check(
            "no page was made (no invoice, no review page)",
            fake.pages.size,
            pagesBefore
        );
        check(
            "ORD-R6A: the invoice link is unchanged",
            prop(fake.order("ORD-R6A"), "رابط الفاتورة"),
            invoice
        );
        check(
            "ORD-R6A: still the owner's confirmation",
            prop(fake.order("ORD-R6A"), "مرجع إثبات الدفع"),
            "MANUAL-ORD-R6A"
        );
        check(
            "ORD-R6A: the SMS is in the notes",
            notesOf("ORD-R6A").includes("نص الرسالة:"),
            true
        );
        check(
            "ORD-R6B (same price, other customer) is untouched",
            untouched("ORD-R6B"),
            true
        );

        const again = await smsPost(sms);
        check(
            "the same SMS again: alreadyProcessed",
            again.body.alreadyProcessed,
            true
        );
        check("... still linked to ORD-R6A", again.body.orderNumber, "ORD-R6A");
        check(
            "... no mail, no page",
            outbox.length === mailsBefore && fake.pages.size === pagesBefore,
            true
        );

        const get = await confirmGet(pathOf(linkOf(buttonMail)));
        check(
            "the email button of ORD-R6A says it was confirmed before",
            get.html.includes("تم التأكيد سابقاً"),
            true
        );
    }

    console.log("\nTransfer email: a failing mail never fails the webhook");
    {
        await syncPost(
            order("ORD-R8", "career-jobseeker", {
                Name: "فهد الزهراني",
                Phone: "0500000059",
            })
        );
        const sms = bankSms("1610", "فهد", "26/12/25 10:00");
        const ref = smsRef(normalizeSmsText(sms));
        const before = outbox.length;
        const logged: unknown[][] = [];
        const original = console.error;
        console.error = (...args: unknown[]) => void logged.push(args);
        mailFails = true;
        const failed = await smsPost(sms);
        mailFails = false;
        console.error = original;

        check("status", failed.status, 200);
        check("still left for the owner", failed.body.needsOwnerReview, true);
        check("emailSent is false", failed.body.emailSent, false);
        check("no mail went out", outbox.length, before);
        check(
            "no review page without a mail",
            fake.childPagesTitled(ref).length,
            0
        );
        check("the order is as it was", untouched("ORD-R8"), true);
        const logText = JSON.stringify(logged);
        check(
            "logged once, by kind",
            logged.length === 1 && logText.includes('"errorClass":"Error"'),
            true
        );
        check(
            "not the address, the name or the SMS",
            logText.includes("example.com") ||
                logText.includes("فهد") ||
                logText.includes("SR 1610"),
            false
        );

        const retry = await smsPost(sms);
        check(
            "the same SMS delivered again mails it",
            retry.body.emailSent,
            true
        );
        check("one mail", outbox.length, before + 1);
        check("one review page", fake.childPagesTitled(ref).length, 1);

        // the cap parks an order: the order is written even when the mail fails
        process.env.AUTO_CONFIRM_MAX_AMOUNT = "100";
        await syncPost(
            order("ORD-R7", "career-develop", {
                Name: "ليلى القحطاني",
                Phone: "0500000062",
            })
        );
        const capSms = bankSms("1955", "ليلى القحطاني", "26/12/25 11:00");
        console.error = (...args: unknown[]) => void logged.push(args);
        mailFails = true;
        const capped = await smsPost(capSms);
        mailFails = false;
        console.error = original;
        delete process.env.AUTO_CONFIRM_MAX_AMOUNT;
        check("above the cap, mail failing: status", capped.status, 200);
        check("... needs the owner", capped.body.needsOwnerReview, true);
        check("... the mail did not go", capped.body.emailSent, false);
        check(
            "... the order is parked all the same",
            prop(fake.order("ORD-R7"), "حالة الدفع"),
            "بانتظار تأكيد المالك"
        );
    }

    console.log("\nTransfer email: only the review page fails to save");
    {
        await syncPost(
            order("ORD-R9", "project-map", {
                Name: "جود الحربي",
                Phone: "0500000063",
            })
        );
        const before = outbox.length;
        const logged: unknown[][] = [];
        const original = console.error;
        console.error = (...args: unknown[]) => void logged.push(args);
        fake.failNext("pages.create", 500, 3);
        const result = await smsPost(bankSms("1490", "جود", "26/12/26 10:00"));
        console.error = original;
        check("status", result.status, 200);
        check(
            "the mail went, so emailSent is true",
            result.body.emailSent,
            true
        );
        check("one mail", outbox.length, before + 1);
        check(
            "the failure was logged by kind",
            JSON.stringify(logged).includes("APIResponseError"),
            true
        );
    }

    console.log("\nTransfer email: no OWNER_EMAIL, and no link secret");
    {
        await syncPost(
            order("ORD-R10", "career-rebuild", {
                Name: "هيا القرني",
                Phone: "0500000064",
            })
        );
        const before = outbox.length;
        process.env.OWNER_EMAIL = "not an address";
        const invalid = await smsPost(bankSms("2645", "هيا", "26/12/27 10:00"));
        delete process.env.OWNER_EMAIL;
        const missing = await smsPost(bankSms("2645", "هيا", "26/12/27 10:05"));
        process.env.OWNER_EMAIL = OWNER;
        check(
            "an invalid OWNER_EMAIL: left for the owner",
            invalid.body.needsOwnerReview,
            true
        );
        check("... no mail", invalid.body.emailSent, false);
        check(
            "no OWNER_EMAIL: left for the owner",
            missing.body.needsOwnerReview,
            true
        );
        check("... no mail", missing.body.emailSent, false);
        check("the outbox did not grow", outbox.length, before);

        const secret = process.env.PAYMENT_LINK_SECRET;
        delete process.env.PAYMENT_LINK_SECRET;
        const noSecret = await smsPost(
            bankSms("2645", "هيا", "26/12/27 10:10")
        );
        process.env.PAYMENT_LINK_SECRET = secret;
        const mail = outbox[outbox.length - 1];
        check(
            "without a link secret the mail is still sent",
            noSecret.body.emailSent,
            true
        );
        check(
            "no confirm link in it",
            mail.html.includes("/api/payments/confirm"),
            false
        );
        check(
            "it says the button is unavailable",
            mail.html.includes("زر التأكيد غير متاح"),
            true
        );
        check("no button", mail.html.includes(BUTTON), false);
        check("the order is listed", mail.html.includes("ORD-R10"), true);
    }

    console.log(
        "\nTransfer email: at most five candidates, the likeliest first"
    );
    {
        const names: Array<[string, string]> = [
            ["ORD-M1", "سعد الحربي"],
            ["ORD-M2", "فهد القحطاني"],
            ["ORD-M3", "نايف العمري"],
            ["ORD-M4", "تركي الشهري"],
            ["ORD-M5", "بندر الغامدي"],
            ["ORD-M6", "ريم الزهراني"],
        ];
        for (const [index, [id, name]] of names.entries()) {
            await syncPost(
                order(id, "P9", { Name: name, Phone: `050000008${index}` })
            );
        }
        // P9 is 299: ORD-R1 and ORD-R2 were settled or left over above, so count
        // what is open now
        const open = fake
            .inSource("ds-db-orders")
            .filter(
                (page) =>
                    prop(page, "حالة الدفع") === "بانتظار التحويل البنكي" &&
                    page.properties["المبلغ"]?.number === 299 &&
                    prop(page, "رابط الفاتورة") === ""
            )
            .map((page) => prop(page, "رقم الطلب"));
        const before = outbox.length;
        const result = await smsPost(bankSms("299", "ريم", "26/12/28 10:00"));
        const mail = outbox[outbox.length - 1];
        check("one mail", outbox.length, before + 1);
        check(
            "every open order is a candidate in the reply",
            result.body.candidates.length,
            open.length
        );
        check("more than five are open", open.length > 5, true);
        check("five buttons", countOf(mail.html, BUTTON), 5);
        check("five links", linksOf(mail).length, 5);
        check(
            "the likeliest order comes first",
            mail.html.indexOf("ORD-M6") ===
                Math.min(
                    ...names
                        .map(([id]) => mail.html.indexOf(id))
                        .filter((i) => i >= 0)
                ),
            true
        );
        check(
            "the one the ranking keeps out is not listed",
            open.filter((id) => mail.html.includes(id)).length,
            5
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
