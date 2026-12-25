import { NextRequest, NextResponse } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { POST } from "./route";
import { requireAuthenticatedUser } from "@/lib/api-auth";
import { requireSupabaseService } from "@/lib/api-helpers";
import { assertRateLimit } from "@/lib/rate-limit";
import { ensureWorkshopSeededFromMock } from "@/lib/workshop-utils";

vi.mock("@/lib/api-auth", () => ({
    requireAuthenticatedUser: vi.fn(),
    jsonError: vi.fn((message: string, status = 400, details?: unknown) =>
        NextResponse.json(
            {
                error: message,
                details: details ?? null,
            },
            { status }
        )
    ),
}));

vi.mock("@/lib/api-helpers", () => ({
    requireSupabaseService: vi.fn(),
}));

vi.mock("@/lib/rate-limit", () => ({
    assertRateLimit: vi.fn(),
    getRateLimitKey: vi.fn(() => "bookings-hold-test"),
}));

vi.mock("@/lib/workshop-utils", () => ({
    ensureWorkshopSeededFromMock: vi.fn(),
}));

vi.mock("@/lib/booking-time", async (importOriginal) => ({
    ...(await importOriginal<typeof import("@/lib/booking-time")>()),
    BOOKING_CUTOFF_HOURS: 3,
    isBookingClosedNow: vi.fn(() => false),
}));

vi.mock("@sentry/nextjs", () => ({
    captureException: vi.fn(),
    captureMessage: vi.fn(),
    setTag: vi.fn(),
}));

// The "Bookings closed" read (workshop-availability-server.ts) runs for real against each test's
// service client; these stubs only keep it from building a real Supabase client or cache.
vi.mock("@/lib/supabase-server", () => ({
    isSupabaseServiceConfigured: false,
    createSupabaseServiceClient: () => {
        throw new Error("No real Supabase client in tests.");
    },
}));

vi.mock("@/lib/cached-reads", () => ({
    PLATFORM_SETTINGS_TAG: "platform-settings",
    getCachedPlatformSettings: vi.fn(async () => ({})),
}));

/**
 * The service client with the "closed_workshop_ids" read answered by `closedRead` (no row by
 * default: nothing closed) and the workshop's price-options read by `priceOptionsRead` (no
 * options by default); every other read goes to the test's own `from`, in order.
 */
function withClosedList<T extends { from: (table: string) => unknown }>(
    client: T,
    closedRead: { data: unknown; error: unknown } = { data: null, error: null },
    priceOptionsRead: { data: unknown; error: unknown } = {
        data: { price_options: [] },
        error: null,
    }
): T {
    const from = client.from as (table: string) => { select: (columns?: string) => unknown };
    return {
        ...client,
        from: vi.fn((table: string) => {
            if (table === "platform_settings") {
                return { select: vi.fn(() => createQueryBuilder(closedRead)) };
            }
            if (table === "workshops") {
                // The test's own `from` is only consumed for the reads it set up.
                return {
                    select: vi.fn((columns?: string) =>
                        columns === "price_options"
                            ? createQueryBuilder(priceOptionsRead)
                            : from(table).select(columns)
                    ),
                };
            }
            return from(table);
        }),
    };
}

function createQueryBuilder<T>(result: T) {
    const builder = {
        eq: vi.fn(),
        gt: vi.fn(),
        lt: vi.fn(),
        single: vi.fn(),
        maybeSingle: vi.fn(),
    };

    builder.eq.mockImplementation(() => builder);
    builder.gt.mockImplementation(() => builder);
    builder.lt.mockImplementation(() => builder);
    builder.single.mockResolvedValue(result);
    builder.maybeSingle.mockResolvedValue(result);

    return builder;
}

function createUpdateBuilder() {
    const builder = {
        eq: vi.fn(),
    };

    builder.eq.mockImplementation(() => builder);

    return builder;
}

describe("POST /api/bookings/hold", () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it("returns the auth response when the user is unauthenticated", async () => {
        const unauthenticatedResponse = NextResponse.json(
            { error: "Unauthorized" },
            { status: 401 }
        );
        vi.mocked(requireAuthenticatedUser).mockResolvedValue({
            ok: false,
            response: unauthenticatedResponse,
        });

        const request = new NextRequest("http://localhost/api/bookings/hold", {
            method: "POST",
            body: JSON.stringify({
                workshopId: "workshop-1",
                guests: 2,
            }),
        });

        const response = await POST(request);

        expect(response).toBe(unauthenticatedResponse);
        expect(requireAuthenticatedUser).toHaveBeenCalledWith(request);
    });

    it("creates a seat hold and returns the hold payload", async () => {
        const holdId = "22222222-2222-4222-8222-222222222222";
        const holdRecord = {
            id: holdId,
            guests: 2,
            expires_at: "2026-05-10T12:15:00.000Z",
            workshop: {
                id: "workshop-1",
                title: "Intro to Wheel Throwing",
                price: 1500,
                date: "2026-05-10",
                time: "11:00",
                location: "Clay Studio",
                city: "Bengaluru",
                cover_image: "/images/wheel-throwing.jpg",
            },
        };

        const workshopTimingBuilder = createQueryBuilder({
            data: {
                id: "workshop-1",
                date: "2026-05-10",
                time: "11:00",
            },
            error: null,
        });
        const holdRecordBuilder = createQueryBuilder({
            data: holdRecord,
            error: null,
        });

        // No release call: create_booking_hold releases the caller own superseded hold under
        // the same lock as the seat check, so the route no longer commits one up front.
        const serviceClient = {
            from: vi
                .fn()
                .mockImplementationOnce(() => ({
                    select: vi.fn(() => workshopTimingBuilder),
                }))
                .mockImplementationOnce(() => ({
                    select: vi.fn(() => holdRecordBuilder),
                })),
            rpc: vi.fn().mockResolvedValue({
                data: holdId,
                error: null,
            }),
        };

        vi.mocked(requireAuthenticatedUser).mockResolvedValue({
            ok: true,
            user: { id: "user-1" } as any,
            accessToken: "token",
        });
        vi.mocked(assertRateLimit).mockResolvedValue({ ok: true } as any);
        vi.mocked(requireSupabaseService).mockReturnValue({
            ok: true,
            client: withClosedList(serviceClient) as any,
        });
        vi.mocked(ensureWorkshopSeededFromMock).mockResolvedValue(true);

        const request = new NextRequest("http://localhost/api/bookings/hold", {
            method: "POST",
            body: JSON.stringify({
                workshopId: "workshop-1",
                guests: 2,
            }),
        });

        const response = await POST(request);
        const body = await response.json();

        expect(response.status).toBe(200);
        expect(body).toEqual({
            hold: { ...holdRecord, price_option_counts: null },
            priceOptions: [],
            holdDurationMinutes: 8,
        });
        expect(serviceClient.rpc).toHaveBeenCalledWith("create_booking_hold", {
            p_user_id: "user-1",
            p_workshop_id: "workshop-1",
            p_guests: 2,
            // Payment window: 8 minutes.
            p_hold_minutes: 8,
        });
    });

    /**
     * The RPC is the only atomic seat check. Routing its rejections into the
     * read-then-insert fallback meant that under the lock contention which produces
     * transient RPC errors, concurrent requests all read the same `seats_remaining` and
     * all inserted -- an oversell at exactly peak load.
     */
    it.each([
        {
            name: "honours INSUFFICIENT_SEATS from the RPC without falling back",
            rpcMessage: "new row violates ... INSUFFICIENT_SEATS",
            expectedStatus: 409,
            expectedCode: "INSUFFICIENT_SEATS",
        },
        {
            name: "maps the per-user held-seat cap to a 429",
            rpcMessage: "HOLD_LIMIT_EXCEEDED:4",
            expectedStatus: 429,
            expectedCode: "HOLD_LIMIT_EXCEEDED",
        },
        {
            name: "maps an exhausted re-hold chain to a 429",
            rpcMessage: "HOLD_TIME_LIMIT_REACHED",
            expectedStatus: 429,
            expectedCode: "HOLD_TIME_LIMIT_REACHED",
        },
        {
            name: "returns a retryable error when the RPC fails transiently",
            rpcMessage: "canceling statement due to lock_timeout",
            expectedStatus: 503,
            expectedCode: "HOLD_UNAVAILABLE",
        },
    ])("$name", async ({ rpcMessage, expectedStatus, expectedCode }) => {
        const workshopTimingBuilder = createQueryBuilder({
            data: { id: "workshop-1", date: "2026-05-10", time: "11:00" },
            error: null,
        });
        const insert = vi.fn();

        const serviceClient = {
            from: vi
                .fn()
                .mockImplementationOnce(() => ({
                    select: vi.fn(() => workshopTimingBuilder),
                }))
                .mockImplementation(() => ({
                    insert,
                    select: vi.fn(() => createQueryBuilder({ data: null, error: null })),
                    update: vi.fn(() => createUpdateBuilder()),
                })),
            rpc: vi.fn().mockResolvedValue({
                data: null,
                error: { code: "P0001", message: rpcMessage },
            }),
        };

        vi.mocked(requireAuthenticatedUser).mockResolvedValue({
            ok: true,
            user: { id: "user-1" } as any,
            accessToken: "token",
        });
        vi.mocked(assertRateLimit).mockResolvedValue({ ok: true } as any);
        vi.mocked(requireSupabaseService).mockReturnValue({
            ok: true,
            client: withClosedList(serviceClient) as any,
        });
        vi.mocked(ensureWorkshopSeededFromMock).mockResolvedValue(true);

        const response = await POST(
            new NextRequest("http://localhost/api/bookings/hold", {
                method: "POST",
                body: JSON.stringify({ workshopId: "workshop-1", guests: 2 }),
            })
        );
        const body = await response.json();

        expect(response.status).toBe(expectedStatus);
        expect(body.details?.code).toBe(expectedCode);
        // The decisive assertion: no unsynchronised insert behind the RPC's back.
        expect(insert).not.toHaveBeenCalled();
    });

    it("falls back to the non-atomic path only when the RPC is absent", async () => {
        // Chainable stub: every builder method returns the chain, and awaiting it yields
        // the configured result. Mirrors the shapes the fallback actually uses
        // (update/eq/lt, select/eq/single, select/eq/eq/gt).
        const createChain = (result: unknown) => {
            const chain: any = {};
            for (const method of ["select", "update", "insert", "eq", "lt", "gt", "in"]) {
                chain[method] = vi.fn(() => chain);
            }
            chain.single = vi.fn().mockResolvedValue(result);
            chain.maybeSingle = vi.fn().mockResolvedValue(result);
            chain.then = (resolve: (value: unknown) => unknown) => resolve(result);
            return chain;
        };

        const workshopTimingBuilder = createQueryBuilder({
            data: { id: "workshop-1", date: "2026-05-10", time: "11:00" },
            error: null,
        });

        const serviceClient = {
            from: vi
                .fn()
                .mockImplementationOnce(() => ({
                    select: vi.fn(() => workshopTimingBuilder),
                }))
                // release existing holds, then the expiry sweep
                .mockImplementationOnce(() => createChain({ data: null, error: null }))
                .mockImplementationOnce(() => createChain({ data: null, error: null }))
                // workshop seat lookup: sold out
                .mockImplementationOnce(() =>
                    createChain({
                        data: { id: "workshop-1", seats_remaining: 0 },
                        error: null,
                    })
                )
                // active holds sum
                .mockImplementation(() => createChain({ data: [], error: null })),
            rpc: vi.fn().mockResolvedValue({
                data: null,
                error: { code: "PGRST202", message: "Could not find the function" },
            }),
        };

        vi.mocked(requireAuthenticatedUser).mockResolvedValue({
            ok: true,
            user: { id: "user-1" } as any,
            accessToken: "token",
        });
        vi.mocked(assertRateLimit).mockResolvedValue({ ok: true } as any);
        vi.mocked(requireSupabaseService).mockReturnValue({
            ok: true,
            client: withClosedList(serviceClient) as any,
        });
        vi.mocked(ensureWorkshopSeededFromMock).mockResolvedValue(true);

        const response = await POST(
            new NextRequest("http://localhost/api/bookings/hold", {
                method: "POST",
                body: JSON.stringify({ workshopId: "workshop-1", guests: 2 }),
            })
        );
        const body = await response.json();

        // Reached the fallback's own sold-out check rather than the RPC error mapping.
        expect(response.status).toBe(409);
        expect(body.details?.code).toBe("WORKSHOP_SOLD_OUT");
        expect(serviceClient.rpc).toHaveBeenCalledTimes(1);
    });

    /**
     * The fallback has no lock between the seat sum and the insert, so concurrent requests
     * all read the same seats_remaining and all succeed. An unmigrated production database
     * is a deploy to stop, not a reason to start overselling.
     */
    it("refuses the non-atomic fallback in production instead of overselling", async () => {
        vi.stubEnv("NODE_ENV", "production");

        const workshopTimingBuilder = createQueryBuilder({
            data: { id: "workshop-1", date: "2026-05-10", time: "11:00" },
            error: null,
        });
        const insert = vi.fn();

        const serviceClient = {
            from: vi
                .fn()
                .mockImplementationOnce(() => ({
                    select: vi.fn(() => workshopTimingBuilder),
                }))
                .mockImplementation(() => ({
                    insert,
                    select: vi.fn(() => createQueryBuilder({ data: null, error: null })),
                    update: vi.fn(() => createUpdateBuilder()),
                })),
            rpc: vi.fn().mockResolvedValue({
                data: null,
                error: { code: "PGRST202", message: "Could not find the function" },
            }),
        };

        vi.mocked(requireAuthenticatedUser).mockResolvedValue({
            ok: true,
            user: { id: "user-1" } as any,
            accessToken: "token",
        });
        vi.mocked(assertRateLimit).mockResolvedValue({ ok: true } as any);
        vi.mocked(requireSupabaseService).mockReturnValue({
            ok: true,
            client: withClosedList(serviceClient) as any,
        });
        vi.mocked(ensureWorkshopSeededFromMock).mockResolvedValue(true);

        try {
            const response = await POST(
                new NextRequest("http://localhost/api/bookings/hold", {
                    method: "POST",
                    body: JSON.stringify({ workshopId: "workshop-1", guests: 2 }),
                })
            );
            const body = await response.json();

            expect(response.status).toBe(503);
            expect(body.details?.code).toBe("HOLD_UNAVAILABLE");
            // The decisive assertion: no unsynchronised insert behind the missing RPC.
            expect(insert).not.toHaveBeenCalled();
        } finally {
            vi.unstubAllEnvs();
        }
    });

    function closedListFixture(closedRead: { data: unknown; error: unknown }) {
        const workshopTimingBuilder = createQueryBuilder({
            data: { id: "workshop-1", date: "2099-05-10", time: "11:00" },
            error: null,
        });
        const holdRecordBuilder = createQueryBuilder({
            data: { id: "hold-1", guests: 2, expires_at: "2099-05-10T12:15:00.000Z" },
            error: null,
        });
        const serviceClient = {
            from: vi
                .fn()
                .mockImplementationOnce(() => ({ select: vi.fn(() => workshopTimingBuilder) }))
                .mockImplementationOnce(() => ({ select: vi.fn(() => holdRecordBuilder) })),
            rpc: vi.fn().mockResolvedValue({ data: "hold-1", error: null }),
        };

        vi.mocked(requireAuthenticatedUser).mockResolvedValue({
            ok: true,
            user: { id: "user-1" } as any,
            accessToken: "token",
        });
        vi.mocked(assertRateLimit).mockResolvedValue({ ok: true } as any);
        vi.mocked(requireSupabaseService).mockReturnValue({
            ok: true,
            client: withClosedList(serviceClient, closedRead) as any,
        });

        return serviceClient;
    }

    function holdRequest() {
        return new NextRequest("http://localhost/api/bookings/hold", {
            method: "POST",
            body: JSON.stringify({ workshopId: "workshop-1", guests: 2 }),
        });
    }

    /** The admin "Bookings closed" switch: no new hold (nor re-hold) starts. */
    it("refuses a hold with BOOKINGS_CLOSED when the admin closed the workshop", async () => {
        const serviceClient = closedListFixture({
            data: { setting_value: ["other-workshop", "workshop-1"] },
            error: null,
        });

        const response = await POST(holdRequest());
        const body = await response.json();

        expect(response.status).toBe(409);
        expect(body.code).toBe("BOOKINGS_CLOSED");
        expect(body.message).toBe("Bookings for this workshop are closed.");
        expect(serviceClient.rpc).not.toHaveBeenCalled();
    });

    it("refuses a new hold when the closed-list read outlives its deadline", async () => {
        // Only the timers are faked: the request body is still read for real.
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        try {
            // A read that never answers, as a database too slow to matter.
            const serviceClient = closedListFixture(new Promise(() => {}) as never);

            let settled = false;
            const pending = POST(holdRequest()).finally(() => {
                settled = true;
            });
            for (let step = 0; step < 40 && !settled; step += 1) {
                await vi.advanceTimersByTimeAsync(500);
            }
            const response = await pending;

            expect(settled).toBe(true);
            expect(response.status).toBe(503);
            expect((await response.json()).code).toBe("BOOKINGS_STATUS_UNAVAILABLE");
            expect(serviceClient.rpc).not.toHaveBeenCalled();
        } finally {
            vi.useRealTimers();
        }
    });

    it.each([
        { name: "a failed read", closedRead: { data: null, error: { message: "boom" } } },
        { name: "a malformed setting", closedRead: { data: { setting_value: "{" }, error: null } },
    ])("refuses a new hold on $name", async ({ closedRead }) => {
        const serviceClient = closedListFixture(closedRead);

        const response = await POST(holdRequest());

        expect(response.status).toBe(503);
        expect((await response.json()).code).toBe("BOOKINGS_STATUS_UNAVAILABLE");
        expect(serviceClient.rpc).not.toHaveBeenCalled();
    });

    it("keeps bookings open if only another workshop is closed", async () => {
        const serviceClient = closedListFixture({
            data: { setting_value: ["other-workshop"] },
            error: null,
        });
        const response = await POST(holdRequest());
        expect(response.status).toBe(200);
        expect(serviceClient.rpc).toHaveBeenCalledWith(
            "create_booking_hold",
            expect.objectContaining({ p_workshop_id: "workshop-1" })
        );
    });
    describe("price options", () => {
        const options = [
            { id: "sugar", label: "With sugar", price: 1200 },
            { id: "nosugar", label: "Without sugar", price: 1000 },
        ];

        function optionsFixture() {
            const workshopTimingBuilder = createQueryBuilder({
                data: { id: "workshop-1", date: "2099-05-10", time: "11:00" },
                error: null,
            });
            const holdRecordBuilder = createQueryBuilder({
                data: { id: "hold-1", guests: 3, expires_at: "2099-05-10T12:15:00.000Z" },
                error: null,
            });
            const countsUpdate = vi.fn(() => createUpdateBuilder());
            const serviceClient = {
                from: vi
                    .fn()
                    .mockImplementationOnce(() => ({ select: vi.fn(() => workshopTimingBuilder) }))
                    .mockImplementationOnce(() => ({ update: countsUpdate }))
                    .mockImplementationOnce(() => ({ select: vi.fn(() => holdRecordBuilder) })),
                rpc: vi.fn().mockResolvedValue({ data: "hold-1", error: null }),
            };
            vi.mocked(requireAuthenticatedUser).mockResolvedValue({
                ok: true,
                user: { id: "user-1" } as any,
                accessToken: "token",
            });
            vi.mocked(assertRateLimit).mockResolvedValue({ ok: true } as any);
            vi.mocked(requireSupabaseService).mockReturnValue({
                ok: true,
                client: withClosedList(serviceClient, undefined, {
                    data: { price_options: options },
                    error: null,
                }) as any,
            });
            return { serviceClient, countsUpdate };
        }

        function request(body: Record<string, unknown>) {
            return new NextRequest("http://localhost/api/bookings/hold", {
                method: "POST",
                body: JSON.stringify({ workshopId: "workshop-1", ...body }),
            });
        }

        it("refuses a hold without a choice for every seat, before any seat is held", async () => {
            for (const body of [
                { guests: 3 },
                { guests: 3, priceOptionCounts: { sugar: 2 } },
                { guests: 3, priceOptionCounts: { sugar: 2, gone: 1 } },
            ]) {
                const { serviceClient } = optionsFixture();
                const response = await POST(request(body));
                const json = await response.json();
                expect(response.status).toBe(409);
                expect(String(json.details?.code ?? json.code)).toMatch(/^PRICE_OPTION_/);
                expect(serviceClient.rpc).not.toHaveBeenCalled();
            }
        });

        it("stores the choice on the hold and returns it", async () => {
            const { serviceClient, countsUpdate } = optionsFixture();
            const response = await POST(
                request({ guests: 3, priceOptionCounts: { sugar: 2, nosugar: 1 } })
            );
            const json = await response.json();

            expect(response.status).toBe(200);
            expect(serviceClient.rpc).toHaveBeenCalledWith(
                "create_booking_hold",
                expect.objectContaining({ p_guests: 3 })
            );
            expect(countsUpdate).toHaveBeenCalledWith({
                price_option_counts: { sugar: 2, nosugar: 1 },
            });
            expect(json.hold.price_option_counts).toEqual({ sugar: 2, nosugar: 1 });
            expect(json.priceOptions).toEqual(options);
        });

        it("ignores a choice for a workshop without options", async () => {
            const serviceClient = closedListFixture({ data: null, error: null });
            const response = await POST(
                new NextRequest("http://localhost/api/bookings/hold", {
                    method: "POST",
                    body: JSON.stringify({
                        workshopId: "workshop-1",
                        guests: 2,
                        priceOptionCounts: { sugar: 2 },
                    }),
                })
            );
            const json = await response.json();
            expect(response.status).toBe(200);
            expect(json.hold.price_option_counts).toBeNull();
            expect(serviceClient.rpc).toHaveBeenCalled();
        });
    });
});
