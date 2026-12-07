import type { NextRequest } from "next/server";
import { NextResponse } from "next/server";
import { revalidatePath } from "next/cache";
import { handleApiError, parseBody } from "@/lib/api-route";
import { requireSupabaseService } from "@/lib/api-helpers";
import { jsonError, requireAdminUser } from "@/lib/api-auth";
import { assertRateLimit, getRateLimitKey } from "@/lib/rate-limit";
import { adminWorkshopCreateSchema } from "@/lib/validators";
import {
    buildWorkshopInsertPayloads,
    mapWorkshopRowToWorkshop,
    sortWorkshopsBySession,
} from "@/lib/workshop-utils";
import { syncWorkshopLibrary } from "@/lib/workshop-library";
import {
    isMissingColumnError,
    isMissingPriceOptionsColumnError,
    PRICE_OPTIONS_MIGRATION_MESSAGE,
    withoutNewColumns,
} from "@/lib/workshop-approval-compat";
import { mirrorImageFields } from "@/lib/image-mirror";
import { readClosedWorkshopIds } from "@/lib/workshop-availability-server";

// Pasted image links are copied into storage on save (see lib/image-mirror).
export const maxDuration = 60;

export async function GET(request: NextRequest) {
    const auth = await requireAdminUser(request);
    if (!auth.ok) {
        return auth.response;
    }

    const service = requireSupabaseService();
    if (!service.ok) return service.response;
    const serviceClient = service.client;

    try {
        // The "Bookings closed" ids ride along, read fresh (never the cached settings), so the
        // admin list shows each workshop's switch as it really is. A failed read is reported
        // (closedWorkshopIdsOk: false) instead of looking like "nothing closed".
        const [{ data, error }, closed] = await Promise.all([
            serviceClient
                .from("workshops")
                .select("*")
                .order("created_at", { ascending: false })
                .limit(100),
            readClosedWorkshopIds(serviceClient),
        ]);

        if (error) {
            throw error;
        }

        return NextResponse.json({
            data: (data || []).map((row) => mapWorkshopRowToWorkshop(row)),
            closedWorkshopIds: [...closed.ids],
            closedWorkshopIdsOk: closed.ok,
        });
    } catch (error) {
        return handleApiError("Failed to load admin workshops.", error);
    }
}

export async function POST(request: NextRequest) {
    const auth = await requireAdminUser(request);
    if (!auth.ok) {
        return auth.response;
    }

    const rateLimitResult = await assertRateLimit({
        key: getRateLimitKey(request, "admin-workshops-write", auth.user.id),
        limit: 30,
        windowMs: 60_000,
        message: "Too many workshop management actions. Please wait and try again.",
    });
    if (!rateLimitResult.ok) {
        return rateLimitResult.response;
    }

    const service = requireSupabaseService();
    if (!service.ok) return service.response;
    const serviceClient = service.client;

    const parsed = await parseBody(
        request,
        adminWorkshopCreateSchema,
        "Invalid JSON payload.",
        "Workshop form validation failed."
    );
    if (!parsed.ok) {
        return parsed.response;
    }

    try {
        // Pasted Drive/Photos/Unsplash links are copied into our storage at full resolution.
        await mirrorImageFields(parsed.data, ["coverImage", "galleryImages", "locationImages"]);
        // One row per session, inserted in a single statement so the batch is all-or-nothing.
        const payloads = buildWorkshopInsertPayloads(parsed.data, auth.user.id);
        let { data, error } = await serviceClient.from("workshops").insert(payloads).select("*");

        if (error && isMissingColumnError(error)) {
            ({ data, error } = await serviceClient
                .from("workshops")
                .insert(payloads.map((payload) => withoutNewColumns(payload)))
                .select("*"));
        }

        if (error && isMissingPriceOptionsColumnError(error)) {
            return jsonError(PRICE_OPTIONS_MIGRATION_MESSAGE, 409, {
                code: "PRICE_OPTIONS_MIGRATION_PENDING",
            });
        }

        if (error) {
            return jsonError(
                "Unable to create workshop. Confirm the Supabase migration was applied.",
                500,
                error.message
            );
        }
        if (!data || data.length === 0) {
            return jsonError("Unable to create workshop. No workshop was returned.", 500);
        }

        const workshops = sortWorkshopsBySession(data.map((row) => mapWorkshopRowToWorkshop(row)));

        // Store the host and workshop once and link these sessions to them (never fails the request).
        await syncWorkshopLibrary(serviceClient, payloads, auth.user.id);

        revalidatePath("/admin/workshops");
        for (const workshop of workshops) {
            revalidatePath(`/workshop/${workshop.id}`);
        }
        // Public listing surfaces that actually exist in this app.
        revalidatePath("/explore");
        revalidatePath("/");

        return NextResponse.json(
            {
                workshop: workshops[0],
                workshops,
                ids: workshops.map((workshop) => workshop.id),
            },
            { status: 201 }
        );
    } catch (error) {
        return handleApiError("Failed to publish workshop.", error);
    }
}
