# Payment reconciliation review

After the additive migration is released via the normal release process,
Admin → Payouts shows a review queue of unresolved provider observations (at most
200 newest flagged cases, not a financial statement). No historic events are backfilled.

## Unpaid partial refunds

1. Compare the exact payment, confirmed booking, captured amount and cumulative
   refunds in Razorpay. Obtain the approved host net/platform-fee allocation
   and an accounting reference. The allocation is not inferred from the refund
   percentage: discounts, fees and host agreements can differ.
2. Enter approved **whole paise** values (₹1 = 100 paise) in the queue, each no
   greater than the current held ledger amount. Review the explicit confirmation
   and submit. The admin endpoint fetches provider state read-only, then the
   database verifies the current booking, refund and earning snapshots under
   locks. A changed amount or failed lookup means refresh and review again.
3. An eligible unpaid pending earning becomes available for the reviewed net
   amount (zero-net stays pending at zero). No payout is created. The append-only
   payment_reconciliation_reviews audit records before/after values, payment and
   earning IDs, reference, admin and review time. The reviewed cumulative refund
   watermark prevents duplicate/older refund events from reopening the hold; a
   higher cumulative refund reopens review and holds any remaining unpaid amount.

## Captures missing a booking

If a booking is later found, the queue offers a verification action only for a
confirmed booking with no recorded refund. It reads Razorpay and verifies exact
amount/status/currency, matching booking gross, and normal host credit where a host
exists. No adjustment or money transfer is made; the reference is audited.

If captured funds remain but there is no confirmed booking, resolve through
payment support. Any actual capture/refund or customer arrangement requires
separate authorization. Do not close it simply because a log exists.

## Paid history and full refunds

Full refunds use the existing atomic booking/seat/earning reversal and leave paid
host history intact. A refund of an already paid earning is a manual clawback
case. This queue does not let anyone rewrite a paid earning or fabricate an
adjustment, nor does it acknowledge a paid/clawback case as resolved; a separate
approved accounting workflow is required.

The review endpoint never calls provider refund or transfer methods. The ordinary
manual payout operation remains separate. Use isolated services and synthetic
fixtures before promotion; never dispatch real payments from preview or apply a
migration solely for testing.

## Offline database regression

The standalone `app/scripts/test-payment-reconciliation-db.mjs` fixture creates a
fresh in-memory PostgreSQL/WASM database (tested with PGlite 0.6.4), a minimal
synthetic schema and the actual reconciliation, refund and payout SQL from this
repository. It does **not** read any Supabase or Razorpay configuration. With a
separate installation of `@electric-sql/pglite@0.6.4`, run from the repository root:

```sh
PGLITE_MODULE=/path/to/isolated/node_modules/@electric-sql/pglite/dist/index.js \
  node app/scripts/test-payment-reconciliation-db.mjs
```

It checks stale/invalid approval rejection, audit snapshots, release of reviewed
unpaid earnings, replay/new-refund behavior, one-time full refunds, orphan
capture verification, paid-history preservation and RPC grants. This is a
fixture with a stub for the pre-existing service-role helper; it does not
replace isolated full-Supabase integration and concurrency testing before release.
