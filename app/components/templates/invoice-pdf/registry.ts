import type { ComponentType } from "react";

import type { TemplateProps } from "./TemplateFrame";

/**
 * The single source of truth for which invoice templates exist.
 *
 * Replaces `import(\`.../InvoiceTemplate${templateId}\`)` — interpolating an id
 * into a module path meant an unknown id failed at import time and silently
 * returned null, and it gave no way to list the templates for a picker.
 *
 * Classic is the only template. The other twelve layouts were removed once
 * Classic was adopted as the house invoice. Invoices saved against one of them
 * still carry its id (2–13); `getTemplateEntry` maps any unknown id to Classic,
 * so those invoices load and render instead of failing.
 */
export type TemplateEntry = {
    id: number;
    name: string;
    description: string;
    load: () => Promise<{ default: ComponentType<TemplateProps> }>;
};

export const DEFAULT_TEMPLATE_ID = 1;

export const TEMPLATES: TemplateEntry[] = [
    {
        id: DEFAULT_TEMPLATE_ID,
        name: "Classic",
        description: "Letterhead: brand, centred logo and invoice details",
        load: () => import("./layouts/Classic"),
    },
];

/** The templates offered in the gallery: all of them, which is Classic. */
export const VISIBLE_TEMPLATE_IDS: readonly number[] = TEMPLATES.map((t) => t.id);

export const VISIBLE_TEMPLATES: TemplateEntry[] = TEMPLATES;

/**
 * The template for an id, falling back to Classic for any id that is no
 * longer registered (an invoice saved against a removed layout).
 */
export function getTemplateEntry(id: number): TemplateEntry {
    return (
        TEMPLATES.find((t) => t.id === id) ??
        TEMPLATES.find((t) => t.id === DEFAULT_TEMPLATE_ID)!
    );
}
