-- =====================================================================
-- Novarea Canteen — Supabase schema (CLOUD mode)
-- Run this in: Supabase -> your project -> SQL Editor -> New query.
-- Creates tables, the database-level one-meal-per-day constraint,
-- roles, and Row Level Security. Safe to re-run (IF NOT EXISTS).
-- =====================================================================

-- ---- Roles / profiles ------------------------------------------------
-- App roles: HR_ADMIN, SCANNER, FINANCE_VIEWER, PROVIDER_VIEWER
create table if not exists profiles (
  id          uuid primary key references auth.users(id) on delete cascade,
  email       text,
  full_name   text,
  role        text not null default 'SCANNER'
              check (role in ('HR_ADMIN','SCANNER','FINANCE_VIEWER','PROVIDER_VIEWER')),
  is_active   boolean not null default true,
  created_at  timestamptz not null default now()
);

-- SECURITY DEFINER so these read `profiles` WITHOUT triggering its RLS
-- (otherwise policies that call these on `profiles` recurse infinitely).
create or replace function is_hr_admin() returns boolean
  language sql stable security definer set search_path = public as $$
  select exists (select 1 from profiles p where p.id = auth.uid() and p.role = 'HR_ADMIN' and p.is_active);
$$;
create or replace function my_role() returns text
  language sql stable security definer set search_path = public as $$
  select role from profiles where id = auth.uid();
$$;

-- ---- Employees -------------------------------------------------------
create table if not exists employees (
  id                       bigserial primary key,
  employee_id              text unique not null,
  full_name                text not null,
  department               text,
  position                 text,
  gender                   text,
  source_category          text,               -- Agent / ANPE / Staff / PSIE
  employment_status        text not null default 'Active',
  joining_date             date,
  contract_type            text,
  contract_start           date,
  contract_end             date,
  access_override          text not null default 'AUTO' check (access_override in ('AUTO','ALLOWED','BLOCKED')),
  is_eligible              boolean not null default false,
  eligibility_reason       text,
  photo                    text,               -- optional badge photo (data URI or URL)
  missing_from_latest_import boolean not null default false,
  last_import_id           bigint,
  created_at               timestamptz not null default now(),
  updated_at               timestamptz not null default now(),
  archived_at              timestamptz
);
create index if not exists idx_emp_category on employees(source_category);

-- ---- Badges ----------------------------------------------------------
create table if not exists badges (
  id                     bigserial primary key,
  employee_id            text not null references employees(employee_id) on delete cascade,
  token                  text unique not null,      -- opaque QR token (NTB-CAN-....)
  display_token_reference text,
  status                 text not null default 'ACTIVE' check (status in ('ACTIVE','REVOKED')),
  issued_at              timestamptz not null default now(),
  revoked_at             timestamptz,
  revoked_by             uuid,
  replacement_badge_id   bigint
);
create index if not exists idx_badge_emp on badges(employee_id);

-- ---- Meal services & versioned prices --------------------------------
create table if not exists meal_services (
  id         text primary key,           -- lunch, breakfast, dinner, other
  label      text not null,
  is_active  boolean not null default false
);
insert into meal_services(id,label,is_active) values
  ('lunch','Lunch',true)
on conflict (id) do nothing;

create table if not exists meal_prices (
  id            bigserial primary key,
  amount        numeric(12,2) not null,
  currency      text not null default 'XOF',
  effective_from date not null,
  effective_to   date,
  provider_id    bigint,
  changed_by     uuid,
  created_at     timestamptz not null default now()
);

create table if not exists providers (
  id          bigserial primary key,
  name        text not null,
  contact     text,
  status      text not null default 'ACTIVE',
  created_at  timestamptz not null default now()
);

-- ---- Meal records ----------------------------------------------------
create table if not exists meal_records (
  id                      bigserial primary key,
  employee_id             text not null,
  meal_date               date not null,
  meal_service_id         text not null references meal_services(id),
  scanned_at              timestamptz not null default now(),
  scanner_user_id         uuid,
  scanner_session_id      text,
  scan_method             text not null default 'QR' check (scan_method in ('QR','MANUAL_ID')),
  eligibility_status_at_scan text,
  source_category_at_scan text,
  unit_price_at_scan      numeric(12,2),
  currency                text default 'XOF',
  status                  text not null default 'VALID' check (status in ('VALID','CANCELLED')),
  cancel_reason           text,
  cancelled_by            uuid,
  cancelled_at            timestamptz,
  sync_status             text not null default 'SYNCED',
  created_at              timestamptz not null default now()
);

-- *** The critical guarantee: one non-cancelled meal per employee+date+service ***
-- A partial unique index so a CANCELLED record frees the slot for a re-scan.
create unique index if not exists uniq_meal_per_service
  on meal_records (employee_id, meal_date, meal_service_id)
  where (status = 'VALID');
create index if not exists idx_meal_date on meal_records(meal_date);

-- ---- Import batches --------------------------------------------------
create table if not exists employee_imports (
  id          bigserial primary key,
  file_name   text,
  imported_by uuid,
  stats       jsonb,
  created_at  timestamptz not null default now()
);

-- ---- Audit log -------------------------------------------------------
create table if not exists audit_log (
  id          bigserial primary key,
  user_id     uuid,
  user_email  text,
  action      text not null,
  entity      text,
  entity_id   text,
  old_value   jsonb,
  new_value   jsonb,
  ip_address  text,
  session_id  text,
  created_at  timestamptz not null default now()
);

create table if not exists app_settings (
  key   text primary key,
  value jsonb
);

-- =====================================================================
-- Row Level Security
-- =====================================================================
alter table profiles       enable row level security;
alter table employees      enable row level security;
alter table badges         enable row level security;
alter table meal_services  enable row level security;
alter table meal_prices    enable row level security;
alter table providers      enable row level security;
alter table meal_records   enable row level security;
alter table employee_imports enable row level security;
alter table audit_log      enable row level security;
alter table app_settings   enable row level security;

-- Policies are dropped-then-created so this whole script is safe to re-run
-- (Postgres has no CREATE POLICY IF NOT EXISTS).

-- profiles: a user reads their own; HR admins read all.
drop policy if exists p_profiles_self on profiles;
create policy p_profiles_self on profiles for select using (id = auth.uid() or is_hr_admin());
drop policy if exists p_profiles_admin on profiles;
create policy p_profiles_admin on profiles for all using (is_hr_admin()) with check (is_hr_admin());

-- employees: any authenticated user can READ (needed for scan validation),
-- but only HR admins can write. (Sensitive columns like bank/CNSS are NOT
-- stored in this table at all — they never leave the source Excel.)
drop policy if exists p_emp_read on employees;
create policy p_emp_read on employees for select using (auth.role() = 'authenticated');
drop policy if exists p_emp_write on employees;
create policy p_emp_write on employees for all using (is_hr_admin()) with check (is_hr_admin());

drop policy if exists p_badge_read on badges;
create policy p_badge_read on badges for select using (auth.role() = 'authenticated');
drop policy if exists p_badge_write on badges;
create policy p_badge_write on badges for all using (is_hr_admin()) with check (is_hr_admin());

drop policy if exists p_service_read on meal_services;
create policy p_service_read on meal_services for select using (auth.role() = 'authenticated');
drop policy if exists p_service_write on meal_services;
create policy p_service_write on meal_services for all using (is_hr_admin()) with check (is_hr_admin());

drop policy if exists p_price_read on meal_prices;
create policy p_price_read on meal_prices for select using (auth.role() = 'authenticated');
drop policy if exists p_price_write on meal_prices;
create policy p_price_write on meal_prices for all using (is_hr_admin()) with check (is_hr_admin());

drop policy if exists p_provider_read on providers;
create policy p_provider_read on providers for select using (auth.role() = 'authenticated');
drop policy if exists p_provider_write on providers;
create policy p_provider_write on providers for all using (is_hr_admin()) with check (is_hr_admin());

-- meal_records: SCANNER and HR_ADMIN can INSERT; HR_ADMIN can UPDATE (cancel);
-- everyone authenticated can READ (dashboard/reports). No physical DELETE.
drop policy if exists p_meal_read on meal_records;
create policy p_meal_read on meal_records for select using (auth.role() = 'authenticated');
drop policy if exists p_meal_insert on meal_records;
create policy p_meal_insert on meal_records for insert
  with check (my_role() in ('HR_ADMIN','SCANNER'));
drop policy if exists p_meal_update on meal_records;
create policy p_meal_update on meal_records for update using (is_hr_admin()) with check (is_hr_admin());

drop policy if exists p_import_read on employee_imports;
create policy p_import_read on employee_imports for select using (auth.role() = 'authenticated');
drop policy if exists p_import_write on employee_imports;
create policy p_import_write on employee_imports for all using (is_hr_admin()) with check (is_hr_admin());

-- audit: readable by HR admins; insertable by any authenticated user; never updatable/deletable.
drop policy if exists p_audit_read on audit_log;
create policy p_audit_read on audit_log for select using (is_hr_admin());
drop policy if exists p_audit_insert on audit_log;
create policy p_audit_insert on audit_log for insert with check (auth.role() = 'authenticated');

drop policy if exists p_settings_read on app_settings;
create policy p_settings_read on app_settings for select using (auth.role() = 'authenticated');
drop policy if exists p_settings_write on app_settings;
create policy p_settings_write on app_settings for all using (is_hr_admin()) with check (is_hr_admin());

-- =====================================================================
-- Realtime + auto-profile on signup
-- =====================================================================
create or replace function handle_new_user() returns trigger language plpgsql security definer as $$
begin
  insert into public.profiles(id, email, full_name)
  values (new.id, new.email, coalesce(new.raw_user_meta_data->>'full_name', new.email))
  on conflict (id) do nothing;
  return new;
end; $$;
drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created after insert on auth.users
  for each row execute function handle_new_user();

-- After creating your first user in the dashboard, promote them:
--   update profiles set role = 'HR_ADMIN' where email = 'you@example.com';

do $$ begin
  alter publication supabase_realtime add table meal_records;
exception when duplicate_object then null; end $$;
do $$ begin
  alter publication supabase_realtime add table employees;
exception when duplicate_object then null; end $$;

-- =====================================================================
-- Admin action: wipe all operational cloud data (used by the app's
-- "Delete cloud data" button). HR_ADMIN only. Keeps meal_services,
-- profiles/auth and audit_log.
-- =====================================================================
create or replace function reset_canteen_data() returns void
  language plpgsql security definer set search_path = public as $$
begin
  if not is_hr_admin() then raise exception 'Not authorized'; end if;
  delete from meal_records where true;
  delete from badges where true;
  delete from employee_imports where true;
  delete from meal_prices where true;
  delete from providers where true;
  delete from employees where true;
end; $$;
grant execute on function reset_canteen_data() to authenticated;

-- =====================================================================
-- Meal coupons (paper tickets): control by serial number
-- Serial NTB-YYMMDD-<employee id>-<code>: valid one day, accepted once.
-- =====================================================================
create table if not exists public.coupons (
  serial       text primary key check (serial ~ '^NTB-[0-9]{6}-[0-9]+-[A-Z0-9]{4}$'),
  employee_id  text not null,
  valid_date   date not null,
  value        numeric(12,2) not null default 300,
  color        text,
  presented_at timestamptz,
  presented_by uuid,
  created_at   timestamptz not null default now()
);
create index if not exists idx_coupons_valid_date on public.coupons (valid_date);

create table if not exists public.coupon_checks (
  id           bigint generated always as identity primary key,
  serial       text not null,
  service_date date not null,
  verdict      text not null check (verdict in ('VALID','UNKNOWN','DUPLICATE','WRONG_DAY')),
  checked_by   uuid,
  checked_at   timestamptz not null default now()
);
create index if not exists idx_coupon_checks_date on public.coupon_checks (service_date, checked_at desc);

alter table public.coupons enable row level security;
alter table public.coupon_checks enable row level security;
revoke all on public.coupons, public.coupon_checks from anon;

-- Serial numbers are secrets (a readable list would allow forging tickets):
-- only HR reads them. Nobody updates or deletes directly; presentation goes
-- through redeem_coupon().
drop policy if exists p_coupon_read on public.coupons;
create policy p_coupon_read on public.coupons for select to authenticated using ((select public.is_hr_admin()));
drop policy if exists p_coupon_insert on public.coupons;
create policy p_coupon_insert on public.coupons for insert to authenticated with check ((select public.is_hr_admin()));
drop policy if exists p_coupon_check_read on public.coupon_checks;
create policy p_coupon_check_read on public.coupon_checks for select to authenticated using ((select public.is_hr_admin()));

create or replace function public.redeem_coupon(p_serial text, p_service_date date default null)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_role    text;
  v_today   date := (now() at time zone 'Africa/Porto-Novo')::date;
  v_date    date;
  v_serial  text := left(upper(trim(coalesce(p_serial,''))), 64);
  v_verdict text;
  c         public.coupons%rowtype;
  v_name    text;
  v_dept    text;
begin
  select p.role into v_role from public.profiles p where p.id = auth.uid() and p.is_active;
  if v_role is null or v_role not in ('HR_ADMIN','SCANNER') then
    raise exception 'NOT_ALLOWED' using errcode = '42501';
  end if;
  -- only HR may control tickets of an earlier day (evening / next-day check)
  v_date := case when v_role = 'HR_ADMIN' then coalesce(p_service_date, v_today) else v_today end;
  if v_date > v_today then raise exception 'FUTURE_DATE'; end if;

  -- single atomic statement: two devices cannot both accept the same ticket
  update public.coupons set presented_at = now(), presented_by = auth.uid()
   where serial = v_serial and valid_date = v_date and presented_at is null
  returning * into c;

  if found then
    v_verdict := 'VALID';
  else
    select * into c from public.coupons where serial = v_serial;
    if not found then v_verdict := 'UNKNOWN';
    elsif c.presented_at is not null then v_verdict := 'DUPLICATE';
    else v_verdict := 'WRONG_DAY';
    end if;
  end if;

  insert into public.coupon_checks (serial, service_date, verdict, checked_by)
  values (v_serial, v_date, v_verdict, auth.uid());

  select e.full_name, e.department into v_name, v_dept from public.employees e where e.employee_id = c.employee_id;

  return jsonb_build_object(
    'verdict', v_verdict, 'serial', v_serial, 'service_date', v_date,
    'valid_date', c.valid_date, 'employee_id', c.employee_id, 'full_name', v_name,
    'department', v_dept, 'value', c.value, 'color', c.color, 'presented_at', c.presented_at);
end $$;

create or replace function public.coupon_day_summary(p_date date)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
  v_role  text;
  v_from  date := date_trunc('month', p_date)::date;
  v_to    date := (date_trunc('month', p_date) + interval '1 month')::date;
begin
  select p.role into v_role from public.profiles p where p.id = auth.uid() and p.is_active;
  if v_role is null or v_role not in ('HR_ADMIN','SCANNER') then
    raise exception 'NOT_ALLOWED' using errcode = '42501';
  end if;
  return jsonb_build_object(
    'issued',       (select count(*) from public.coupons where valid_date = p_date),
    'accepted',     (select count(*) from public.coupons where valid_date = p_date and presented_at is not null),
    'amount',       (select coalesce(sum(value),0) from public.coupons where valid_date = p_date and presented_at is not null),
    'refused',      (select count(*) from public.coupon_checks where service_date = p_date and verdict <> 'VALID'),
    'month_accepted', (select count(*) from public.coupons where valid_date >= v_from and valid_date < v_to and presented_at is not null),
    'month_amount', (select coalesce(sum(value),0) from public.coupons where valid_date >= v_from and valid_date < v_to and presented_at is not null),
    'recent',       (select coalesce(jsonb_agg(to_jsonb(r) order by r.checked_at desc), '[]'::jsonb) from (
                       select k.serial, k.verdict, k.checked_at, c.employee_id, e.full_name
                         from public.coupon_checks k
                         left join public.coupons c on c.serial = k.serial
                         left join public.employees e on e.employee_id = c.employee_id
                        where k.service_date = p_date
                        order by k.checked_at desc limit 30) r));
end $$;

revoke execute on function public.redeem_coupon(text, date) from public, anon;
revoke execute on function public.coupon_day_summary(date) from public, anon;
grant execute on function public.redeem_coupon(text, date) to authenticated;
grant execute on function public.coupon_day_summary(date) to authenticated;

-- ====================================================================
-- Control codes of printed reports (QR check)
-- ====================================================================
create table if not exists public.report_checks (
  code              text primary key,
  month             text not null,
  days              date[] not null,
  partial           boolean not null,
  meals             integer not null,
  amount            numeric(12,2) not null,
  coupons           integer not null,
  daily             jsonb not null,
  output            text not null,
  generated_at      timestamptz not null default now(),
  generated_by      uuid not null,
  generated_by_name text
);
alter table public.report_checks enable row level security;
-- No insert/update/delete policy: rows are only written by register_report().
revoke all on public.report_checks from anon, authenticated;
grant select on public.report_checks to authenticated;
drop policy if exists report_checks_read on public.report_checks;
create policy report_checks_read on public.report_checks for select to authenticated using (public.is_hr_admin());

-- Figures are computed here from meal_records; the caller only states what it displays.
create or replace function public.register_report(p_month text, p_days date[], p_meals integer, p_amount numeric, p_output text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_role    text;
  v_name    text;
  v_from    date;
  v_to      date;
  v_days    date[];
  v_daily   jsonb;
  v_meals   integer;
  v_amount  numeric;
  v_coupons integer;
  v_partial boolean;
  v_code    text;
  v_at      timestamptz := now();
begin
  select p.role, p.full_name into v_role, v_name from public.profiles p where p.id = auth.uid() and p.is_active;
  if v_role is null or v_role not in ('HR_ADMIN','SCANNER') then
    raise exception 'NOT_ALLOWED' using errcode = '42501';
  end if;
  if p_month is null or p_month !~ '^\d{4}-(0[1-9]|1[0-2])$' or p_output not in ('print','excel') then
    raise exception 'BAD_REQUEST' using errcode = '22023';
  end if;
  v_from := (p_month || '-01')::date;
  v_to   := (v_from + interval '1 month')::date;
  select array_agg(distinct d order by d) into v_days from unnest(p_days) d where d >= v_from and d < v_to;
  if v_days is null or cardinality(v_days) <> cardinality(p_days) then
    raise exception 'BAD_REQUEST' using errcode = '22023';
  end if;

  with m as (
    select meal_date as d, count(*)::int as meals, coalesce(sum(unit_price_at_scan),0) as amount
      from public.meal_records where status = 'VALID' and meal_date = any(v_days) group by meal_date
  ), c as (
    select valid_date as d, count(*)::int as coupons
      from public.coupons where presented_at is not null and valid_date = any(v_days) group by valid_date
  ), j as (
    select coalesce(m.d, c.d) as d, coalesce(m.meals,0) as meals, coalesce(m.amount,0) as amount, coalesce(c.coupons,0) as coupons
      from m full join c on c.d = m.d
  )
  select coalesce(jsonb_agg(jsonb_build_object('date', d, 'meals', meals, 'amount', amount, 'coupons', coupons) order by d), '[]'::jsonb),
         coalesce(sum(meals),0)::int, coalesce(sum(amount),0), coalesce(sum(coupons),0)::int
    into v_daily, v_meals, v_amount, v_coupons from j;

  if v_meals is distinct from p_meals or v_amount is distinct from p_amount then
    return jsonb_build_object('ok', false, 'meals', v_meals, 'amount', v_amount);
  end if;

  -- partial: at least one day of the month with a meal or a coupon was left out
  v_partial := exists (select 1 from public.meal_records
                        where status = 'VALID' and meal_date >= v_from and meal_date < v_to and not (meal_date = any(v_days)))
            or exists (select 1 from public.coupons
                        where presented_at is not null and valid_date >= v_from and valid_date < v_to and not (valid_date = any(v_days)));

  -- 20 random hexadecimal characters, in groups of four
  v_code := upper(replace(gen_random_uuid()::text, '-', ''));
  v_code := substr(v_code,1,4)||'-'||substr(v_code,5,4)||'-'||substr(v_code,9,4)||'-'||substr(v_code,21,4)||'-'||substr(v_code,25,4);

  insert into public.report_checks(code, month, days, partial, meals, amount, coupons, daily, output, generated_at, generated_by, generated_by_name)
  values (v_code, p_month, v_days, v_partial, v_meals, v_amount, v_coupons, v_daily, p_output, v_at, auth.uid(), v_name);

  return jsonb_build_object('ok', true, 'code', v_code, 'generated_at', v_at);
end $$;

-- Anyone holding the code printed on a report can read that report's totals. No employee data.
create or replace function public.verify_report(p_code text)
returns jsonb language sql stable security definer set search_path = '' as $$
  select jsonb_build_object('code', r.code, 'month', r.month, 'partial', r.partial, 'meals', r.meals, 'amount', r.amount,
           'coupons', r.coupons, 'daily', r.daily, 'generated_at', r.generated_at,
           'profile', (select p.role from public.profiles p where p.id = r.generated_by))
    from public.report_checks r
   where r.code = upper(trim(p_code));
$$;

revoke execute on function public.register_report(text, date[], integer, numeric, text) from public, anon;
grant execute on function public.register_report(text, date[], integer, numeric, text) to authenticated;
revoke execute on function public.verify_report(text) from public;
grant execute on function public.verify_report(text) to anon, authenticated;


-- v47 access rules: new accounts inactive, deactivated accounts blocked, meal date and price set by the server
alter table public.profiles alter column is_active set default false;

create or replace function public.my_role() returns text
language sql stable security definer set search_path to '' as $f$
  select role from public.profiles where id = auth.uid() and is_active;
$f$;

alter policy p_emp_read      on public.employees        to authenticated using ((select public.my_role()) is not null);
alter policy p_badge_read    on public.badges           to authenticated using ((select public.my_role()) is not null);
alter policy p_meal_read     on public.meal_records     to authenticated using ((select public.my_role()) is not null);
alter policy p_service_read  on public.meal_services    to authenticated using ((select public.my_role()) is not null);
alter policy p_price_read    on public.meal_prices      to authenticated using ((select public.my_role()) is not null);
alter policy p_provider_read on public.providers        to authenticated using ((select public.my_role()) is not null);
alter policy p_import_read   on public.employee_imports to authenticated using ((select public.my_role()) is not null);
alter policy p_settings_read on public.app_settings     to authenticated using ((select public.my_role()) is not null);
alter policy p_audit_insert  on public.audit_log        to authenticated with check ((select public.my_role()) is not null);

create or replace function public.guard_meal_insert() returns trigger
language plpgsql security definer set search_path to '' as $f$
declare
  v_today date := (now() at time zone 'Africa/Porto-Novo')::date;
  v_price numeric;
begin
  if auth.uid() is null then return new; end if;  -- maintenance from the Supabase dashboard
  -- 3 days back: meals scanned without network are sent later
  if new.meal_date is null or new.meal_date > v_today or new.meal_date < v_today - 3 then
    raise exception 'Date du repas refusée par le serveur';
  end if;
  if not exists (select 1 from public.employees e where e.employee_id = new.employee_id) then
    raise exception 'Matricule inconnu';
  end if;
  select p.amount into v_price from public.meal_prices p
   where p.effective_from <= new.meal_date and (p.effective_to is null or p.effective_to >= new.meal_date)
   order by p.effective_from desc, p.created_at desc limit 1;
  if v_price is null then raise exception 'Aucun tarif pour cette date'; end if;
  new.unit_price_at_scan := v_price;
  new.scanner_user_id := auth.uid();
  new.created_at := now();
  return new;
end $f$;
revoke execute on function public.guard_meal_insert() from public, anon, authenticated;
drop trigger if exists guard_meal_insert on public.meal_records;
create trigger guard_meal_insert before insert on public.meal_records
  for each row execute function public.guard_meal_insert();


-- v47 server checks (applied 2026-12-14): eligibility and revoked badge, audit stamp, no "delete everything" for the app
create or replace function public.guard_meal_insert() returns trigger
language plpgsql security definer set search_path to '' as $f$
declare v_today date := (now() at time zone 'Africa/Porto-Novo')::date; v_price numeric; v_elig boolean;
begin
  if auth.uid() is null then return new; end if;  -- maintenance from the Supabase dashboard
  -- 3 days back: meals scanned without network are sent later
  if new.meal_date is null or new.meal_date > v_today or new.meal_date < v_today - 3 then raise exception 'Date du repas refusée par le serveur'; end if;
  select e.is_eligible into v_elig from public.employees e where e.employee_id = new.employee_id;
  if not found then raise exception 'Matricule inconnu'; end if;
  if v_elig is not true then raise exception 'Employé non éligible'; end if;
  if exists (select 1 from public.badges b where b.employee_id = new.employee_id and b.status = 'REVOKED')
     and not exists (select 1 from public.badges b where b.employee_id = new.employee_id and b.status = 'ACTIVE') then
    raise exception 'Badge révoqué';
  end if;
  select p.amount into v_price from public.meal_prices p where p.effective_from <= new.meal_date and (p.effective_to is null or p.effective_to >= new.meal_date) order by p.effective_from desc, p.created_at desc limit 1;
  if v_price is null then raise exception 'Aucun tarif pour cette date'; end if;
  new.unit_price_at_scan := v_price; new.scanner_user_id := auth.uid(); new.created_at := now();
  return new;
end $f$;

create or replace function public.guard_audit_insert() returns trigger
language plpgsql security definer set search_path to '' as $f$
begin
  if auth.uid() is null then return new; end if;  -- maintenance from the Supabase dashboard
  new.user_id := auth.uid();
  new.user_email := coalesce((select p.full_name from public.profiles p where p.id = auth.uid()), new.user_email);
  new.created_at := now();
  return new;
end $f$;
revoke execute on function public.guard_audit_insert() from public, anon, authenticated;
drop trigger if exists guard_audit_insert on public.audit_log;
create trigger guard_audit_insert before insert on public.audit_log for each row execute function public.guard_audit_insert();

revoke execute on function public.reset_canteen_data() from public, anon, authenticated;
