/**
 * The qzzkc.com catalogue: every product and service that can be ordered,
 * keyed by the `item_id` the website sends with an order.
 *
 * Prices are in SAR and are the single source of truth for the server side:
 * the order sync writes the amount from here (never from the request body) and
 * the Al Rajhi webhook only accepts transfers whose amount is one of these.
 */

export type CatalogItemType = "product" | "service" | "partner_service";

export type CatalogItem = {
    /** Arabic display name, as shown on the website and the invoice. */
    name: string;
    type: CatalogItemType;
    /** Price in SAR. */
    price: number;
};

export const CATALOG: Record<string, CatalogItem> = {
    // Digital products
    P1: { name: "قالب السيرة الذاتية ATS", type: "product", price: 89 },
    P2: {
        name: "بنك أسئلة المقابلات الوظيفية",
        type: "product",
        price: 149,
    },
    P3: { name: "بنود العقد وحزمة المزايا", type: "product", price: 199 },
    P4: {
        name: "المقارنة بين العروض الوظيفية",
        type: "product",
        price: 149,
    },
    P5: {
        name: "سجل تحقيق الأهداف والإنجازات السنوية",
        type: "product",
        price: 129,
    },
    P6: { name: "دليل تغيير المسار المهني", type: "product", price: 199 },
    P7: {
        name: "دليل اختيار الشهادة المهنية المناسبة",
        type: "product",
        price: 129,
    },
    P8: {
        name: "خطة تطوير المهارات لمدة 90 يومًا",
        type: "product",
        price: 179,
    },
    P9: {
        name: "الحقيبة الشاملة لإعداد البحث العلمي",
        type: "product",
        price: 299,
    },
    P10: {
        name: "قائمة الجامعات المعتمدة للدراسة عن بعد",
        type: "product",
        price: 99,
    },

    // Own services
    "career-graduate": {
        name: "بناء الهوية المهنية للخريج",
        type: "service",
        price: 1265,
    },
    "career-jobseeker": {
        name: "تهيئة الهوية المهنية للباحث عن عمل",
        type: "service",
        price: 1610,
    },
    "career-develop": {
        name: "تطوير الهوية المهنية",
        type: "service",
        price: 1955,
    },
    "career-rebuild": {
        name: "إعادة بناء الهوية المهنية",
        type: "service",
        price: 2645,
    },
    interview: {
        name: "محاكاة المقابلات الوظيفية",
        type: "service",
        price: 1610,
    },
    negotiation: {
        name: "التأهيل للتفاوض على العروض الوظيفية",
        type: "service",
        price: 1610,
    },
    certifications: {
        name: "التأهيل للشهادات المهنية المعتمدة",
        type: "service",
        price: 1955,
    },
    postgraduate: {
        name: "التأهيل للقبول في برامج الدراسات العليا",
        type: "service",
        price: 2645,
    },
    research: {
        name: "التأهيل لإعداد الرسالة العلمية للدراسات العليا",
        type: "service",
        price: 1955,
    },
    "english-abroad": {
        name: "التأهيل للقبول في معاهد اللغة الإنجليزية",
        type: "service",
        price: 1265,
    },

    // Partner services
    "achievement-compass": {
        name: "بوصلة الإنجاز من الهدف إلى التنفيذ",
        type: "partner_service",
        price: 1190,
    },
    "labor-consulting-individuals": {
        name: "الاستشارات العمالية للأفراد",
        type: "partner_service",
        price: 490,
    },
    "decisive-choice": {
        name: "حسم القرار من الحيرة إلى الوضوح",
        type: "partner_service",
        price: 990,
    },
    "project-map": {
        name: "خارطة المشروع من الفكرة إلى التشغيل",
        type: "partner_service",
        price: 1490,
    },
};

/**
 * Items that are sold outside this flow. They must never be written to Notion,
 * never matched against a bank transfer and never archived, so every code path
 * that touches an order checks `isExcludedItem` first.
 */
export const EXCLUDED_ITEM_IDS: readonly string[] = [
    "family-financial-plan",
    "personal-financial-plan",
    "private-financial-consulting",
];

function normalizeItemId(itemId: unknown): string {
    return typeof itemId === "string" ? itemId.trim().toLowerCase() : "";
}

/** True when `itemId` is one of the excluded (out-of-flow) items. */
export function isExcludedItem(itemId: unknown): boolean {
    const id = normalizeItemId(itemId);
    return id !== "" && EXCLUDED_ITEM_IDS.includes(id);
}

/**
 * Looks an item up by its exact id. `Object.hasOwn`-style check on purpose:
 * `CATALOG` is a plain object, so a bare `CATALOG[id]` would also answer for
 * inherited keys such as "constructor" or "__proto__".
 */
export function getCatalogItem(itemId: unknown): CatalogItem | undefined {
    if (typeof itemId !== "string") return undefined;
    const id = itemId.trim();
    return Object.prototype.hasOwnProperty.call(CATALOG, id)
        ? CATALOG[id]
        : undefined;
}

/** Price in SAR for a catalogue item, or `undefined` when the id is unknown. */
export function priceFor(itemId: unknown): number | undefined {
    return getCatalogItem(itemId)?.price;
}
