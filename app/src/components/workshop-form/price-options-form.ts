/**
 * Pure helpers for the "Price options" part of the workshop forms (admin and host, create and
 * edit). The editor holds every row as strings, like the rest of the form; these turn the rows
 * into the API payload (`priceOptions` in validators.ts) and check them with the same rules.
 */

import {
    MAX_PRICE_OPTIONS,
    MIN_PRICE_OPTIONS,
    PRICE_OPTION_LABEL_MAX,
    PRICE_OPTION_MAX_PRICE,
    newPriceOptionId,
    type PriceOption,
} from "@/lib/price-options";

/** One editor row. `id` is the option id stored on the workshop (kept across edits). */
export type PriceOptionRow = {
    id: string;
    label: string;
    price: string;
};

/** The payload entry the workshop create/update APIs accept. */
export type PriceOptionPayload = { id?: string; label: string; price: number };

export type PriceOptionRowErrors = {
    label?: string;
    price?: string;
};

export type PriceOptionsValidation = {
    /** A problem with the list as a whole (too few, too many). */
    list?: string;
    /** Problems per row, keyed by row id. */
    rows: Record<string, PriceOptionRowErrors>;
};

export const PRICE_OPTION_MESSAGES = {
    labelRequired: "Give each option a name.",
    labelTooLong: `Keep option names to ${PRICE_OPTION_LABEL_MAX} characters.`,
    labelDuplicate: "Each price option needs a different name.",
    priceInvalid: "Enter a whole price in rupees, above zero.",
    priceTooHigh: `Price can be at most ₹${PRICE_OPTION_MAX_PRICE.toLocaleString("en-IN")}.`,
    tooFew: `Add at least ${MIN_PRICE_OPTIONS} price options, or turn options off.`,
    tooMany: `At most ${MAX_PRICE_OPTIONS} price options.`,
} as const;

export function createPriceOptionRow(option?: Partial<PriceOption>): PriceOptionRow {
    return {
        id: option?.id || newPriceOptionId(),
        label: option?.label ?? "",
        price:
            typeof option?.price === "number" && Number.isFinite(option.price)
                ? String(option.price)
                : "",
    };
}

/** The rows a form starts with when options are switched on: two empty ones. */
export function initialPriceOptionRows(): PriceOptionRow[] {
    return [createPriceOptionRow(), createPriceOptionRow()];
}

/** Rows for a workshop's stored options (ids kept, so held seats keep their option). */
export function rowsFromPriceOptions(
    options: ReadonlyArray<PriceOption> | null | undefined
): PriceOptionRow[] {
    if (!Array.isArray(options)) return [];
    return options.map((option) => createPriceOptionRow(option));
}

/** A whole rupee amount above zero, or null. */
export function parseRowPrice(value: string): number | null {
    const trimmed = value.trim();
    if (!/^\d+$/.test(trimmed)) return null;
    const price = Number(trimmed);
    return Number.isSafeInteger(price) && price > 0 ? price : null;
}

export function validatePriceOptionRows(
    rows: ReadonlyArray<PriceOptionRow>
): PriceOptionsValidation {
    const result: PriceOptionsValidation = { rows: {} };

    if (rows.length < MIN_PRICE_OPTIONS) result.list = PRICE_OPTION_MESSAGES.tooFew;
    else if (rows.length > MAX_PRICE_OPTIONS) result.list = PRICE_OPTION_MESSAGES.tooMany;

    const seen = new Set<string>();
    for (const row of rows) {
        const errors: PriceOptionRowErrors = {};
        const label = row.label.trim();
        if (!label) {
            errors.label = PRICE_OPTION_MESSAGES.labelRequired;
        } else if (label.length > PRICE_OPTION_LABEL_MAX) {
            errors.label = PRICE_OPTION_MESSAGES.labelTooLong;
        } else {
            const key = label.toLowerCase();
            if (seen.has(key)) errors.label = PRICE_OPTION_MESSAGES.labelDuplicate;
            seen.add(key);
        }

        const price = parseRowPrice(row.price);
        if (price === null) errors.price = PRICE_OPTION_MESSAGES.priceInvalid;
        else if (price > PRICE_OPTION_MAX_PRICE) errors.price = PRICE_OPTION_MESSAGES.priceTooHigh;

        if (errors.label || errors.price) result.rows[row.id] = errors;
    }

    return result;
}

export function isPriceOptionsValid(validation: PriceOptionsValidation): boolean {
    return !validation.list && Object.keys(validation.rows).length === 0;
}

/**
 * The rows as the API payload. Only meaningful for rows that pass validatePriceOptionRows; an
 * unreadable price is sent as NaN so the server's schema refuses it rather than guessing.
 */
export function priceOptionRowsToPayload(
    rows: ReadonlyArray<PriceOptionRow>
): PriceOptionPayload[] {
    return rows.map((row) => ({
        id: row.id || undefined,
        label: row.label.trim(),
        price: parseRowPrice(row.price) ?? Number.NaN,
    }));
}

/** The lowest readable row price, or null when no row has one. */
export function lowestRowPrice(rows: ReadonlyArray<PriceOptionRow>): number | null {
    const prices = rows
        .map((row) => parseRowPrice(row.price))
        .filter((price): price is number => price !== null);
    return prices.length > 0 ? Math.min(...prices) : null;
}

/**
 * The `priceOptions` field of a create/update body, or {} to leave it out:
 *  - options on: the rows;
 *  - create, options off: [] (a plain price);
 *  - edit, options off: [] only when the workshop had options (removes them), otherwise the
 *    field is left out, so saving an ordinary workshop keeps working on a database that does
 *    not have the price-options migration yet.
 */
export function buildPriceOptionsField(params: {
    mode: "create" | "edit";
    enabled: boolean;
    rows: ReadonlyArray<PriceOptionRow>;
    hadOptions: boolean;
}): { priceOptions?: PriceOptionPayload[] } {
    if (params.enabled) return { priceOptions: priceOptionRowsToPayload(params.rows) };
    if (params.mode === "create") return { priceOptions: [] };
    return params.hadOptions ? { priceOptions: [] } : {};
}
