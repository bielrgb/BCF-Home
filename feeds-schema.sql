-- =====================================================================
-- BCF-Home 1.10.0 – Feeds-Bereich (Posts, Kommentare, Reaktionen)
-- =====================================================================
-- Ausfuehren: Supabase-Dashboard -> SQL Editor -> kompletten Inhalt
-- einfuegen -> Run. Idempotent (kann mehrfach laufen).
--
-- Inhalt:
--  * Tabelle feed_posts     – Text- und/oder Bild-Posts der fuenf Konten
--  * Tabelle feed_comments  – Kommentare unter den Posts
--  * Tabelle feed_reactions – Emoji-Reaktionen auf Posts
--  * Storage-Bucket "feed-images" (privat) + Policies
--    Dateipfad: <eigenes_konto>/<dateiname> – Hochladen nur in den
--    eigenen Konto-Ordner. Bild-Limit 10 MB erzwingt die App
--    (Renderer + Main-Prozess), wie bei den Chat-Anhaengen.
-- Sicherheit (RLS):
--  * Lesen: alle fuenf angemeldeten Konten (der Feed ist gemeinsam).
--  * Schreiben/Loeschen: nur die EIGENEN Posts und Kommentare.
--  * Moderation: Der Admin (Konto b, public.is_admin()) darf jeden
--    Post loeschen (Kommentare/Reaktionen des Posts fallen per
--    ON DELETE CASCADE mit weg).
-- GRANTs sind ausdruecklich enthalten (Lehre aus dem Login-Bug
-- 2026-12-26: ohne Tabellen-GRANTs gab es 403 trotz korrekter RLS).
-- =====================================================================

-- ---------------------------------------------------------------------
-- 1) Tabellen
-- ---------------------------------------------------------------------
create table if not exists public.feed_posts (
  id uuid primary key default gen_random_uuid(),
  account_id public.account_id not null
    references public.accounts(id) on delete cascade,
  text text not null default '' check (char_length(text) <= 2000),
  image_path text,
  created_at timestamptz not null default now(),
  constraint feed_posts_has_content check (char_length(text) > 0 or image_path is not null)
);

create index if not exists feed_posts_created_idx
  on public.feed_posts (created_at desc);

create table if not exists public.feed_comments (
  id uuid primary key default gen_random_uuid(),
  post_id uuid not null references public.feed_posts(id) on delete cascade,
  account_id public.account_id not null
    references public.accounts(id) on delete cascade,
  text text not null check (char_length(text) between 1 and 1000),
  created_at timestamptz not null default now()
);

create index if not exists feed_comments_post_idx
  on public.feed_comments (post_id, created_at asc);

create table if not exists public.feed_reactions (
  id uuid primary key default gen_random_uuid(),
  post_id uuid not null references public.feed_posts(id) on delete cascade,
  account_id public.account_id not null
    references public.accounts(id) on delete cascade,
  emoji text not null check (char_length(emoji) between 1 and 16),
  created_at timestamptz not null default now(),
  constraint feed_reactions_unique unique (post_id, account_id, emoji)
);

create index if not exists feed_reactions_post_idx
  on public.feed_reactions (post_id);

alter table public.feed_posts enable row level security;
alter table public.feed_comments enable row level security;
alter table public.feed_reactions enable row level security;

-- ---------------------------------------------------------------------
-- 2) RLS-Policies
-- ---------------------------------------------------------------------
drop policy if exists "feed_posts_select_all" on public.feed_posts;
drop policy if exists "feed_posts_insert_own" on public.feed_posts;
drop policy if exists "feed_posts_delete_own" on public.feed_posts;
drop policy if exists "feed_posts_delete_admin" on public.feed_posts;

create policy "feed_posts_select_all"
  on public.feed_posts for select to authenticated
  using (true);

create policy "feed_posts_insert_own"
  on public.feed_posts for insert to authenticated
  with check (account_id = public.current_account_id());

create policy "feed_posts_delete_own"
  on public.feed_posts for delete to authenticated
  using (account_id = public.current_account_id());

create policy "feed_posts_delete_admin"
  on public.feed_posts for delete to authenticated
  using (public.is_admin());

drop policy if exists "feed_comments_select_all" on public.feed_comments;
drop policy if exists "feed_comments_insert_own" on public.feed_comments;
drop policy if exists "feed_comments_delete_own" on public.feed_comments;

create policy "feed_comments_select_all"
  on public.feed_comments for select to authenticated
  using (true);

create policy "feed_comments_insert_own"
  on public.feed_comments for insert to authenticated
  with check (account_id = public.current_account_id());

create policy "feed_comments_delete_own"
  on public.feed_comments for delete to authenticated
  using (account_id = public.current_account_id());

drop policy if exists "feed_reactions_select_all" on public.feed_reactions;
drop policy if exists "feed_reactions_insert_own" on public.feed_reactions;
drop policy if exists "feed_reactions_delete_own" on public.feed_reactions;

create policy "feed_reactions_select_all"
  on public.feed_reactions for select to authenticated
  using (true);

create policy "feed_reactions_insert_own"
  on public.feed_reactions for insert to authenticated
  with check (account_id = public.current_account_id());

create policy "feed_reactions_delete_own"
  on public.feed_reactions for delete to authenticated
  using (account_id = public.current_account_id());

-- ---------------------------------------------------------------------
-- 3) GRANTs (Pflicht – ohne sie schlaegt PostgREST mit 403 fehl)
-- ---------------------------------------------------------------------
grant usage on schema public to authenticated;
grant select, insert, delete on public.feed_posts to authenticated;
grant select, insert, delete on public.feed_comments to authenticated;
grant select, insert, delete on public.feed_reactions to authenticated;

-- ---------------------------------------------------------------------
-- 4) Storage-Bucket "feed-images" (privat) + Policies
--    Pfad: <konto>/<dateiname>
-- ---------------------------------------------------------------------
insert into storage.buckets (id, name, public)
values ('feed-images', 'feed-images', false)
on conflict (id) do nothing;

drop policy if exists "bcf_feedimages_select" on storage.objects;
drop policy if exists "bcf_feedimages_insert_own" on storage.objects;
drop policy if exists "bcf_feedimages_delete_own" on storage.objects;
drop policy if exists "bcf_feedimages_delete_admin" on storage.objects;

-- Lesen: alle angemeldeten Konten (Feed ist gemeinsam).
create policy "bcf_feedimages_select"
  on storage.objects for select to authenticated
  using (bucket_id = 'feed-images');

-- Hochladen: nur in den eigenen Konto-Ordner (erster Pfad-Teil).
create policy "bcf_feedimages_insert_own"
  on storage.objects for insert to authenticated
  with check (
    bucket_id = 'feed-images'
    and (storage.foldername(name))[1] = public.current_account_id()::text
  );

-- Loeschen: nur eigene Dateien.
create policy "bcf_feedimages_delete_own"
  on storage.objects for delete to authenticated
  using (
    bucket_id = 'feed-images'
    and (storage.foldername(name))[1] = public.current_account_id()::text
  );

-- Moderation: Der Admin darf Feed-Bilder loeschen (z. B. wenn er
-- einen fremden Post entfernt).
create policy "bcf_feedimages_delete_admin"
  on storage.objects for delete to authenticated
  using (bucket_id = 'feed-images' and public.is_admin());
