import { describe, expect, it } from "vitest";
import { priceOptionsSchema } from "@/lib/validators";
import { MAX_PRICE_OPTIONS } from "@/lib/price-options";
import {
    PRICE_OPTION_MESSAGES,
    buildPriceOptionsField,
    createPriceOptionRow,
    initialPriceOptionRows,
    isPriceOptionsValid,
    lowestRowPrice,
    parseRowPrice,
    priceOptionRowsToPayload,
    rowsFromPriceOptions,
    validatePriceOptionRows,
    type PriceOptionRow,
} from "./price-options-form";

const row = (id: string, label: string, price: string): PriceOptionRow => ({ id, label, price });

describe("price options form rows", () => {
    it("starts with two empty rows with distinct new ids", () => {
        const rows = initialPriceOptionRows();
        expect(rows).toHaveLength(2);
        expect(rows.every((item) => item.label === "" && item.price === "")).toBe(true);
        expect(rows[0].id).toMatch(/^opt_[a-z0-9]{8}$/);
        expect(rows[0].id).not.toBe(rows[1].id);
    });

    it("keeps stored ids when loading a workshop's options", () => {
        const rows = rowsFromPriceOptions([
            { id: "opt_sugar", label: "With sugar", price: 1200 },
            { id: "opt_plain", label: "Without sugar", price: 1000 },
        ]);
        expect(rows).toEqual([
            row("opt_sugar", "With sugar", "1200"),
            row("opt_plain", "Without sugar", "1000"),
        ]);
        expect(rowsFromPriceOptions(undefined)).toEqual([]);
    });

    it("reads only whole rupee prices above zero", () => {
        expect(parseRowPrice("1200")).toBe(1200);
        expect(parseRowPrice(" 999 ")).toBe(999);
        expect(parseRowPrice("0")).toBeNull();
        expect(parseRowPrice("")).toBeNull();
        expect(parseRowPrice("12.5")).toBeNull();
        expect(parseRowPrice("-5")).toBeNull();
        expect(parseRowPrice("1e3")).toBeNull();
    });
});

describe("validatePriceOptionRows", () => {
    it("accepts two named, priced options", () => {
        const result = validatePriceOptionRows([
            row("a", "With sugar", "1200"),
            row("b", "Without sugar", "1000"),
        ]);
        expect(isPriceOptionsValid(result)).toBe(true);
    });

    it("flags empty names, bad prices and duplicate names per row", () => {
        const result = validatePriceOptionRows([
            row("a", "With sugar", "1200"),
            row("b", "  ", "0"),
            row("c", "with SUGAR", "12.5"),
        ]);
        expect(isPriceOptionsValid(result)).toBe(false);
        expect(result.rows.a).toBeUndefined();
        expect(result.rows.b).toEqual({
            label: PRICE_OPTION_MESSAGES.labelRequired,
            price: PRICE_OPTION_MESSAGES.priceInvalid,
        });
        expect(result.rows.c).toEqual({
            label: PRICE_OPTION_MESSAGES.labelDuplicate,
            price: PRICE_OPTION_MESSAGES.priceInvalid,
        });
    });

    it("needs at least two options and at most the maximum", () => {
        expect(validatePriceOptionRows([row("a", "Only", "500")]).list).toBe(
            PRICE_OPTION_MESSAGES.tooFew
        );
        const many = Array.from({ length: MAX_PRICE_OPTIONS + 1 }, (_, index) =>
            row(`o${index}`, `Option ${index}`, "100")
        );
        expect(validatePriceOptionRows(many).list).toBe(PRICE_OPTION_MESSAGES.tooMany);
    });

    it("refuses prices above the maximum", () => {
        const result = validatePriceOptionRows([row("a", "A", "1000001"), row("b", "B", "100")]);
        expect(result.rows.a?.price).toBe(PRICE_OPTION_MESSAGES.priceTooHigh);
    });
});

describe("payload", () => {
    const rows = [
        row("opt_sugar", " With sugar ", "1200"),
        row("opt_plain", "Without sugar", "1000"),
    ];

    it("turns rows into the API shape, trimmed, ids kept", () => {
        expect(priceOptionRowsToPayload(rows)).toEqual([
            { id: "opt_sugar", label: "With sugar", price: 1200 },
            { id: "opt_plain", label: "Without sugar", price: 1000 },
        ]);
    });

    it("is accepted by the server schema", () => {
        const parsed = priceOptionsSchema.safeParse(priceOptionRowsToPayload(rows));
        expect(parsed.success).toBe(true);
    });

    it("sends an unreadable price as NaN so the server refuses it", () => {
        const [first] = priceOptionRowsToPayload([row("a", "A", "abc")]);
        expect(Number.isNaN(first.price)).toBe(true);
    });

    it("finds the lowest readable price", () => {
        expect(lowestRowPrice(rows)).toBe(1000);
        expect(lowestRowPrice([row("a", "A", ""), row("b", "B", "x")])).toBeNull();
        expect(lowestRowPrice([row("a", "A", ""), row("b", "B", "750")])).toBe(750);
    });

    it("builds the priceOptions field for create and edit", () => {
        const payload = priceOptionRowsToPayload(rows);
        // On: always the list.
        expect(
            buildPriceOptionsField({ mode: "create", enabled: true, rows, hadOptions: false })
        ).toEqual({ priceOptions: payload });
        expect(
            buildPriceOptionsField({ mode: "edit", enabled: true, rows, hadOptions: false })
        ).toEqual({ priceOptions: payload });
        // Off on create: an explicit empty list.
        expect(
            buildPriceOptionsField({ mode: "create", enabled: false, rows, hadOptions: false })
        ).toEqual({ priceOptions: [] });
        // Off on edit: [] removes saved options; never-had-options leaves the field out.
        expect(
            buildPriceOptionsField({ mode: "edit", enabled: false, rows, hadOptions: true })
        ).toEqual({ priceOptions: [] });
        expect(
            buildPriceOptionsField({ mode: "edit", enabled: false, rows, hadOptions: false })
        ).toEqual({});
    });

    it("gives every new row its own id", () => {
        const ids = new Set(Array.from({ length: 20 }, () => createPriceOptionRow().id));
        expect(ids.size).toBe(20);
    });
});
