/**
 * Name comparison for bank transfers. `namesMatch` is the loose comparison that
 * ranks the likeliest orders for the owner; `namesMatchStrict` is the one the
 * webhook trusts before it settles an order on its own. The remitter's name on a
 * bank SMS is often empty or cut short, so neither is used on its own to
 * select an order without the amount agreeing too.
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

/** The word "عبد" (servant of), which is written apart or joined to the next name. */
const ABD = "عبد";

/**
 * Words that connect names without identifying anyone: "بن" and "ابن" (son of),
 * "بنت" (daughter of) and a detached "ال" (family of, the folded "آل"). Two
 * brothers, "محمد بن سعد" and "خالد بن سعد", would otherwise share two tokens.
 */
const CONNECTORS = new Set(["بن", "ابن", "بنت", "ال"]);

/** "عبد الله" and "عبدالله" become the same token. */
function joinAbd(tokens: string[]): string[] {
    const joined: string[] = [];
    for (let i = 0; i < tokens.length; i += 1) {
        if (tokens[i] === ABD && i + 1 < tokens.length) {
            joined.push(`${ABD}${tokens[i + 1]}`);
            i += 1;
        } else {
            joined.push(tokens[i]);
        }
    }
    return joined;
}

/** The distinct name tokens of a name, as `namesMatchStrict` counts them. */
function strictTokens(value: unknown): Set<string> {
    const normalized = normalizeName(value);
    if (!normalized) return new Set();
    return new Set(
        tokenize(joinAbd(normalized.split(" ")).join(" ")).filter(
            (token) => !CONNECTORS.has(token)
        )
    );
}

/**
 * True only when two names share at least TWO distinct name tokens after the
 * normalisation above. There is no containment shortcut and one shared word is
 * never enough, not even when both names are that same single word. This is
 * what lets a bank SMS settle an order on its own: a relative's name, a first
 * name alone or a bare family name must not.
 */
export function namesMatchStrict(a: unknown, b: unknown): boolean {
    const left = strictTokens(a);
    const right = strictTokens(b);
    let shared = 0;
    for (const token of left) {
        if (right.has(token)) shared += 1;
    }
    return shared >= 2;
}
