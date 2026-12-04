/**
 * A trimmed environment variable, or undefined when it is unset or blank. Read
 * at call time, never at import time, so a setting changed in a test or after
 * a redeploy is seen. Server only.
 */
export function envValue(name: string): string | undefined {
    const raw = process.env[name]?.trim();
    return raw ? raw : undefined;
}
