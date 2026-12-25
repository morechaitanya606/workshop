-- Provider amounts are stored in integer paise, independently of historical booking gross.
-- Partial refunds do not imply an allocation across service fee, discounts and host share.
-- Freeze their unpaid earning until an operator reconciles the allocation; preserve paid history.
create table if not exists public.payment_reconciliation (
    payment_id text primary key,
    payment_paise bigint not null check (payment_paise > 0),
    refunded_paise bigint not null check (refunded_paise >= 0 and refunded_paise <= payment_paise),
    missing_capture boolean not null default false,
    review_required boolean not null default false,
    reviewed_refunded_paise bigint check (reviewed_refunded_paise >= 0 and reviewed_refunded_paise <= refunded_paise),
    capture_verified_at timestamptz,
    updated_at timestamptz not null default now()
);
alter table public.payment_reconciliation enable row level security;
revoke all on public.payment_reconciliation from public, anon, authenticated;
grant select, insert, update on public.payment_reconciliation to service_role;

-- Serialize a late earning insert with refund observation: if the webhook refund arrives
-- before capture earns, that credit must not subsequently become available to pay.
create or replace function private.hold_refunded_payment_earning()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
#variable_conflict use_column
declare
    v_payment text;
    v_amount bigint;
    v_refunded bigint;
begin
    select b.payment_intent_id into v_payment from public.bookings b where b.id = new.booking_id;
    if v_payment is not null then
        perform pg_advisory_xact_lock(hashtextextended(v_payment, 0));
        select r.payment_paise, r.refunded_paise into v_amount, v_refunded
        from public.payment_reconciliation r where r.payment_id = v_payment;
        if v_refunded > 0 then
            new.status := 'pending';
            if v_refunded = v_amount then
                new.amount := 0;
                new.fee_deducted := 0;
            end if;
        end if;
    end if;
    return new;
end;
$$;
revoke all on function private.hold_refunded_payment_earning() from public, anon, authenticated;
drop trigger if exists hold_refunded_payment_earning on public.host_earnings;
create trigger hold_refunded_payment_earning before insert on public.host_earnings
for each row execute function private.hold_refunded_payment_earning();

create or replace function public.record_payment_reconciliation(
    p_payment_id text,
    p_payment_paise bigint,
    p_refunded_paise bigint,
    p_missing_capture boolean,
    p_apply_refund boolean
)
returns table (booking_id uuid, workshop_id text, guests integer, earning_was_paid boolean)
language plpgsql
security definer
set search_path = public
as $$
#variable_conflict use_column
declare
    v_refunded bigint;
    v_amount bigint;
    v_missing boolean;
    v_paid boolean;
    v_reviewed bigint;
    v_capture_verified timestamptz;
    v_prior_missing boolean;
    v_refund_unreviewed boolean;
begin
    perform public.assert_service_role();
    if p_payment_id is null or btrim(p_payment_id) = '' or
        p_payment_paise is null or p_payment_paise <= 0 or
        p_refunded_paise is null or p_refunded_paise < 0 or p_refunded_paise > p_payment_paise then
        raise exception 'INVALID_PAYMENT_OBSERVATION';
    end if;

    perform pg_advisory_xact_lock(hashtextextended(p_payment_id, 0));
    select r.payment_paise, r.refunded_paise, r.reviewed_refunded_paise,
        r.capture_verified_at, r.missing_capture
    into v_amount, v_refunded, v_reviewed, v_capture_verified, v_prior_missing
    from public.payment_reconciliation r where r.payment_id = p_payment_id
    for update;
    if found and v_amount <> p_payment_paise then
        raise exception 'PAYMENT_AMOUNT_CHANGED';
    end if;
    v_refunded := greatest(coalesce(v_refunded, 0), p_refunded_paise);
    v_missing := not exists (
        select 1 from public.bookings b where b.payment_intent_id = p_payment_id
    ) or ((p_missing_capture or coalesce(v_prior_missing, false)) and v_capture_verified is null);
    v_refund_unreviewed := v_refunded > coalesce(v_reviewed, 0);

    -- Full refunds release seats and reverse unpaid credit via the existing transaction.
    if p_apply_refund and v_refunded = p_payment_paise then
        return query select * from public.refund_booking(p_payment_id);
    elsif v_refund_unreviewed then
        update public.host_earnings e set status = 'pending'
        from public.bookings b
        where b.id = e.booking_id and b.payment_intent_id = p_payment_id
            and e.status = 'available';
    end if;

    -- If an operator already paid, preserve the paid ledger and surface manual review.
    v_paid := exists (
        select 1 from public.host_earnings e join public.bookings b on b.id = e.booking_id
        where b.payment_intent_id = p_payment_id and e.status = 'paid'
    );
    insert into public.payment_reconciliation (
        payment_id, payment_paise, refunded_paise, missing_capture, review_required
    ) values (
        p_payment_id, p_payment_paise, v_refunded,
        v_missing,
        (v_missing and v_refunded < p_payment_paise)
        or (v_refund_unreviewed and (v_refunded < p_payment_paise or v_paid))
    )
    on conflict (payment_id) do update set
        refunded_paise = excluded.refunded_paise,
        missing_capture = excluded.missing_capture,
        review_required = excluded.review_required,
        updated_at = now();
end;
$$;
revoke all on function public.record_payment_reconciliation(text, bigint, bigint, boolean, boolean)
from public, anon, authenticated;
grant execute on function public.record_payment_reconciliation(text, bigint, bigint, boolean, boolean)
to service_role;

-- Read-only review queue. No credentials or customer contact data are exposed.
create or replace function public.list_payment_reconciliation()
returns table (
    payment_id text,
    payment_paise bigint,
    refunded_paise bigint,
    missing_capture boolean,
    booking_exists boolean,
    booking_status text,
    earning_id uuid,
    earning_status text,
    earning_amount_paise bigint,
    earning_fee_paise bigint,
    updated_at timestamptz
)
language sql
stable
security definer
set search_path = public
as $$
    select r.payment_id, r.payment_paise, r.refunded_paise, r.missing_capture,
        b.id is not null, b.status::text, e.id, e.status::text,
        (e.amount * 100)::bigint, (e.fee_deducted * 100)::bigint,
        r.updated_at
    from public.payment_reconciliation r
    left join public.bookings b on b.payment_intent_id = r.payment_id
    left join public.host_earnings e on e.booking_id = b.id
    where r.review_required
    order by r.updated_at desc, r.payment_id
    limit 200
$$;
revoke all on function public.list_payment_reconciliation() from public, anon, authenticated;
grant execute on function public.list_payment_reconciliation() to service_role;

-- A captured response can become stale while checkout is writing the booking.
-- If a full refund arrived first, refuse the insertion in the same transaction
-- as seat consumption, rather than creating a fresh paid booking on refunded money.
create or replace function private.reject_fully_refunded_booking()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
    if new.payment_intent_id is not null and new.status = 'confirmed' then
        perform pg_advisory_xact_lock(hashtextextended(new.payment_intent_id, 0));
        if exists (
            select 1 from public.payment_reconciliation r
            where r.payment_id = new.payment_intent_id and r.refunded_paise = r.payment_paise
        ) then
            raise exception 'PAYMENT_ALREADY_REFUNDED';
        end if;
    end if;
    return new;
end;
$$;
revoke all on function private.reject_fully_refunded_booking() from public, anon, authenticated;
drop trigger if exists reject_fully_refunded_booking on public.bookings;
create trigger reject_fully_refunded_booking before insert on public.bookings
for each row execute function private.reject_fully_refunded_booking();

-- Append-only audit facts. Only the service-role admin endpoint can write via the RPC.
create table if not exists public.payment_reconciliation_reviews (
    id uuid primary key default gen_random_uuid(),
    payment_id text not null references public.payment_reconciliation(payment_id),
    admin_id uuid not null references auth.users(id),
    action text not null check (action in ('partial_refund', 'missing_capture')),
    reference_note text not null check (length(btrim(reference_note)) between 5 and 1000),
    reviewed_refunded_paise bigint not null check (reviewed_refunded_paise >= 0),
    booking_id uuid not null references public.bookings(id),
    earning_id uuid references public.host_earnings(id),
    before_amount_paise bigint,
    before_fee_paise bigint,
    after_amount_paise bigint,
    after_fee_paise bigint,
    before_earning_status text,
    after_earning_status text,
    created_at timestamptz not null default now()
);
alter table public.payment_reconciliation_reviews enable row level security;
revoke all on public.payment_reconciliation_reviews from public, anon, authenticated;
grant select on public.payment_reconciliation_reviews to service_role;
create index if not exists idx_payment_reconciliation_reviews_payment
    on public.payment_reconciliation_reviews(payment_id);

create or replace function public.resolve_payment_reconciliation(
    p_payment_id text,
    p_action text,
    p_expected_payment_paise bigint,
    p_expected_refunded_paise bigint,
    p_expected_earning_id uuid,
    p_expected_amount_paise bigint,
    p_expected_fee_paise bigint,
    p_adjusted_amount_paise bigint,
    p_adjusted_fee_paise bigint,
    p_reference text,
    p_admin uuid
)
returns uuid
language plpgsql security definer set search_path = public
as $$
#variable_conflict use_column
declare
    v_case public.payment_reconciliation%rowtype;
    v_booking public.bookings%rowtype;
    v_earning public.host_earnings%rowtype;
    v_host uuid;
    v_review_id uuid;
    v_after_status text;
begin
    perform public.assert_service_role();
    if p_admin is null or p_reference is null or length(btrim(p_reference)) not between 5 and 1000
       or p_action is null or p_action not in ('partial_refund', 'missing_capture') then
        raise exception 'INVALID_RECONCILIATION_REVIEW';
    end if;
    perform pg_advisory_xact_lock(hashtextextended(p_payment_id, 0));
    select * into v_case from public.payment_reconciliation r where r.payment_id = p_payment_id for update;
    if not found or not v_case.review_required
       or p_expected_payment_paise is distinct from v_case.payment_paise
       or p_expected_refunded_paise is distinct from v_case.refunded_paise then
        raise exception 'STALE_RECONCILIATION_REVIEW';
    end if;

    -- Lock payment -> booking -> earning, matching record/refund ordering.
    select * into v_booking from public.bookings b where b.payment_intent_id = p_payment_id for update;
    if not found or v_booking.status <> 'confirmed' or
       v_booking.total * 100 is distinct from v_case.payment_paise then
        raise exception 'BOOKING_NOT_VERIFIED';
    end if;
    select w.host_id into v_host from public.workshops w where w.id = v_booking.workshop_id;
    select * into v_earning from public.host_earnings e where e.booking_id = v_booking.id for update;

    if p_action = 'partial_refund' then
        if v_case.refunded_paise <= coalesce(v_case.reviewed_refunded_paise, 0)
           or v_case.refunded_paise >= v_case.payment_paise
           or v_earning.id is null or v_earning.status <> 'pending' or v_earning.payout_id is not null then
            raise exception 'EARNING_NOT_REVIEWABLE';
        end if;
        if p_expected_earning_id is distinct from v_earning.id
           or p_expected_amount_paise is distinct from (v_earning.amount * 100)::bigint
           or p_expected_fee_paise is distinct from (v_earning.fee_deducted * 100)::bigint then
            raise exception 'STALE_EARNING_SNAPSHOT';
        end if;
        if p_adjusted_amount_paise is null or p_adjusted_fee_paise is null
           or p_adjusted_amount_paise < 0 or p_adjusted_fee_paise < 0
           or p_adjusted_amount_paise > p_expected_amount_paise
           or p_adjusted_fee_paise > p_expected_fee_paise then
            raise exception 'INVALID_REVIEWED_AMOUNTS';
        end if;
        update public.host_earnings e set
            amount = p_adjusted_amount_paise::numeric / 100,
            fee_deducted = p_adjusted_fee_paise::numeric / 100,
            status = case when p_adjusted_amount_paise > 0 then 'available'::public.earning_status
                          else 'pending'::public.earning_status end
        where e.id = v_earning.id;
        v_after_status := case when p_adjusted_amount_paise > 0 then 'available' else 'pending' end;
    else
        -- Only a verified, unpaid-in-provider-refund sense, complete booking can close
        -- an orphan capture without performing a financial adjustment.
        if not v_case.missing_capture or v_case.refunded_paise <> 0
           or (v_host is not null and (v_earning.id is null or v_earning.status not in ('available','paid'))) then
            raise exception 'CAPTURE_STILL_UNRESOLVED';
        end if;
        if p_expected_earning_id is not null or p_expected_amount_paise is not null or
           p_expected_fee_paise is not null or p_adjusted_amount_paise is not null or
           p_adjusted_fee_paise is not null then
            raise exception 'INVALID_RECONCILIATION_REVIEW';
        end if;
        v_after_status := v_earning.status::text;
    end if;

    insert into public.payment_reconciliation_reviews (
        payment_id, admin_id, action, reference_note, reviewed_refunded_paise,
        booking_id, earning_id, before_amount_paise, before_fee_paise,
        after_amount_paise, after_fee_paise, before_earning_status, after_earning_status
    ) values (
        p_payment_id, p_admin, p_action, btrim(p_reference), v_case.refunded_paise,
        v_booking.id, v_earning.id, (v_earning.amount * 100)::bigint,
        (v_earning.fee_deducted * 100)::bigint,
        coalesce(p_adjusted_amount_paise, (v_earning.amount * 100)::bigint),
        coalesce(p_adjusted_fee_paise, (v_earning.fee_deducted * 100)::bigint),
        v_earning.status::text, v_after_status
    ) returning id into v_review_id;

    update public.payment_reconciliation r set
        review_required = false,
        missing_capture = false,
        reviewed_refunded_paise = v_case.refunded_paise,
        capture_verified_at = now(),
        updated_at = now()
    where r.payment_id = p_payment_id;
    return v_review_id;
end;
$$;
revoke all on function public.resolve_payment_reconciliation(text,text,bigint,bigint,uuid,bigint,bigint,bigint,bigint,text,uuid)
from public, anon, authenticated;
grant execute on function public.resolve_payment_reconciliation(text,text,bigint,bigint,uuid,bigint,bigint,bigint,bigint,text,uuid)
to service_role;
