import { createHash, timingSafeEqual } from "node:crypto";

/**
 * Constant-time comparison of a secret supplied by a caller with the one the
 * server expects. Both sides are hashed with SHA-256 first, so the buffers
 * handed to `timingSafeEqual` always have the same length and neither the
 * length of the real secret nor how much of a guess matched is observable.
 *
 * An empty or non-string `provided` never matches, and an empty `expected`
 * (the setting is missing) never matches anything.
 */
export function secretsMatch(provided: unknown, expected: string): boolean {
    if (typeof provided !== "string" || provided.length === 0) return false;
    if (expected.length === 0) return false;

    const a = createHash("sha256").update(provided).digest();
    const b = createHash("sha256").update(expected).digest();
    return timingSafeEqual(a, b);
}

/** Lowercase hex SHA-256 of a string. */
export function sha256Hex(value: string): string {
    return createHash("sha256").update(value).digest("hex");
}
