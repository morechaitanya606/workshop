export type WorkshopApprovalStatus = "pending" | "approved" | "rejected";

function getErrorMessage(error: unknown) {
    if (typeof error === "string") return error;
    if (error && typeof error === "object" && "message" in error) {
        return String((error as { message?: unknown }).message || "");
    }
    return "";
}

export function isMissingColumnError(error: unknown) {
    const message = getErrorMessage(error).toLowerCase();

    return (
        message.includes("schema cache") ||
        (message.includes("column") && message.includes("does not exist")) ||
        (message.includes("could not find") && message.includes("column")) ||
        (message.includes("relation") && message.includes("does not exist"))
    );
}

export function isMissingApprovalStatusColumnError(error: unknown) {
    return (
        getErrorMessage(error).toLowerCase().includes("approval_status") &&
        isMissingColumnError(error)
    );
}

export function getWorkshopApprovalStatus(value: unknown): WorkshopApprovalStatus {
    return value === "pending" || value === "rejected" || value === "approved" ? value : "approved";
}

export function withoutApprovalStatus<T extends Record<string, unknown>>(
    value: T
): Omit<T, "approval_status"> {
    const { approval_status: _approvalStatus, ...rest } = value;
    return rest;
}

/**
 * The row without columns a not-yet-migrated database may lack, for the retry after a missing
 * column error. `price_options` is dropped only when it holds no options: a workshop WITH
 * options must never be saved without them (every guest would pay the lowest price), so that
 * retry fails and the "apply the migration" error reaches the admin instead.
 */
export function withoutNewColumns<T extends Record<string, unknown>>(value: T): any {
    const {
        approval_status,
        badge_labels,
        event_address,
        latitude,
        longitude,
        location_images,
        early_bird_enabled,
        early_bird_discount_type,
        early_bird_discount_value,
        early_bird_days_after_listing,
        price_options,
        ...rest
    } = value as any;
    if (Array.isArray(price_options) && price_options.length > 0) {
        return { ...rest, price_options };
    }
    return rest;
}

/** True when a write failed because the database has no price-options columns yet. */
export function isMissingPriceOptionsColumnError(error: unknown) {
    return (
        getErrorMessage(error).toLowerCase().includes("price_option") && isMissingColumnError(error)
    );
}

/** Shown when a workshop with price options is saved before the migration is applied. */
export const PRICE_OPTIONS_MIGRATION_MESSAGE =
    "Price options need a database update that has not been applied yet (migration 20261207120000_workshop_price_options). Save without options, or apply the migration first.";
