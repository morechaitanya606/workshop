import { describe, expect, it } from "vitest";

import {
    cleanPriceOptionCounts,
    decodePriceOptionCounts,
    defaultPriceOptionCounts,
    describePriceOptionLines,
    encodePriceOptionCounts,
    minPriceOptionPrice,
    newPriceOptionId,
    parsePriceOptionCounts,
    parsePriceOptions,
    priceOptionCountsProblem,
    priceOptionLines,
    priceOptionsSubtotal,
    priceOptionsVary,
    readBookingPriceOptions,
    readPriceOptions,
    type PriceOption,
} from "@/lib/price-options";
import { priceOptionsSchema, workshopUpdateSchema } from "@/lib/validators";
import { priceOptionsForWrite } from "@/lib/workshop-utils";
import { withoutNewColumns } from "@/lib/workshop-approval-compat";

const OPTIONS: PriceOption[] = [
    { id: "sugar", label: "With sugar", price: 1200 },
    { id: "nosugar", label: "Without sugar", price: 1000 },
];

describe("parsePriceOptions", () => {
    it("reads a valid list and treats absent or empty as no options", () => {
        expect(parsePriceOptions(OPTIONS)).toEqual(OPTIONS);
        expect(parsePriceOptions([])).toEqual([]);
        expect(parsePriceOptions(null)).toEqual([]);
        expect(parsePriceOptions(undefined)).toEqual([]);
    });

    it("refuses anything it cannot read exactly (the RPC would refuse it too)", () => {
        expect(parsePriceOptions({})).toBeNull();
        expect(parsePriceOptions([{ id: "a", label: "A", price: 0 }])).toBeNull();
        expect(parsePriceOptions([{ id: "a", label: "A", price: 10.5 }])).toBeNull();
        expect(parsePriceOptions([{ id: "a", label: "A", price: "100" }])).toBeNull();
        expect(parsePriceOptions([{ id: "a", label: " ", price: 100 }])).toBeNull();
        expect(parsePriceOptions([{ id: "has space", label: "A", price: 100 }])).toBeNull();
        expect(
            parsePriceOptions([
                { id: "a", label: "A", price: 100 },
                { id: "a", label: "B", price: 200 },
            ])
        ).toBeNull();
    });

    it("readPriceOptions shows a malformed list as no options", () => {
        expect(readPriceOptions("nope")).toEqual([]);
        expect(readPriceOptions(OPTIONS)).toEqual(OPTIONS);
    });
});

describe("prices", () => {
    it("lowest price and whether they vary", () => {
        expect(minPriceOptionPrice(OPTIONS)).toBe(1000);
        expect(minPriceOptionPrice([])).toBeNull();
        expect(priceOptionsVary(OPTIONS)).toBe(true);
        expect(
            priceOptionsVary([
                { id: "a", label: "A", price: 500 },
                { id: "b", label: "B", price: 500 },
            ])
        ).toBe(false);
    });

    it("subtotal and lines: 2 x 1200 + 1 x 1000 = 3400, in option order", () => {
        const counts = { nosugar: 1, sugar: 2 };
        expect(priceOptionsSubtotal(OPTIONS, counts)).toBe(3400);
        expect(priceOptionLines(OPTIONS, counts)).toEqual([
            { id: "sugar", label: "With sugar", price: 1200, guests: 2, amount: 2400 },
            { id: "nosugar", label: "Without sugar", price: 1000, guests: 1, amount: 1000 },
        ]);
        expect(describePriceOptionLines(priceOptionLines(OPTIONS, counts))).toBe(
            "2 × With sugar, 1 × Without sugar"
        );
    });
});

describe("counts", () => {
    it("parsePriceOptionCounts keeps whole positive counts and drops zeros", () => {
        expect(parsePriceOptionCounts({ sugar: 2, nosugar: 0 })).toEqual({ sugar: 2 });
        expect(parsePriceOptionCounts({ sugar: 1.5 })).toBeNull();
        expect(parsePriceOptionCounts({ sugar: -1 })).toBeNull();
        expect(parsePriceOptionCounts([1])).toBeNull();
        expect(parsePriceOptionCounts(null)).toBeNull();
    });

    it("priceOptionCountsProblem matches the RPC's checks", () => {
        expect(priceOptionCountsProblem(OPTIONS, { sugar: 2, nosugar: 1 }, 3)).toBeNull();
        expect(priceOptionCountsProblem(OPTIONS, null, 3)).toBe("PRICE_OPTION_REQUIRED");
        expect(priceOptionCountsProblem(OPTIONS, {}, 3)).toBe("PRICE_OPTION_REQUIRED");
        expect(priceOptionCountsProblem(OPTIONS, { other: 3 }, 3)).toBe("PRICE_OPTION_UNKNOWN");
        expect(priceOptionCountsProblem(OPTIONS, { sugar: 2 }, 3)).toBe(
            "PRICE_OPTION_GUESTS_MISMATCH"
        );
    });

    it("cleanPriceOptionCounts keeps known ids with seats only", () => {
        expect(cleanPriceOptionCounts(OPTIONS, { sugar: 2, nosugar: 0, gone: 4 })).toEqual({
            sugar: 2,
        });
    });

    it("defaultPriceOptionCounts puts every seat on the first option", () => {
        expect(defaultPriceOptionCounts(OPTIONS, 2)).toEqual({ sugar: 2 });
        expect(defaultPriceOptionCounts([], 2)).toEqual({});
    });

    it("encodes for the booking URL and decodes back", () => {
        const text = encodePriceOptionCounts({ sugar: 2, nosugar: 1, empty: 0 });
        expect(text).toBe("sugar:2,nosugar:1");
        expect(decodePriceOptionCounts(text)).toEqual({ sugar: 2, nosugar: 1 });
        expect(decodePriceOptionCounts("")).toEqual({});
        expect(decodePriceOptionCounts("sugar:two")).toBeNull();
        expect(decodePriceOptionCounts("<script>:1")).toBeNull();
    });
});

describe("readBookingPriceOptions (bookings.price_options snapshot)", () => {
    it("reads the RPC's snapshot and skips junk", () => {
        expect(
            readBookingPriceOptions([
                { id: "sugar", label: "With sugar", price: 1200, guests: 2 },
                { label: "", price: 1, guests: 1 },
                "junk",
            ])
        ).toEqual([{ id: "sugar", label: "With sugar", price: 1200, guests: 2, amount: 2400 }]);
        expect(readBookingPriceOptions(null)).toEqual([]);
    });
});

describe("newPriceOptionId", () => {
    it("makes a URL-safe id", () => {
        const id = newPriceOptionId();
        expect(id).toMatch(/^opt_[a-z0-9]{8}$/);
        expect(parsePriceOptions([{ id, label: "A", price: 1 }])).not.toBeNull();
    });
});

describe("priceOptionsSchema (form and API input)", () => {
    it("accepts none, or 2+ distinct options", () => {
        expect(priceOptionsSchema.safeParse([]).success).toBe(true);
        expect(
            priceOptionsSchema.safeParse([
                { label: "With sugar", price: "1200" },
                { label: "Without sugar", price: 1000 },
            ]).success
        ).toBe(true);
    });

    it("refuses one option, repeated names, zero or fractional prices", () => {
        expect(priceOptionsSchema.safeParse([{ label: "Only", price: 100 }]).success).toBe(false);
        expect(
            priceOptionsSchema.safeParse([
                { label: "Same", price: 100 },
                { label: "same ", price: 200 },
            ]).success
        ).toBe(false);
        expect(
            priceOptionsSchema.safeParse([
                { label: "A", price: 0 },
                { label: "B", price: 200 },
            ]).success
        ).toBe(false);
        expect(
            priceOptionsSchema.safeParse([
                { label: "A", price: 99.5 },
                { label: "B", price: 200 },
            ]).success
        ).toBe(false);
    });

    it("an update may clear the options with []", () => {
        const parsed = workshopUpdateSchema.safeParse({ priceOptions: [] });
        expect(parsed.success).toBe(true);
    });
});

describe("priceOptionsForWrite", () => {
    it("keeps sent ids, creates missing ones, never repeats an id", () => {
        expect(
            priceOptionsForWrite([
                { id: "sugar", label: " With sugar ", price: 1200 },
                { label: "Without sugar", price: 1000 },
            ])
        ).toEqual([
            { id: "sugar", label: "With sugar", price: 1200 },
            { id: "opt_2", label: "Without sugar", price: 1000 },
        ]);
        const ids = priceOptionsForWrite([
            { id: "opt_2", label: "A", price: 1 },
            { label: "B", price: 2 },
        ]).map((option) => option.id);
        expect(new Set(ids).size).toBe(2);
        expect(priceOptionsForWrite([])).toEqual([]);
    });
});

describe("withoutNewColumns and price_options", () => {
    it("drops empty options (a database without the migration still saves the workshop)", () => {
        expect(withoutNewColumns({ title: "T", price_options: [] })).toEqual({ title: "T" });
        expect(withoutNewColumns({ title: "T" })).toEqual({ title: "T" });
    });

    it("keeps real options, so the retry fails instead of saving them away", () => {
        expect(withoutNewColumns({ title: "T", price_options: OPTIONS })).toEqual({
            title: "T",
            price_options: OPTIONS,
        });
    });
});
