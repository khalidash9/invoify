/**
 * Parsing of Al Rajhi Bank SMS notifications for the store account.
 *
 * Pure functions of their input: no I/O, no environment access, no clock.
 *
 * Only the formats Al Rajhi really sends are understood. A message that is not
 * one of them is ignored or reported as unparsed, never guessed at, because
 * anyone can text a forged message to the phone that forwards them here.
 *
 * Compact format (2026). Lines are separated by newlines and there is no space
 * after "بـ", "لـ" or "من". The amount may sit on its own second line:
 *
 *     حوالة داخلية واردة بـSR 100
 *     لـ6812
 *     من5553;عبير العتيبي
 *     26/12/1 01:52
 *
 * Labelled format (2023 - 2025); the sender block may be empty or truncated:
 *
 *     حوالة محلية واردة
 *     عبر:RIBL
 *     مبلغ:SAR 1000
 *     الى:6812
 *     من:محمد أحمد
 *     من:9753
 *     في:25-10-6 10:54
 *
 * The RECEIVING account is the "لـNNNN" line or the "الى:NNNN" / "إلى:NNNN"
 * line, and must equal the store's last four digits. The sender's account
 * ("من5553;..." or "من:9753") never counts. A message is an incoming transfer
 * when it says "حوالة" and either says "واردة" or names the store account on
 * an "الى:" line, and carries none of صادرة, خصم, شراء, سحب, راتب.
 *
 * Amounts are handled in halalas (integers). A float such as 7714.80 * 100 is
 * 771479.9999999999, so no amount is ever converted or compared as a float.
 */

/** Bank SMS are short; nothing past this is read. Also bounds regex work. */
const MAX_TEXT_LENGTH = 2000;

const MAX_NAME_LENGTH = 120;

/**
 * Special characters are built from their code points so that no editor,
 * formatter or tool can turn an invisible mark into something else.
 */
const chr = (...codes: number[]) => String.fromCharCode(...codes);
const range = (from: number, to: number) => chr(from) + "-" + chr(to);

/** Zero-width, bidi and soft-hyphen marks. */
const INVISIBLE_CHARS = new RegExp(
    "[" +
        range(0x200b, 0x200f) +
        range(0x202a, 0x202e) +
        range(0x2066, 0x2069) +
        chr(0x061c, 0xfeff, 0x00ad) +
        "]",
    "g"
);
/** Tashkeel (harakat), dagger alef and tatweel. */
const TASHKEEL_AND_TATWEEL = new RegExp(
    "[" + range(0x064b, 0x065f) + chr(0x0670, 0x0640) + "]",
    "g"
);
const ARABIC_INDIC_DIGITS = new RegExp("[" + range(0x0660, 0x0669) + "]", "g");
const PERSIAN_DIGITS = new RegExp("[" + range(0x06f0, 0x06f9) + "]", "g");
const ARABIC_DECIMAL_SEPARATOR = chr(0x066b);
const ARABIC_THOUSANDS_SEPARATOR = chr(0x066c);
const ARABIC_COMMA_BETWEEN_DIGITS = new RegExp(
    "(\\d)" + chr(0x060c) + "(?=\\d)",
    "g"
);
const ARABIC_SEMICOLON = chr(0x061b);
/** NFKC turns presentation-form glyphs into these Persian letters. */
const FARSI_YEH = chr(0x06cc);
const FARSI_KAF = chr(0x06a9);

/** A backslash, spelled out so it survives any tool that rewrites escapes. */
const BACKSLASH = chr(92);
/** The text "\r\n", "\n" and "\r" (two or four characters) in a double-escaped body. */
const ESCAPED_BREAKS = [
    BACKSLASH + "r" + BACKSLASH + "n",
    BACKSLASH + "n",
    BACKSLASH + "r",
];
/** NEL, line separator and paragraph separator. */
const UNICODE_BREAKS = new RegExp("[" + chr(0x85, 0x2028, 0x2029) + "]", "g");

/**
 * Line breaks reach the webhook as LF, CRLF, lone CR, Unicode separators, or
 * the two characters backslash and "n" when a forwarding app escapes its JSON
 * twice. All of them become one "\n".
 */
function normalizeLineBreaks(text: string): string {
    let result = text;
    for (const escaped of ESCAPED_BREAKS) {
        result = result.split(escaped).join("\n");
    }
    return result.replace(/\r\n|\r/g, "\n").replace(UNICODE_BREAKS, "\n");
}

function toAsciiDigits(text: string): string {
    return text
        .replace(ARABIC_INDIC_DIGITS, (d) => String(d.charCodeAt(0) - 0x0660))
        .replace(PERSIAN_DIGITS, (d) => String(d.charCodeAt(0) - 0x06f0))
        .split(ARABIC_DECIMAL_SEPARATOR)
        .join(".")
        .split(ARABIC_THOUSANDS_SEPARATOR)
        .join(",")
        .replace(ARABIC_COMMA_BETWEEN_DIGITS, "$1,");
}

/**
 * The canonical text of an SMS, and the text that is stored and hashed:
 * Unicode NFKC (so Arabic presentation-form glyphs become plain letters),
 * one kind of line break, no zero-width or bidi marks, no tashkeel or tatweel,
 * ASCII digits, single spaces, trimmed lines, no empty lines. Letters are
 * otherwise left as written so a name can be returned as it appears.
 */
export function normalizeSmsText(text: unknown): string {
    if (typeof text !== "string") return "";

    const unified = normalizeLineBreaks(
        text.slice(0, MAX_TEXT_LENGTH).normalize("NFKC")
    )
        .replace(INVISIBLE_CHARS, "")
        .replace(TASHKEEL_AND_TATWEEL, "")
        .split(FARSI_YEH)
        .join("ي")
        .split(FARSI_KAF)
        .join("ك");

    return toAsciiDigits(unified)
        .split("\n")
        .map((line) => line.replace(/[^\S\n]+/g, " ").trim())
        .filter((line) => line.length > 0)
        .join("\n");
}

/** The normalised text as lines. */
function linesOf(text: unknown): string[] {
    const normalized = normalizeSmsText(text);
    return normalized ? normalized.split("\n") : [];
}

/** Letter folding for keyword matching: lowercase, alef forms, teh marbuta, maksura. */
function fold(text: string): string {
    return text
        .toLowerCase()
        .replace(/[أإآٱ]/g, "ا")
        .replace(/ة/g, "ه")
        .replace(/ى/g, "ي");
}

/**
 * The last four digits of the store account. Accepts a full or masked number
 * ("**6812") and returns null when fewer than four digits are present.
 */
export function normalizeLast4(value: unknown): string | null {
    if (typeof value !== "string" && typeof value !== "number") return null;
    const digits = toAsciiDigits(String(value)).replace(/\D/g, "");
    return digits.length >= 4 ? digits.slice(-4) : null;
}

// ---------------------------------------------------------------------------
// Halalas
// ---------------------------------------------------------------------------

/** "1610" and "00" (or "5" for fifty halalas) to 161000, without a float. */
function toHalalas(whole: string, fraction = ""): number | null {
    const riyals = Number(whole.replace(/,/g, ""));
    const halalas = Number((fraction + "00").slice(0, 2));
    const total = riyals * 100 + halalas;
    return Number.isSafeInteger(total) ? total : null;
}

/**
 * A plain SAR figure such as "3000", "89.5" or "7714.80" (Arabic-Indic digits
 * allowed) in halalas, or null when it is anything else.
 */
export function parseSarToHalalas(
    raw: string | null | undefined
): number | null {
    const match = /^(\d+)(?:\.(\d{1,2}))?$/.exec(
        toAsciiDigits(String(raw ?? "").trim())
    );
    return match ? toHalalas(match[1], match[2]) : null;
}

/** 161000 as "1610.00" and 771480 as "7714.80". */
export function formatHalalas(halalas: number): string {
    const whole = Math.trunc(halalas / 100);
    return `${whole}.${String(halalas % 100).padStart(2, "0")}`;
}

// ---------------------------------------------------------------------------
// Direction and account
// ---------------------------------------------------------------------------

// Run on folded text: teh marbuta is heh, alef forms are plain alef.
const HAWALA = /(?<![ء-ي])حواله(?![ء-ي])/;
const INCOMING_WORD = /(?<![ء-ي])وارده?(?![ء-ي])/;
// Plain substrings: this list only ever rejects, so over-matching fails safe.
const REJECTED_WORDS = ["صادر", "خصم", "شراء", "سحب", "راتب"];

/** "لـ6812" (the tatweel is gone once the text is normalised). */
const RECEIVING_LAM = /^ل\s*(\d{4})(?!\d)/;
/** "الى:6812" or "إلى:6812" (matched on the folded line). */
const RECEIVING_ILA = /^الي\s*:\s*(\d{4})(?!\d)/;

type Receiving = { last4: string; via: "lam" | "ila" };

function receivingAccounts(lines: string[]): Receiving[] {
    const found: Receiving[] = [];
    for (const line of lines) {
        const lam = RECEIVING_LAM.exec(line);
        if (lam) {
            found.push({ last4: lam[1], via: "lam" });
            continue;
        }
        const ila = RECEIVING_ILA.exec(fold(line));
        if (ila) found.push({ last4: ila[1], via: "ila" });
    }
    return found;
}

/**
 * "incoming": a transfer into the store account. "ignored": not one (another
 * account, an outgoing or salary message, no mention of a transfer at all).
 * "unparsed": it says it is a transfer but names no receiving account, or
 * names two different ones, so nothing can be concluded.
 */
function classify(
    lines: string[],
    storeLast4: string
): "incoming" | "ignored" | "unparsed" {
    const folded = fold(lines.join("\n"));
    if (!HAWALA.test(folded)) return "ignored";
    if (REJECTED_WORDS.some((word) => folded.includes(word))) return "ignored";

    const receiving = receivingAccounts(lines);
    if (receiving.length === 0) return "unparsed";

    const accounts = new Set(receiving.map((r) => r.last4));
    if (accounts.size > 1) return "unparsed";
    if (!accounts.has(storeLast4)) return "ignored";

    const viaIla = receiving.some((r) => r.via === "ila");
    return viaIla || INCOMING_WORD.test(folded) ? "incoming" : "ignored";
}

/**
 * True only when the message is an incoming transfer into the account whose
 * last four digits are `last4`. The sender's own account number, a transfer to
 * any other account, and any message with صادرة, خصم, شراء, سحب or راتب in it
 * are not.
 */
export function isIncomingTransfer(text: string, last4: string): boolean {
    const account = normalizeLast4(last4);
    return account !== null && classify(linesOf(text), account) === "incoming";
}

// ---------------------------------------------------------------------------
// Amount
// ---------------------------------------------------------------------------

/** Horizontal whitespace only: an amount never continues on the next line. */
const HS = "[^\\S\\n]*";
/** 1,610.00  1610  1610.5  (at most two decimals, comma thousands). */
const AMOUNT_NUMBER =
    "(\\d{1,3}(?:,\\d{3})+|\\d+)(?:\\.(\\d{1,2}))?(?!\\d)(?![.,]\\d)";
/** "بـ" (tatweel already gone, standing alone) or "مبلغ:". */
const AMOUNT_LABEL = "(?:(?<![\\p{L}\\p{N}])ب|مبلغ" + HS + ":)" + HS;

const AMOUNT_CURRENCY_FIRST = new RegExp(
    AMOUNT_LABEL + "(?:sar|sr)" + HS + AMOUNT_NUMBER,
    "giu"
);
const AMOUNT_NUMBER_FIRST = new RegExp(
    AMOUNT_LABEL + AMOUNT_NUMBER + HS + "(?:sar|sr)(?![a-z])",
    "giu"
);

/**
 * The amount in halalas, from "بـSR 100", "بـSAR 200", "مبلغ:SAR 1000" or
 * "مبلغ:SAR 7714.80" (the currency may also follow the number). The one amount
 * the message states, or null when it has none or states two different ones.
 */
function amountFrom(text: string): number | null {
    const found = new Set<number>();
    for (const pattern of [AMOUNT_CURRENCY_FIRST, AMOUNT_NUMBER_FIRST]) {
        for (const match of text.matchAll(pattern)) {
            const halalas = toHalalas(match[1], match[2]);
            if (halalas !== null && halalas > 0) found.add(halalas);
        }
    }
    return found.size === 1 ? [...found][0] : null;
}

/** The SAR amount of the message in halalas (integer), or null. */
export function parseAmountHalalas(text: string): number | null {
    return amountFrom(normalizeSmsText(text));
}

/** The SAR amount of the message (two decimals at most), or null. */
export function parseAmount(text: string): number | null {
    const halalas = parseAmountHalalas(text);
    return halalas === null ? null : halalas / 100;
}

// ---------------------------------------------------------------------------
// Sender
// ---------------------------------------------------------------------------

/** "من5553;عبير العتيبي": the sender's account, a semicolon, the name. */
const SENDER_WITH_ACCOUNT = new RegExp(
    "^من\\s*\\d{3,}\\s*[;" + ARABIC_SEMICOLON + "]\\s*(.*)$"
);
/** "من:محمد أحمد", "من:9753" (an account) or "من:" (empty). */
const SENDER_LABELLED = /^من\s*:\s*(.*)$/;

const EDGE_PUNCTUATION = /^[\s,;|.\-–—"'«»()[\]]+|[\s,;|.\-–—"'«»()[\]]+$/g;

/** Drops "null" tokens, tidies the rest; null when no letter is left. */
function tidyName(raw: string): string | null {
    const name = raw
        .split(/\s+/)
        .filter((token) => token.toLowerCase() !== "null")
        .join(" ")
        .replace(EDGE_PUNCTUATION, "")
        .trim();
    return /\p{L}/u.test(name) ? name.slice(0, MAX_NAME_LENGTH) : null;
}

function senderFrom(lines: string[]): string | null {
    for (const line of lines) {
        const match =
            SENDER_WITH_ACCOUNT.exec(line) ?? SENDER_LABELLED.exec(line);
        if (!match) continue;
        const name = tidyName(match[1]);
        if (name) return name;
    }
    return null;
}

/**
 * The sender's name from "من5553;الاسم" or "من:الاسم". It can be empty (null)
 * or truncated ("علي ل"), so it is only ever a tie-breaker. A "من:9753" line
 * is the sender's account, not a name. "null" tokens are dropped.
 */
export function parseSender(text: string): string | null {
    return senderFrom(linesOf(text));
}

// ---------------------------------------------------------------------------
// Transfer time
// ---------------------------------------------------------------------------

/** Riyadh is UTC+3 all year round (no daylight saving time). */
const RIYADH_OFFSET_MS = 3 * 3_600_000;

/** "26/12/1 01:52" or "في:25-10-6 10:54": yy/m/d or yy-mm-d, then HH:MM. */
const TIME_LINE =
    /^(?:في\s*:\s*)?(\d{2})[/-](\d{1,2})[/-](\d{1,2})\s+(\d{1,2}):(\d{2})$/;

function timeFrom(lines: string[]): Date | null {
    for (const line of lines) {
        const match = TIME_LINE.exec(line);
        if (!match) continue;

        const year = 2000 + Number(match[1]);
        const month = Number(match[2]);
        const day = Number(match[3]);
        const hour = Number(match[4]);
        const minute = Number(match[5]);
        if (hour > 23 || minute > 59) return null;

        // Date.UTC rolls 31 February over into March; reject that instead.
        const local = new Date(Date.UTC(year, month - 1, day, hour, minute));
        if (
            local.getUTCFullYear() !== year ||
            local.getUTCMonth() !== month - 1 ||
            local.getUTCDate() !== day
        ) {
            return null;
        }
        return new Date(local.getTime() - RIYADH_OFFSET_MS);
    }
    return null;
}

/**
 * The time printed on the message ("yy/m/d HH:MM" or "في:yy-mm-d HH:MM", Riyadh
 * time) as the instant it stands for, or null. Worth storing, never worth
 * relying on.
 */
export function parseTransferTime(text: string): Date | null {
    return timeFrom(linesOf(text));
}

// ---------------------------------------------------------------------------
// The whole message
// ---------------------------------------------------------------------------

export type SmsAnalysis =
    | { kind: "ignored" }
    | { kind: "unparsed" }
    | {
          kind: "incoming";
          amountHalalas: number;
          senderName: string | null;
          transferTime: Date | null;
      };

/**
 * Everything the webhook needs from one message. "ignored" is not a transfer
 * into the store account; "unparsed" looks like one but cannot be read safely
 * (no receiving account, or no single amount).
 */
export function analyzeRajhiSms(text: unknown, last4: string): SmsAnalysis {
    const account = normalizeLast4(last4);
    if (account === null) return { kind: "ignored" };

    const lines = linesOf(text);
    const verdict = classify(lines, account);
    if (verdict !== "incoming") return { kind: verdict };

    const amountHalalas = amountFrom(lines.join("\n"));
    if (amountHalalas === null) return { kind: "unparsed" };

    return {
        kind: "incoming",
        amountHalalas,
        senderName: senderFrom(lines),
        transferTime: timeFrom(lines),
    };
}

// ---------------------------------------------------------------------------
// Allowed amounts
// ---------------------------------------------------------------------------

/** Every catalogue price (products, services, partner services) in SAR. */
export const DEFAULT_ALLOWED_AMOUNTS: readonly number[] = [
    89, 99, 129, 149, 179, 199, 299, 490, 990, 1190, 1265, 1490, 1610, 1955,
    2645,
];

/**
 * Parses a comma-separated SAR list (the ALLOWED_AMOUNTS setting) into
 * halalas. Entries that are not positive plain figures are dropped; an empty
 * or unusable list falls back to the catalogue prices.
 */
export function parseAllowedHalalas(raw: string | null | undefined): number[] {
    const parsed = (raw ?? "")
        .split(",")
        .map((entry) => parseSarToHalalas(entry))
        .filter(
            (halalas): halalas is number => halalas !== null && halalas > 0
        );
    return parsed.length > 0
        ? parsed
        : DEFAULT_ALLOWED_AMOUNTS.map((sar) => sar * 100);
}

/** Exact integer comparison in halalas. */
export function isAllowedHalalas(
    halalas: number | null,
    allowed: readonly number[]
): halalas is number {
    return halalas !== null && allowed.includes(halalas);
}
