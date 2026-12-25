import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextResponse, type NextRequest } from "next/server";
import { POST } from "./route";
import { requireAdminUser } from "@/lib/api-auth";
import { requireSupabaseService } from "@/lib/api-helpers";
import { assertRateLimit } from "@/lib/rate-limit";
import { getRazorpayServerClient } from "@/lib/razorpay-server";
import { callUntypedRpc } from "@/lib/payments-rpc";

vi.mock("@/lib/api-auth", () => ({ requireAdminUser: vi.fn() }));
vi.mock("@/lib/api-helpers", () => ({ requireSupabaseService: vi.fn() }));
vi.mock("@/lib/rate-limit", () => ({
    assertRateLimit: vi.fn(),
    getRateLimitKey: vi.fn(() => "review"),
}));
vi.mock("@/lib/razorpay-server", () => ({
    getRazorpayServerClient: vi.fn(),
    withRazorpayTimeout: vi.fn(<T>(work: () => Promise<T>) => work()),
}));
vi.mock("@/lib/payments-rpc", () => ({ callUntypedRpc: vi.fn() }));
vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));

const input = {
    action: "partial_refund",
    paymentId: "pay_fixture",
    expectedPaymentPaise: 10000,
    expectedRefundedPaise: 4000,
    expectedEarningId: "e8de4bda-68fc-4ee0-a432-dbe592d1b21b",
    expectedAmountPaise: 9000,
    expectedFeePaise: 1000,
    adjustedAmountPaise: 5000,
    adjustedFeePaise: 500,
    reference: "Approved REF-01",
};
const admin = { id: "admin-fixture" };
const fetchPayment = vi.fn();
const providerResult = {
    id: "pay_fixture",
    status: "captured",
    currency: "INR",
    amount: 10000,
    amount_refunded: 4000,
};
function request(body: unknown) {
    return new Request("http://localhost/api/admin/payment-reconciliation", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
    }) as unknown as NextRequest;
}

describe("admin payment reconciliation route", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        vi.mocked(requireAdminUser).mockResolvedValue({ ok: true, user: admin } as never);
        vi.mocked(assertRateLimit).mockResolvedValue({ ok: true } as never);
        vi.mocked(requireSupabaseService).mockReturnValue({ ok: true, client: {} } as never);
        fetchPayment.mockResolvedValue(providerResult);
        vi.mocked(getRazorpayServerClient).mockReturnValue({
            payments: { fetch: fetchPayment },
        } as never);
        vi.mocked(callUntypedRpc).mockResolvedValue({ data: "review-fixture", error: null });
    });

    it("authenticates admins before any provider or database action", async () => {
        vi.mocked(requireAdminUser).mockResolvedValue({
            ok: false,
            response: NextResponse.json({}, { status: 403 }),
        } as never);
        expect((await POST(request(input))).status).toBe(403);
        expect(fetchPayment).not.toHaveBeenCalled();
        expect(callUntypedRpc).not.toHaveBeenCalled();
    });

    it("validates exact amounts before contacting provider", async () => {
        expect((await POST(request({ ...input, adjustedAmountPaise: 9001 }))).status).toBe(400);
        expect(fetchPayment).not.toHaveBeenCalled();
        expect(callUntypedRpc).not.toHaveBeenCalled();
    });

    it("rejects changed provider refund state without altering earnings", async () => {
        fetchPayment.mockResolvedValue({ ...providerResult, amount_refunded: 5000 });
        expect((await POST(request(input))).status).toBe(409);
        expect(callUntypedRpc).not.toHaveBeenCalled();
    });

    it("sends exact approved snapshot and authenticated admin to the atomic RPC", async () => {
        const res = await POST(request({ ...input, adminId: "ignored-client-id" }));
        // Extra input fields are rejected rather than permitted to spoof the audit actor.
        expect(res.status).toBe(400);
        const approved = await POST(request(input));
        expect(approved.status).toBe(201);
        expect(await approved.json()).toEqual({ reviewId: "review-fixture" });
        expect(fetchPayment).toHaveBeenCalledWith("pay_fixture");
        expect(callUntypedRpc).toHaveBeenCalledWith({}, "resolve_payment_reconciliation", {
            p_payment_id: "pay_fixture",
            p_action: "partial_refund",
            p_expected_payment_paise: 10000,
            p_expected_refunded_paise: 4000,
            p_expected_earning_id: input.expectedEarningId,
            p_expected_amount_paise: 9000,
            p_expected_fee_paise: 1000,
            p_adjusted_amount_paise: 5000,
            p_adjusted_fee_paise: 500,
            p_reference: "Approved REF-01",
            p_admin: admin.id,
        });
    });

    it("reports a DB stale-snapshot conflict rather than claiming success", async () => {
        vi.mocked(callUntypedRpc).mockResolvedValue({
            data: null,
            error: { message: "STALE_EARNING_SNAPSHOT" },
        });
        expect((await POST(request(input))).status).toBe(409);
    });
});
