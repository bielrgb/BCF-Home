-- =====================================================================
-- BCF-Home 1.10.0 – Admin darf Rang + Status fremder Konten setzen
-- =====================================================================
-- Ausfuehren: Supabase-Dashboard -> SQL Editor -> kompletten Inhalt
-- einfuegen -> Run. Idempotent (kann mehrfach laufen).
--
-- Inhalt:
--  * Neue Spalte accounts.rank_label – individueller Rang pro Konto
--    (Anzeige-Text, z. B. „Moderator", „VIP", Freitext bis 40 Zeichen).
--    Der Admin-Rang von Konto b bleibt davon unberuehrt: is_admin
--    traegt weiter die echte Admin-Rolle (Check im Hauptschema:
--    is_admin = (id = 'b')), und die App zeigt fuer b immer „Admin".
--  * Neue Policy presence_update_admin – NUR der Admin (Konto b,
--    geprueft per public.is_admin()) darf die Presence (Status)
--    fremder Konten setzen. Ohne diese Policy filtert RLS jede
--    fremde Zeile weg und die App meldet ehrlich „noch nicht
--    eingerichtet".
--
-- NICHT enthalten, weil schon vorhanden (Hauptschema, geprueft):
--  * accounts_update_admin (Admin darf accounts-Zeilen aendern –
--    damit laeuft auch der Anzeigename ohne neue SQL)
--  * Tabellen-GRANTs auf accounts/presence fuer authenticated
--    (Sammel-GRANT im Hauptschema) – hier trotzdem spaltengenau
--    noch einmal ausdruecklich gesetzt.
--  * admin_actions (Protokoll) inkl. Admin-RLS – jede Admin-
--    Aenderung an einem fremden Konto wird von der App dort mit
--    altem und neuem Wert eingetragen.
-- =====================================================================

-- ---------------------------------------------------------------------
-- 1) Rang-Spalte auf accounts
-- ---------------------------------------------------------------------
alter table public.accounts
  add column if not exists rank_label text
  check (rank_label is null or char_length(rank_label) between 1 and 40);

-- ---------------------------------------------------------------------
-- 2) Admin darf fremde Presence (Status) setzen – nur Konto b
-- ---------------------------------------------------------------------
drop policy if exists "presence_update_admin" on public.presence;

create policy "presence_update_admin"
  on public.presence for update to authenticated
  using (public.is_admin())
  with check (public.is_admin());

-- ---------------------------------------------------------------------
-- 3) GRANTs (spalten­genau, zusaetzlich zu den Sammel-GRANTs des
--    Hauptschemas – Lehre aus dem Login-Bug 2026-12-26: ohne GRANTs
--    gibt es 403 trotz korrekter RLS)
-- ---------------------------------------------------------------------
grant usage on schema public to authenticated;
grant update (rank_label, display_name) on public.accounts to authenticated;
grant update (manual_status) on public.presence to authenticated;
grant select on public.accounts to authenticated;
grant select on public.presence to authenticated;
