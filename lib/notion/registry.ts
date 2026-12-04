/**
 * The Notion registry: orders and clients, as the website and the bank-SMS
 * webhook read and write them. Server only.
 *
 * Every function that finds a page before writing it runs inside `runExclusive`
 * (no two requests in this process create the same page) and `withRetry` (a
 * Notion 429 or 5xx is tried again, and the retry looks for the page again
 * first). Notion has no transactions, so none of this holds across processes.
 */

import { getCatalogItem, isExcludedItem, priceFor } from "../orders/catalog";
import { formatRiyadh } from "./archive";
import {
    OLDEST_FIRST,
    type FullPage,
    type PropertiesInput,
    type QueryFilter,
    checkboxOf,
    clientsDatabaseId,
    dataSourceIdFor,
    dateOf,
    notion,
    numberOf,
    ordersDatabaseId,
    prop,
    queryPages,
    runExclusive,
    textOf,
    toIsoDate,
    truncate,
    withRetry,
    MAX_TEXT_LENGTH,
} from "./client";

// ---------------------------------------------------------------------------
// Property names (exact, Arabic)
// ---------------------------------------------------------------------------

export const ORDER = {
    title: "رقم الطلب",
    customerName: "اسم العميل",
    city: "المدينة",
    itemId: "معرف المنتج أو الخدمة",
    itemName: "الخدمة أو المنتج",
    paymentRef: "مرجع إثبات الدفع",
    paymentSource: "مصدر تأكيد الدفع",
    notes: "ملاحظات",
    phone: "رقم الجوال",
    email: "البريد الإلكتروني",
    orderType: "نوع الطلب",
    orderStatus: "حالة الطلب",
    paymentStatus: "حالة الدفع",
    amount: "المبلغ",
    paymentConfirmedAt: "وقت تأكيد الدفع",
    appointment: "موعد الحجز",
    sheetUpdatedAt: "آخر تحديث في الشيت",
    invoiceUrl: "رابط الفاتورة",
    test: "اختبار",
} as const;

export const CLIENT = {
    title: "الاسم",
    phone: "رقم الجوال",
    email: "البريد الإلكتروني",
    channel: "القناة",
    requestedService: "الخدمة المطلوبة",
    notes: "ملاحظات",
    syncKey: "مفتاح المزامنة",
    firstContact: "تاريخ أول تواصل",
    lastContact: "تاريخ آخر تواصل",
    sheetUpdatedAt: "آخر تحديث في الشيت",
    sourceUrl: "رابط المصدر",
    test: "اختبار",
} as const;

export const PAYMENT_STATUS = {
    awaitingTransfer: "بانتظار التحويل البنكي",
    transferReported: "تحويل بانتظار المراجعة",
    paid: "مدفوع ومؤكد",
    awaitingOwner: "بانتظار تأكيد المالك",
} as const;

const NEW_ORDER_STATUS = "طلب جديد";
const TEST_MARKER = "اختبار";

/** "مصدر تأكيد الدفع" when a bank SMS confirmed the payment. */
export const SMS_PAYMENT_SOURCE = "رسالة بنك الراجحي";
/** "مصدر تأكيد الدفع" when the owner pressed the button in the email. */
export const MANUAL_PAYMENT_SOURCE = "تأكيد يدوي من المالك (إيميل)";
/**
 * Written to ملاحظات once the owner has been emailed about an order. It is both
 * the audit trail and the key that stops a second email for the same order.
 */
export const EMAIL_SENT_MARKER = "تم إرسال إيميل التأكيد";

export type WriteResult = { pageId: string; created: boolean };

/** Raised if an excluded item ever reaches Notion; the routes stop it earlier. */
export class ExcludedItemError extends Error {
    constructor() {
        super("excluded items are never written to Notion");
        this.name = "ExcludedItemError";
    }
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

const VALID_EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function validEmail(value: string | undefined): string | null {
    const email = value?.trim();
    return email && email.length <= 254 && VALID_EMAIL.test(email)
        ? email
        : null;
}

function containsTestMarker(...values: Array<string | undefined>): boolean {
    return values.some((value) => value?.includes(TEST_MARKER));
}

/** A test order: the customer name or the notes say "اختبار". */
export function isTestOrder(name?: string, notes?: string): boolean {
    return containsTestMarker(name, notes);
}

/**
 * The key two records of the same person share: digits only, the Saudi
 * country code folded into the national "05XXXXXXXX" form. Empty when there is
 * no usable number.
 */
export function normalizePhoneKey(raw: unknown): string {
    if (typeof raw !== "string") return "";
    let digits = raw.replace(/\D/g, "");
    if (digits.startsWith("00")) digits = digits.slice(2);
    if (digits.startsWith("966")) digits = digits.slice(3);
    if (/^5\d{8}$/.test(digits)) digits = `0${digits}`;
    return digits.length >= 7 ? digits : "";
}

function titleEquals(property: string, value: string): QueryFilter {
    return { property, title: { equals: value } };
}

// ---------------------------------------------------------------------------
// Orders
// ---------------------------------------------------------------------------

export type OrderInput = {
    orderId: string;
    name?: string;
    phone?: string;
    email?: string;
    /** The display name the website sends ("الخدمة أو المنتج"). */
    service?: string;
    itemId?: string;
    /** product | service | partner_service, stored as the website sent it. */
    orderType?: string;
    notes?: string;
    /** "Created at" from the website. */
    createdAt?: string;
    appointmentStart?: string;
};

/** What the webhook needs to know about an order page. */
export type OrderRecord = {
    pageId: string;
    orderNumber: string;
    customerName: string;
    phone: string;
    email: string;
    city: string;
    itemId: string;
    itemName: string;
    amount: number | null;
    notes: string;
    paymentStatus: string;
    paymentRef: string;
    invoiceUrl: string;
    paymentSource: string;
    paymentConfirmedAt: string | null;
    /** The "اختبار" checkbox. */
    test: boolean;
};

export function toOrderRecord(page: FullPage): OrderRecord {
    const p = page.properties;
    return {
        pageId: page.id,
        orderNumber: textOf(p[ORDER.title]),
        customerName: textOf(p[ORDER.customerName]),
        phone: textOf(p[ORDER.phone]),
        email: textOf(p[ORDER.email]),
        city: textOf(p[ORDER.city]),
        itemId: textOf(p[ORDER.itemId]),
        itemName: textOf(p[ORDER.itemName]),
        amount: numberOf(p[ORDER.amount]),
        notes: textOf(p[ORDER.notes]),
        paymentStatus: textOf(p[ORDER.paymentStatus]),
        paymentRef: textOf(p[ORDER.paymentRef]),
        invoiceUrl: textOf(p[ORDER.invoiceUrl]),
        paymentSource: textOf(p[ORDER.paymentSource]),
        paymentConfirmedAt: dateOf(p[ORDER.paymentConfirmedAt]),
        test: checkboxOf(p[ORDER.test]),
    };
}

async function findOrderPage(
    dataSourceId: string,
    orderId: string
): Promise<FullPage | undefined> {
    const [page] = await queryPages(dataSourceId, {
        filter: titleEquals(ORDER.title, orderId),
        sorts: OLDEST_FIRST,
        limit: 1,
    });
    return page;
}

/**
 * Creates the order page, or updates it when a page with this order id exists
 * (repeating the same body yields one page).
 *
 * On create the defaults apply: حالة الطلب "طلب جديد", حالة الدفع "بانتظار
 * التحويل البنكي", موعد الحجز, آخر تحديث في الشيت and ملاحظات from the website.
 * On update only the customer and item fields are refreshed; the status, the
 * notes, the booking and sheet times, رابط الفاتورة and المدينة are never
 * touched, because the owner and the SMS webhook change them after creation.
 * "اختبار" is ticked when the name or notes say "اختبار", and is never
 * unticked by an update. The amount always comes from the catalogue, never
 * from the request.
 *
 * `created` is true for the call that made the page. If a create fails in a
 * way that may still have made the page (a 5xx whose answer was lost) and the
 * retry then finds it, that page is this call's own, so `created` is still
 * true: the caller can tell a brand-new order from a repeat even then.
 * `notes` is the page's notes as they stand now.
 */
export type OrderWriteResult = WriteResult & { notes: string };

export async function upsertOrder(
    input: OrderInput
): Promise<OrderWriteResult> {
    if (isExcludedItem(input.itemId)) throw new ExcludedItemError();

    let createAttempted = false;

    return runExclusive(`order:${input.orderId}`, () =>
        withRetry(async () => {
            const dataSourceId = await dataSourceIdFor(ordersDatabaseId());
            const existing = await findOrderPage(dataSourceId, input.orderId);

            const name = input.name?.trim() ?? "";
            const phone = input.phone?.trim() ?? "";
            const email = validEmail(input.email);
            const price = priceFor(input.itemId);
            const itemName =
                input.service?.trim() ||
                getCatalogItem(input.itemId)?.name ||
                "";

            const shared: PropertiesInput = {};
            if (name) shared[ORDER.customerName] = prop.richText(name);
            if (phone) shared[ORDER.phone] = prop.phone(phone);
            if (email) shared[ORDER.email] = prop.email(email);
            if (input.itemId)
                shared[ORDER.itemId] = prop.richText(input.itemId);
            if (itemName) shared[ORDER.itemName] = prop.richText(itemName);
            if (input.orderType)
                shared[ORDER.orderType] = prop.select(input.orderType);
            if (price !== undefined) shared[ORDER.amount] = prop.number(price);

            const isTest = containsTestMarker(input.name, input.notes);

            if (existing) {
                const notes = textOf(existing.properties[ORDER.notes]);
                if (createAttempted) {
                    // Our own earlier attempt made it; nothing left to change.
                    return { pageId: existing.id, created: true, notes };
                }

                const changes = { ...shared };
                if (isTest) changes[ORDER.test] = prop.checkbox(true);
                if (Object.keys(changes).length > 0) {
                    await notion().pages.update({
                        page_id: existing.id,
                        properties: changes,
                    });
                }
                return { pageId: existing.id, created: false, notes };
            }

            const properties: PropertiesInput = {
                ...shared,
                [ORDER.title]: prop.title(input.orderId),
                [ORDER.orderStatus]: prop.select(NEW_ORDER_STATUS),
                [ORDER.paymentStatus]: prop.select(
                    PAYMENT_STATUS.awaitingTransfer
                ),
                [ORDER.test]: prop.checkbox(isTest),
            };
            const appointment = toIsoDate(input.appointmentStart);
            if (appointment)
                properties[ORDER.appointment] = prop.date(appointment);
            const createdAt = toIsoDate(input.createdAt);
            if (createdAt)
                properties[ORDER.sheetUpdatedAt] = prop.date(createdAt);
            if (input.notes?.trim()) {
                properties[ORDER.notes] = prop.richText(input.notes.trim());
            }

            createAttempted = true;
            const page = await notion().pages.create({
                parent: { data_source_id: dataSourceId },
                properties,
            });
            return {
                pageId: page.id,
                created: true,
                notes: input.notes?.trim() ?? "",
            };
        })
    );
}

export type PaymentEvent = "transfer_reported" | "transfer_approved";

/**
 * Applies a status event from the website to an existing order:
 * "transfer_reported" sets حالة الدفع to "تحويل بانتظار المراجعة" and
 * "transfer_approved" to "مدفوع ومؤكد". An unknown order is "not_found"
 * (nothing is created). A late "transfer_reported" never takes a confirmed
 * order, or one waiting for the owner, back to "waiting for review".
 */
export async function applyPaymentEvent(
    orderId: string,
    event: PaymentEvent
): Promise<"updated" | "unchanged" | "not_found"> {
    return runExclusive(`order:${orderId}`, () =>
        withRetry(async () => {
            const dataSourceId = await dataSourceIdFor(ordersDatabaseId());
            const page = await findOrderPage(dataSourceId, orderId);
            if (!page) return "not_found";

            const current = textOf(page.properties[ORDER.paymentStatus]);
            const target =
                event === "transfer_approved"
                    ? PAYMENT_STATUS.paid
                    : PAYMENT_STATUS.transferReported;

            const locked =
                current === PAYMENT_STATUS.paid ||
                (event === "transfer_reported" &&
                    current === PAYMENT_STATUS.awaitingOwner);
            if (current === target || locked) return "unchanged";

            await notion().pages.update({
                page_id: page.id,
                properties: { [ORDER.paymentStatus]: prop.select(target) },
            });
            return "updated";
        })
    );
}

// ---------------------------------------------------------------------------
// Orders: what the bank-SMS webhook needs
// ---------------------------------------------------------------------------

/** The order that already carries this SMS reference, if any. */
export async function findOrderByPaymentRef(
    ref: string
): Promise<OrderRecord | null> {
    return withRetry(async () => {
        const dataSourceId = await dataSourceIdFor(ordersDatabaseId());
        const [page] = await queryPages(dataSourceId, {
            filter: { property: ORDER.paymentRef, rich_text: { equals: ref } },
            sorts: OLDEST_FIRST,
            limit: 1,
        });
        return page ? toOrderRecord(page) : null;
    });
}

/**
 * Open orders for an amount, oldest first: no invoice link yet, this exact
 * amount, waiting for the transfer (or for its review), not a test order and
 * not an excluded item.
 */
export async function findOpenOrdersForAmount(
    amountSar: number
): Promise<OrderRecord[]> {
    return withRetry(async () => {
        const dataSourceId = await dataSourceIdFor(ordersDatabaseId());
        const pages = await queryPages(dataSourceId, {
            filter: {
                and: [
                    { property: ORDER.invoiceUrl, url: { is_empty: true } },
                    { property: ORDER.amount, number: { equals: amountSar } },
                    {
                        or: [
                            {
                                property: ORDER.paymentStatus,
                                select: {
                                    equals: PAYMENT_STATUS.awaitingTransfer,
                                },
                            },
                            {
                                property: ORDER.paymentStatus,
                                select: {
                                    equals: PAYMENT_STATUS.transferReported,
                                },
                            },
                        ],
                    },
                    { property: ORDER.test, checkbox: { equals: false } },
                ],
            },
            sorts: OLDEST_FIRST,
            limit: 100,
        });
        return pages
            .filter((page) => !checkboxOf(page.properties[ORDER.test]))
            .map(toOrderRecord)
            .filter((order) => !isExcludedItem(order.itemId));
    });
}

/** "مرجع إثبات الدفع" of an order the owner confirmed with the email button. */
export const MANUAL_REF_PREFIX = "MANUAL-";

/** How long after the owner's own confirmation a late bank SMS may still be linked to it. */
export const ADOPT_WINDOW_MS = 72 * 60 * 60 * 1000;

const SMS_REF_IN_NOTES = /SMS-[0-9a-fA-F]{16}/;

/** True when the notes already carry a bank SMS reference ("SMS-" and 16 hex digits). */
export function hasSmsEvidence(notes: string): boolean {
    return SMS_REF_IN_NOTES.test(notes);
}

/**
 * Orders the owner confirmed by hand (reference "MANUAL-...") within the last
 * 72 hours for this amount that have no bank SMS attached yet, oldest first:
 * the orders a late bank SMS may be linked to. Test orders and excluded items
 * never are.
 */
export async function findAdoptableOrdersForAmount(
    amountSar: number,
    now: Date
): Promise<OrderRecord[]> {
    const since = new Date(now.getTime() - ADOPT_WINDOW_MS).toISOString();
    return withRetry(async () => {
        const dataSourceId = await dataSourceIdFor(ordersDatabaseId());
        const pages = await queryPages(dataSourceId, {
            filter: {
                and: [
                    { property: ORDER.amount, number: { equals: amountSar } },
                    {
                        property: ORDER.paymentStatus,
                        select: { equals: PAYMENT_STATUS.paid },
                    },
                    {
                        property: ORDER.paymentRef,
                        rich_text: { starts_with: MANUAL_REF_PREFIX },
                    },
                    {
                        property: ORDER.paymentConfirmedAt,
                        date: { on_or_after: since },
                    },
                    { property: ORDER.test, checkbox: { equals: false } },
                ],
            },
            sorts: OLDEST_FIRST,
            limit: 100,
        });
        return pages
            .filter((page) => !checkboxOf(page.properties[ORDER.test]))
            .map(toOrderRecord)
            .filter(
                (order) =>
                    order.paymentRef.startsWith(MANUAL_REF_PREFIX) &&
                    order.paymentConfirmedAt !== null &&
                    Date.parse(order.paymentConfirmedAt) >= Date.parse(since) &&
                    !isExcludedItem(order.itemId) &&
                    !hasSmsEvidence(order.notes)
            );
    });
}

/** The order whose notes carry this SMS reference (a bank SMS linked to it earlier), if any. */
export async function findOrderBySmsEvidence(
    ref: string
): Promise<OrderRecord | null> {
    return withRetry(async () => {
        const dataSourceId = await dataSourceIdFor(ordersDatabaseId());
        const [page] = await queryPages(dataSourceId, {
            filter: { property: ORDER.notes, rich_text: { contains: ref } },
            sorts: OLDEST_FIRST,
            limit: 1,
        });
        return page ? toOrderRecord(page) : null;
    });
}

/** Existing notes with a new line added; the new line is never the part cut. */
export function appendNote(existing: string, addition: string): string {
    const note = truncate(addition, MAX_TEXT_LENGTH);
    if (!existing.trim()) return note;
    const room = MAX_TEXT_LENGTH - note.length - 2;
    if (room <= 0) return note;
    const kept =
        existing.length > room
            ? existing.slice(existing.length - room)
            : existing;
    return `${kept}\n\n${note}`;
}

/** The order with this order number, or null. */
export async function findOrderByNumber(
    orderNumber: string
): Promise<OrderRecord | null> {
    return withRetry(async () => {
        const dataSourceId = await dataSourceIdFor(ordersDatabaseId());
        const page = await findOrderPage(dataSourceId, orderNumber);
        return page ? toOrderRecord(page) : null;
    });
}

/**
 * Records a confirmed payment: رابط الفاتورة, مرجع إثبات الدفع, مصدر تأكيد
 * الدفع, وقت تأكيد الدفع and حالة الدفع "مدفوع ومؤكد", plus the audit note
 * (what was matched, and the SMS text when there is one) added to ملاحظات.
 * Used for both a bank SMS and the owner's button in the email.
 */
export async function markOrderPaid(args: {
    order: OrderRecord;
    invoiceUrl: string;
    ref: string;
    paymentSource: string;
    confirmedAt: Date;
    auditNote: string;
}): Promise<void> {
    await withRetry(() =>
        notion().pages.update({
            page_id: args.order.pageId,
            properties: {
                [ORDER.invoiceUrl]: prop.url(args.invoiceUrl),
                [ORDER.paymentRef]: prop.richText(args.ref),
                [ORDER.paymentSource]: prop.richText(args.paymentSource),
                [ORDER.paymentConfirmedAt]: prop.date(
                    args.confirmedAt.toISOString()
                ),
                [ORDER.paymentStatus]: prop.select(PAYMENT_STATUS.paid),
                [ORDER.notes]: prop.richText(
                    appendNote(args.order.notes, args.auditNote)
                ),
            },
        })
    );
}

/**
 * Parks an order for the owner: حالة الدفع "بانتظار تأكيد المالك", the SMS
 * reference (so the same SMS is recognised again) and the audit note. No
 * invoice link is written and nothing is confirmed.
 */
export async function markOrderAwaitingOwner(args: {
    order: OrderRecord;
    ref: string;
    auditNote: string;
}): Promise<void> {
    await withRetry(() =>
        notion().pages.update({
            page_id: args.order.pageId,
            properties: {
                [ORDER.paymentStatus]: prop.select(
                    PAYMENT_STATUS.awaitingOwner
                ),
                [ORDER.paymentRef]: prop.richText(args.ref),
                [ORDER.notes]: prop.richText(
                    appendNote(args.order.notes, args.auditNote)
                ),
            },
        })
    );
}

/**
 * Links a bank SMS to an order the owner already confirmed by hand: the audit
 * note (the SMS reference, the parsed details and its text) is added to
 * ملاحظات and nothing else changes. The invoice link, the reference, the source,
 * the confirmation time and حالة الدفع stay as the owner's confirmation left
 * them, and no invoice is issued.
 *
 * The order is read again once its turn comes (the same lock as settling it):
 * "taken" means it carries a bank SMS by now and nothing was written.
 */
export async function attachSmsEvidence(args: {
    order: OrderRecord;
    auditNote: string;
}): Promise<"attached" | "taken"> {
    return runExclusive(`settle:${args.order.orderNumber}`, async () => {
        const current = await findOrderByNumber(args.order.orderNumber);
        if (!current || hasSmsEvidence(current.notes)) return "taken";

        const notes = appendNote(current.notes, args.auditNote);
        await withRetry(() =>
            notion().pages.update({
                page_id: current.pageId,
                properties: { [ORDER.notes]: prop.richText(notes) },
            })
        );
        return "attached";
    });
}

/**
 * Notes the owner has been emailed about this order, with the time (Riyadh).
 * `existingNotes` is the order's notes as the caller read them.
 */
export async function recordOwnerEmailSent(
    pageId: string,
    existingNotes: string,
    when: Date
): Promise<void> {
    await withRetry(() =>
        notion().pages.update({
            page_id: pageId,
            properties: {
                [ORDER.notes]: prop.richText(
                    appendNote(
                        existingNotes,
                        `${EMAIL_SENT_MARKER} | ${formatRiyadh(when)}`
                    )
                ),
            },
        })
    );
}

// ---------------------------------------------------------------------------
// Clients
// ---------------------------------------------------------------------------

export type ClientInput = {
    name?: string;
    phone?: string;
    email?: string;
    channel?: string;
    /** The product or service asked for ("الخدمة المطلوبة"). */
    service?: string;
    notes?: string;
    sourceUrl?: string;
    /** "Created at" from the website. */
    sheetUpdatedAt?: string;
    /** When this contact happened; defaults to "Created at", then now. */
    contactAt?: string;
};

/**
 * Creates or updates the client keyed by the normalised phone number (stored
 * in "مفتاح المزامنة"). Returns null when there is no usable number.
 *
 * "تاريخ أول تواصل" is written once and kept; "تاريخ آخر تواصل" moves on every
 * call. The title is the name, or the phone when there is no name, and is only
 * replaced while it is still that placeholder, so a name the owner edited in
 * Notion survives. Channel and notes are set on create only.
 */
export async function upsertClient(
    input: ClientInput
): Promise<WriteResult | null> {
    const key = normalizePhoneKey(input.phone);
    if (!key) return null;

    return runExclusive(`client:${key}`, () =>
        withRetry(async () => {
            const dataSourceId = await dataSourceIdFor(clientsDatabaseId());
            const [existing] = await queryPages(dataSourceId, {
                filter: {
                    property: CLIENT.syncKey,
                    rich_text: { equals: key },
                },
                sorts: OLDEST_FIRST,
                limit: 1,
            });

            const name = input.name?.trim() ?? "";
            const email = validEmail(input.email);
            const sheetUpdatedAt = toIsoDate(input.sheetUpdatedAt);
            const contactAt =
                toIsoDate(input.contactAt) ??
                sheetUpdatedAt ??
                new Date().toISOString();

            const shared: PropertiesInput = {
                [CLIENT.phone]: prop.phone(key),
                [CLIENT.lastContact]: prop.date(contactAt),
            };
            if (email) shared[CLIENT.email] = prop.email(email);
            if (input.service?.trim()) {
                shared[CLIENT.requestedService] = prop.richText(
                    input.service.trim()
                );
            }
            if (input.sourceUrl?.trim()) {
                shared[CLIENT.sourceUrl] = prop.url(
                    truncate(input.sourceUrl.trim())
                );
            }
            if (sheetUpdatedAt)
                shared[CLIENT.sheetUpdatedAt] = prop.date(sheetUpdatedAt);

            const isTest = containsTestMarker(input.name, input.notes);

            if (existing) {
                const changes = { ...shared };
                const currentTitle = textOf(existing.properties[CLIENT.title]);
                if (
                    name &&
                    (!currentTitle || normalizePhoneKey(currentTitle) === key)
                ) {
                    changes[CLIENT.title] = prop.title(name);
                }
                if (!dateOf(existing.properties[CLIENT.firstContact])) {
                    changes[CLIENT.firstContact] = prop.date(contactAt);
                }
                if (isTest) changes[CLIENT.test] = prop.checkbox(true);
                await notion().pages.update({
                    page_id: existing.id,
                    properties: changes,
                });
                return { pageId: existing.id, created: false };
            }

            const properties: PropertiesInput = {
                ...shared,
                [CLIENT.title]: prop.title(name || key),
                [CLIENT.syncKey]: prop.richText(key),
                [CLIENT.firstContact]: prop.date(contactAt),
                [CLIENT.test]: prop.checkbox(isTest),
            };
            if (input.channel?.trim()) {
                properties[CLIENT.channel] = prop.select(input.channel.trim());
            }
            if (input.notes?.trim()) {
                properties[CLIENT.notes] = prop.richText(input.notes.trim());
            }

            const page = await notion().pages.create({
                parent: { data_source_id: dataSourceId },
                properties,
            });
            return { pageId: page.id, created: true };
        })
    );
}
