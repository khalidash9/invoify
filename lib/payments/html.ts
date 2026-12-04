/**
 * HTML helpers shared by the owner's email and the confirm pages. Every value
 * that is put into markup goes through `escapeHtml`; there is no other way in.
 */

const ENTITIES: Record<string, string> = {
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
    "`": "&#96;",
};

/** Escapes text for use in element content or in a quoted attribute. */
export function escapeHtml(value: unknown): string {
    return String(value ?? "").replace(/[&<>"'`]/g, (char) => ENTITIES[char]);
}

/** 1610 as "1,610" and 7714.8 as "7,714.80" (ASCII digits). */
export function formatSar(amount: number): string {
    return new Intl.NumberFormat("en-US", {
        minimumFractionDigits: Number.isInteger(amount) ? 0 : 2,
        maximumFractionDigits: 2,
    }).format(amount);
}

/** True for an absolute http or https URL; anything else is not made a link. */
export function isHttpUrl(value: string): boolean {
    try {
        const url = new URL(value);
        return url.protocol === "https:" || url.protocol === "http:";
    } catch {
        return false;
    }
}
