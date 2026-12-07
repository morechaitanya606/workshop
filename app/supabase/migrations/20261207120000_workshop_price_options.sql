-- Price options per workshop: e.g. a bread workshop with "With sugar" at 1200 and "Without
-- sugar" at 1000. Each guest picks one option, so one booking can mix them
-- (2 x With sugar + 1 x Without sugar = 3400 before discounts).
--
--   workshops.price_options            jsonb array [{ "id", "label", "price" }]; [] = plain price
--   workshop_templates.price_options   same, so "start from an existing workshop" copies them
--   booking_holds.price_option_counts  jsonb object { "<option id>": guests }, written by the
--                                      hold route (service role only); adds up to guests
--   bookings.price_options             jsonb snapshot [{ id, label, price, guests }] of what
--                                      the guest bought, written by confirm_booking_from_hold
--
-- workshops.price stays the lowest option price (set by the app), so everything that only
-- knows one price keeps showing a price somebody can book.
--
-- Safe for the code on main before it is updated: every column has a default or is nullable,
-- confirm_booking_from_hold keeps its exact 16-argument signature, and a workshop without
-- options is priced exactly as before (price x guests). Only the new code can create a
-- workshop with options.
--
-- The confirmation maths MUST stay equal to src/lib/pricing.ts (listSubtotalFor) and
-- src/lib/price-options.ts.

alter table public.workshops
    add column if not exists price_options jsonb not null default '[]'::jsonb;

alter table public.workshop_templates
    add column if not exists price_options jsonb not null default '[]'::jsonb;

alter table public.booking_holds
    add column if not exists price_option_counts jsonb;

alter table public.bookings
    add column if not exists price_options jsonb;

do $$
begin
    if not exists (
        select 1 from pg_constraint where conname = 'workshops_price_options_is_array'
    ) then
        alter table public.workshops
            add constraint workshops_price_options_is_array
            check (
                jsonb_typeof(price_options) = 'array'
                and jsonb_array_length(price_options) <= 10
            );
    end if;
end;
$$;

comment on column public.workshops.price_options is
    'Price options [{id, label, price}]; each guest picks one. [] = the plain price. price = lowest option price.';
comment on column public.booking_holds.price_option_counts is
    'Guests per price option id for a workshop with price options; adds up to guests.';
comment on column public.bookings.price_options is
    'Snapshot of the price options bought: [{id, label, price, guests}].';

-- Hosts writing directly (not through the server) may not change price options, like price.
-- Same body as 20261004140000_rls_helpers_private_and_policy_merge.sql plus price_options.
CREATE OR REPLACE FUNCTION private.guard_workshop_host_writes()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'public', 'private'
AS $function$
declare
    v_role text := coalesce(auth.role(), '');
begin
    if v_role = ''
       or v_role = 'service_role'
       or pg_trigger_depth() > 1
       or private.user_has_role('admin') then
        return new;
    end if;

    if tg_op = 'INSERT' then
        new.approval_status := 'pending';
        new.seats_remaining := new.max_seats;
        new.rating := 0;
        new.review_count := 0;
        new.host_id := null; -- re-derived from host_user_id by sync_workshop_host_id
        return new;
    end if;

    if new.approval_status is distinct from old.approval_status
       or new.price is distinct from old.price
       or new.price_options is distinct from old.price_options
       or new.seats_remaining is distinct from old.seats_remaining
       or new.max_seats is distinct from old.max_seats
       or new.rating is distinct from old.rating
       or new.review_count is distinct from old.review_count
       or new.host_id is distinct from old.host_id
       or new.created_by is distinct from old.created_by then
        raise exception 'WORKSHOP_RESTRICTED_COLUMNS'
            using errcode = '42501',
                  hint = 'approval_status, price, price options, seats, rating and ownership can only be changed by an admin or the server.';
    end if;

    return new;
end;
$function$;

-- The latest body (20261001110400_confirm_booking_approval_check.sql) with one change: the
-- list subtotal comes from the hold's price option counts when the workshop has options, and
-- the booking stores a snapshot of them. Same signature, so callers do not change.
create or replace function public.confirm_booking_from_hold(
    p_hold_id uuid,
    p_user_id uuid,
    p_workshop_id text,
    p_payment_provider text,
    p_payment_intent_id text,
    p_first_name text,
    p_last_name text,
    p_email text,
    p_phone text default null,
    p_notes text default null,
    p_service_fee integer default 99,
    p_subtotal integer default null,
    p_total integer default null,
    p_coupon_id uuid default null,
    p_discount_applied integer default 0,
    p_early_bird_discount integer default 0
)
returns uuid
language plpgsql
security invoker
set search_path = public
as $$
declare
    v_hold public.booking_holds%rowtype;
    v_workshop public.workshops%rowtype;
    v_coupon public.coupons%rowtype;
    v_original_subtotal integer;
    v_service_fee integer := greatest(coalesce(p_service_fee, 0), 0);
    v_expected_early_bird integer := 0;
    v_requested_early_bird integer := greatest(coalesce(p_early_bird_discount, 0), 0);
    v_expected_discount integer := 0;
    v_requested_discount integer := greatest(coalesce(p_discount_applied, 0), 0);
    v_subtotal_after_early_bird integer;
    v_subtotal integer;
    v_total integer;
    v_booking_id uuid;
    v_options jsonb := '[]'::jsonb;
    v_counts jsonb;
    v_option_guests integer := 0;
    v_option_snapshot jsonb := null;
begin
    select * into v_hold
    from public.booking_holds
    where id = p_hold_id
      and user_id = p_user_id
      and workshop_id = p_workshop_id
    for update;

    if not found then
        raise exception 'HOLD_NOT_FOUND';
    end if;

    if v_hold.status <> 'active' then
        raise exception 'HOLD_NOT_ACTIVE';
    end if;

    if v_hold.expires_at < now() then
        update public.booking_holds
        set status = 'expired'
        where id = v_hold.id;
        raise exception 'HOLD_EXPIRED';
    end if;

    select * into v_workshop
    from public.workshops
    where id = p_workshop_id
    for update;

    if not found then
        raise exception 'WORKSHOP_NOT_FOUND';
    end if;

    if coalesce(v_workshop.approval_status, 'approved') <> 'approved' then
        raise exception 'WORKSHOP_NOT_APPROVED';
    end if;

    if v_workshop.seats_remaining < v_hold.guests then
        raise exception 'SEATS_UNAVAILABLE';
    end if;

    v_options := coalesce(v_workshop.price_options, '[]'::jsonb);
    if jsonb_typeof(v_options) <> 'array' then
        raise exception 'PRICE_OPTIONS_INVALID';
    end if;
    v_counts := v_hold.price_option_counts;

    if jsonb_array_length(v_options) > 0 then
        -- Every option: an object with a non-empty text id and a whole price above zero, and
        -- no id twice. (CASE keeps the casts from running on a value that is not a number.)
        if exists (
            select 1
            from jsonb_array_elements(v_options) as o(value)
            where case
                when jsonb_typeof(o.value) <> 'object' then true
                when coalesce(jsonb_typeof(o.value -> 'id'), '') <> 'string' then true
                when coalesce(o.value ->> 'id', '') = '' then true
                when coalesce(jsonb_typeof(o.value -> 'price'), '') <> 'number' then true
                when (o.value ->> 'price')::numeric <= 0 then true
                when (o.value ->> 'price')::numeric <> trunc((o.value ->> 'price')::numeric) then true
                when (o.value ->> 'price')::numeric > 1000000 then true
                else false
            end
        ) or (
            select count(distinct o.value ->> 'id') from jsonb_array_elements(v_options) as o(value)
        ) <> jsonb_array_length(v_options) then
            raise exception 'PRICE_OPTIONS_INVALID';
        end if;

        if v_counts is null or jsonb_typeof(v_counts) <> 'object' then
            raise exception 'PRICE_OPTION_REQUIRED';
        end if;

        -- Every chosen id is one of the options, with a whole, non-negative guest count.
        if exists (
            select 1
            from jsonb_each(v_counts) as c(key, value)
            where case
                when jsonb_typeof(c.value) <> 'number' then true
                when (c.value #>> '{}')::numeric < 0 then true
                when (c.value #>> '{}')::numeric <> trunc((c.value #>> '{}')::numeric) then true
                when (c.value #>> '{}')::numeric > 1000 then true
                when not exists (
                    select 1
                    from jsonb_array_elements(v_options) as o(value)
                    where o.value ->> 'id' = c.key
                ) then true
                else false
            end
        ) then
            raise exception 'PRICE_OPTION_UNKNOWN';
        end if;

        select
            coalesce(sum((c.value #>> '{}')::integer), 0),
            coalesce(sum((c.value #>> '{}')::integer * (o.value ->> 'price')::integer), 0)
        into v_option_guests, v_original_subtotal
        from jsonb_each(v_counts) as c(key, value)
        join jsonb_array_elements(v_options) as o(value)
          on o.value ->> 'id' = c.key;

        if v_option_guests <> v_hold.guests then
            raise exception 'PRICE_OPTION_GUESTS_MISMATCH';
        end if;

        select jsonb_agg(
                   jsonb_build_object(
                       'id', o.value ->> 'id',
                       'label', coalesce(o.value ->> 'label', ''),
                       'price', (o.value ->> 'price')::integer,
                       'guests', (v_counts ->> (o.value ->> 'id'))::integer
                   )
                   order by o.ordinality
               )
        into v_option_snapshot
        from jsonb_array_elements(v_options) with ordinality as o(value, ordinality)
        where coalesce((v_counts ->> (o.value ->> 'id'))::integer, 0) > 0;
    else
        -- The workshop lost its options after the guest chose some: the price they were
        -- quoted no longer exists. (Holds from before this feature have no counts.)
        if v_counts is not null
           and jsonb_typeof(v_counts) = 'object'
           and v_counts <> '{}'::jsonb then
            raise exception 'PRICE_OPTIONS_CHANGED';
        end if;

        v_original_subtotal := greatest(coalesce(v_workshop.price, 0), 0) * v_hold.guests;
    end if;

    if coalesce(v_workshop.early_bird_enabled, false)
       and coalesce(v_workshop.early_bird_discount_value, 0) > 0
       and coalesce(v_workshop.early_bird_days_after_listing, 0) > 0
       and v_workshop.created_at is not null
       and ceil(extract(epoch from (date_trunc('day', now()) - date_trunc('day', v_workshop.created_at))) / 86400)
           <= v_workshop.early_bird_days_after_listing then
        if v_workshop.early_bird_discount_type = 'fixed' then
            v_expected_early_bird := greatest(coalesce(v_workshop.early_bird_discount_value, 0), 0) * v_hold.guests;
        else
            v_expected_early_bird := floor(
                (v_original_subtotal::numeric * greatest(coalesce(v_workshop.early_bird_discount_value, 0), 0)::numeric) / 100
            )::integer;
        end if;
        v_expected_early_bird := least(v_original_subtotal, greatest(v_expected_early_bird, 0));
    end if;

    if v_requested_early_bird <> v_expected_early_bird then
        raise exception 'EARLY_BIRD_DISCOUNT_MISMATCH';
    end if;

    v_subtotal_after_early_bird := v_original_subtotal - v_expected_early_bird;

    if p_coupon_id is not null then
        select * into v_coupon
        from public.coupons
        where id = p_coupon_id
        for update;

        if not found then
            raise exception 'COUPON_NOT_FOUND';
        end if;

        if not coalesce(v_coupon.is_active, false) then
            raise exception 'COUPON_INACTIVE';
        end if;

        if v_coupon.valid_from is not null and v_coupon.valid_from > now() then
            raise exception 'COUPON_NOT_YET_VALID';
        end if;

        if v_coupon.valid_until is not null and v_coupon.valid_until < now() then
            raise exception 'COUPON_EXPIRED';
        end if;

        if v_coupon.max_uses is not null and coalesce(v_coupon.used_count, 0) >= v_coupon.max_uses then
            raise exception 'COUPON_MAX_USES_REACHED';
        end if;

        if v_coupon.min_order_amount is not null and v_subtotal_after_early_bird < v_coupon.min_order_amount then
            raise exception 'COUPON_MIN_ORDER_NOT_MET';
        end if;

        if array_length(v_coupon.applicable_workshop_ids, 1) > 0
           and not (p_workshop_id = any(v_coupon.applicable_workshop_ids)) then
            raise exception 'COUPON_WORKSHOP_MISMATCH';
        end if;

        if array_length(v_coupon.applicable_categories, 1) > 0
           and not (v_workshop.category = any(v_coupon.applicable_categories)) then
            raise exception 'COUPON_CATEGORY_MISMATCH';
        end if;

        if v_coupon.discount_type = 'percentage' then
            v_expected_discount := round(
                (v_subtotal_after_early_bird::numeric * greatest(coalesce(v_coupon.discount_value, 0), 0)::numeric) / 100
            )::integer;
        elsif v_coupon.discount_type = 'fixed' then
            v_expected_discount := greatest(coalesce(v_coupon.discount_value, 0), 0);
        else
            raise exception 'COUPON_DISCOUNT_TYPE_INVALID';
        end if;

        v_expected_discount := least(v_subtotal_after_early_bird, greatest(v_expected_discount, 0));

        if v_requested_discount <> v_expected_discount then
            raise exception 'COUPON_DISCOUNT_MISMATCH';
        end if;
    elsif v_requested_discount <> 0 then
        raise exception 'DISCOUNT_WITHOUT_COUPON';
    end if;

    v_subtotal := coalesce(p_subtotal, v_subtotal_after_early_bird - v_expected_discount);
    v_total := coalesce(p_total, v_subtotal + v_service_fee);

    if v_subtotal <> v_subtotal_after_early_bird - v_expected_discount then
        raise exception 'BOOKING_SUBTOTAL_MISMATCH';
    end if;

    if v_total <> v_subtotal + v_service_fee then
        raise exception 'BOOKING_TOTAL_MISMATCH';
    end if;

    update public.workshops
    set seats_remaining = seats_remaining - v_hold.guests
    where id = p_workshop_id;

    insert into public.bookings (
        user_id,
        workshop_id,
        hold_id,
        guests,
        subtotal,
        service_fee,
        total,
        payment_provider,
        payment_intent_id,
        first_name,
        last_name,
        email,
        phone,
        notes,
        status,
        price_options
    ) values (
        p_user_id,
        p_workshop_id,
        p_hold_id,
        v_hold.guests,
        v_subtotal,
        v_service_fee,
        v_total,
        p_payment_provider,
        p_payment_intent_id,
        p_first_name,
        p_last_name,
        p_email,
        p_phone,
        p_notes,
        'confirmed',
        v_option_snapshot
    )
    returning id into v_booking_id;

    if p_coupon_id is not null then
        update public.coupons
        set used_count = coalesce(used_count, 0) + 1
        where id = p_coupon_id;

        insert into public.coupon_redemptions (
            booking_id,
            coupon_id,
            user_id,
            discount_applied
        ) values (
            v_booking_id,
            p_coupon_id,
            p_user_id,
            v_expected_discount
        );
    end if;

    update public.booking_holds
    set status = 'confirmed'
    where id = p_hold_id;

    return v_booking_id;
end;
$$;

revoke all on function public.confirm_booking_from_hold(
    uuid,
    uuid,
    text,
    text,
    text,
    text,
    text,
    text,
    text,
    text,
    integer,
    integer,
    integer,
    uuid,
    integer,
    integer
) from public, anon, authenticated;

grant execute on function public.confirm_booking_from_hold(
    uuid,
    uuid,
    text,
    text,
    text,
    text,
    text,
    text,
    text,
    text,
    integer,
    integer,
    integer,
    uuid,
    integer,
    integer
) to service_role;
