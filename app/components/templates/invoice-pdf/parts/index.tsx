import React from "react";

// Helpers
import { formatDate, formatNumberWithCommas, isDataUrl } from "@/lib/helpers";

// Labels & theme
import type { InvoiceLabels } from "../invoiceLabels";
import { type InvoiceScale, type InvoiceTheme } from "../invoiceTheme";

// Types
import type { InvoiceType } from "@/types";

/**
 * Shared building blocks for the invoice layouts.
 *
 * Every layout composes these rather than repeating the markup — the two
 * original templates were near-identical 240-line files, so a fix to (say) the
 * conditional discount row had to be made twice. With ten layouts that would
 * have been ten times.
 *
 * These are plain functions of their props: no hooks, no context, because the
 * same components render server-side through renderToStaticMarkup for the PDF.
 *
 * The layouts render the invoice title as a styled <div>, never an <h1>. An
 * invoice is a document *inside* the page, not the page's own outline — and
 * because the same components render into the live preview, an <h1> here put
 * several competing top-level headings made of the user's own data into the
 * app's HTML. The page's real <h1> lives in LandingContent.
 *
 * Several parts carry a `data-edit-field` attribute naming the form field that
 * produced them. The live preview delegates a single click handler over the
 * whole document and uses it to jump to that field, which is how clicking the
 * invoice edits it. Plain data attributes rather than callbacks threaded
 * through PartCtx, so the PDF render path is untouched — it simply emits a few
 * inert attributes it never reads.
 */
export type PartCtx = {
    data: InvoiceType;
    labels: InvoiceLabels;
    theme: InvoiceTheme;
    scale: InvoiceScale;
    /** BCP-47 tag used for number and currency formatting. */
    locale: string;
    /**
     * Writing direction. The layouts use logical properties (text-start,
     * ms-, pe-…), which resolve against this — so the sided templates mirror
     * without needing an RTL variant of each.
     */
    dir: "ltr" | "rtl";
    /**
     * The official stamp to print: the user's upload if there is one,
     * otherwise the deployment default. Empty means "print no stamp".
     */
    stampSrc: string;
    /**
     * The letterhead logo to print: the user's upload if there is one,
     * otherwise the deployment default. Empty means "print no logo".
     */
    logoSrc: string;
};

/**
 * Phone numbers and emails are Latin runs inside an RTL document. Left to the
 * bidi algorithm, the leading "+" of "+966 5…" is a neutral character and drifts
 * to the far end of the number. Isolating the run as LTR keeps it in place.
 */
const ltrIsolate: React.CSSProperties = { unicodeBidi: "isolate" };

/**
 * Formats an amount in the document's locale.
 *
 * This used to be `${grouped} ${code}` with hardcoded English grouping, so a
 * German invoice showed "1,234.50 EUR" where it should read "1.234,50 EUR".
 * Intl gets the separators, the grouping and the placement right per locale.
 *
 * `currencyDisplay: "code"` is deliberate, for two reasons.
 *
 * The PDF embeds its fonts and makes no network requests, so a currency symbol
 * with no glyph in the embedded set has nowhere to go and Chromium substitutes
 * whatever the render machine has — which on Vercel's Lambda is nothing.
 * Auditing all 170 offered currencies across every locale turns up real
 * casualties: the manat sign for az/AZN, the baht sign, the fullwidth yen and
 * won. ISO codes are ASCII and always render.
 *
 * It is also the better choice on an invoice regardless: "$" is ambiguous
 * across USD, CAD, AUD, and half a dozen others, while "USD" is not. This is
 * also what the app displayed before, so it is not a surprising change — only
 * the number formatting around it is now correct.
 *
 * Falls back to the old format if `currency` is not a valid ISO 4217 code — it
 * is a free string on the invoice and Intl throws rather than degrading.
 */
const money = (value: unknown, currency: string, locale: string) => {
    const amount = Number(value ?? 0);
    try {
        return new Intl.NumberFormat(locale, {
            style: "currency",
            currency,
            currencyDisplay: "code",
        }).format(amount);
    } catch {
        return `${formatNumberWithCommas(amount)} ${currency}`;
    }
};

/* ------------------------------------------------------------------ */

/**
 * The sender's logo.
 *
 * `plate` sits it on a small white card. Layouts that paint the logo onto a
 * dark accent panel pass it, because a user's logo is an arbitrary image and
 * there is no way to make an arbitrary image legible on an arbitrary dark
 * colour by manipulating it.
 *
 * Sidebar and BoldHeader previously wrapped this in
 * `filter: brightness(0) invert(1)`, on the assumption that every logo is a
 * monochrome dark glyph that just needs flipping white. It is not a
 * contrast fix, it is destructive: brightness(0) multiplies every colour
 * channel by zero, so red, blue and white all become the same black, and
 * invert(1) then raises every one of them to pure white. Alpha is untouched —
 * so a logo exported on an opaque canvas, which is the common case, became a
 * solid white rectangle, and a transparent one became a featureless white
 * silhouette. A plate leaves the image alone.
 */
export function Logo({ data, labels, logoSrc, plate = false }: PartCtx & { plate?: boolean }) {
    const { sender } = data;
    if (!logoSrc) return null;

    const img = (
        <img
            src={logoSrc}
            width={140}
            height={100}
            alt={labels.logoAlt.replace("{name}", sender.name)}
            style={{ maxHeight: 64, width: "auto", objectFit: "contain" }}
        />
    );

    if (!plate) return img;

    return (
        <span
            style={{
                display: "inline-flex",
                alignItems: "center",
                backgroundColor: "#ffffff",
                borderRadius: 6,
                padding: "6px 8px",
            }}
        >
            {img}
        </span>
    );
}

/**
 * Letterhead logo box. The image is fitted inside it with object-fit: contain,
 * so any aspect ratio keeps its proportions. Raised from 170×88 so the logo
 * reads as the centre of the letterhead.
 */
const LOGO_WIDTH = 210;
const LOGO_HEIGHT = 110;

/**
 * The letterhead: brand name and tagline at the start (the right edge in an
 * RTL document), the uploaded logo centred, and the invoice number and date at
 * the end.
 *
 * A three-column grid rather than flex with justify-between, so the logo stays
 * on the true centre line whatever the widths of the two text columns are.
 */
export function BrandHeader({
    ctx,
    brandName,
    tagline,
}: {
    ctx: PartCtx;
    brandName: string;
    tagline: string;
}) {
    const { labels, theme, scale } = ctx;
    const logo = ctx.logoSrc;

    return (
        <header
            className="grid items-center gap-4"
            style={{ gridTemplateColumns: "1fr auto 1fr" }}
        >
            <div className="text-start" data-edit-field="sender.name">
                {/*
                 * text-xl, not 2xl: on A4 each side column is ~230px once the
                 * logo takes its LOGO_WIDTH, and at 2xl the brand name
                 * wrapped onto two lines in the PDF.
                 */}
                <div
                    className="text-xl font-bold leading-tight"
                    style={{ color: theme.accentColor }}
                >
                    {brandName}
                </div>
                {tagline && (
                    <p className={`${scale.body} mt-1 text-gray-500`}>{tagline}</p>
                )}
            </div>

            <div
                className="flex items-center justify-center"
                data-edit-field="details.invoiceLogo"
            >
                {logo ? (
                    <img
                        src={logo}
                        width={LOGO_WIDTH}
                        height={LOGO_HEIGHT}
                        alt={labels.logoAlt.replace("{name}", brandName)}
                        style={{
                            width: LOGO_WIDTH,
                            height: LOGO_HEIGHT,
                            objectFit: "contain",
                        }}
                    />
                ) : (
                    // Holds the centre column open so the two sides do not
                    // shift when a logo is added later.
                    <span
                        style={{
                            display: "block",
                            width: LOGO_WIDTH,
                            height: LOGO_HEIGHT,
                        }}
                    />
                )}
            </div>

            <div className="flex justify-end">
                <DocumentMeta ctx={ctx} />
            </div>
        </header>
    );
}

/** Sender or receiver block: name, city, country, email, phone. */
export function PartyBlock({
    ctx,
    party,
    heading,
    align = "left",
    field,
}: {
    ctx: PartCtx;
    party: InvoiceType["sender"] | InvoiceType["receiver"];
    heading?: string;
    align?: "left" | "right";
    /** Which party this is, for click-to-edit. */
    field?: "sender" | "receiver";
}) {
    const { scale } = ctx;
    return (
        <div
            className={align === "right" ? "text-end" : ""}
            data-edit-field={field ? `${field}.name` : undefined}
        >
            {heading && (
                <p
                    className={`${scale.label} font-semibold uppercase tracking-wider text-gray-500`}
                >
                    {heading}
                </p>
            )}
            <p className={`${scale.name} mt-1 font-semibold text-gray-900`}>
                {party.name}
            </p>
            <address
                className={`${scale.body} mt-1 not-italic leading-relaxed text-gray-600`}
            >
                {[party.city, party.country]
                    .filter(Boolean)
                    .join(ctx.dir === "rtl" ? "، " : ", ")}
                {party.email && (
                    <>
                        <br />
                        <span dir="ltr" style={ltrIsolate}>
                            {party.email}
                        </span>
                    </>
                )}
                {party.phone && (
                    <>
                        <br />
                        <span dir="ltr" style={ltrIsolate}>
                            {party.phone}
                        </span>
                    </>
                )}
            </address>

            {party.customInputs?.map((input, i) => (
                <p key={i} className={`${scale.body} text-gray-600`}>
                    <span className="font-medium">{input.key}:</span>{" "}
                    {input.value}
                </p>
            ))}
        </div>
    );
}

/**
 * Invoice number and invoice date, as label/value rows. The due date is no
 * longer printed: these invoices are payable on issue.
 */
export function DocumentMeta({
    ctx,
    align = "right",
}: {
    ctx: PartCtx;
    align?: "left" | "right";
}) {
    const { data, labels, scale, locale } = ctx;
    const { details } = data;

    const rows: [string, string, string][] = [
        [labels.invoiceNumber, details.invoiceNumber, "details.invoiceNumber"],
        [labels.invoiceDate, formatDate(details.invoiceDate, locale), "details.invoiceDate"],
    ];

    return (
        <div className={align === "right" ? "text-end" : ""}>
            {rows.map(([label, value, field]) => (
                <div
                    key={label}
                    data-edit-field={field}
                    className={`${scale.body} flex gap-3 ${
                        align === "right" ? "justify-end" : ""
                    }`}
                >
                    <span className="font-medium text-gray-500">{label}:</span>
                    {/* Order numbers like ORD-2026-001 are an LTR run. */}
                    <span
                        className="tabular-nums text-gray-900"
                        dir={field === "details.invoiceNumber" ? "ltr" : undefined}
                        style={
                            field === "details.invoiceNumber" ? ltrIsolate : undefined
                        }
                    >
                        {value}
                    </span>
                </div>
            ))}
        </div>
    );
}

/* ------------------------------------------------------------------ */

export type ItemsTableProps = {
    ctx: PartCtx;
    /** Fills the header row with the accent instead of a hairline rule. */
    variant?: "rule" | "filled" | "plain";
};

export function ItemsTable({ ctx, variant = "rule" }: ItemsTableProps) {
    const { data, labels, theme, scale, locale } = ctx;
    const { details } = data;

    const headFilled = variant === "filled";

    return (
        <table className="w-full border-collapse">
            <thead>
                <tr
                    style={
                        headFilled
                            ? { backgroundColor: theme.accentColor }
                            : undefined
                    }
                >
                    {[labels.item, labels.qty, labels.rate, labels.amount].map(
                        (h, i) => (
                            <th
                                key={h}
                                className={[
                                    scale.label,
                                    "font-semibold uppercase tracking-wider",
                                    headFilled ? "px-2 py-2" : "pb-2",
                                    i === 0 ? "text-start" : "text-end",
                                    variant === "rule"
                                        ? "border-b-2 border-gray-300"
                                        : "",
                                ].join(" ")}
                                style={
                                    headFilled
                                        ? { color: "#ffffff" }
                                        : { color: theme.accentColor }
                                }
                            >
                                {h}
                            </th>
                        )
                    )}
                </tr>
            </thead>
            <tbody>
                {details.items.map((item, index) => (
                    <tr
                        key={index}
                        // Row-level, so clicking a line in the preview lands on
                        // that line's name field rather than the first one.
                        data-edit-field={`details.items.${index}.name`}
                        className={
                            variant === "plain"
                                ? ""
                                : "border-b border-gray-200"
                        }
                    >
                        <td className={`${scale.rowY} ${headFilled ? "px-2" : ""} align-top`}>
                            <p
                                className={`${scale.body} font-medium text-gray-900`}
                            >
                                {item.name}
                            </p>
                            {item.description && (
                                <p
                                    className={`${scale.label} whitespace-pre-line text-gray-500`}
                                >
                                    {item.description}
                                </p>
                            )}
                        </td>
                        <td
                            className={`${scale.rowY} ${scale.body} whitespace-nowrap text-end align-top tabular-nums text-gray-700`}
                        >
                            {item.quantity}
                        </td>
                        <td
                            className={`${scale.rowY} ${scale.body} whitespace-nowrap text-end align-top tabular-nums text-gray-700`}
                        >
                            {money(item.unitPrice, details.currency, locale)}
                        </td>
                        <td
                            className={`${scale.rowY} ${headFilled ? "px-2" : ""} ${scale.body} whitespace-nowrap text-end align-top font-medium tabular-nums text-gray-900`}
                        >
                            {money(item.total, details.currency, locale)}
                        </td>
                    </tr>
                ))}
            </tbody>
        </table>
    );
}

/* ------------------------------------------------------------------ */

export function TotalsBlock({
    ctx,
    emphasis = "rule",
}: {
    ctx: PartCtx;
    /** `fill` paints the grand total row with a tint of the accent. */
    emphasis?: "rule" | "fill";
}) {
    const { data, labels, theme, scale, locale } = ctx;
    const { details } = data;

    const rows: [string, string][] = [
        [labels.subtotal, money(details.subTotal, details.currency, locale)],
    ];

    if (details.discountDetails?.amount) {
        rows.push([
            labels.discount,
            details.discountDetails.amountType === "amount"
                ? `- ${money(details.discountDetails.amount, details.currency, locale)}`
                : `- ${details.discountDetails.amount}%`,
        ]);
    }
    // No tax row: tax was removed from the form and from the total, so an old
    // saved invoice that still carries taxDetails prints without it.
    if (details.shippingDetails?.cost) {
        rows.push([
            labels.shipping,
            details.shippingDetails.costType === "amount"
                ? `+ ${money(details.shippingDetails.cost, details.currency, locale)}`
                : `+ ${details.shippingDetails.cost}%`,
        ]);
    }

    return (
        <div className="w-full">
            {rows.map(([label, value]) => (
                <div
                    key={label}
                    className={`${scale.body} flex justify-between gap-6 py-1 text-gray-600`}
                >
                    <span>{label}</span>
                    <span className="tabular-nums">{value}</span>
                </div>
            ))}

            <div
                className={`mt-1 flex items-baseline justify-between gap-6 ${
                    emphasis === "fill"
                        ? "rounded px-3 py-2"
                        : "border-t-2 pt-2"
                }`}
                style={
                    emphasis === "fill"
                        ? { backgroundColor: theme.accentColor, color: "#fff" }
                        : { borderColor: theme.accentColor }
                }
            >
                <span className={`${scale.body} font-semibold uppercase tracking-wide`}>
                    {labels.total}
                </span>
                <span className={`${scale.total} font-bold tabular-nums`}>
                    {money(details.totalAmount, details.currency, locale)}
                </span>
            </div>

            {details.totalAmountInWords && (
                <p className={`${scale.label} mt-1.5 italic text-gray-500`}>
                    {labels.totalInWords}: {details.totalAmountInWords}{" "}
                    {details.currency}
                </p>
            )}
        </div>
    );
}

/* ------------------------------------------------------------------ */

/*
 * PaymentBlock (bank details) and ContactFooter (the "for any questions about
 * this invoice…" line) were removed: no template prints either any more.
 */

/**
 * Additional notes. Payment terms used to print above them; they were removed
 * from the form and the invoice, so an old saved invoice's terms are ignored.
 */
export function NotesBlock({ ctx }: { ctx: PartCtx }) {
    const { data, labels, scale } = ctx;
    const { details } = data;
    if (!details.additionalNotes) return null;

    return (
        <div className="space-y-2">
            {details.additionalNotes && (
                <div data-edit-field="details.additionalNotes">
                    <p
                        className={`${scale.label} font-semibold uppercase tracking-wider text-gray-500`}
                    >
                        {labels.additionalNotes}
                    </p>
                    <p
                        className={`${scale.body} whitespace-pre-line text-gray-700`}
                    >
                        {details.additionalNotes}
                    </p>
                </div>
            )}
        </div>
    );
}

/**
 * The official stamp (الختم الرسمي).
 *
 * Printed on every invoice: the user's upload if there is one, otherwise the
 * deployment default (see DEFAULT_STAMP_SRC). Sized like a real rubber stamp
 * and object-contain, so a non-square image is not distorted.
 */
export function StampBlock({ ctx }: { ctx: PartCtx }) {
    const { data, labels, scale, stampSrc } = ctx;
    if (!stampSrc) return null;

    return (
        <div className="text-center" data-edit-field="details.stamp">
            <p
                className={`${scale.label} font-semibold uppercase tracking-wider text-gray-500`}
            >
                {labels.stamp}
            </p>
            <img
                src={stampSrc}
                width={145}
                height={145}
                alt={labels.stampAlt.replace("{name}", data.sender.name)}
                style={{
                    width: 145,
                    height: 145,
                    objectFit: "contain",
                    display: "inline-block",
                }}
            />
        </div>
    );
}

/**
 * The sign-off: the signature, if one was added, beside the official stamp.
 *
 * Every layout already places SignatureBlock in its closing row, so putting the
 * stamp here gives all thirteen layouts the stamp without touching each one.
 */
export function SignatureBlock({ ctx }: { ctx: PartCtx }) {
    const hasSignature = Boolean(ctx.data.details.signature?.data);
    if (!hasSignature && !ctx.stampSrc) return null;

    return (
        <div className="flex items-end gap-6">
            {hasSignature && <SignatureOnly ctx={ctx} />}
            <StampBlock ctx={ctx} />
        </div>
    );
}

function SignatureOnly({ ctx }: { ctx: PartCtx }) {
    const { data, labels, scale } = ctx;
    const { details, sender } = data;
    const signature = details.signature?.data;
    if (!signature) return null;

    return (
        <div>
            <p
                className={`${scale.label} font-semibold uppercase tracking-wider text-gray-500`}
            >
                {labels.signature}
            </p>
            {isDataUrl(signature) ? (
                <img
                    src={signature}
                    width={120}
                    height={60}
                    alt={labels.signatureAlt.replace("{name}", sender.name)}
                    style={{ maxHeight: 56, width: "auto" }}
                />
            ) : (
                <p
                    style={{
                        fontSize: 26,
                        fontFamily: `${details.signature?.fontFamily ?? "cursive"}, cursive`,
                        color: "#111827",
                        lineHeight: 1.2,
                    }}
                >
                    {signature}
                </p>
            )}
        </div>
    );
}

