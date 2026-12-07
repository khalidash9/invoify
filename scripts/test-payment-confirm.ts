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

// First, so that Next's request scope can be entered (see the last checks).
import "./fakes/nextRuntime";

import { createHmac } from "node:crypto";
import { writeFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";

import { type Client } from "@notionhq/client";
import { NextRequest } from "next/server";
// Only to give the notice to Make a request to run inside; see the last checks.
import { workAsyncStorage } from "next/dist/server/app-render/work-async-storage.external";

import { archiveFolders } from "../lib/notion/archive";
import { setNotionClientForTests } from "../lib/notion/client";
import {
    MANUAL_PAYMENT_SOURCE,
    findOrderByNumber,
} from "../lib/notion/registry";
import {
    MAX_PDF_BYTES,
    invoiceBodyFromLink,
    invoiceFilename,
    makeInvoicePdf,
    setInvoicePdfRendererForTests,
} from "../lib/payments/invoicePdf";
import { signPaymentToken } from "../lib/payments/link";
import {
    SHEET_TIMEOUT_MS,
    type SheetPayload,
    SheetWebhookError,
    postToMake,
    setSheetSenderForTests,
} from "../lib/payments/notifySheet";
import { settleOrderPaid } from "../lib/payments/settle";
import { buildInvoiceUrl, smsRef } from "../lib/rajhi/flow";
import { normalizeSmsText } from "../lib/rajhi/parseSms";
import { InvoiceSchema } from "../lib/schemas";
import { type Mail, setMailerForTests } from "../lib/server/mailer";
import { applyPrefill, prefillFromQuery } from "../lib/urlPrefill";
import { FORM_DEFAULT_VALUES } from "../lib/variables";
import type { InvoiceType } from "../types";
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
// The notice to Make is on for the whole run, so every order settled below is
// announced to the fake sender (the last checks turn it off where they need it
// off). These are dummy values; nothing here can reach a real webhook.
const MAKE_URL = "https://hook.eu2.make.com/sheet-test-hook";
const MAKE_TOKEN = "sheet-token-test-0123456789";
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

/** Every notice the fake sender (Make's side) was handed, and how it behaves. */
type SheetCall = { url: string; payload: SheetPayload };
const sheetCalls: SheetCall[] = [];
let sheetMode: "ok" | "fail" | "throw" | "hang" = "ok";
setSheetSenderForTests((url, payload) => {
    sheetCalls.push({ url, payload });
    // The error text names the address and the token, to show they are not logged.
    const text = `no answer from ${url} for ${payload.sheet_token}`;
    if (sheetMode === "throw") {
        throw Object.assign(new Error(text), { code: "ENETUNREACH" });
    }
    if (sheetMode === "fail") {
        return Promise.reject(
            Object.assign(new Error(text), { code: "ECONNRESET" })
        );
    }
    // Make never answers.
    if (sheetMode === "hang") return new Promise<void>(() => undefined);
    return Promise.resolve();
});
const callsFor = (orderId: string) =>
    sheetCalls.filter((call) => call.payload.order_id === orderId);
/** Time for a notice that starts after a settle, and for logging its failure. */
const drain = () => new Promise<void>((resolve) => setTimeout(resolve, 15));

/**
 * Every invoice the fake renderer (in place of Chromium) was asked to make, and
 * how it behaves. Its "PDF" says which invoice it is, so a notice can be tied to
 * the order it was made for.
 */
type PdfCall = { body: InvoiceType; locale: string; origin: string };
const pdfCalls: PdfCall[] = [];
type PdfMode = "ok" | "fail" | "hang" | "junk" | "huge";
let pdfMode: PdfMode = "ok";
/** What the renderers that are "hanging" wait on: calling these lets them go on. */
const hungPdfs: Array<() => void> = [];
const releaseHungPdfs = () => hungPdfs.splice(0).forEach((go) => go());
const fakePdf = (invoiceNumber: string) =>
    new TextEncoder().encode(`%PDF-1.4\n% fake invoice ${invoiceNumber}\n`);
setInvoicePdfRendererForTests(async (body, locale, origin) => {
    pdfCalls.push({ body, locale, origin });
    if (pdfMode === "fail") {
        // The text has the client in it, to show that it is not logged.
        throw Object.assign(
            new Error(
                `Chromium crashed on ${body.receiver.name} ${body.receiver.email} ${body.receiver.phone}`
            ),
            { code: "EPIPE" }
        );
    }
    if (pdfMode === "hang") {
        await new Promise<void>((resolve) => void hungPdfs.push(resolve));
    }
    if (pdfMode === "junk") {
        return new TextEncoder().encode("<html>not a pdf</html>");
    }
    if (pdfMode === "huge") {
        const bytes = new Uint8Array(MAX_PDF_BYTES + 1);
        bytes.set(fakePdf("huge"));
        return bytes;
    }
    return fakePdf(body.details.invoiceNumber);
});
const pdfCallsFor = (orderId: string) =>
    pdfCalls.filter((call) => call.body.details.invoiceNumber === orderId);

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

    // =========================================================================
    // The notice to Make that marks the order's row in the Google Sheet. The
    // fake sender (at the top) stands in for Make. It has been on since the
    // first order, so every settle above went through it too: the last checks
    // look at everything it was told.
    const PAID = "مدفوع ومؤكد";
    const SHEET_KEYS =
        "confirmed_at,order_id,order_type,payment_status,sheet_token,source";
    const SHEET_KEYS_WITH_PDF =
        "confirmed_at,invoice_filename,invoice_pdf_base64,order_id,order_type,payment_status,sheet_token,source";
    const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
    const confirmedAtOf = (orderId: string): string | undefined =>
        fake.order(orderId)?.properties["وقت تأكيد الدفع"]?.date?.start;
    const press = (form: Record<string, string>, ip: string) =>
        confirmPost(form, { ip });
    const setEnv = (name: string, value: string | undefined) => {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
    };

    /** A new order, with the link and the form of the button in its owner mail. */
    async function openOrder(
        id: string,
        item: string,
        name: string,
        phone: string,
        extra: Record<string, unknown> = {}
    ) {
        await syncPost(order(id, item, { Name: name, Phone: phone, ...extra }));
        const link = linkOf(outbox[outbox.length - 1]);
        return { path: pathOf(link), form: formOf(link) };
    }

    /** Settles the order as the owner's button does, without the page. */
    async function settleDirect(orderId: string) {
        const current = await findOrderByNumber(orderId);
        if (!current || current.amount === null) throw new Error(orderId);
        return settleOrderPaid(
            current,
            MANUAL_PAYMENT_SOURCE,
            `MANUAL-${orderId}`,
            {
                amountHalalas: current.amount * 100,
                remitter: null,
                transferTime: null,
                evidenceText: null,
                outcome: "تم إصدار رابط الفاتورة",
            }
        );
    }

    /** `work`'s result, or undefined when it has not finished within `ms`. */
    async function within<T>(
        ms: number,
        work: Promise<T>
    ): Promise<T | undefined> {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const gaveUp = new Promise<undefined>((resolve) => {
            timer = setTimeout(() => resolve(undefined), ms);
        });
        try {
            return await Promise.race([work, gaveUp]);
        } finally {
            clearTimeout(timer);
        }
    }

    /** The error `work` fails with, or null when it succeeds. */
    async function failureOf(work: Promise<unknown>): Promise<Error | null> {
        try {
            await work;
            return null;
        } catch (error) {
            return error as Error;
        }
    }

    /**
     * One notice to Make, checked field by field. With the invoice PDF unless
     * `withPdf` is false, in which case neither PDF field is there at all.
     */
    function checkNotice(
        who: string,
        call: SheetCall | undefined,
        source: "manual" | "sms",
        withPdf = true
    ) {
        const sent = call?.payload;
        check(`${who}: the webhook URL`, call?.url, MAKE_URL);
        check(
            `${who}: exactly the agreed fields`,
            Object.keys(sent ?? {})
                .sort()
                .join(","),
            withPdf ? SHEET_KEYS_WITH_PDF : SHEET_KEYS
        );
        check(`${who}: order_type`, sent?.order_type, "payment_confirmed");
        check(`${who}: payment_status`, sent?.payment_status, PAID);
        check(`${who}: source`, sent?.source, source);
        check(`${who}: sheet_token`, sent?.sheet_token, MAKE_TOKEN);
        check(
            `${who}: confirmed_at is ISO 8601 in UTC`,
            ISO_UTC.test(sent?.confirmed_at ?? ""),
            true
        );
        check(
            `${who}: confirmed_at is the time written to the order`,
            sent?.confirmed_at,
            confirmedAtOf(sent?.order_id ?? "")
        );
        if (!withPdf) return;

        const id = sent?.order_id ?? "";
        const pdf = Buffer.from(sent?.invoice_pdf_base64 ?? "", "base64");
        check(
            `${who}: the PDF is the one made for this order`,
            pdf.toString("utf8"),
            `%PDF-1.4\n% fake invoice ${id}\n`
        );
        check(
            `${who}: ... in plain Base64`,
            pdf.toString("base64"),
            sent?.invoice_pdf_base64
        );
        check(
            `${who}: the file name`,
            sent?.invoice_filename,
            `${id} - ${prop(fake.order(id), "اسم العميل")}.pdf`
        );
    }

    console.log("\nNotice to Make: the owner's button sends one notice");
    {
        const ip = "10.20.0.1";
        const { path, form } = await openOrder(
            "ORD-W1",
            "P5",
            "وليد الفارس",
            "0500000101"
        );
        check("a new order tells Make nothing", callsFor("ORD-W1").length, 0);
        const opened = await confirmGet(path, ip);
        check(
            "opening the link shows the form",
            opened.html.includes("<form"),
            true
        );
        await drain();
        check("... and tells Make nothing", callsFor("ORD-W1").length, 0);

        const pressed = await press(form, ip);
        check(
            "pressing the button settles the order",
            pressed.html.includes("تم تأكيد الدفع"),
            true
        );
        check(
            "the order is paid",
            prop(fake.order("ORD-W1"), "حالة الدفع"),
            PAID
        );
        await drain();
        check("Make is told once", callsFor("ORD-W1").length, 1);
        checkNotice("ORD-W1", callsFor("ORD-W1")[0], "manual");

        const again = await press(form, ip);
        check(
            "a second press says it was confirmed before",
            again.html.includes("تم التأكيد سابقاً"),
            true
        );
        const reopened = await confirmGet(path, ip);
        check(
            "so does opening the link afterwards",
            reopened.html.includes("تم التأكيد سابقاً"),
            true
        );
        const direct = await settleDirect("ORD-W1");
        check("settling it again is 'already'", direct.status, "already");
        await drain();
        check("none of them tells Make again", callsFor("ORD-W1").length, 1);
    }

    console.log(
        "\nNotice to Make: two presses at the same moment send one notice"
    );
    {
        const ip = "10.20.0.2";
        const { form } = await openOrder(
            "ORD-W2",
            "P1",
            "نايف السهلي",
            "0500000102"
        );
        const pages = await Promise.all([press(form, ip), press(form, ip)]);
        check(
            "one press settles the order",
            pages.filter((p) => p.html.includes("تم تأكيد الدفع")).length,
            1
        );
        check(
            "the other is a repeat",
            pages.filter((p) => p.html.includes("تم التأكيد سابقاً")).length,
            1
        );
        await drain();
        check("Make is told once", callsFor("ORD-W2").length, 1);
    }

    console.log(
        "\nNotice to Make: a bank SMS that settles an order sends one notice"
    );
    {
        const ip = "10.20.0.3";
        const { form } = await openOrder(
            "ORD-W3",
            "P10",
            "نوره السبيعي",
            "0500000103"
        );
        const text = bankSms("99", "نوره السبيعي", "26/12/29 09:00");
        const settled = await smsPost(text);
        check("the SMS settles the order", settled.body.orderNumber, "ORD-W3");
        check(
            "the order is paid",
            prop(fake.order("ORD-W3"), "حالة الدفع"),
            PAID
        );
        await drain();
        check("Make is told once", callsFor("ORD-W3").length, 1);
        checkNotice("ORD-W3", callsFor("ORD-W3")[0], "sms");

        const repeat = await smsPost(text);
        check(
            "the same SMS again: alreadyProcessed",
            repeat.body.alreadyProcessed,
            true
        );
        const crlf = await smsPost(text.split("\n").join("\r\n"));
        check(
            "... with other line breaks too",
            crlf.body.alreadyProcessed,
            true
        );
        const late = await press(form, ip);
        check(
            "the owner's button afterwards: confirmed before",
            late.html.includes("تم التأكيد سابقاً"),
            true
        );
        await drain();
        check("none of them tells Make again", callsFor("ORD-W3").length, 1);
    }

    console.log("\nNotice to Make: nothing is sent without usable settings");
    {
        const ip = "10.20.0.4";
        const cases: Array<[string, string, string | undefined]> = [
            ["no URL", "MAKE_SHEET_WEBHOOK_URL", undefined],
            ["no token", "MAKE_SHEET_TOKEN", undefined],
            ["a blank URL", "MAKE_SHEET_WEBHOOK_URL", "   "],
            ["a blank token", "MAKE_SHEET_TOKEN", "   "],
            [
                "an http URL",
                "MAKE_SHEET_WEBHOOK_URL",
                "http://hook.eu2.make.com/x",
            ],
            [
                "a URL without a scheme",
                "MAKE_SHEET_WEBHOOK_URL",
                "hook.eu2.make.com/x",
            ],
            ["text that is not a URL", "MAKE_SHEET_WEBHOOK_URL", "not a url"],
        ];
        for (const [index, [label, name, value]] of cases.entries()) {
            const id = `ORD-W${10 + index}`;
            const { form } = await openOrder(
                id,
                "P7",
                "هشام الحارثي",
                `05000001${10 + index}`
            );
            const saved = process.env[name];
            setEnv(name, value);
            const pressed = await press(form, ip);
            setEnv(name, saved);
            await drain();
            check(
                `${label}: the order is settled all the same`,
                pressed.html.includes("تم تأكيد الدفع") &&
                    prop(fake.order(id), "حالة الدفع") === PAID,
                true
            );
            check(`${label}: Make is told nothing`, callsFor(id).length, 0);
            check(
                `${label}: no invoice PDF is made either`,
                pdfCallsFor(id).length,
                0
            );
        }
        check(
            "the settings are back",
            process.env.MAKE_SHEET_WEBHOOK_URL === MAKE_URL &&
                process.env.MAKE_SHEET_TOKEN === MAKE_TOKEN,
            true
        );
    }

    console.log(
        "\nNotice to Make: nothing is sent for a test order or an excluded item"
    );
    {
        // The routes refuse these before they settle anything, so they are
        // settled directly here, which is the only way they could get there.
        const tick = (id: string, ticked: boolean) => {
            fake.order(id)!.properties["اختبار"] = {
                type: "checkbox",
                checkbox: ticked,
            };
        };
        await syncPost(
            order("ORD-W20", "P5", { Name: "ماجد الرشيد", Phone: "0500000120" })
        );
        tick("ORD-W20", true);
        await syncPost(
            order("ORD-W21", "P5", { Name: "ماجد اختبار", Phone: "0500000121" })
        );
        tick("ORD-W21", false);
        await syncPost(
            order("ORD-W22", "P5", {
                Name: "ماجد الرشيد",
                Phone: "0500000122",
                Notes: "طلب اختبار",
            })
        );
        tick("ORD-W22", false);
        fake.seed("ds-db-orders", {
            "رقم الطلب": { title: [{ text: { content: "ORD-W23" } }] },
            "اسم العميل": { rich_text: [{ text: { content: "ماجد الرشيد" } }] },
            "معرف المنتج أو الخدمة": {
                rich_text: [{ text: { content: "personal-financial-plan" } }],
            },
            المبلغ: { number: 149 },
            "حالة الدفع": { select: { name: "بانتظار التحويل البنكي" } },
            اختبار: { checkbox: false },
        });
        await syncPost(
            order("ORD-W24", "P5", { Name: "ماجد الرشيد", Phone: "0500000124" })
        );

        const cases: Array<[string, string, boolean]> = [
            ["the test box ticked", "ORD-W20", false],
            ["a test marker in the name (box not ticked)", "ORD-W21", false],
            ["a test marker in the notes (box not ticked)", "ORD-W22", false],
            ["an excluded item", "ORD-W23", false],
            ["an ordinary order, for comparison", "ORD-W24", true],
        ];
        for (const [label, id, told] of cases) {
            const result = await settleDirect(id);
            await drain();
            check(`${label}: settled`, result.status, "settled");
            check(`${label}: paid`, prop(fake.order(id), "حالة الدفع"), PAID);
            check(
                `${label}: Make is told ${told ? "once" : "nothing"}`,
                callsFor(id).length,
                told ? 1 : 0
            );
            check(
                `${label}: the invoice PDF is ${told ? "made once" : "not made"}`,
                pdfCallsFor(id).length,
                told ? 1 : 0
            );
        }
    }

    console.log(
        "\nNotice to Make: not for an SMS that only parks, links or leaves an order"
    );
    {
        const ip = "10.20.0.5";

        // above the automatic maximum: the order is parked for the owner
        process.env.AUTO_CONFIRM_MAX_AMOUNT = "100";
        const parkedOrder = await openOrder(
            "ORD-W30",
            "P8",
            "عبدالعزيز المنصور",
            "0500000130"
        );
        const parkedSms = bankSms("179", "عبدالعزيز المنصور", "26/12/29 10:00");
        const parked = await smsPost(parkedSms);
        const parkedAgain = await smsPost(parkedSms);
        delete process.env.AUTO_CONFIRM_MAX_AMOUNT;
        check("parked for the owner", parked.body.needsOwnerReview, true);
        check(
            "... the order waits for the owner",
            prop(fake.order("ORD-W30"), "حالة الدفع"),
            "بانتظار تأكيد المالك"
        );
        check(
            "... the same SMS again is a repeat",
            parkedAgain.body.alreadyProcessed,
            true
        );
        await drain();
        check("... Make is told nothing", callsFor("ORD-W30").length, 0);
        check(
            "... and no invoice PDF is made",
            pdfCallsFor("ORD-W30").length,
            0
        );
        const confirmed = await press(parkedOrder.form, ip);
        check(
            "the owner then confirms it",
            confirmed.html.includes("تم تأكيد الدفع"),
            true
        );
        await drain();
        check("... and now Make is told once", callsFor("ORD-W30").length, 1);
        checkNotice("ORD-W30", callsFor("ORD-W30")[0], "manual");
        check("... with one invoice PDF", pdfCallsFor("ORD-W30").length, 1);

        // the owner confirmed first, and the bank's SMS comes late
        const adopted = await openOrder(
            "ORD-W31",
            "P9",
            "ثامر العنزي",
            "0500000131"
        );
        await press(adopted.form, ip);
        await drain();
        check(
            "confirmed by hand: Make is told once",
            callsFor("ORD-W31").length,
            1
        );
        const lateSms = bankSms("299", "ثامر العنزي", "26/12/29 11:00");
        const linked = await smsPost(lateSms);
        check("the late SMS is linked, not settled", linked.body.adopted, true);
        check("... to that order", linked.body.orderNumber, "ORD-W31");
        const linkedAgain = await smsPost(lateSms);
        check(
            "... and a repeat of it is a repeat",
            linkedAgain.body.alreadyProcessed,
            true
        );
        await drain();
        check(
            "neither tells Make again, and it is still the owner's notice",
            callsFor("ORD-W31").length === 1 &&
                callsFor("ORD-W31")[0].payload.source === "manual",
            true
        );
        check(
            "... and no second invoice PDF is made",
            pdfCallsFor("ORD-W31").length,
            1
        );

        // left for the owner: no open order has this name
        const before = sheetCalls.length;
        const pdfsBefore = pdfCalls.length;
        const left = await smsPost(
            bankSms("129", "زائر مجهول الاسم", "26/12/29 12:00")
        );
        await drain();
        check("left for the owner", left.body.needsOwnerReview, true);
        check("... Make is told nothing", sheetCalls.length - before, 0);
        check("... no invoice PDF is made", pdfCalls.length - pdfsBefore, 0);
    }

    console.log(
        "\nNotice to Make: nothing is sent when settling fails, one when the repeat works"
    );
    {
        const ip = "10.20.0.6";
        const logged: unknown[][] = [];
        const original = console.error;

        // the archive cannot be written
        const archive = await openOrder(
            "ORD-W32",
            "P1",
            "فيصل الهاجري",
            "0500000132"
        );
        console.error = (...args: unknown[]) => void logged.push(args);
        fake.failNext("pages.create", 500, 3);
        const failed = await press(archive.form, ip);
        await drain();
        console.error = original;
        check("the press fails", failed.status, 500);
        check("the order is as it was", untouched("ORD-W32"), true);
        check("Make is told nothing", callsFor("ORD-W32").length, 0);
        const retry = await press(archive.form, ip);
        check(
            "the repeat settles it",
            retry.html.includes("تم تأكيد الدفع"),
            true
        );
        await drain();
        check("Make is told once", callsFor("ORD-W32").length, 1);

        // the archive is written and the order itself cannot be
        const write = await openOrder(
            "ORD-W33",
            "P1",
            "فيصل الهاجري",
            "0500000133"
        );
        for (const page of fake.inSource("ds-db-clients")) {
            if (prop(page, "مفتاح المزامنة") === "0500000133") {
                fake.pages.delete(page.id);
            }
        }
        console.error = (...args: unknown[]) => void logged.push(args);
        fake.failNext("pages.update", 500, 3);
        const failedWrite = await press(write.form, ip);
        await drain();
        console.error = original;
        check("the press fails", failedWrite.status, 500);
        check(
            "the archive page was written",
            fake.childPagesTitled("ORD-W33 - فيصل الهاجري").length,
            1
        );
        check("... and the order is as it was", untouched("ORD-W33"), true);
        check("Make is told nothing", callsFor("ORD-W33").length, 0);
        check("no invoice PDF is made", pdfCallsFor("ORD-W33").length, 0);
        const retryWrite = await press(write.form, ip);
        check(
            "the repeat settles it",
            retryWrite.html.includes("تم تأكيد الدفع"),
            true
        );
        await drain();
        check("Make is told once", callsFor("ORD-W33").length, 1);
        check("with one invoice PDF", pdfCallsFor("ORD-W33").length, 1);
    }

    console.log("\nNotice to Make: a failing Make never fails the answer");
    {
        const ip = "10.20.0.7";
        const logged: unknown[][] = [];
        const original = console.error;
        const hidden = [MAKE_TOKEN, "make.com", "ORD-W4", "سعود", "ريان"];

        // the owner's button, with Make refusing the connection
        const button = await openOrder(
            "ORD-W40",
            "P1",
            "سعود البلوي",
            "0500000140"
        );
        console.error = (...args: unknown[]) => void logged.push(args);
        sheetMode = "fail";
        const pressed = await press(button.form, ip);
        await drain();
        sheetMode = "ok";
        console.error = original;
        check("the press is answered (200)", pressed.status, 200);
        check(
            "... with the success page",
            pressed.html.includes("تم تأكيد الدفع"),
            true
        );
        check(
            "the order is paid",
            prop(fake.order("ORD-W40"), "حالة الدفع"),
            PAID
        );
        check("one attempt, no retry", callsFor("ORD-W40").length, 1);
        const logText = JSON.stringify(logged);
        check(
            "logged once, by kind",
            logged.length === 1 &&
                logText.includes("[settle:sheet-webhook]") &&
                logText.includes('"errorClass":"Error"') &&
                logText.includes('"code":"ECONNRESET"'),
            true
        );
        check(
            "not the token, the address, the order or the customer",
            hidden.some((secret) => logText.includes(secret)),
            false
        );

        // a bank SMS, with Make refusing the connection
        await openOrder("ORD-W41", "P10", "ريان الشمراني", "0500000141");
        logged.length = 0;
        console.error = (...args: unknown[]) => void logged.push(args);
        sheetMode = "fail";
        const sms = await smsPost(
            bankSms("99", "ريان الشمراني", "26/12/29 13:00")
        );
        await drain();
        sheetMode = "ok";
        console.error = original;
        check("the SMS is answered (200)", sms.status, 200);
        check("... as settled", sms.body.orderNumber, "ORD-W41");
        check(
            "the order is paid",
            prop(fake.order("ORD-W41"), "حالة الدفع"),
            PAID
        );
        check("one attempt, no retry", callsFor("ORD-W41").length, 1);
        check("logged once", logged.length, 1);
        check(
            "not the token, the address, the order or the customer",
            hidden.some((secret) => JSON.stringify(logged).includes(secret)),
            false
        );

        // a sender that throws before it even returns a promise
        const thrown = await openOrder(
            "ORD-W42",
            "P1",
            "تركي المطيري",
            "0500000142"
        );
        logged.length = 0;
        console.error = (...args: unknown[]) => void logged.push(args);
        sheetMode = "throw";
        const afterThrow = await press(thrown.form, ip);
        await drain();
        sheetMode = "ok";
        console.error = original;
        check(
            "a throwing sender: the press is answered",
            afterThrow.status,
            200
        );
        check(
            "... with the success page",
            afterThrow.html.includes("تم تأكيد الدفع"),
            true
        );
        check("one attempt", callsFor("ORD-W42").length, 1);
        check(
            "logged once, by kind",
            logged.length === 1 &&
                JSON.stringify(logged).includes('"code":"ENETUNREACH"'),
            true
        );
    }

    console.log("\nNotice to Make: a Make that never answers holds nothing up");
    {
        const ip = "10.20.0.8";
        const stuck = await openOrder(
            "ORD-W43",
            "P1",
            "بدر الخالدي",
            "0500000143"
        );
        await openOrder("ORD-W44", "P10", "منال الدوسري", "0500000144");

        sheetMode = "hang";
        const pressed = await within(3000, press(stuck.form, ip));
        const sms = await within(
            3000,
            smsPost(bankSms("99", "منال الدوسري", "26/12/29 14:00"))
        );
        // the notices are made after the answers: let them reach the sender
        await drain();
        sheetMode = "ok";
        check("the press is answered", pressed?.status, 200);
        check(
            "... with the success page",
            pressed?.html.includes("تم تأكيد الدفع"),
            true
        );
        check(
            "the order is paid",
            prop(fake.order("ORD-W43"), "حالة الدفع"),
            PAID
        );
        check("the SMS is answered", sms?.status, 200);
        check("... as settled", sms?.body.orderNumber, "ORD-W44");
        check(
            "the order is paid",
            prop(fake.order("ORD-W44"), "حالة الدفع"),
            PAID
        );
        check(
            "each was handed to Make once",
            callsFor("ORD-W43").length + callsFor("ORD-W44").length,
            2
        );
    }

    // -- the invoice PDF ------------------------------------------------------
    const INVOICE_ORIGIN = "https://invoice.qzzkc.com";
    const sameJson = (a: unknown, b: unknown) =>
        isDeepStrictEqual(
            JSON.parse(JSON.stringify(a)),
            JSON.parse(JSON.stringify(b))
        );
    /** Runs `work` with console.error and console.warn collected, not printed. */
    async function logsOf(work: () => Promise<unknown>): Promise<unknown[][]> {
        const logged: unknown[][] = [];
        const { error, warn } = console;
        console.error = console.warn = (...args: unknown[]) =>
            void logged.push(args);
        try {
            await work();
        } finally {
            console.error = error;
            console.warn = warn;
        }
        return logged;
    }

    console.log("\nNotice to Make: the invoice PDF goes in the same call");
    {
        const ip = "10.20.1.1";
        const { form } = await openOrder(
            "ORD-W70",
            "P3",
            "أنس الشمري",
            "0500000170",
            { Service: "بنود العقد وحزمة المزايا", Email: "anas@example.com" }
        );
        // the owner has filled in the city on the order's page
        fake.order("ORD-W70")!.properties["المدينة"] = {
            type: "rich_text",
            rich_text: [{ plain_text: "جدة" }],
        };
        check("a new order makes no invoice", pdfCallsFor("ORD-W70").length, 0);
        await press(form, ip);
        await drain();

        check("one invoice is made", pdfCallsFor("ORD-W70").length, 1);
        const made = pdfCallsFor("ORD-W70")[0];
        const body = made?.body;
        check("... in Arabic", made?.locale, "ar");
        check(
            "... for this deployment's own origin",
            made?.origin,
            INVOICE_ORIGIN
        );
        check(
            "the invoice number is the order id",
            body?.details.invoiceNumber,
            "ORD-W70"
        );
        check("the customer's name", body?.receiver.name, "أنس الشمري");
        check("... email", body?.receiver.email, "anas@example.com");
        check("... phone", body?.receiver.phone, "0500000170");
        check("... city", body?.receiver.city, "جدة");
        check(
            "... country, as the link fills it in",
            body?.receiver.country,
            "السعودية"
        );
        check("one item", body?.details.items.length, 1);
        check(
            "... named as the order's service",
            body?.details.items[0].name,
            "بنود العقد وحزمة المزايا"
        );
        check("... one of it", body?.details.items[0].quantity, 1);
        check(
            "... at the order's amount",
            body?.details.items[0].unitPrice,
            199
        );
        check("... which is its total", body?.details.items[0].total, 199);
        check(
            "the sub total and the total are that amount",
            `${body?.details.subTotal}|${body?.details.totalAmount}`,
            "199|199"
        );
        check("in riyals", body?.details.currency, "SAR");
        check("no total in words", body?.details.totalAmountInWords, "");
        check("no notes", body?.details.additionalNotes, "");
        check(
            "the seller is the page's default seller",
            sameJson(body?.sender, FORM_DEFAULT_VALUES.sender),
            true
        );
        check(
            "the theme and the template are the page's defaults",
            sameJson(
                [body?.details.theme, body?.details.pdfTemplate],
                [
                    FORM_DEFAULT_VALUES.details.theme,
                    FORM_DEFAULT_VALUES.details.pdfTemplate,
                ]
            ),
            true
        );
        check(
            "no logo and no stamp of its own, so the default ones print",
            `${body?.details.invoiceLogo}|${body?.details.stamp}`,
            "|"
        );
        // dated with the day of the confirmation in Riyadh
        const confirmed = new Date(confirmedAtOf("ORD-W70") ?? "");
        const riyadh = new Date(confirmed.getTime() + 3 * 3_600_000);
        check(
            "dated with the day of the confirmation, in Riyadh",
            body?.details.invoiceDate,
            new Date(
                riyadh.getUTCFullYear(),
                riyadh.getUTCMonth(),
                riyadh.getUTCDate(),
                12
            ).toLocaleDateString("en-US", {
                year: "numeric",
                month: "long",
                day: "numeric",
            })
        );

        check("Make is told once", callsFor("ORD-W70").length, 1);
        checkNotice("ORD-W70", callsFor("ORD-W70")[0], "manual");

        // an order as the website sends it: no city, and an email the form
        // would refuse (over 30 characters). The PDF is made all the same.
        const longEmail = "reema.alotaibi.the.long.address@example.com";
        const lean = await openOrder(
            "ORD-W71",
            "P1",
            "ريما العتيبي",
            "0500000171",
            {
                Email: longEmail,
            }
        );
        await press(lean.form, ip);
        await drain();
        const leanBody = pdfCallsFor("ORD-W71")[0]?.body;
        check(
            "no city and a long email: the invoice is made",
            pdfCallsFor("ORD-W71").length,
            1
        );
        check(
            "... one the form's own rules would refuse",
            InvoiceSchema.safeParse(JSON.parse(JSON.stringify(leanBody)))
                .success,
            false
        );
        check(
            "... the email is printed in full",
            leanBody?.receiver.email,
            longEmail
        );
        check(
            "... the city is empty, not made up",
            leanBody?.receiver.city,
            ""
        );
        check("... and Make is told once", callsFor("ORD-W71").length, 1);
        checkNotice("ORD-W71", callsFor("ORD-W71")[0], "manual");
    }

    console.log(
        "\nInvoice PDF: the body is what the link fills in, as the route's schema reads it"
    );
    {
        const link = buildInvoiceUrl({
            orderNumber: "ORD-U1",
            name: "محمد أحمد",
            phone: "0501234567",
            email: "m@example.com",
            city: "الرياض",
            item: "استشارة مهنية",
            amountHalalas: 149050,
        });
        const cases: Array<[string, Date, string, string]> = [
            [
                "noon in Riyadh",
                new Date("2026-12-07T09:00:00.000Z"),
                "2026-12-07",
                "December 7, 2026",
            ],
            // 01:30 on the 8th in Riyadh, still the 7th on a clock in UTC
            [
                "after midnight in Riyadh",
                new Date("2026-12-07T22:30:00.000Z"),
                "2026-12-08",
                "December 8, 2026",
            ],
        ];
        // The day is the one in Riyadh whatever the clock of the server says
        // (Vercel's is UTC), and the invoice reads the same in any zone.
        const savedZone = process.env.TZ;
        for (const zone of [
            "UTC",
            "America/Los_Angeles",
            "Asia/Riyadh",
            "Pacific/Kiritimati",
        ]) {
            process.env.TZ = zone;
            for (const [label, now, day, text] of cases) {
                // What the page does with the link ...
                const search = new URL(link).searchParams;
                search.set("date", day);
                const patch = prefillFromQuery(search.toString(), now);
                const onPage = applyPrefill(
                    FORM_DEFAULT_VALUES as unknown as InvoiceType,
                    patch!
                );
                // ... then what the form posts to the route (JSON, with the
                // totals the charges context works out), and what the route's
                // schema makes of it
                const posted = JSON.parse(
                    JSON.stringify({
                        ...onPage,
                        details: {
                            ...onPage.details,
                            subTotal: 1490.5,
                            totalAmount: 1490.5,
                        },
                    })
                );
                const ours = invoiceBodyFromLink(link, now);
                check(
                    `${zone}, ${label}: the same as the page's invoice read by the route's schema`,
                    sameJson(ours, InvoiceSchema.parse(posted)),
                    true
                );
                check(
                    `${zone}, ${label}: dated`,
                    ours.details.invoiceDate,
                    text
                );
            }
        }
        if (savedZone === undefined) delete process.env.TZ;
        else process.env.TZ = savedZone;
        check(
            "the amount, with its halalas",
            invoiceBodyFromLink(link, new Date()).details.items[0].unitPrice,
            1490.5
        );
        check(
            "a link with nothing to fill in is an error, not an empty invoice",
            (() => {
                try {
                    invoiceBodyFromLink("not a link", new Date());
                    return "no error";
                } catch (error) {
                    return (error as Error).name;
                }
            })(),
            "TypeError"
        );
    }

    console.log("\nInvoice PDF: the file name");
    {
        check(
            "<order id> - <client name>.pdf",
            invoiceFilename("ORD-1", "محمد أحمد"),
            "ORD-1 - محمد أحمد.pdf"
        );
        check(
            "characters a file name cannot hold are dropped",
            invoiceFilename("ORD-2", 'a/b\\c:d*e?f"g<h>i|j\u0000k'),
            "ORD-2 - abcdefghijk.pdf"
        );
        check(
            "white space is collapsed",
            invoiceFilename("ORD-3", "  محمد \n\t  أحمد  "),
            "ORD-3 - محمد أحمد.pdf"
        );
        check("no name", invoiceFilename("ORD-4", ""), "ORD-4 - عميل.pdf");
        check(
            "nothing but unusable characters",
            invoiceFilename("ORD-5", "/:*"),
            "ORD-5 - عميل.pdf"
        );
        check(
            "a long name is cut to 60 characters",
            invoiceFilename("ORD-6", "ا".repeat(100)),
            `ORD-6 - ${"ا".repeat(60)}.pdf`
        );
        check(
            "... never in the middle of a character",
            invoiceFilename("ORD-7", "😀".repeat(70)),
            `ORD-7 - ${"😀".repeat(60)}.pdf`
        );
    }

    console.log("\nInvoice PDF: when there is none, and what is logged");
    {
        const link = buildInvoiceUrl({
            orderNumber: "ORD-U2",
            name: "ليان القرني",
            phone: "0500000199",
            email: "layan@example.com",
            city: "",
            item: "الخدمة",
            amountHalalas: 14900,
        });
        const input = {
            invoiceUrl: link,
            orderNumber: "ORD-U2",
            customerName: "ليان القرني",
            now: new Date(),
        };
        const hidden = ["ليان", "layan", "0500000199", "ORD-U2", MAKE_TOKEN];

        pdfMode = "ok";
        const fields = await makeInvoicePdf(input);
        check(
            "with a renderer that works: the two fields",
            `${fields?.invoice_filename}|${Buffer.from(fields?.invoice_pdf_base64 ?? "", "base64").toString()}`,
            "ORD-U2 - ليان القرني.pdf|%PDF-1.4\n% fake invoice ORD-U2\n"
        );

        const cases: Array<[string, PdfMode, string, string, number?]> = [
            ["the renderer fails", "fail", "Error", "EPIPE"],
            [
                "it makes something that is not a PDF",
                "junk",
                "InvoicePdfError",
                "NOT_PDF",
            ],
            [
                "it makes a PDF that is too large",
                "huge",
                "InvoicePdfError",
                "TOO_LARGE",
            ],
            ["it takes too long", "hang", "InvoicePdfError", "TIMEOUT", 30],
        ];
        for (const [label, mode, errorClass, code, timeoutMs] of cases) {
            pdfMode = mode;
            let result: unknown = "not run";
            const logged = await logsOf(async () => {
                // a plain timer keeps the process alive while the renderer hangs
                result = await within(
                    3000,
                    makeInvoicePdf(input, { timeoutMs })
                );
            });
            pdfMode = "ok";
            releaseHungPdfs();
            const logText = JSON.stringify(logged);
            check(`${label}: no PDF`, result, null);
            check(
                `... logged once, by kind`,
                logged.length === 1 &&
                    logText.includes("[settle:invoice-pdf]") &&
                    logText.includes(`"errorClass":"${errorClass}"`) &&
                    logText.includes(`"code":"${code}"`),
                true
            );
            check(
                "... nothing of the client, the order or the token",
                hidden.some((secret) => logText.includes(secret)),
                false
            );
        }

        const logged = await logsOf(async () => {
            check(
                "a link that is not one: no PDF",
                await makeInvoicePdf({ ...input, invoiceUrl: "not a link" }),
                null
            );
        });
        check("... logged once", logged.length, 1);
    }

    console.log("\nNotice to Make: no PDF, and the notice goes all the same");
    {
        const ip = "10.20.1.5";
        const hidden = [
            MAKE_TOKEN,
            "make.com",
            "سلمان",
            "salman@example.com",
            "0500000175",
            "ORD-W75",
        ];

        // the renderer fails (the owner's button)
        const button = await openOrder(
            "ORD-W75",
            "P1",
            "سلمان الغامدي",
            "0500000175",
            {
                Email: "salman@example.com",
            }
        );
        pdfMode = "fail";
        let pressed: Page | undefined;
        const logged = await logsOf(async () => {
            pressed = await press(button.form, ip);
            await drain();
        });
        pdfMode = "ok";
        check("the press is answered (200)", pressed?.status, 200);
        check(
            "... with the success page",
            pressed?.html.includes("تم تأكيد الدفع"),
            true
        );
        check(
            "the order is paid",
            prop(fake.order("ORD-W75"), "حالة الدفع"),
            PAID
        );
        check("the PDF was tried once", pdfCallsFor("ORD-W75").length, 1);
        check("Make is told once", callsFor("ORD-W75").length, 1);
        checkNotice("ORD-W75", callsFor("ORD-W75")[0], "manual", false);
        check(
            "logged once, by kind",
            logged.length === 1 &&
                JSON.stringify(logged).includes("[settle:invoice-pdf]") &&
                JSON.stringify(logged).includes('"code":"EPIPE"'),
            true
        );
        check(
            "nothing of the client, the order, the address or the token",
            hidden.some((secret) => JSON.stringify(logged).includes(secret)),
            false
        );

        // not a PDF (a bank SMS)
        await openOrder("ORD-W76", "P10", "عبير الدوسري", "0500000176");
        pdfMode = "junk";
        let junk: { status: number; body: any } | undefined;
        const loggedJunk = await logsOf(async () => {
            junk = await smsPost(
                bankSms("99", "عبير الدوسري", "26/12/29 15:00")
            );
            await drain();
        });
        pdfMode = "ok";
        check(
            "an SMS, the renderer's output is no PDF: settled",
            junk?.body.orderNumber,
            "ORD-W76"
        );
        checkNotice("ORD-W76", callsFor("ORD-W76")[0], "sms", false);
        check("... logged once", loggedJunk.length, 1);

        // too large
        const big = await openOrder(
            "ORD-W77",
            "P1",
            "حمد السبيعي",
            "0500000177"
        );
        pdfMode = "huge";
        await logsOf(async () => {
            await press(big.form, ip);
            await drain();
        });
        pdfMode = "ok";
        check(
            "a PDF over the limit is left out: Make is told once",
            callsFor("ORD-W77").length,
            1
        );
        checkNotice("ORD-W77", callsFor("ORD-W77")[0], "manual", false);

        // the PDF takes long: the answer does not wait for it, the notice follows it
        const slow = await openOrder(
            "ORD-W78",
            "P1",
            "ياسر الحربي",
            "0500000178"
        );
        pdfMode = "hang";
        const answered = await within(3000, press(slow.form, ip));
        await drain();
        check(
            "the press is answered while the PDF is still being made",
            answered?.html.includes("تم تأكيد الدفع"),
            true
        );
        check(
            "the order is paid",
            prop(fake.order("ORD-W78"), "حالة الدفع"),
            PAID
        );
        check("the PDF is being made", pdfCallsFor("ORD-W78").length, 1);
        check(
            "Make is not told yet: the notice follows the PDF",
            callsFor("ORD-W78").length,
            0
        );
        pdfMode = "ok";
        releaseHungPdfs();
        await drain();
        check(
            "when the PDF is there, Make is told once",
            callsFor("ORD-W78").length,
            1
        );
        checkNotice("ORD-W78", callsFor("ORD-W78")[0], "manual");
    }

    console.log("\nNotice to Make: the real sender");
    {
        const payload: SheetPayload = {
            order_type: "payment_confirmed",
            order_id: "ORD-W50",
            payment_status: PAID,
            confirmed_at: "2026-12-29T10:00:00.000Z",
            source: "manual",
            sheet_token: MAKE_TOKEN,
        };
        const seen: Array<{ url: string; init: RequestInit }> = [];
        const answering =
            (status: number): typeof fetch =>
            async (input, init) => {
                seen.push({ url: String(input), init: init ?? {} });
                return new Response(null, { status });
            };

        await postToMake(MAKE_URL, payload, { fetchImpl: answering(200) });
        const sent = seen[0];
        check("one request", seen.length, 1);
        check("to the webhook URL", sent?.url, MAKE_URL);
        check("a POST", sent?.init.method, "POST");
        check(
            "with a JSON content type",
            new Headers(sent?.init.headers).get("content-type"),
            "application/json"
        );
        check(
            "the body is the payload",
            sent?.init.body,
            JSON.stringify(payload)
        );
        check(
            "a redirect is not followed (the body carries the token)",
            sent?.init.redirect,
            "error"
        );
        check(
            "it can be given up on",
            sent?.init.signal instanceof AbortSignal,
            true
        );
        check("after 8 seconds", SHEET_TIMEOUT_MS, 8000);

        // with the invoice PDF, which is just two more fields of the same JSON
        const withPdf: SheetPayload = {
            ...payload,
            invoice_pdf_base64: Buffer.from("%PDF-1.4 x").toString("base64"),
            invoice_filename: "ORD-W50 - عميل.pdf",
        };
        await postToMake(MAKE_URL, withPdf, { fetchImpl: answering(200) });
        check(
            "with the PDF fields: the body is the payload, as one JSON",
            seen[seen.length - 1]?.init.body,
            JSON.stringify(withPdf)
        );

        for (const status of [201, 204]) {
            check(
                `HTTP ${status} is fine`,
                await failureOf(
                    postToMake(MAKE_URL, payload, {
                        fetchImpl: answering(status),
                    })
                ),
                null
            );
        }
        for (const status of [301, 400, 404, 429, 500, 503]) {
            const error = await failureOf(
                postToMake(MAKE_URL, payload, {
                    fetchImpl: answering(status),
                })
            );
            check(
                `HTTP ${status} fails, by its status`,
                error instanceof SheetWebhookError &&
                    error.code === `HTTP_${status}`,
                true
            );
        }
        const refusal = await failureOf(
            postToMake(MAKE_URL, payload, { fetchImpl: answering(500) })
        );
        check(
            "the error says nothing of the address or the token",
            [MAKE_TOKEN, "make.com"].some((part) =>
                refusal?.message.includes(part)
            ),
            false
        );

        const refused = Object.assign(new TypeError("fetch failed"), {
            code: "ECONNREFUSED",
        });
        const network = await failureOf(
            postToMake(MAKE_URL, payload, {
                fetchImpl: async () => {
                    throw refused;
                },
            })
        );
        check("a network error comes through as it is", network, refused);

        const neverAnswers: typeof fetch = (_input, init) =>
            new Promise<Response>((_resolve, reject) => {
                init?.signal?.addEventListener(
                    "abort",
                    () => reject(init?.signal?.reason),
                    { once: true }
                );
            });
        const started = Date.now();
        // a plain timer keeps the process alive; the one inside the signal does not
        const timedOut = await within(
            2000,
            failureOf(
                postToMake(MAKE_URL, payload, {
                    fetchImpl: neverAnswers,
                    timeoutMs: 30,
                })
            )
        );
        check(
            "a Make that never answers is given up on",
            timedOut?.name,
            "TimeoutError"
        );
        check("... soon", Date.now() - started < 1500, true);
    }

    console.log("\nNotice to Make: inside a request it waits for the response");
    {
        const ip = "10.20.0.9";
        // A request scope as Next sets it up, whose `after` only collects the work.
        const scheduled: Array<() => Promise<void>> = [];
        const inRequest = (after: (task: () => Promise<void>) => void) =>
            ({ afterContext: { after } }) as never;

        const first = await openOrder(
            "ORD-W60",
            "P1",
            "رائد الزهراني",
            "0500000160"
        );
        const pressed = await workAsyncStorage.run(
            inRequest((task) => void scheduled.push(task)),
            () => press(first.form, ip)
        );
        check(
            "the press is answered",
            pressed.html.includes("تم تأكيد الدفع"),
            true
        );
        check("Make has not been called yet", callsFor("ORD-W60").length, 0);
        check("the notice waits in `after`", scheduled.length, 1);
        await scheduled[0]?.();
        check(
            "run after the response, Make is told once",
            callsFor("ORD-W60").length,
            1
        );
        checkNotice("ORD-W60", callsFor("ORD-W60")[0], "manual");

        // where `after` cannot wait (no waitUntil) it throws: the notice starts at once
        const second = await openOrder(
            "ORD-W61",
            "P1",
            "رائد الزهراني",
            "0500000161"
        );
        const unavailable = await workAsyncStorage.run(
            inRequest(() => {
                throw new Error("`after` cannot wait here");
            }),
            () => press(second.form, ip)
        );
        check(
            "no way to wait: the press is still answered",
            unavailable.html.includes("تم تأكيد الدفع"),
            true
        );
        await drain();
        check(
            "... and the notice starts at once",
            callsFor("ORD-W61").length,
            1
        );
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
        check("a good many orders were announced", told.length >= 20, true);
        check("none twice", new Set(told).size, told.length);
        check(
            "all to the one webhook with the one token",
            sheetCalls.filter(
                (call) =>
                    call.url !== MAKE_URL ||
                    call.payload.sheet_token !== MAKE_TOKEN
            ).length,
            0
        );
        const withoutPdf = sheetCalls.filter(
            (call) => call.payload.invoice_pdf_base64 === undefined
        );
        check(
            "all with exactly the agreed fields, with or without the PDF",
            sheetCalls.filter((call) => {
                const keys = Object.keys(call.payload).sort().join(",");
                return keys !== SHEET_KEYS && keys !== SHEET_KEYS_WITH_PDF;
            }).length,
            0
        );
        check(
            "every PDF is the invoice of the order it came with",
            sheetCalls.filter(
                (call) =>
                    call.payload.invoice_pdf_base64 !== undefined &&
                    Buffer.from(call.payload.invoice_pdf_base64, "base64")
                        .toString()
                        .split("\n")[1] !==
                        `% fake invoice ${call.payload.order_id}`
            ).length,
            0
        );
        check(
            "the notices without a PDF are the ones made so on purpose",
            withoutPdf.map((call) => call.payload.order_id).join(","),
            "ORD-W75,ORD-W76,ORD-W77"
        );
        check(
            "every invoice was made in Arabic for this deployment",
            pdfCalls.filter(
                (call) => call.locale !== "ar" || call.origin !== INVOICE_ORIGIN
            ).length,
            0
        );
        check(
            "every one is paid in Notion",
            told.filter((id) => prop(page(id), "حالة الدفع") !== PAID).length,
            0
        );
        check(
            "... with an invoice link",
            told.filter((id) => prop(page(id), "رابط الفاتورة") === "").length,
            0
        );
        check(
            "... and the time sent is the time written",
            sheetCalls.filter(
                (call) =>
                    call.payload.confirmed_at !==
                    confirmedAtOf(call.payload.order_id)
            ).length,
            0
        );
        check(
            "... and the source is the one written",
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
                    page(id)?.properties["اختبار"]?.checkbox === true ||
                    prop(page(id), "اسم العميل").includes("اختبار") ||
                    prop(page(id), "ملاحظات").includes("اختبار") ||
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
