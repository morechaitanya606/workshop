import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PriceOption, PriceOptionCounts } from "@/lib/price-options";
import { formatCurrency } from "@/lib/utils";
import WorkshopPriceOptionStepper, { NO_SEATS_CHOSEN_MESSAGE } from "./WorkshopPriceOptionStepper";

const OPTIONS: PriceOption[] = [
    { id: "opt_sugar", label: "With sugar", price: 1200 },
    { id: "opt_plain", label: "Without sugar", price: 1000 },
];

function renderStepper(counts: PriceOptionCounts, availableSeatCount = 6) {
    const onStep = vi.fn();
    render(
        <WorkshopPriceOptionStepper
            options={OPTIONS}
            counts={counts}
            onStep={onStep}
            availableSeatCount={availableSeatCount}
            idPrefix="test"
        />
    );
    return onStep;
}

describe("WorkshopPriceOptionStepper", () => {
    afterEach(() => {
        cleanup();
    });

    it("shows one row per option with its name, price and seats", () => {
        renderStepper({ opt_sugar: 2 });
        const rows = screen.getAllByTestId("price-option-row");
        expect(rows).toHaveLength(2);
        expect(within(rows[0]).getByText("With sugar")).toBeInTheDocument();
        expect(within(rows[0]).getByText(`${formatCurrency(1200)} / person`)).toBeInTheDocument();
        expect(within(rows[0]).getByText("2 seats")).toBeInTheDocument();
        expect(within(rows[1]).getByText("Without sugar")).toBeInTheDocument();
        expect(within(rows[1]).getByText("0 seats")).toBeInTheDocument();
        // The total under the rows.
        expect(screen.getAllByText("2 seats")).toHaveLength(2);
        expect(screen.getByRole("group", { name: /choose for each seat/i })).toBeInTheDocument();
    });

    it("steps one option at a time", () => {
        const onStep = renderStepper({ opt_sugar: 2 });
        fireEvent.click(screen.getByRole("button", { name: "One seat more: Without sugar" }));
        expect(onStep).toHaveBeenLastCalledWith("opt_plain", 1);
        fireEvent.click(screen.getByRole("button", { name: "One seat fewer: With sugar" }));
        expect(onStep).toHaveBeenLastCalledWith("opt_sugar", -1);
    });

    it("does not go below 0 on an option", () => {
        const onStep = renderStepper({ opt_sugar: 2 });
        const fewer = screen.getByRole("button", { name: "One seat fewer: Without sugar" });
        expect(fewer).toHaveAttribute("aria-disabled", "true");
        fireEvent.click(fewer);
        expect(onStep).not.toHaveBeenCalled();
    });

    it("stops every + at the total cap (seats left)", () => {
        const onStep = renderStepper({ opt_sugar: 2, opt_plain: 1 }, 3);
        for (const label of ["With sugar", "Without sugar"]) {
            const more = screen.getByRole("button", { name: `One seat more: ${label}` });
            expect(more).toHaveAttribute("aria-disabled", "true");
            fireEvent.click(more);
        }
        expect(onStep).not.toHaveBeenCalled();
        expect(screen.getByText("3 seats")).toBeInTheDocument();
    });

    it("asks for a seat when every option is at 0", () => {
        renderStepper({});
        expect(screen.getByText(NO_SEATS_CHOSEN_MESSAGE)).toBeInTheDocument();
    });
});
