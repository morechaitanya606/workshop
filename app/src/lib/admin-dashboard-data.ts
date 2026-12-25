import "server-only";

import type { Workshop } from "@/lib/data";
import type { Tables } from "@/lib/database.types";
import { createSupabaseRscClient } from "@/lib/supabase-rsc";
import { createSupabaseServiceClient } from "@/lib/supabase-server";
import { mapWorkshopRowToWorkshop } from "@/lib/workshop-utils";
import {
    ADMIN_DASHBOARD_RESET_AT,
    loadAdminDashboardStats,
    type AdminDashboardStats,
} from "@/lib/admin-dashboard-stats";

export type { AdminDashboardStats } from "@/lib/admin-dashboard-stats";
export type AdminHostApplication = Tables<"host_applications">;

type AdminDashboardSupabaseClient = NonNullable<
    Awaited<ReturnType<typeof createSupabaseRscClient>>
>;

export async function loadAdminDashboardData(_supabase: AdminDashboardSupabaseClient): Promise<{
    stats: AdminDashboardStats;
    workshops: Workshop[];
    applications: AdminHostApplication[];
}> {
    const serviceClient = createSupabaseServiceClient();

    const [
        stats,
        { data: workshopRows, error: workshopError },
        { data: applicationRows, error: applicationError },
    ] = await Promise.all([
        // The recent-workshop display limit must never scope the headline metrics.
        loadAdminDashboardStats(serviceClient),
        serviceClient
            .from("workshops")
            .select("*")
            .gte("created_at", ADMIN_DASHBOARD_RESET_AT)
            .order("created_at", { ascending: false })
            .limit(100),
        serviceClient
            .from("host_applications")
            .select("*")
            .gte("created_at", ADMIN_DASHBOARD_RESET_AT)
            .order("created_at", { ascending: false })
            .limit(200),
    ]);

    if (workshopError) throw workshopError;
    if (applicationError) throw applicationError;

    // Workshop rating and review_count are maintained by the published-review DB rollup,
    // so there is no additional, potentially truncated read of individual reviews.
    const workshops = (workshopRows || []).map(mapWorkshopRowToWorkshop);
    return { stats, workshops, applications: applicationRows || [] };
}
