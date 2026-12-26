-- =====================================================================
-- BCF-Home 1.9.0 – Chat-Extras: Reaktionen + Datei-Anhaenge
-- =====================================================================
-- Ausfuehren: Supabase-Dashboard -> SQL Editor -> kompletten Inhalt
-- einfuegen -> Run. Idempotent (kann mehrfach laufen).
--
-- Inhalt:
--  * Tabelle message_reactions  – Emoji-Reaktionen auf Nachrichten
--  * Tabelle message_attachments – Verknuepfung Nachricht <-> Datei
--  * Storage-Bucket "chat-files" (privat) + Policies
-- Sicherheit: Zugriff nur fuer die zwei Chat-Teilnehmer (geprueft
-- ueber public.chats + public.current_account_id(), wie bei den
-- Nachrichten-Policies im Hauptschema). Dateipfad im Bucket:
-- <chat_id>/<eigenes_konto>/<dateiname> – Hochladen nur in den
-- eigenen Konto-Ordner eines Chats, an dem man teilnimmt.
-- GRANTs sind ausdruecklich enthalten (Lehre aus dem Login-Bug
-- 2026-12-26: ohne Tabellen-GRANTs gab es 403 trotz korrekter RLS).
-- =====================================================================

-- ---------------------------------------------------------------------
-- 1) Tabellen
-- ---------------------------------------------------------------------
create table if not exists public.message_reactions (
  id uuid primary key default gen_random_uuid(),
  chat_id uuid not null references public.chats(id) on delete cascade,
  message_id uuid not null references public.messages(id) on delete cascade,
  account_id public.account_id not null
    references public.accounts(id) on delete cascade,
  emoji text not null check (char_length(emoji) between 1 and 16),
  created_at timestamptz not null default now(),
  constraint message_reactions_unique unique (message_id, account_id, emoji)
);

create index if not exists message_reactions_chat_idx
  on public.message_reactions (chat_id, message_id);

create table if not exists public.message_attachments (
  id uuid primary key default gen_random_uuid(),
  chat_id uuid not null references public.chats(id) on delete cascade,
  message_id uuid not null references public.messages(id) on delete cascade,
  sender_account_id public.account_id not null
    references public.accounts(id),
  file_name text not null check (char_length(file_name) between 1 and 200),
  file_size bigint not null default 0 check (file_size >= 0),
  content_type text not null default '',
  storage_path text not null,
  created_at timestamptz not null default now()
);

create index if not exists message_attachments_chat_idx
  on public.message_attachments (chat_id, message_id);

alter table public.message_reactions enable row level security;
alter table public.message_attachments enable row level security;

-- ---------------------------------------------------------------------
-- 2) RLS-Policies (nur Chat-Teilnehmer)
-- ---------------------------------------------------------------------
drop policy if exists "reactions_select_participant" on public.message_reactions;
drop policy if exists "reactions_insert_own" on public.message_reactions;
drop policy if exists "reactions_delete_own" on public.message_reactions;

create policy "reactions_select_participant"
  on public.message_reactions for select to authenticated
  using (exists (
    select 1 from public.chats c
    where c.id = chat_id
      and public.current_account_id() in (c.participant_low, c.participant_high)
  ));

create policy "reactions_insert_own"
  on public.message_reactions for insert to authenticated
  with check (
    account_id = public.current_account_id()
    and exists (
      select 1 from public.chats c
      where c.id = chat_id
        and public.current_account_id() in (c.participant_low, c.participant_high)
    )
  );

create policy "reactions_delete_own"
  on public.message_reactions for delete to authenticated
  using (
    account_id = public.current_account_id()
    and exists (
      select 1 from public.chats c
      where c.id = chat_id
        and public.current_account_id() in (c.participant_low, c.participant_high)
    )
  );

drop policy if exists "attachments_select_participant" on public.message_attachments;
drop policy if exists "attachments_insert_sender" on public.message_attachments;

create policy "attachments_select_participant"
  on public.message_attachments for select to authenticated
  using (exists (
    select 1 from public.chats c
    where c.id = chat_id
      and public.current_account_id() in (c.participant_low, c.participant_high)
  ));

create policy "attachments_insert_sender"
  on public.message_attachments for insert to authenticated
  with check (
    sender_account_id = public.current_account_id()
    and exists (
      select 1 from public.chats c
      where c.id = chat_id
        and public.current_account_id() in (c.participant_low, c.participant_high)
    )
  );

-- ---------------------------------------------------------------------
-- 3) GRANTs (Pflicht – ohne sie schlaegt PostgREST mit 403 fehl)
-- ---------------------------------------------------------------------
grant usage on schema public to authenticated;
grant select, insert, delete on public.message_reactions to authenticated;
grant select, insert on public.message_attachments to authenticated;

-- ---------------------------------------------------------------------
-- 4) Storage-Bucket "chat-files" (privat) + Policies
--    Pfad: <chat_id>/<konto>/<dateiname>
-- ---------------------------------------------------------------------
insert into storage.buckets (id, name, public)
values ('chat-files', 'chat-files', false)
on conflict (id) do nothing;

drop policy if exists "bcf_chatfiles_select" on storage.objects;
drop policy if exists "bcf_chatfiles_insert_own" on storage.objects;
drop policy if exists "bcf_chatfiles_delete_own" on storage.objects;

-- Lesen: nur Teilnehmer des Chats aus dem ersten Pfad-Teil.
create policy "bcf_chatfiles_select"
  on storage.objects for select to authenticated
  using (
    bucket_id = 'chat-files'
    and exists (
      select 1 from public.chats c
      where c.id::text = (storage.foldername(name))[1]
        and public.current_account_id() in (c.participant_low, c.participant_high)
    )
  );

-- Hochladen: nur in den eigenen Konto-Ordner (zweiter Pfad-Teil)
-- eines Chats, an dem man teilnimmt.
create policy "bcf_chatfiles_insert_own"
  on storage.objects for insert to authenticated
  with check (
    bucket_id = 'chat-files'
    and (storage.foldername(name))[2] = public.current_account_id()::text
    and exists (
      select 1 from public.chats c
      where c.id::text = (storage.foldername(name))[1]
        and public.current_account_id() in (c.participant_low, c.participant_high)
    )
  );

-- Loeschen: nur eigene Dateien.
create policy "bcf_chatfiles_delete_own"
  on storage.objects for delete to authenticated
  using (
    bucket_id = 'chat-files'
    and (storage.foldername(name))[2] = public.current_account_id()::text
  );
