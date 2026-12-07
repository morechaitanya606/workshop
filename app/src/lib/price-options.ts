/**
 * Price options: one workshop, several prices, e.g. a bread workshop with "With sugar" at
 * Rs 1,200 and "Without sugar" at Rs 1,000. Each guest picks one option, so a booking of three
 * can be 2 x "With sugar" + 1 x "Without sugar".
 *
 * Storage (supabase/migrations/20261207120000_workshop_price_options.sql):
 *  - workshops.price_options       jsonb array of { id, label, price }; [] = a plain price
 *  - booking_holds.price_option_counts  jsonb object { optionId: guests }, written by the hold
 *                                    route; the counts add up to the hold's guests
 *  - bookings.price_options        jsonb snapshot [{ id, label, price, guests }] written by
 *                                    confirm_booking_from_hold
 *
 * `workshops.price` stays the lowest option price, so every surface that only knows one price
 * (cards, listings, JSON-LD, the chatbot) shows a price somebody can really book ("from").
 *
 * Pure and client-safe. The rules here MUST match confirm_booking_from_hold, which recomputes
 * the subtotal from the hold's counts after the payment is captured and raises on any
 * difference (that ends in a refund).
 */

/** A workshop has no options, or between 2 and this many. */
export const MAX_PRICE_OPTIONS = 10;
export const MIN_PRICE_OPTIONS = 2;
export const PRICE_OPTION_LABEL_MAX = 60;
export const PRICE_OPTION_MAX_PRICE = 1_000_000;

/** Option ids: short, URL-safe, stable across edits (a held seat refers to one by id). */
export const PRICE_OPTION_ID_PATTERN = /^[A-Za-z0-9_-]{1,40}$/;

export type PriceOption = {
    id: string;
    label: string;
    /** Price per guest, whole rupees, > 0. */
    price: number;
};

/** Guests per option id. Ids not listed mean 0. */
export type PriceOptionCounts = Record<string, number>;

export type PriceOptionLine = PriceOption & {
    guests: number;
    /** price x guests */
    amount: number;
};

/** Why a set of counts cannot be booked. Named after the RPC's exceptions. */
export type PriceOptionCountsProblem =
    | "PRICE_OPTION_REQUIRED"
    | "PRICE_OPTION_UNKNOWN"
    | "PRICE_OPTION_GUESTS_MISMATCH";

function isWholePositive(value: unknown, max: number): value is number {
    return typeof value === "number" && Number.isInteger(value) && value > 0 && value <= max;
}

/**
 * The options stored on a workshop, read strictly: [] for no options (null, undefined, []),
 * null when the value is malformed (not an array, a bad element, a repeated id). A list this
 * code cannot read exactly is never priced: the RPC would refuse it.
 */
export function parsePriceOptions(raw: unknown): PriceOption[] | null {
    if (raw === null || raw === undefined) return [];
    if (!Array.isArray(raw)) return null;
    const seen = new Set<string>();
    const options: PriceOption[] = [];
    for (const item of raw) {
        if (!item || typeof item !== "object" || Array.isArray(item)) return null;
        const record = item as Record<string, unknown>;
        const id = record.id;
        const label = record.label;
        const price = record.price;
        if (typeof id !== "string" || !PRICE_OPTION_ID_PATTERN.test(id)) return null;
        if (typeof label !== "string" || !label.trim()) return null;
        if (!isWholePositive(price, PRICE_OPTION_MAX_PRICE)) return null;
        if (seen.has(id)) return null;
        seen.add(id);
        options.push({ id, label: label.trim(), price });
    }
    return options;
}

/** parsePriceOptions for display: a malformed list reads as "no options" (the plain price). */
export function readPriceOptions(raw: unknown): PriceOption[] {
    return parsePriceOptions(raw) ?? [];
}

export function hasPriceOptions(options: ReadonlyArray<PriceOption> | null | undefined): boolean {
    return Array.isArray(options) && options.length > 0;
}

/** The lowest option price, or null without options. */
export function minPriceOptionPrice(
    options: ReadonlyArray<PriceOption> | null | undefined
): number | null {
    if (!hasPriceOptions(options)) return null;
    return Math.min(...(options as PriceOption[]).map((option) => option.price));
}

/** True when the options do not all cost the same (the page then says "from"). */
export function priceOptionsVary(options: ReadonlyArray<PriceOption> | null | undefined): boolean {
    if (!hasPriceOptions(options)) return false;
    const prices = new Set((options as PriceOption[]).map((option) => option.price));
    return prices.size > 1;
}

/**
 * Counts read leniently from JSON or a request body: an object of id -> whole number >= 0.
 * Null when it is not such an object. Zero entries are dropped.
 */
export function parsePriceOptionCounts(raw: unknown): PriceOptionCounts | null {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const counts: PriceOptionCounts = {};
    for (const [id, value] of Object.entries(raw as Record<string, unknown>)) {
        if (!PRICE_OPTION_ID_PATTERN.test(id)) return null;
        if (typeof value !== "number" || !Number.isInteger(value) || value < 0) return null;
        if (value > 0) counts[id] = value;
    }
    return counts;
}

export function sumPriceOptionCounts(counts: PriceOptionCounts | null | undefined): number {
    if (!counts) return 0;
    return Object.values(counts).reduce((sum, value) => sum + (Number(value) || 0), 0);
}

/**
 * Null when the counts can be booked for this many guests, otherwise why not. Same checks as
 * confirm_booking_from_hold: every id is one of the options, and the counts add up to the
 * guests.
 */
export function priceOptionCountsProblem(
    options: ReadonlyArray<PriceOption>,
    counts: PriceOptionCounts | null | undefined,
    guests: number
): PriceOptionCountsProblem | null {
    if (!counts || sumPriceOptionCounts(counts) <= 0) return "PRICE_OPTION_REQUIRED";
    const ids = new Set(options.map((option) => option.id));
    for (const [id, value] of Object.entries(counts)) {
        if (!ids.has(id) || !Number.isInteger(value) || value < 0) return "PRICE_OPTION_UNKNOWN";
    }
    if (sumPriceOptionCounts(counts) !== guests) return "PRICE_OPTION_GUESTS_MISMATCH";
    return null;
}

/** One line per chosen option (guests > 0), in the workshop's option order. */
export function priceOptionLines(
    options: ReadonlyArray<PriceOption>,
    counts: PriceOptionCounts | null | undefined
): PriceOptionLine[] {
    if (!counts) return [];
    return options
        .map((option) => {
            const guests = Math.max(0, Math.trunc(Number(counts[option.id]) || 0));
            return { ...option, guests, amount: option.price * guests };
        })
        .filter((line) => line.guests > 0);
}

/** Sum of price x guests over the chosen options. */
export function priceOptionsSubtotal(
    options: ReadonlyArray<PriceOption>,
    counts: PriceOptionCounts | null | undefined
): number {
    return priceOptionLines(options, counts).reduce((sum, line) => sum + line.amount, 0);
}

/** Only known ids with a count above zero. */
export function cleanPriceOptionCounts(
    options: ReadonlyArray<PriceOption>,
    counts: PriceOptionCounts | null | undefined
): PriceOptionCounts {
    const clean: PriceOptionCounts = {};
    for (const line of priceOptionLines(options, counts)) clean[line.id] = line.guests;
    return clean;
}

/** All guests on the first option: the starting choice on the workshop page. */
export function defaultPriceOptionCounts(
    options: ReadonlyArray<PriceOption>,
    guests: number
): PriceOptionCounts {
    if (!hasPriceOptions(options) || guests <= 0) return {};
    return { [options[0].id]: guests };
}

/**
 * Counts for the booking URL: "id:2,id2:1" (ids are URL-safe). Empty string for none.
 */
export function encodePriceOptionCounts(counts: PriceOptionCounts | null | undefined): string {
    if (!counts) return "";
    return Object.entries(counts)
        .filter(([, value]) => Number(value) > 0)
        .map(([id, value]) => `${id}:${value}`)
        .join(",");
}

/** The reverse of encodePriceOptionCounts. Null for unreadable text, {} for empty. */
export function decodePriceOptionCounts(text: string | null | undefined): PriceOptionCounts | null {
    if (!text) return {};
    const counts: Record<string, number> = {};
    for (const part of text.split(",")) {
        const match = /^([A-Za-z0-9_-]{1,40}):(\d{1,3})$/.exec(part.trim());
        if (!match) return null;
        counts[match[1]] = (counts[match[1]] ?? 0) + Number(match[2]);
    }
    return parsePriceOptionCounts(counts);
}

/** "2 x With sugar, 1 x Without sugar" */
export function describePriceOptionLines(lines: ReadonlyArray<{ label: string; guests: number }>) {
    return lines.map((line) => `${line.guests} × ${line.label}`).join(", ");
}

/**
 * The snapshot stored on a booking (bookings.price_options), read for display. [] when the
 * booking has none or it cannot be read.
 */
export function readBookingPriceOptions(raw: unknown): PriceOptionLine[] {
    if (!Array.isArray(raw)) return [];
    const lines: PriceOptionLine[] = [];
    for (const item of raw) {
        if (!item || typeof item !== "object") continue;
        const record = item as Record<string, unknown>;
        const label = typeof record.label === "string" ? record.label.trim() : "";
        const price = Number(record.price);
        const guests = Number(record.guests);
        if (!label || !Number.isFinite(price) || !Number.isInteger(guests) || guests <= 0) {
            continue;
        }
        lines.push({
            id: typeof record.id === "string" ? record.id : label,
            label,
            price,
            guests,
            amount: price * guests,
        });
    }
    return lines;
}

/** A new option id for the form editor: "opt_" + 8 random base-36 characters. */
export function newPriceOptionId(random: () => number = Math.random): string {
    let suffix = "";
    while (suffix.length < 8) {
        suffix += Math.floor(random() * 36).toString(36);
    }
    return `opt_${suffix.slice(0, 8)}`;
}
