import { describe, expect, it } from "vitest";
import type { PriceOption } from "@/lib/price-options";
import {
    maxSelectableSeats,
    priceOptionErrorMessage,
    resizePriceOptionCounts,
    stepPriceOptionCount,
} from "./price-option-seats";

const OPTIONS: PriceOption[] = [
    { id: "opt_sugar", label: "With sugar", price: 1200 },
    { id: "opt_plain", label: "Without sugar", price: 1000 },
    { id: "opt_vegan", label: "Vegan", price: 1100 },
];

describe("maxSelectableSeats", () => {
    it("is the seats left, at most 20 and at least 1", () => {
        expect(maxSelectableSeats(3)).toBe(3);
        expect(maxSelectableSeats(50)).toBe(20);
        expect(maxSelectableSeats(0)).toBe(1);
    });
});

describe("stepPriceOptionCount", () => {
    it("adds and removes seats on one option", () => {
        const counts = stepPriceOptionCount(OPTIONS, { opt_sugar: 2 }, "opt_plain", 1, 6);
        expect(counts).toEqual({ opt_sugar: 2, opt_plain: 1 });
        expect(stepPriceOptionCount(OPTIONS, counts, "opt_sugar", -1, 6)).toEqual({
            opt_sugar: 1,
            opt_plain: 1,
        });
    });

    it("never goes below 0 and drops options at 0", () => {
        expect(stepPriceOptionCount(OPTIONS, { opt_sugar: 1 }, "opt_sugar", -1, 6)).toEqual({});
        expect(stepPriceOptionCount(OPTIONS, {}, "opt_plain", -1, 6)).toEqual({});
    });

    it("refuses a step that would pass the total cap", () => {
        const counts = { opt_sugar: 2, opt_plain: 1 };
        expect(stepPriceOptionCount(OPTIONS, counts, "opt_vegan", 1, 3)).toBe(counts);
        // Going down is always allowed, even above the cap (seats dropped meanwhile).
        expect(stepPriceOptionCount(OPTIONS, { opt_sugar: 5 }, "opt_sugar", -1, 3)).toEqual({
            opt_sugar: 4,
        });
    });

    it("ignores an unknown option", () => {
        const counts = { opt_sugar: 2 };
        expect(stepPriceOptionCount(OPTIONS, counts, "opt_gone", 1, 6)).toBe(counts);
    });
});

describe("resizePriceOptionCounts", () => {
    it("takes seats from the last option that has some first", () => {
        expect(
            resizePriceOptionCounts(OPTIONS, { opt_sugar: 2, opt_plain: 1, opt_vegan: 2 }, 3)
        ).toEqual({ opt_sugar: 2, opt_plain: 1 });
        expect(resizePriceOptionCounts(OPTIONS, { opt_sugar: 2, opt_plain: 1 }, 1)).toEqual({
            opt_sugar: 1,
        });
    });

    it("adds seats to the first chosen option, or the first option", () => {
        expect(resizePriceOptionCounts(OPTIONS, { opt_plain: 1 }, 3)).toEqual({ opt_plain: 3 });
        expect(resizePriceOptionCounts(OPTIONS, {}, 1)).toEqual({ opt_sugar: 1 });
    });

    it("keeps the counts when the total already matches, and clamps below 0", () => {
        expect(resizePriceOptionCounts(OPTIONS, { opt_sugar: 2 }, 2)).toEqual({ opt_sugar: 2 });
        expect(resizePriceOptionCounts(OPTIONS, { opt_sugar: 2 }, -4)).toEqual({});
        expect(resizePriceOptionCounts([], { opt_sugar: 2 }, 2)).toEqual({});
    });
});

describe("priceOptionErrorMessage", () => {
    it("names each hold refusal and nothing else", () => {
        expect(priceOptionErrorMessage("PRICE_OPTION_REQUIRED")).toBe(
            "Choose an option for each seat."
        );
        expect(priceOptionErrorMessage("PRICE_OPTION_GUESTS_MISMATCH")).toBe(
            "Choose an option for each seat."
        );
        expect(priceOptionErrorMessage("PRICE_OPTION_UNKNOWN")).toMatch(/reload the page/);
        expect(priceOptionErrorMessage("BOOKINGS_CLOSED")).toBeNull();
        expect(priceOptionErrorMessage(undefined)).toBeNull();
    });
});
