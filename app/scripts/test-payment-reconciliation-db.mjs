// Offline regression fixture using an optional in-memory Postgres WASM engine.
// There is no connection string and no live service access.
// Set PGLITE_MODULE to the absolute file URL/path of an isolated @electric-sql/pglite install.
const { PGlite } = await import(process.env.PGLITE_MODULE || "@electric-sql/pglite");
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
const base = fileURLToPath(new URL("../supabase/migrations/", import.meta.url));
const db = new PGlite();
await db.exec(`
create role service_role; create role anon; create role authenticated;
create schema private;
create schema auth;
create table auth.users(id uuid primary key);
create type public.earning_status as enum ('pending','available','paid');
create type public.payout_status as enum ('processing','completed','failed');
create table public.workshops(id text primary key, seats_remaining int, max_seats int,host_id uuid,updated_at timestamptz default now());
create table public.bookings(id uuid primary key, workshop_id text references public.workshops(id), payment_intent_id text unique, guests integer, status text, total numeric(12,2));
create table public.host_earnings(id uuid primary key default gen_random_uuid(),host_id uuid not null,booking_id uuid not null unique references public.bookings(id), amount numeric(12,2) not null check(amount>=0),fee_deducted numeric(12,2) not null default 0 check(fee_deducted>=0),status public.earning_status not null default 'pending',created_at timestamptz default now());
create table public.payouts(id uuid primary key default gen_random_uuid(),host_id uuid not null,amount numeric(12,2) not null check(amount>0),status public.payout_status not null default 'processing',reference_note text, created_at timestamptz default now());
-- Minimal stand-in for the pre-existing app helper. The fixture checks the new RPC grants separately.
create function public.assert_service_role() returns void language plpgsql as $$begin return; end;$$;
`);
const restore = readFileSync(base + "20260912171445_booking_integrity_and_locks.sql", "utf8").match(
    /create or replace function public\.restore_workshop_seats\([\s\S]*?\$\$;/
)[0];
await db.exec(restore);
await db.exec(readFileSync(base + "20261001110100_atomic_host_payouts.sql", "utf8"));
await db.exec(readFileSync(base + "20261001110200_atomic_refund_booking.sql", "utf8"));
const original = readFileSync(base + "20261225130000_payment_reconciliation.sql", "utf8");
await db.exec(original);
const admin = "00000000-0000-4000-8000-000000000001",
    host = "00000000-0000-4000-8000-000000000002",
    booking = "00000000-0000-4000-8000-000000000003";
await db.query("insert into auth.users(id) values ($1)", [admin]);
await db.exec(
    "insert into public.workshops(id,seats_remaining,max_seats,host_id) values('w',2,5,'00000000-0000-4000-8000-000000000002')"
);
await db.query("insert into public.bookings values ($1,'w','test-payment',1,'confirmed',1000)", [
    booking,
]);
await db.query(
    "insert into public.host_earnings(host_id,booking_id,amount,fee_deducted,status) values ($1,$2,800,200,'available')",
    [host, booking]
);
const rec = async (p, amount, refunded, missing = false) =>
    db.query("select * from public.record_payment_reconciliation($1,$2,$3,$4,true)", [
        p,
        amount,
        refunded,
        missing,
    ]);
await rec("test-payment", 100000, 40000);
assert.equal((await db.query("select status from public.host_earnings")).rows[0].status, "pending");
assert.equal((await db.query("select * from public.list_payment_reconciliation()")).rows.length, 1);
assert.equal(
    (await db.query("select * from public.create_host_payout($1,$2,$3)", [host, "test", admin]))
        .rows.length,
    0
);
const earning = (await db.query("select * from public.host_earnings")).rows[0];
const resolve = async (
    p,
    action,
    amount,
    refunded,
    earningId = null,
    beforeAmount = null,
    beforeFee = null,
    adjustedAmount = null,
    adjustedFee = null,
    note = "Approved fixture review"
) =>
    db.query(
        "select public.resolve_payment_reconciliation($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) as review_id",
        [
            p,
            action,
            amount,
            refunded,
            earningId,
            beforeAmount,
            beforeFee,
            adjustedAmount,
            adjustedFee,
            note,
            admin,
        ]
    );
await assert.rejects(
    resolve(
        "test-payment",
        "partial_refund",
        100000,
        39000,
        earning.id,
        80000,
        20000,
        50000,
        10000
    ),
    /STALE_RECONCILIATION_REVIEW/
);
await assert.rejects(
    resolve(
        "test-payment",
        "partial_refund",
        100000,
        40000,
        earning.id,
        79999,
        20000,
        50000,
        10000
    ),
    /STALE_EARNING_SNAPSHOT/
);
await assert.rejects(
    resolve(
        "test-payment",
        "partial_refund",
        100000,
        40000,
        earning.id,
        80000,
        20000,
        80001,
        10000
    ),
    /INVALID_REVIEWED_AMOUNTS/
);
assert.ok(
    (
        await resolve(
            "test-payment",
            "partial_refund",
            100000,
            40000,
            earning.id,
            80000,
            20000,
            50000,
            10000
        )
    ).rows[0].review_id
);
let after = (await db.query("select amount,fee_deducted,status from public.host_earnings")).rows[0];
assert.equal(Number(after.amount), 500);
assert.equal(Number(after.fee_deducted), 100);
assert.equal(after.status, "available");
let audit = (await db.query("select * from public.payment_reconciliation_reviews")).rows[0];
assert.equal(Number(audit.before_amount_paise), 80000);
assert.equal(Number(audit.after_amount_paise), 50000);
assert.equal(audit.admin_id, admin);
assert.equal((await db.query("select * from public.list_payment_reconciliation()")).rows.length, 0);
await rec("test-payment", 100000, 40000);
await rec("test-payment", 100000, 30000);
assert.equal(
    (await db.query("select status from public.host_earnings")).rows[0].status,
    "available"
);
assert.equal((await db.query("select * from public.list_payment_reconciliation()")).rows.length, 0);
await rec("test-payment", 100000, 50000);
assert.equal((await db.query("select status from public.host_earnings")).rows[0].status, "pending");
assert.equal((await db.query("select * from public.list_payment_reconciliation()")).rows.length, 1);
await assert.rejects(
    resolve("test-payment", "partial_refund", 100000, 40000, earning.id, 50000, 10000, 40000, 9000),
    /STALE_RECONCILIATION_REVIEW/
);
await rec("test-payment", 100000, 100000);
assert.equal((await db.query("select status from public.bookings")).rows[0].status, "refunded");
assert.equal(
    (await db.query("select seats_remaining from public.workshops")).rows[0].seats_remaining,
    3
);
await rec("test-payment", 100000, 100000);
assert.equal(
    (await db.query("select seats_remaining from public.workshops")).rows[0].seats_remaining,
    3
);
await rec("orphan", 50000, 0, true);
await assert.rejects(resolve("orphan", "missing_capture", 50000, 0), /BOOKING_NOT_VERIFIED/);
const late = "00000000-0000-4000-8000-000000000005";
await db.query("insert into public.bookings values ($1,'w','orphan',1,'confirmed',500)", [late]);
await assert.rejects(resolve("orphan", "missing_capture", 50000, 0), /CAPTURE_STILL_UNRESOLVED/);
await db.query(
    "insert into public.host_earnings(host_id,booking_id,amount,fee_deducted,status) values ($1,$2,400,100,'available')",
    [host, late]
);
assert.ok((await resolve("orphan", "missing_capture", 50000, 0)).rows[0].review_id);
await rec("orphan", 50000, 0, true);
assert.equal(
    (await db.query("select * from public.list_payment_reconciliation() where payment_id='orphan'"))
        .rows.length,
    0
);
const paidbooking = "00000000-0000-4000-8000-000000000006";
await db.query("insert into public.bookings values ($1,'w','paid-partial',1,'confirmed',500)", [
    paidbooking,
]);
await db.query(
    "insert into public.host_earnings(host_id,booking_id,amount,fee_deducted,status) values ($1,$2,400,100,'paid')",
    [host, paidbooking]
);
await rec("paid-partial", 50000, 10000);
const paid = (
    await db.query("select * from public.host_earnings where booking_id=$1", [paidbooking])
).rows[0];
await assert.rejects(
    resolve("paid-partial", "partial_refund", 50000, 10000, paid.id, 40000, 10000, 30000, 10000),
    /EARNING_NOT_REVIEWABLE/
);
assert.equal(
    (await db.query("select status from public.host_earnings where booking_id=$1", [paidbooking]))
        .rows[0].status,
    "paid"
);

await rec("late-full-refund", 10000, 10000, true);
await assert.rejects(
    db.query(
        "insert into public.bookings values ('00000000-0000-4000-8000-000000000004','w','late-full-refund',1,'confirmed',100)"
    ),
    /PAYMENT_ALREADY_REFUNDED/
);
assert.equal(
    (
        await db.query(
            "select has_function_privilege('authenticated','public.record_payment_reconciliation(text,bigint,bigint,boolean,boolean)','EXECUTE') as ok"
        )
    ).rows[0].ok,
    false
);
assert.equal(
    (
        await db.query(
            "select has_function_privilege('authenticated','public.resolve_payment_reconciliation(text,text,bigint,bigint,uuid,bigint,bigint,bigint,bigint,text,uuid)','EXECUTE') as ok"
        )
    ).rows[0].ok,
    false
);
assert.equal(
    (
        await db.query(
            "select has_function_privilege('service_role','public.resolve_payment_reconciliation(text,text,bigint,bigint,uuid,bigint,bigint,bigint,bigint,text,uuid)','EXECUTE') as ok"
        )
    ).rows[0].ok,
    true
);
console.log(
    "Isolated Postgres tests passed: stale/invalid approval rejection, audited partial settlement, replay protection, increased refund re-hold, full refund once, orphan verification, paid-history guard, late-refund guard, RPC permission."
);
await db.close();
