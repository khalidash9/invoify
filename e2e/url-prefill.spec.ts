import { test, expect, type Page } from "@playwright/test";

import type { InvoiceType } from "@/types";
import {
    PREFILL_QUERY_KEYS,
    applyPrefill,
    hasCustomerOrItemData,
    prefillFromQuery,
} from "@/lib/urlPrefill";

/**
 * Pre-filling the invoice from a link.
 *
 * An outside system (a Notion button, an order webhook) opens the builder with
 * the customer, the item and the order number already in the address:
 *
 *   /ar?orderNumber=S-…&name=…&city=…&email=…&phone=…&item=…&amount=1,500&date=…
 *
 * The browser tests cover what a type checker cannot: that the form is filled
 * on every step, that the link is taken out of the address bar, and that the
 * order survives the refresh that follows — by then the parameters are gone,
 * so the saved draft is the only copy of it. The parsing rules themselves are
 * asserted at the bottom, without a browser.
 */

// ---------------------------------------------------------------------------
// Helpers. These mirror the ones in smoke.spec.ts rather than importing them:
// a spec file cannot be imported without registering its tests a second time.
// ---------------------------------------------------------------------------

/** Requests that legitimately fail outside a Vercel deployment (see smoke.spec.ts). */
const EXPECTED_FAILING_REQUESTS = [/\/_vercel\/insights\//];

/**
 * Records console errors and failed requests, so a render loop or a thrown
 * effect fails the test even though the page is still serving HTML.
 */
function collectProblems(page: Page, problems: string[]) {
    page.on("console", (msg) => {
        if (msg.type() !== "error") return;
        const text = msg.text();
        if (text.includes("Failed to load resource")) return;
        problems.push(`console: ${text}`);
    });

    page.on("pageerror", (err) => problems.push(`pageerror: ${err}`));

    page.on("response", (res) => {
        if (res.status() < 400) return;
        const url = res.url();
        if (EXPECTED_FAILING_REQUESTS.some((re) => re.test(url))) return;

        // The warm endpoint is rate limited per IP and pinged on every mount;
        // a long run reaches the limit. Tolerated here and nowhere else.
        if (
            res.status() === 429 &&
            new URL(url).pathname === "/api/invoice/warm"
        ) {
            return;
        }

        problems.push(`http ${res.status()}: ${url}`);
    });
}

/**
 * Opens the app's encrypted store inside the page and returns its handles.
 *
 * Creates the stores itself when it is the one to open the database first, and
 * that is not a hypothetical: `goto` resolves on `load`, before hydration, and
 * hydration is when the app opens the database. A read straight after `goto`
 * therefore wins the race on a fresh profile, and an open at the current
 * version with no upgrade handler leaves an empty database that the app then
 * never upgrades — every read fails with NotFoundError and the app itself can
 * no longer save. The name, version and store names mirror `openDb` in
 * lib/secureStore.ts and must change with it.
 *
 * smoke.spec.ts has this helper without the handler (and one inline open at
 * its "stored personal data is not legible on disk" test). Those are safe only
 * because every one of those tests waits for the app to write before reading.
 */
const VAULT_SETUP = `
  const db = await new Promise((resolve, reject) => {
    const request = indexedDB.open("invoify-secure", 2);
    request.onupgradeneeded = () => {
      for (const store of ["keys", "values"]) {
        if (!request.result.objectStoreNames.contains(store)) {
          request.result.createObjectStore(store);
        }
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  const idbGet = (store, id) => new Promise((resolve, reject) => {
    const request = db.transaction(store, "readonly").objectStore(store).get(id);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
`;

/** Decrypts one stored value, or reads a legacy plaintext one. */
async function readStored<T>(page: Page, storageKey: string): Promise<T | null> {
    return page.evaluate<T | null, string>(
        new Function(
            "key",
            `return (async () => {
        ${VAULT_SETUP}
        try {
          const stored = await idbGet("values", key);
          if (!stored) {
            const raw = window.localStorage.getItem(key);
            return raw ? JSON.parse(raw) : null;
          }
          const cryptoKey = await idbGet("keys", "storage-key");
          const bytes = new Uint8Array(stored);
          const plaintext = await crypto.subtle.decrypt(
            { name: "AES-GCM", iv: bytes.subarray(0, 12) },
            cryptoKey,
            bytes.subarray(12)
          );
          return JSON.parse(new TextDecoder().decode(plaintext));
        } finally {
          // Do not hold a connection open on the app's database.
          db.close();
        }
      })();`
        ) as (key: string) => Promise<T | null>,
        storageKey
    );
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const DRAFT_KEY = "invoify:invoiceDraft";

const ORDER_NUMBER = "S-aecc5dbc0123456789abcdef01234567";

/** What an order system sends: Arabic text, a thousands separator, a date. */
const ORDER_QUERY = {
    orderNumber: ORDER_NUMBER,
    name: "خالد",
    city: "الرياض",
    email: "a@b.co",
    phone: "0500000000",
    item: "استشارة",
    amount: "1,500",
    date: "2026-12-01",
};

/** URLSearchParams does the percent-encoding a real integration would. */
const orderLink = (query: Record<string, string> = ORDER_QUERY) =>
    `/ar?${new URLSearchParams(query)}`;

/** The slice of the saved draft these tests look at. */
type StoredDraft = {
    sender?: { name?: string };
    receiver?: {
        name?: string;
        city?: string;
        country?: string;
        email?: string;
        phone?: string;
    };
    details?: {
        invoiceNumber?: string;
        invoiceDate?: string;
        currency?: string;
        items?: {
            name?: string;
            quantity?: number;
            unitPrice?: number;
        }[];
    };
};

const storedDraft = (page: Page) => readStored<StoredDraft>(page, DRAFT_KEY);

/** Waits for the debounced, encrypted autosave to reach storage. */
const savedNumber = (page: Page) =>
    expect.poll(
        async () => (await storedDraft(page))?.details?.invoiceNumber ?? null,
        { timeout: 5000 }
    );

/** The link is spent once its parameters are gone from the address bar. */
const addressBarQuery = (page: Page) => () => new URL(page.url()).search;

// ---------------------------------------------------------------------------
// In the browser
// ---------------------------------------------------------------------------

test.describe("pre-fill from a link", () => {
    test("an order link fills the invoice, is taken out of the address and survives a refresh", async ({
        page,
    }) => {
        const problems: string[] = [];
        collectProblems(page, problems);

        await page.goto(orderLink());

        // Step 1 is the customer.
        await expect(page.locator('input[name="receiver.name"]')).toHaveValue("خالد");
        await expect(page.locator('input[name="receiver.city"]')).toHaveValue("الرياض");
        await expect(page.locator('input[name="receiver.email"]')).toHaveValue("a@b.co");
        await expect(page.locator('input[name="receiver.phone"]')).toHaveValue("0500000000");
        // Not in the link, so the Saudi default.
        await expect(page.locator('input[name="receiver.country"]')).toHaveValue("السعودية");

        // The parameters are removed from the address bar...
        await expect.poll(addressBarQuery(page)).toBe("");

        // ...which makes the saved draft the only copy of the order.
        await savedNumber(page).toBe(ORDER_NUMBER);
        const draft = (await storedDraft(page))!;
        expect(draft.receiver).toMatchObject({
            name: "خالد",
            city: "الرياض",
            country: "السعودية",
            email: "a@b.co",
            phone: "0500000000",
        });
        expect(draft.details?.currency).toBe("SAR");
        expect(draft.details?.items).toHaveLength(1);
        expect(draft.details?.items?.[0]).toMatchObject({
            name: "استشارة",
            quantity: 1,
            unitPrice: 1500,
        });
        // Local noon on the day asked for, whatever the time zone.
        const issued = new Date(draft.details!.invoiceDate!);
        expect([issued.getFullYear(), issued.getMonth() + 1, issued.getDate()]).toEqual([
            2026, 12, 1,
        ]);

        // A refresh — no link left to re-apply — lands on the same order.
        await page.goto("/ar?step=items");
        await expect(page.locator('input[name="details.items[0].name"]')).toHaveValue("استشارة");
        await expect(page.locator('input[name="details.items[0].quantity"]')).toHaveValue("1");
        await expect(page.locator('input[name="details.items[0].unitPrice"]')).toHaveValue("1500");
        // Exactly one line, priced in the link's currency.
        await expect(page.locator('input[name="details.items[1].name"]')).toHaveCount(0);
        await expect(page.getByText("(SAR)").first()).toBeVisible();

        // The number sits on the details step.
        await page.goto("/ar?step=details");
        await expect(page.locator('input[name="details.invoiceNumber"]')).toHaveValue(ORDER_NUMBER);

        expect(problems, `page problems:\n${problems.join("\n")}`).toEqual([]);
    });

    test("an order link lands on a later step too, with the items already in place", async ({
        page,
    }) => {
        const problems: string[] = [];
        collectProblems(page, problems);

        // Straight to the Items step: the rows are mounted while the link is
        // applied, which is when a field array is easiest to leave behind.
        await page.goto(`${orderLink()}&step=items`);

        await expect(page.locator('input[name="details.items[0].name"]')).toHaveValue("استشارة");
        await expect(page.locator('input[name="details.items[0].unitPrice"]')).toHaveValue("1500");
        await expect(page.locator('input[name="details.items[0].quantity"]')).toHaveValue("1");
        await expect(page.locator('input[name="details.items[1].name"]')).toHaveCount(0);

        // The pre-fill parameters go; the step stays.
        await expect.poll(addressBarQuery(page)).toBe("?step=items");

        expect(problems, `page problems:\n${problems.join("\n")}`).toEqual([]);
    });

    test("a link with only a number changes only the number", async ({ page }) => {
        const problems: string[] = [];
        collectProblems(page, problems);

        await page.goto(orderLink());
        await savedNumber(page).toBe(ORDER_NUMBER);

        await page.goto("/ar?orderNumber=ORD-2026-002");
        await expect(page.locator('input[name="receiver.name"]')).toHaveValue("خالد");
        await expect.poll(addressBarQuery(page)).toBe("");

        await savedNumber(page).toBe("ORD-2026-002");
        const draft = (await storedDraft(page))!;
        expect(draft.receiver?.name).toBe("خالد");
        expect(draft.details?.currency).toBe("SAR");
        expect(draft.details?.items?.[0]).toMatchObject({
            name: "استشارة",
            unitPrice: 1500,
        });

        expect(problems, `page problems:\n${problems.join("\n")}`).toEqual([]);
    });

    test("an order link replaces the customer and the items but keeps the sender", async ({
        page,
    }) => {
        const problems: string[] = [];
        collectProblems(page, problems);

        // An invoice already in progress: a sender, and a customer with a city.
        await page.goto("/ar");
        await page.locator('input[name="sender.name"]').fill("Northwind Studio");
        await page.locator('input[name="receiver.name"]').fill("Old Customer");
        await page.locator('input[name="receiver.city"]').fill("جدة");
        await expect
            .poll(async () => (await storedDraft(page))?.receiver?.city ?? null, {
                timeout: 5000,
            })
            .toBe("جدة");

        // A new order that names no city.
        await page.goto(
            orderLink({ name: "خالد", item: "جلسة", amount: "200" })
        );

        // The sender stays; the customer is the link's, not a blend with the old one.
        await expect(page.locator('input[name="sender.name"]')).toHaveValue("Northwind Studio");
        await expect(page.locator('input[name="receiver.name"]')).toHaveValue("خالد");
        await expect(page.locator('input[name="receiver.city"]')).toHaveValue("");

        await expect
            .poll(async () => (await storedDraft(page))?.receiver?.name ?? null, {
                timeout: 5000,
            })
            .toBe("خالد");
        const draft = (await storedDraft(page))!;
        expect(draft.sender?.name).toBe("Northwind Studio");
        expect(draft.receiver?.city).toBe("");
        expect(draft.details?.items).toHaveLength(1);
        expect(draft.details?.items?.[0]).toMatchObject({
            name: "جلسة",
            quantity: 1,
            unitPrice: 200,
        });

        expect(problems, `page problems:\n${problems.join("\n")}`).toEqual([]);
    });
});

// ---------------------------------------------------------------------------
// The parsing rules, without a browser
// ---------------------------------------------------------------------------

const NOW = new Date(2026, 5, 15, 9, 30);
const noon = (year: number, month: number, day: number) =>
    new Date(year, month - 1, day, 12);

test.describe("link parsing (no browser)", () => {
    test.skip(({ isMobile }) => isMobile, "pure functions: one project is enough");

    test("only a pre-fill parameter makes a pre-fill link", () => {
        for (const search of ["", "?", "?step=items", "?foo=bar", "?Name=x"]) {
            expect(prefillFromQuery(search, NOW), search).toBeNull();
        }
        expect(prefillFromQuery("?step=items&name=Acme", NOW)).not.toBeNull();
        expect([...PREFILL_QUERY_KEYS]).toEqual([
            "orderNumber", "invoiceNumber", "name", "city", "country", "email",
            "phone", "service", "product", "item", "amount", "currency", "date",
        ]);
    });

    test("the order link maps onto the customer, the item and the date", () => {
        const patch = prefillFromQuery(
            new URLSearchParams(ORDER_QUERY).toString(),
            NOW
        );
        expect(patch).toMatchObject({
            invoiceNumber: ORDER_NUMBER,
            receiver: {
                name: "خالد",
                city: "الرياض",
                email: "a@b.co",
                phone: "0500000000",
                country: "السعودية",
            },
            itemName: "استشارة",
            amount: 1500,
            currency: "SAR",
        });
        expect(patch!.invoiceDate.getTime()).toBe(noon(2026, 12, 1).getTime());
    });

    test("order numbers pass through untouched, and orderNumber wins", () => {
        for (const number of [ORDER_NUMBER, ORDER_NUMBER.replace(/^S-/, "P-")]) {
            expect(prefillFromQuery(`?orderNumber=${number}`, NOW)?.invoiceNumber).toBe(number);
        }
        expect(prefillFromQuery("?invoiceNumber=B&orderNumber=A", NOW)?.invoiceNumber).toBe("A");
    });

    test("amounts: Arabic digits and grouping are read, anything doubtful is ignored", () => {
        const cases: [string, number | undefined][] = [
            ["1,500", 1500],
            ["1 500.50", 1500.5],
            ["١٬٥٠٠", 1500],
            ["١٢٫٥", 12.5],
            ["0", 0],
            ["", undefined],
            ["abc", undefined],
            ["-5", undefined],
            ["1e3", undefined],
            ["0x10", undefined],
            ["Infinity", undefined],
            // Past what the amount-in-words conversion can express: it throws.
            [String(Number.MAX_SAFE_INTEGER + 2), undefined],
        ];
        for (const [raw, expected] of cases) {
            expect(
                prefillFromQuery(`?amount=${encodeURIComponent(raw)}`, NOW)?.amount,
                `amount=${JSON.stringify(raw)}`
            ).toBe(expected);
        }
    });

    test("currency: a three-letter code, otherwise SAR", () => {
        const cases: [string, string][] = [
            ["usd", "USD"],
            [" eur ", "EUR"],
            ["", "SAR"],
            ["US", "SAR"],
            ["USDD", "SAR"],
            ["U$D", "SAR"],
            ["ريال", "SAR"],
        ];
        for (const [raw, expected] of cases) {
            expect(
                prefillFromQuery(`?currency=${encodeURIComponent(raw)}`, NOW)?.currency,
                JSON.stringify(raw)
            ).toBe(expected);
        }
        expect(prefillFromQuery("?name=Acme", NOW)?.currency).toBe("SAR");
    });

    test("date: a real YYYY-MM-DD at local noon, otherwise today at local noon", () => {
        expect(prefillFromQuery("?date=2026-12-01", NOW)?.invoiceDate.getTime()).toBe(
            noon(2026, 12, 1).getTime()
        );
        for (const raw of ["", "2026-02-31", "2026-13-01", "12/01/2026", "2026-1-1", "tomorrow"]) {
            expect(
                prefillFromQuery(`?name=Acme&date=${encodeURIComponent(raw)}`, NOW)?.invoiceDate.getTime(),
                `date=${JSON.stringify(raw)}`
            ).toBe(noon(2026, 6, 15).getTime());
        }
    });

    test("text is trimmed, dropped past 200 characters, and never cut", () => {
        const long = "someone.with.a.long.name@example-company.com";
        const patch = prefillFromQuery(
            new URLSearchParams({ name: "  خالد  ", email: long }).toString(),
            NOW
        );
        expect(patch?.receiver.name).toBe("خالد");
        // Over the schema's 30-character email maximum, but kept whole so the
        // form can say so rather than the link quietly changing the address.
        expect(patch?.receiver.email).toBe(long);

        expect(prefillFromQuery(`?name=${"a".repeat(200)}`, NOW)?.receiver.name).toHaveLength(200);
        expect(prefillFromQuery(`?name=${"a".repeat(201)}`, NOW)?.receiver.name).toBeUndefined();
    });

    test("the item is the first of service, product, item", () => {
        expect(prefillFromQuery("?item=I&product=P&service=S", NOW)?.itemName).toBe("S");
        expect(prefillFromQuery("?item=I&product=P", NOW)?.itemName).toBe("P");
        expect(prefillFromQuery("?item=I", NOW)?.itemName).toBe("I");
        expect(prefillFromQuery("?service=&item=I", NOW)?.itemName).toBe("I");
    });

    test("country defaults to Saudi Arabia only when a name is given", () => {
        expect(prefillFromQuery("?name=Acme", NOW)?.receiver.country).toBe("السعودية");
        expect(prefillFromQuery("?name=Acme&country=Egypt", NOW)?.receiver.country).toBe("Egypt");
        expect(prefillFromQuery("?city=Riyadh", NOW)?.receiver.country).toBeUndefined();
    });

    test("a number-only link is not an order link", () => {
        const only = (search: string) =>
            hasCustomerOrItemData(prefillFromQuery(search, NOW)!);
        expect(only("?orderNumber=A")).toBe(false);
        expect(only("?orderNumber=A&currency=USD&date=2026-01-01")).toBe(false);
        expect(only("?amount=abc")).toBe(false);
        expect(only("?orderNumber=A&name=Acme")).toBe(true);
        expect(only("?service=S")).toBe(true);
        expect(only("?amount=0")).toBe(true);
    });

    test("applying a link replaces the customer and the items and keeps the rest", () => {
        const base = {
            sender: { name: "Northwind", city: "", country: "", email: "", phone: "" },
            receiver: {
                name: "Old",
                city: "Jeddah",
                country: "KSA",
                email: "old@x.co",
                phone: "9",
                customInputs: [{ key: "a", value: "b" }],
            },
            details: {
                invoiceNumber: "INV0007",
                currency: "USD",
                additionalNotes: "keep me",
                items: [
                    { name: "a", description: "d", quantity: 2, unitPrice: 5, total: 10 },
                    { name: "b", description: "", quantity: 1, unitPrice: 1, total: 1 },
                ],
            },
        } as unknown as InvoiceType;

        const patch = prefillFromQuery(
            new URLSearchParams({ name: "خالد", item: "استشارة", amount: "1500", currency: "usd" }).toString(),
            NOW
        )!;
        const applied = applyPrefill(base, patch);

        expect(applied.sender).toEqual(base.sender);
        expect(applied.details.additionalNotes).toBe("keep me");
        // No number in the link, so the draft's stays.
        expect(applied.details.invoiceNumber).toBe("INV0007");
        expect(applied.details.currency).toBe("USD");
        expect(applied.receiver).toEqual({
            name: "خالد",
            city: "",
            country: "السعودية",
            email: "",
            phone: "",
            customInputs: [],
        });
        expect(applied.details.items).toEqual([
            { name: "استشارة", description: "", quantity: 1, unitPrice: 1500, total: 1500 },
        ]);

        // The draft it was applied to is left as it was.
        expect(base.receiver.name).toBe("Old");
        expect(base.details.items).toHaveLength(2);
    });
});
