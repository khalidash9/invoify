/**
 * Notion plumbing shared by the registry and the invoice archive: the API
 * client, the environment settings, retry with backoff, an in-process lock,
 * the data-source id cache and small readers and writers for page properties.
 *
 * Server only. Nothing here may be imported from client components: it reads
 * secrets from `process.env`.
 */

import { Client, isHTTPResponseError } from "@notionhq/client";

import { envValue } from "../server/env";

// ---------------------------------------------------------------------------
// Types derived from the installed SDK, so they cannot drift from it
// ---------------------------------------------------------------------------

type CreatePageArgs = Parameters<Client["pages"]["create"]>[0];
type QueryArgs = Parameters<Client["dataSources"]["query"]>[0];

/** The `properties` object of a create or update request. */
export type PropertiesInput = NonNullable<CreatePageArgs["properties"]>;
export type PropertyInput = PropertiesInput[string];
export type BlockInput = NonNullable<CreatePageArgs["children"]>[number];
export type QueryFilter = NonNullable<QueryArgs["filter"]>;
export type QuerySort = NonNullable<QueryArgs["sorts"]>[number];

/** A page with its properties (the "partial" form carries only an id). */
export type FullPage = Extract<
    Awaited<ReturnType<Client["pages"]["create"]>>,
    { properties: unknown }
>;
export type PropertyValue = FullPage["properties"][string];

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

/** A required setting is missing or unusable. Maps to a 500, never to a 4xx. */
export class NotionConfigError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "NotionConfigError";
    }
}

export { envValue };

function requiredEnv(label: string, ...names: string[]): string {
    for (const name of names) {
        const value = envValue(name);
        if (value) return value;
    }
    throw new NotionConfigError(`${label} is not set`);
}

export function ordersDatabaseId(): string {
    return requiredEnv(
        "orders database id",
        "NOTION_ORDERS_DATABASE_ID",
        "NOTION_DATABASE_ID"
    );
}

export function clientsDatabaseId(): string {
    return requiredEnv("clients database id", "NOTION_CLIENTS_DATABASE_ID");
}

/** The root page «سجل العملاء» that the invoice archive lives under. */
export function clientsRootPageId(): string {
    return requiredEnv("clients page id", "NOTION_CLIENTS_PAGE_ID");
}

// ---------------------------------------------------------------------------
// Client
// ---------------------------------------------------------------------------

let injectedClient: Client | null = null;
let sharedClient: Client | null = null;
const dataSourceIds = new Map<string, Promise<string>>();

/** Replaces the Notion client (a fake in tests). Pass null to restore it. */
export function setNotionClientForTests(client: Client | null): void {
    injectedClient = client;
    sharedClient = null;
    dataSourceIds.clear();
}

/**
 * The Notion client. Its own retries are switched off: `withRetry` below
 * retries whole find-then-write units instead, so a retried create first
 * looks again for the page the failed attempt may have made.
 */
export function notion(): Client {
    if (injectedClient) return injectedClient;
    if (!sharedClient) {
        sharedClient = new Client({
            auth: requiredEnv("Notion API key", "NOTION_API_KEY"),
            retry: false,
            timeoutMs: 15_000,
        });
    }
    return sharedClient;
}

/**
 * Resolves a database's data source id once and caches it in module scope.
 * A failed lookup is not cached.
 */
export function dataSourceIdFor(databaseId: string): Promise<string> {
    let cached = dataSourceIds.get(databaseId);
    if (!cached) {
        cached = notion()
            .databases.retrieve({ database_id: databaseId })
            .then((database) => {
                const id =
                    "data_sources" in database
                        ? database.data_sources[0]?.id
                        : undefined;
                if (!id)
                    throw new NotionConfigError("database has no data source");
                return id;
            });
        dataSourceIds.set(databaseId, cached);
        cached.catch(() => dataSourceIds.delete(databaseId));
    }
    return cached;
}

// ---------------------------------------------------------------------------
// Retry and locking
// ---------------------------------------------------------------------------

const MAX_ATTEMPTS = 3;
const BASE_BACKOFF_MS = 400;
const MAX_RETRY_DELAY_MS = 8_000;

function retryAfterMs(headers: unknown): number | null {
    let value: unknown;
    if (headers && typeof (headers as Headers).get === "function") {
        value = (headers as Headers).get("retry-after");
    } else if (headers && typeof headers === "object") {
        value = Object.entries(headers).find(
            ([key]) => key.toLowerCase() === "retry-after"
        )?.[1];
    }
    const seconds = Number(value);
    return value !== null &&
        value !== undefined &&
        Number.isFinite(seconds) &&
        seconds >= 0
        ? seconds * 1000
        : null;
}

/** Milliseconds to wait before another try, or null when the error is final. */
function retryDelayMs(error: unknown, attempt: number): number | null {
    if (!isHTTPResponseError(error)) return null;
    if (error.status !== 429 && error.status < 500) return null;

    const advised = retryAfterMs(error.headers);
    const backoff = BASE_BACKOFF_MS * 2 ** (attempt - 1);
    return Math.min(MAX_RETRY_DELAY_MS, advised ?? backoff);
}

/**
 * Runs `operation`, trying again after a Notion 429 or 5xx (up to three tries
 * in all, honouring Retry-After). Any other failure is thrown at once. Wrap a
 * whole find-then-write unit, never a bare create: the write may have
 * succeeded even though the response was lost.
 */
export async function withRetry<T>(operation: () => Promise<T>): Promise<T> {
    for (let attempt = 1; ; attempt += 1) {
        try {
            return await operation();
        } catch (error) {
            const delay = retryDelayMs(error, attempt);
            if (delay === null || attempt >= MAX_ATTEMPTS) throw error;
            await new Promise((resolve) => setTimeout(resolve, delay));
        }
    }
}

const locks = new Map<string, Promise<unknown>>();

/**
 * Runs `task` after every earlier task with the same key has finished, so two
 * requests in this process cannot both create the same page. It does nothing
 * across processes: Notion has no transactions.
 */
export async function runExclusive<T>(
    key: string,
    task: () => Promise<T>
): Promise<T> {
    const previous = locks.get(key) ?? Promise.resolve();
    const run = previous.catch(() => undefined).then(task);
    const tail = run.catch(() => undefined);
    locks.set(key, tail);
    try {
        return await run;
    } finally {
        if (locks.get(key) === tail) locks.delete(key);
    }
}

// ---------------------------------------------------------------------------
// Queries
// ---------------------------------------------------------------------------

function isPage(result: { object: string }): result is FullPage {
    return result.object === "page" && "properties" in result;
}

/** Pages of a data source matching `filter`, following pagination, up to `limit`. */
export async function queryPages(
    dataSourceId: string,
    options: { filter?: QueryFilter; sorts?: QuerySort[]; limit?: number } = {}
): Promise<FullPage[]> {
    const limit = options.limit ?? 100;
    const pages: FullPage[] = [];
    let cursor: string | undefined;

    do {
        const response = await notion().dataSources.query({
            data_source_id: dataSourceId,
            filter: options.filter,
            sorts: options.sorts,
            start_cursor: cursor,
            page_size: Math.min(100, limit - pages.length),
            result_type: "page",
        });
        for (const result of response.results) {
            if (isPage(result)) pages.push(result);
        }
        cursor =
            response.has_more && response.next_cursor
                ? response.next_cursor
                : undefined;
    } while (cursor && pages.length < limit);

    return pages.slice(0, limit);
}

export const OLDEST_FIRST: QuerySort[] = [
    { timestamp: "created_time", direction: "ascending" },
];

// ---------------------------------------------------------------------------
// Property writers
// ---------------------------------------------------------------------------

/** Notion rejects rich text longer than this in one item. */
export const MAX_TEXT_LENGTH = 2000;
const MAX_OPTION_LENGTH = 100;

/** Cuts to `max` UTF-16 units without leaving half of a surrogate pair. */
export function truncate(value: string, max = MAX_TEXT_LENGTH): string {
    if (value.length <= max) return value;
    const cut = value.slice(0, max);
    const last = cut.charCodeAt(cut.length - 1);
    return last >= 0xd800 && last <= 0xdbff ? cut.slice(0, -1) : cut;
}

function textItems(value: string) {
    return value
        ? [{ type: "text" as const, text: { content: truncate(value) } }]
        : [];
}

/** Select option names cannot contain commas; use the Arabic comma instead. */
function optionName(value: string): string {
    return truncate(value.replace(/,/g, "،").trim(), MAX_OPTION_LENGTH);
}

export const prop = {
    title: (value: string): PropertyInput => ({ title: textItems(value) }),
    richText: (value: string): PropertyInput => ({
        rich_text: textItems(value),
    }),
    select: (name: string): PropertyInput => ({
        select: { name: optionName(name) },
    }),
    number: (value: number | null): PropertyInput => ({ number: value }),
    phone: (value: string | null): PropertyInput => ({ phone_number: value }),
    email: (value: string | null): PropertyInput => ({ email: value }),
    url: (value: string | null): PropertyInput => ({ url: value }),
    date: (iso: string | null): PropertyInput => ({
        date: iso ? { start: iso } : null,
    }),
    checkbox: (value: boolean): PropertyInput => ({ checkbox: value }),
};

/** An ISO 8601 string for anything Date can parse, or null. */
export function toIsoDate(value: unknown): string | null {
    if (typeof value !== "string" || value.trim() === "") return null;
    const time = Date.parse(value.trim());
    return Number.isNaN(time) ? null : new Date(time).toISOString();
}

// ---------------------------------------------------------------------------
// Property readers
// ---------------------------------------------------------------------------

/** The text of a title, rich text, select, url, phone, email or number property. */
export function textOf(property: PropertyValue | undefined): string {
    if (!property) return "";
    switch (property.type) {
        case "title":
            return property.title.map((part) => part.plain_text).join("");
        case "rich_text":
            return property.rich_text.map((part) => part.plain_text).join("");
        case "select":
            return property.select?.name ?? "";
        case "url":
            return property.url ?? "";
        case "phone_number":
            return property.phone_number ?? "";
        case "email":
            return property.email ?? "";
        case "number":
            return property.number === null ? "" : String(property.number);
        default:
            return "";
    }
}

export function numberOf(property: PropertyValue | undefined): number | null {
    return property?.type === "number" ? property.number : null;
}

export function dateOf(property: PropertyValue | undefined): string | null {
    return property?.type === "date" ? (property.date?.start ?? null) : null;
}

export function checkboxOf(property: PropertyValue | undefined): boolean {
    return property?.type === "checkbox" ? property.checkbox : false;
}
