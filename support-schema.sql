-- =====================================================================
-- BCF-Home 1.1.2 – Support-Erweiterung fuer das Supabase-Schema
-- ---------------------------------------------------------------------
-- STATUS: NOCH NICHT AUSGEFUEHRT. Diese Datei ist die Vorbereitung.
-- Die App (ab 1.1.2) nutzt fuer Support-Anfragen und Fehler-Berichte
-- den neuen Eintragstyp kind='support' in der Tabelle "suggestions",
-- ein Betreff-Feld, ein Anhang-Feld (Logdatei) und einen privaten
-- Storage-Bucket "support-files". Solange diese Migration nicht im
-- Supabase-Dashboard ausgefuehrt ist, lehnt der Server Support-
-- Eintraege ab – die App merkt sie dann ehrlich auf dem Geraet vor
-- (lokale Warteschlange) und sendet sie nach der Migration beim
-- naechsten Login automatisch nach.
--
-- AUSFUEHRUNG (Supabase-Dashboard -> SQL Editor), in dieser Reihenfolge:
--   SCHRITT 1 einzeln ausfuehren (Enum-Wert). Erst wenn er durch ist,
--   SCHRITT 2 + 3 ausfuehren – ein neuer Enum-Wert darf in Postgres
--   nicht in derselben Transaktion benutzt werden, in der er angelegt
--   wurde. Der SQL-Editor fuehrt jede Uebermittlung getrennt aus.
--
-- RLS: Es sind KEINE neuen Tabellen-Policies noetig. Die vorhandenen
-- Policies auf "suggestions" (insert nur eigene, select/update/delete
-- nur Admin) gelten fuer kind='support' genauso.
-- =====================================================================

-- ---------------------------------------------------------------------
-- SCHRITT 1: Neuer Eintragstyp 'support' im Enum suggestion_kind
-- ---------------------------------------------------------------------
alter type public.suggestion_kind add value if not exists 'support';

-- ---------------------------------------------------------------------
-- SCHRITT 2: Neue Spalten + angepasste Inhalts-Pruefung
--   subject         = Betreff der Support-Anfrage (optional)
--   attachment_path = Pfad der angehaengten Logdatei im Bucket
--                     "support-files" (nur bei Fehler-Berichten)
-- ---------------------------------------------------------------------
alter table public.suggestions
  add column if not exists subject text
  check (subject is null or char_length(subject) between 1 and 200);

alter table public.suggestions
  add column if not exists attachment_path text;

alter table public.suggestions
  drop constraint if exists suggestions_content_matches_kind;

alter table public.suggestions
  add constraint suggestions_content_matches_kind check (
    (kind = 'text' and body is not null and audio_path is null)
    or
    (kind = 'voice' and audio_path is not null)
    or
    (kind = 'support' and (body is not null or audio_path is not null
                           or attachment_path is not null))
  );

-- ---------------------------------------------------------------------
-- SCHRITT 3: Privater Bucket "support-files" fuer Log-Anhaenge
--   Hochladen nur in den eigenen Ordner (<konto-id>/...).
--   Lesen (signierte URL) und Loeschen nur der Admin – wie bei den
--   Sprachnotizen ("voice-notes").
-- ---------------------------------------------------------------------
insert into storage.buckets (id, name, public)
values ('support-files', 'support-files', false)
on conflict (id) do nothing;

create policy "bcf_support_files_insert_own"
  on storage.objects for insert to authenticated
  with check (
    bucket_id = 'support-files'
    and (storage.foldername(name))[1] = public.current_account_id()::text
  );
create policy "bcf_support_files_select_admin"
  on storage.objects for select to authenticated
  using (bucket_id = 'support-files' and public.is_admin());
create policy "bcf_support_files_delete_admin"
  on storage.objects for delete to authenticated
  using (bucket_id = 'support-files' and public.is_admin());

-- PostgREST-Schema-Cache neu laden, damit die neuen Spalten sofort
-- ueber die REST-Schnittstelle sichtbar sind.
notify pgrst, 'reload schema';
