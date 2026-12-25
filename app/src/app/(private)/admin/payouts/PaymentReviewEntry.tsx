"use client";
import { useId, useState } from "react";
import {
    resolveAdminPaymentReconciliation,
    toApiErrorMessage,
    type AdminPaymentReconciliation,
} from "@/lib/api-client";
import type { PaymentReviewInput } from "@/lib/payment-review";
export function formatPayoutCurrency(rupees: number) {
    return new Intl.NumberFormat("en-IN", {
        style: "currency",
        currency: "INR",
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
    }).format(rupees);
}

function parsePaise(value: string) {
    return /^\d+$/.test(value) && Number.isSafeInteger(Number(value)) ? Number(value) : null;
}

export default function PaymentReviewEntry({
    entry,
    accessToken,
    onResolved,
}: {
    entry: AdminPaymentReconciliation;
    accessToken?: string;
    onResolved: () => void;
}) {
    const id = useId();
    const [amount, setAmount] = useState("");
    const [fee, setFee] = useState("");
    const [reference, setReference] = useState("");
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);

    const captured = Number(entry.payment_paise);
    const refunded = Number(entry.refunded_paise);
    const expectedAmount =
        entry.earning_amount_paise === null ? null : Number(entry.earning_amount_paise);
    const expectedFee = entry.earning_fee_paise === null ? null : Number(entry.earning_fee_paise);
    const partial =
        entry.booking_status === "confirmed" &&
        refunded > 0 &&
        refunded < captured &&
        entry.earning_status === "pending" &&
        entry.earning_id &&
        expectedAmount !== null &&
        expectedFee !== null;
    const missing = entry.missing_capture && entry.booking_status === "confirmed" && refunded === 0;
    const adjustedAmount = parsePaise(amount);
    const adjustedFee = parsePaise(fee);
    const validPartial =
        partial &&
        adjustedAmount !== null &&
        adjustedFee !== null &&
        adjustedAmount <= expectedAmount! &&
        adjustedFee <= expectedFee!;
    const valid =
        (validPartial || missing) &&
        reference.trim().length >= 5 &&
        reference.trim().length <= 1000;
    const disabled = !accessToken || busy || !valid;

    const submit = async () => {
        if (disabled || !accessToken) return;
        const common = {
            paymentId: entry.payment_id,
            expectedPaymentPaise: captured,
            expectedRefundedPaise: refunded,
            reference: reference.trim(),
        };
        let body: PaymentReviewInput;
        if (
            validPartial &&
            entry.earning_id &&
            expectedAmount !== null &&
            expectedFee !== null &&
            adjustedAmount !== null &&
            adjustedFee !== null
        ) {
            body = {
                ...common,
                action: "partial_refund",
                expectedEarningId: entry.earning_id,
                expectedAmountPaise: expectedAmount,
                expectedFeePaise: expectedFee,
                adjustedAmountPaise: adjustedAmount,
                adjustedFeePaise: adjustedFee,
            };
        } else if (missing) {
            body = { ...common, action: "missing_capture" };
        } else return;

        const message =
            body.action === "partial_refund"
                ? `Approve reviewed host net ${formatPayoutCurrency(body.adjustedAmountPaise / 100)} and platform fee ${formatPayoutCurrency(body.adjustedFeePaise / 100)} on ${entry.payment_id}? This releases only the reviewed unpaid balance for later manual payout; no money is transferred.`
                : `Verify payment ${entry.payment_id} against Razorpay and its existing booking? No payment or refund is issued.`;
        if (!window.confirm(message)) return;
        setBusy(true);
        setError(null);
        try {
            await resolveAdminPaymentReconciliation(accessToken, body);
            onResolved();
        } catch (err) {
            setError(
                toApiErrorMessage(err, "Unable to record payment review. Refresh and verify again.")
            );
        } finally {
            setBusy(false);
        }
    };

    return (
        <li className="break-words rounded-lg bg-white p-3">
            <strong>{entry.payment_id}</strong> · captured {formatPayoutCurrency(captured / 100)} ·
            refunded {formatPayoutCurrency(refunded / 100)} ·
            {entry.booking_exists ? " Booking found" : " No booking found"}
            <p className="mt-1 text-sm">Earning status: {entry.earning_status ?? "not recorded"}</p>
            {partial || missing ? (
                <div className="mt-3 space-y-2">
                    {partial && (
                        <>
                            <p>
                                Enter reviewed amounts in whole paise (₹1 = 100 paise), not a
                                guessed allocation. Neither amount may exceed the current held
                                ledger amount.
                            </p>
                            <label htmlFor={id + "-net"} className="block">
                                Approved host net (paise; maximum {expectedAmount})
                            </label>
                            <input
                                id={id + "-net"}
                                type="text"
                                inputMode="numeric"
                                value={amount}
                                onChange={(e) => setAmount(e.target.value)}
                                className="w-full rounded border px-2 py-1"
                            />
                            <label htmlFor={id + "-fee"} className="block">
                                Approved platform fee (paise; maximum {expectedFee})
                            </label>
                            <input
                                id={id + "-fee"}
                                type="text"
                                inputMode="numeric"
                                value={fee}
                                onChange={(e) => setFee(e.target.value)}
                                className="w-full rounded border px-2 py-1"
                            />
                        </>
                    )}
                    <label htmlFor={id + "-reference"} className="block">
                        Required accounting review reference / note
                    </label>
                    <textarea
                        id={id + "-reference"}
                        value={reference}
                        maxLength={1000}
                        onChange={(e) => setReference(e.target.value)}
                        className="w-full rounded border px-2 py-1"
                    />
                    {error && (
                        <p role="alert" className="text-red-700">
                            {error}
                        </p>
                    )}
                    <button
                        type="button"
                        className="btn-primary disabled:opacity-50 disabled:cursor-not-allowed"
                        disabled={disabled}
                        onClick={() => void submit()}
                    >
                        {busy
                            ? "Verifying…"
                            : partial
                              ? "Approve reviewed ledger adjustment"
                              : "Verify existing booking"}
                    </button>
                </div>
            ) : (
                <p className="mt-2">
                    Manual review required. No payment or paid earning can be edited here.
                </p>
            )}
        </li>
    );
}
