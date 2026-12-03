"use client";

import { ChangeEvent, useRef, useState } from "react";

// RHF
import { useFormContext, useWatch } from "react-hook-form";

// ShadCn
import { Label } from "@/components/ui/label";

// Components
import { BaseButton } from "@/app/components";

// Contexts
import { useTranslationContext } from "@/contexts/TranslationContext";

// Variables
import { DEFAULT_STAMP_SRC } from "@/lib/variables";

// Icons
import { RotateCcw, Upload } from "lucide-react";

/**
 * Longest edge of a stored stamp, in pixels. The stamp prints at ~145px, so
 * 400px leaves room for a crisp PDF while keeping the data URL small. Without a
 * cap, a phone photo of a stamp can be several megabytes and, together with
 * the logo, push the invoice past the PDF route's 4MB body limit.
 */
const MAX_STAMP_EDGE = 400;

/** Re-encodes an image as a PNG no larger than MAX_STAMP_EDGE, keeping alpha. */
function downscaleToPng(dataUrl: string): Promise<string> {
    return new Promise((resolve, reject) => {
        const img = new window.Image();
        img.onload = () => {
            const ratio = Math.min(
                1,
                MAX_STAMP_EDGE / Math.max(img.naturalWidth, img.naturalHeight)
            );
            const canvas = document.createElement("canvas");
            canvas.width = Math.max(1, Math.round(img.naturalWidth * ratio));
            canvas.height = Math.max(1, Math.round(img.naturalHeight * ratio));
            const g = canvas.getContext("2d");
            if (!g) return reject(new Error("Canvas unavailable"));
            g.drawImage(img, 0, 0, canvas.width, canvas.height);
            resolve(canvas.toDataURL("image/png"));
        };
        img.onerror = () => reject(new Error("Not an image"));
        img.src = dataUrl;
    });
}

/**
 * The official stamp (الختم الرسمي) in the Summary step.
 *
 * The default stamp needs no action: it prints on every invoice. This only
 * lets the user swap in a different image for the current invoice, and put the
 * default back. An empty `details.stamp` *is* "use the default".
 */
const StampUpload = () => {
    const { _t } = useTranslationContext();
    const { control, setValue } = useFormContext();
    const stamp: string = useWatch({ name: "details.stamp", control }) ?? "";
    const inputRef = useRef<HTMLInputElement | null>(null);
    const [error, setError] = useState(false);

    const onFile = (e: ChangeEvent<HTMLInputElement>) => {
        const file = e.target.files?.[0];
        if (!file) return;
        const reader = new FileReader();
        reader.onload = async (event) => {
            try {
                const png = await downscaleToPng(event.target!.result as string);
                setValue("details.stamp", png, { shouldDirty: true });
                setError(false);
            } catch {
                setError(true);
            }
        };
        reader.readAsDataURL(file);
    };

    const restoreDefault = () => {
        setValue("details.stamp", "", { shouldDirty: true });
        if (inputRef.current) inputRef.current.value = "";
    };

    return (
        <div className="flex flex-col gap-2">
            <Label>{_t("form.steps.summary.stamp.heading")}:</Label>
            <p className="text-xs text-muted-foreground">
                {_t("form.steps.summary.stamp.description")}
            </p>

            <div className="flex flex-wrap items-center gap-4">
                <img
                    src={stamp || DEFAULT_STAMP_SRC}
                    alt={_t("form.steps.summary.stamp.heading")}
                    className="h-24 w-24 rounded-md border border-dashed border-border bg-muted/30 object-contain p-1"
                />

                <div className="flex flex-col items-start gap-1">
                    {!stamp && (
                        <span className="text-xs text-muted-foreground">
                            {_t("form.steps.summary.stamp.usingDefault")}
                        </span>
                    )}

                    <Label
                        htmlFor="details-stamp-upload"
                        className="inline-flex cursor-pointer items-center gap-2 rounded-md px-2 py-1 text-sm text-primary hover:bg-muted"
                    >
                        <Upload className="h-4 w-4" aria-hidden="true" />
                        {_t("form.steps.summary.stamp.upload")}
                    </Label>
                    <input
                        ref={inputRef}
                        id="details-stamp-upload"
                        type="file"
                        accept="image/*"
                        className="hidden"
                        onChange={onFile}
                    />

                    {stamp && (
                        <BaseButton variant="ghost" size="sm" onClick={restoreDefault}>
                            <RotateCcw className="h-4 w-4" />
                            {_t("form.steps.summary.stamp.restoreDefault")}
                        </BaseButton>
                    )}

                    {error && (
                        <span className="text-xs text-destructive">
                            {_t("form.steps.summary.stamp.readError")}
                        </span>
                    )}
                </div>
            </div>
        </div>
    );
};

export default StampUpload;
