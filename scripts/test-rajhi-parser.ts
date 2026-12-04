/**
 * Offline checks for the Al Rajhi SMS parser and the name matcher.
 *
 * Run with:  npx tsx scripts/test-rajhi-parser.ts
 *
 * The fixtures are the real incoming-transfer formats Al Rajhi sends (account
 * digits and names anonymised), the ways such a message can be mangled in
 * transit, and the messages that must be ignored. Exits with status 1 when any
 * check fails.
 */

import {
    namesMatch,
    namesMatchStrict,
    normalizeName,
} from "../lib/rajhi/names";
import {
    analyzeRajhiSms,
    formatHalalas,
    isAllowedHalalas,
    isIncomingTransfer,
    normalizeSmsText,
    parseAllowedHalalas,
    parseAmount,
    parseAmountHalalas,
    parseSarToHalalas,
    parseSender,
    parseTransferTime,
} from "../lib/rajhi/parseSms";

let failures = 0;
let checks = 0;

function check(label: string, actual: unknown, expected: unknown) {
    checks += 1;
    const ok = Object.is(actual, expected);
    if (!ok) failures += 1;
    const shown = (v: unknown) =>
        v === null ? "null" : typeof v === "string" ? `"${v}"` : String(v);
    console.log(
        `  ${ok ? "PASS" : "FAIL"}  ${label}: ${shown(actual)}` +
            (ok ? "" : `  (expected ${shown(expected)})`)
    );
}

const STORE = "6812";
const BACKSLASH = String.fromCharCode(92);
const iso = (date: Date | null) => (date ? date.toISOString() : null);

// Note the tatweel after "بـ" and "لـ", and no space before the digits.
const lines = (...parts: string[]) => parts.join("\n");

type Fixture = {
    name: string;
    text: string;
    amountHalalas: number;
    sender: string | null;
    /** Riyadh time as UTC */
    time: string;
};

const FIXTURES: Fixture[] = [
    {
        name: "A. 2026 compact (primary)",
        text: lines(
            "حوالة داخلية واردة بـSR 100",
            "لـ6812",
            "من5553;عبير العتيبي",
            "26/12/1 01:52"
        ),
        amountHalalas: 10000,
        sender: "عبير العتيبي",
        time: "2026-11-30T22:52:00.000Z",
    },
    {
        name: "B. 2026 compact, two-line header, truncated name",
        text: lines(
            "حوالة داخلية واردة",
            "بـSAR 200",
            "لـ6812",
            "من4901;علي ل",
            "26/2/3 20:05"
        ),
        amountHalalas: 20000,
        sender: "علي ل",
        time: "2026-02-03T17:05:00.000Z",
    },
    {
        name: 'C. 2026 local, "null" token in the name',
        text: lines(
            "حوالة محلية واردة بـSR 3000",
            "لـ6812",
            "من7700;AHMED null ALI",
            "26/10/1 21:34"
        ),
        amountHalalas: 300000,
        sender: "AHMED ALI",
        time: "2026-10-01T18:34:00.000Z",
    },
    {
        name: "D. 2025 local, empty name",
        text: lines(
            "حوالة محلية واردة",
            "عبر:RIBL",
            "مبلغ:SAR 1000",
            "الى:6812",
            "من:",
            "من:9753",
            "في:25-10-6 10:54"
        ),
        amountHalalas: 100000,
        sender: null,
        time: "2025-10-06T07:54:00.000Z",
    },
    {
        name: "E. 2025 internal",
        text: lines(
            "حوالة داخلية واردة",
            "مبلغ:SAR 100",
            "الى:6812",
            "من:محمد أحمد",
            "من:9721",
            "في:25-10-6 10:54"
        ),
        amountHalalas: 10000,
        sender: "محمد أحمد",
        time: "2025-10-06T07:54:00.000Z",
    },
    {
        name: 'F. 2023 older, no "واردة" (incoming implied by الى:)',
        text: lines(
            "حوالة داخلية",
            "مبلغ:SAR 300.00",
            "الى:6812",
            "من:محمد أحمد",
            "في:23-03-17 19:15"
        ),
        amountHalalas: 30000,
        sender: "محمد أحمد",
        time: "2023-03-17T16:15:00.000Z",
    },
    {
        name: "G. local, organisation sender, halalas",
        text: lines(
            "حوالة محلية واردة",
            "عبر:SAUDI ARABIAN MONETARY AUTHORITY",
            "مبلغ:SAR 7714.80",
            "الى:6812",
            "من:ACME CORP",
            "26/2/26 00:42"
        ),
        amountHalalas: 771480,
        sender: "ACME CORP",
        time: "2026-02-25T21:42:00.000Z",
    },
];

console.log(`Real formats (store account ${STORE})\n`);
for (const fx of FIXTURES) {
    console.log(fx.name);
    const result = analyzeRajhiSms(fx.text, STORE);
    check("isIncomingTransfer", isIncomingTransfer(fx.text, STORE), true);
    check("analysis kind", result.kind, "incoming");
    check("amount in halalas", parseAmountHalalas(fx.text), fx.amountHalalas);
    check("amount in SAR", parseAmount(fx.text), fx.amountHalalas / 100);
    check("sender", parseSender(fx.text), fx.sender);
    check("time (UTC)", iso(parseTransferTime(fx.text)), fx.time);
    if (result.kind === "incoming") {
        check("analysis amount", result.amountHalalas, fx.amountHalalas);
        check("analysis sender", result.senderName, fx.sender);
        check("analysis time", iso(result.transferTime), fx.time);
    }
    check(
        "same text, other store account",
        isIncomingTransfer(fx.text, "1234"),
        false
    );
}

console.log("\nDifferent amounts are exact integers of halalas");
check(
    "7714.80 is 771480, not 771479",
    parseAmountHalalas(FIXTURES[6].text),
    771480
);
check("formatHalalas(771480)", formatHalalas(771480), "7714.80");
check("formatHalalas(161000)", formatHalalas(161000), "1610.00");
check("formatHalalas(5)", formatHalalas(5), "0.05");

console.log("\nThe sender's own account never counts as the store account");
const SENDER_IS_STORE = lines(
    "حوالة داخلية واردة بـSR 100",
    "لـ5553",
    "من6812;عبير العتيبي",
    "26/12/1 01:52"
);
check(
    "store 6812 (sender account): ignored",
    analyzeRajhiSms(SENDER_IS_STORE, "6812").kind,
    "ignored"
);
check(
    "store 6812: not incoming",
    isIncomingTransfer(SENDER_IS_STORE, "6812"),
    false
);
check(
    "store 5553 (receiving account): incoming",
    isIncomingTransfer(SENDER_IS_STORE, "5553"),
    true
);
check("store 5553: amount", parseAmountHalalas(SENDER_IS_STORE), 10000);
check("store 5553: sender", parseSender(SENDER_IS_STORE), "عبير العتيبي");
const D_SENDER_IS_STORE = FIXTURES[3].text.replace("من:9753", "من:6812");
check(
    "labelled format: sender account 6812 does not count",
    isIncomingTransfer(
        D_SENDER_IS_STORE.replace("الى:6812", "الى:5553"),
        "6812"
    ),
    false
);

console.log("\nThe same message mangled in transit still parses");
const A = FIXTURES[0];
const variants: [string, string][] = [
    ["CRLF line breaks", A.text.split("\n").join("\r\n")],
    ["lone CR line breaks", A.text.split("\n").join("\r")],
    ["literal backslash-n sequences", A.text.split("\n").join(BACKSLASH + "n")],
    [
        "literal backslash-r backslash-n sequences",
        A.text.split("\n").join(BACKSLASH + "r" + BACKSLASH + "n"),
    ],
    [
        "blank lines and trailing spaces",
        "\n\n" + A.text.split("\n").join("  \n\n") + "  \n",
    ],
    [
        "Arabic-Indic digits",
        lines(
            "حوالة داخلية واردة بـSR ١٠٠",
            "لـ٦٨١٢",
            "من٥٥٥٣;عبير العتيبي",
            "٢٦/١٢/١ ٠١:٥٢"
        ),
    ],
    [
        "no tatweel, spaces after the prefixes",
        lines(
            "حوالة داخلية واردة ب SR 100",
            "ل 6812",
            "من 5553 ; عبير العتيبي ",
            "26/12/1 01:52"
        ),
    ],
    [
        "bidi and zero-width marks around every line",
        A.text
            .split("\n")
            .map(
                (line) =>
                    String.fromCharCode(0x200f, 0x202b) +
                    line +
                    String.fromCharCode(0x202c, 0x200e, 0x200b)
            )
            .join("\n"),
    ],
    [
        "Arabic presentation-form glyphs (NFKC)",
        A.text.replace(
            "حوالة داخلية",
            // ﺣ و ا ﻟ ﺔ  ا ﺪ ﺍ ﺧ ﻠ ﻴ ﺔ  as isolated, initial, medial and final forms
            String.fromCharCode(0xfea3, 0x0648, 0x0627, 0xfedf, 0xfe94) +
                " " +
                String.fromCharCode(0xfea9, 0xfea7, 0xfee0, 0xfef2, 0xfe94)
        ),
    ],
];
for (const [label, text] of variants) {
    console.log(label);
    check("incoming for the store", isIncomingTransfer(text, STORE), true);
    check("amount in halalas", parseAmountHalalas(text), 10000);
    check("sender", parseSender(text), "عبير العتيبي");
    check("time (UTC)", iso(parseTransferTime(text)), A.time);
}

console.log("\nIdempotency text: one message, one normal form");
const normalized = normalizeSmsText(A.text);
check("LF = CRLF", normalizeSmsText(variants[0][1]) === normalized, true);
check(
    "LF = escaped breaks",
    normalizeSmsText(variants[2][1]) === normalized,
    true
);
check(
    "LF = Arabic-Indic digits",
    normalizeSmsText(variants[5][1]) === normalized,
    true
);
check(
    "LF = blank lines",
    normalizeSmsText(variants[4][1]) === normalized,
    true
);
check(
    "normal form has no tatweel",
    normalized.includes(String.fromCharCode(0x0640)),
    false
);
check("normal form keeps the lines", normalized.split("\n").length, 4);
check("non-string input", normalizeSmsText(42), "");

console.log("\nMessages that must be ignored");
const ignored: [string, string][] = [
    ["salary (راتب)", lines("حوالة واردة راتب", "مبلغ:SAR 21000", "الى:6812")],
    [
        "outgoing (صادرة) to the store's own digits",
        lines("حوالة داخلية صادرة بـSR 100", "لـ6812", "من5553;عبير العتيبي"),
    ],
    [
        "debit (خصم)",
        lines("حوالة داخلية واردة", "خصم", "مبلغ:SAR 100", "الى:6812"),
    ],
    [
        "purchase (شراء)",
        lines("شراء انترنت", "حوالة", "مبلغ:SAR 100", "الى:6812"),
    ],
    ["withdrawal (سحب)", lines("سحب نقدي حوالة", "مبلغ:SAR 100", "الى:6812")],
    [
        "transfer to another account (لـ)",
        lines("حوالة داخلية واردة بـSR 100", "لـ1234", "من5553;عبير العتيبي"),
    ],
    [
        "transfer to another account (الى:)",
        lines("حوالة محلية واردة", "مبلغ:SAR 100", "الى:1234", "من:ACME CORP"),
    ],
    [
        'لـ form without "واردة"',
        lines("حوالة داخلية بـSR 100", "لـ6812", "من5553;عبير العتيبي"),
    ],
    [
        "not a transfer: verification code",
        lines("رمز التحقق 481516 لا تشاركه مع أحد. الراجحي"),
    ],
    [
        "not a transfer: mentions the account and an amount",
        lines("واردة", "مبلغ:SAR 100", "الى:6812"),
    ],
    ["empty text", ""],
];
for (const [label, text] of ignored) {
    console.log(label);
    check("isIncomingTransfer", isIncomingTransfer(text, STORE), false);
    check("analysis kind", analyzeRajhiSms(text, STORE).kind, "ignored");
}

console.log("\nMessages that look like transfers but cannot be read safely");
const unparsed: [string, string][] = [
    [
        "no receiving account line",
        lines(
            "حوالة داخلية واردة بـSR 100",
            "من5553;عبير العتيبي",
            "26/12/1 01:52"
        ),
    ],
    [
        "two different receiving accounts",
        lines("حوالة داخلية واردة بـSR 100", "لـ6812", "الى:1234"),
    ],
    ["no amount", lines("حوالة داخلية واردة", "لـ6812", "من5553;عبير العتيبي")],
    [
        "two different amounts",
        lines("حوالة داخلية واردة بـSR 100", "مبلغ:SAR 200", "لـ6812"),
    ],
    ["three decimals", lines("حوالة داخلية واردة بـSR 100.555", "لـ6812")],
    ["amount without a currency", lines("حوالة داخلية واردة بـ100", "لـ6812")],
    [
        "balance line is not an amount",
        lines("حوالة داخلية واردة", "لـ6812", "الرصيد:SAR 5000"),
    ],
];
for (const [label, text] of unparsed) {
    console.log(label);
    check("analysis kind", analyzeRajhiSms(text, STORE).kind, "unparsed");
}

console.log("\nAmount spellings");
const withAmount = (amount: string) =>
    lines(`حوالة داخلية واردة بـ${amount}`, "لـ6812");
check("SR 1,610.00", parseAmountHalalas(withAmount("SR 1,610.00")), 161000);
check("SR1610.5", parseAmountHalalas(withAmount("SR1610.5")), 161050);
check("100 SR", parseAmountHalalas(withAmount("100 SR")), 10000);
check("SAR 89", parseAmountHalalas(withAmount("SAR 89")), 8900);
check(
    "sar 1,265 (lower case)",
    parseAmountHalalas(withAmount("sar 1,265")),
    126500
);
check(
    "مبلغ:SAR 1,955.00",
    parseAmountHalalas(lines("حوالة", "مبلغ:SAR 1,955.00")),
    195500
);
check(
    "مبلغ:100 SAR",
    parseAmountHalalas(lines("حوالة", "مبلغ:100 SAR")),
    10000
);

console.log("\nAllowed amounts, in halalas");
const allowed = parseAllowedHalalas(undefined);
check("default list has 15 entries", allowed.length, 15);
check("1610.00 is allowed", isAllowedHalalas(161000, allowed), true);
check("1610.01 is not allowed", isAllowedHalalas(161001, allowed), false);
check("100.00 is not allowed", isAllowedHalalas(10000, allowed), false);
check("null is not allowed", isAllowedHalalas(null, allowed), false);
check(
    "custom list, junk dropped",
    parseAllowedHalalas("100, 250.5, abc, -3, ,٣٠٠").join(","),
    "10000,25050,30000"
);
check(
    "unusable list falls back to the defaults",
    parseAllowedHalalas("abc,,").length,
    15
);
check("parseSarToHalalas 3000", parseSarToHalalas("3000"), 300000);
check("parseSarToHalalas 89.5", parseSarToHalalas("89.5"), 8950);
check("parseSarToHalalas Arabic-Indic", parseSarToHalalas("٣٠٠٠"), 300000);
check("parseSarToHalalas rejects 1,000", parseSarToHalalas("1,000"), null);
check("parseSarToHalalas rejects empty", parseSarToHalalas(""), null);
check("parseSarToHalalas 0", parseSarToHalalas("0"), 0);

console.log("\nTransfer time edge cases");
check(
    "31 February is not a date",
    iso(parseTransferTime("26/2/31 10:00")),
    null
);
check("hour 24 is not a time", iso(parseTransferTime("26/12/1 24:10")), null);
check(
    "no time on the message",
    iso(parseTransferTime("حوالة واردة بـSR 100")),
    null
);
check(
    "في: prefix with dashes",
    iso(parseTransferTime("في:25-10-6 10:54")),
    "2025-10-06T07:54:00.000Z"
);

console.log("\nName matching (remitter vs customer name)");
check(
    "spelling variants of the same name",
    namesMatch("محمد عبدالله العلي", "محمّد عبد الله علي"),
    true
);
check("teh marbuta / alef variants", namesMatch("فاطمة", "فاطمه"), true);
check(
    "two shared tokens",
    namesMatch("سارة أحمد الغامدي", "سارة الغامدي"),
    true
);
check("truncated name still contained", namesMatch("علي ل", "علي لطفي"), true);
check(
    "unrelated names",
    namesMatch("خالد سعد القحطاني", "نورة بنت محمد"),
    false
);
check("empty name never matches", namesMatch("", "نورة"), false);
check("normalizeName strips diacritics", normalizeName("مُحَمَّد"), "محمد");

console.log("\nStrict name matching (what lets an SMS settle an order)");
check(
    "the same two words",
    namesMatchStrict("عبير العتيبي", "عبير العتيبي"),
    true
);
check(
    "two shared words out of a longer name",
    namesMatchStrict("عبير محمد العتيبي", "عبير العتيبي"),
    true
);
check(
    "word order does not matter",
    namesMatchStrict("العتيبي عبير", "عبير العتيبي"),
    true
);
check(
    "teh marbuta, alef variants and the article fold together",
    namesMatchStrict("فاطمة العلي", "فاطمه علي"),
    true
);
check(
    "tashkeel is ignored",
    namesMatchStrict("مُحَمَّد العتيبي", "محمد العتيبي"),
    true
);
check(
    "عبد الله is عبدالله",
    namesMatchStrict("عبد الله العتيبي", "عبدالله العتيبي"),
    true
);
check(
    "عبد العزيز is عبدالعزيز",
    namesMatchStrict("سعد عبد العزيز", "سعد عبدالعزيز"),
    true
);
check(
    "the joined عبدالله counts as one word, so a first name alone is too little",
    namesMatchStrict("عبد الله", "عبدالله القحطاني"),
    false
);
check(
    "one shared word is not enough",
    namesMatchStrict("محمد أحمد", "محمد خالد"),
    false
);
check(
    "not even when both names are that one word",
    namesMatchStrict("محمد", "محمد"),
    false
);
check(
    "a first name against a full name",
    namesMatchStrict("عبير", "عبير العتيبي"),
    false
);
check(
    "a shared family name only",
    namesMatchStrict("محمد العتيبي", "خالد العتيبي"),
    false
);
check(
    "the same word twice is one word",
    namesMatchStrict("محمد محمد", "محمد أحمد"),
    false
);
check(
    "بن does not count: two brothers are not one person",
    namesMatchStrict("محمد بن سعد", "خالد بن سعد"),
    false
);
check(
    "بنت does not count either",
    namesMatchStrict("نورة بنت سعد", "منى بنت سعد"),
    false
);
check(
    "nor does a detached آل",
    namesMatchStrict("محمد آل سعود", "خالد آل سعود"),
    false
);
check(
    "بن is skipped, the other words still match",
    namesMatchStrict("محمد بن سعد العتيبي", "محمد سعد العتيبي"),
    true
);
check(
    "no containment shortcut",
    namesMatchStrict("عبيرالعتيبي", "عبير العتيبي"),
    false
);
check(
    "the loose ranking still takes that containment",
    namesMatch("عبير", "عبير العتيبي"),
    true
);
check(
    "an empty name never matches",
    namesMatchStrict("", "عبير العتيبي"),
    false
);
check(
    "a missing name never matches",
    namesMatchStrict(null, "عبير العتيبي"),
    false
);

console.log(`\n${checks - failures}/${checks} checks passed`);
if (failures > 0) {
    console.error(`${failures} check(s) failed`);
    process.exit(1);
}
