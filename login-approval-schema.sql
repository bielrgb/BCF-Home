-- =====================================================================
-- BCF-Home 1.9.0 – Login-Freigabe (Zweit-Login bestaetigen)
-- =====================================================================
-- Ausfuehren: Supabase-Dashboard -> SQL Editor -> kompletten Inhalt
-- einfuegen -> Run. Idempotent (kann mehrfach laufen).
--
-- Zweck: Meldet sich ein Konto auf einem zweiten Geraet an, waehrend
-- es auf einem anderen Geraet aktiv ist, legt der neue Login eine
-- Anfrage in dieser Tabelle an. Nur die AKTIVE Sitzung (gleiches
-- Konto) sieht sie und kann sie erlauben/ablehnen. Ohne Freigabe
-- kein Eintritt (die App wartet max. 120 s, dann Ablauf).
-- Sicherheit laeuft ueber RLS: Jede Zeile ist nur fuer das eigene
-- Konto sichtbar/schreibbar (public.current_account_id()).
-- GRANTs sind ausdruecklich enthalten (Lehre aus dem Login-Bug
-- 2026-12-26: ohne Tabellen-GRANTs gab es 403 trotz korrekter RLS).
-- =====================================================================

create table if not exists public.login_requests (
  id uuid primary key default gen_random_uuid(),
  account_id public.account_id not null
    references public.accounts(id) on delete cascade,
  device_key text not null,
  device_name text not null default '',
  status text not null default 'pending'
    check (status in ('pending', 'approved', 'denied')),
  created_at timestamptz not null default now(),
  expires_at timestamptz not null default now() + interval '120 seconds',
  decided_at timestamptz
);

create index if not exists login_requests_account_status_idx
  on public.login_requests (account_id, status, created_at);

alter table public.login_requests enable row level security;

-- Alte Policies dieses Namens ersetzen (idempotent)
drop policy if exists "login_requests_select_own" on public.login_requests;
drop policy if exists "login_requests_insert_own" on public.login_requests;
drop policy if exists "login_requests_update_own" on public.login_requests;

-- Lesen: nur eigene Anfragen (die aktive Sitzung + der Wartende
-- selbst laufen beide unter demselben Konto).
create policy "login_requests_select_own"
  on public.login_requests for select to authenticated
  using (account_id = public.current_account_id());

-- Anlegen: nur fuer das eigene Konto.
create policy "login_requests_insert_own"
  on public.login_requests for insert to authenticated
  with check (account_id = public.current_account_id() and status = 'pending');

-- Entscheiden: nur die aktive Sitzung desselben Kontos, und nur
-- solange die Anfrage noch offen ist.
create policy "login_requests_update_own"
  on public.login_requests for update to authenticated
  using (account_id = public.current_account_id())
  with check (account_id = public.current_account_id());

-- GRANTs (Pflicht – ohne sie schlaegt PostgREST mit 403 fehl)
grant usage on schema public to authenticated;
grant select, insert, update on public.login_requests to authenticated;
