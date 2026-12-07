"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import dynamic from "next/dynamic";
import Image from "next/image";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { motion } from "framer-motion";
import { usePrefersReducedMotion } from "@/lib/use-reduced-motion";
import {
    MapPin,
    Clock,
    Calendar,
    Tag,
    Check,
    ChevronRight,
    ArrowRight,
    Globe,
    MessageCircle,
    PlayCircle,
} from "lucide-react";
import Footer from "@/components/Footer";
import { useToast } from "@/components/ToastProvider";
import WhatsAppCommunityModal from "@/components/WhatsAppCommunityModal";
import type { Workshop } from "@/lib/data";
import {
    addFavorite,
    createBookingHold,
    getFavorites,
    getWorkshopNotifications,
    isApiClientError,
    removeFavorite,
    toApiErrorMessage,
    updateWorkshopNotifications,
    type FaqItem,
} from "@/lib/api-client";
import { addRecentlyViewed } from "@/lib/recently-viewed";
import { formatCurrency, formatDate, formatTime } from "@/lib/utils";
import { BOOKING_CUTOFF_HOURS, getWorkshopDateTime, isBookingClosedNow } from "@/lib/booking-time";
import { useAuth } from "@/lib/auth-context";
import { trackEvent } from "@/lib/analytics";
import type { CardOffer, PublicOffer } from "@/lib/offers";
import { usePlatformSettings } from "@/lib/platform-settings-context";
import { sanitizeWhatsAppCommunityUrl } from "@/lib/platform-settings-schema";
import { runWhenPageIdle } from "@/lib/run-when-page-idle";
import { useModalA11y } from "@/lib/use-modal-a11y";
import { computeQuote, parseServiceFee } from "@/lib/pricing";
import {
    cleanPriceOptionCounts,
    defaultPriceOptionCounts,
    encodePriceOptionCounts,
    hasPriceOptions,
    minPriceOptionPrice,
    priceOptionsVary,
    sumPriceOptionCounts,
    type PriceOptionCounts,
} from "@/lib/price-options";
import {
    BOOKINGS_CLOSED_CODE,
    BOOKINGS_CLOSED_LABEL,
    BOOKINGS_CLOSED_MESSAGE,
} from "@/lib/workshop-availability";
import { googleMapsLinkOf, isSupportedWorkshopImageUrl, isWebUrl } from "@/lib/workshop-media";
import {
    fadeInUp,
    quickTransition,
    revealViewport,
    staggerContainer,
    standardTransition,
} from "@/lib/motion-presets";
import {
    areaWithCity,
    cityPagePath,
    displayVenue,
    formatWorkshopDate,
    getSeoCityByName,
    splitHostNames,
    workshopArea,
} from "@/lib/seo";
import WorkshopGallery from "./WorkshopGallery";
import WorkshopBookingSidebar, { WorkshopHeadlinePrice } from "./WorkshopBookingSidebar";
import WorkshopPastEventSidebar from "./WorkshopPastEventSidebar";
import WorkshopMobileBookingBar from "./WorkshopMobileBookingBar";
import WorkshopGuestStepper, { MAX_GUESTS_PER_BOOKING } from "./WorkshopGuestStepper";
import WorkshopPriceOptionStepper, { NO_SEATS_CHOSEN_MESSAGE } from "./WorkshopPriceOptionStepper";
import {
    maxSelectableSeats,
    priceOptionErrorMessage,
    resizePriceOptionCounts,
    stepPriceOptionCount,
} from "./price-option-seats";
import WorkshopOffers from "./WorkshopOffers";
import WorkshopPriceBreakdown from "./WorkshopPriceBreakdown";
import { takeCouponFromUrl, useWorkshopCode } from "./use-workshop-code";
import {
    BOOKINGS_CLOSED_NOTE,
    codeCoupon,
    codeRejectionMessage,
    priceWorkshop,
    toPricingWorkshop,
} from "./workshop-pricing";
import { suggestedAlternatives } from "./workshop-suggestions";

const SocialShareButtons = dynamic(() => import("@/components/SocialShareButtons"), {
    loading: () => (
        <div className="flex gap-2">
            <div className="h-10 w-10 rounded-full bg-cream-200 animate-pulse" />
            <div className="h-10 w-10 rounded-full bg-cream-200 animate-pulse" />
            <div className="h-10 w-10 rounded-full bg-cream-200 animate-pulse" />
        </div>
    ),
});

const WorkshopFAQ = dynamic(() => import("@/components/WorkshopFAQ"), {
    loading: () => (
        <div className="card-section">
            <span className="eyebrow-label">FAQ</span>
            <div className="mt-4 space-y-3">
                <div className="h-14 rounded-xl bg-cream-100 animate-pulse" />
                <div className="h-14 rounded-xl bg-cream-100 animate-pulse" />
                <div className="h-14 rounded-xl bg-cream-100 animate-pulse" />
            </div>
        </div>
    ),
});

const WorkshopCard = dynamic(() => import("@/components/WorkshopCard"), {
    loading: () => (
        <div className="rounded-3xl border border-clay/30 bg-white p-6 shadow-card">
            <div className="aspect-[4/3] rounded-2xl bg-cream-100 animate-pulse" />
            <div className="mt-4 h-5 w-2/3 rounded bg-cream-100 animate-pulse" />
            <div className="mt-2 h-4 w-1/2 rounded bg-cream-100 animate-pulse" />
        </div>
    ),
});

function toFiniteNumberOrNull(value: unknown) {
    if (typeof value !== "number" && typeof value !== "string") return null;
    const parsed = Number(value);
    if (!Number.isFinite(parsed)) return null;
    return parsed;
}

function extractAvailableSeatsFromBookingError(error: unknown) {
    if (!isApiClientError(error)) return null;

    if (error.details && typeof error.details === "object") {
        const details = error.details as Record<string, unknown>;
        const fromDetails =
            toFiniteNumberOrNull(details.availableSeats) ??
            toFiniteNumberOrNull(details.available_seats) ??
            toFiniteNumberOrNull(details.available);
        if (fromDetails !== null) {
            return Math.max(0, fromDetails);
        }
    }

    const message = String(error.message || "");
    const seatsMatch = message.match(/only\s+(\d+)\s+seat/i);
    if (seatsMatch?.[1]) {
        return Math.max(0, Number.parseInt(seatsMatch[1], 10));
    }

    const normalizedMessage = message.toLowerCase();
    if (
        normalizedMessage.includes("sold out") ||
        normalizedMessage.includes("all spots are taken")
    ) {
        return 0;
    }

    return null;
}

/** The hold API's 409 for a workshop whose bookings the admin closed. */
function isBookingsClosedError(error: unknown) {
    if (!isApiClientError(error) || error.status !== 409) return false;
    const details = error.details;
    return (
        typeof details === "object" &&
        details !== null &&
        (details as Record<string, unknown>).code === BOOKINGS_CLOSED_CODE
    );
}

/** The message for a 409 PRICE_OPTION_* answer from the hold route, or null. */
function priceOptionErrorFrom(error: unknown): string | null {
    if (!isApiClientError(error) || error.status !== 409) return null;
    const details = error.details;
    if (typeof details !== "object" || details === null) return null;
    return priceOptionErrorMessage((details as Record<string, unknown>).code);
}

/** Joins place names with ", ", skipping one the earlier parts already name ("Pune" twice). */
function joinPlace(parts: (string | null | undefined)[]) {
    const kept: string[] = [];
    for (const part of parts) {
        const clean = part?.trim();
        if (clean && !kept.join(" ").toLowerCase().includes(clean.toLowerCase())) {
            kept.push(clean);
        }
    }
    return kept.join(", ");
}

/** "Ice Plunge" -> "Ice plunge", for a topic name that starts a sentence. */
function sentenceCase(text: string) {
    const lower = text.toLowerCase();
    return lower.charAt(0).toUpperCase() + lower.slice(1);
}

/** "Chef Dhanshri & Chef Krina" -> "DK", for the host badge when there is no real avatar. */
function hostInitials(hostName: string) {
    const names = splitHostNames(hostName).map((name) =>
        name.replace(/^(?:chef|dr|mr|mrs|ms)\.?\s+/i, "")
    );
    const letters =
        names.length > 1
            ? names.map((name) => name.charAt(0))
            : (names[0] ?? "").split(/\s+/).map((word) => word.charAt(0));
    return letters.filter(Boolean).slice(0, 2).join("").toUpperCase();
}

/** The workshop's activity page, e.g. { name: "Pottery", href: "/workshops/pune/pottery" }. */
export type TopicLink = { name: string; href: string };

/**
 * Where a past session sends people: another date of the same workshop (`sameWorkshop`), or the
 * soonest upcoming workshop of the same activity.
 */
export type NextSession = Pick<Workshop, "id" | "title" | "date" | "time"> & {
    sameWorkshop: boolean;
};

export interface WorkshopClientProps {
    workshop: Workshop;
    similarWorkshops?: Workshop[];
    /** cardOfferFor per similar workshop id (null for a closed one), priced at renderedAtMs. */
    similarWorkshopOffers?: Record<string, CardOffer | null>;
    /** Similar workshops whose bookings the admin closed. */
    closedSimilarIds?: string[];
    /** offersForWorkshop for this workshop (Early Bird first); empty when bookings are closed. */
    offers?: PublicOffer[];
    /** The admin "Bookings closed" switch (closed_workshop_ids). */
    bookingsClosed?: boolean;
    /** parseServiceFee(platform settings): the fee checkout adds. */
    serviceFee?: number;
    /** The server's render instant: the price is computed with it until mount (hydration). */
    renderedAtMs: number;
    todayIso: string;
    /** Null when no activity page fits: the breadcrumb then skips that level. */
    topicLink?: TopicLink | null;
    nextSession?: NextSession | null;
    /** FAQ rows read on the server, so the answers are part of the HTML. */
    initialFaqs?: FaqItem[];
}

export default function WorkshopClient({
    workshop,
    similarWorkshops = [],
    similarWorkshopOffers = {},
    closedSimilarIds = [],
    offers = [],
    bookingsClosed: bookingsClosedOnServer = false,
    serviceFee = parseServiceFee(undefined),
    renderedAtMs,
    todayIso,
    topicLink = null,
    nextSession = null,
    initialFaqs,
}: WorkshopClientProps) {
    const router = useRouter();
    const prefersReducedMotion = usePrefersReducedMotion();
    const seoCity = getSeoCityByName(workshop.city);
    const { user, session, loading: authLoading } = useAuth();
    const toast = useToast();

    // Two is the usual booking, but never more than the seats left: otherwise the server-rendered
    // page quotes a booking nobody can make until the clamp below runs after hydration.
    const initialGuests = workshop.seatsRemaining >= 2 ? 2 : 1;
    // Price options ("With sugar" / "Without sugar"): each guest picks one, so the guest count
    // is the sum of the seats per option. Without options, one plain guest count as before.
    const priceOptions = useMemo(() => workshop.priceOptions ?? [], [workshop.priceOptions]);
    const hasOptions = hasPriceOptions(priceOptions);
    const [plainGuests, setPlainGuests] = useState(initialGuests);
    const [optionCounts, setOptionCounts] = useState<PriceOptionCounts>(() =>
        defaultPriceOptionCounts(workshop.priceOptions ?? [], initialGuests)
    );
    const guests = hasOptions ? sumPriceOptionCounts(optionCounts) : plainGuests;
    // One setter for both: with options a new total takes seats from the last option that has
    // some, or adds them to the first chosen one (price-option-seats.ts).
    const setGuests = useCallback(
        (next: number | ((current: number) => number)) => {
            if (!hasOptions) {
                setPlainGuests(next);
                return;
            }
            setOptionCounts((current) => {
                const total = sumPriceOptionCounts(current);
                const target = typeof next === "function" ? next(total) : next;
                const resized = resizePriceOptionCounts(priceOptions, current, target);
                return encodePriceOptionCounts(resized) === encodePriceOptionCounts(current)
                    ? current
                    : resized;
            });
        },
        [hasOptions, priceOptions]
    );
    const [activeImage, setActiveImage] = useState(0);
    const [isSaved, setIsSaved] = useState(false);
    const [isMounted, setIsMounted] = useState(false);
    const [favoriteLoading, setFavoriteLoading] = useState(false);
    const [showVideo, setShowVideo] = useState(false);
    const [bookingLoading, setBookingLoading] = useState(false);
    const [holdError, setHoldError] = useState<string | null>(null);
    // The hold API answered BOOKINGS_CLOSED: the admin closed bookings since this page was built.
    const [closedSinceRender, setClosedSinceRender] = useState(false);
    const [liveAvailableSeatCount, setLiveAvailableSeatCount] = useState<number | null>(null);
    const [notifyState, setNotifyState] = useState({
        similar: false,
        creator: false,
    });
    const [notifyMessage, setNotifyMessage] = useState<string | null>(null);
    const [notifyError, setNotifyError] = useState<string | null>(null);
    const [notifyLoadingMode, setNotifyLoadingMode] = useState<"similar" | "creator" | null>(null);

    // Sold-out community popup. The link comes from platform settings (admin dashboard) via
    // the provider that the root layout fills from the cached server read.
    const { settings: platformWideSettings } = usePlatformSettings();
    const communityUrl = platformWideSettings.whatsapp_community_url;
    const communityMessage = platformWideSettings.whatsapp_community_message;
    const [showCommunityModal, setShowCommunityModal] = useState(false);
    // Why the popup opened: "notify" after turning on notifications, otherwise sold out.
    const [communityModalVariant, setCommunityModalVariant] = useState<"sold_out" | "notify">(
        "sold_out"
    );
    const galleryWrapperRef = useRef<HTMLDivElement | null>(null);
    const videoDialogRef = useRef<HTMLElement | null>(null);

    // "Now" is only known after mount. Reading Date.now() during render made the server HTML
    // (built at one instant) disagree with the first client render (built at another), which
    // is a hydration mismatch for any workshop starting near the cutoff. Until mount we fall
    // back to the date-only comparison against the server-provided todayIso.
    const [nowMs, setNowMs] = useState<number | null>(null);

    const workshopDateTime = getWorkshopDateTime(workshop.date, workshop.time);

    const isPastWorkshop = (() => {
        if (!workshopDateTime || nowMs === null) {
            return workshop.date < todayIso;
        }
        return workshopDateTime.getTime() < nowMs;
    })();
    const isBookingClosed =
        isPastWorkshop ||
        (nowMs !== null && isBookingClosedNow(workshop.date, workshop.time, new Date(nowMs)));
    // The admin "Bookings closed" switch: this render's server read, or a hold refused since. Not
    // the settings context: it is only as fresh as the tab's first page load, so a workshop the
    // admin reopened would keep saying "Bookings closed" in a tab that was open before.
    const bookingsClosed = bookingsClosedOnServer || closedSinceRender;
    const availableSeatCount = liveAvailableSeatCount ?? workshop.seatsRemaining;
    // A closed workshop never says "Sold out" (seats may remain): it says "Bookings closed".
    const isSoldOut = !bookingsClosed && availableSeatCount <= 0;
    // Guests, price lines, offers and a discounted price only while a booking can actually start.
    const canBookNow = !bookingsClosed && !isBookingClosed && !isSoldOut;
    const stepOption = useCallback(
        (optionId: string, delta: 1 | -1) => {
            setOptionCounts((current) =>
                stepPriceOptionCount(
                    priceOptions,
                    current,
                    optionId,
                    delta,
                    maxSelectableSeats(availableSeatCount)
                )
            );
        },
        [availableSeatCount, priceOptions]
    );
    // With price options every seat can be stepped down to 0: then there is nothing to book.
    const noSeatsChosen = hasOptions && guests <= 0;
    const holdOptionCounts = useMemo(
        () => (hasOptions ? cleanPriceOptionCounts(priceOptions, optionCounts) : null),
        [hasOptions, optionCounts, priceOptions]
    );
    // Several options at different prices: the headline is the lowest one, marked "From".
    const fromPrice = priceOptionsVary(priceOptions);
    const displayPrice = minPriceOptionPrice(priceOptions) ?? workshop.price;

    // The price, exactly as checkout computes it (workshop-pricing.ts -> pricing.ts): the
    // workshop's own Early Bird, at most one offer, the service fee. Priced at the server's
    // render instant until mount, then with the live clock, so offers that end drop off.
    const pricingNow = nowMs ?? renderedAtMs;
    const pricingWorkshop = useMemo(() => toPricingWorkshop(workshop), [workshop]);
    const subtotalAfterEarlyBird = computeQuote({
        workshop: pricingWorkshop,
        guests,
        optionCounts: holdOptionCounts,
        coupon: null,
        serviceFee,
        now: pricingNow,
        purpose: "display",
    }).subtotalAfterEarlyBird;
    const accessToken = session?.access_token ?? null;
    const workshopCode = useWorkshopCode({
        workshopId: workshop.id,
        accessToken,
        isSignedIn: Boolean(user),
        guests,
        subtotal: subtotalAfterEarlyBird,
        priceOptionCounts: holdOptionCounts,
        offers,
    });
    const pricing = useMemo(
        () =>
            priceWorkshop({
                workshop: pricingWorkshop,
                guests,
                optionCounts: holdOptionCounts,
                offers,
                code: workshopCode.applied,
                serviceFee,
                now: pricingNow,
                bookingsClosed,
            }),
        [
            pricingWorkshop,
            guests,
            holdOptionCounts,
            offers,
            workshopCode.applied,
            serviceFee,
            pricingNow,
            bookingsClosed,
        ]
    );
    const { quote } = pricing;
    // Like the cards: no discount is advertised on a workshop nobody can book now (sold out, past
    // the cut-off, past, or closed by the admin); it shows the plain price.
    const headline = canBookNow ? pricing.headline : null;
    const earlyBirdOffer = pricing.offers.find((offer) => offer.kind === "early_bird") ?? null;
    // Per-person offer price only for a per-seat discount (a fixed coupon is per booking).
    const perPersonOffer = headline && !headline.perBooking ? headline : null;
    const appliedCodeText = workshopCode.applied?.code ?? null;
    const codeRules = workshopCode.applied ? codeCoupon(workshopCode.applied, offers).coupon : null;
    const codeRejectionText =
        pricing.code.status === "rejected"
            ? codeRejectionMessage(pricing.code.rejection, codeRules)
            : null;
    // A code goes on to checkout unless it does not apply (checkout re-validates it anyway).
    const codeForCheckout =
        appliedCodeText && pricing.code.status !== "rejected" ? appliedCodeText : null;

    const seatAvailabilityLabel = isPastWorkshop
        ? "Event completed"
        : bookingsClosed
          ? BOOKINGS_CLOSED_LABEL
          : isBookingClosed
            ? "Booking closed"
            : isSoldOut
              ? "Sold out - all spots are taken"
              : // The owner does not want the exact number shown (the "Only N left" badge still
                // appears when a few are left).
                "Seats available";
    const fallbackBadgeLabels = [
        "Beginners welcome",
        ...(workshop.materialsProvided.length > 0 ? ["All materials included"] : []),
        workshop.city ? `${workshop.city} · Offline workshop` : "Offline workshop",
    ];
    const badgeLabels = (
        workshop.badgeLabels && workshop.badgeLabels.length > 0
            ? workshop.badgeLabels
            : fallbackBadgeLabels
    )
        .map((label) => String(label).trim())
        .filter(Boolean)
        .slice(0, 3);
    const suggestedWorkshops = suggestedAlternatives(
        similarWorkshops,
        workshop,
        todayIso,
        closedSimilarIds
    );

    const formattedWorkshopTime = (() => {
        if (!workshop.time) {
            return "Time will be shared soon";
        }

        try {
            const nextValue = formatTime(workshop.time);
            return nextValue === "Invalid Date" ? workshop.time : nextValue;
        } catch {
            return workshop.time;
        }
    })();

    // Place names as they may be printed: never a pasted link, and the area only when the
    // address itself names one.
    const venue = displayVenue(workshop);
    const area = workshopArea(workshop);
    const cityName = workshop.city?.trim() || "Pune";
    const areaAndCity = areaWithCity(area, cityName);
    const venueOrArea = venue || area || "";
    const wherePlace = joinPlace([venue, area, cityName]);
    const addressText =
        workshop.eventAddress && !isWebUrl(workshop.eventAddress)
            ? workshop.eventAddress.trim()
            : "";
    // The full address names the venue already in some rows; do not print it twice.
    const keyDetailsPlace = addressText
        ? joinPlace([
              addressText.toLowerCase().includes(venue.toLowerCase()) ? "" : venue,
              addressText,
              cityName,
          ])
        : wherePlace;
    const fullDate = formatWorkshopDate(workshop.date) || formatDate(workshop.date);
    const activityLabel = topicLink
        ? sentenceCase(topicLink.name)
        : workshop.category?.trim()
          ? sentenceCase(workshop.category)
          : "";
    // Some rows reuse the cover photo as the host avatar, which showed the cover a second time
    // under the host's name. Show the host's initials instead (the default icon without a name).
    const hostAvatarIsCover =
        Boolean(workshop.coverImage) && workshop.hostAvatar === workshop.coverImage;
    const hostBadgeInitials = hostAvatarIsCover ? hostInitials(workshop.hostName) : "";
    const hostAvatarSrc = hostAvatarIsCover ? "/images/icon.png" : workshop.hostAvatar;

    // A past page leads to the next date: the same workshop again, the next one of its
    // activity, or the activity (or city) page.
    const nextSessionDate = nextSession ? formatWorkshopDate(nextSession.date) : "";
    // Another workshop of the activity is named, so "Next date" never points at a different one.
    const nextActivity = topicLink ? topicLink.name.toLowerCase() : "similar";
    const pastNextStep = nextSession
        ? {
              href: `/workshop/${nextSession.id}`,
              label: nextSession.sameWorkshop
                  ? `Next date: ${nextSessionDate} – Book`
                  : `Next ${nextActivity} workshop: ${nextSession.title}, ${nextSessionDate} – Book`,
          }
        : topicLink
          ? {
                href: topicLink.href,
                label: `More ${topicLink.name.toLowerCase()} workshops in ${cityName}`,
            }
          : seoCity
            ? {
                  href: cityPagePath(seoCity),
                  label: `See upcoming workshops in ${seoCity.name}`,
              }
            : null;

    // "Key details": only what this row states, so it stays true for every kind of workshop.
    // With price options: "From ₹1,000 per person ... Options: With sugar ₹1,200 · Without sugar ₹1,000".
    const priceLabelPrefix = fromPrice ? "From " : "";
    const priceOptionsText = hasOptions
        ? `. Options: ${priceOptions
              .map((option) => `${option.label} ${formatCurrency(option.price)}`)
              .join(" \u00b7 ")}`
        : "";
    const keyDetails: { label: string; value: ReactNode }[] = [
        {
            label: "When",
            value: [fullDate, workshop.time ? formattedWorkshopTime : "", workshop.duration?.trim()]
                .filter(Boolean)
                .join(" · "),
        },
        { label: "Where", value: keyDetailsPlace },
        // A price of 0 is a missing price, not a free workshop.
        ...(displayPrice > 0
            ? [
                  {
                      label: "Price",
                      value:
                          priceLabelPrefix +
                          (bookingsClosed
                              ? `${formatCurrency(displayPrice)} per person, incl. GST. ${BOOKINGS_CLOSED_NOTE}`
                              : perPersonOffer
                                ? `${formatCurrency(perPersonOffer.offerPrice)} per person, incl. GST (${perPersonOffer.label}; regular ${formatCurrency(perPersonOffer.listPrice)})`
                                : `${formatCurrency(displayPrice)} per person, incl. GST${
                                      headline
                                          ? ` (${headline.label}: ${headline.discountText})`
                                          : ""
                                  }`) +
                          priceOptionsText,
                  },
              ]
            : []),
        ...(workshop.maxSeats > 0
            ? [{ label: "Group size", value: `Up to ${workshop.maxSeats} people` }]
            : []),
        ...(workshop.hostName?.trim()
            ? [{ label: "Hosted by", value: workshop.hostName.trim() }]
            : []),
        ...(topicLink
            ? [
                  {
                      label: "Activity",
                      value: (
                          <Link
                              href={topicLink.href}
                              className="font-semibold text-terracotta hover:text-terracotta/80 transition-colors"
                          >
                              {topicLink.name} workshops in {cityName}
                          </Link>
                      ),
                  },
              ]
            : []),
    ];

    useEffect(() => {
        setIsMounted(true);
        setNowMs(Date.now());
        // Keep a tab that stays open across the booking cutoff honest.
        const interval = setInterval(() => setNowMs(Date.now()), 60_000);
        return () => clearInterval(interval);
    }, []);

    useEffect(() => {
        if (!accessToken) {
            setIsSaved(false);
            return;
        }
        let cancelled = false;
        const loadFavorites = async () => {
            try {
                const result = await getFavorites(accessToken);
                if (!cancelled) {
                    setIsSaved(result.favorites.includes(workshop.id));
                }
            } catch {
                // non-blocking
            }
        };
        void loadFavorites();
        return () => {
            cancelled = true;
        };
    }, [accessToken, workshop.id]);

    useEffect(() => {
        addRecentlyViewed(workshop.id);
    }, [workshop.id]);

    useEffect(() => {
        if (!isPastWorkshop) {
            return;
        }
        if (!accessToken) {
            setNotifyState({ similar: false, creator: false });
            return;
        }
        let cancelled = false;
        const loadPastEventActions = async () => {
            try {
                const notifyResult = await getWorkshopNotifications(workshop.id, accessToken).catch(
                    () => null
                );
                if (!cancelled && notifyResult) {
                    setNotifyState({
                        similar: Boolean(notifyResult.subscriptions?.similar),
                        creator: Boolean(notifyResult.subscriptions?.creator),
                    });
                }
            } catch {
                // Keep local state defaults if API load fails.
            }
        };
        void loadPastEventActions();
        return () => {
            cancelled = true;
        };
    }, [accessToken, isPastWorkshop, workshop.id]);

    useEffect(() => {
        setLiveAvailableSeatCount(null);
        setShowCommunityModal(false);
    }, [workshop.id]);

    // A code carried in the URL (?coupon=, e.g. back from the login link that kept it). It leaves
    // the address bar at once (history, shares, Referer and error reports must not carry it), then
    // is applied once the session is known, or kept for the login link while signed out. It is
    // remembered straight away: the session is read after supabase-js loads, which takes seconds
    // on a slow phone, and a visitor who taps "Log in" meanwhile must not lose the code.
    const urlCodeRef = useRef<string | null | undefined>(undefined);
    const { apply: applyCode, remember: rememberCode } = workshopCode;
    useEffect(() => {
        if (urlCodeRef.current !== undefined) return;
        urlCodeRef.current = takeCouponFromUrl();
        if (urlCodeRef.current) rememberCode(urlCodeRef.current);
    }, [rememberCode]);
    useEffect(() => {
        const urlCode = urlCodeRef.current;
        if (!urlCode || authLoading || bookingsClosed || isPastWorkshop) return;
        urlCodeRef.current = null;
        if (user && accessToken) {
            void applyCode(urlCode);
        } else {
            rememberCode(urlCode);
        }
    }, [accessToken, applyCode, authLoading, bookingsClosed, isPastWorkshop, rememberCode, user]);

    // Booking starts with a client navigation to /booking: fetch its code while the visitor
    // reads, so a slow connection does not wait for it after the seat hold. Not for a workshop
    // nobody can book now.
    useEffect(() => {
        if (!canBookNow) return;
        return runWhenPageIdle(() => {
            try {
                router.prefetch("/booking");
            } catch {
                // Prefetching is only an optimisation.
            }
        });
    }, [canBookNow, router]);

    useEffect(() => {
        if (isSoldOut) {
            setGuests(1);
            return;
        }

        setGuests((currentGuests) =>
            Math.min(
                Math.max(1, currentGuests),
                Math.max(1, Math.min(availableSeatCount, MAX_GUESTS_PER_BOOKING))
            )
        );
    }, [availableSeatCount, isSoldOut, setGuests]);

    // The video dialog is rendered by WorkshopGallery. Resolve it through the wrapper ref
    // (scoped to the gallery) instead of a document-wide attribute selector, which matched
    // whichever dialog happened to come first in the DOM. This effect is declared before
    // useModalA11y so the ref is populated by the time the modal effect reads it.
    useEffect(() => {
        videoDialogRef.current = showVideo
            ? (galleryWrapperRef.current?.querySelector<HTMLElement>('[role="dialog"]') ?? null)
            : null;
    }, [showVideo]);

    const closeVideoModal = useCallback(() => setShowVideo(false), []);
    useModalA11y({
        open: showVideo,
        containerRef: videoDialogRef,
        onClose: closeVideoModal,
    });

    // Admins sometimes paste a Google Maps share link as the address, or as the venue. It is not
    // searchable or printable text, so it is left out of the map query and the visible venue,
    // and used as the "Open" target instead.
    const addressIsLink = isWebUrl(workshop.eventAddress);
    const pastedMapsLink =
        googleMapsLinkOf(workshop.eventAddress) ?? googleMapsLinkOf(workshop.location);
    const locationQuery = [venue, addressIsLink ? "" : workshop.eventAddress, workshop.city]
        .map((part) => part?.trim())
        .filter(Boolean)
        .join(", ");
    const encodedLocationQuery = encodeURIComponent(locationQuery);
    const hasValidCoordinates =
        typeof workshop.latitude === "number" &&
        typeof workshop.longitude === "number" &&
        Number.isFinite(workshop.latitude) &&
        Number.isFinite(workshop.longitude);
    const mapEmbedUrl = hasValidCoordinates
        ? `https://www.google.com/maps?q=${workshop.latitude},${workshop.longitude}&output=embed`
        : `https://www.google.com/maps?q=${encodedLocationQuery}&output=embed`;
    const mapOpenUrl = hasValidCoordinates
        ? `https://www.google.com/maps/search/?api=1&query=${workshop.latitude},${workshop.longitude}`
        : (pastedMapsLink ??
          `https://www.google.com/maps/search/?api=1&query=${encodedLocationQuery}`);
    const locationImages = (workshop.locationImages || []).filter((image) =>
        isSupportedWorkshopImageUrl(image)
    );
    const workshopPath = `/workshop/${workshop.id}`;
    // The login link brings the visitor back with their code (?coupon=), applied on return.
    const codeToKeep = workshopCode.pendingCode ?? codeForCheckout;
    const returnPath = codeToKeep
        ? `${workshopPath}?${new URLSearchParams({ coupon: codeToKeep }).toString()}`
        : workshopPath;
    const loginRedirectHref = `/auth/login?redirect=${encodeURIComponent(returnPath)}`;
    const openCommunityModal = useCallback(
        (source: string) => {
            setShowCommunityModal(true);
            trackEvent("sold_out_community_cta_clicked", { workshopId: workshop.id, source });
        },
        [workshop.id]
    );

    const handleApplyCode = useCallback(
        (code: string) => {
            trackEvent("workshop_offer_code_applied", { workshopId: workshop.id });
            void applyCode(code);
        },
        [applyCode, workshop.id]
    );
    const handleCommunityOfferClick = useCallback(() => {
        trackEvent("community_offer_link_clicked", { workshopId: workshop.id });
    }, [workshop.id]);

    const handleBooking = async () => {
        setHoldError(null);
        if (bookingsClosed) {
            setHoldError(BOOKINGS_CLOSED_MESSAGE);
            return;
        }
        if (isBookingClosed) {
            const message = `Bookings close ${BOOKING_CUTOFF_HOURS} hours before the workshop starts.`;
            setHoldError(message);
            toast.info("Booking closed", message);
            return;
        }
        if (isSoldOut) {
            const message = "This workshop is sold out. Join our WhatsApp community for new dates.";
            setHoldError(message);
            toast.info("Workshop sold out", message);
            setShowCommunityModal(true);
            return;
        }
        if (!user) {
            router.push(loginRedirectHref);
            toast.info("Log in required", "Please sign in to reserve your seat.");
            return;
        }
        if (!accessToken) {
            const message = "Your session expired. Please log in again.";
            setHoldError(message);
            toast.error("Session expired", message);
            return;
        }
        if (noSeatsChosen) {
            setHoldError(NO_SEATS_CHOSEN_MESSAGE);
            return;
        }
        setBookingLoading(true);
        try {
            const result = await createBookingHold(accessToken, {
                workshopId: workshop.id,
                guests,
                ...(holdOptionCounts ? { priceOptionCounts: holdOptionCounts } : {}),
            });

            const holdId = result?.hold?.id;
            if (!holdId) {
                const message = "Seat hold was created but could not be verified.";
                setHoldError(message);
                toast.error("Seat hold failed", message);
                return;
            }
            const holdExpiresAt = result?.hold?.expires_at || "";
            trackEvent("booking_started", {
                workshopId: workshop.id,
                guests,
                source: "workshop_detail",
            });
            toast.success(
                "Seat hold created",
                "Your seats are reserved. Continue checkout to confirm booking."
            );
            const bookingParams = new URLSearchParams({
                workshop: workshop.id,
                guests: String(guests),
                hold: holdId,
            });
            // The seats per price option ("id:2,id2:1"); the hold itself stores the same.
            const encodedOptions = encodePriceOptionCounts(holdOptionCounts);
            if (encodedOptions) {
                bookingParams.set("options", encodedOptions);
            }
            if (codeForCheckout) {
                bookingParams.set("coupon", codeForCheckout);
            }
            if (holdExpiresAt) {
                bookingParams.set("holdExpiresAt", holdExpiresAt);
            }
            router.push(`/booking?${bookingParams.toString()}`);
        } catch (error) {
            if (isBookingsClosedError(error)) {
                // Closed by the admin since this page was built: show the closed state.
                setClosedSinceRender(true);
                setHoldError(BOOKINGS_CLOSED_MESSAGE);
                toast.info(BOOKINGS_CLOSED_LABEL, BOOKINGS_CLOSED_MESSAGE);
                return;
            }
            const optionMessage = priceOptionErrorFrom(error);
            if (optionMessage) {
                setHoldError(optionMessage);
                toast.error("Could not reserve seats", optionMessage);
                return;
            }
            const nextAvailableSeatCount = extractAvailableSeatsFromBookingError(error);
            if (nextAvailableSeatCount !== null) {
                setLiveAvailableSeatCount(nextAvailableSeatCount);
                if (nextAvailableSeatCount <= 0) {
                    setGuests(1);
                    const message = "This workshop just sold out!";
                    setHoldError(message);
                    toast.error("Sold out", message);
                    // The visitor tried to book and lost the last seat: show the community
                    // popup so there is still a next step.
                    setShowCommunityModal(true);
                    return;
                } else {
                    setGuests((currentGuests) =>
                        Math.min(Math.max(1, currentGuests), Math.max(1, nextAvailableSeatCount))
                    );
                }
            }
            const message = toApiErrorMessage(error, "Unable to reserve seats. Please try again.");
            setHoldError(message);
            toast.error("Could not reserve seats", message);
        } finally {
            setBookingLoading(false);
        }
    };

    const handlePastNotify = async (mode: "similar" | "creator") => {
        setNotifyMessage(null);
        setNotifyError(null);
        if (!user) {
            const redirectPath = encodeURIComponent(`/workshop/${workshop.id}`);
            router.push(`/auth/login?redirect=${redirectPath}`);
            toast.info("Log in required", "Please sign in to manage notifications.");
            return;
        }
        if (!accessToken) {
            const message = "Your session expired. Please log in again.";
            setNotifyError(message);
            toast.error("Session expired", message);
            return;
        }
        setNotifyLoadingMode(mode);
        try {
            const result = await updateWorkshopNotifications(workshop.id, accessToken, mode);
            setNotifyState({
                similar: Boolean(result.subscriptions?.similar),
                creator: Boolean(result.subscriptions?.creator),
            });
            trackEvent("notify_subscription_updated", {
                workshopId: workshop.id,
                mode,
            });
            setNotifyMessage(
                result.message ||
                    (mode === "similar"
                        ? `Notification enabled. We will notify you about similar ${workshop.category.toLowerCase()} events.`
                        : `Notification enabled. We will notify you when ${workshop.hostName} publishes the next event.`)
            );
            toast.success("Notification updated", "Your preference has been saved.");
            // Only when notifications were just switched on, not when they were turned off.
            if (result.subscriptions?.[mode]) {
                setCommunityModalVariant("notify");
                setShowCommunityModal(true);
                trackEvent("notify_community_cta_shown", { workshopId: workshop.id, mode });
            }
        } catch (error) {
            const message = toApiErrorMessage(error, "Unable to save notification preference.");
            setNotifyError(message);
            toast.error("Notification update failed", message);
        } finally {
            setNotifyLoadingMode(null);
        }
    };

    const handleToggleFavorite = async () => {
        if (!user) {
            const redirectPath = encodeURIComponent(`/workshop/${workshop.id}`);
            router.push(`/auth/login?redirect=${redirectPath}`);
            toast.info("Log in required", "Please sign in to save favorites.");
            return;
        }
        if (!accessToken) {
            toast.error("Session expired", "Please log in again to save favorites.");
            return;
        }

        setFavoriteLoading(true);
        try {
            const result = isSaved
                ? await removeFavorite(accessToken, workshop.id)
                : await addFavorite(accessToken, workshop.id);
            const saved = result.favorites.includes(workshop.id);
            setIsSaved(saved);
            toast.success(
                saved ? "Saved to favorites" : "Removed from favorites",
                saved
                    ? "You can find this workshop from your dashboard later."
                    : "The workshop was removed from your wishlist."
            );
        } catch (error) {
            toast.error("Favorites update failed", toApiErrorMessage(error, "Please try again."));
        } finally {
            setFavoriteLoading(false);
        }
    };

    const communityOfferUrl = sanitizeWhatsAppCommunityUrl(communityUrl);
    const renderOffersPanel = (idPrefix: string) => (
        <WorkshopOffers
            rows={pricing.rows}
            nowMs={nowMs}
            communityUrl={communityOfferUrl}
            appliedCode={appliedCodeText}
            codeStatus={pricing.code.status}
            codeRejectionText={codeRejectionText}
            applyingCode={workshopCode.applyingCode}
            codeError={workshopCode.error}
            retryCode={workshopCode.retryCode}
            signInHref={workshopCode.pendingCode ? loginRedirectHref : null}
            guests={guests}
            appliedOfferLabel={pricing.couponLabel}
            appliedOfferSaves={pricing.quote.couponDiscount}
            onApplyCode={handleApplyCode}
            onRemoveCode={workshopCode.remove}
            onCommunityClick={handleCommunityOfferClick}
            idPrefix={idPrefix}
        />
    );

    return (
        // Room for the fixed booking bar, sitting on the bottom nav (whose height <main> already
        // reserves). The bar publishes its real height: it grows past 6rem on a 360px phone
        // (the price wraps) and would cover the footer. Past workshops have no bar.
        <div
            className={`min-h-full min-[900px]:pb-0 ${isPastWorkshop ? "" : "pb-[var(--workshop-booking-bar-height,6rem)]"}`}
        >
            <div className="pt-20 sm:pt-24">
                <div className="section-padding mb-4">
                    <motion.nav
                        variants={fadeInUp}
                        initial={"hidden"}
                        animate={"visible"}
                        transition={prefersReducedMotion ? { duration: 0 } : quickTransition}
                        aria-label="Breadcrumb"
                        className="flex items-center gap-2 text-sm font-inter text-dark-muted"
                    >
                        {/* inline-flex + items-center: the links keep the global 44px tap
                            height, and their text sits on the same line as the chevrons. */}
                        <Link
                            href="/"
                            className="inline-flex items-center hover:text-terracotta transition-colors"
                        >
                            Home
                        </Link>
                        <ChevronRight className="w-3.5 h-3.5 shrink-0" />
                        {seoCity && (
                            <>
                                <Link
                                    href={cityPagePath(seoCity)}
                                    className="inline-flex items-center hover:text-terracotta transition-colors"
                                >
                                    {seoCity.name}
                                </Link>
                                <ChevronRight className="w-3.5 h-3.5 shrink-0" />
                            </>
                        )}
                        {/* The activity page, not /explore?category=, which canonicalises away.
                            No activity page fits: the level is left out, as in the JSON-LD. The
                            name truncates with the title on narrow phones. */}
                        {topicLink && (
                            <>
                                <Link
                                    href={topicLink.href}
                                    className="inline-flex min-w-0 items-center hover:text-terracotta transition-colors"
                                >
                                    <span className="truncate">{topicLink.name}</span>
                                </Link>
                                <ChevronRight className="w-3.5 h-3.5 shrink-0" />
                            </>
                        )}
                        <span className="min-w-0 truncate text-dark" aria-current="page">
                            {workshop.title}
                        </span>
                    </motion.nav>
                </div>

                <div className="section-padding">
                    <div className="grid grid-cols-1 items-start gap-8 min-[900px]:grid-cols-[minmax(0,1fr),320px] xl:grid-cols-[minmax(0,1fr),380px] xl:gap-12">
                        {/* ═══ LEFT COLUMN ═══ */}
                        <div>
                            <div ref={galleryWrapperRef}>
                                <WorkshopGallery
                                    workshop={workshop}
                                    activeImage={activeImage}
                                    setActiveImage={setActiveImage}
                                    showVideo={showVideo}
                                    setShowVideo={setShowVideo}
                                    isSaved={isSaved}
                                    favoriteLoading={favoriteLoading}
                                    onToggleFavorite={handleToggleFavorite}
                                />
                            </div>

                            <motion.div
                                variants={fadeInUp}
                                initial={"hidden"}
                                animate={"visible"}
                                transition={
                                    prefersReducedMotion
                                        ? { duration: 0 }
                                        : { ...standardTransition, delay: 0.15 }
                                }
                                className="mt-6"
                            >
                                {isPastWorkshop && (
                                    <div className="mb-4 flex flex-wrap items-center gap-x-3 gap-y-1">
                                        <div className="inline-flex items-center gap-2 bg-terracotta/10 text-terracotta text-xs font-inter font-bold uppercase tracking-wider px-3 py-1.5 rounded-full">
                                            Past Event
                                        </div>
                                        {pastNextStep && (
                                            <Link
                                                href={pastNextStep.href}
                                                className="inline-flex items-center gap-1.5 text-sm font-inter font-semibold text-terracotta hover:text-terracotta/80 transition-colors"
                                            >
                                                {pastNextStep.label}
                                                <ArrowRight className="h-4 w-4 shrink-0" />
                                            </Link>
                                        )}
                                    </div>
                                )}
                                <h1 className="heading-lg font-inter mb-2">{workshop.title}</h1>
                                {/* What, where and who in one line, linking the activity page. */}
                                <p className="mb-3 text-sm font-inter text-dark-secondary">
                                    {topicLink ? (
                                        <Link
                                            href={topicLink.href}
                                            className="font-semibold text-terracotta hover:text-terracotta/80 transition-colors"
                                        >
                                            {activityLabel} workshop
                                        </Link>
                                    ) : activityLabel ? (
                                        `${activityLabel} workshop`
                                    ) : (
                                        "Workshop"
                                    )}{" "}
                                    in {areaAndCity}
                                    {workshop.hostName ? (
                                        <> &middot; Hosted by {workshop.hostName}</>
                                    ) : null}
                                </p>
                                <div className="flex flex-wrap items-center gap-4 text-sm font-inter text-dark-secondary">
                                    <div className="flex items-center gap-1.5">
                                        <MapPin className="w-4 h-4 text-dark-muted" />{" "}
                                        {venue ? joinPlace([venue, cityName]) : areaAndCity}
                                    </div>
                                    <div className="flex items-center gap-1.5">
                                        <Clock className="w-4 h-4 text-dark-muted" />{" "}
                                        {workshop.duration}
                                    </div>
                                    <span
                                        className={`inline-flex rounded-full px-2.5 py-1 text-[11px] font-inter font-semibold uppercase tracking-wider border ${
                                            isPastWorkshop || bookingsClosed
                                                ? "bg-gray-100 text-dark-muted border-gray-200"
                                                : isSoldOut || isBookingClosed
                                                  ? "bg-red-100 text-red-700 border-red-200"
                                                  : availableSeatCount <= 5
                                                    ? "bg-terracotta/10 text-terracotta border-terracotta/20"
                                                    : "bg-emerald-50 text-emerald-800 border-emerald-100"
                                        }`}
                                    >
                                        {seatAvailabilityLabel}
                                    </span>
                                </div>
                                <div className="mt-4 grid grid-cols-2 gap-3 min-[900px]:hidden">
                                    <div className="rounded-2xl border border-clay/40 bg-white/95 px-4 py-3 shadow-soft">
                                        <p className="text-[10px] font-inter font-bold uppercase tracking-[0.18em] text-dark-muted">
                                            Price
                                        </p>
                                        <div className="mt-1">
                                            <WorkshopHeadlinePrice
                                                workshopPrice={displayPrice}
                                                headline={bookingsClosed ? null : headline}
                                                size="md"
                                                fromPrice={fromPrice}
                                            />
                                        </div>
                                        <p className="mt-1 text-[11px] font-inter text-dark-muted">
                                            {bookingsClosed ? BOOKINGS_CLOSED_LABEL : "Incl. GST"}
                                        </p>
                                    </div>
                                    <div className="rounded-2xl border border-clay/40 bg-white/95 px-4 py-3 shadow-soft">
                                        <p className="flex items-center gap-1.5 text-[10px] font-inter font-bold uppercase tracking-[0.18em] text-dark-muted">
                                            <Calendar className="h-3.5 w-3.5" />
                                            Date
                                        </p>
                                        <p className="mt-1 text-sm font-inter font-semibold text-dark">
                                            {formatDate(workshop.date)}
                                        </p>
                                        <p className="mt-1 text-[11px] font-inter text-dark-muted">
                                            {venue || areaAndCity}
                                        </p>
                                    </div>
                                    <div className="rounded-2xl border border-clay/40 bg-white/95 px-4 py-3 shadow-soft">
                                        <p className="flex items-center gap-1.5 text-[10px] font-inter font-bold uppercase tracking-[0.18em] text-dark-muted">
                                            <Clock className="h-3.5 w-3.5" />
                                            Time
                                        </p>
                                        <p className="mt-1 text-sm font-inter font-semibold text-dark">
                                            {formattedWorkshopTime}
                                        </p>
                                        <p className="mt-1 text-[11px] font-inter text-dark-muted">
                                            {workshop.duration}
                                        </p>
                                    </div>
                                    <div className="rounded-2xl border border-clay/40 bg-white/95 px-4 py-3 shadow-soft">
                                        <p className="flex items-center gap-1.5 text-[10px] font-inter font-bold uppercase tracking-[0.18em] text-dark-muted">
                                            <Tag className="h-3.5 w-3.5" />
                                            Seats
                                        </p>
                                        <p
                                            className={`mt-1 text-sm font-inter font-semibold ${
                                                bookingsClosed
                                                    ? "text-dark-secondary"
                                                    : isSoldOut || isBookingClosed
                                                      ? "text-red-700"
                                                      : "text-emerald-700"
                                            }`}
                                        >
                                            {seatAvailabilityLabel}
                                        </p>
                                    </div>
                                </div>
                                {!isPastWorkshop && canBookNow && (
                                    // Phones: the guests, the price as checkout charges it and
                                    // the offers (the sidebar holds them from 900px up).
                                    <div className="mt-4 space-y-4 rounded-2xl border border-clay/40 bg-white/95 px-4 py-4 shadow-soft min-[900px]:hidden">
                                        {hasOptions ? (
                                            <WorkshopPriceOptionStepper
                                                options={priceOptions}
                                                counts={optionCounts}
                                                onStep={stepOption}
                                                availableSeatCount={availableSeatCount}
                                                idPrefix="mobile"
                                            />
                                        ) : (
                                            <WorkshopGuestStepper
                                                guests={guests}
                                                setGuests={setGuests}
                                                availableSeatCount={availableSeatCount}
                                                idPrefix="mobile"
                                            />
                                        )}
                                        {!noSeatsChosen && (
                                            <WorkshopPriceBreakdown
                                                quote={quote}
                                                earlyBirdLabel={earlyBirdOffer?.label ?? null}
                                                couponLabel={pricing.couponLabel}
                                                codeInPrice={pricing.codeInPrice}
                                                onRemoveCode={workshopCode.remove}
                                            />
                                        )}
                                        <div className="border-t border-dashed border-clay/50 pt-4">
                                            {renderOffersPanel("mobile")}
                                        </div>
                                    </div>
                                )}
                                {!isPastWorkshop && (
                                    <div className="mt-4 min-[900px]:hidden">
                                        {bookingsClosed ? (
                                            <div
                                                role="status"
                                                className="rounded-2xl border border-gray-200 bg-gray-50 px-4 py-3 font-inter"
                                            >
                                                <p className="text-sm font-semibold text-dark">
                                                    {BOOKINGS_CLOSED_LABEL}
                                                </p>
                                                <p className="mt-0.5 text-xs text-dark-muted">
                                                    {BOOKINGS_CLOSED_NOTE}
                                                </p>
                                            </div>
                                        ) : isBookingClosed ? (
                                            <button
                                                type="button"
                                                disabled
                                                className="w-full rounded-full bg-gray-100 px-5 py-3.5 text-sm font-inter font-semibold text-dark-muted cursor-not-allowed"
                                            >
                                                Booking Closed
                                            </button>
                                        ) : isSoldOut ? (
                                            <button
                                                type="button"
                                                onClick={() => openCommunityModal("mobile_inline")}
                                                className="w-full rounded-full bg-emerald-700 px-5 py-3.5 text-sm font-inter font-bold text-white transition-colors hover:bg-emerald-800"
                                            >
                                                Workshop is full &mdash; join our WhatsApp community
                                                for the next dates
                                            </button>
                                        ) : user ? (
                                            <button
                                                type="button"
                                                onClick={handleBooking}
                                                disabled={bookingLoading || noSeatsChosen}
                                                title={
                                                    noSeatsChosen
                                                        ? NO_SEATS_CHOSEN_MESSAGE
                                                        : undefined
                                                }
                                                className="btn-primary w-full !py-3.5 text-sm disabled:opacity-60"
                                            >
                                                {bookingLoading ? "Reserving..." : "Reserve Spot"}
                                            </button>
                                        ) : (
                                            <Link
                                                href={loginRedirectHref}
                                                className="btn-primary block w-full text-center !py-3.5 text-sm"
                                            >
                                                Log in to Reserve
                                            </Link>
                                        )}
                                    </div>
                                )}
                                {/* Quick suitability strip */}
                                {badgeLabels.length > 0 && (
                                    <div className="mt-4 flex flex-wrap gap-2 text-xs font-inter text-dark-muted">
                                        {badgeLabels.map((label) => (
                                            <span
                                                key={label}
                                                className="inline-flex items-center rounded-full bg-cream-100 px-2.5 py-1 font-semibold uppercase tracking-wider"
                                            >
                                                {label}
                                            </span>
                                        ))}
                                    </div>
                                )}
                                {workshop.socialLinks && (
                                    <div className="flex items-center gap-3 mt-4">
                                        {workshop.socialLinks.instagram && (
                                            <a
                                                href={workshop.socialLinks.instagram}
                                                target="_blank"
                                                rel="noopener noreferrer"
                                                className="flex items-center gap-1.5 text-sm font-inter text-dark-muted hover:text-terracotta transition-colors bg-white px-3 py-1.5 rounded-lg border border-gray-100"
                                            >
                                                <MessageCircle className="w-4 h-4" />
                                                <span>Instagram</span>
                                            </a>
                                        )}
                                        {workshop.socialLinks.youtube && (
                                            <a
                                                href={workshop.socialLinks.youtube}
                                                target="_blank"
                                                rel="noopener noreferrer"
                                                className="flex items-center gap-1.5 text-sm font-inter text-dark-muted hover:text-terracotta transition-colors bg-white px-3 py-1.5 rounded-lg border border-gray-100"
                                            >
                                                <PlayCircle className="w-4 h-4" />
                                                <span>YouTube</span>
                                            </a>
                                        )}
                                        {workshop.socialLinks.website && (
                                            <a
                                                href={workshop.socialLinks.website}
                                                target="_blank"
                                                rel="noopener noreferrer"
                                                className="flex items-center gap-1.5 text-sm font-inter text-dark-muted hover:text-terracotta transition-colors bg-white px-3 py-1.5 rounded-lg border border-gray-100"
                                            >
                                                <Globe className="w-4 h-4" />
                                                <span>Website</span>
                                            </a>
                                        )}
                                    </div>
                                )}

                                {/* Share with friends */}
                                <div className="mt-4 pt-4 border-t border-clay/20">
                                    <p className="text-xs font-inter font-bold uppercase tracking-wider text-dark-muted mb-2">
                                        Share with friends
                                    </p>
                                    <SocialShareButtons
                                        title={workshop.title}
                                        date={formatDate(workshop.date)}
                                        city={workshop.city}
                                        // No "Only N spots left!" for a workshop nobody can book.
                                        seatsRemaining={bookingsClosed ? 0 : availableSeatCount}
                                        // Never the address bar: it may carry the visitor's ?coupon=.
                                        url={
                                            isMounted
                                                ? `${window.location.origin}${workshopPath}`
                                                : ""
                                        }
                                    />
                                </div>
                            </motion.div>

                            <hr className="my-8 border-clay/30" />

                            <motion.div
                                variants={staggerContainer}
                                initial={"hidden"}
                                whileInView={"visible"}
                                viewport={revealViewport}
                                className="space-y-6"
                            >
                                <motion.div
                                    variants={fadeInUp}
                                    transition={
                                        prefersReducedMotion ? { duration: 0 } : quickTransition
                                    }
                                    className="card-section"
                                >
                                    <span className="eyebrow-label">About</span>
                                    <h2 className="heading-sm font-inter mb-4">
                                        About this experience
                                    </h2>
                                    <div className="text-body whitespace-pre-line">
                                        {workshop.description}
                                    </div>
                                </motion.div>

                                <motion.div
                                    variants={fadeInUp}
                                    transition={
                                        prefersReducedMotion ? { duration: 0 } : quickTransition
                                    }
                                    className="card-section"
                                >
                                    <span className="eyebrow-label">Learn</span>
                                    <h2 className="heading-sm font-inter mb-4">
                                        What you will learn
                                    </h2>
                                    <ul className="space-y-3">
                                        {workshop.whatYouLearn.map((item, i) => (
                                            <li
                                                key={i}
                                                className="flex items-start gap-3 text-body"
                                            >
                                                <Check className="w-5 h-5 text-terracotta flex-shrink-0 mt-0.5" />{" "}
                                                {item}
                                            </li>
                                        ))}
                                    </ul>
                                </motion.div>

                                <motion.div
                                    variants={fadeInUp}
                                    transition={
                                        prefersReducedMotion ? { duration: 0 } : quickTransition
                                    }
                                    className="card-section"
                                >
                                    <span className="eyebrow-label">Included</span>
                                    <h2 className="heading-sm font-inter mb-4">
                                        {"What's included"}
                                    </h2>
                                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                                        {workshop.materialsProvided.map((item, i) => (
                                            <div
                                                key={i}
                                                className="flex items-center gap-3 bg-cream-200/50 rounded-xl px-4 py-3"
                                            >
                                                <div className="w-8 h-8 bg-terracotta/10 rounded-lg flex items-center justify-center flex-shrink-0">
                                                    <Check className="w-4 h-4 text-terracotta" />
                                                </div>
                                                <span className="text-sm font-inter text-dark-secondary">
                                                    {item}
                                                </span>
                                            </div>
                                        ))}
                                    </div>
                                </motion.div>

                                <motion.div
                                    variants={fadeInUp}
                                    transition={
                                        prefersReducedMotion ? { duration: 0 } : quickTransition
                                    }
                                    className="card-section"
                                >
                                    {/* Built only from this workshop's own fields. The text that was
                                        here was the same on every page and wrong for some (an ice
                                        plunge does not send you home "with something you made"). */}
                                    <span className="eyebrow-label">Snapshot</span>
                                    <h2 className="heading-sm font-inter mb-4">Key details</h2>
                                    <dl className="divide-y divide-clay/20 text-sm font-inter">
                                        {keyDetails.map((item) => (
                                            <div
                                                key={item.label}
                                                className="flex flex-col gap-0.5 py-2.5 first:pt-0 last:pb-0 sm:flex-row sm:gap-4"
                                            >
                                                <dt className="shrink-0 font-semibold text-dark sm:w-28">
                                                    {item.label}
                                                </dt>
                                                <dd className="min-w-0 text-dark-secondary">
                                                    {item.value}
                                                </dd>
                                            </div>
                                        ))}
                                    </dl>
                                </motion.div>

                                {/* Host info is shown immediately: no scroll-reveal animation. */}
                                <div className="card-section">
                                    <div className="flex items-start gap-4">
                                        <div className="relative w-16 h-16 rounded-full overflow-hidden flex-shrink-0 ring-2 ring-terracotta/20">
                                            {hostBadgeInitials ? (
                                                <span
                                                    aria-hidden="true"
                                                    className="flex h-full w-full items-center justify-center bg-terracotta/10 font-playfair text-xl font-semibold text-terracotta"
                                                >
                                                    {hostBadgeInitials}
                                                </span>
                                            ) : (
                                                // sizes: a 64px circle. Without it `fill` asked for
                                                // a full-width (up to 1200px) image, eagerly.
                                                <Image
                                                    src={hostAvatarSrc}
                                                    alt={workshop.hostName}
                                                    fill
                                                    sizes="64px"
                                                    className="object-cover"
                                                />
                                            )}
                                        </div>
                                        <div className="flex-1">
                                            <p className="font-playfair text-lg font-semibold text-dark">
                                                Hosted by {workshop.hostName}
                                            </p>
                                            {workshop.hostExperience && (
                                                <p className="text-xs font-inter font-semibold text-terracotta mt-0.5">
                                                    {workshop.hostExperience}
                                                </p>
                                            )}
                                            <p className="text-sm font-inter text-dark-muted mt-2 leading-relaxed">
                                                {workshop.hostBio}
                                            </p>
                                            {workshop.hostSocialLinks && (
                                                <div className="flex items-center gap-2 mt-3">
                                                    {workshop.hostSocialLinks.instagram && (
                                                        <a
                                                            href={
                                                                workshop.hostSocialLinks.instagram
                                                            }
                                                            target="_blank"
                                                            rel="noopener noreferrer"
                                                            className="p-2 bg-cream-100 rounded-lg hover:bg-terracotta/10 transition-colors"
                                                        >
                                                            <MessageCircle className="w-4 h-4 text-dark-muted" />
                                                        </a>
                                                    )}
                                                    {workshop.hostSocialLinks.youtube && (
                                                        <a
                                                            href={workshop.hostSocialLinks.youtube}
                                                            target="_blank"
                                                            rel="noopener noreferrer"
                                                            className="p-2 bg-cream-100 rounded-lg hover:bg-terracotta/10 transition-colors"
                                                        >
                                                            <PlayCircle className="w-4 h-4 text-dark-muted" />
                                                        </a>
                                                    )}
                                                    {workshop.hostSocialLinks.website && (
                                                        <a
                                                            href={workshop.hostSocialLinks.website}
                                                            target="_blank"
                                                            rel="noopener noreferrer"
                                                            className="p-2 bg-cream-100 rounded-lg hover:bg-terracotta/10 transition-colors flex items-center gap-1"
                                                        >
                                                            <Globe className="w-4 h-4 text-dark-muted" />
                                                        </a>
                                                    )}
                                                </div>
                                            )}
                                        </div>
                                    </div>
                                </div>

                                <motion.div
                                    variants={fadeInUp}
                                    transition={
                                        prefersReducedMotion ? { duration: 0 } : quickTransition
                                    }
                                    className="card-section"
                                >
                                    <span className="eyebrow-label">Location</span>
                                    <h2 className="heading-sm font-inter mb-4">
                                        Where: {wherePlace}
                                    </h2>
                                    <div className="relative overflow-hidden rounded-2xl border border-clay/30 bg-white shadow-soft mb-4">
                                        <iframe
                                            title={`Map for ${locationQuery}`}
                                            src={mapEmbedUrl}
                                            className="w-full h-72 border-0"
                                            loading="lazy"
                                            referrerPolicy="strict-origin-when-cross-origin"
                                        />
                                        <div className="pointer-events-none absolute inset-x-0 bottom-0 h-20 bg-gradient-to-t from-black/55 to-transparent" />
                                        <div className="absolute bottom-3 left-3 right-3 flex items-center justify-between gap-3 rounded-xl bg-white/95 p-3 shadow-soft">
                                            <div className="min-w-0">
                                                <p className="text-sm font-inter font-semibold text-dark truncate">
                                                    {venue || areaAndCity}
                                                </p>
                                                <p className="text-xs font-inter text-dark-muted truncate">
                                                    {workshop.city} &bull;{" "}
                                                    {workshop.eventAddress && !addressIsLink
                                                        ? workshop.eventAddress
                                                        : addressIsLink
                                                          ? "Directions on Google Maps"
                                                          : "Exact address sent upon booking"}
                                                </p>
                                            </div>
                                            <a
                                                href={mapOpenUrl}
                                                target="_blank"
                                                rel="noopener noreferrer"
                                                className="inline-flex items-center gap-1.5 rounded-full border border-gray-300 bg-white px-3 py-1.5 text-xs font-inter font-semibold text-dark hover:border-terracotta hover:text-terracotta transition-colors"
                                            >
                                                <MapPin className="w-3.5 h-3.5" />
                                                Open
                                            </a>
                                        </div>
                                    </div>

                                    {locationImages.length > 0 && (
                                        <div className="grid grid-cols-2 sm:grid-cols-3 gap-3 mt-4">
                                            {locationImages.map((img, i) => (
                                                <div
                                                    key={i}
                                                    className="relative aspect-[4/3] rounded-xl overflow-hidden border border-clay/30 shadow-sm"
                                                >
                                                    <Image
                                                        src={img}
                                                        alt={`${wherePlace} – venue photo ${i + 1}`}
                                                        fill
                                                        className="object-cover"
                                                        sizes="(max-width: 640px) 50vw, 33vw"
                                                    />
                                                </div>
                                            ))}
                                        </div>
                                    )}
                                </motion.div>

                                <motion.div
                                    variants={fadeInUp}
                                    transition={
                                        prefersReducedMotion ? { duration: 0 } : quickTransition
                                    }
                                >
                                    <WorkshopFAQ initialFaqs={initialFaqs} />
                                </motion.div>
                            </motion.div>
                        </div>

                        {/* ═══ RIGHT COLUMN - BOOKING SIDEBAR ═══ */}
                        <div className="hidden min-[900px]:block min-[900px]:self-start">
                            {isPastWorkshop ? (
                                <WorkshopPastEventSidebar
                                    workshopDate={workshop.date}
                                    formattedWorkshopTime={formattedWorkshopTime}
                                    workshopLocation={venueOrArea}
                                    workshopCity={workshop.city}
                                    nextStep={pastNextStep}
                                    notifyState={notifyState}
                                    notifyLoadingMode={notifyLoadingMode}
                                    notifyMessage={notifyMessage}
                                    notifyError={notifyError}
                                    onPastNotify={handlePastNotify}
                                />
                            ) : (
                                <WorkshopBookingSidebar
                                    workshopPrice={displayPrice}
                                    headline={headline}
                                    fromPrice={fromPrice}
                                    priceOptions={priceOptions}
                                    optionCounts={optionCounts}
                                    onStepOption={stepOption}
                                    workshopDate={workshop.date}
                                    formattedWorkshopTime={formattedWorkshopTime}
                                    workshopLocation={venueOrArea}
                                    maxSeats={workshop.maxSeats}
                                    guests={guests}
                                    setGuests={setGuests}
                                    availableSeatCount={availableSeatCount}
                                    seatAvailabilityLabel={seatAvailabilityLabel}
                                    isSoldOut={isSoldOut}
                                    isBookingClosed={isBookingClosed}
                                    bookingsClosed={bookingsClosed}
                                    quote={quote}
                                    earlyBirdLabel={earlyBirdOffer?.label ?? null}
                                    couponLabel={pricing.couponLabel}
                                    codeInPrice={pricing.codeInPrice}
                                    onRemoveCode={workshopCode.remove}
                                    offers={renderOffersPanel("sidebar")}
                                    user={user}
                                    bookingLoading={bookingLoading}
                                    holdError={holdError}
                                    loginRedirectHref={loginRedirectHref}
                                    onBooking={handleBooking}
                                    onShowCommunity={() => openCommunityModal("sidebar")}
                                />
                            )}
                        </div>
                    </div>
                </div>
            </div>

            {/* ═══ SOLD OUT SUGGESTIONS ═══ */}
            {isSoldOut && (
                <div className="section-padding mt-8">
                    <motion.div
                        variants={fadeInUp}
                        initial={"hidden"}
                        animate={"visible"}
                        transition={
                            prefersReducedMotion
                                ? { duration: 0 }
                                : { ...quickTransition, delay: 0.2 }
                        }
                        className="rounded-2xl border border-red-200 bg-red-50 p-6"
                    >
                        <h2 className="heading-sm font-inter text-red-800">
                            All spots are taken for this workshop
                        </h2>
                        <p className="mt-2 text-sm font-inter text-red-700">
                            Booking is closed for this event. Join our WhatsApp community to hear
                            about the next dates, or try one of these similar workshops with seats
                            available.
                        </p>
                        <button
                            type="button"
                            onClick={() => openCommunityModal("sold_out_panel")}
                            className="mt-4 inline-flex items-center justify-center rounded-full bg-emerald-700 px-5 py-2.5 text-sm font-inter font-bold text-white transition-colors hover:bg-emerald-800"
                        >
                            Join our WhatsApp community
                        </button>

                        {suggestedWorkshops.length > 0 ? (
                            <div className="mt-5 grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
                                {suggestedWorkshops.map((suggestion) => (
                                    <Link
                                        key={suggestion.id}
                                        href={`/workshop/${suggestion.id}`}
                                        className="rounded-xl border border-red-100 bg-white p-4 transition-colors hover:border-terracotta/40"
                                    >
                                        <p className="line-clamp-2 text-sm font-inter font-semibold text-dark">
                                            {suggestion.title}
                                        </p>
                                        <p className="mt-1 text-xs font-inter text-dark-muted">
                                            {formatDate(suggestion.date)} &bull; {suggestion.time}
                                        </p>
                                        <p className="mt-2 text-xs font-inter text-emerald-700">
                                            Seats available
                                        </p>
                                    </Link>
                                ))}
                            </div>
                        ) : (
                            <p className="mt-4 text-sm font-inter text-dark-secondary">
                                No similar workshops with open seats are available right now.
                            </p>
                        )}

                        <Link
                            href="/explore"
                            className="btn-secondary mt-5 inline-flex !py-2.5 !px-5 text-sm"
                        >
                            Explore All Workshops
                        </Link>
                    </motion.div>
                </div>
            )}

            {/* ═══ MOBILE PAST-EVENT PANEL ═══ */}
            {isPastWorkshop && (
                <div className="section-padding mt-8 min-[900px]:hidden">
                    <WorkshopPastEventSidebar
                        workshopDate={workshop.date}
                        formattedWorkshopTime={formattedWorkshopTime}
                        workshopLocation={venueOrArea}
                        workshopCity={workshop.city}
                        nextStep={pastNextStep}
                        notifyState={notifyState}
                        notifyLoadingMode={notifyLoadingMode}
                        notifyMessage={notifyMessage}
                        notifyError={notifyError}
                        onPastNotify={handlePastNotify}
                    />
                </div>
            )}

            {/* ═══ RELATED WORKSHOPS SECTION ═══ */}
            {similarWorkshops && similarWorkshops.length > 0 && (
                <section className="section-padding pt-16 pb-8 md:pb-16 lg:py-24 bg-cream-50">
                    <div className="max-w-[1200px] mx-auto">
                        <div className="flex items-center justify-between gap-6 mb-8 sm:mb-12">
                            <div>
                                <h2 className="heading-md md:heading-lg text-dark mb-3">
                                    Similar Workshops You Might Love
                                </h2>
                                <p className="text-body text-dark-muted">
                                    Continue your creative journey with these related experiences.
                                </p>
                            </div>
                            {/* The activity page when there is one: a stable, indexable URL,
                                where /explore canonicalises away. */}
                            <Link
                                href={topicLink?.href ?? "/explore"}
                                className="hidden sm:inline-flex items-center gap-2 text-right text-sm font-inter font-semibold text-terracotta hover:text-terracotta/80 transition-colors"
                            >
                                {topicLink
                                    ? `More ${topicLink.name.toLowerCase()} workshops in ${cityName}`
                                    : "Browse all"}{" "}
                                <ArrowRight className="w-4 h-4 shrink-0" />
                            </Link>
                        </div>

                        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-6 sm:gap-8">
                            {similarWorkshops.slice(0, 3).map((ws, idx) => (
                                <WorkshopCard
                                    key={ws.id}
                                    workshop={ws}
                                    todayIso={todayIso}
                                    index={idx}
                                    animateOnScroll
                                    offer={similarWorkshopOffers[ws.id] ?? null}
                                    bookingsClosed={closedSimilarIds.includes(ws.id)}
                                />
                            ))}
                        </div>

                        <div className="mt-8 text-center sm:hidden">
                            <Link
                                href={topicLink?.href ?? "/explore"}
                                className="btn-secondary w-full"
                            >
                                {topicLink
                                    ? `More ${topicLink.name.toLowerCase()} workshops in ${cityName}`
                                    : "Browse all workshops"}
                            </Link>
                        </div>
                    </div>
                </section>
            )}

            <Footer />

            {/* ═══ SOLD-OUT WHATSAPP COMMUNITY POPUP ═══ */}
            <WhatsAppCommunityModal
                open={showCommunityModal}
                onClose={() => {
                    setShowCommunityModal(false);
                    setCommunityModalVariant("sold_out");
                }}
                communityUrl={communityUrl}
                message={communityMessage}
                variant={communityModalVariant}
                source={
                    communityModalVariant === "notify" ? "notify_subscription" : "workshop_page"
                }
                workshopId={workshop.id}
            />

            {/* ═══ MOBILE STICKY BOOKING BAR ═══ */}
            <WorkshopMobileBookingBar
                isPastWorkshop={isPastWorkshop}
                isBookingClosed={isBookingClosed}
                bookingsClosed={bookingsClosed}
                isSoldOut={isSoldOut}
                workshopPrice={displayPrice}
                headline={headline}
                fromPrice={fromPrice}
                noSeatsChosen={canBookNow && noSeatsChosen}
                workshopDate={workshop.date}
                formattedWorkshopTime={formattedWorkshopTime}
                seatAvailabilityLabel={seatAvailabilityLabel}
                user={user}
                bookingLoading={bookingLoading}
                holdError={holdError}
                loginRedirectHref={loginRedirectHref}
                isMounted={isMounted}
                onBooking={handleBooking}
                onShowCommunity={() => openCommunityModal("mobile_bar")}
            />
        </div>
    );
}
