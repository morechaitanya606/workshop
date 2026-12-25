import { describe, expect, it } from "vitest";
import {
    paymentReviewSchema,
    providerMatchesPaymentReview,
    type PaymentReviewInput,
} from "./payment-review";

const partial = {
    paymentId: "pay_example",
    action: "partial_refund" as const,
    expectedPaymentPaise: 10000,
    expectedRefundedPaise: 4000,
    expectedEarningId: "e8de4bda-68fc-4ee0-a432-dbe592d1b21b",
    expectedAmountPaise: 9000,
    expectedFeePaise: 1000,
    adjustedAmountPaise: 5000,
    adjustedFeePaise: 500,
    reference: "Approved allocation REF-001",
};
const provider = {
    id: "pay_example",
    amount: 10000,
    amount_refunded: 4000,
    status: "captured",
    currency: "INR",
};

describe("payment review validation", () => {
    it("requires explicit exact integer paise, reference and snapshot", () => {
        expect(paymentReviewSchema.safeParse(partial).success).toBe(true);
        for (const changed of [
            { adjustedAmountPaise: 5000.1 },
            { adjustedAmountPaise: -1 },
            { adjustedAmountPaise: 9001 },
            { adjustedFeePaise: 1001 },
            { expectedEarningId: "bogus" },
            { reference: " " },
            { expectedRefundedPaise: 10000 },
            { expectedRefundedPaise: 0 },
            { adjustedAmountPaise: undefined },
        ]) {
            expect(paymentReviewSchema.safeParse({ ...partial, ...changed }).success).toBe(false);
        }
        expect(
            paymentReviewSchema.safeParse({
                ...partial,
                adjustedAmountPaise: 0,
                adjustedFeePaise: 0,
            }).success
        ).toBe(true);
    });

    it("cannot verify a missing capture with a known refund", () => {
        const base = {
            action: "missing_capture",
            paymentId: "pay_example",
            expectedPaymentPaise: 10000,
            reference: "Reviewed booking",
        };
        expect(paymentReviewSchema.safeParse({ ...base, expectedRefundedPaise: 0 }).success).toBe(
            true
        );
        expect(
            paymentReviewSchema.safeParse({ ...base, expectedRefundedPaise: 4000 }).success
        ).toBe(false);
    });

    it("fails closed if provider status, currency, identity or cumulative amounts differ", () => {
        const input = partial as PaymentReviewInput;
        expect(providerMatchesPaymentReview(provider, input)).toBe(true);
        for (const changes of [
            { id: "wrong" },
            { amount: 10001 },
            { amount_refunded: 5000 },
            { amount_refunded: undefined },
            { amount_refunded: null },
            { amount_refunded: "" },
            { status: "authorized" },
            { status: "refunded" },
            { currency: "USD" },
        ]) {
            expect(providerMatchesPaymentReview({ ...provider, ...changes }, input)).toBe(false);
        }
    });
});
