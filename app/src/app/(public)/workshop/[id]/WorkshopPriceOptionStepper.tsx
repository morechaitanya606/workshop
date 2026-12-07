"use client";

import { Minus, Plus } from "lucide-react";
import {
    sumPriceOptionCounts,
    type PriceOption,
    type PriceOptionCounts,
} from "@/lib/price-options";
import { formatCurrency } from "@/lib/utils";
import { maxSelectableSeats } from "./price-option-seats";

export interface WorkshopPriceOptionStepperProps {
    options: ReadonlyArray<PriceOption>;
    counts: PriceOptionCounts;
    /** Moves one option's seats by +1 or -1 (the page caps the total). */
    onStep: (optionId: string, delta: 1 | -1) => void;
    availableSeatCount: number;
    /** Keeps the label ids of the two copies (sidebar, phone) apart. */
    idPrefix: string;
}

export const NO_SEATS_CHOSEN_MESSAGE = "Choose at least one seat.";

/**
 * The guest count for a workshop with price options: one row per option (name, price per
 * person, seats), each guest on one option. The total is capped like WorkshopGuestStepper.
 */
export default function WorkshopPriceOptionStepper({
    options,
    counts,
    onStep,
    availableSeatCount,
    idPrefix,
}: WorkshopPriceOptionStepperProps) {
    const labelId = `${idPrefix}-price-options-label`;
    const total = sumPriceOptionCounts(counts);
    const atMaxTotal = total >= maxSelectableSeats(availableSeatCount);
    // aria-disabled, not disabled: a button that disables itself while it has the keyboard focus
    // drops the focus to the page top (same as WorkshopGuestStepper).
    return (
        <div role="group" aria-labelledby={labelId}>
            <p
                id={labelId}
                className="mb-2 block text-[10px] font-inter font-bold uppercase tracking-wider text-dark-muted"
            >
                Guests &middot; choose for each seat
            </p>
            <ul className="space-y-2">
                {options.map((option) => {
                    const count = Math.max(0, Math.trunc(Number(counts[option.id]) || 0));
                    const atMin = count <= 0;
                    const rowLabelId = `${idPrefix}-price-option-${option.id}`;
                    return (
                        <li
                            key={option.id}
                            className="flex items-center justify-between gap-3 rounded-xl border border-gray-200 bg-cream-100 px-4 py-3"
                            data-testid="price-option-row"
                        >
                            <div className="min-w-0">
                                <p
                                    id={rowLabelId}
                                    className="text-sm font-inter font-semibold text-dark"
                                >
                                    {option.label}
                                </p>
                                <p className="text-xs font-inter text-dark-muted">
                                    {formatCurrency(option.price)} / person
                                </p>
                            </div>
                            <div className="flex shrink-0 items-center gap-3">
                                <button
                                    type="button"
                                    onClick={() => {
                                        if (!atMin) onStep(option.id, -1);
                                    }}
                                    aria-disabled={atMin}
                                    aria-label={`One seat fewer: ${option.label}`}
                                    className="flex h-9 w-9 items-center justify-center rounded-lg border border-gray-300 transition-colors aria-[disabled=false]:hover:border-terracotta aria-[disabled=false]:hover:text-terracotta aria-disabled:cursor-not-allowed aria-disabled:opacity-40"
                                >
                                    <Minus className="h-4 w-4" />
                                </button>
                                <span
                                    className="w-6 text-center text-lg font-inter font-bold text-dark"
                                    role="status"
                                    aria-labelledby={rowLabelId}
                                >
                                    <span aria-hidden="true">{count}</span>
                                    <span className="sr-only">
                                        {count === 1 ? "1 seat" : `${count} seats`}
                                    </span>
                                </span>
                                <button
                                    type="button"
                                    onClick={() => {
                                        if (!atMaxTotal) onStep(option.id, 1);
                                    }}
                                    aria-disabled={atMaxTotal}
                                    aria-label={`One seat more: ${option.label}`}
                                    className="flex h-9 w-9 items-center justify-center rounded-lg border border-gray-300 transition-colors aria-[disabled=false]:hover:border-terracotta aria-[disabled=false]:hover:text-terracotta aria-disabled:cursor-not-allowed aria-disabled:opacity-40"
                                >
                                    <Plus className="h-4 w-4" />
                                </button>
                            </div>
                        </li>
                    );
                })}
            </ul>
            <p
                className={`mt-2 text-xs font-inter ${total === 0 ? "text-red-600" : "text-dark-muted"}`}
            >
                {total === 0 ? NO_SEATS_CHOSEN_MESSAGE : total === 1 ? "1 seat" : `${total} seats`}
            </p>
        </div>
    );
}
