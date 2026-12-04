import { NextResponse } from "next/server";

export type LimitedJsonOptions = {
    /** Largest body accepted, in bytes. */
    maxBytes: number;
    /**
     * Also accept bodies whose strings contain raw control characters (an
     * unescaped line break inside a JSON string), which strict JSON forbids but
     * SMS-forwarding apps produce when they paste a message into a template.
     */
    lenient?: boolean;
};

export type LimitedJsonResult =
    | { ok: true; value: unknown }
    | { ok: false; response: NextResponse };

const JSON_CONTENT_TYPE = /^application\/(?:[a-z0-9.+-]*\+)?json\s*(?:;|$)/i;

/** A backslash, spelled out so no tool that rewrites escapes can alter it. */
const BACKSLASH = String.fromCharCode(92);

function fail(status: number, error: string): LimitedJsonResult {
    return {
        ok: false,
        response: NextResponse.json({ success: false, error }, { status }),
    };
}

/**
 * Reads the request body without ever holding more than `maxBytes` of it: the
 * stream is cancelled the moment it goes over. Returns null when it did.
 */
async function readBytesWithin(
    request: Request,
    maxBytes: number
): Promise<Uint8Array | null> {
    if (!request.body) return new Uint8Array(0);

    const reader = request.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;

    for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > maxBytes) {
            await reader.cancel().catch(() => undefined);
            return null;
        }
        chunks.push(value);
    }

    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
        merged.set(chunk, offset);
        offset += chunk.byteLength;
    }
    return merged;
}

/**
 * Escapes the control characters (line breaks, tabs) that appear inside string
 * literals so the body becomes valid JSON. Characters outside strings and
 * escape sequences are left exactly as they are.
 */
function escapeControlCharsInStrings(raw: string): string {
    let out = "";
    let inString = false;
    let escaped = false;

    for (const ch of raw) {
        if (!inString) {
            if (ch === '"') inString = true;
            out += ch;
        } else if (escaped) {
            escaped = false;
            out += ch;
        } else if (ch === BACKSLASH) {
            escaped = true;
            out += ch;
        } else if (ch === '"') {
            inString = false;
            out += ch;
        } else if (ch === "\n") {
            out += BACKSLASH + "n";
        } else if (ch === "\r") {
            out += BACKSLASH + "r";
        } else if (ch === "\t") {
            out += BACKSLASH + "t";
        } else if (ch.charCodeAt(0) < 0x20) {
            out +=
                BACKSLASH +
                "u" +
                ch.charCodeAt(0).toString(16).padStart(4, "0");
        } else {
            out += ch;
        }
    }
    return out;
}

/**
 * Reads a JSON request body with a hard size limit. The content type must be
 * JSON (415), the body no larger than `maxBytes` (413) and valid JSON (400).
 * On any failure the response to send is returned; nothing about the body is
 * echoed back.
 */
export async function readLimitedJson(
    request: Request,
    options: LimitedJsonOptions
): Promise<LimitedJsonResult> {
    const contentType = (request.headers.get("content-type") ?? "").trim();
    if (!JSON_CONTENT_TYPE.test(contentType)) {
        return fail(415, "unsupported_media_type");
    }

    const declared = request.headers.get("content-length");
    if (declared !== null && Number(declared) > options.maxBytes) {
        return fail(413, "payload_too_large");
    }

    const bytes = await readBytesWithin(request, options.maxBytes);
    if (bytes === null) return fail(413, "payload_too_large");

    let text = new TextDecoder("utf-8").decode(bytes);
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    if (text.trim().length === 0) return fail(400, "empty_body");

    try {
        return { ok: true, value: JSON.parse(text) };
    } catch {
        if (options.lenient) {
            try {
                return {
                    ok: true,
                    value: JSON.parse(escapeControlCharsInStrings(text)),
                };
            } catch {
                // fall through to the same answer as a strict failure
            }
        }
        return fail(400, "invalid_json");
    }
}

export type LimitedFormResult =
    | { ok: true; params: URLSearchParams }
    | { ok: false; status: 413 | 415 };

const FORM_CONTENT_TYPE = /^application\/x-www-form-urlencoded\s*(?:;|$)/i;

/**
 * Reads an application/x-www-form-urlencoded body without ever holding more
 * than `maxBytes` of it. The caller turns a failure into its own response
 * (the confirm page answers in HTML, not JSON).
 */
export async function readLimitedForm(
    request: Request,
    maxBytes: number
): Promise<LimitedFormResult> {
    const contentType = (request.headers.get("content-type") ?? "").trim();
    if (!FORM_CONTENT_TYPE.test(contentType)) return { ok: false, status: 415 };

    const declared = request.headers.get("content-length");
    if (declared !== null && Number(declared) > maxBytes) {
        return { ok: false, status: 413 };
    }

    const bytes = await readBytesWithin(request, maxBytes);
    if (bytes === null) return { ok: false, status: 413 };

    return {
        ok: true,
        params: new URLSearchParams(new TextDecoder("utf-8").decode(bytes)),
    };
}
