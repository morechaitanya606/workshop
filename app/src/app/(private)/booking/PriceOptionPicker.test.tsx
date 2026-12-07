import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import PriceOptionPicker from "./PriceOptionPicker";

afterEach(() => cleanup());

const options = [
    { id: "sugar", label: "With sugar", price: 1200 },
    { id: "plain", label: "Without sugar", price: 1000 },
];

describe("PriceOptionPicker", () => {
    it("shows one stepper per option with its price and the total", () => {
        render(
            <PriceOptionPicker
                options={options}
                counts={{ sugar: 2, plain: 1 }}
                maxGuests={6}
                seatsRemaining={6}
                onChange={() => {}}
            />
        );
        expect(screen.getByText("With sugar")).toBeTruthy();
        expect(screen.getByText("Without sugar")).toBeTruthy();
        expect(screen.getByLabelText("2 With sugar")).toBeTruthy();
        expect(screen.getByLabelText("1 Without sugar")).toBeTruthy();
        expect(screen.getByText("3 guests")).toBeTruthy();
    });

    it("reports the new count for an option", () => {
        const onChange = vi.fn();
        render(
            <PriceOptionPicker
                options={options}
                counts={{ sugar: 2, plain: 1 }}
                maxGuests={6}
                seatsRemaining={6}
                onChange={onChange}
            />
        );
        fireEvent.click(screen.getByRole("button", { name: "Add one Without sugar" }));
        expect(onChange).toHaveBeenCalledWith("plain", 2);
        fireEvent.click(screen.getByRole("button", { name: "Remove one With sugar" }));
        expect(onChange).toHaveBeenCalledWith("sugar", 1);
    });

    it("keeps at least one seat and never more than the cap", () => {
        const { rerender } = render(
            <PriceOptionPicker
                options={options}
                counts={{ sugar: 1 }}
                maxGuests={2}
                seatsRemaining={2}
                onChange={() => {}}
            />
        );
        const removeSugar = screen.getByRole("button", { name: "Remove one With sugar" });
        const removePlain = screen.getByRole("button", { name: "Remove one Without sugar" });
        expect((removeSugar as HTMLButtonElement).disabled).toBe(true);
        expect((removePlain as HTMLButtonElement).disabled).toBe(true);

        rerender(
            <PriceOptionPicker
                options={options}
                counts={{ sugar: 1, plain: 1 }}
                maxGuests={2}
                seatsRemaining={2}
                onChange={() => {}}
            />
        );
        for (const name of ["Add one With sugar", "Add one Without sugar"]) {
            expect((screen.getByRole("button", { name }) as HTMLButtonElement).disabled).toBe(true);
        }
    });

    it("locks every stepper while disabled and says why", () => {
        render(
            <PriceOptionPicker
                options={options}
                counts={{ sugar: 2 }}
                maxGuests={6}
                seatsRemaining={6}
                onChange={() => {}}
                disabled
                disabledReason="Seats are locked while your payment is in progress."
            />
        );
        for (const button of screen.getAllByRole("button")) {
            expect((button as HTMLButtonElement).disabled).toBe(true);
        }
        expect(
            screen.getByText("Seats are locked while your payment is in progress.")
        ).toBeTruthy();
    });
});
