import { beforeEach, describe, expect, it, vi } from "vitest";
import { loadAdminDashboardData } from "@/lib/admin-dashboard-data";
import { ADMIN_DASHBOARD_RESET_AT, loadAdminDashboardStats } from "@/lib/admin-dashboard-stats";
import type { SupabaseServerClient } from "@/lib/supabase-server";

const { rpc, from, createSupabaseServiceClient } = vi.hoisted(() => ({
    rpc: vi.fn(),
    from: vi.fn(),
    createSupabaseServiceClient: vi.fn(),
}));

vi.mock("@/lib/supabase-server", () => ({ createSupabaseServiceClient }));
vi.mock("@/lib/supabase-rsc", () => ({ createSupabaseRscClient: vi.fn() }));
vi.mock("@/lib/workshop-utils", () => ({
    mapWorkshopRowToWorkshop: (workshop: { id: string; rating: number; review_count: number }) => ({
        id: workshop.id,
        rating: workshop.rating,
        reviewCount: workshop.review_count,
    }),
}));

const serviceClient = { rpc, from } as unknown as SupabaseServerClient;

function recentQuery<T>(rows: T[]) {
    const query = {
        select: vi.fn(),
        gte: vi.fn(),
        order: vi.fn(),
        limit: vi.fn(),
    };
    query.select.mockReturnValue(query);
    query.gte.mockReturnValue(query);
    query.order.mockReturnValue(query);
    query.limit.mockImplementation((limit: number) =>
        Promise.resolve({ data: rows.slice(0, limit), error: null })
    );
    return query;
}

describe("admin dashboard aggregate", () => {
    beforeEach(() => {
        createSupabaseServiceClient.mockReturnValue(serviceClient);
    });

    it("shows all totals even when the recent list omits older workshops", async () => {
        const allWorkshops = Array.from({ length: 101 }, (_, index) => ({
            id: String(index + 1),
            rating: 4.5,
            review_count: 3,
        }));
        const workshopsQuery = recentQuery(allWorkshops);
        const applicationsQuery = recentQuery([]);
        from.mockImplementation((table: string) => {
            if (table === "workshops") return workshopsQuery;
            if (table === "host_applications") return applicationsQuery;
            throw new Error(`Unexpected bounded query of ${table}`);
        });
        rpc.mockResolvedValue({
            data: [
                {
                    active_workshops: 101,
                    total_booked_seats: 101,
                    revenue: 10100,
                    avg_rating: 4.5,
                },
            ],
            error: null,
        });

        const result = await loadAdminDashboardData(
            {} as Parameters<typeof loadAdminDashboardData>[0]
        );

        expect(result.workshops).toHaveLength(100);
        expect(result.stats).toEqual({
            workshopsCreated: 101,
            totalBookedSeats: 101,
            revenue: 10100,
            avgRating: "4.5",
        });
        expect(result.workshops[0]).toMatchObject({ rating: 4.5, reviewCount: 3 });
        expect(workshopsQuery.limit).toHaveBeenCalledWith(100);
        expect(rpc).toHaveBeenCalledOnce();
        expect(rpc).toHaveBeenCalledWith("admin_dashboard_stats", {
            p_reset_at: ADMIN_DASHBOARD_RESET_AT,
        });
    });

    it("represents zero bookings and missing ratings correctly", async () => {
        rpc.mockResolvedValue({
            data: [
                {
                    active_workshops: 0,
                    total_booked_seats: 0,
                    revenue: 0,
                    avg_rating: null,
                },
            ],
            error: null,
        });
        await expect(loadAdminDashboardStats(serviceClient)).resolves.toEqual({
            workshopsCreated: 0,
            totalBookedSeats: 0,
            revenue: 0,
            avgRating: "-",
        });
    });

    it("reports an RPC error instead of falling back to incomplete headline counts", async () => {
        rpc.mockResolvedValue({ data: null, error: new Error("RPC unavailable") });
        await expect(loadAdminDashboardStats(serviceClient)).rejects.toThrow("RPC unavailable");
        expect(from).not.toHaveBeenCalled();
    });

    it("reports a missing aggregate row instead of showing invented zero totals", async () => {
        rpc.mockResolvedValue({ data: [], error: null });
        await expect(loadAdminDashboardStats(serviceClient)).rejects.toThrow(
            "Admin dashboard aggregate did not return a row."
        );
        expect(from).not.toHaveBeenCalled();
    });
});
