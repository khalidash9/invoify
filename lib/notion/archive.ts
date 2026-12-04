/**
 * The invoice archive: a tree of Notion pages under the root page «سجل العملاء»,
 *
 *     سجل العملاء / فواتير العملاء / 2026 / 12 - ديسمبر / <order> - <client>
 *
 * Every level is found by its exact title among the parent's child pages
 * (following pagination) and created only when it is missing, so running the
 * same archive twice never makes a duplicate. Server only.
 */

import {
    type BlockInput,
    clientsRootPageId,
    notion,
    runExclusive,
    truncate,
    withRetry,
} from "./client";

/** Title of the root page the archive hangs under (for the returned path). */
export const CLIENT_REGISTRY_TITLE = "سجل العملاء";
export const ARCHIVE_ROOT_TITLE = "فواتير العملاء";

const ARABIC_MONTHS = [
    "يناير",
    "فبراير",
    "مارس",
    "أبريل",
    "مايو",
    "يونيو",
    "يوليو",
    "أغسطس",
    "سبتمبر",
    "أكتوبر",
    "نوفمبر",
    "ديسمبر",
] as const;

/** Riyadh is UTC+3 all year round (no daylight saving time). */
const RIYADH_OFFSET_MS = 3 * 3_600_000;

const pad = (n: number) => String(n).padStart(2, "0");

/** The calendar fields of an instant as read on a clock in Riyadh. */
export function riyadhParts(date: Date) {
    const local = new Date(date.getTime() + RIYADH_OFFSET_MS);
    return {
        year: local.getUTCFullYear(),
        month: local.getUTCMonth() + 1,
        day: local.getUTCDate(),
        hour: local.getUTCHours(),
        minute: local.getUTCMinutes(),
    };
}

/** "2026-12-01 01:52", Riyadh time. */
export function formatRiyadh(date: Date): string {
    const p = riyadhParts(date);
    return `${p.year}-${pad(p.month)}-${pad(p.day)} ${pad(p.hour)}:${pad(p.minute)}`;
}

/** The year and month folder titles for a date: "2026" and "12 - ديسمبر". */
export function archiveFolders(date: Date): { year: string; month: string } {
    const p = riyadhParts(date);
    return {
        year: String(p.year),
        month: `${pad(p.month)} - ${ARABIC_MONTHS[p.month - 1]}`,
    };
}

/** One line of text for a page title: no line breaks, bounded length. */
function titleText(value: string): string {
    return truncate(value.replace(/\s+/g, " ").trim(), 200);
}

async function findChildPage(
    parentId: string,
    title: string
): Promise<string | null> {
    let cursor: string | undefined;
    do {
        const response = await notion().blocks.children.list({
            block_id: parentId,
            page_size: 100,
            start_cursor: cursor,
        });
        for (const block of response.results) {
            if (
                "type" in block &&
                block.type === "child_page" &&
                block.child_page.title === title
            ) {
                return block.id;
            }
        }
        cursor =
            response.has_more && response.next_cursor
                ? response.next_cursor
                : undefined;
    } while (cursor);
    return null;
}

/**
 * The child page of `parentId` titled exactly `title`, created (with
 * `children` as its content) only when no such page exists.
 */
async function ensureChildPage(
    parentId: string,
    title: string,
    children?: BlockInput[]
): Promise<{ id: string; created: boolean }> {
    return runExclusive(`child:${parentId}:${title}`, () =>
        withRetry(async () => {
            const existing = await findChildPage(parentId, title);
            if (existing) return { id: existing, created: false };

            const page = await notion().pages.create({
                parent: { page_id: parentId },
                properties: {
                    title: {
                        title: [{ type: "text", text: { content: title } }],
                    },
                },
                ...(children ? { children } : {}),
            });
            return { id: page.id, created: true };
        })
    );
}

function paragraph(text: string, link?: string): BlockInput {
    return {
        object: "block",
        type: "paragraph",
        paragraph: {
            rich_text: [
                {
                    type: "text",
                    text: {
                        content: truncate(text),
                        ...(link ? { link: { url: link } } : {}),
                    },
                },
            ],
        },
    };
}

export type ArchiveInput = {
    /** When the payment was confirmed; picks the year and month folders. */
    date: Date;
    orderNumber: string;
    clientName: string;
    amountText: string;
    itemName: string;
    remitter: string | null;
    /** The time printed on the bank SMS, if it could be read. */
    transferTime: Date | null;
    invoiceUrl: string;
    /** How the payment was confirmed ("مصدر تأكيد الدفع"). */
    sourceLabel: string;
    /** The normalised SMS text kept as evidence; null when there is none. */
    evidenceText: string | null;
};

function summaryBlocks(input: ArchiveInput): BlockInput[] {
    const blocks: BlockInput[] = [
        paragraph(`رقم الطلب: ${input.orderNumber}`),
        paragraph(`المبلغ: ${input.amountText} ريال`),
        paragraph(`الخدمة أو المنتج: ${input.itemName || "-"}`),
    ];
    if (input.remitter) blocks.push(paragraph(`المحوِّل: ${input.remitter}`));
    if (input.transferTime) {
        blocks.push(
            paragraph(
                `وقت التحويل (حسب الرسالة): ${formatRiyadh(input.transferTime)}`
            )
        );
    }
    blocks.push(paragraph(`تاريخ التأكيد: ${formatRiyadh(input.date)}`));
    blocks.push(paragraph(`مصدر التأكيد: ${input.sourceLabel}`));
    blocks.push(paragraph("رابط الفاتورة", input.invoiceUrl));
    if (input.evidenceText) {
        blocks.push(paragraph("نص رسالة البنك (مُطبَّع):"));
        blocks.push({
            object: "block",
            type: "code",
            code: {
                rich_text: [
                    {
                        type: "text",
                        text: { content: truncate(input.evidenceText) },
                    },
                ],
                language: "plain text",
            },
        });
    }
    return blocks;
}

/**
 * Files one invoice in the archive and returns its path. The year, month and
 * order pages are each found-or-created; an order page that already exists is
 * left as it is.
 */
export async function archiveInvoice(
    input: ArchiveInput
): Promise<{ path: string; pageId: string; created: boolean }> {
    const { year, month } = archiveFolders(input.date);
    const leaf = titleText(`${input.orderNumber} - ${input.clientName}`);

    const root = await ensureChildPage(clientsRootPageId(), ARCHIVE_ROOT_TITLE);
    const yearPage = await ensureChildPage(root.id, year);
    const monthPage = await ensureChildPage(yearPage.id, month);
    const page = await ensureChildPage(
        monthPage.id,
        leaf,
        summaryBlocks(input)
    );

    return {
        path: [
            CLIENT_REGISTRY_TITLE,
            ARCHIVE_ROOT_TITLE,
            year,
            month,
            leaf,
        ].join("/"),
        pageId: page.id,
        created: page.created,
    };
}

// ---------------------------------------------------------------------------
// Review markers: one page per bank SMS the owner was emailed about
// ---------------------------------------------------------------------------

/** The folder, under the same root, that holds one page per reviewed SMS. */
export const REVIEW_FOLDER_TITLE = "حوالات للمراجعة";

/**
 * True when the owner was already emailed about the bank SMS with this
 * reference. Nothing is written to any order when an SMS is parked, so this
 * page, titled with the reference, is the only record that the mail went.
 */
export async function hasReviewMarker(ref: string): Promise<boolean> {
    return withRetry(async () => {
        const folder = await findChildPage(
            clientsRootPageId(),
            REVIEW_FOLDER_TITLE
        );
        return folder !== null && (await findChildPage(folder, ref)) !== null;
    });
}

/**
 * Records that the owner was emailed about this SMS: find-or-create, so
 * running it again makes no second page. The page holds the amount and the
 * time only, never the SMS text or the sender's name.
 */
export async function recordReviewMarker(
    ref: string,
    amountText: string,
    when: Date
): Promise<void> {
    const folder = await ensureChildPage(
        clientsRootPageId(),
        REVIEW_FOLDER_TITLE
    );
    await ensureChildPage(folder.id, ref, [
        paragraph(`المبلغ: ${amountText} ريال`),
        paragraph(`وقت إرسال الإيميل: ${formatRiyadh(when)}`),
    ]);
}
