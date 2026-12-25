# Payment reconciliation review

After the additive migration is released using the normal release process,
the admin Payouts screen has a read-only queue of unresolved payment observations.
It lists at most 200 newest flagged records, not a financial statement. The webhook
also reports failures to monitoring. It does not backfill historical events.

- For a captured payment with no booking, compare the exact payment ID and
  provider status with the booking and refund records. If a booking exists on
  recheck, do not refund it merely because the original webhook found no row.
  If money remains captured and no booking exists, arrange the normal approved
  customer resolution through the payment support workflow. No automated refund
  or new charge is triggered by the review queue.
- For partial refunds, the observed cumulative refund (paise) is saved
  monotonically, and unpaid earning remains pending. A late capture does not
  make it available. Do not infer that an 80% refund means an 80% reduction of
  the host share: discounts, platform fee and host agreements may differ.
  Keep paid ledger history intact; already paid earnings require manual review.
- For approved settlement, determine the host and platform allocation with the
  accounting owner, verify any prior paid transfer, and add a separately
  authorized audited adjustment/release workflow. Do not manually edit live SQL
  or pay a pending earning to work around this guard. The code does not yet
  implement a discretionary partial refund allocation or release action.
- Full refunds use the existing atomic booking/seat/earning reversal function.
  A full refund of a previously paid earning remains a review case.
- Test exclusively with isolated services and synthetic fixtures before promotion;
  never dispatch real payments from preview. No migration is applied by this change.
