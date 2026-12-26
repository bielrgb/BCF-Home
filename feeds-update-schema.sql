-- =====================================================================
-- BCF-Home 1.11.0 – Feeds-Erweiterung (Anpinnen, Bearbeiten, News-Posts)
-- =====================================================================
-- Ausfuehren: Supabase-Dashboard -> SQL Editor -> kompletten Inhalt
-- einfuegen -> Run. Idempotent (kann mehrfach laufen).
-- Voraussetzung: feeds-schema.sql (1.10.0) wurde bereits ausgefuehrt.
--
-- Inhalt:
--  * feed_posts.pinned    – angepinnte Posts stehen oben und sind vom
--                           30-Tage-Auto-Loeschen ausgenommen
--  * feed_posts.edited_at – Zeitpunkt der letzten Bearbeitung
--  * feed_posts.kind      – 'post' (Nutzer) oder 'news' (News-Post)
--  * feed_posts.source    – Quellen-Label bei News-Posts
--  * feed_posts.link      – Artikel-Link bei News-Posts
--  * Unique-Index: pro News-Link hoechstens EIN News-Post
--  * UPDATE-Policies + UPDATE-GRANT auf feed_posts (Bearbeiten und
--    Anpinnen brauchen UPDATE – gab es in 1.10.0 noch nicht):
--      - eigene Posts: nur der Besitzer
--      - fremde Posts: nur der Admin (Konto b, public.is_admin())
--        (Anpinnen als Moderation; Loeschen lief schon ueber 1.10.0)
-- Bis diese Datei laeuft, degradiert die App ehrlich: Anpinnen,
-- Bearbeiten und News-Posts sind dann nicht aktiv (Hinweis im Feed),
-- der Rest des Feeds (Posten, Reagieren, Kommentieren, Loeschen)
-- laeuft unveraendert ueber feeds-schema.sql weiter.
-- =====================================================================

-- ---------------------------------------------------------------------
-- 1) Neue Spalten
-- ---------------------------------------------------------------------
alter table public.feed_posts
  add column if not exists pinned boolean not null default false;

alter table public.feed_posts
  add column if not exists edited_at timestamptz;

alter table public.feed_posts
  add column if not exists kind text not null default 'post'
    check (kind in ('post', 'news'));

alter table public.feed_posts
  add column if not exists source text
    check (source is null or char_length(source) <= 160);

alter table public.feed_posts
  add column if not exists link text
    check (link is null or char_length(link) <= 1000);

-- ---------------------------------------------------------------------
-- 2) News-Dedupe: hoechstens ein News-Post pro Artikel-Link
-- ---------------------------------------------------------------------
create unique index if not exists feed_posts_news_link_uidx
  on public.feed_posts (link)
  where kind = 'news' and link is not null;

create index if not exists feed_posts_pinned_idx
  on public.feed_posts (pinned desc, created_at desc);

-- ---------------------------------------------------------------------
-- 3) UPDATE-Policies (Bearbeiten + Anpinnen)
-- ---------------------------------------------------------------------
drop policy if exists "feed_posts_update_own" on public.feed_posts;
drop policy if exists "feed_posts_update_admin" on public.feed_posts;

create policy "feed_posts_update_own"
  on public.feed_posts for update to authenticated
  using (account_id = public.current_account_id())
  with check (account_id = public.current_account_id());

create policy "feed_posts_update_admin"
  on public.feed_posts for update to authenticated
  using (public.is_admin())
  with check (public.is_admin());

-- ---------------------------------------------------------------------
-- 4) GRANTs (Pflicht – ohne UPDATE-GRANT schlaegt PostgREST mit
--    403 fehl, auch wenn die RLS-Policies stimmen)
-- ---------------------------------------------------------------------
grant usage on schema public to authenticated;
grant update on public.feed_posts to authenticated;

-- PostgREST-Schema-Cache sicherheitshalber neu laden.
notify pgrst, 'reload schema';
