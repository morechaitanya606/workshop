import "server-only";

import type { SupabaseServerClient } from "@/lib/supabase-server";

export type AdminDashboardStats = {
    workshopsCreated: number;
    totalBookedSeats: number;
    revenue: number;
    avgRating: string;
};

export const ADMIN_DASHBOARD_RESET_AT =
    process.env.ADMIN_DASHBOARD_RESET_AT || "2026-06-07T00:00:00+05:30";

/** The existing RPC aggregates across every workshop created since the reset date. */
export async function loadAdminDashboardStats(
    serviceClient: SupabaseServerClient
): Promise<AdminDashboardStats> {
    const { data, error } = await serviceClient.rpc("admin_dashboard_stats", {
        p_reset_at: ADMIN_DASHBOARD_RESET_AT,
    });

    if (error) throw error;
    const row = data?.[0];
    // Do not fall back to a bounded PostgREST row scan: it can silently under-report totals.
    if (!row) throw new Error("Admin dashboard aggregate did not return a row.");

    return {
        // Historical RPC name. It counts creations, not currently active workshops.
        workshopsCreated: Number(row.active_workshops ?? 0),
        totalBookedSeats: Number(row.total_booked_seats ?? 0),
        revenue: Number(row.revenue ?? 0),
        avgRating: row.avg_rating == null ? "-" : Number(row.avg_rating).toFixed(1),
    };
}
