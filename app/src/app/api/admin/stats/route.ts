import type { NextRequest } from "next/server";
import { NextResponse } from "next/server";
import { handleApiError } from "@/lib/api-route";
import { requireSupabaseService } from "@/lib/api-helpers";
import { requireAdminUser } from "@/lib/api-auth";
import { enforceRateLimit } from "@/lib/rate-limit";

import { loadAdminDashboardStats } from "@/lib/admin-dashboard-stats";

export async function GET(request: NextRequest) {
    const limited = await enforceRateLimit(request, "expensive", "api-admin-stats");
    if (!limited.ok) return limited.response;

    const auth = await requireAdminUser(request);
    if (!auth.ok) {
        return auth.response;
    }

    const service = requireSupabaseService();
    if (!service.ok) return service.response;
    const serviceClient = service.client;

    try {
        const stats = await loadAdminDashboardStats(serviceClient);
        // Preserve the legacy response field as an alias for existing API clients.
        // Use workshopsCreated for new consumers: neither field means currently active.
        return NextResponse.json({
            stats: { ...stats, activeWorkshops: stats.workshopsCreated },
        });
    } catch (error) {
        return handleApiError("Failed to load admin stats.", error);
    }
}
