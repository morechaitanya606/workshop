"use client";

import type { ReactNode } from "react";
import { Flame, Minus, Plus } from "lucide-react";
import type { PriceOption, PriceOptionCounts } from "@/lib/price-options";
import { formatCurrency } from "@/lib/utils";

export type PriceOptionPickerProps = {
    options: PriceOption[];
    /** Guests per option on screen (draft or held). */
    counts: PriceOptionCounts;
    /** Upper bound for the total (per-booking cap, bounded by seats left). */
    maxGuests: number;
    seatsRemaining: number;
    onChange: (optionId: string, next: number) => void;
    /** Freezes every stepper (e.g. while a hold update or payment is in flight). */
    disabled?: boolean;
    /** Shown under the options when `disabled`, so the lock is never silent. */
    disabledReason?: string;
    /** Slot under the options, used for the "update seats" action bar. */
    footer?: ReactNode;
};

/**
 * Seat picker for a workshop with price options ("With sugar" / "Without sugar"): each guest
 * has one option, so there is one −/+ per option. Same caps as the seat map: at least one seat
 * in total, never more than `maxGuests`.
 */
export default function PriceOptionPicker({
    options,
    counts,
    maxGuests,
    seatsRemaining,
    onChange,
    disabled = false,
    disabledReason,
    footer,
}: PriceOptionPickerProps) {
    const total = options.reduce((sum, option) => sum + (counts[option.id] ?? 0), 0);
    const canAddMore = !disabled && total < maxGuests;
    const lowSeats = seatsRemaining > 0 && seatsRemaining <= 5;

    return (
        <section aria-labelledby="price-option-picker-title" className="space-y-5">
            <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="min-w-0">
                    <h2 id="price-option-picker-title" className="heading-sm">
                        Choose your options
                    </h2>
                    <p className="mt-1 text-body-sm">
                        Pick an option for each guest. You can mix them.
                    </p>
                </div>
                {lowSeats && (
                    <span className="inline-flex items-center gap-1.5 rounded-full border border-amber-300 bg-amber-50 px-3 py-1 text-xs font-inter font-semibold text-amber-900">
                        <Flame className="h-3.5 w-3.5 text-amber-600" aria-hidden="true" />
                        Only {seatsRemaining} {seatsRemaining === 1 ? "seat" : "seats"} left
                    </span>
                )}
            </div>

            <ul
                aria-busy={disabled || undefined}
                className="divide-y divide-clay/40 rounded-2xl border border-clay/50 bg-gradient-to-b from-cream-50 to-cream-100"
            >
                {options.map((option) => {
                    const count = counts[option.id] ?? 0;
                    const canRemove = !disabled && count > 0 && total > 1;
                    return (
                        <li
                            key={option.id}
                            className="flex items-center justify-between gap-3 px-4 py-3 sm:px-5"
                        >
                            <div className="min-w-0">
                                <p className="break-words font-inter text-sm font-semibold text-dark">
                                    {option.label}
                                </p>
                                <p className="text-xs font-inter text-dark-muted">
                                    {formatCurrency(option.price)} per person
                                </p>
                            </div>
                            <div className="inline-flex shrink-0 items-center gap-1 rounded-full border border-clay/60 bg-white p-1">
                                <button
                                    type="button"
                                    onClick={() => onChange(option.id, count - 1)}
                                    disabled={!canRemove}
                                    aria-label={`Remove one ${option.label}`}
                                    className="inline-flex h-9 w-9 items-center justify-center rounded-full text-dark transition-colors hover:bg-cream-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-terracotta disabled:cursor-not-allowed disabled:opacity-40"
                                >
                                    <Minus className="h-4 w-4" aria-hidden="true" />
                                </button>
                                <span
                                    className="min-w-[2rem] text-center text-sm font-inter font-semibold text-dark"
                                    aria-label={`${count} ${option.label}`}
                                >
                                    {count}
                                </span>
                                <button
                                    type="button"
                                    onClick={() => onChange(option.id, count + 1)}
                                    disabled={!canAddMore}
                                    aria-label={`Add one ${option.label}`}
                                    className="inline-flex h-9 w-9 items-center justify-center rounded-full text-dark transition-colors hover:bg-cream-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-terracotta disabled:cursor-not-allowed disabled:opacity-40"
                                >
                                    <Plus className="h-4 w-4" aria-hidden="true" />
                                </button>
                            </div>
                        </li>
                    );
                })}
            </ul>

            <p
                className="text-sm font-inter text-dark-secondary"
                role="status"
                aria-live="polite"
                aria-atomic="true"
            >
                <strong className="text-dark">
                    {total} {total === 1 ? "guest" : "guests"}
                </strong>
            </p>

            {disabled && disabledReason && (
                <p className="text-xs font-inter text-dark-muted">{disabledReason}</p>
            )}

            {footer}
        </section>
    );
}
