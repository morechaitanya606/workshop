import type { NextRequest } from "next/server";
import { NextResponse } from "next/server";
import * as Sentry from "@sentry/nextjs";
import { getRequestId, handleApiError, parseBody } from "@/lib/api-route";
import { bookingCheckoutSchema } from "@/lib/validators";
import { requireSupabaseService } from "@/lib/api-helpers";
import { requireAuthenticatedUser } from "@/lib/api-auth";
import { assertRateLimit, getRateLimitKey } from "@/lib/rate-limit";
import {
    getRazorpayKeyId,
    getRazorpayServerClient,
    isRazorpayConfigured,
    verifyRazorpayOrderSignature,
    withRazorpayTimeout,
} from "@/lib/razorpay-server";
import type { SupabaseServerClient } from "@/lib/supabase-server";
import { sendPaymentNotification } from "@/lib/payment-notifications";
import { BOOKING_CUTOFF_HOURS, isBookingClosedNow } from "@/lib/booking-time";
import {
    getWorkshopApprovalStatus,
    isMissingApprovalStatusColumnError,
    isMissingColumnError,
} from "@/lib/workshop-approval-compat";
import {
    encodePriceOptionCounts,
    hasPriceOptions,
    parsePriceOptionCounts,
    parsePriceOptions,
    priceOptionCountsProblem,
    type PriceOption,
    type PriceOptionCounts,
} from "@/lib/price-options";
import {
    computeQuote,
    couponFromRow,
    couponRejection,
    parseServiceFee,
    pickBestCoupon,
    type CouponRejection,
    type PricingCoupon,
    type PricingWorkshop,
    type Quote,
} from "@/lib/pricing";
import {
    offerSettingsFor,
    pricingCouponFromRow,
    publicOfferFromCoupon,
    type CouponOffersSetting,
} from "@/lib/offers";
import { autoOfferCoupons, loadOfferCoupons, type OfferCouponsResult } from "@/lib/offers-server";
import {
    BOOKINGS_CLOSED_CODE,
    BOOKINGS_CLOSED_MESSAGE,
    BOOKINGS_STATUS_UNAVAILABLE_CODE,
    BOOKINGS_STATUS_UNAVAILABLE_MESSAGE,
    isBookingClosed,
} from "@/lib/workshop-availability";
import { readClosedWorkshopIds } from "@/lib/workshop-availability-server";
import { formatCurrency } from "@/lib/utils";

// Removed hardcoded SERVICE_FEE
const PAYMENT_CURRENCY = "INR";
const PAYMENT_PROVIDER = "razorpay";

/** 409 code for a typed coupon code that no longer applies when the order is created. */
const COUPON_NO_LONGER_VALID_CODE = "COUPON_NO_LONGER_VALID";

/**
 * The settings reads on the order path must never hold a booking up. Past this deadline the
 * "Bookings closed" list counts as nothing closed (today's behaviour), while the offers read
 * counts as FAILED: the customer is asked to retry, never charged a price that skipped an offer.
 */
const SETTINGS_READ_DEADLINE_MS = 3000;

/** 503 code for an order whose price inputs (offers, service fee) could not be read. */
const PRICE_CHECK_FAILED_CODE = "PRICE_CHECK_FAILED";

const COUPON_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type HoldWithWorkshop = {
    id: string;
    workshop_id: string;
    user_id: string;
    guests: number;
    status: string;
    expires_at: string;
    workshop: {
        id: string;
        title: string;
        category?: string | null;
        price: number;
        seats_remaining: number;
        approval_status?: "pending" | "approved" | "rejected" | null;
        date?: string | null;
        time?: string | null;
        created_at?: string | null;
        early_bird_enabled?: boolean | null;
        early_bird_discount_type?: string | null;
        early_bird_discount_value?: number | null;
        early_bird_days_after_listing?: number | null;
    } | null;
};

function toPaise(amountInRupees: number) {
    return Math.round(amountInRupees * 100);
}

/**
 * The service fee snapshotted into the Razorpay order notes at order creation, in whole rupees,
 * or null when the order predates the snapshot or the note is not a sane non-negative integer.
 */
function parseQuotedServiceFee(notes: unknown): number | null {
    if (!notes || typeof notes !== "object" || Array.isArray(notes)) return null;

    const raw = (notes as Record<string, unknown>).serviceFee;
    if (raw === undefined || raw === null || String(raw).trim() === "") return null;

    const parsed = Number(raw);
    if (!Number.isInteger(parsed) || parsed < 0 || parsed > 100_000) return null;

    return parsed;
}

/**
 * The coupon an order was priced with, from the snapshot written at order creation
 * (buildOrderNotes): `couponId` is null when the order was priced without one. Null for an
 * order created before the snapshot existed (no `listSubtotal` note): those keep the old rule,
 * the code the customer typed.
 */
function parseQuotedCoupon(notes: unknown): { couponId: string | null } | null {
    if (!notes || typeof notes !== "object" || Array.isArray(notes)) return null;

    const record = notes as Record<string, unknown>;
    const listSubtotal = record.listSubtotal;
    if (listSubtotal === undefined || listSubtotal === null || String(listSubtotal).trim() === "") {
        return null;
    }
    if (!Number.isInteger(Number(listSubtotal)) || Number(listSubtotal) < 0) return null;

    const couponId = typeof record.couponId === "string" ? record.couponId.trim() : "";
    return { couponId: COUPON_ID_PATTERN.test(couponId) ? couponId : null };
}

/**
 * Razorpay order notes. They are written here, server-side, and nowhere else, so confirmation
 * and the webhook can trust them. Razorpay allows 15 keys of 256 characters: this uses 10, or
 * 11 with a coupon.
 */
function buildOrderNotes(params: {
    holdId: string;
    workshopId: string;
    userId: string;
    quote: Quote;
}): Record<string, string> {
    const { quote } = params;
    const notes: Record<string, string> = {
        holdId: params.holdId,
        workshopId: params.workshopId,
        userId: params.userId,
        // Snapshot of the fee this amount was built from. An admin editing the service fee
        // between order and payment no longer turns every in-flight, correctly-priced payment
        // into a mismatch.
        serviceFee: String(quote.serviceFee),
        // The quote this amount was built from. Confirmation applies exactly `couponId` (by
        // id), so an offer that ends, or a better one that appears, while the customer pays
        // does not change the price. `listSubtotal` is what the host is paid on: the platform
        // funds discounts (see the Razorpay webhook).
        listSubtotal: String(quote.listSubtotal),
        earlyBirdDiscount: String(quote.earlyBirdDiscount),
        couponDiscount: String(quote.couponDiscount),
        subtotal: String(quote.subtotal),
        total: String(quote.total),
    };
    if (quote.couponId) {
        notes.couponId = quote.couponId;
    }
    // Which price options were bought ("id:2,id2:1"), for reconciliation. The price itself is
    // re-derived from the hold at confirmation, never from this note.
    const optionCounts = encodePriceOptionCounts(
        Object.fromEntries(quote.optionLines.map((line) => [line.id, line.guests]))
    );
    if (optionCounts && optionCounts.length <= 256) {
        notes.priceOptions = optionCounts;
    }
    return notes;
}

/** The hold's workshop row (snake_case) as src/lib/pricing.ts reads it. */
function toPricingWorkshop(
    workshop: NonNullable<HoldWithWorkshop["workshop"]>,
    fallbackId: string
): PricingWorkshop {
    return {
        id: String(workshop.id || fallbackId),
        price: Math.max(0, Number(workshop.price || 0)),
        category: workshop.category ?? null,
        createdAt: workshop.created_at ?? null,
        earlyBirdEnabled: workshop.early_bird_enabled ?? null,
        earlyBirdDiscountType: workshop.early_bird_discount_type ?? null,
        earlyBirdDiscountValue: workshop.early_bird_discount_value ?? null,
        earlyBirdDaysAfterListing: workshop.early_bird_days_after_listing ?? null,
    };
}

/**
 * The hold's price option choice and its workshop's options, read on their own so the main
 * hold read keeps working on a database without the price-options migration (that database
 * has no options: ok, [], null). Any other failure, or a stored list that cannot be read
 * exactly, is not ok: the price cannot be worked out.
 */
async function loadHoldPriceOptions(
    serviceClient: SupabaseServerClient,
    holdId: string
): Promise<
    | { ok: true; options: PriceOption[]; counts: PriceOptionCounts | null }
    | { ok: false; error: unknown }
> {
    const { data, error } = await serviceClient
        .from("booking_holds")
        .select("price_option_counts, workshop:workshops ( price_options )")
        .eq("id", holdId)
        .maybeSingle();
    if (error) {
        return isMissingColumnError(error)
            ? { ok: true, options: [], counts: null }
            : { ok: false, error };
    }
    const row = data as {
        price_option_counts?: unknown;
        workshop?: { price_options?: unknown } | null;
    } | null;
    const options = parsePriceOptions(row?.workshop?.price_options);
    if (!options) {
        return { ok: false, error: new Error("PRICE_OPTIONS_INVALID") };
    }
    return { ok: true, options, counts: parsePriceOptionCounts(row?.price_option_counts) };
}

/** A read that never throws, bounded by SETTINGS_READ_DEADLINE_MS; `fallback` once it passes. */
async function withinDeadline<T>(read: Promise<T>, fallback: () => T): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        return await Promise.race([
            read,
            new Promise<T>((resolve) => {
                timer = setTimeout(() => resolve(fallback()), SETTINGS_READ_DEADLINE_MS);
            }),
        ]);
    } finally {
        if (timer !== undefined) clearTimeout(timer);
    }
}

type CouponRowRead = { ok: true; row: unknown } | { ok: false; error: unknown };

/** A typed code: active rows only, as before. `row` is null when there is no such code. */
async function loadCouponRowByCode(
    serviceClient: SupabaseServerClient,
    code: string
): Promise<CouponRowRead> {
    const { data, error } = await serviceClient
        .from("coupons")
        .select("*")
        .eq("code", code)
        .eq("is_active", true)
        .maybeSingle();
    return error ? { ok: false, error } : { ok: true, row: data ?? null };
}

/** The coupon an order was priced with. Inactive rows too: the pricing rules decide. */
async function loadCouponRowById(
    serviceClient: SupabaseServerClient,
    couponId: string
): Promise<CouponRowRead> {
    const { data, error } = await serviceClient
        .from("coupons")
        .select("*")
        .eq("id", couponId)
        .maybeSingle();
    return error ? { ok: false, error } : { ok: true, row: data ?? null };
}

/**
 * Same text for every failure that could tell a guesser whether a code exists, exactly as
 * /api/coupons/validate answers them, so checkout is no better an oracle than that endpoint.
 */
const TYPED_COUPON_NOT_VALID =
    "This coupon code is not valid for this booking. Remove it to book at the current price.";

/** Why a typed code no longer applies, in plain words, without revealing hidden codes. */
function typedCouponRejectionMessage(
    coupon: PricingCoupon | null,
    rejection: CouponRejection
): string {
    if (!coupon) return TYPED_COUPON_NOT_VALID;

    // Conditions the customer can act on, which /api/coupons/validate names too.
    if (rejection === "COUPON_MIN_GUESTS_NOT_MET" && coupon.minGuests) {
        return `This code is valid for ${coupon.minGuests} or more seats. Add seats or remove the code.`;
    }
    if (rejection === "COUPON_MIN_ORDER_NOT_MET" && coupon.minOrderAmount) {
        return `This code needs a booking of ${formatCurrency(Number(coupon.minOrderAmount))} or more (before service fee). Remove it to book at the current price.`;
    }

    // An advertised offer (auto, listed or community) is public, end date and workshops
    // included, so saying it ended reveals nothing. A hidden code keeps the vague message.
    if (coupon.advertised) {
        if (rejection === "COUPON_EXPIRED") {
            return "This offer has ended. Remove the code to book at the current price.";
        }
        if (rejection === "COUPON_MAX_USES_REACHED") {
            return "This offer has been fully claimed. Remove the code to book at the current price.";
        }
        if (rejection === "COUPON_WORKSHOP_MISMATCH" || rejection === "COUPON_CATEGORY_MISMATCH") {
            return "This offer does not apply to this workshop. Remove the code to book at the current price.";
        }
    }

    return TYPED_COUPON_NOT_VALID;
}

/**
 * What the booking page shows for the applied coupon: the offer's public label, or the code
 * itself for a hidden code (only ever applied because the customer typed it). Never the code of
 * an automatic or community offer the customer did not type.
 */
function appliedCouponLabel(
    coupon: PricingCoupon | null,
    setting: CouponOffersSetting,
    typedCode: string | null
): string | null {
    if (!coupon) return null;

    const display = offerSettingsFor(setting, coupon.id);
    const offer = display ? publicOfferFromCoupon(coupon, display) : null;
    if (offer) return offer.label;

    if (typedCode && coupon.code.toUpperCase() === typedCode) return typedCode;
    return "Offer";
}

/** The quote as the booking page may see it: amounts and the applied coupon's label only. */
function quoteForClient(quote: Quote, couponLabel: string | null) {
    return {
        optionLines: quote.optionLines,
        listSubtotal: quote.listSubtotal,
        earlyBirdDiscount: quote.earlyBirdDiscount,
        couponDiscount: quote.couponDiscount,
        couponId: quote.couponId,
        couponLabel: quote.couponId ? couponLabel : null,
        subtotal: quote.subtotal,
        serviceFee: quote.serviceFee,
        total: quote.total,
        savings: quote.savings,
    };
}

/**
 * An expected refusal before any money moved ("Bookings closed", a typed code that no longer
 * applies): `{ error, message, code }`, plus `details.code` for ApiClientError callers. Not an
 * error report: nothing is wrong.
 */
function checkoutRefusal(message: string, code: string, status = 409) {
    return NextResponse.json({ error: message, message, code, details: { code } }, { status });
}

function isExpired(isoDate: string) {
    return new Date(isoDate).getTime() < Date.now();
}

/**
 * Client-safe keys from a payment error context.
 *
 * The context is built for Sentry and carries `userId`, `holdId`, `razorpayPaymentId`,
 * raw Postgres/RPC text and similar. Spreading the whole thing into the response body
 * handed every caller a map of the money path plus another customer's identifiers on a
 * guessed hold id. Only the stable machine-readable code and the fields the booking UI
 * actually renders cross the boundary.
 */
const CLIENT_SAFE_PAYMENT_ERROR_KEYS = ["code", "cutoffHours"] as const;

function paymentError(message: string, status: number, context: Record<string, unknown> = {}) {
    Sentry.captureMessage(message, {
        level: "error",
        tags: {
            layer: "payments",
            provider: "razorpay",
            route: "bookings_checkout",
        },
        extra: context,
    });

    const clientSafeContext: Record<string, unknown> = {};
    for (const key of CLIENT_SAFE_PAYMENT_ERROR_KEYS) {
        if (context[key] !== undefined) {
            clientSafeContext[key] = context[key];
        }
    }

    return NextResponse.json(
        {
            error: message,
            ...clientSafeContext,
        },
        { status }
    );
}

function getErrorMessage(error: unknown) {
    if (!error) return null;
    if (typeof error === "string") return error;
    if (typeof error === "object" && "message" in error) {
        const message = String((error as { message?: unknown }).message || "").trim();
        return message || null;
    }
    return String(error);
}

function getErrorCode(error: unknown) {
    if (!error || typeof error !== "object" || !("code" in error)) return null;
    const code = String((error as { code?: unknown }).code || "").trim();
    return code || null;
}

function isMissingExtendedConfirmBookingRpc(error: unknown) {
    const message = (getErrorMessage(error) || "").toLowerCase();
    const code = getErrorCode(error);

    return (
        code === "PGRST202" ||
        (message.includes("confirm_booking_from_hold") &&
            (message.includes("schema cache") ||
                message.includes("could not find the function") ||
                message.includes("p_coupon_id") ||
                message.includes("p_discount_applied")))
    );
}

async function loadBookingById(serviceClient: SupabaseServerClient, bookingId: string) {
    const { data: booking, error: bookingError } = await serviceClient
        .from("bookings")
        .select(
            `
            id,
            user_id,
            guests,
            total,
            status,
            payment_intent_id,
            first_name,
            last_name,
            email,
            phone,
            created_at,
            workshop:workshops (
                id,
                title,
                date,
                time,
                location,
                city,
                cover_image
            )
        `
        )
        .eq("id", bookingId)
        .single();

    if (bookingError) {
        throw bookingError;
    }

    return booking;
}

async function loadExistingConfirmedBookingForPayment(
    serviceClient: SupabaseServerClient,
    params: {
        userId: string;
        workshopId: string;
        holdId: string;
        paymentId: string;
    }
) {
    const { data: existingBooking, error: existingBookingError } = await serviceClient
        .from("bookings")
        .select("id")
        .eq("payment_intent_id", params.paymentId)
        .eq("user_id", params.userId)
        .eq("workshop_id", params.workshopId)
        .eq("hold_id", params.holdId)
        .eq("status", "confirmed")
        .maybeSingle();

    // supabase-js reports failures in `error` rather than throwing, so swallowing it made a
    // degraded database indistinguishable from "this payment has no booking". Both callers
    // answer that question with money -- one refunds, the other returns already_confirmed --
    // so a read that FAILED has to be an exception, not a null.
    if (existingBookingError) {
        throw existingBookingError;
    }

    if (!existingBooking?.id) return null;

    const booking = await loadBookingById(serviceClient, existingBooking.id);
    if (!booking) {
        throw new Error(
            `Booking ${existingBooking.id} exists for payment ${params.paymentId} but could not be loaded.`
        );
    }

    return booking;
}

async function loadHoldWithWorkshop(
    serviceClient: SupabaseServerClient,
    holdId: string,
    workshopId: string,
    userId: string
) {
    const primary = await serviceClient
        .from("booking_holds")
        .select(
            `
                id,
                workshop_id,
                user_id,
                guests,
                status,
                expires_at,
                workshop:workshops (
                    id,
                    title,
                    category,
                    price,
                    seats_remaining,
                    approval_status,
                    date,
                    time,
                    created_at,
                    early_bird_enabled,
                    early_bird_discount_type,
                    early_bird_discount_value,
                    early_bird_days_after_listing
                )
            `
        )
        .eq("id", holdId)
        .eq("workshop_id", workshopId)
        .eq("user_id", userId)
        .single();

    if (!primary.error || !isMissingApprovalStatusColumnError(primary.error)) {
        return {
            data: primary.data as HoldWithWorkshop | null,
            error: primary.error,
        };
    }

    const fallback = await serviceClient
        .from("booking_holds")
        .select(
            `
                id,
                workshop_id,
                user_id,
                guests,
                status,
                expires_at,
                workshop:workshops (
                    id,
                    title,
                    category,
                    price,
                    seats_remaining,
                    date,
                    time,
                    created_at,
                    early_bird_enabled,
                    early_bird_discount_type,
                    early_bird_discount_value,
                    early_bird_days_after_listing
                )
            `
        )
        .eq("id", holdId)
        .eq("workshop_id", workshopId)
        .eq("user_id", userId)
        .single();

    const fallbackHold = fallback.data as HoldWithWorkshop | null;

    return {
        data:
            fallbackHold && fallbackHold.workshop
                ? {
                      ...fallbackHold,
                      workshop: {
                          ...fallbackHold.workshop,
                          approval_status: "approved",
                      },
                  }
                : fallbackHold,
        error: fallback.error,
    };
}

async function sendConfirmedBookingNotification(
    booking: Awaited<ReturnType<typeof loadBookingById>>,
    context: { holdId: string; workshopId: string }
) {
    if (!booking || booking.status !== "confirmed") return;

    // Best effort, by construction. This runs AFTER the money moved and the booking exists,
    // so nothing it does may turn that success into an error. A thrown idempotency-claim
    // failure here used to escape to the route's catch, which answered "Checkout failed." to
    // a customer who had paid and been booked and then ran refund reconciliation against it.
    try {
        await sendPaymentNotification({
            event: "booking.confirmed",
            source: "bookings_checkout",
            idempotencyKey: `booking-confirmed:${booking.id}`,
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
                context,
            },
        });
    } catch (error) {
        Sentry.captureException(error, {
            level: "warning",
            tags: {
                layer: "payments",
                provider: "razorpay",
                route: "bookings_checkout",
                action: "confirmed_booking_notification",
            },
            extra: { bookingId: booking.id, ...context },
        });
    }
}

type ConfirmBookingRpcParams = {
    holdId: string;
    userId: string;
    workshopId: string;
    paymentProvider: string;
    paymentIntentId: string;
    firstName: string;
    lastName: string;
    email: string;
    phone: string;
    notes: string;
    serviceFee: number;
    subtotal: number;
    total: number;
    couponId: string | null;
    discountApplied: number;
    earlyBirdDiscount: number;
};

function canUseLegacyConfirmBookingRpc(params: ConfirmBookingRpcParams) {
    // The 12-arg legacy RPC ignores the early-bird discount, so an early-bird booking must
    // never silently fall through to it — that would recreate the overcharge this fixes.
    return !params.couponId && params.discountApplied === 0 && params.earlyBirdDiscount === 0;
}

async function confirmBookingFromHold(
    serviceClient: SupabaseServerClient,
    params: ConfirmBookingRpcParams
) {
    const extended = await serviceClient.rpc("confirm_booking_from_hold", {
        p_hold_id: params.holdId,
        p_user_id: params.userId,
        p_workshop_id: params.workshopId,
        p_payment_provider: params.paymentProvider,
        p_payment_intent_id: params.paymentIntentId,
        p_first_name: params.firstName,
        p_last_name: params.lastName,
        p_email: params.email,
        p_phone: params.phone,
        p_notes: params.notes,
        p_service_fee: params.serviceFee,
        p_subtotal: params.subtotal,
        p_total: params.total,
        p_coupon_id: params.couponId,
        p_discount_applied: params.discountApplied,
        p_early_bird_discount: params.earlyBirdDiscount,
    });

    if (!extended.error && typeof extended.data === "string") {
        return {
            bookingId: extended.data,
            error: null,
            attemptedLegacy: false,
            extendedError: null,
            legacyError: null,
        };
    }

    if (
        !extended.error ||
        !isMissingExtendedConfirmBookingRpc(extended.error) ||
        !canUseLegacyConfirmBookingRpc(params)
    ) {
        return {
            bookingId: null,
            error: extended.error || "Extended booking RPC returned no booking id.",
            attemptedLegacy: false,
            extendedError: extended.error,
            legacyError: null,
        };
    }

    const legacy = await serviceClient.rpc("confirm_booking_from_hold", {
        p_hold_id: params.holdId,
        p_user_id: params.userId,
        p_workshop_id: params.workshopId,
        p_payment_provider: params.paymentProvider,
        p_payment_intent_id: params.paymentIntentId,
        p_first_name: params.firstName,
        p_last_name: params.lastName,
        p_email: params.email,
        p_phone: params.phone,
        p_notes: params.notes,
        p_service_fee: params.serviceFee,
    });

    if (!legacy.error && typeof legacy.data === "string") {
        return {
            bookingId: legacy.data,
            error: null,
            attemptedLegacy: true,
            extendedError: extended.error,
            legacyError: null,
        };
    }

    return {
        bookingId: null,
        error: legacy.error || extended.error || "Legacy booking RPC returned no booking id.",
        attemptedLegacy: true,
        extendedError: extended.error,
        legacyError: legacy.error,
    };
}

async function alreadyConfirmedResponse(
    booking: Awaited<ReturnType<typeof loadBookingById>>,
    context: { holdId: string; workshopId: string; paymentId: string; paymentStatus: string }
) {
    await sendConfirmedBookingNotification(booking, {
        holdId: context.holdId,
        workshopId: context.workshopId,
    });

    return NextResponse.json({
        mode: "already_confirmed",
        booking,
        paymentId: context.paymentId,
        paymentStatus: context.paymentStatus,
    });
}

/**
 * Compensating refund for a payment that was captured but could not be turned into a
 * booking.
 *
 * Capture happens before confirmation, so any failure in between -- a coupon mismatch, a
 * seat race, an RPC signature drift -- used to leave the customer charged with nothing to
 * show for it and no automated way back. Refunding is always the safe side of this trade:
 * Razorpay rejects a duplicate refund, whereas an un-refunded capture is money taken for
 * nothing.
 */
async function refundCapturedPayment(
    paymentId: string,
    amountPaise: number,
    context: Record<string, unknown>
) {
    try {
        await withRazorpayTimeout(() =>
            getRazorpayServerClient().payments.refund(paymentId, {
                amount: amountPaise,
                speed: "normal",
                notes: { reason: "booking_confirmation_failed" },
            })
        );
        return true;
    } catch (refundError) {
        // The charge is now stranded and needs a human. Make that unmissable.
        Sentry.captureException(refundError, {
            level: "fatal",
            tags: {
                layer: "payments",
                provider: "razorpay",
                route: "bookings_checkout",
                action: "compensating_refund_failed",
            },
            extra: { ...context, paymentId, amountPaise },
        });
        return false;
    }
}

/**
 * Decide what a captured-but-unbooked payment is owed after the confirmation path threw.
 *
 * Razorpay is the only authority on whether the money actually moved -- an 8s timeout on
 * `payments.capture` proves nothing, because `withRazorpayTimeout` abandons the await while
 * the HTTP request is still in flight. So ask Razorpay, and only then decide:
 *   - a booking already exists for this payment -> the throw was downstream of success
 *   - the payment is captured with no booking  -> compensate, the customer paid for nothing
 *   - anything else                            -> no money moved, nothing to undo
 */
async function reconcileCapturedPaymentAfterFailure(
    serviceClient: SupabaseServerClient,
    params: { userId: string; workshopId: string; holdId: string; paymentId: string }
): Promise<{
    booking: Awaited<ReturnType<typeof loadBookingById>> | null;
    refunded: boolean;
    /** Money is stranded: the payment is captured, has no booking, and the refund failed. */
    refundFailed: boolean;
    /** The payment already bought a booking somewhere else; it must NOT be refunded. */
    paymentConsumed: boolean;
}> {
    try {
        const booking = await loadExistingConfirmedBookingForPayment(serviceClient, params);
        if (booking) {
            return { booking, refunded: false, refundFailed: false, paymentConsumed: false };
        }

        // The lookup above is scoped to THIS hold. A payment that already bought a booking
        // for a different hold (the caller replaying a valid order/payment/signature triple
        // against another hold of theirs) has a booking and must keep it; refunding it
        // would hand back the money while the seat stays sold. bookings.payment_intent_id
        // is unique, so there is at most one row.
        const { data: anyBooking, error: anyBookingError } = await serviceClient
            .from("bookings")
            .select("id, status")
            .eq("payment_intent_id", params.paymentId)
            .maybeSingle();

        if (anyBookingError) {
            throw anyBookingError;
        }

        if (anyBooking?.id) {
            return { booking: null, refunded: false, refundFailed: false, paymentConsumed: true };
        }

        const payment = await withRazorpayTimeout(() =>
            getRazorpayServerClient().payments.fetch(params.paymentId)
        );

        const status = String(payment?.status || "").toLowerCase();
        const capturedPaise = Number(payment?.amount || 0);
        const alreadyRefundedPaise = Number(payment?.amount_refunded || 0);

        if (status !== "captured" || capturedPaise <= 0 || alreadyRefundedPaise >= capturedPaise) {
            return { booking: null, refunded: false, refundFailed: false, paymentConsumed: false };
        }

        // Refund the REMAINDER, not the original amount. Razorpay rejects a refund that
        // exceeds the refundable balance, so asking for the full capture after a partial
        // refund already went through fails the whole compensation and leaves the rest of
        // the money stranded with a "contact support" message.
        const refundablePaise = capturedPaise - alreadyRefundedPaise;

        const refunded = await refundCapturedPayment(params.paymentId, refundablePaise, {
            ...params,
            reason: "checkout_threw_after_capture",
        });

        return { booking: null, refunded, refundFailed: !refunded, paymentConsumed: false };
    } catch (reconcileError) {
        // Reconciliation itself failed, so a real charge may still be stranded. This needs a
        // human, and the caller must not report a clean refund it did not perform.
        Sentry.captureException(reconcileError, {
            level: "fatal",
            tags: {
                layer: "payments",
                provider: "razorpay",
                route: "bookings_checkout",
                action: "post_exception_reconcile_failed",
            },
            extra: params,
        });
        // Unknown is treated as stranded: a verified signature means the customer did pay,
        // and telling them "contact support" is safer than a plain error that invites a
        // second payment on top of one nobody has checked.
        return { booking: null, refunded: false, refundFailed: true, paymentConsumed: false };
    }
}

export async function POST(request: NextRequest) {
    // Tag every event this request raises, so a customer quoting the x-request-id from their
    // failed checkout lands on the exact Sentry event for it.
    Sentry.setTag("request_id", getRequestId(request));

    const auth = await requireAuthenticatedUser(request);
    if (!auth.ok) {
        return auth.response;
    }

    const rateLimitResult = await assertRateLimit({
        key: getRateLimitKey(request, "bookings-checkout", auth.user.id),
        limit: 30,
        windowMs: 60_000,
        message: "Too many checkout attempts. Please wait and retry.",
    });
    if (!rateLimitResult.ok) {
        return rateLimitResult.response;
    }

    const service = requireSupabaseService();
    if (!service.ok) return service.response;
    const serviceClient = service.client;

    if (!isRazorpayConfigured) {
        return NextResponse.json(
            {
                error: "Razorpay is not configured. Add RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET.",
            },
            { status: 500 }
        );
    }

    const parsed = await parseBody(
        request,
        bookingCheckoutSchema,
        "Invalid JSON payload.",
        "Booking checkout validation failed."
    );
    if (!parsed.ok) {
        return parsed.response;
    }

    const payload = parsed.data;
    const isPaymentConfirmation =
        Boolean(payload.razorpayOrderId) &&
        Boolean(payload.razorpayPaymentId) &&
        Boolean(payload.razorpaySignature);

    // Verified here, before anything else can throw or return. It is a pure HMAC over
    // orderId|paymentId -- it depends on nothing we load below -- and it is what proves this
    // caller owns the payment id they sent. Every compensating action in this route (refund,
    // already-confirmed) gates on it, so it has to be latched before the first early return.
    const signatureVerified =
        isPaymentConfirmation &&
        verifyRazorpayOrderSignature({
            orderId: payload.razorpayOrderId!,
            paymentId: payload.razorpayPaymentId!,
            signature: payload.razorpaySignature!,
        });

    if (isPaymentConfirmation && !signatureVerified) {
        return paymentError("Invalid Razorpay payment signature.", 400, {
            userId: auth.user.id,
            holdId: payload.holdId,
            workshopId: payload.workshopId,
            razorpayOrderId: payload.razorpayOrderId,
            razorpayPaymentId: payload.razorpayPaymentId,
        });
    }

    /**
     * Every way a VERIFIED payment can fail to become a booking has to end here.
     *
     * Once the signature checks out the customer has paid. The early returns below (an expired
     * hold, a workshop that closed or was un-approved, an order whose amount no longer matches)
     * used to answer with a bare 4xx and walk away, leaving the card charged with no booking
     * and no refund. This runs the same reconcile-and-refund path the post-exception handler
     * uses and returns the response for it, or `null` when no money is stranded (not a payment
     * confirmation, or Razorpay reports nothing captured) so the caller can send its plain error.
     */
    const compensateVerifiedPayment = async (outcome: {
        code: string;
        refundedMessage: string;
    }) => {
        if (!signatureVerified || !payload.razorpayPaymentId) return null;

        const reconciliation = await reconcileCapturedPaymentAfterFailure(serviceClient, {
            userId: auth.user.id,
            workshopId: payload.workshopId,
            holdId: payload.holdId,
            paymentId: payload.razorpayPaymentId,
        });

        if (reconciliation.booking) {
            return alreadyConfirmedResponse(reconciliation.booking, {
                holdId: payload.holdId,
                workshopId: payload.workshopId,
                paymentId: payload.razorpayPaymentId,
                paymentStatus: "captured",
            });
        }

        if (reconciliation.refunded) {
            return paymentError(
                `${outcome.refundedMessage} Your payment has been refunded. It should appear within 5-7 working days.`,
                409,
                {
                    code: outcome.code,
                    userId: auth.user.id,
                    holdId: payload.holdId,
                    workshopId: payload.workshopId,
                    paymentId: payload.razorpayPaymentId,
                }
            );
        }

        if (reconciliation.refundFailed) {
            return paymentError(
                "Payment succeeded, but we could not complete your booking and the automatic refund did not go through. Our team has been alerted -- please contact support.",
                500,
                {
                    code: "REFUND_FAILED",
                    userId: auth.user.id,
                    holdId: payload.holdId,
                    workshopId: payload.workshopId,
                    paymentId: payload.razorpayPaymentId,
                    attemptedFor: outcome.code,
                }
            );
        }

        return null;
    };

    try {
        const { data: holdData, error: holdError } = await loadHoldWithWorkshop(
            serviceClient,
            payload.holdId,
            payload.workshopId,
            auth.user.id
        );

        const hold = holdData as HoldWithWorkshop | null;

        if (holdError || !hold) {
            const compensated = await compensateVerifiedPayment({
                code: "HOLD_NOT_FOUND_REFUNDED",
                refundedMessage: "We could not find your seat hold.",
            });
            if (compensated) return compensated;

            return paymentError("Seat hold not found for this user/workshop.", 404, {
                userId: auth.user.id,
                holdId: payload.holdId,
                workshopId: payload.workshopId,
            });
        }

        if (hold.status !== "active") {
            // The hold is gone. Either this payment already bought the booking that consumed
            // it (answered as already_confirmed), or it is a second order against the same
            // hold, paid after the first one won. Razorpay orders stay payable until they
            // expire, and the checkout UI can create more than one for a hold, so that is
            // reachable without any malice. Returning 409 there charged the customer and
            // walked away; the helper asks Razorpay what happened to the money and gives it
            // back if it moved.
            const compensated = await compensateVerifiedPayment({
                code: "HOLD_NOT_ACTIVE_REFUNDED",
                refundedMessage: "This seat hold is no longer active.",
            });
            if (compensated) return compensated;

            return paymentError("This seat hold is no longer active.", 409, {
                code: "HOLD_NOT_ACTIVE",
                userId: auth.user.id,
                holdId: payload.holdId,
                workshopId: payload.workshopId,
                holdStatus: hold.status,
            });
        }

        if (isExpired(hold.expires_at)) {
            await serviceClient
                .from("booking_holds")
                .update({ status: "expired" })
                .eq("id", hold.id);

            // Active-but-expired is exactly what a customer who paid in the last seconds of
            // the window looks like. The seats may already be someone else's, so there is no
            // booking to make: refund.
            const compensated = await compensateVerifiedPayment({
                code: "HOLD_EXPIRED_REFUNDED",
                refundedMessage: "Your seat hold expired before payment completed.",
            });
            if (compensated) return compensated;

            return paymentError("Seat hold expired. Please reserve seats again.", 409, {
                userId: auth.user.id,
                holdId: payload.holdId,
                workshopId: payload.workshopId,
            });
        }

        const workshop = hold.workshop;
        if (!workshop) {
            const compensated = await compensateVerifiedPayment({
                code: "WORKSHOP_NOT_FOUND_REFUNDED",
                refundedMessage: "We could not find this workshop.",
            });
            if (compensated) return compensated;

            return paymentError("Workshop not found for this hold.", 404, {
                userId: auth.user.id,
                holdId: payload.holdId,
                workshopId: payload.workshopId,
            });
        }
        if (getWorkshopApprovalStatus(workshop.approval_status) !== "approved") {
            const compensated = await compensateVerifiedPayment({
                code: "WORKSHOP_PENDING_APPROVAL_REFUNDED",
                refundedMessage: "This workshop is not open for bookings.",
            });
            if (compensated) return compensated;

            return paymentError("This workshop is not open for bookings yet.", 409, {
                userId: auth.user.id,
                holdId: payload.holdId,
                workshopId: payload.workshopId,
                code: "WORKSHOP_PENDING_APPROVAL",
            });
        }

        if (workshop.date && isBookingClosedNow(workshop.date, workshop.time)) {
            const compensated = await compensateVerifiedPayment({
                code: "BOOKING_CLOSED_REFUNDED",
                refundedMessage: "Bookings for this workshop have closed.",
            });
            if (compensated) return compensated;

            return paymentError("Bookings close 3 hours before the workshop starts.", 409, {
                userId: auth.user.id,
                holdId: payload.holdId,
                workshopId: payload.workshopId,
                code: "BOOKING_CLOSED",
                cutoffHours: BOOKING_CUTOFF_HOURS,
            });
        }

        // Every amount comes from src/lib/pricing.ts, the module the cards, the workshop page
        // and the booking page price with, and which mirrors confirm_booking_from_hold (Early
        // Bird, then at most one coupon, then the service fee). The RPC recomputes everything
        // after capture and raises on any difference, which ends in a refund.
        const pricingWorkshop = toPricingWorkshop(workshop, hold.workshop_id);
        // From the hold row, never the request: the seats cannot change after the hold.
        const guests = Number(hold.guests || 0);

        // Price options: the choice was stored on the hold by the hold route. Priced from
        // there only, like the seats, and recomputed the same way by confirm_booking_from_hold.
        const holdOptions = await loadHoldPriceOptions(serviceClient, hold.id);
        if (!holdOptions.ok) {
            if (!isPaymentConfirmation) {
                return checkoutRefusal(
                    "We could not check the current price right now. Please try again.",
                    PRICE_CHECK_FAILED_CODE,
                    503
                );
            }
            // Thrown, so the catch below reconciles the payment instead of guessing a price.
            throw holdOptions.error;
        }
        pricingWorkshop.priceOptions = holdOptions.options;
        const optionCounts = holdOptions.counts;
        if (!isPaymentConfirmation && hasPriceOptions(holdOptions.options)) {
            const problem = priceOptionCountsProblem(holdOptions.options, optionCounts, guests);
            if (problem) {
                // The options changed since the seats were held. No money has moved.
                return checkoutRefusal(
                    "The options for this workshop have changed. Please choose them again.",
                    problem
                );
            }
        }

        // Fetch dynamic service fee. No row means the default fee, as before; a read that FAILED
        // is not that, and the order branch below refuses it instead of charging the default.
        // (A confirmation prices with the fee snapshotted in the order notes; the live fee only
        // covers orders that predate the snapshot, and a wrong one there ends in a refund.)
        const { data: settings, error: serviceFeeError } = await serviceClient
            .from("platform_settings")
            .select("setting_value")
            .eq("setting_key", "service_fee")
            .maybeSingle();
        const liveServiceFee = parseServiceFee(settings?.setting_value);

        const razorpay = getRazorpayServerClient();

        if (!isPaymentConfirmation) {
            const typedCode = payload.couponCode ? payload.couponCode.trim().toUpperCase() : null;

            // Independent reads, side by side. A failed or slow read of the "Bookings closed"
            // list refuses the new order (without touching an existing hold).
            const [closed, offerCoupons, typedRead] = await Promise.all([
                withinDeadline(readClosedWorkshopIds(serviceClient), () => ({
                    ok: false,
                    ids: new Set<string>(),
                })),
                withinDeadline(loadOfferCoupons(serviceClient), (): OfferCouponsResult => {
                    // Only a read that outlived the deadline lands here; one that failed
                    // outright was already reported by loadOfferCoupons.
                    Sentry.captureMessage("Checkout stopped waiting for the offers read.", {
                        level: "warning",
                        tags: {
                            layer: "payments",
                            provider: "razorpay",
                            route: "bookings_checkout",
                            action: "offers_read_deadline",
                        },
                    });
                    return { ok: false, coupons: [], setting: {} };
                }),
                typedCode ? loadCouponRowByCode(serviceClient, typedCode) : null,
            ]);

            // The admin "Bookings closed" switch stops NEW bookings only. It is checked here
            // and at hold creation, never at confirmation: an order created before the switch
            // still becomes a booking and is never refunded for it.
            if (isBookingClosed(hold.workshop_id, closed.ids)) {
                return checkoutRefusal(BOOKINGS_CLOSED_MESSAGE, BOOKINGS_CLOSED_CODE);
            }

            // "Nothing is configured" (no offers setting, no fee row) is a real answer and
            // means the plain price. A read that FAILED or ran out of time is not: the booking
            // page may be showing an automatic offer or the live fee, and pricing the order
            // without them would charge more than the customer agreed to. Nothing has been
            // created yet (the hold is untouched), so ask for a retry. The one failed offers
            // read that is safe to price through: the setting was read and lists no automatic
            // offer (`noAutoOffers`), so only Early Bird (from the workshop row) or a typed
            // code (read on its own) can discount this order.
            if (serviceFeeError || !(offerCoupons.ok || offerCoupons.noAutoOffers === true)) {
                if (serviceFeeError) {
                    Sentry.captureException(serviceFeeError, {
                        level: "warning",
                        tags: {
                            layer: "payments",
                            provider: "razorpay",
                            route: "bookings_checkout",
                            action: "service_fee_read",
                        },
                    });
                }
                return checkoutRefusal(
                    "We could not check the current price right now. Please try again.",
                    PRICE_CHECK_FAILED_CODE,
                    503
                );
            }

            // Preserve the existing price-refusal contract if both independent checks fail.
            // An unavailable closure check still refuses every new order before any charge.
            if (!closed.ok) {
                return checkoutRefusal(
                    BOOKINGS_STATUS_UNAVAILABLE_MESSAGE,
                    BOOKINGS_STATUS_UNAVAILABLE_CODE,
                    503
                );
            }

            if (typedRead && !typedRead.ok) {
                Sentry.captureException(typedRead.error, {
                    level: "warning",
                    tags: {
                        layer: "payments",
                        provider: "razorpay",
                        route: "bookings_checkout",
                        action: "typed_coupon_read",
                    },
                });
                // No money has moved. Charging the full price instead of the discount the
                // booking page showed would be a surprise at payment, so ask for a retry.
                return checkoutRefusal(
                    "We could not check your coupon code right now. Please try again.",
                    "COUPON_CHECK_FAILED",
                    503
                );
            }

            const now = new Date();
            const context = {
                workshop: pricingWorkshop,
                guests,
                optionCounts,
                now,
                purpose: "order" as const,
            };
            const typedCoupon =
                typedRead && typedRead.ok && typedRead.row
                    ? pricingCouponFromRow(typedRead.row, offerCoupons.setting)
                    : null;

            if (typedCode) {
                // A typed code that no longer applies (ended, used up, too few seats) is
                // refused with the reason, never silently dropped for the full price.
                const rejection: CouponRejection | null = typedCoupon
                    ? couponRejection(typedCoupon, context)
                    : "COUPON_INVALID";
                if (rejection) {
                    return checkoutRefusal(
                        typedCouponRejectionMessage(typedCoupon, rejection),
                        COUPON_NO_LONGER_VALID_CODE
                    );
                }
            }

            // One coupon per booking: the typed code or an automatic offer, whichever saves
            // more (a tie goes to the typed code). The automatic offers are the ones the cards
            // price with, so the price shown is the price charged. Seat minimums are checked
            // against the hold's seats.
            const best = pickBestCoupon([typedCoupon, ...autoOfferCoupons(offerCoupons)], {
                ...context,
                typedCode,
            });
            const quote = computeQuote({
                workshop: pricingWorkshop,
                guests,
                optionCounts,
                coupon: best?.coupon ?? null,
                serviceFee: liveServiceFee,
                now,
                purpose: "order",
            });
            const totalPaise = toPaise(quote.total);

            const order = await withRazorpayTimeout(() =>
                razorpay.orders.create({
                    amount: totalPaise,
                    currency: PAYMENT_CURRENCY,
                    receipt: payload.holdId,
                    notes: buildOrderNotes({
                        holdId: payload.holdId,
                        workshopId: payload.workshopId,
                        userId: auth.user.id,
                        quote,
                    }),
                })
            );

            return NextResponse.json({
                mode: "order_created",
                order: {
                    id: order.id,
                    amount: Number(order.amount || totalPaise),
                    currency: String(order.currency || PAYMENT_CURRENCY),
                    keyId: getRazorpayKeyId(),
                    name: "Only Workshops",
                    description: workshop.title,
                    prefill: {
                        name: `${payload.firstName} ${payload.lastName}`.trim(),
                        email: payload.email,
                        contact: payload.phone || undefined,
                    },
                },
                hold: {
                    id: hold.id,
                    guests: hold.guests,
                    expiresAt: hold.expires_at,
                },
                quote: quoteForClient(
                    quote,
                    appliedCouponLabel(best?.coupon ?? null, offerCoupons.setting, typedCode)
                ),
            });
        }

        const order = await withRazorpayTimeout(() =>
            razorpay.orders.fetch(payload.razorpayOrderId!)
        );
        if (!order || order.id !== payload.razorpayOrderId) {
            return paymentError("Razorpay order not found.", 404, {
                userId: auth.user.id,
                holdId: payload.holdId,
                workshopId: payload.workshopId,
                razorpayOrderId: payload.razorpayOrderId,
            });
        }

        if (String(order.receipt || "") !== payload.holdId) {
            const compensated = await compensateVerifiedPayment({
                code: "ORDER_HOLD_MISMATCH_REFUNDED",
                refundedMessage: "This payment does not belong to the current seat hold.",
            });
            if (compensated) return compensated;

            return paymentError("Order does not match the current seat hold.", 400, {
                userId: auth.user.id,
                holdId: payload.holdId,
                workshopId: payload.workshopId,
                razorpayOrderId: payload.razorpayOrderId,
            });
        }

        const orderNotes = (order as { notes?: unknown }).notes;

        // Honour the fee quoted at order time. Orders created before this snapshot existed
        // carry no note and keep the live-fee behaviour.
        const serviceFee = parseQuotedServiceFee(orderNotes) ?? liveServiceFee;

        // Apply exactly the coupon the order was priced with, loaded by id: an automatic offer
        // that ended, or a better one that appeared, while the customer paid must not change
        // the price. Orders from before the snapshot fall back to the typed code, as before.
        const quotedCoupon = parseQuotedCoupon(orderNotes);
        let couponRead: CouponRowRead | null = null;
        if (quotedCoupon) {
            if (quotedCoupon.couponId) {
                couponRead = await loadCouponRowById(serviceClient, quotedCoupon.couponId);
            }
        } else if (payload.couponCode) {
            couponRead = await loadCouponRowByCode(
                serviceClient,
                payload.couponCode.trim().toUpperCase()
            );
        }
        if (couponRead && !couponRead.ok) {
            // A failed read is not "no coupon": thrown, so the catch below reconciles the
            // payment with Razorpay instead of answering with a guessed price.
            throw couponRead.error;
        }

        // Confirmation follows the RPC's own rules (purpose "confirm": valid until valid_until,
        // no seat minimum, which the order already checked against these same seats), so a
        // payment that was quoted correctly is confirmed rather than refunded.
        const quote = computeQuote({
            workshop: pricingWorkshop,
            guests,
            optionCounts,
            coupon: couponRead?.ok ? couponFromRow(couponRead.row) : null,
            serviceFee,
            now: new Date(),
            purpose: "confirm",
        });
        const { subtotal, total, earlyBirdDiscount } = quote;
        const appliedCouponId = quote.couponId;
        const discountAmount = quote.couponDiscount;
        const totalPaise = toPaise(total);

        if (
            Number(order.amount || 0) !== totalPaise ||
            String(order.currency || "").toUpperCase() !== PAYMENT_CURRENCY
        ) {
            const compensated = await compensateVerifiedPayment({
                code: "ORDER_AMOUNT_MISMATCH_REFUNDED",
                refundedMessage: "The price for this booking changed while you were paying.",
            });
            if (compensated) return compensated;

            return paymentError("Order amount mismatch for this booking.", 400, {
                userId: auth.user.id,
                holdId: payload.holdId,
                workshopId: payload.workshopId,
                expectedAmount: totalPaise,
                actualAmount: Number(order.amount || 0),
                expectedCurrency: PAYMENT_CURRENCY,
                actualCurrency: String(order.currency || "").toUpperCase(),
            });
        }

        const payment = await withRazorpayTimeout(() =>
            razorpay.payments.fetch(payload.razorpayPaymentId!)
        );
        if (!payment || payment.id !== payload.razorpayPaymentId) {
            return paymentError("Razorpay payment not found.", 404, {
                userId: auth.user.id,
                holdId: payload.holdId,
                workshopId: payload.workshopId,
                razorpayPaymentId: payload.razorpayPaymentId,
            });
        }

        if (payment.order_id !== payload.razorpayOrderId) {
            return paymentError("Payment does not belong to this order.", 400, {
                userId: auth.user.id,
                holdId: payload.holdId,
                workshopId: payload.workshopId,
                razorpayPaymentId: payload.razorpayPaymentId,
                razorpayOrderId: payload.razorpayOrderId,
            });
        }

        if (
            Number(payment.amount || 0) !== totalPaise ||
            String(payment.currency || "").toUpperCase() !== PAYMENT_CURRENCY
        ) {
            const compensated = await compensateVerifiedPayment({
                code: "PAYMENT_AMOUNT_MISMATCH_REFUNDED",
                refundedMessage: "The amount paid does not match this booking.",
            });
            if (compensated) return compensated;

            return paymentError("Payment amount mismatch for this booking.", 400, {
                userId: auth.user.id,
                holdId: payload.holdId,
                workshopId: payload.workshopId,
                expectedAmount: totalPaise,
                actualAmount: Number(payment.amount || 0),
                expectedCurrency: PAYMENT_CURRENCY,
                actualCurrency: String(payment.currency || "").toUpperCase(),
            });
        }

        let paymentStatus = String(payment.status || "").toLowerCase();
        if (paymentStatus === "authorized") {
            const captured = await withRazorpayTimeout(() =>
                razorpay.payments.capture(payload.razorpayPaymentId!, totalPaise, PAYMENT_CURRENCY)
            );
            paymentStatus = String(captured.status || "").toLowerCase();
        }

        if (paymentStatus !== "captured") {
            return paymentError("Payment is not captured yet.", 402, {
                userId: auth.user.id,
                holdId: payload.holdId,
                workshopId: payload.workshopId,
                razorpayPaymentId: payload.razorpayPaymentId,
                paymentStatus,
            });
        }

        const existingConfirmedBooking = await loadExistingConfirmedBookingForPayment(
            serviceClient,
            {
                userId: auth.user.id,
                workshopId: payload.workshopId,
                holdId: payload.holdId,
                paymentId: payload.razorpayPaymentId!,
            }
        );

        if (existingConfirmedBooking) {
            return alreadyConfirmedResponse(existingConfirmedBooking, {
                holdId: payload.holdId,
                workshopId: payload.workshopId,
                paymentId: payload.razorpayPaymentId!,
                paymentStatus,
            });
        }

        const confirmation = await confirmBookingFromHold(serviceClient, {
            holdId: payload.holdId,
            userId: auth.user.id,
            workshopId: payload.workshopId,
            paymentProvider: PAYMENT_PROVIDER,
            paymentIntentId: payload.razorpayPaymentId!,
            firstName: payload.firstName,
            lastName: payload.lastName,
            email: payload.email,
            phone: payload.phone,
            notes: payload.notes,
            serviceFee,
            subtotal,
            total,
            couponId: appliedCouponId,
            discountApplied: discountAmount,
            earlyBirdDiscount,
        });

        const bookingId = confirmation.bookingId;

        if (!bookingId) {
            // confirm_booking_from_hold takes the hold FOR UPDATE, so two confirmations of the
            // SAME payment -- a double-clicked "Retry confirmation", a retried fetch, a browser
            // resend -- serialise: the winner inserts the booking and commits, the loser lands
            // here with HOLD_NOT_ACTIVE. Refunding on that error gave the customer their money
            // back for a booking that exists and is still holding a seat. Re-check by payment id
            // before compensating; the winner's transaction has necessarily committed by the
            // time the row lock reached us, so this read cannot miss it.
            //
            // The lookup is deliberately keyed on the payment id and not on the hold id: a
            // SECOND, distinct payment against an already-consumed hold bought nothing, and
            // must still be refunded rather than answered with the first payment's booking.
            const racedBooking = await loadExistingConfirmedBookingForPayment(serviceClient, {
                userId: auth.user.id,
                workshopId: payload.workshopId,
                holdId: payload.holdId,
                paymentId: payload.razorpayPaymentId!,
            });

            if (racedBooking) {
                return alreadyConfirmedResponse(racedBooking, {
                    holdId: payload.holdId,
                    workshopId: payload.workshopId,
                    paymentId: payload.razorpayPaymentId!,
                    paymentStatus,
                });
            }

            const errorContext: Record<string, unknown> = {
                userId: auth.user.id,
                holdId: payload.holdId,
                workshopId: payload.workshopId,
                paymentId: payload.razorpayPaymentId,
                couponId: appliedCouponId,
                details: getErrorMessage(confirmation.error),
                attemptedLegacyRpc: confirmation.attemptedLegacy,
            };

            if (confirmation.extendedError) {
                errorContext.extendedRpcDetails = getErrorMessage(confirmation.extendedError);
            }

            if (confirmation.legacyError) {
                errorContext.legacyRpcDetails = getErrorMessage(confirmation.legacyError);
            }

            // The card was charged at capture above. Give the money back before responding.
            const refunded = await refundCapturedPayment(
                payload.razorpayPaymentId!,
                totalPaise,
                errorContext
            );
            errorContext.refunded = refunded;

            // confirm_booking_from_hold re-checks approval under the workshop lock
            // (20261001110400). A workshop pulled between hold and payment lands here, and
            // the customer should be told why rather than shown a generic failure.
            const notApproved = (getErrorMessage(confirmation.error) || "").includes(
                "WORKSHOP_NOT_APPROVED"
            );
            if (notApproved) {
                errorContext.code = "WORKSHOP_PENDING_APPROVAL";
            }

            if (notApproved && refunded) {
                return paymentError(
                    "This workshop is no longer open for bookings, so your payment has been refunded. It should appear within 5-7 working days.",
                    409,
                    errorContext
                );
            }

            return paymentError(
                refunded
                    ? "We could not complete this booking, so your payment has been refunded. It should appear within 5-7 working days."
                    : "Payment succeeded, but booking confirmation failed and the automatic refund did not go through. Our team has been alerted -- please contact support.",
                refunded ? 409 : 500,
                errorContext
            );
        }

        const booking = await loadBookingById(serviceClient, bookingId);
        await sendConfirmedBookingNotification(booking, {
            holdId: payload.holdId,
            workshopId: payload.workshopId,
        });

        return NextResponse.json({
            mode: "confirmed",
            booking,
            paymentId: payload.razorpayPaymentId,
            paymentStatus,
        });
    } catch (error) {
        Sentry.captureException(error, {
            tags: {
                layer: "payments",
                provider: "razorpay",
                route: "bookings_checkout",
            },
            extra: {
                userId: auth.user.id,
                holdId: payload.holdId,
                workshopId: payload.workshopId,
                razorpayOrderId: payload.razorpayOrderId ?? null,
                razorpayPaymentId: payload.razorpayPaymentId ?? null,
            },
        });

        // Anything thrown on the confirmation path may have thrown AFTER the card was charged:
        // withRazorpayTimeout bounds the await but cannot abort the in-flight HTTP request, so
        // a capture that times out at 8s can still succeed at Razorpay. Leaving this to
        // handleApiError alone meant the customer was charged and got "Checkout failed." with
        // no booking and no refund. Reconcile against Razorpay's own record of the payment
        // instead of guessing from local state.
        //
        // Wrapped in its own try, because building the response can throw too:
        // alreadyConfirmedResponse re-sends the confirmation notification, and that
        // notification failing is one of the ways control reaches this catch in the first
        // place. A second throw here would escape the handler entirely and replace the API
        // error envelope with a bare framework 500.
        try {
            if (signatureVerified && payload.razorpayPaymentId) {
                const reconciliation = await reconcileCapturedPaymentAfterFailure(serviceClient, {
                    userId: auth.user.id,
                    workshopId: payload.workshopId,
                    holdId: payload.holdId,
                    paymentId: payload.razorpayPaymentId,
                });

                if (reconciliation.booking) {
                    return alreadyConfirmedResponse(reconciliation.booking, {
                        holdId: payload.holdId,
                        workshopId: payload.workshopId,
                        paymentId: payload.razorpayPaymentId,
                        paymentStatus: "captured",
                    });
                }

                if (reconciliation.refunded) {
                    return paymentError(
                        "We could not complete this booking, so your payment has been refunded. It should appear within 5-7 working days.",
                        409,
                        {
                            code: "CHECKOUT_FAILED_REFUNDED",
                            userId: auth.user.id,
                            holdId: payload.holdId,
                            workshopId: payload.workshopId,
                            paymentId: payload.razorpayPaymentId,
                        }
                    );
                }

                if (reconciliation.refundFailed) {
                    return paymentError(
                        "Payment succeeded, but we could not complete your booking and the automatic refund did not go through. Our team has been alerted -- please contact support.",
                        500,
                        {
                            code: "REFUND_FAILED",
                            userId: auth.user.id,
                            holdId: payload.holdId,
                            workshopId: payload.workshopId,
                            paymentId: payload.razorpayPaymentId,
                        }
                    );
                }
            }
        } catch (reconcileResponseError) {
            Sentry.captureException(reconcileResponseError, {
                level: "fatal",
                tags: {
                    layer: "payments",
                    provider: "razorpay",
                    route: "bookings_checkout",
                    action: "post_exception_response_failed",
                },
                extra: {
                    userId: auth.user.id,
                    holdId: payload.holdId,
                    paymentId: payload.razorpayPaymentId ?? null,
                },
            });
        }

        return handleApiError("Checkout failed.", error);
    }
}
