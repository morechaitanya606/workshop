import type { NextRequest } from "next/server";
import { NextResponse } from "next/server";
import { requireAdminUser } from "@/lib/api-auth";
import { requireSupabaseService } from "@/lib/api-helpers";
import { handleApiError, parseBody } from "@/lib/api-route";
import { callUntypedRpc } from "@/lib/payments-rpc";
import { assertRateLimit, getRateLimitKey } from "@/lib/rate-limit";
import { getRazorpayServerClient, withRazorpayTimeout } from "@/lib/razorpay-server";
import { paymentReviewSchema, providerMatchesPaymentReview } from "@/lib/payment-review";

type ReconciliationRow = {
    payment_id: string;
    payment_paise: number;
    refunded_paise: number;
    missing_capture: boolean;
    booking_exists: boolean;
    booking_status: string | null;
    earning_id: string | null;
    earning_status: string | null;
    earning_amount_paise: number | null;
    earning_fee_paise: number | null;
    updated_at: string;
};

export async function GET(request: NextRequest) {
    const auth = await requireAdminUser(request);
    if (!auth.ok) return auth.response;
    const limited = await assertRateLimit({
        key: getRateLimitKey(request, "admin-payment-reconciliation", auth.user.id),
        limit: 60,
        windowMs: 60_000,
        message: "Too many reconciliation requests.",
    });
    if (!limited.ok) return limited.response;

    const service = requireSupabaseService();
    if (!service.ok) return service.response;

    try {
        const { data, error } = await callUntypedRpc<ReconciliationRow[]>(
            service.client,
            "list_payment_reconciliation",
            {}
        );
        if (error) throw error;
        return NextResponse.json(
            { entries: data ?? [] },
            { headers: { "Cache-Control": "no-store" } }
        );
    } catch (error) {
        return handleApiError("Failed to load payment reconciliation.", error);
    }
}

export async function POST(request: NextRequest) {
    const auth = await requireAdminUser(request);
    if (!auth.ok) return auth.response;
    const limited = await assertRateLimit({
        key: getRateLimitKey(request, "admin-payment-reconciliation-review", auth.user.id),
        limit: 20,
        windowMs: 60_000,
        message: "Too many payment review requests.",
    });
    if (!limited.ok) return limited.response;

    const parsed = await parseBody(
        request,
        paymentReviewSchema,
        "Invalid JSON payload.",
        "Invalid payment review."
    );
    if (!parsed.ok) return parsed.response;
    const body = parsed.data;
    const service = requireSupabaseService();
    if (!service.ok) return service.response;

    try {
        // Read provider state immediately before the atomic approval. If the provider is
        // unavailable or amounts changed, do not release the earning or mark a case resolved.
        const payment = await withRazorpayTimeout(() =>
            getRazorpayServerClient().payments.fetch(body.paymentId)
        );
        if (!providerMatchesPaymentReview(payment, body)) {
            return NextResponse.json(
                {
                    error: "Provider payment changed or could not be verified. Refresh and review again.",
                },
                { status: 409 }
            );
        }
        const partial = body.action === "partial_refund" ? body : null;
        const { data, error } = await callUntypedRpc<string>(
            service.client,
            "resolve_payment_reconciliation",
            {
                p_payment_id: body.paymentId,
                p_action: body.action,
                p_expected_payment_paise: body.expectedPaymentPaise,
                p_expected_refunded_paise: body.expectedRefundedPaise,
                p_expected_earning_id: partial?.expectedEarningId ?? null,
                p_expected_amount_paise: partial?.expectedAmountPaise ?? null,
                p_expected_fee_paise: partial?.expectedFeePaise ?? null,
                p_adjusted_amount_paise: partial?.adjustedAmountPaise ?? null,
                p_adjusted_fee_paise: partial?.adjustedFeePaise ?? null,
                p_reference: body.reference,
                p_admin: auth.user.id,
            }
        );
        if (error) {
            if (
                /STALE_|BOOKING_NOT_VERIFIED|EARNING_NOT_REVIEWABLE|CAPTURE_STILL_UNRESOLVED|INVALID_REVIEWED_AMOUNTS|INVALID_RECONCILIATION_REVIEW/.test(
                    error.message || ""
                )
            ) {
                return NextResponse.json(
                    { error: "Review is stale or no longer eligible. Refresh before continuing." },
                    { status: 409 }
                );
            }
            throw error;
        }
        if (!data) throw new Error("Missing payment review receipt.");
        return NextResponse.json({ reviewId: data }, { status: 201 });
    } catch (error) {
        return handleApiError("Unable to verify and record the payment review.", error);
    }
}
