/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * An in-memory fake of the parts of the Notion API the registry and the archive
 * call: databases.retrieve, dataSources.query (property filters, created_time
 * sorting, pagination), pages.create and pages.update, blocks.children.list.
 * The filters it knows are the ones the code uses: title/number/select/checkbox
 * equals, rich_text equals/contains/starts_with/is_empty, url is_empty and
 * date on_or_after; any other shape throws so a new one cannot pass unnoticed.
 * Shared by the offline test scripts. No network, no credentials.
 */

import { APIErrorCode, APIResponseError } from "@notionhq/client";

export type Json = Record<string, any>;
export type FakePage = {
    object: "page";
    id: string;
    created_time: string;
    url: string;
    parent: Json;
    properties: Json;
    children: Json[];
};

function toReadProperty(value: Json): Json {
    const text = (items: Json[]) =>
        items.map((item) => ({ plain_text: item.text.content }));
    for (const items of [value.title, value.rich_text]) {
        for (const item of items ?? []) {
            if (item.text.content.length > 2000) {
                throw new Error("rich text over 2000 characters");
            }
        }
    }
    if ("title" in value) return { type: "title", title: text(value.title) };
    if ("rich_text" in value) {
        return { type: "rich_text", rich_text: text(value.rich_text) };
    }
    if ("select" in value) {
        if (value.select.name.includes(",")) throw new Error("comma in option");
        return { type: "select", select: { name: value.select.name } };
    }
    if ("number" in value) return { type: "number", number: value.number };
    if ("phone_number" in value) {
        return { type: "phone_number", phone_number: value.phone_number };
    }
    if ("email" in value) return { type: "email", email: value.email };
    if ("url" in value) return { type: "url", url: value.url };
    if ("date" in value) return { type: "date", date: value.date };
    if ("checkbox" in value)
        return { type: "checkbox", checkbox: value.checkbox };
    throw new Error("fake: unsupported property");
}

export const textOfProp = (prop: Json | undefined): string => {
    if (!prop) return "";
    if (prop.type === "title")
        return prop.title.map((t: Json) => t.plain_text).join("");
    if (prop.type === "rich_text") {
        return prop.rich_text.map((t: Json) => t.plain_text).join("");
    }
    if (prop.type === "select") return prop.select?.name ?? "";
    if (prop.type === "url") return prop.url ?? "";
    if (prop.type === "email") return prop.email ?? "";
    if (prop.type === "phone_number") return prop.phone_number ?? "";
    return "";
};

function matches(page: FakePage, filter: Json | undefined): boolean {
    if (!filter) return true;
    if (filter.and) return filter.and.every((f: Json) => matches(page, f));
    if (filter.or) return filter.or.some((f: Json) => matches(page, f));

    const prop: Json | undefined = page.properties[filter.property];
    if (filter.title) return textOfProp(prop) === filter.title.equals;
    if (filter.rich_text) {
        const value = textOfProp(prop);
        const rule = filter.rich_text;
        if ("equals" in rule) return value === rule.equals;
        if ("starts_with" in rule) return value.startsWith(rule.starts_with);
        if ("contains" in rule) return value.includes(rule.contains);
        return value === "";
    }
    if (filter.date) {
        const start: string | undefined = prop?.date?.start;
        if (!start) return false;
        if ("on_or_after" in filter.date) {
            return Date.parse(start) >= Date.parse(filter.date.on_or_after);
        }
        throw new Error("fake: unsupported date filter");
    }
    if (filter.url) return textOfProp(prop) === "";
    if (filter.number) return (prop?.number ?? null) === filter.number.equals;
    if (filter.select)
        return (prop?.select?.name ?? null) === filter.select.equals;
    if (filter.checkbox)
        return (prop?.checkbox ?? false) === filter.checkbox.equals;
    throw new Error("fake: unsupported filter");
}

export class FakeNotion {
    pages = new Map<string, FakePage>();
    calls: string[] = [];
    private failures: Array<{
        method: string;
        status: number;
        times: number;
        afterEffect: boolean;
    }> = [];
    private sequence = 0;
    /** Results per response, small so that pagination is exercised. */
    pageSize = 2;

    /**
     * Makes the next `times` calls of `method` fail with an HTTP `status`. With
     * `afterEffect` the call does its work first and only then fails, like a
     * request whose answer was lost.
     */
    failNext(method: string, status: number, times = 1, afterEffect = false) {
        this.failures.push({ method, status, times, afterEffect });
    }

    get writes() {
        return this.calls.filter(
            (c) => c === "pages.create" || c === "pages.update"
        ).length;
    }

    private enter(method: string) {
        this.calls.push(method);
        this.failIfScheduled(method, false);
    }

    /** For a failure scheduled "after the effect": call once the work is done. */
    private leave(method: string) {
        this.failIfScheduled(method, true);
    }

    private failIfScheduled(method: string, afterEffect: boolean) {
        const failure = this.failures.find(
            (f) =>
                f.method === method &&
                f.times > 0 &&
                f.afterEffect === afterEffect
        );
        if (failure) {
            failure.times -= 1;
            throw new APIResponseError({
                code:
                    failure.status === 429
                        ? APIErrorCode.RateLimited
                        : APIErrorCode.InternalServerError,
                status: failure.status,
                message: "simulated failure",
                headers: new Headers(
                    failure.status === 429 ? { "retry-after": "0" } : {}
                ),
                rawBodyText: "{}",
                additional_data: undefined,
                request_id: undefined,
            });
        }
    }

    private store(args: Json, extra: Json = {}): FakePage {
        const properties: Json = {};
        for (const [name, value] of Object.entries<Json>(
            args.properties ?? {}
        )) {
            properties[name] = toReadProperty(value);
        }
        this.sequence += 1;
        const page: FakePage = {
            object: "page",
            id: `page-${this.sequence}`,
            created_time: new Date(
                Date.UTC(2026, 0, 1) + this.sequence * 1000
            ).toISOString(),
            url: `https://notion.test/page-${this.sequence}`,
            parent: args.parent,
            properties,
            children: args.children ?? [],
            ...extra,
        };
        this.pages.set(page.id, page);
        return page;
    }

    /** Seeds an order page directly, as the owner or another tool would. */
    seed(dataSource: string, properties: Json): FakePage {
        return this.store({
            parent: { data_source_id: dataSource },
            properties,
        });
    }

    client = {
        databases: {
            retrieve: async (args: Json) => {
                this.enter("databases.retrieve");
                return {
                    object: "database",
                    id: args.database_id,
                    data_sources: [{ id: `ds-${args.database_id}`, name: "x" }],
                };
            },
        },
        dataSources: {
            query: async (args: Json) => {
                this.enter("dataSources.query");
                const all = [...this.pages.values()]
                    .filter(
                        (p) => p.parent.data_source_id === args.data_source_id
                    )
                    .filter((p) => matches(p, args.filter))
                    .sort((a, b) =>
                        a.created_time.localeCompare(b.created_time)
                    );
                const start = Number(args.start_cursor ?? 0);
                const size = Math.min(args.page_size ?? 100, this.pageSize);
                const results = all.slice(start, start + size);
                const more = start + size < all.length;
                return {
                    object: "list",
                    results,
                    has_more: more,
                    next_cursor: more ? String(start + size) : null,
                };
            },
        },
        pages: {
            create: async (args: Json) => {
                this.enter("pages.create");
                const page = this.store(args);
                this.leave("pages.create");
                return page;
            },
            update: async (args: Json) => {
                this.enter("pages.update");
                const page = this.pages.get(args.page_id);
                if (!page) throw new Error("fake: no such page");
                for (const [name, value] of Object.entries<Json>(
                    args.properties ?? {}
                )) {
                    page.properties[name] = toReadProperty(value);
                }
                return page;
            },
        },
        blocks: {
            children: {
                list: async (args: Json) => {
                    this.enter("blocks.children.list");
                    const all = [...this.pages.values()].filter(
                        (p) => p.parent.page_id === args.block_id
                    );
                    const start = Number(args.start_cursor ?? 0);
                    const size = Math.min(args.page_size ?? 100, this.pageSize);
                    const more = start + size < all.length;
                    return {
                        object: "list",
                        results: all.slice(start, start + size).map((p) => ({
                            object: "block",
                            id: p.id,
                            type: "child_page",
                            child_page: {
                                title: textOfProp(p.properties.title),
                            },
                        })),
                        has_more: more,
                        next_cursor: more ? String(start + size) : null,
                    };
                },
            },
        },
    };

    // ---- inspection helpers ----
    order(orderId: string): FakePage | undefined {
        return [...this.pages.values()].find(
            (p) =>
                p.parent.data_source_id === "ds-db-orders" &&
                textOfProp(p.properties["رقم الطلب"]) === orderId
        );
    }
    inSource(dataSource: string): FakePage[] {
        return [...this.pages.values()].filter(
            (p) => p.parent.data_source_id === dataSource
        );
    }
    childPagesTitled(title: string): FakePage[] {
        return [...this.pages.values()].filter(
            (p) => p.parent.page_id && textOfProp(p.properties.title) === title
        );
    }
}
