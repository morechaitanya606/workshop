/**
 * Seat counts per price option on the workshop page ("2 x With sugar, 1 x Without sugar").
 * Pure and client-safe. The total is the booking's guest count; it is capped exactly like the
 * single guest stepper (seats left, at most MAX_GUESTS_PER_BOOKING per hold).
 */

import {
    cleanPriceOptionCounts,
    sumPriceOptionCounts,
    type PriceOption,
    type PriceOptionCounts,
} from "@/lib/price-options";
import { MAX_GUESTS_PER_BOOKING } from "./WorkshopGuestStepper";

/** The most seats one booking can take now: the seats left, at most one hold's worth. */
export function maxSelectableSeats(availableSeatCount: number): number {
    return Math.max(1, Math.min(availableSeatCount, MAX_GUESTS_PER_BOOKING));
}

/**
 * One option's count moved by `delta`. Never below 0 for that option, and the total never
 * above `maxTotal` (a step that would pass it is ignored). Unknown ids change nothing.
 */
export function stepPriceOptionCount(
    options: ReadonlyArray<PriceOption>,
    counts: PriceOptionCounts,
    optionId: string,
    delta: number,
    maxTotal: number
): PriceOptionCounts {
    if (!options.some((option) => option.id === optionId)) return counts;
    const current = Math.max(0, Math.trunc(Number(counts[optionId]) || 0));
    const next = Math.max(0, current + Math.trunc(delta));
    const total = sumPriceOptionCounts(counts) - current + next;
    if (next > current && total > maxTotal) return counts;
    return cleanPriceOptionCounts(options, { ...counts, [optionId]: next });
}

/**
 * The counts brought to a new total: seats are taken away from the last option that has any
 * (the visitor's first choices stay), and added to the first option that already has seats
 * (the first option when none has). A total below 0 is 0.
 */
export function resizePriceOptionCounts(
    options: ReadonlyArray<PriceOption>,
    counts: PriceOptionCounts,
    targetTotal: number
): PriceOptionCounts {
    if (options.length === 0) return {};
    const target = Math.max(0, Math.trunc(Number(targetTotal) || 0));
    const next = cleanPriceOptionCounts(options, counts);
    let total = sumPriceOptionCounts(next);
    if (total === target) return next;

    if (total > target) {
        for (let index = options.length - 1; index >= 0 && total > target; index -= 1) {
            const id = options[index].id;
            const have = next[id] ?? 0;
            const take = Math.min(have, total - target);
            if (take > 0) {
                next[id] = have - take;
                total -= take;
            }
        }
        return cleanPriceOptionCounts(options, next);
    }

    const growId = options.find((option) => (next[option.id] ?? 0) > 0)?.id ?? options[0].id;
    next[growId] = (next[growId] ?? 0) + (target - total);
    return cleanPriceOptionCounts(options, next);
}

/** Message for a 409 PRICE_OPTION_* answer from the hold route, or null for other errors. */
export function priceOptionErrorMessage(code: unknown): string | null {
    switch (code) {
        case "PRICE_OPTION_REQUIRED":
        case "PRICE_OPTION_GUESTS_MISMATCH":
            return "Choose an option for each seat.";
        case "PRICE_OPTION_UNKNOWN":
            return "The options for this workshop have changed. Please reload the page and choose again.";
        default:
            return null;
    }
}
