/**
 * Name comparison used to point the owner at the likeliest open orders when a
 * bank transfer matches more than one. The remitter's name on a bank SMS is
 * often empty or cut short, so a match never selects an order by itself.
 * Pure functions, no I/O.
 */

/** Tashkeel (U+064B to U+065F), dagger alef (U+0670) and tatweel (U+0640). */
const TASHKEEL_AND_TATWEEL = new RegExp(
    "[" +
        String.fromCharCode(0x064b) +
        "-" +
        String.fromCharCode(0x065f) +
        String.fromCharCode(0x0670, 0x0640) +
        "]",
    "g"
);

/**
 * Lowercases and folds a name so spelling variants compare equal: tashkeel and
 * tatweel removed, alef variants unified, teh marbuta to heh, alef maksura to
 * yeh, punctuation and repeated spaces collapsed.
 */
export function normalizeName(value: unknown): string {
    if (typeof value !== "string") return "";
    return value
        .normalize("NFKC")
        .replace(TASHKEEL_AND_TATWEEL, "")
        .replace(/[أإآٱ]/g, "ا")
        .replace(/ة/g, "ه")
        .replace(/ى/g, "ي")
        .toLowerCase()
        .replace(/[^\p{L}\p{N}\s]/gu, " ")
        .replace(/\s+/g, " ")
        .trim();
}

/** Drops the definite article so "العلي" and "علي" count as the same token. */
function tokenize(normalized: string): string[] {
    return normalized
        .split(" ")
        .map((token) =>
            token.length > 3 && token.startsWith("ال") ? token.slice(2) : token
        )
        .filter((token) => token.length >= 2);
}

/** Shortest string that may match by containment (a lone letter would match everything). */
const MIN_CONTAINMENT_LENGTH = 3;

/**
 * True when two names plausibly belong to the same person: after
 * normalisation one contains the other (ignoring spaces, so "عبد الله" matches
 * "عبدالله"), or they share at least two name tokens.
 */
export function namesMatch(a: unknown, b: unknown): boolean {
    const left = normalizeName(a);
    const right = normalizeName(b);
    if (!left || !right) return false;

    const leftCompact = left.replace(/ /g, "");
    const rightCompact = right.replace(/ /g, "");
    const shorter =
        leftCompact.length <= rightCompact.length ? leftCompact : rightCompact;
    const longer = shorter === leftCompact ? rightCompact : leftCompact;
    if (shorter.length >= MIN_CONTAINMENT_LENGTH && longer.includes(shorter)) {
        return true;
    }

    const rightTokens = new Set(tokenize(right));
    const shared = new Set(tokenize(left).filter((t) => rightTokens.has(t)));
    return shared.size >= 2;
}
