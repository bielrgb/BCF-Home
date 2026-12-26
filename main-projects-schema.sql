-- =====================================================================
-- BCF-Home 1.4.0 – Hauptprojekte (gemeinsame Projekte, nur Admin schreibt)
-- =====================================================================
-- Ausfuehren: Supabase-Dashboard -> SQL Editor -> kompletten Inhalt
-- einfuegen -> Run. Idempotent (kann gefahrlos erneut laufen).
--
-- Was diese Datei anlegt:
-- * Tabelle public.main_projects: DIE eine gemeinsame Wahrheit fuer
--   die Hauptprojekte. Sie stehen bei JEDEM Nutzer in der
--   Projektliste; Aenderungen des Admins sehen alle automatisch.
-- * Row Level Security: LESEN duerfen alle angemeldeten Konten,
--   SCHREIBEN (anlegen/aendern/loeschen) darf AUSSCHLIESSLICH der
--   Admin (Konto "b", geprueft ueber public.is_admin()). Das ist eine
--   echte Server-Sperre – keine versteckten Buttons: Selbst ein
--   direkter API-Aufruf eines anderen Kontos wird vom Server
--   abgelehnt.
-- * Die zwei bisherigen Standard-Projekte werden als Hauptprojekte
--   eingetragen (BC V1 Mod Menue + BCF-Home Launcher). Die App fuehrt
--   lokale Kopien dieser Projekte bei den Nutzern damit zusammen
--   (keine Duplikate).
--
-- Bis diese Datei ausgefuehrt ist, laeuft die App ehrlich im
-- bisherigen Stand weiter: Die zwei Standard-Projekte erscheinen
-- lokal als Hauptprojekte (fuer Nicht-Admins schreibgeschuetzt
-- angezeigt) und der Admin sieht im Launcher einen Hinweis auf
-- diese Datei. Erst NACH dem Ausfuehren greift die Server-Sperre
-- und die gemeinsame Liste fuer alle.
-- =====================================================================

-- ---------------------------------------------------------------------
-- 1) Tabelle
-- ---------------------------------------------------------------------
create table if not exists public.main_projects (
  id text primary key,
  name text not null check (char_length(name) between 1 and 120),
  folder text not null default 'Sonstiges',
  status text not null default 'in Arbeit',
  partner text not null default '',
  feature text not null default '',
  history jsonb not null default '[]'::jsonb,
  sort integer not null default 0,
  created_by text not null default 'b',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- updated_at automatisch pflegen (Funktion existiert aus dem
-- Hauptschema; zur Sicherheit hier erneut angelegt).
create or replace function public.touch_updated_at()
returns trigger language plpgsql as $$
begin
  new.updated_at = now();
  return new;
end $$;

do $$ begin
  create trigger main_projects_touch before update on public.main_projects
    for each row execute function public.touch_updated_at();
exception when duplicate_object then null; end $$;

-- ---------------------------------------------------------------------
-- 2) Row Level Security: alle lesen, NUR der Admin schreibt
-- ---------------------------------------------------------------------
alter table public.main_projects enable row level security;

drop policy if exists "main_projects_select_all" on public.main_projects;
drop policy if exists "main_projects_insert_admin" on public.main_projects;
drop policy if exists "main_projects_update_admin" on public.main_projects;
drop policy if exists "main_projects_delete_admin" on public.main_projects;

create policy "main_projects_select_all"
  on public.main_projects for select to authenticated
  using (true);

create policy "main_projects_insert_admin"
  on public.main_projects for insert to authenticated
  with check (public.is_admin());

create policy "main_projects_update_admin"
  on public.main_projects for update to authenticated
  using (public.is_admin())
  with check (public.is_admin());

create policy "main_projects_delete_admin"
  on public.main_projects for delete to authenticated
  using (public.is_admin());

-- ---------------------------------------------------------------------
-- 3) Seed: die zwei bisherigen Standard-Projekte als Hauptprojekte
-- ---------------------------------------------------------------------
insert into public.main_projects (id, name, folder, status, partner, feature, history, sort)
values
  ('bcv1', 'BC V1 Mod Menü', 'Gaming', 'läuft', 'C',
   'Skip Mission läuft einwandfrei (bestätigt 25.12.2026)',
   '[["25.12.2026","Skip Mission offiziell – im Spiel bestätigt ✅"],["25.12.2026","Peilsender-Diagnose als Test-Asi (nur Diagnose)"],["24.12.2026","Teleport-Reihenfolge im Hauptmenü geändert"]]'::jsonb,
   1),
  ('bcf', 'BCF-Home Launcher', 'Apps', 'läuft', 'C',
   'Verbundene Windows-App mit GitHub-Updates',
   '[["26.12.2026","Hauptprojekte eingeführt – gemeinsame Liste für alle, nur Admin schreibt"]]'::jsonb,
   2)
on conflict (id) do nothing;

-- ---------------------------------------------------------------------
-- 4) Realtime (Aenderungen duerfen live ankommen; die App fragt
--    zusaetzlich im bestehenden Aktualisierungs-Takt ab)
-- ---------------------------------------------------------------------
do $$ begin
  alter publication supabase_realtime add table public.main_projects;
exception when duplicate_object then null; end $$;

-- ---------------------------------------------------------------------
-- 5) Zugriffsrechte (GRANTs) – wie im Hauptschema-Nachtrag. Die
--    eigentliche Sperre bleibt die RLS oben: Nicht-Admins bekommen
--    trotz GRANT vom Server keine Schreib-Erlaubnis.
-- ---------------------------------------------------------------------
grant select, insert, update, delete on public.main_projects to authenticated;
grant all on public.main_projects to service_role;

-- =====================================================================
-- ERGAENZUNG (gleiche Datei, gleicher Lauf): APP-INFOS
-- Der Info-Bereich (Einstellungen -> Info) wird durch den Admin
-- bearbeitbar. Die Texte liegen zentral in EINER Zeile der Tabelle
-- public.app_info (data = JSONB mit allen Anzeige-Feldern) und
-- gelten fuer ALLE Konten. RLS wie bei den Hauptprojekten: alle
-- lesen, nur der Admin schreibt.
-- WICHTIG: Das Feld "version_label" ist REINER ANZEIGETEXT. Die
-- echte Update-Pruefung der App laeuft unveraendert ueber die
-- wirkliche App-Version (Updater/package.json) und liest dieses
-- Feld NIRGENDS aus – ein geaenderter Anzeigetext kann Updates
-- weder blockieren noch vortaeuschen.
-- =====================================================================
create table if not exists public.app_info (
  id text primary key default 'global' check (id = 'global'),
  data jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);

do $$ begin
  create trigger app_info_touch before update on public.app_info
    for each row execute function public.touch_updated_at();
exception when duplicate_object then null; end $$;

alter table public.app_info enable row level security;

drop policy if exists "app_info_select_all" on public.app_info;
drop policy if exists "app_info_insert_admin" on public.app_info;
drop policy if exists "app_info_update_admin" on public.app_info;

create policy "app_info_select_all"
  on public.app_info for select to authenticated
  using (true);

create policy "app_info_insert_admin"
  on public.app_info for insert to authenticated
  with check (public.is_admin());

create policy "app_info_update_admin"
  on public.app_info for update to authenticated
  using (public.is_admin())
  with check (public.is_admin());

-- Standard-Texte (entsprechen der bisherigen festen Anzeige).
insert into public.app_info (id, data)
values ('global', '{
  "title": "BCF-Home — euer Launcher",
  "tagline": "Ein privater Launcher nur für BCF",
  "subtitle": "E-Mails, Labels, Parsberg-Wetter, Schnellstart, Projekte — alles an einem Ort.",
  "creator": "BCF",
  "audience": "Nur für Freunde · Privat",
  "app_name": "BCF-Home",
  "version_label": "1.6.0",
  "first_version": "1.0.0",
  "created_label": "25. Dezember 2026",
  "design_label": "Offizielles BCF-Logo",
  "without_text": "🚫 Kein WhatsApp · 🚫 Keine Zahlungsdaten · 🚫 Keine Werbung · 🚫 Kein Tracking · 🚫 Keine Analyse-Tools · 🚫 Keine Cookies · 🚫 Keine Standortdaten · 🚫 Keine Online-Registrierung · 🚫 Keine Weitergabe von Daten · 🚫 Keine Adminrechte nötig · ✅ Eigener Server in der EU (Frankfurt) nur für eure fünf Konten · ✅ Passwörter nur gehasht auf dem Server",
  "footer_text": "© 2026 BCF. Alle Rechte vorbehalten. Privates Projekt – nicht zum Weiterverkauf."
}'::jsonb)
on conflict (id) do nothing;

grant select, insert, update, delete on public.app_info to authenticated;
grant all on public.app_info to service_role;

-- =====================================================================
-- ERGAENZUNG 2 (gleiche Datei): ADMIN-RUNDNACHRICHTEN
-- Tabelle public.broadcasts: Der Admin schickt eine Nachricht an
-- ALLE Konten (auch an sich selbst). Alle lesen, senden/loeschen
-- darf nur der Admin (RLS wie ueberall hier). Die App zeigt jede
-- Rundnachricht als Pop-up bei den ersten drei App-Starts nach dem
-- Senden (Zaehler lokal pro Konto gespeichert) plus eine Windows-
-- Benachrichtigung bei Live-Ankunft.
-- =====================================================================
create table if not exists public.broadcasts (
  id uuid primary key default gen_random_uuid(),
  body text not null check (char_length(body) between 1 and 1000),
  created_by text not null default 'b',
  created_at timestamptz not null default now()
);

alter table public.broadcasts enable row level security;

drop policy if exists "broadcasts_select_all" on public.broadcasts;
drop policy if exists "broadcasts_insert_admin" on public.broadcasts;
drop policy if exists "broadcasts_delete_admin" on public.broadcasts;

create policy "broadcasts_select_all"
  on public.broadcasts for select to authenticated
  using (true);

create policy "broadcasts_insert_admin"
  on public.broadcasts for insert to authenticated
  with check (public.is_admin());

create policy "broadcasts_delete_admin"
  on public.broadcasts for delete to authenticated
  using (public.is_admin());

do $$ begin
  alter publication supabase_realtime add table public.broadcasts;
exception when duplicate_object then null; end $$;

grant select, insert, update, delete on public.broadcasts to authenticated;
grant all on public.broadcasts to service_role;

-- =====================================================================
-- Fertig. Pruefbar im Dashboard: Table Editor -> main_projects
-- (2 Zeilen: bcv1 + bcf), app_info (1 Zeile: global), broadcasts
-- (noch leer – fuellt sich mit der ersten Rundnachricht).
-- =====================================================================
