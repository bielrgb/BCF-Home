-- =====================================================================
-- BCF-Home 1.1.0 – Supabase-Migration (verbundene Version)
-- =====================================================================
-- Ausfuehren: Supabase-Dashboard -> SQL Editor -> kompletten Inhalt
-- einfuegen -> Run. Die Datei ist idempotent aufgebaut, wo es sicher
-- moeglich ist (Tabellen/Policies werden bei Bedarf neu angelegt).
--
-- Sicherheitsregeln dieser Migration:
-- * Passwoerter liegen AUSSCHLIESSLICH in Supabase Auth (gehasht,
--   bcrypt). In public-Tabellen steht KEIN Passwort.
-- * Die vier Auth-Nutzer werden hier mit dem bisherigen lokalen
--   Start-Passwort "12345" angelegt (bcrypt-Hash via pgcrypto).
--   Jede Person kann ihr Passwort danach in der App aendern.
-- * Es gibt KEINEN service_role-Key in App/Repo. Zugriffsschutz
--   laeuft komplett ueber Row Level Security (RLS).
-- * Nur Konto "b" ist Admin (DB-Constraint + RLS + RPC-Pruefung).
-- =====================================================================

create extension if not exists pgcrypto;

-- ---------------------------------------------------------------------
-- 1) Typen
-- ---------------------------------------------------------------------
do $$ begin
  create type public.account_id as enum ('b', 'c', 'f', 'edin');
exception when duplicate_object then null; end $$;

do $$ begin
  create type public.manual_status as enum ('online', 'away', 'busy', 'invisible');
exception when duplicate_object then null; end $$;

do $$ begin
  create type public.suggestion_kind as enum ('text', 'voice');
exception when duplicate_object then null; end $$;

do $$ begin
  create type public.suggestion_state as enum ('new', 'read', 'done');
exception when duplicate_object then null; end $$;

-- ---------------------------------------------------------------------
-- 2) Tabellen
-- ---------------------------------------------------------------------

-- Profil-/Zuordnungsdaten. KEINE Passwoerter hier.
create table if not exists public.accounts (
  id public.account_id primary key,
  auth_user_id uuid not null unique references auth.users(id) on delete cascade,
  username text not null unique check (username in ('b', 'c', 'f', 'edin')),
  display_name text not null,
  avatar_path text,
  is_admin boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint accounts_only_b_is_admin check (is_admin = (id = 'b'))
);

-- Genau ein Einstellungsobjekt pro Konto (JSONB, Bereiche darin).
create table if not exists public.account_settings (
  account_id public.account_id primary key
    references public.accounts(id) on delete cascade,
  settings jsonb not null default '{}'::jsonb,
  version bigint not null default 1,
  updated_at timestamptz not null default now()
);

-- PIN-Zweitschutz pro Konto. Die PIN liegt nur als SHA-256-Hash mit
-- eigenem Salt vor. Nur das eigene Konto darf diese Zeile lesen.
create table if not exists public.account_security (
  account_id public.account_id primary key
    references public.accounts(id) on delete cascade,
  pin_hash text,
  pin_salt text,
  pin_enabled boolean not null default false,
  updated_at timestamptz not null default now()
);

-- Geraete, auf denen ein Konto angemeldet ist/war. "revoked = true"
-- bedeutet: Die App auf diesem Geraet muss sich beim naechsten
-- Heartbeat selbst abmelden (Sitzung widerrufen).
create table if not exists public.devices (
  id uuid primary key default gen_random_uuid(),
  account_id public.account_id not null
    references public.accounts(id) on delete cascade,
  device_key text not null,
  device_name text not null default '',
  platform text not null default 'windows',
  first_seen_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  revoked boolean not null default false,
  constraint devices_unique_per_account unique (account_id, device_key)
);

create index if not exists devices_account_idx on public.devices (account_id);

-- 1:1-Chats zwischen zwei der vier Konten (sortierte Paarung).
create table if not exists public.chats (
  id uuid primary key default gen_random_uuid(),
  participant_low public.account_id not null references public.accounts(id),
  participant_high public.account_id not null references public.accounts(id),
  created_at timestamptz not null default now(),
  constraint chats_two_different_accounts
    check (participant_low < participant_high),
  constraint chats_unique_pair unique (participant_low, participant_high)
);

create table if not exists public.messages (
  id uuid primary key default gen_random_uuid(),
  chat_id uuid not null references public.chats(id) on delete cascade,
  sender_account_id public.account_id not null
    references public.accounts(id),
  body text not null check (char_length(body) between 1 and 4000),
  client_message_id text,
  created_at timestamptz not null default now(),
  delivered_at timestamptz,
  read_at timestamptz
);

create index if not exists messages_chat_created_idx
  on public.messages (chat_id, created_at);
create unique index if not exists messages_client_id_idx
  on public.messages (client_message_id) where client_message_id is not null;

-- Verbesserungsvorschlaege + Sprachnotizen fuer das Administrator Panel.
create table if not exists public.suggestions (
  id uuid primary key default gen_random_uuid(),
  sender_account_id public.account_id not null
    references public.accounts(id),
  kind public.suggestion_kind not null,
  body text check (body is null or char_length(body) between 1 and 4000),
  audio_path text,
  audio_duration_seconds integer check (
    audio_duration_seconds is null or audio_duration_seconds >= 0
  ),
  state public.suggestion_state not null default 'new',
  created_at timestamptz not null default now(),
  read_at timestamptz,
  constraint suggestions_content_matches_kind check (
    (kind = 'text' and body is not null and audio_path is null)
    or
    (kind = 'voice' and audio_path is not null)
  )
);

create index if not exists suggestions_created_idx
  on public.suggestions (created_at desc);

-- Manuell gewaehlter Status + Heartbeat-Anwesenheit.
create table if not exists public.presence (
  account_id public.account_id primary key
    references public.accounts(id) on delete cascade,
  manual_status public.manual_status not null default 'online',
  last_seen_at timestamptz not null default now(),
  typing_to text,
  typing_at timestamptz,
  updated_at timestamptz not null default now()
);

-- Tipp-Spalten auch nachtragen, falls die Tabelle schon existiert.
alter table public.presence add column if not exists typing_to text;
alter table public.presence add column if not exists typing_at timestamptz;

-- Admin-Protokoll: Jede Admin-Aktion wird nachvollziehbar festgehalten
-- (wer, was, bei wem, wann). Nur der Administrator (Konto b) darf lesen
-- und schreiben – erzwungen per RLS-Policy unten bei den Policies.
create table if not exists public.admin_actions (
  id bigint generated always as identity primary key,
  admin_id public.account_id not null
    references public.accounts(id) on delete cascade,
  action text not null,
  target public.account_id
    references public.accounts(id) on delete set null,
  detail text,
  created_at timestamptz not null default now()
);

-- updated_at automatisch pflegen.
create or replace function public.touch_updated_at()
returns trigger language plpgsql as $$
begin
  new.updated_at = now();
  return new;
end $$;

do $$ begin
  create trigger accounts_touch before update on public.accounts
    for each row execute function public.touch_updated_at();
exception when duplicate_object then null; end $$;
do $$ begin
  create trigger settings_touch before update on public.account_settings
    for each row execute function public.touch_updated_at();
exception when duplicate_object then null; end $$;
do $$ begin
  create trigger security_touch before update on public.account_security
    for each row execute function public.touch_updated_at();
exception when duplicate_object then null; end $$;
do $$ begin
  create trigger presence_touch before update on public.presence
    for each row execute function public.touch_updated_at();
exception when duplicate_object then null; end $$;

-- ---------------------------------------------------------------------
-- 3) Hilfsfunktionen (werden von den Policies benutzt)
-- ---------------------------------------------------------------------

-- Konto-ID des aktuell angemeldeten Auth-Nutzers.
create or replace function public.current_account_id()
returns public.account_id
language sql stable security definer set search_path = public as $$
  select id from public.accounts where auth_user_id = auth.uid()
$$;

-- Ist der angemeldete Nutzer der Admin (Konto b)?
create or replace function public.is_admin()
returns boolean
language sql stable security definer set search_path = public as $$
  select coalesce(
    (select is_admin from public.accounts where auth_user_id = auth.uid()),
    false)
$$;

-- ---------------------------------------------------------------------
-- 4) Row Level Security aktivieren + Policies
-- ---------------------------------------------------------------------
alter table public.accounts enable row level security;
alter table public.account_settings enable row level security;
alter table public.account_security enable row level security;
alter table public.devices enable row level security;
alter table public.chats enable row level security;
alter table public.messages enable row level security;
alter table public.suggestions enable row level security;
alter table public.presence enable row level security;
alter table public.admin_actions enable row level security;

-- Alte Policies dieses Schemas entfernen (idempotent).
do $$
declare p record;
begin
  for p in
    select schemaname, tablename, policyname from pg_policies
    where schemaname = 'public'
      and tablename in ('accounts','account_settings','account_security',
                        'devices','chats','messages','suggestions','presence')
  loop
    execute format('drop policy if exists %I on public.%I', p.policyname, p.tablename);
  end loop;
end $$;

-- accounts: Alle vier duerfen die Basisprofile lesen (Chat-Liste/Status).
-- Aendern darf jeder nur sein eigenes Profil; der Admin darf alle
-- aendern (z. B. Anzeigename zuruecksetzen).
create policy "admin_actions_admin_all"
  on public.admin_actions for all to authenticated
  using (public.is_admin())
  with check (public.is_admin() and admin_id = public.current_account_id());

create policy "accounts_select_all_four"
  on public.accounts for select to authenticated
  using (true);
create policy "accounts_update_own"
  on public.accounts for update to authenticated
  using (auth_user_id = auth.uid())
  with check (auth_user_id = auth.uid());
create policy "accounts_update_admin"
  on public.accounts for update to authenticated
  using (public.is_admin())
  with check (public.is_admin());

-- account_settings: Nur das eigene Konto liest/schreibt. Der Admin darf
-- lesen und zuruecksetzen (update/delete), aber nicht fremde PINs sehen
-- (dafuer ist account_security getrennt und admin-frei).
create policy "settings_select_own"
  on public.account_settings for select to authenticated
  using (account_id = public.current_account_id());
create policy "settings_insert_own"
  on public.account_settings for insert to authenticated
  with check (account_id = public.current_account_id());
create policy "settings_update_own"
  on public.account_settings for update to authenticated
  using (account_id = public.current_account_id())
  with check (account_id = public.current_account_id());
create policy "settings_delete_own"
  on public.account_settings for delete to authenticated
  using (account_id = public.current_account_id());
create policy "settings_select_admin"
  on public.account_settings for select to authenticated
  using (public.is_admin());
create policy "settings_update_admin"
  on public.account_settings for update to authenticated
  using (public.is_admin())
  with check (public.is_admin());
create policy "settings_delete_admin"
  on public.account_settings for delete to authenticated
  using (public.is_admin());

-- account_security (PIN): Strikt nur das eigene Konto. Der Admin darf
-- eine PIN nur LOESCHEN (Zuruecksetzen), niemals lesen.
create policy "security_select_own"
  on public.account_security for select to authenticated
  using (account_id = public.current_account_id());
create policy "security_insert_own"
  on public.account_security for insert to authenticated
  with check (account_id = public.current_account_id());
create policy "security_update_own"
  on public.account_security for update to authenticated
  using (account_id = public.current_account_id())
  with check (account_id = public.current_account_id());
create policy "security_delete_own"
  on public.account_security for delete to authenticated
  using (account_id = public.current_account_id());
create policy "security_delete_admin"
  on public.account_security for delete to authenticated
  using (public.is_admin());

-- devices: Eigene Geraete verwalten; Admin sieht alle und darf
-- widerrufen (update) bzw. entfernen (delete).
create policy "devices_select_own"
  on public.devices for select to authenticated
  using (account_id = public.current_account_id());
create policy "devices_select_admin"
  on public.devices for select to authenticated
  using (public.is_admin());
create policy "devices_insert_own"
  on public.devices for insert to authenticated
  with check (account_id = public.current_account_id() and revoked = false);
create policy "devices_update_own"
  on public.devices for update to authenticated
  using (account_id = public.current_account_id())
  with check (account_id = public.current_account_id());
create policy "devices_update_admin"
  on public.devices for update to authenticated
  using (public.is_admin())
  with check (public.is_admin());
create policy "devices_delete_own"
  on public.devices for delete to authenticated
  using (account_id = public.current_account_id());
create policy "devices_delete_admin"
  on public.devices for delete to authenticated
  using (public.is_admin());

-- chats: Nur Teilnehmer sehen/erstellen ihre Chats.
create policy "chats_select_participant"
  on public.chats for select to authenticated
  using (public.current_account_id() in (participant_low, participant_high));
create policy "chats_insert_participant"
  on public.chats for insert to authenticated
  with check (public.current_account_id() in (participant_low, participant_high));

-- messages: Nur Chat-Teilnehmer lesen; senden nur als man selbst und
-- nur in eigenen Chats; Update (delivered/read) nur fuer Teilnehmer.
create policy "messages_select_participant"
  on public.messages for select to authenticated
  using (exists (
    select 1 from public.chats c
    where c.id = chat_id
      and public.current_account_id() in (c.participant_low, c.participant_high)
  ));
create policy "messages_insert_sender"
  on public.messages for insert to authenticated
  with check (
    sender_account_id = public.current_account_id()
    and exists (
      select 1 from public.chats c
      where c.id = chat_id
        and public.current_account_id() in (c.participant_low, c.participant_high)
    )
  );
create policy "messages_update_participant"
  on public.messages for update to authenticated
  using (exists (
    select 1 from public.chats c
    where c.id = chat_id
      and public.current_account_id() in (c.participant_low, c.participant_high)
  ))
  with check (exists (
    select 1 from public.chats c
    where c.id = chat_id
      and public.current_account_id() in (c.participant_low, c.participant_high)
  ));

-- suggestions: Jeder darf eigene Vorschlaege einreichen. Lesen/aendern
-- darf NUR der Admin (Administrator Panel). Loeschen nur Admin.
create policy "suggestions_insert_own"
  on public.suggestions for insert to authenticated
  with check (sender_account_id = public.current_account_id());
create policy "suggestions_select_admin"
  on public.suggestions for select to authenticated
  using (public.is_admin());
create policy "suggestions_update_admin"
  on public.suggestions for update to authenticated
  using (public.is_admin())
  with check (public.is_admin());
create policy "suggestions_delete_admin"
  on public.suggestions for delete to authenticated
  using (public.is_admin());

-- presence: Alle vier duerfen den Status der anderen lesen (Anzeige
-- "unsichtbar" wird in der App als Offline dargestellt). Schreiben
-- nur die eigene Zeile.
create policy "presence_select_all_four"
  on public.presence for select to authenticated
  using (true);
create policy "presence_insert_own"
  on public.presence for insert to authenticated
  with check (account_id = public.current_account_id());
create policy "presence_update_own"
  on public.presence for update to authenticated
  using (account_id = public.current_account_id())
  with check (account_id = public.current_account_id());

-- ---------------------------------------------------------------------
-- 5) Admin-RPCs (nur Konto b; Pruefung IN der Funktion)
-- ---------------------------------------------------------------------

-- Passwort eines Kontos zuruecksetzen (neuer bcrypt-Hash in Supabase
-- Auth) + alle Geraete dieses Kontos widerrufen, damit es sich mit
-- dem neuen Passwort neu anmelden muss.
create or replace function public.admin_reset_password(
  target public.account_id, new_password text)
returns void
language plpgsql security definer set search_path = public, auth as $$
begin
  if not public.is_admin() then
    raise exception 'Nur der Admin darf Passwoerter zuruecksetzen';
  end if;
  if char_length(new_password) < 4 then
    raise exception 'Passwort zu kurz';
  end if;
  update auth.users u
     set encrypted_password = crypt(new_password, gen_salt('bf')),
         updated_at = now()
    from public.accounts a
   where a.id = target and u.id = a.auth_user_id;
  update public.devices set revoked = true where account_id = target;
end $$;

-- Ein Konto aus allen Logins werfen: Alle Geraete widerrufen. Die App
-- prueft den Widerruf bei jedem Heartbeat und meldet sich dann selbst
-- ab; zusaetzlich kann der Nutzer sein Passwort aendern.
create or replace function public.admin_revoke_devices(target public.account_id)
returns void
language plpgsql security definer set search_path = public as $$
begin
  if not public.is_admin() then
    raise exception 'Nur der Admin darf Sitzungen widerrufen';
  end if;
  update public.devices set revoked = true where account_id = target;
end $$;

-- Einstellungen eines Kontos auf Standard zuruecksetzen.
create or replace function public.admin_reset_settings(target public.account_id)
returns void
language plpgsql security definer set search_path = public as $$
begin
  if not public.is_admin() then
    raise exception 'Nur der Admin darf Einstellungen zuruecksetzen';
  end if;
  update public.account_settings
     set settings = '{}'::jsonb, version = version + 1
   where account_id = target;
  delete from public.account_security where account_id = target;
end $$;

revoke all on function public.admin_reset_password(public.account_id, text) from public;
revoke all on function public.admin_revoke_devices(public.account_id) from public;
revoke all on function public.admin_reset_settings(public.account_id) from public;
grant execute on function public.admin_reset_password(public.account_id, text) to authenticated;
grant execute on function public.admin_revoke_devices(public.account_id) to authenticated;
grant execute on function public.admin_reset_settings(public.account_id) to authenticated;

-- ---------------------------------------------------------------------
-- 6) Storage-Buckets (privat) + Policies
-- Pfade: avatars/<konto>/avatar.<ext>
--        voice-notes/<sender-konto>/<datei>.webm
-- ---------------------------------------------------------------------
insert into storage.buckets (id, name, public)
values ('avatars', 'avatars', false)
on conflict (id) do nothing;
insert into storage.buckets (id, name, public)
values ('voice-notes', 'voice-notes', false)
on conflict (id) do nothing;

do $$
declare p record;
begin
  for p in
    select policyname from pg_policies
    where schemaname = 'storage' and tablename = 'objects'
      and policyname like 'bcf_%'
  loop
    execute format('drop policy if exists %I on storage.objects', p.policyname);
  end loop;
end $$;

-- Avatare: Alle vier duerfen lesen (Chat-Koepfe/Profilbilder anzeigen,
-- per signierter URL). Hochladen/aendern/loeschen nur im eigenen Ordner.
create policy "bcf_avatars_select"
  on storage.objects for select to authenticated
  using (bucket_id = 'avatars');
create policy "bcf_avatars_insert_own"
  on storage.objects for insert to authenticated
  with check (
    bucket_id = 'avatars'
    and (storage.foldername(name))[1] = public.current_account_id()::text
  );
create policy "bcf_avatars_update_own"
  on storage.objects for update to authenticated
  using (
    bucket_id = 'avatars'
    and (storage.foldername(name))[1] = public.current_account_id()::text
  )
  with check (
    bucket_id = 'avatars'
    and (storage.foldername(name))[1] = public.current_account_id()::text
  );
create policy "bcf_avatars_delete_own"
  on storage.objects for delete to authenticated
  using (
    bucket_id = 'avatars'
    and (storage.foldername(name))[1] = public.current_account_id()::text
  );

-- Sprachnotizen: Hochladen nur in den eigenen Ordner. Lesen (signierte
-- URL erzeugen) nur der Admin. Loeschen nur der Admin.
create policy "bcf_voice_insert_own"
  on storage.objects for insert to authenticated
  with check (
    bucket_id = 'voice-notes'
    and (storage.foldername(name))[1] = public.current_account_id()::text
  );
create policy "bcf_voice_select_admin"
  on storage.objects for select to authenticated
  using (bucket_id = 'voice-notes' and public.is_admin());
create policy "bcf_voice_delete_admin"
  on storage.objects for delete to authenticated
  using (bucket_id = 'voice-notes' and public.is_admin());

-- ---------------------------------------------------------------------
-- 7) Realtime (neue Nachrichten, Vorschlaege, Anwesenheit)
-- ---------------------------------------------------------------------
do $$ begin
  alter publication supabase_realtime add table public.messages;
exception when duplicate_object then null; end $$;
do $$ begin
  alter publication supabase_realtime add table public.suggestions;
exception when duplicate_object then null; end $$;
do $$ begin
  alter publication supabase_realtime add table public.presence;
exception when duplicate_object then null; end $$;

-- ---------------------------------------------------------------------
-- 8) Seed: Vier Auth-Nutzer + Konten + Chats + Anwesenheit
-- Technische Login-Kennungen (keine echten E-Mail-Adressen, kein
-- Geheimnis): b@bcf-home.local usw. Start-Passwort: 12345 (bcrypt).
-- Feste UUIDs, damit accounts.auth_user_id stabil verknuepft ist.
-- ---------------------------------------------------------------------
insert into auth.users (
  instance_id, id, aud, role, email, encrypted_password,
  email_confirmed_at, raw_app_meta_data, raw_user_meta_data,
  created_at, updated_at, confirmation_token, email_change,
  email_change_token_new, recovery_token)
values
  ('00000000-0000-0000-0000-000000000000',
   '11111111-1111-4111-8111-111111111111', 'authenticated', 'authenticated',
   'b@bcf-home.local', crypt('12345', gen_salt('bf')), now(),
   '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', ''),
  ('00000000-0000-0000-0000-000000000000',
   '22222222-2222-4222-8222-222222222222', 'authenticated', 'authenticated',
   'c@bcf-home.local', crypt('12345', gen_salt('bf')), now(),
   '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', ''),
  ('00000000-0000-0000-0000-000000000000',
   '33333333-3333-4333-8333-333333333333', 'authenticated', 'authenticated',
   'f@bcf-home.local', crypt('12345', gen_salt('bf')), now(),
   '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', ''),
  ('00000000-0000-0000-0000-000000000000',
   '44444444-4444-4444-8444-444444444444', 'authenticated', 'authenticated',
   'edin@bcf-home.local', crypt('12345', gen_salt('bf')), now(),
   '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', '')
on conflict (id) do nothing;

insert into auth.identities (
  id, user_id, provider_id, identity_data, provider,
  last_sign_in_at, created_at, updated_at)
values
  (gen_random_uuid(), '11111111-1111-4111-8111-111111111111',
   '11111111-1111-4111-8111-111111111111',
   '{"sub":"11111111-1111-4111-8111-111111111111","email":"b@bcf-home.local"}',
   'email', now(), now(), now()),
  (gen_random_uuid(), '22222222-2222-4222-8222-222222222222',
   '22222222-2222-4222-8222-222222222222',
   '{"sub":"22222222-2222-4222-8222-222222222222","email":"c@bcf-home.local"}',
   'email', now(), now(), now()),
  (gen_random_uuid(), '33333333-3333-4333-8333-333333333333',
   '33333333-3333-4333-8333-333333333333',
   '{"sub":"33333333-3333-4333-8333-333333333333","email":"f@bcf-home.local"}',
   'email', now(), now(), now()),
  (gen_random_uuid(), '44444444-4444-4444-8444-444444444444',
   '44444444-4444-4444-8444-444444444444',
   '{"sub":"44444444-4444-4444-8444-444444444444","email":"edin@bcf-home.local"}',
   'email', now(), now(), now())
on conflict do nothing;

insert into public.accounts (id, auth_user_id, username, display_name, is_admin)
values
  ('b',    '11111111-1111-4111-8111-111111111111', 'b',    'Biel',      true),
  ('c',    '22222222-2222-4222-8222-222222222222', 'c',    'Clemens',   false),
  ('f',    '33333333-3333-4333-8333-333333333333', 'f',    'Francesco', false),
  ('edin', '44444444-4444-4444-8444-444444444444', 'edin', 'Edin',      false)
on conflict (id) do nothing;

insert into public.account_settings (account_id) values
  ('b'), ('c'), ('f'), ('edin')
on conflict (account_id) do nothing;

insert into public.account_security (account_id) values
  ('b'), ('c'), ('f'), ('edin')
on conflict (account_id) do nothing;

insert into public.presence (account_id) values
  ('b'), ('c'), ('f'), ('edin')
on conflict (account_id) do nothing;

-- Alle sechs 1:1-Chats vorab anlegen (Enum-Reihenfolge: b < c < f < edin).
insert into public.chats (participant_low, participant_high) values
  ('b', 'c'), ('b', 'f'), ('b', 'edin'),
  ('c', 'f'), ('c', 'edin'),
  ('f', 'edin')
on conflict (participant_low, participant_high) do nothing;

-- =====================================================================
-- Fertig. Pruefbar im Dashboard: Table Editor (9 Tabellen),
-- Storage (2 private Buckets), Authentication (4 Nutzer).
-- =====================================================================

-- ============================================================
-- NACHTRAG 2026-12-26: Tabellen-Zugriffsrechte (GRANTs).
-- Ohne diese Grants schlaegt JEDE Datenabfrage der App mit
-- "permission denied for table ..." (PG 42501) fehl, obwohl die
-- RLS-Policies existieren. Genau daran scheiterte der 1.1.0-Login
-- (Auth ok, Konto laden 403, App zeigte faelschlich
-- "Falsches Passwort"). Im Live-Projekt bereits ausgefuehrt.
-- ============================================================
grant usage on schema public to anon, authenticated, service_role;
grant select, insert, update, delete on all tables in schema public to anon, authenticated;
grant all on all tables in schema public to service_role;
grant execute on all functions in schema public to anon, authenticated, service_role;
alter default privileges in schema public grant select, insert, update, delete on tables to anon, authenticated;
