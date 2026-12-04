import { isHTTPResponseError } from "@notionhq/client";

/** Error codes look like "EAUTH" or "rate_limited"; anything else is not logged. */
const SAFE_CODE = /^[A-Za-z][A-Za-z0-9_]{1,39}$/;

/**
 * Logs a failure from a route handler without leaking anything about the
 * request: only the error's class name and, when it has one, its short code
 * ("ECONNECTION", "rate_limited") and a Notion HTTP status. Never the message
 * (it can echo property values or a mail address), never the body, never the
 * SMS text, names, phone numbers or secrets.
 */
export function logRouteError(scope: string, error: unknown): void {
    const info: { errorClass: string; code?: string; status?: number } = {
        errorClass:
            error instanceof Error
                ? error.name || error.constructor.name
                : typeof error,
    };

    const code = (error as { code?: unknown } | null)?.code;
    if (typeof code === "string" && SAFE_CODE.test(code)) info.code = code;
    if (isHTTPResponseError(error)) info.status = error.status;

    console.error(`[${scope}]`, info);
}
