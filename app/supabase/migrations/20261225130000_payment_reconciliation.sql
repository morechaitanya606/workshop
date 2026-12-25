-- Provider amounts are stored in integer paise, independently of historical booking gross.
-- Partial refunds do not imply an allocation across service fee, discounts and host share.
-- Freeze their unpaid earning until an operator reconciles the allocation; preserve paid history.
create table if not exists public.payment_reconciliation (
    payment_id text primary key,
    payment_paise bigint not null check (payment_paise > 0),
    refunded_paise bigint not null check (refunded_paise >= 0 and refunded_paise <= payment_paise),
    missing_capture boolean not null default false,
    review_required boolean not null default false,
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
begin
    perform public.assert_service_role();
    if p_payment_id is null or btrim(p_payment_id) = '' or
        p_payment_paise is null or p_payment_paise <= 0 or
        p_refunded_paise is null or p_refunded_paise < 0 or p_refunded_paise > p_payment_paise then
        raise exception 'INVALID_PAYMENT_OBSERVATION';
    end if;

    perform pg_advisory_xact_lock(hashtextextended(p_payment_id, 0));
    select r.payment_paise, r.refunded_paise into v_amount, v_refunded
    from public.payment_reconciliation r where r.payment_id = p_payment_id;
    if found and v_amount <> p_payment_paise then
        raise exception 'PAYMENT_AMOUNT_CHANGED';
    end if;
    v_refunded := greatest(coalesce(v_refunded, 0), p_refunded_paise);
    v_missing := not exists (
        select 1 from public.bookings b where b.payment_intent_id = p_payment_id
    );

    -- Full refunds release seats and reverse unpaid credit via the existing transaction.
    if p_apply_refund and v_refunded = p_payment_paise then
        return query select * from public.refund_booking(p_payment_id);
    elsif v_refunded > 0 then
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
        (p_missing_capture or v_missing),
        ((p_missing_capture or v_missing) and v_refunded < p_payment_paise)
        or (v_refunded > 0 and (v_refunded < p_payment_paise or v_paid))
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
    updated_at timestamptz
)
language sql
stable
security definer
set search_path = public
as $$
    select r.payment_id, r.payment_paise, r.refunded_paise, r.missing_capture,
        exists(select 1 from public.bookings b where b.payment_intent_id = r.payment_id),
        r.updated_at
    from public.payment_reconciliation r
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
