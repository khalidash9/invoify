"use client";

import React, { useEffect } from "react";

// RHF
import { FormProvider, useForm } from "react-hook-form";

// Zod
import { zodResolver } from "@hookform/resolvers/zod";

// Schema
import { InvoiceSchema } from "@/lib/schemas";

// Radix
import { DirectionProvider } from "@radix-ui/react-direction";

// Next Intl
import { useLocale } from "next-intl";

// Context
import { ThemeProvider } from "@/contexts/ThemeProvider";
import { TranslationProvider } from "@/contexts/TranslationContext";
import { InvoiceContextProvider } from "@/contexts/InvoiceContext";
import { ChargesContextProvider } from "@/contexts/ChargesContext";

// Storage
import { readSecure, writeSecure } from "@/lib/secureStore";

// Pre-fill from the link
import {
  PREFILL_QUERY_KEYS,
  applyPrefill,
  hasCustomerOrItemData,
  prefillFromQuery,
  prefilledFieldPaths,
} from "@/lib/urlPrefill";

// Templates
import {
  DEFAULT_TEMPLATE_ID,
  VISIBLE_TEMPLATE_IDS,
} from "@/app/components/templates/invoice-pdf/registry";

// Types
import { InvoiceType } from "@/types";

// Variables
import {
  FORM_DEFAULT_VALUES,
  LOCAL_STORAGE_INVOICE_DRAFT_KEY,
  dirForLocale,
} from "@/lib/variables";

// Helpers
/**
 * Restores the saved draft. Async because the draft is encrypted at rest —
 * see lib/secureStore. It was already read in a mount effect rather than
 * during render, so awaiting it changes when the form repopulates by a
 * microtask, not which paint it lands in.
 */
const readDraft = async (): Promise<InvoiceType | null> => {
  /*
   * Read loosely, then revive. The stored dates are ISO strings and the form
   * wants Date objects, so this deliberately does not read as InvoiceType —
   * the whole point of this step is that the parsed value does not match the
   * type yet.
   */
  const parsed = await readSecure<{
    details?: { invoiceDate?: unknown; dueDate?: unknown; pdfTemplate?: unknown };
  }>(LOCAL_STORAGE_INVOICE_DRAFT_KEY);
  if (!parsed) return null;

  // A draft started on a template that is no longer offered moves to the
  // house template, since the gallery would give no way to pick it again.
  if (
    parsed.details &&
    !VISIBLE_TEMPLATE_IDS.includes(Number(parsed.details.pdfTemplate))
  ) {
    parsed.details.pdfTemplate = DEFAULT_TEMPLATE_ID;
  }

  // revive dates
  if (parsed.details) {
    if (parsed.details.invoiceDate)
      parsed.details.invoiceDate = new Date(
        parsed.details.invoiceDate as string
      );
    if (parsed.details.dueDate)
      parsed.details.dueDate = new Date(parsed.details.dueDate as string);
  }
  return parsed as unknown as InvoiceType;
};

type ProvidersProps = {
  children: React.ReactNode;
};

const Providers = ({ children }: ProvidersProps) => {
  /*
   * Radix reads direction from its own context, not from the document, so
   * without this its menus, popovers and tabs stay left-to-right on an RTL
   * page while everything around them mirrors.
   */
  const dir = dirForLocale(useLocale());

  const form = useForm<InvoiceType>({
    resolver: zodResolver(InvoiceSchema),
    defaultValues: FORM_DEFAULT_VALUES,
    /*
     * Default is "onSubmit", which meant `errors` stayed empty until a failed
     * submit — so the wizard could not distinguish "fine" from "not filled in
     * yet". onTouched surfaces problems as the user leaves a field, without
     * shouting at them mid-typing.
     */
    mode: "onTouched",
  });

  // Hydrate once on mount
  useEffect(() => {
    let active = true;

    const hydrate = async () => {
      const draft = await readDraft();
      if (!active) return;
      if (draft) {
        form.reset(draft, { keepDefaultValues: false });
      }

      /*
       * Anything in the link wins over what the draft held: the link is the
       * newer, explicit instruction. Applied after the draft so the restore
       * cannot overwrite it. window.location rather than useSearchParams,
       * which would force this whole tree into a Suspense boundary.
       */
      const patch = prefillFromQuery(window.location.search, new Date());
      if (!patch) return;

      if (hasCustomerOrItemData(patch)) {
        /*
         * An order link: start that order's invoice. The customer and the
         * items are replaced, everything else (sender, logo, stamp, theme,
         * template, charges, notes) stays as the draft had it.
         *
         * One reset with the merged values rather than a setValue per field.
         * The items are a field array, and setValue only tells a mounted
         * array about a change while the form has it on record as an array.
         * The reset above wipes that record until the next render registers
         * it again, so a setValue on `details.items` in this window updates
         * the value but leaves the rows on the Items step showing the
         * draft's items. A reset broadcasts the whole value to every
         * watcher (the invoice totals among them) and every array, on
         * whichever step is showing.
         *
         * `keepDefaultValues` keeps the form dirty relative to the restored
         * draft, which is what `shouldDirty` gave the number: "New invoice"
         * still asks before throwing the prefilled order away.
         */
        const merged = applyPrefill(form.getValues(), patch);
        form.reset(merged, { keepDefaultValues: true });

        // Flag a value that breaks a rule now, as the number always was.
        void form.trigger(prefilledFieldPaths(patch));

        /*
         * Save before the link is dropped, not after the autosave debounce.
         * The parameters are the only copy of the order, so a refresh in the
         * 600ms before autosave fires would otherwise lose it. Written from
         * `merged` rather than read back with getValues(): straight after a
         * reset, getValues() can still return the previous defaults.
         *
         * If it cannot be saved (storage disabled, quota), the link stays in
         * the address bar, so a refresh brings the order back instead of
         * dropping it.
         */
        const saved = await writeSecure(LOCAL_STORAGE_INVOICE_DRAFT_KEY, merged);
        if (!active || !saved) return;
      } else if (patch.invoiceNumber) {
        // A number-only link changes the number and nothing else.
        form.setValue("details.invoiceNumber", patch.invoiceNumber, {
          shouldDirty: true,
          shouldValidate: true,
        });
      }

      // Drop the parameters so a later refresh does not undo an edit made
      // since. Other parameters (?step=) stay.
      const url = new URL(window.location.href);
      PREFILL_QUERY_KEYS.forEach((key) => url.searchParams.delete(key));
      window.history.replaceState(window.history.state, "", url.toString());
    };

    void hydrate();
    return () => {
      active = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <DirectionProvider dir={dir}>
    <ThemeProvider
      attribute="class"
      defaultTheme="system"
      enableSystem
      disableTransitionOnChange
    >
      <TranslationProvider>
        <FormProvider {...form}>
          <InvoiceContextProvider>
            <ChargesContextProvider>{children}</ChargesContextProvider>
          </InvoiceContextProvider>
        </FormProvider>
      </TranslationProvider>
    </ThemeProvider>
    </DirectionProvider>
  );
};

export default Providers;
