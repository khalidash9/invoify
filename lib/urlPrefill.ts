import type { InvoiceType, NameType } from "@/types";

import {
    INVOICE_NUMBER_QUERY_KEYS,
    invoiceNumberFromQuery,
} from "@/lib/invoiceNumber";

/**
 * Pre-fills the invoice from a link, so an outside system (a Notion button, an
 * order webhook) can open an invoice that is already filled in:
 *
 *   /ar?orderNumber=S-aecc5dbc0123456789abcdef01234567&name=خالد&city=الرياض
 *       &email=a@b.co&phone=0500000000&item=استشارة&amount=1,500&date=2026-12-01
 *
 * This module only *reads* the link. It takes the query string as an argument
 * and touches neither `window` nor the form, so every rule below can be checked
 * without a browser; contexts/Providers decides when and how to apply it.
 *
 * The values arrive from a link anyone could have crafted, so each one is
 * parsed strictly and a value that does not parse is ignored rather than
 * guessed at. React escapes text on render, so nothing here needs to sanitise
 * for display.
 */

/**
 * Every parameter this module understands. Providers removes exactly these from
 * the address bar once they have been applied, leaving anything else (?step=)
 * alone.
 *
 * The invoice-number keys come from invoiceNumber.ts rather than being repeated
 * here, so there is one place that says which of them wins.
 */
export const PREFILL_QUERY_KEYS = [
    ...INVOICE_NUMBER_QUERY_KEYS,
    "name",
    "city",
    "country",
    "email",
    "phone",
    "service",
    "product",
    "item",
    "amount",
    "currency",
    "date",
] as const;

/** The customer fields a link can set. */
const RECEIVER_FIELDS = ["name", "city", "country", "email", "phone"] as const;

/** The line-item name, in order of preference when several are present. */
const ITEM_NAME_KEYS = ["service", "product", "item"] as const;

/** Orders from this channel are Saudi unless the link says otherwise. */
const DEFAULT_COUNTRY = "السعودية";

const DEFAULT_CURRENCY = "SAR";

/**
 * Longest text value taken from a link. Longer is dropped, not cut: truncating
 * an email address or a name would quietly turn it into a different, wrong
 * value, where dropping it leaves the field empty for the user to fill in.
 *
 * Deliberately not the schema's per-field maximums — a value just over one of
 * those still lands in the field, where validation can flag it, rather than
 * vanishing here.
 */
const MAX_VALUE_LENGTH = 200;

export type PrefillReceiverField = (typeof RECEIVER_FIELDS)[number];

/** What a link asked for, already parsed. Absent means "not in the link". */
export type PrefillPatch = {
    /** From orderNumber / invoiceNumber, with the precedence invoiceNumber.ts defines. */
    invoiceNumber?: string;
    /** Only the customer fields the link carried (plus the country default). */
    receiver: Partial<Record<PrefillReceiverField, string>>;
    /** Name of the single line item: the first of service, product, item. */
    itemName?: string;
    /** Price of the single line item, as a plain number. */
    amount?: number;
    /** A three-letter code; SAR when the link has none or a malformed one. */
    currency: string;
    /** Noon local time, so the day survives a round trip through UTC. */
    invoiceDate: Date;
};

/**
 * Text from a link: control characters dropped, trimmed, and discarded
 * entirely when empty or over the length cap.
 */
function textFrom(raw: string | null): string | undefined {
    if (raw === null) return undefined;
    const value = raw.replace(/[\u0000-\u001f\u007f]/g, "").trim();
    if (!value || value.length > MAX_VALUE_LENGTH) return undefined;
    return value;
}

/** A plain non-negative decimal: digits, optionally with a fractional part. */
const DECIMAL = /^(?:\d+(?:\.\d*)?|\.\d+)$/;

/**
 * An amount from a link, or undefined when it is not a usable one.
 *
 * Arabic-Indic digits (٠-٩), the Arabic decimal separator (٫) and the Arabic
 * thousands separator (٬) are normalised first, since an Arabic-locale system
 * will emit them. Commas and spaces are then stripped as grouping.
 *
 * The match is strict on purpose: `Number()` alone would read "" as 0, "0x10"
 * as 16 and "1e3" as 1000. The ceiling is the schema's own limit on a unit
 * price, and it also keeps the total inside what the amount-in-words
 * conversion can express — beyond that it throws, which from a crafted link
 * would take the page down.
 */
function amountFrom(raw: string | null): number | undefined {
    if (raw === null) return undefined;

    const normalised = raw
        .replace(/[٠-٩]/g, (digit) =>
            String(digit.charCodeAt(0) - 0x0660)
        )
        .replace(/٫/g, ".")
        .replace(/٬/g, "")
        .replace(/[,\s]/g, "");

    if (!DECIMAL.test(normalised)) return undefined;

    const amount = Number(normalised);
    if (!Number.isFinite(amount) || amount > Number.MAX_SAFE_INTEGER) {
        return undefined;
    }
    return amount;
}

/**
 * Three ASCII letters, upper-cased; otherwise SAR. Checked before upper-casing
 * so a character that happens to upper-case into Latin letters ("ß" → "SS")
 * cannot slip through as a code.
 */
function currencyFrom(raw: string | null): string {
    const code = (raw ?? "").trim();
    return /^[A-Za-z]{3}$/.test(code) ? code.toUpperCase() : DEFAULT_CURRENCY;
}

const ISO_DAY = /^(\d{4})-(\d{2})-(\d{2})$/;

/** Noon on the given local day. Noon, not midnight: see PrefillPatch. */
const noon = (year: number, monthIndex: number, day: number) =>
    new Date(year, monthIndex, day, 12);

/**
 * The link's date when it is a real YYYY-MM-DD day, otherwise today.
 *
 * `new Date(2026, 1, 31)` does not fail, it rolls over to 3 March, so the
 * result is compared back against what was asked for.
 */
function dateFrom(raw: string | null, now: Date): Date {
    const match = ISO_DAY.exec((raw ?? "").trim());
    if (match) {
        const year = Number(match[1]);
        const month = Number(match[2]);
        const day = Number(match[3]);
        const date = noon(year, month - 1, day);
        if (
            date.getFullYear() === year &&
            date.getMonth() === month - 1 &&
            date.getDate() === day
        ) {
            return date;
        }
    }
    return noon(now.getFullYear(), now.getMonth(), now.getDate());
}

/**
 * Reads the pre-fill parameters out of a query string.
 *
 * Returns null when the link carries none of them, so the caller can tell "not
 * a pre-fill link" from "a pre-fill link whose values were all unusable".
 * `now` is a parameter, not read from the clock, so "today" is testable.
 */
export function prefillFromQuery(
    search: string,
    now: Date
): PrefillPatch | null {
    const params = new URLSearchParams(search);
    if (!PREFILL_QUERY_KEYS.some((key) => params.has(key))) return null;

    const receiver: PrefillPatch["receiver"] = {};
    for (const field of RECEIVER_FIELDS) {
        const value = textFrom(params.get(field));
        if (value) receiver[field] = value;
    }
    if (receiver.name && !receiver.country) receiver.country = DEFAULT_COUNTRY;

    const patch: PrefillPatch = {
        receiver,
        currency: currencyFrom(params.get("currency")),
        invoiceDate: dateFrom(params.get("date"), now),
    };

    const invoiceNumber = invoiceNumberFromQuery(search);
    if (invoiceNumber) patch.invoiceNumber = invoiceNumber;

    for (const key of ITEM_NAME_KEYS) {
        const name = textFrom(params.get(key));
        if (name) {
            patch.itemName = name;
            break;
        }
    }

    const amount = amountFrom(params.get("amount"));
    if (amount !== undefined) patch.amount = amount;

    return patch;
}

/**
 * Whether the link describes an order — a customer or a line item — rather
 * than just an invoice number.
 *
 * Providers uses this to pick between the two behaviours: a number-only link
 * changes the number and nothing else (as it always has), while a link that
 * names a customer or an item starts that order's invoice.
 */
export function hasCustomerOrItemData(patch: PrefillPatch): boolean {
    return (
        Object.keys(patch.receiver).length > 0 ||
        patch.itemName !== undefined ||
        patch.amount !== undefined
    );
}

/**
 * The invoice with the link applied.
 *
 * Everything the link does not speak to — the sender, logo, stamp, theme,
 * template, discount, shipping, notes — comes through from `base` untouched.
 * What it does speak to is replaced, not merged: the customer becomes exactly
 * what the link says (empty where it is silent), and the items become one line
 * of quantity 1 at the link's amount. Leaving the previous customer's phone
 * number or a second item behind on a new order would be worse than a blank.
 *
 * `total` is set here as well as derived by the item row, because the row only
 * computes it once the Items step is mounted, and the invoice totals read it
 * from the first render.
 *
 * Returns a new object; `base` is not modified.
 */
export function applyPrefill(
    base: InvoiceType,
    patch: PrefillPatch
): InvoiceType {
    const amount = patch.amount ?? 0;

    return {
        ...base,
        receiver: {
            name: patch.receiver.name ?? "",
            city: patch.receiver.city ?? "",
            country: patch.receiver.country ?? "",
            email: patch.receiver.email ?? "",
            phone: patch.receiver.phone ?? "",
            customInputs: [],
        },
        details: {
            ...base.details,
            invoiceNumber: patch.invoiceNumber ?? base.details.invoiceNumber,
            currency: patch.currency,
            /*
             * The form holds a Date here, but InvoiceType is the schema's
             * *output* type, where the date has already become a display
             * string. Same cast readDraft makes for the same reason.
             */
            invoiceDate:
                patch.invoiceDate as unknown as InvoiceType["details"]["invoiceDate"],
            items: [
                {
                    name: patch.itemName ?? "",
                    description: "",
                    quantity: 1,
                    unitPrice: amount,
                    total: amount,
                },
            ],
        },
    };
}

/**
 * The form fields the link actually supplied, so they can be validated
 * straight away. That is what the invoice number always got
 * (`shouldValidate: true`); a value that breaks a rule — an email over the
 * schema's 30-character maximum, say — is then flagged on arrival instead of
 * waiting for the user to happen to touch the field.
 *
 * Only the supplied ones: validating the whole form would paint every field
 * the link left blank as an error before the user has had a chance to type.
 */
export function prefilledFieldPaths(patch: PrefillPatch): NameType[] {
    const paths: NameType[] = [];

    if (patch.invoiceNumber) paths.push("details.invoiceNumber");
    for (const field of RECEIVER_FIELDS) {
        if (patch.receiver[field]) paths.push(`receiver.${field}`);
    }
    if (patch.itemName !== undefined) paths.push("details.items.0.name");
    if (patch.amount !== undefined) paths.push("details.items.0.unitPrice");

    return paths;
}
