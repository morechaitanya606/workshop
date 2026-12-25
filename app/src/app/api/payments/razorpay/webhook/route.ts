import { NextResponse } from "next/server";
import * as Sentry from "@sentry/nextjs";
import { createHash } from "crypto";
import { requireSupabaseService } from "@/lib/api-helpers";
import { jsonError } from "@/lib/api-auth";
import { getRequestId } from "@/lib/api-route";
import {
    claimIdempotencyLease,
    markIdempotencyKeyProcessed,
    releaseIdempotencyKey,
} from "@/lib/idempotency";
import { revalidatePath } from "next/cache";
import {
    getRazorpayServerClient,
    verifyRazorpayWebhookSignature,
    withRazorpayTimeout,
} from "@/lib/razorpay-server";
import { sendPaymentNotification } from "@/lib/payment-notifications";
import { callUntypedRpc } from "@/lib/payments-rpc";
import { readBookingPriceOptions } from "@/lib/price-options";
import type { SupabaseServerClient } from "@/lib/supabase-server";

const WEBHOOK_IDEMPOTENCY_SCOPE = "razorpay-webhook";

/**
 * How long one delivery may hold an event before a retry is allowed to take it over.
 *
 * The claim used to be permanent and written BEFORE the work, so a lambda killed mid-event
 * burned the event: Razorpay's retry hit the key and was ACKed as a duplicate. Vercel caps
 * the function well inside this window, so a lease that old belongs to a dead invocation.
 */
const WEBHOOK_LEASE_MS = 5 * 60 * 1000;

type RazorpayWebhookPayload = {
    event?: string;
    payload?: {
        payment?: {
            entity?: {
                id?: string;
                /** The Razorpay order this payment paid; its notes hold checkout's quote. */
                order_id?: string;
                /** Paise. Present on payment.* events. */
                amount?: number;
                /** Paise already refunded against this payment. */
                amount_refunded?: number;
                /** Unix seconds. Used to stop retrying a capture whose booking never came. */
                created_at?: number;
            };
        };
        refund?: {
            entity?: {
                id?: string;
                payment_id?: string;
                /** Paise refunded by THIS refund event. */
                amount?: number;
            };
        };
    };
};

type BookingNotificationRow = {
    id: string;
    user_id: string;
    workshop_id: string;
    guests: number;
    subtotal: number;
    total: number;
    status: "confirmed" | "cancelled" | "refunded";
    payment_intent_id: string | null;
    first_name: string;
    last_name: string;
    email: string;
    phone: string | null;
    created_at: string;
    workshop: {
        id: string;
        title: string;
        date: string;
        time: string;
        location: string;
        city: string;
        host_id: string | null;
    } | null;
    /**
     * The workshop's current price per seat, for the host's payout. Kept off `workshop`, which
     * is sent with every notification as it was before.
     */
    workshop_price: number | null;
    /**
     * For a booking with price options: the sum of price x guests over its snapshot
     * (bookings.price_options). The payout fallback uses it instead of price x seats.
     */
    options_list_subtotal?: number | null;
};

const HOST_PLATFORM_FEE_PERCENT = 0.1;

/** Largest list subtotal an order note may claim (rupees); anything else is ignored. */
const MAX_NOTED_SUBTOTAL = 100_000_000;

/**
 * The quote checkout wrote into the Razorpay order notes at order creation (server-side only,
 * so it can be trusted), or null when the order predates it or a note is not sane.
 */
type OrderQuoteSnapshot = {
    workshopId: string | null;
    listSubtotal: number;
    subtotal: number;
};

function notedRupees(value: unknown): number | null {
    if (value === undefined || value === null || String(value).trim() === "") return null;
    const parsed = Number(value);
    return Number.isInteger(parsed) && parsed >= 0 && parsed <= MAX_NOTED_SUBTOTAL ? parsed : null;
}

function parseOrderQuoteSnapshot(notes: unknown): OrderQuoteSnapshot | null {
    if (!notes || typeof notes !== "object" || Array.isArray(notes)) return null;
    const record = notes as Record<string, unknown>;
    const listSubtotal = notedRupees(record.listSubtotal);
    const subtotal = notedRupees(record.subtotal);
    if (listSubtotal === null || subtotal === null || listSubtotal < subtotal) return null;
    return {
        workshopId: typeof record.workshopId === "string" ? record.workshopId : null,
        listSubtotal,
        subtotal,
    };
}

/**
 * The order's quote snapshot, fetched from Razorpay. The payment entity's own notes are not
 * used: they can be set by the browser at checkout. Best effort: any failure answers null and
 * the payout falls back to the workshop's current price.
 */
async function loadOrderQuoteSnapshot(orderId: unknown): Promise<OrderQuoteSnapshot | null> {
    if (typeof orderId !== "string" || !orderId.trim()) return null;
    try {
        const order = await withRazorpayTimeout(() =>
            getRazorpayServerClient().orders.fetch(orderId.trim())
        );
        return parseOrderQuoteSnapshot((order as { notes?: unknown } | null)?.notes);
    } catch (error) {
        Sentry.captureException(error, {
            level: "warning",
            tags: {
                layer: "payments",
                provider: "razorpay",
                route: "razorpay_webhook",
                action: "order_quote_snapshot",
            },
            extra: { orderId },
        });
        return null;
    }
}

/**
 * What the host is paid on, in rupees: the LIST subtotal (price x seats), because the platform
 * funds every discount (Early Bird, offers, coupons). The order's snapshot when it describes
 * this booking (same workshop, same charged subtotal), else the workshop's price x the
 * booking's seats. Never below what the customer actually paid for the seats (booking.subtotal),
 * and never including the platform's service fee.
 */
function hostGrossFor(booking: BookingNotificationRow, snapshot: OrderQuoteSnapshot | null) {
    const paidSubtotal = Math.max(0, Number(booking.subtotal ?? 0) || 0);

    let listSubtotal: number | null = null;
    if (
        snapshot &&
        snapshot.subtotal === paidSubtotal &&
        (!snapshot.workshopId || snapshot.workshopId === booking.workshop_id)
    ) {
        listSubtotal = snapshot.listSubtotal;
    } else if (
        booking.options_list_subtotal !== null &&
        booking.options_list_subtotal !== undefined
    ) {
        listSubtotal = booking.options_list_subtotal;
    } else if (booking.workshop_price !== null) {
        listSubtotal =
            booking.workshop_price * Math.max(0, Math.trunc(Number(booking.guests) || 0));
    }

    return Math.max(paidSubtotal, listSubtotal ?? 0);
}

/**
 * Statuses a late-arriving `payment.captured` or `payment.failed` must never overwrite.
 *
 * Razorpay does not guarantee ordering and retries a failed delivery for up to 24 hours,
 * so a delayed capture can land after a refund. Writing the status unconditionally
 * resurrected refunded bookings whose seats had already gone back into inventory, then
 * re-credited the host and re-sent the confirmation email.
 */
const TERMINAL_BOOKING_STATUSES = ["refunded", "cancelled"] as const;
const TERMINAL_BOOKING_STATUS_FILTER = `(${TERMINAL_BOOKING_STATUSES.join(",")})`;

/**
 * How long a `payment.captured` may go without a booking row before we stop asking Razorpay
 * to redeliver it.
 *
 * Checkout captures and THEN inserts the booking, so a capture webhook routinely overtakes
 * its own booking by a few hundred milliseconds; that window deserves a retry. But a capture
 * that checkout compensated (refunded) has no booking and never will, and answering those
 * with 503 would burn Razorpay's full 24h retry schedule on an event nothing can act on.
 * Seat holds live 8 minutes and re-holds are capped at 30 in total, so nothing legitimate is
 * still mid-checkout after 30.
 */
const CAPTURE_WITHOUT_BOOKING_RETRY_WINDOW_MS = 30 * 60 * 1000;

function isWithinCaptureRetryWindow(paymentCreatedAtSeconds: unknown) {
    // The payload is JSON.parse output; the `created_at?: number` annotation is compile-time
    // only. Number.isFinite does not coerce, so Razorpay quoting the value would reject a
    // perfectly good timestamp and pin every delivery into the retry branch for the full 24h
    // schedule. Coerce before testing.
    const seconds = Number(paymentCreatedAtSeconds);

    if (!Number.isFinite(seconds) || seconds <= 0) {
        // No timestamp to reason about: prefer the retry, since dropping a capture silently
        // is what costs the host their payout.
        return true;
    }

    return Date.now() - seconds * 1000 < CAPTURE_WITHOUT_BOOKING_RETRY_WINDOW_MS;
}

function roundCurrency(value: number) {
    return Math.round(value * 100) / 100;
}

async function upsertHostEarningsForBookings(
    serviceClient: SupabaseServerClient,
    bookings: BookingNotificationRow[],
    orderId: unknown
) {
    const credited = bookings.filter((booking) => booking.workshop?.host_id);
    // One payment buys one booking, so the order's snapshot can only describe a single row.
    const snapshot = credited.length === 1 ? await loadOrderQuoteSnapshot(orderId) : null;

    for (const booking of credited) {
        if (!booking.workshop?.host_id) {
            continue;
        }

        // The host's share is workshop revenue only, never the platform service fee, and it is
        // the list price: the platform pays for discounts (hostGrossFor).
        const hostGross = hostGrossFor(booking, snapshot);
        const feeDeducted = roundCurrency(hostGross * HOST_PLATFORM_FEE_PERCENT);
        const netAmount = roundCurrency(Math.max(0, hostGross - feeDeducted));

        // Insert-if-absent, NEVER overwrite. An upsert re-wrote amount/fee/status on every
        // redelivery, so a late or replayed `payment.captured` flipped a row that had already
        // been paid out (or reversed by a refund) back to 'available' with a fresh amount --
        // paying the host a second time.
        const { error } = await serviceClient.from("host_earnings").upsert(
            {
                host_id: booking.workshop.host_id,
                booking_id: booking.id,
                amount: netAmount,
                fee_deducted: feeDeducted,
                status: "available",
            },
            { onConflict: "booking_id", ignoreDuplicates: true }
        );

        if (error) {
            Sentry.captureException(error, {
                tags: {
                    layer: "payments",
                    provider: "razorpay",
                    route: "razorpay_webhook",
                    action: "host_earnings_upsert",
                },
                extra: {
                    bookingId: booking.id,
                    hostId: booking.workshop.host_id,
                    grossAmount: hostGross,
                    feeDeducted,
                    netAmount,
                },
            });

            // Swallowing this meant the host was silently never credited and the claim was
            // then marked processed. Throw so the claim is released and Razorpay retries.
            throw error;
        }
    }
}

type RefundBookingRpcRow = {
    booking_id: string;
    workshop_id: string;
    guests: number;
    earning_was_paid: boolean;
};

/**
 * Persist a verified provider observation before acknowledging a webhook. Full refunds
 * use refund_booking (20261001110200) inside the same transaction: confirmed -> refunded,
 * reverse unpaid earnings and restore seats together. Partial refunds hold unpaid earnings
 * for review. Errors are thrown so the claim is released and Razorpay redelivers.
 */
async function recordPaymentObservation(
    serviceClient: SupabaseServerClient,
    paymentId: string,
    paymentPaise: number,
    refundedPaise: number,
    missingCapture: boolean,
    applyRefund: boolean
) {
    if (
        !Number.isSafeInteger(paymentPaise) ||
        paymentPaise <= 0 ||
        !Number.isSafeInteger(refundedPaise) ||
        refundedPaise < 0 ||
        refundedPaise > paymentPaise
    ) {
        throw new Error("Invalid provider payment or cumulative refund amount.");
    }
    const { data, error } = await callUntypedRpc<RefundBookingRpcRow[]>(
        serviceClient,
        "record_payment_reconciliation",
        {
            p_payment_id: paymentId,
            p_payment_paise: paymentPaise,
            p_refunded_paise: refundedPaise,
            p_missing_capture: missingCapture,
            p_apply_refund: applyRefund,
        }
    );

    if (error) {
        throw error;
    }

    const rows = Array.isArray(data) ? data : [];

    for (const row of rows) {
        if (row.earning_was_paid) {
            // Rows already paid out are left intact and reported: that is a clawback for a
            // human, and zeroing a paid row would hide it.
            Sentry.captureMessage(
                "Refund on an already paid-out host earning; manual clawback required.",
                {
                    level: "error",
                    tags: { layer: "payments", subsystem: "host_earnings_reversal" },
                    extra: { bookingId: row.booking_id, paymentId },
                }
            );
        }

        revalidatePath(`/workshop/${row.workshop_id}`);
    }

    if (rows.length > 0) {
        revalidatePath("/explore");
    }

    return rows;
}

/**
 * Whether a `refund.processed` event refunded the payment IN FULL.
 *
 * The event usually carries the payment entity, but not always. A missing amount used to fall
 * back to "any positive refund is a full refund" -- so a small partial refund marked the whole
 * booking refunded, returned its seats and clawed back the host. When the event cannot prove
 * the answer, ask Razorpay; when Razorpay cannot either, assume partial: leaving a booking
 * intact is recoverable, destroying it is not.
 */
async function isFullRefundEvent(event: RazorpayWebhookPayload, paymentId: string) {
    const eventPayment = event.payload?.payment?.entity;
    if (eventPayment?.id && eventPayment.id !== paymentId) {
        throw new Error("Refund event payment ID mismatch.");
    }
    const refundedPaise = Number(event.payload?.refund?.entity?.amount ?? 0);

    let paymentPaise = Number(eventPayment?.amount ?? 0);
    let totalRefundedPaise =
        eventPayment?.amount_refunded === undefined || eventPayment?.amount_refunded === null
            ? Number.NaN
            : Number(eventPayment.amount_refunded);
    let paymentStatus = "";

    if (!(paymentPaise > 0) || !Number.isFinite(totalRefundedPaise)) {
        const payment = await withRazorpayTimeout(() =>
            getRazorpayServerClient().payments.fetch(paymentId)
        );
        paymentPaise = Number(payment?.amount ?? 0);
        totalRefundedPaise = Number(payment?.amount_refunded ?? Number.NaN);
        paymentStatus = String(payment?.status || "").toLowerCase();
    }

    const isFull =
        paymentStatus === "refunded" || (paymentPaise > 0 && totalRefundedPaise >= paymentPaise);

    if (isFull && paymentStatus === "refunded") totalRefundedPaise = paymentPaise;
    return { isFull, refundedPaise, paymentPaise, totalRefundedPaise };
}

/**
 * Throws on a query failure rather than reporting an empty result.
 *
 * supabase-js returns errors in `error` instead of throwing, so dropping it made a degraded
 * PostgREST indistinguishable from "this payment has no booking" -- and the capture branch
 * now makes a decision on exactly that distinction. Swallowed there, it would ACK a capture
 * whose booking existed all along and burn the idempotency key for good.
 */
async function loadBookingsByPaymentId(
    serviceClient: SupabaseServerClient,
    paymentIntentId: string
) {
    const { data: bookingRows, error: bookingRowsError } = await serviceClient
        .from("bookings")
        .select(
            `
            id,
            user_id,
            workshop_id,
            guests,
            subtotal,
            total,
            status,
            payment_intent_id,
            first_name,
            last_name,
            email,
            phone,
            created_at
        `
        )
        .eq("payment_intent_id", paymentIntentId);

    const rows = (bookingRows || []) as Array<{
        id: string;
        user_id: string;
        workshop_id: string;
        guests: number;
        subtotal: number;
        total: number;
        status: "confirmed" | "cancelled" | "refunded";
        payment_intent_id: string | null;
        first_name: string;
        last_name: string;
        email: string;
        phone: string | null;
        created_at: string;
    }>;

    if (bookingRowsError) {
        throw bookingRowsError;
    }

    if (!rows.length) {
        return [] as BookingNotificationRow[];
    }

    const workshopIds = Array.from(new Set(rows.map((row) => row.workshop_id).filter(Boolean)));
    const { data: workshopRows, error: workshopRowsError } = await serviceClient
        .from("workshops")
        .select("id, title, date, time, location, city, host_id, price")
        .in("id", workshopIds);

    // Without the workshop row there is no host_id, and the host's credit would be skipped
    // silently while the event was marked processed.
    if (workshopRowsError) {
        throw workshopRowsError;
    }

    const workshopById = new Map(
        (workshopRows || []).map((workshop) => [
            workshop.id,
            {
                id: workshop.id,
                title: workshop.title,
                date: workshop.date,
                time: workshop.time,
                location: workshop.location,
                city: workshop.city,
                host_id: workshop.host_id,
            },
        ])
    );

    const priceById = new Map(
        (workshopRows || []).map((workshop) => {
            const price = Number(workshop.price);
            return [workshop.id, Number.isFinite(price) && price >= 0 ? price : null] as const;
        })
    );

    // A booking with price options: its list subtotal is in its own snapshot, not price x seats
    // (price is the LOWEST option). Separate and best effort, so a database without the
    // price-options column (or any read failure) still processes the payment as before.
    const optionsSubtotalById = new Map<string, number>();
    try {
        const { data: optionRows, error: optionRowsError } = await serviceClient
            .from("bookings")
            .select("id, price_options")
            .in(
                "id",
                rows.map((row) => row.id)
            );
        if (!optionRowsError) {
            for (const optionRow of optionRows ?? []) {
                const lines = readBookingPriceOptions(
                    (optionRow as { price_options?: unknown }).price_options
                );
                if (lines.length > 0) {
                    optionsSubtotalById.set(
                        optionRow.id,
                        lines.reduce((sum, line) => sum + line.amount, 0)
                    );
                }
            }
        }
    } catch {
        // Falls back to price x seats.
    }

    return rows.map((row) => ({
        ...row,
        workshop: workshopById.get(row.workshop_id) || null,
        workshop_price: priceById.get(row.workshop_id) ?? null,
        options_list_subtotal: optionsSubtotalById.get(row.id) ?? null,
    })) as BookingNotificationRow[];
}

async function notifyBookingStatusTransitions(
    eventName: "booking.confirmed" | "booking.refunded",
    bookings: BookingNotificationRow[],
    paymentIntentId: string,
    webhookEvent: string | undefined
) {
    if (!bookings.length) return;

    await Promise.all(
        bookings.map((booking) =>
            sendPaymentNotification({
                event: eventName,
                source: "razorpay_webhook",
                idempotencyKey: `${eventName.replace(".", "-")}:${booking.id}`,
                data: {
                    booking: {
                        id: booking.id,
                        userId: booking.user_id,
                        status: booking.status,
                        guests: booking.guests,
                        total: booking.total,
                        paymentIntentId: booking.payment_intent_id,
                        createdAt: booking.created_at,
                        customer: {
                            firstName: booking.first_name,
                            lastName: booking.last_name,
                            email: booking.email,
                            phone: booking.phone,
                        },
                        workshop: booking.workshop || null,
                    },
                    context: {
                        webhookEvent: webhookEvent || null,
                        paymentIntentId,
                    },
                },
            })
        )
    );
}

function buildWebhookIdempotencyKey(
    payload: RazorpayWebhookPayload,
    rawBody: string,
    explicitEventId: string | null
) {
    if (explicitEventId) return explicitEventId;

    const paymentId = payload.payload?.payment?.entity?.id;
    const refundId = payload.payload?.refund?.entity?.id;
    // Multiple refund events may apply to one payment. Prefer the refund's own ID;
    // if absent, hash the full signed payload instead of treating the payment as the refund.
    if (payload.event?.startsWith("refund.")) {
        if (refundId) return `${payload.event}:${refundId}`;
    } else if (payload.event && paymentId) {
        return `${payload.event}:${paymentId}`;
    }

    const hash = createHash("sha256").update(rawBody).digest("hex");
    return `${payload.event || "unknown"}:${hash}`;
}

export async function POST(request: Request) {
    // Same reason as checkout: a payment that goes wrong has to be traceable from one id
    // across the Vercel log line, the Sentry event and Razorpay's own event id.
    Sentry.setTag("request_id", getRequestId(request));

    const signature = request.headers.get("x-razorpay-signature");
    if (!signature) {
        return jsonError("Missing Razorpay webhook signature header.", 400);
    }

    const rawBody = await request.text();

    try {
        const isValid = verifyRazorpayWebhookSignature({ rawBody, signature });
        if (!isValid) {
            return jsonError("Invalid Razorpay webhook signature.", 400);
        }
    } catch (error) {
        return jsonError("Webhook secret is not configured.", 500, String(error));
    }

    let event: RazorpayWebhookPayload;
    try {
        event = JSON.parse(rawBody) as RazorpayWebhookPayload;
    } catch {
        return jsonError("Invalid JSON webhook payload.", 400);
    }

    const webhookEventId = request.headers.get("x-razorpay-event-id");
    const idempotencyKey = buildWebhookIdempotencyKey(event, rawBody, webhookEventId);

    let claim: Awaited<ReturnType<typeof claimIdempotencyLease>>;
    try {
        claim = await claimIdempotencyLease(WEBHOOK_IDEMPOTENCY_SCOPE, idempotencyKey, {
            leaseMs: WEBHOOK_LEASE_MS,
            ttlMs: 24 * 60 * 60 * 1000,
        });
    } catch (error) {
        // The durable dedup store is unreachable. Processing now risks double-crediting a
        // payment, so decline and let Razorpay retry.
        Sentry.captureException(error, {
            tags: { layer: "payments", provider: "razorpay", subsystem: "idempotency" },
            extra: { event: event.event || null },
        });
        return jsonError("Idempotency store unavailable; retry later.", 503);
    }

    if (claim === "duplicate") {
        return NextResponse.json({ received: true, duplicate: true });
    }

    if (claim === "in_progress") {
        // Another delivery of this event holds an unexpired lease. ACKing would drop the
        // event if that invocation then dies; a 503 makes Razorpay come back, and by then
        // the holder has either finished (duplicate) or its lease has expired (takeover).
        return jsonError("Event is already being processed; retry later.", 503);
    }

    const service = requireSupabaseService();
    if (!service.ok) {
        // The key is already claimed, so ACKing here would burn the event permanently: the
        // retry short-circuits as a duplicate and the capture is never recorded. Give it back
        // and let Razorpay redeliver once the service role is configured again.
        await releaseIdempotencyKey(WEBHOOK_IDEMPOTENCY_SCOPE, idempotencyKey);
        return service.response;
    }

    try {
        const serviceClient = service.client;

        const paymentId = event.payload?.payment?.entity?.id;
        const refundPaymentId = event.payload?.refund?.entity?.payment_id;

        if (event.event === "payment.captured" && paymentId) {
            const { error: confirmError } = await serviceClient
                .from("bookings")
                .update({ status: "confirmed" })
                .eq("payment_intent_id", paymentId)
                .not("status", "in", TERMINAL_BOOKING_STATUS_FILTER);

            if (confirmError) {
                throw confirmError;
            }

            let confirmedBookings = await loadBookingsByPaymentId(serviceClient, paymentId);

            // Checkout captures before it inserts, so this event can legitimately arrive
            // before the booking exists. Claiming the idempotency key and ACKing anyway
            // meant the retry was discarded as a duplicate and the row that eventually
            // appeared never got its host_earnings credit or confirmation email -- the
            // host stayed permanently short-paid and the customer never got their mail.
            if (!confirmedBookings.length) {
                const paymentCreatedAt = event.payload?.payment?.entity?.created_at;

                if (isWithinCaptureRetryWindow(paymentCreatedAt)) {
                    await releaseIdempotencyKey("razorpay-webhook", idempotencyKey);
                    return jsonError("Booking not persisted yet; retry later.", 503);
                }

                const payment = await withRazorpayTimeout(() =>
                    getRazorpayServerClient().payments.fetch(paymentId)
                );
                if (payment.id !== paymentId) throw new Error("Provider payment ID mismatch.");
                const providerStatus = String(payment.status || "").toLowerCase();
                if (providerStatus !== "captured" && providerStatus !== "refunded") {
                    throw new Error("Capture reconciliation: provider status not final.");
                }
                const paymentPaise = Number(payment.amount);
                const refundedPaise =
                    providerStatus === "refunded"
                        ? paymentPaise
                        : Number(payment.amount_refunded ?? Number.NaN);
                // Never automatically issue money movement on the webhook: checkout may
                // have completed concurrently. Persist the verified amount before ACK.
                await recordPaymentObservation(
                    serviceClient,
                    paymentId,
                    paymentPaise,
                    refundedPaise,
                    true,
                    true
                );

                Sentry.captureMessage(
                    "Razorpay payment.captured has no booking after the retry window; reconciliation recorded.",
                    {
                        level: refundedPaise === paymentPaise ? "info" : "error",
                        tags: {
                            layer: "payments",
                            provider: "razorpay",
                            route: "razorpay_webhook",
                            action: "capture_without_booking",
                        },
                        extra: { paymentId, paymentCreatedAt: paymentCreatedAt ?? null },
                    }
                );

                // The durable reconciliation row now survives webhook retry expiry.
                // Release the event claim so an operator can replay after investigation.
                confirmedBookings = await loadBookingsByPaymentId(serviceClient, paymentId);
                if (!confirmedBookings.length) {
                    await releaseIdempotencyKey("razorpay-webhook", idempotencyKey);
                    return NextResponse.json({ received: true, bookingMissing: true });
                }
            }

            const freshlyConfirmedBookings = confirmedBookings.filter(
                (booking) => booking.status === "confirmed"
            );

            // Credit first: it is the one step here whose loss costs the host money, and it
            // now throws (and so retries) instead of being swallowed.
            await upsertHostEarningsForBookings(
                serviceClient,
                freshlyConfirmedBookings,
                event.payload?.payment?.entity?.order_id
            );

            await notifyBookingStatusTransitions(
                "booking.confirmed",
                freshlyConfirmedBookings,
                paymentId,
                event.event
            );

            const { sendBookingConfirmation } = await import("@/lib/email");
            await Promise.all(
                freshlyConfirmedBookings.map((booking) =>
                    sendBookingConfirmation(booking.id).catch((error) => {
                        Sentry.captureException(error, {
                            tags: {
                                layer: "payments",
                                provider: "razorpay",
                                route: "razorpay_webhook",
                                action: "booking_confirmation_email",
                            },
                            extra: {
                                bookingId: booking.id,
                            },
                        });
                    })
                )
            );
        }

        if (event.event === "payment.failed" && paymentId) {
            // A booking row only ever exists because checkout captured the payment and
            // confirm_booking_from_hold inserted it as `confirmed`; there is no pending
            // row for a failure to clean up. Razorpay neither orders nor deduplicates its
            // retries, so a `payment.failed` for an earlier attempt on the same payment id
            // could arrive AFTER the capture that succeeded. Excluding only refunded and
            // cancelled let that event flip a paid, seated booking to `cancelled` --
            // without returning the seat, reversing the host's credit or refunding anyone.
            //
            // Scoped to `pending` so it stays a no-op today and does the right thing on its
            // own if a pre-capture booking status is ever introduced.
            const { error: failedError } = await serviceClient
                .from("bookings")
                .update({ status: "cancelled" })
                .eq("payment_intent_id", paymentId)
                .eq("status", "pending");

            if (failedError) {
                throw failedError;
            }
        }

        if (event.event === "refund.processed" && refundPaymentId) {
            // A PARTIAL refund must not mark the whole booking refunded. Razorpay reports
            // the amount refunded by this event and the running total on the payment;
            // only a full refund changes booking status and returns seats. When the event
            // does not carry those figures, Razorpay is asked rather than guessed at.
            const { isFull, refundedPaise, paymentPaise, totalRefundedPaise } =
                await isFullRefundEvent(event, refundPaymentId);

            if (refundedPaise > 0 && totalRefundedPaise < refundedPaise) {
                throw new Error("Provider has not confirmed the cumulative refund yet.");
            }
            await recordPaymentObservation(
                serviceClient,
                refundPaymentId,
                paymentPaise,
                totalRefundedPaise,
                false,
                true
            );

            if (!isFull) {
                Sentry.captureMessage(
                    "Partial Razorpay refund recorded; unpaid earnings held for review.",
                    {
                        level: "info",
                        tags: { layer: "payments", provider: "razorpay" },
                        extra: {
                            refundPaymentId,
                            refundedPaise,
                            paymentPaise,
                            totalRefundedPaise,
                        },
                    }
                );
            } else {
                // Status flip, host-credit reversal and seat restore are ONE transaction in
                // the database; it throws on any failure so the event is retried whole.
                const refundedBookings = await loadBookingsByPaymentId(
                    serviceClient,
                    refundPaymentId
                );
                await notifyBookingStatusTransitions(
                    "booking.refunded",
                    refundedBookings.filter((booking) => booking.status === "refunded"),
                    refundPaymentId,
                    event.event
                );
            }
        }
    } catch (error) {
        Sentry.captureException(error, {
            tags: {
                layer: "payments",
                provider: "razorpay",
                route: "razorpay_webhook",
            },
            extra: {
                event: event.event || null,
                paymentId: event.payload?.payment?.entity?.id || null,
                refundPaymentId: event.payload?.refund?.entity?.payment_id || null,
            },
        });

        // The key was claimed before any work was done. Leaving it claimed after a failure
        // meant one transient error discarded the event forever: Razorpay's retry would
        // short-circuit as a duplicate. Release it and ask for the retry explicitly.
        await releaseIdempotencyKey(WEBHOOK_IDEMPOTENCY_SCOPE, idempotencyKey);
        return jsonError("Webhook processing failed; retry later.", 500);
    }

    // Only now does the claim become permanent. Until here it was a lease, so an invocation
    // that died mid-event leaves a claim a retry can take over rather than a burned event.
    await markIdempotencyKeyProcessed(WEBHOOK_IDEMPOTENCY_SCOPE, idempotencyKey);

    return NextResponse.json({ received: true });
}
