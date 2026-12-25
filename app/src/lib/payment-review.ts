import { z } from "zod";

const paise = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const common = z.object({
    paymentId: z.string().trim().min(1).max(100),
    expectedPaymentPaise: paise.min(1),
    expectedRefundedPaise: paise,
    reference: z.string().trim().min(5).max(1000),
});

// The only input accepted is an explicit allocation in integer paise; no inferred host share.
export const paymentReviewSchema = z
    .discriminatedUnion("action", [
        common
            .extend({
                action: z.literal("partial_refund"),
                expectedEarningId: z.string().uuid(),
                expectedAmountPaise: paise,
                expectedFeePaise: paise,
                adjustedAmountPaise: paise,
                adjustedFeePaise: paise,
            })
            .strict(),
        common.extend({ action: z.literal("missing_capture") }).strict(),
    ])
    .superRefine((data, ctx) => {
        if (data.action === "partial_refund") {
            if (
                data.expectedRefundedPaise <= 0 ||
                data.expectedRefundedPaise >= data.expectedPaymentPaise ||
                data.adjustedAmountPaise > data.expectedAmountPaise ||
                data.adjustedFeePaise > data.expectedFeePaise
            ) {
                ctx.addIssue({ code: "custom", message: "Invalid partial-refund allocation." });
            }
        } else if (data.expectedRefundedPaise !== 0) {
            ctx.addIssue({
                code: "custom",
                message: "Refunded captures require financial review.",
            });
        }
    });

export type PaymentReviewInput = z.infer<typeof paymentReviewSchema>;

export function providerMatchesPaymentReview(
    payment: {
        id?: unknown;
        amount?: unknown;
        amount_refunded?: unknown;
        status?: unknown;
        currency?: unknown;
    },
    input: PaymentReviewInput
) {
    // Do not coerce empty strings/null to zero: absent provider data is never proof.
    const amount = typeof payment.amount === "number" ? payment.amount : Number.NaN;
    const refunded =
        typeof payment.amount_refunded === "number" ? payment.amount_refunded : Number.NaN;
    return (
        payment.id === input.paymentId &&
        payment.status === "captured" &&
        payment.currency === "INR" &&
        Number.isSafeInteger(amount) &&
        Number.isSafeInteger(refunded) &&
        amount === input.expectedPaymentPaise &&
        refunded === input.expectedRefundedPaise
    );
}
