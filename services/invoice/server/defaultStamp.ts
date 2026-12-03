import { readFile } from "node:fs/promises";
import path from "node:path";

// Variables
import { DEFAULT_STAMP_SRC } from "@/lib/variables";

/**
 * Resolves the default official stamp to a data URL for the PDF.
 *
 * Puppeteer renders the invoice with `page.setContent`, i.e. from a string on
 * about:blank. A relative `src="/stamp.png"` there has no origin to resolve
 * against and silently loads nothing. Inlining the image as base64 makes the
 * stamp part of the document itself: no request, no CORS, no auth wall.
 *
 * Sources, in order:
 *   1. A `data:` URL in NEXT_PUBLIC_STAMP_URL — used as-is.
 *   2. An absolute https URL in NEXT_PUBLIC_STAMP_URL — fetched once.
 *   3. A path under public/ (the default, `/stamp.png`) — read from disk,
 *      falling back to fetching it from this deployment's own origin, since
 *      on Vercel public/ is served from the CDN and is not always on the
 *      function's filesystem.
 *
 * Returns "" when nothing loads, which the templates read as "print no stamp"
 * rather than printing a broken image. Only the deployment's own configured
 * source is ever fetched — never anything from the request body.
 */

/** Generous for a stamp, but bounded so a bad URL cannot balloon the PDF. */
const MAX_STAMP_BYTES = 2 * 1024 * 1024;

const MIME_BY_EXT: Record<string, string> = {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".gif": "image/gif",
    ".svg": "image/svg+xml",
};

/** One successful load per process; the stamp does not change between requests. */
let cached: string | null = null;

const toDataUrl = (bytes: Uint8Array, mime: string) =>
    `data:${mime};base64,${Buffer.from(bytes).toString("base64")}`;

async function fromDisk(publicPath: string): Promise<string> {
    const publicDir = path.join(process.cwd(), "public");
    const file = path.normalize(path.join(publicDir, publicPath));
    // Refuse anything that climbs out of public/ ("../../etc/passwd").
    if (!file.startsWith(publicDir + path.sep)) return "";

    const bytes = await readFile(file);
    if (bytes.byteLength > MAX_STAMP_BYTES) return "";
    const mime = MIME_BY_EXT[path.extname(file).toLowerCase()];
    return mime ? toDataUrl(bytes, mime) : "";
}

async function fromUrl(url: URL): Promise<string> {
    const res = await fetch(url, { cache: "no-store" });
    if (!res.ok) return "";
    const mime = (res.headers.get("content-type") ?? "").split(";")[0].trim();
    if (!mime.startsWith("image/")) return "";
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (bytes.byteLength > MAX_STAMP_BYTES) return "";
    return toDataUrl(bytes, mime);
}

export async function resolveDefaultStamp(origin: string): Promise<string> {
    if (cached) return cached;

    const src = DEFAULT_STAMP_SRC.trim();
    if (!src) return "";

    let result = "";
    try {
        if (src.startsWith("data:image/")) {
            result = src;
        } else if (/^https:\/\//i.test(src)) {
            result = await fromUrl(new URL(src));
        } else if (src.startsWith("/")) {
            result = await fromDisk(src).catch(() => "");
            if (!result) {
                result = await fromUrl(new URL(src, origin)).catch(() => "");
            }
        }
    } catch (error) {
        console.warn("Default stamp could not be loaded:", error);
        result = "";
    }

    // Failures are not cached, so adding public/stamp.png takes effect on the
    // next invoice without a restart.
    if (result) cached = result;
    return result;
}
