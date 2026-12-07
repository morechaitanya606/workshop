import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import PriceOptionsEditor from "./PriceOptionsEditor";
import { PRICE_OPTION_MESSAGES } from "./price-options-form";
import { usePriceOptionsField, type PriceOptionsField } from "./use-price-options-field";

let field: PriceOptionsField;

function Harness() {
    field = usePriceOptionsField();
    return <PriceOptionsEditor field={field} />;
}

afterEach(() => cleanup());

describe("PriceOptionsEditor", () => {
    it("shows two empty rows when switched on and builds the payload", () => {
        render(<Harness />);
        expect(screen.queryByLabelText("Option 1 name")).not.toBeInTheDocument();

        fireEvent.click(screen.getByRole("checkbox", { name: /price options/i }));
        expect(screen.getByLabelText("Option 1 name")).toBeInTheDocument();
        expect(screen.getByLabelText("Option 2 name")).toBeInTheDocument();
        expect(screen.getByText(/Each guest picks one option when booking/)).toBeInTheDocument();

        const names = screen.getAllByLabelText(/Option \d name/);
        const prices = screen.getAllByLabelText("Price per person (₹)");
        fireEvent.change(names[0], { target: { value: "With sugar" } });
        fireEvent.change(prices[0], { target: { value: "1200" } });
        fireEvent.change(names[1], { target: { value: "Without sugar" } });
        fireEvent.change(prices[1], { target: { value: "1000" } });

        let ok = false;
        act(() => {
            ok = field.validate();
        });
        expect(ok).toBe(true);
        expect(field.lowestPrice).toBe(1000);
        expect(field.payloadField("create").priceOptions).toEqual([
            { id: expect.stringMatching(/^opt_/), label: "With sugar", price: 1200 },
            { id: expect.stringMatching(/^opt_/), label: "Without sugar", price: 1000 },
        ]);
    });

    it("shows row errors after a submit attempt and adds/removes rows", () => {
        render(<Harness />);
        fireEvent.click(screen.getByRole("checkbox", { name: /price options/i }));

        // Two rows is the minimum: remove is disabled.
        expect(screen.getByRole("button", { name: "Remove option 1" })).toBeDisabled();
        fireEvent.click(screen.getByRole("button", { name: /add option/i }));
        expect(screen.getByLabelText("Option 3 name")).toBeInTheDocument();
        fireEvent.click(screen.getByRole("button", { name: "Remove option 3" }));
        expect(screen.queryByLabelText("Option 3 name")).not.toBeInTheDocument();

        expect(screen.queryByText(PRICE_OPTION_MESSAGES.labelRequired)).not.toBeInTheDocument();
        let ok = true;
        act(() => {
            ok = field.validate();
        });
        expect(ok).toBe(false);
        expect(screen.getAllByText(PRICE_OPTION_MESSAGES.labelRequired)).toHaveLength(2);
        expect(screen.getAllByText(PRICE_OPTION_MESSAGES.priceInvalid)).toHaveLength(2);
    });

    it("loads saved options with their ids and remembers them for edits", () => {
        render(<Harness />);
        act(() => {
            field.load(
                [
                    { id: "opt_sugar", label: "With sugar", price: 1200 },
                    { id: "opt_plain", label: "Without sugar", price: 1000 },
                ],
                { saved: true }
            );
        });
        expect(screen.getByDisplayValue("With sugar")).toBeInTheDocument();
        expect(field.payloadField("edit").priceOptions?.map((option) => option.id)).toEqual([
            "opt_sugar",
            "opt_plain",
        ]);

        // Switching options off on a workshop that had them sends [] (removes them).
        fireEvent.click(screen.getByRole("checkbox", { name: /price options/i }));
        expect(field.payloadField("edit")).toEqual({ priceOptions: [] });
    });

    it("leaves priceOptions out of an edit when the workshop never had options", () => {
        render(<Harness />);
        act(() => {
            field.load([], { saved: true });
        });
        expect(field.enabled).toBe(false);
        expect(field.payloadField("edit")).toEqual({});
        expect(field.payloadField("create")).toEqual({ priceOptions: [] });
        let ok = false;
        act(() => {
            ok = field.validate();
        });
        expect(ok).toBe(true);
    });
});
