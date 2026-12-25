import type { NextRequest } from "next/server";
import { NextResponse } from "next/server";
import { requireAdminUser } from "@/lib/api-auth";
import { requireSupabaseService } from "@/lib/api-helpers";
import { handleApiError } from "@/lib/api-route";
import { callUntypedRpc } from "@/lib/payments-rpc";
import { assertRateLimit, getRateLimitKey } from "@/lib/rate-limit";

type ReconciliationRow = {
    payment_id: string;
    payment_paise: number;
    refunded_paise: number;
    missing_capture: boolean;
    booking_exists: boolean;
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
