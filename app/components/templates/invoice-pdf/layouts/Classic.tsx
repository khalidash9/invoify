import TemplateFrame, {
    templateCtx,
    type TemplateProps,
} from "../TemplateFrame";
import {
    BrandHeader,
    ItemsTable,
    NotesBlock,
    PartyBlock,
    SignatureBlock,
    TotalsBlock,
} from "../parts";

// Variables
import { BRAND_NAME, BRAND_TAGLINE } from "@/lib/variables";

/**
 * Classic — the house template, and the only template the app has.
 *
 * Letterhead across the top (brand at the start, logo centred, invoice number
 * and date at the end), then sender and client side by side, the items, the
 * totals, the notes, and the signature with the official stamp at the end.
 *
 * Every class here is a logical one (text-start, justify-end…), so in an RTL
 * document the start is the right edge and the whole page mirrors without an
 * RTL-specific variant.
 */
export default function Classic(props: TemplateProps) {
    const ctx = templateCtx(props);
    const { data, theme, scale } = ctx;

    return (
        <TemplateFrame ctx={ctx}>
            <BrandHeader ctx={ctx} brandName={BRAND_NAME} tagline={BRAND_TAGLINE} />

            <div
                className="mt-5 h-0.5 w-full rounded"
                style={{ backgroundColor: theme.accentColor }}
                aria-hidden="true"
            />

            {/*
             * Not `sm:grid-cols-2`: the PDF renders at A4 width, but the live
             * preview can be narrow, and From / To must stay side by side in
             * both — that is the layout the invoice is specified with.
             */}
            {/*
             * No "From" / "To" headings: the sender sits under the brand on the
             * start side and the client opposite, which already says who is
             * who. PartyBlock prints a heading only when one is passed.
             */}
            <div className={`${scale.sectionGap} grid grid-cols-2 gap-6`}>
                <PartyBlock ctx={ctx} field="sender" party={data.sender} />
                <PartyBlock ctx={ctx} field="receiver" party={data.receiver} />
            </div>

            <div className={scale.sectionGap}>
                <ItemsTable ctx={ctx} />
            </div>

            <div className={`${scale.sectionGap} flex justify-end`}>
                <div className="w-full sm:w-1/2">
                    <TotalsBlock ctx={ctx} />
                </div>
            </div>

            <div
                className={`${scale.sectionGap} flex flex-wrap items-end justify-between gap-6`}
            >
                <div className="min-w-0 flex-1">
                    <NotesBlock ctx={ctx} />
                </div>
                <SignatureBlock ctx={ctx} />
            </div>
        </TemplateFrame>
    );
}
