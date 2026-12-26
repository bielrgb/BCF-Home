-- =====================================================================
-- BCF-Home 1.1.4 – Server-Konto fuer das fuenfte Profil "Markus"
-- ---------------------------------------------------------------------
-- STATUS: NOCH NICHT AUSGEFUEHRT. Diese Datei ist die Vorbereitung.
-- Sie legt das Konto "m" serverseitig exakt im Muster der vier
-- bestehenden Konten aus supabase-schema.sql (Abschnitt 8, Seed) an:
-- Auth-Nutzer + accounts-Zeile + Einstellungen + Sicherheit +
-- Anwesenheit + die vier 1:1-Chats mit b, c, f und edin.
-- Start-Passwort: 12345 (bcrypt, wie bei allen Konten; in der App
-- aenderbar). Markus ist KEIN Admin – nur Konto b bleibt Admin
-- (die Datenbank erzwingt das zusaetzlich per Check).
--
-- AUSFUEHRUNG (Supabase-Dashboard -> SQL Editor), in dieser
-- Reihenfolge:
--   SCHRITT 1 einzeln ausfuehren (neuer Enum-Wert 'm'). Erst wenn
--   er durch ist, SCHRITT 2 ausfuehren – ein neuer Enum-Wert darf
--   in Postgres nicht in derselben Transaktion benutzt werden, in
--   der er angelegt wurde. Der SQL-Editor fuehrt jede
--   Uebermittlung getrennt aus.
--
-- Alle Schritte sind idempotent (on conflict do nothing bzw.
-- if exists / if not exists): Ein zweiter Lauf aendert nichts und
-- macht nichts kaputt.
-- =====================================================================

-- ---------------------------------------------------------------------
-- SCHRITT 1: Neuer Konto-Wert 'm' im Enum public.account_id
-- (Reihenfolge danach: b < c < f < edin < m – deshalb steht 'm' in
-- den Chat-Paaren in SCHRITT 2 immer als participant_high.)
-- ---------------------------------------------------------------------
alter type public.account_id add value if not exists 'm';

-- ---------------------------------------------------------------------
-- SCHRITT 2: Konto anlegen (erst ausfuehren, wenn SCHRITT 1 durch ist)
-- ---------------------------------------------------------------------

-- 2a) Die Username-Pruefung der accounts-Tabelle kennt bisher nur
-- die vier alten Namen – um 'm' erweitern (sonst lehnt die DB die
-- neue Zeile ab).
alter table public.accounts
  drop constraint if exists accounts_username_check;
alter table public.accounts
  add constraint accounts_username_check
  check (username in ('b', 'c', 'f', 'edin', 'm'));

-- 2b) Auth-Nutzer (feste UUID, damit accounts.auth_user_id stabil
-- verknuepft ist – gleiches Muster wie die vier Seed-Konten).
insert into auth.users (
  instance_id, id, aud, role, email, encrypted_password,
  email_confirmed_at, raw_app_meta_data, raw_user_meta_data,
  created_at, updated_at, confirmation_token, email_change,
  email_change_token_new, recovery_token)
values
  ('00000000-0000-0000-0000-000000000000',
   '55555555-5555-5555-5555-555555555555', 'authenticated', 'authenticated',
   'm@bcf-home.local', crypt('12345', gen_salt('bf')), now(),
   '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', '')
on conflict (id) do nothing;

insert into auth.identities (
  id, user_id, provider_id, identity_data, provider,
  last_sign_in_at, created_at, updated_at)
values
  (gen_random_uuid(), '55555555-5555-5555-5555-555555555555',
   '55555555-5555-5555-5555-555555555555',
   '{"sub":"55555555-5555-5555-5555-555555555555","email":"m@bcf-home.local"}',
   'email', now(), now(), now())
on conflict do nothing;

-- 2c) Profil-Zeile + Einstellungen + Sicherheit + Anwesenheit.
insert into public.accounts (id, auth_user_id, username, display_name, is_admin)
values
  ('m', '55555555-5555-5555-5555-555555555555', 'm', 'Markus', false)
on conflict (id) do nothing;

insert into public.account_settings (account_id) values
  ('m')
on conflict (account_id) do nothing;

insert into public.account_security (account_id) values
  ('m')
on conflict (account_id) do nothing;

insert into public.presence (account_id) values
  ('m')
on conflict (account_id) do nothing;

-- 2d) Die vier 1:1-Chats mit Markus vorab anlegen (Enum-Reihenfolge
-- b < c < f < edin < m, also 'm' immer als participant_high).
insert into public.chats (participant_low, participant_high) values
  ('b', 'm'), ('c', 'm'), ('f', 'm'), ('edin', 'm')
on conflict (participant_low, participant_high) do nothing;

-- PostgREST-Schema-Cache neu laden, damit der neue Enum-Wert und
-- die neuen Zeilen sofort ueber die REST-Schnittstelle sichtbar sind.
notify pgrst, 'reload schema';

-- =====================================================================
-- Fertig. Pruefbar im Dashboard: Authentication (5 Nutzer),
-- Table Editor -> accounts (5 Zeilen, m ohne Admin-Haken),
-- chats (10 Paare).
-- =====================================================================
