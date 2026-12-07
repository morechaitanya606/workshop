"use client";

import { useState } from "react";
import { Plus, Trash2 } from "lucide-react";
import { MAX_PRICE_OPTIONS, MIN_PRICE_OPTIONS, PRICE_OPTION_LABEL_MAX } from "@/lib/price-options";
import { createPriceOptionRow, type PriceOptionRow } from "./price-options-form";
import type { PriceOptionsField } from "./use-price-options-field";

type PriceOptionsEditorProps = {
    field: PriceOptionsField;
    disabled?: boolean;
};

const inputClass =
    "w-full rounded-xl border border-gray-200 bg-cream-100 px-3 py-2.5 text-sm font-inter";
const labelClass =
    "mb-1.5 block text-[11px] font-inter font-bold uppercase tracking-wider text-dark-muted";

/**
 * "Price options" for a workshop: e.g. a bread workshop sold "With sugar" at ₹1,200 and
 * "Without sugar" at ₹1,000. Each guest picks one when booking. Shared by the admin and host
 * create and edit pages; the state lives in usePriceOptionsField.
 */
export default function PriceOptionsEditor({ field, disabled = false }: PriceOptionsEditorProps) {
    const { enabled, setEnabled, rows, setRows, validation, showErrors, serverError } = field;
    // Errors show for a box once it has been left, or for everything after a submit attempt.
    const [touched, setTouched] = useState<Record<string, boolean>>({});

    const touch = (key: string) =>
        setTouched((current) => (current[key] ? current : { ...current, [key]: true }));

    const updateRow = (id: string, patch: Partial<PriceOptionRow>) =>
        setRows(rows.map((row) => (row.id === id ? { ...row, ...patch } : row)));

    const removeRow = (id: string) => setRows(rows.filter((row) => row.id !== id));

    const addRow = () => {
        if (rows.length >= MAX_PRICE_OPTIONS) return;
        setRows([...rows, createPriceOptionRow()]);
    };

    return (
        <div className="space-y-3">
            <label className="flex items-center gap-3 cursor-pointer">
                <input
                    type="checkbox"
                    checked={enabled}
                    onChange={(event) => {
                        setEnabled(event.target.checked);
                        setTouched({});
                    }}
                    disabled={disabled}
                    className="w-4 h-4 rounded border-gray-300 text-terracotta focus:ring-terracotta"
                />
                <span className="text-sm font-inter font-semibold text-dark">
                    This workshop has price options (e.g. With sugar / Without sugar)
                </span>
            </label>

            {enabled && (
                <>
                    <ul className="space-y-3" aria-label="Price options">
                        {rows.map((row, index) => {
                            const errors = validation.rows[row.id] ?? {};
                            const labelError =
                                (showErrors || touched[`${row.id}.label`]) && errors.label;
                            const priceError =
                                (showErrors || touched[`${row.id}.price`]) && errors.price;
                            return (
                                <li
                                    key={row.id}
                                    className="rounded-xl border border-gray-200 bg-white p-3 sm:p-4"
                                >
                                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-[2fr_1fr_auto] sm:items-start">
                                        <div>
                                            <label
                                                className={labelClass}
                                                htmlFor={`${row.id}-label`}
                                            >
                                                Option {index + 1} name
                                            </label>
                                            <input
                                                id={`${row.id}-label`}
                                                type="text"
                                                value={row.label}
                                                maxLength={PRICE_OPTION_LABEL_MAX}
                                                onChange={(event) =>
                                                    updateRow(row.id, { label: event.target.value })
                                                }
                                                onBlur={() => touch(`${row.id}.label`)}
                                                placeholder={
                                                    index === 0
                                                        ? "e.g. With sugar"
                                                        : "e.g. Without sugar"
                                                }
                                                aria-invalid={labelError ? true : undefined}
                                                disabled={disabled}
                                                className={inputClass}
                                            />
                                            {labelError && (
                                                <p className="mt-1 text-xs font-inter text-red-600">
                                                    {labelError}
                                                </p>
                                            )}
                                        </div>
                                        <div>
                                            <label
                                                className={labelClass}
                                                htmlFor={`${row.id}-price`}
                                            >
                                                Price per person (₹)
                                            </label>
                                            <input
                                                id={`${row.id}-price`}
                                                type="number"
                                                inputMode="numeric"
                                                min={1}
                                                step={1}
                                                value={row.price}
                                                onChange={(event) =>
                                                    updateRow(row.id, { price: event.target.value })
                                                }
                                                onBlur={() => touch(`${row.id}.price`)}
                                                placeholder={
                                                    index === 0 ? "e.g. 1200" : "e.g. 1000"
                                                }
                                                aria-invalid={priceError ? true : undefined}
                                                disabled={disabled}
                                                className={inputClass}
                                            />
                                            {priceError && (
                                                <p className="mt-1 text-xs font-inter text-red-600">
                                                    {priceError}
                                                </p>
                                            )}
                                        </div>
                                        <div className="flex sm:pt-[26px]">
                                            <button
                                                type="button"
                                                onClick={() => removeRow(row.id)}
                                                disabled={
                                                    disabled || rows.length <= MIN_PRICE_OPTIONS
                                                }
                                                aria-label={`Remove option ${index + 1}`}
                                                className="inline-flex items-center gap-1.5 rounded-xl border border-red-200 bg-red-50 px-3 py-2.5 text-sm font-inter font-semibold text-red-700 hover:bg-red-100 disabled:cursor-not-allowed disabled:opacity-40"
                                            >
                                                <Trash2 className="h-4 w-4" />
                                                <span className="sm:hidden">Remove</span>
                                            </button>
                                        </div>
                                    </div>
                                </li>
                            );
                        })}
                    </ul>

                    {showErrors && validation.list && (
                        <p className="text-xs font-inter text-red-600">{validation.list}</p>
                    )}
                    {serverError && (
                        <p className="text-xs font-inter text-red-600">{serverError}</p>
                    )}

                    <button
                        type="button"
                        onClick={addRow}
                        disabled={disabled || rows.length >= MAX_PRICE_OPTIONS}
                        className="inline-flex items-center gap-1.5 rounded-lg border border-gray-200 bg-white px-3 py-1.5 text-xs font-inter font-semibold text-dark transition-colors hover:border-terracotta hover:text-terracotta disabled:cursor-not-allowed disabled:opacity-50"
                    >
                        <Plus className="h-3.5 w-3.5" />
                        Add option
                    </button>

                    <p className="text-xs font-inter text-dark-muted">
                        Each guest picks one option when booking. The lowest option price is shown
                        on cards as the starting price.
                    </p>
                </>
            )}
        </div>
    );
}
