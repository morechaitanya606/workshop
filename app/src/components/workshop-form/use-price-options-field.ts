"use client";

import { useCallback, useMemo, useState } from "react";
import type { PriceOption } from "@/lib/price-options";
import {
    buildPriceOptionsField,
    initialPriceOptionRows,
    isPriceOptionsValid,
    lowestRowPrice,
    rowsFromPriceOptions,
    validatePriceOptionRows,
    type PriceOptionRow,
    type PriceOptionsValidation,
} from "./price-options-form";

/**
 * State for the "Price options" editor, shared by the four workshop forms. `load` fills it from
 * a workshop (edit pages, and "start from an existing workshop"), `validate` is called on
 * submit, `payloadField` gives the `priceOptions` part of the request body.
 */
export function usePriceOptionsField() {
    const [enabled, setEnabledState] = useState(false);
    const [rows, setRowsState] = useState<PriceOptionRow[]>([]);
    // Whether the saved workshop has options: an edit that turns them off must send [].
    const [hadOptions, setHadOptions] = useState(false);
    const [showErrors, setShowErrors] = useState(false);
    const [serverError, setServerError] = useState<string | null>(null);

    const validation: PriceOptionsValidation = useMemo(() => validatePriceOptionRows(rows), [rows]);
    const lowestPrice = useMemo(() => lowestRowPrice(rows), [rows]);

    const setEnabled = useCallback((next: boolean) => {
        setEnabledState(next);
        setServerError(null);
        if (next) {
            setRowsState((current) => (current.length > 0 ? current : initialPriceOptionRows()));
        } else {
            setShowErrors(false);
        }
    }, []);

    const setRows = useCallback((next: PriceOptionRow[]) => {
        setRowsState(next);
        setServerError(null);
    }, []);

    /**
     * Fill from a workshop's options. `saved: true` (edit pages) remembers that the stored
     * workshop has them; a copy into a new workshop does not.
     */
    const load = useCallback(
        (
            options: ReadonlyArray<PriceOption> | null | undefined,
            opts: { saved?: boolean } = {}
        ) => {
            const nextRows = rowsFromPriceOptions(options);
            setRowsState(nextRows);
            setEnabledState(nextRows.length > 0);
            if (opts.saved) setHadOptions(nextRows.length > 0);
            setShowErrors(false);
            setServerError(null);
        },
        []
    );

    /** On submit: true when the options can be sent (or are off). Shows the errors otherwise. */
    const validate = useCallback(() => {
        if (!enabled) return true;
        setShowErrors(true);
        return isPriceOptionsValid(validation);
    }, [enabled, validation]);

    const payloadField = useCallback(
        (mode: "create" | "edit") => buildPriceOptionsField({ mode, enabled, rows, hadOptions }),
        [enabled, rows, hadOptions]
    );

    return {
        enabled,
        setEnabled,
        rows,
        setRows,
        hadOptions,
        validation,
        showErrors,
        lowestPrice,
        serverError,
        setServerError,
        load,
        validate,
        payloadField,
    };
}

export type PriceOptionsField = ReturnType<typeof usePriceOptionsField>;
