-- =====================================================================
-- BCF-Home · Erinnerungen-Schema (ab 1.10.0, Punkt 7)
-- ---------------------------------------------------------------------
-- EINMAL im Supabase SQL-Editor ausfuehren (Projekt „BCF-Home").
-- Bis dahin zeigt der Erinnerungen-Bereich ehrlich „noch nicht
-- eingerichtet" – es wird nichts lokal vorgetaeuscht.
--
-- Tabelle public.memories: ein Eintrag gehoert genau einem Konto.
--   account_id traegt den Enum-Typ public.account_id (wie in
--   feeds-schema.sql) – NICHT text: public.accounts.id ist dieser
--   Enum und public.current_account_id() liefert ihn. Mit text
--   wuerde Postgres die Datei ablehnen (FK „incompatible types"
--   und Policies „operator does not exist: text = account_id").
--   Fix 1.12.0-Vorbereitung, 2026-12-26.
--   Sichtbarkeit: PRIVAT (shared = false) sieht serverseitig NUR das
--   eigene Konto; GETEILT (shared = true) sehen alle fuenf Konten.
--   Schreiben/Loeschen darf immer nur der Besitzer selbst.
--   Zeitzone der Anzeige: Europe/Berlin (App-seitig).
-- Wiederholung: none | daily | weekly | monthly | yearly.
-- Schlummern: snooze_until verschiebt die faellige Erinnerung.
-- =====================================================================

create table if not exists public.memories (
  id           uuid primary key default gen_random_uuid(),
  account_id   public.account_id not null references public.accounts(id) on delete cascade,
  title        text not null check (char_length(title) between 1 and 140),
  body         text check (body is null or char_length(body) <= 2000),
  day          date not null,
  time_from    time,
  time_to      time,
  color        text not null default 'orange'
               check (color in ('orange','blue','green','red','purple','yellow')),
  repeat_rule  text not null default 'none'
               check (repeat_rule in ('none','daily','weekly','monthly','yearly')),
  remind       boolean not null default true,
  remind_time  time,
  shared       boolean not null default false,
  snooze_until timestamptz,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now()
);

create index if not exists memories_day_idx on public.memories (day);
create index if not exists memories_account_idx on public.memories (account_id);

alter table public.memories enable row level security;

-- Lesen: eigene Eintraege immer; geteilte Eintraege von allen fuenf.
-- Private Eintraege anderer Konten sind damit serverseitig NICHT
-- sichtbar (kein Policy-Zweig gibt sie frei).
drop policy if exists memories_select_visible on public.memories;
create policy memories_select_visible on public.memories
  for select to authenticated
  using (account_id = public.current_account_id() or shared = true);

-- Schreiben nur eigene Eintraege.
drop policy if exists memories_insert_own on public.memories;
create policy memories_insert_own on public.memories
  for insert to authenticated
  with check (account_id = public.current_account_id());

drop policy if exists memories_update_own on public.memories;
create policy memories_update_own on public.memories
  for update to authenticated
  using (account_id = public.current_account_id())
  with check (account_id = public.current_account_id());

drop policy if exists memories_delete_own on public.memories;
create policy memories_delete_own on public.memories
  for delete to authenticated
  using (account_id = public.current_account_id());

-- GRANTs wie bei den bisherigen Schemata (RLS bleibt die echte Schranke).
grant select, insert, update, delete on public.memories to authenticated;
