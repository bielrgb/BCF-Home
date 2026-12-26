# BCF-Home 1.1.0 – Plan für die verbundene Version

## Zielbild

BCF-Home wird von einer rein lokalen App zu einer verbundenen App mit einem gemeinsamen Backend. Jedes der vier festen Konten – `b`, `c`, `f` und `edin` – erhält serverseitig einen eigenen Bereich:

- Konto und Passwort werden serverseitig verwaltet; Passwörter liegen ausschließlich gehasht vor.
- Einstellungen, Profilbild und Status werden zwischen den Geräten desselben Kontos synchronisiert.
- Chats funktionieren echt zwischen den PCs der vier Nutzer.
- Anwesenheit und ein selbst gewählter Discord-artiger Status werden bei den Chat-Partnern angezeigt.
- Verbesserungsvorschläge und Sprachnotizen erreichen echt das Administrator Panel von Konto `b`.
- GitHub bleibt ausschließlich für App-Updates zuständig und speichert keine Nutzerdaten.

Die App behält einen lokalen Cache für schnelle Anzeige und kurze Offline-Phasen. Bei Konflikten gilt: **Der Server ist die Wahrheit**, der lokale Stand wird danach wieder aufgebaut.

---

## 1) Backend-Wahl

### Empfehlung: Supabase im Free Tier

Supabase passt für BCF-Home am besten, weil es die benötigten Bausteine in einem Dienst vereint:

- **Postgres-Datenbank** für Konten, Einstellungen, Chats, Vorschläge und Status.
- **Supabase Auth** für serverseitige Anmeldung und sicher gehashte Passwörter.
- **Realtime** für neue Chat-Nachrichten, Vorschläge und Anwesenheitsänderungen.
- **Storage** für Profilbilder und Sprachnotizen in privaten Buckets.
- **Row Level Security (RLS)** dafür, dass jedes Konto nur auf seine erlaubten Daten zugreifen kann.
- **Kostenloser Einstieg** im Free Tier; für vier private Nutzer ist das Volumen klein.

In der App werden nur die öffentliche Projekt-URL und der `anon`-Key verwendet. Der geheime `service_role`-Key darf **niemals** in der App, im GitHub-Repo oder in einer ausgelieferten Datei stehen.

### Alternativen

- **Firebase:** Ebenfalls schnell einsetzbar, aber Datenmodell, Regeln und spätere Migration sind stärker an Googles NoSQL- und Regel-System gebunden; für die relationalen Chat- und Kontodaten ist Postgres übersichtlicher.
- **Eigener kleiner Server:** Maximale Kontrolle, verursacht aber laufende Verantwortung für Betrieb, HTTPS, Updates, Backups, Verfügbarkeit und Sicherheit – für ein privates Vier-Personen-Projekt unverhältnismäßig.

---

## 2) Datenmodell

### Grundsätze

- Es gibt nur die vier festen Konto-IDs: `b`, `c`, `f`, `edin`.
- Die eigentlichen Zugangsdaten verwaltet **Supabase Auth** in seinem geschützten Auth-Schema. Passwörter werden dort gehasht gespeichert und **nicht zusätzlich** in einer öffentlichen App-Tabelle abgelegt.
- Die Tabelle `accounts` enthält nur Profil- und Zuordnungsdaten.
- Jede fachliche Tabelle wird per RLS abgesichert. UI-Verbote allein sind keine Sicherheit.
- Profilbilder und Sprachnotizen liegen in privaten Storage-Buckets; die Datenbank speichert nur deren Pfade.
- Konto `b` ist Administrator. Auch diese Berechtigung wird serverseitig per RLS bzw. Datenbankfunktion geprüft.

### SQL-Schema (Entwurf)

```sql
-- Nur die vier vorgesehenen Konten erlauben.
create type public.account_id as enum ('b', 'c', 'f', 'edin');

create type public.manual_status as enum (
  'online',
  'away',
  'busy',
  'invisible'
);

create type public.suggestion_kind as enum ('text', 'voice');
create type public.suggestion_state as enum ('new', 'read', 'done');

-- Profil-/Zuordnungsdaten. Keine Passwörter in dieser Tabelle:
-- Zugangsdaten und Passwort-Hashes verwaltet Supabase Auth.
create table public.accounts (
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

-- Genau ein Einstellungsobjekt pro Konto. Die App darf weiterhin in
-- benannten Bereichen speichern, z. B. design, tones, notifications, chats.
create table public.account_settings (
  account_id public.account_id primary key
    references public.accounts(id) on delete cascade,
  settings jsonb not null default '{}'::jsonb,
  version bigint not null default 1,
  updated_at timestamptz not null default now()
);

-- Ein privater 1:1-Chat zwischen zwei der vier Konten.
-- Die sortierte Paarung verhindert doppelte Chats für A+B und B+A.
create table public.chats (
  id uuid primary key default gen_random_uuid(),
  participant_low public.account_id not null references public.accounts(id),
  participant_high public.account_id not null references public.accounts(id),
  created_at timestamptz not null default now(),
  constraint chats_two_different_accounts
    check (participant_low < participant_high),
  constraint chats_unique_pair unique (participant_low, participant_high)
);

create table public.messages (
  id uuid primary key default gen_random_uuid(),
  chat_id uuid not null references public.chats(id) on delete cascade,
  sender_account_id public.account_id not null
    references public.accounts(id),
  body text not null check (char_length(body) between 1 and 4000),
  created_at timestamptz not null default now(),
  delivered_at timestamptz,
  read_at timestamptz
);

create index messages_chat_created_idx
  on public.messages (chat_id, created_at);

-- Verbesserungsvorschläge und Sprachnotizen für das Administrator Panel.
-- Bei Text ist body Pflicht, bei Sprache audio_path.
create table public.suggestions (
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

create index suggestions_created_idx
  on public.suggestions (created_at desc);

-- Manuell gewählter Status plus technische Anwesenheit.
-- Der Heartbeat aktualisiert last_seen_at; andere Nutzer sehen ein Konto
-- als offline, wenn der Heartbeat veraltet ist oder es unsichtbar ist.
create table public.presence (
  account_id public.account_id primary key
    references public.accounts(id) on delete cascade,
  manual_status public.manual_status not null default 'online',
  last_seen_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
```

### Storage-Buckets

- `avatars` – privat; ein Objekt pro Konto, z. B. `b/avatar.webp`.
- `voice-notes` – privat; Objekte z. B. `suggestions/<suggestion-id>.webm`.

Der Zugriff erfolgt über kurzlebige signierte URLs und Storage-Policies. Öffentliche Dauer-Links werden nicht verwendet.

### RLS-Leitlinien

Vor dem Produktivstart müssen mindestens diese Regeln getestet sein:

- Ein Nutzer kann sein eigenes `accounts`-Profil lesen; die vier Teilnehmer dürfen die Basisprofile der anderen für Chat-Listen und Statusanzeige lesen.
- `account_settings` darf nur das eigene Konto lesen und schreiben.
- Chat-Teilnehmer dürfen nur Chats lesen, an denen sie beteiligt sind, und dort nur als sie selbst Nachrichten einfügen.
- Vorschläge darf jeder eingeloggte Teilnehmer erstellen; lesen und ändern darf sie nur Konto `b`.
- `presence` darf jeder für sich selbst schreiben; lesen dürfen die vier Teilnehmer die Statusdaten der anderen.
- Storage-Policies beschränken Uploads auf den eigenen Kontobereich; Sprachnotizen darf nur `b` abrufen.
- Es gibt keine Richtlinie und keinen Client-Code mit `service_role`-Rechten.

---

## 3) Änderungen in der Electron-App

### 3.1 Backend-Client und Sitzungen

- `@supabase/supabase-js` als Abhängigkeit aufnehmen.
- Die Konfiguration besteht nur aus Supabase-Projekt-URL und `anon`-Key.
- Der Main-Prozess soll die Supabase-Sitzung und Tokens verwalten. Zugriffstoken werden mit Electrons `safeStorage` geschützt gespeichert, nicht unverschlüsselt im UI-Code oder in normalen Einstellungen.
- `preload.js` stellt der Oberfläche nur eine kleine, fest definierte IPC-API bereit, zum Beispiel:
  - `backend.login(username, password)`
  - `backend.logout()`
  - `backend.getSession()`
  - `backend.getSettings()` / `backend.updateSettings(section, value)`
  - `backend.setAvatar(fileData)` / `backend.getAvatarUrl(accountId)`
  - `backend.listChats()` / `backend.listMessages(chatId)` / `backend.sendMessage(chatId, body)`
  - `backend.setPresence(status)` / `backend.heartbeat()`
  - `backend.createSuggestion(...)`
  - `backend.listSuggestions()` – nur für Konto `b`
- Die Oberfläche erhält keine Datenbank-Rohzugriffe und keinen `service_role`-Key.

### 3.2 Login gegen den Server

- Die bisherige lokale Passwortprüfung wird durch Supabase Auth ersetzt.
- Die vier Auth-Nutzer werden einmal serverseitig angelegt und mit `accounts.auth_user_id` verknüpft.
- Die sichtbaren Benutzernamen bleiben `b`, `c`, `f`, `edin`. Intern kann Supabase Auth eine technische Login-Kennung verwenden; diese ist kein zusätzliches Passwort und kein Geheimnis.
- Nach erfolgreicher Anmeldung lädt die App Konto, Einstellungen, Profilbild, Status, Chats und – nur bei `b` – die Anzahl neuer Vorschläge.
- „Angemeldet bleiben“ speichert nur eine verschlüsselte Refresh-Sitzung auf diesem Gerät. Auf einem neuen Gerät muss sich die Person erneut anmelden.
- Nach der Umstellung darf es keinen stillen Rückfall auf die alten lokalen Passwörter geben; sonst entstehen zwei widersprüchliche Wahrheiten.

### 3.3 Sync-Strategie

- **Server ist die Wahrheit:** Nach dem Login werden serverseitige Einstellungen und Profildaten geladen und in den lokalen Cache übernommen.
- **Lokaler Cache:** Die letzte bekannte Version bleibt lokal verfügbar, damit die App schnell startet und bei kurzer Verbindungsstörung nicht leer ist.
- **Schreiben:** Änderungen werden optimistisch in der UI gezeigt, dann an den Server geschickt. Erst nach Serverbestätigung gelten sie als synchronisiert.
- **Offline-Warteschlange:** Nicht zugestellte Chat-Nachrichten und Vorschläge kommen in eine lokale Outbox und werden bei Rückkehr der Verbindung erneut gesendet. Doppelte Zustellung wird über eine clientseitig erzeugte Nachrichten-ID verhindert; dafür kann die produktive `messages`-Tabelle um ein eindeutiges `client_message_id` ergänzt werden.
- **Konflikte bei Einstellungen:** Jede Sektion (`design`, `tones`, `notifications`, `chats`, `profile`) wird getrennt gespeichert bzw. im JSONB gezielt zusammengeführt. `version` und `updated_at` helfen, veraltete Schreibvorgänge zu erkennen. Bei echtem Konflikt gewinnt zunächst der neueste Serverstand; lokale nicht synchronisierte Änderungen werden nicht kommentarlos verworfen.
- **Erstimport:** Beim ersten Server-Login kann die App die bisherigen lokalen Einstellungen und das lokale Profilbild dieses Geräts einmalig anbieten bzw. nach klarer Regel importieren. Danach ist der Server führend.

### 3.4 Anwesenheit und Discord-artiger Status

Im Profilbereich links wird „Angemeldet“ durch eine Statusanzeige ersetzt:

- Farbpunkt und Text, z. B. „Online“, „Abwesend“, „Beschäftigt“ oder „Offline/Unsichtbar“.
- Klick auf den Status öffnet eine Auswahl:
  - **Online**
  - **Abwesend (AFK)**
  - **Beschäftigt**
  - **Unsichtbar**
- Der manuell gewählte Status wird serverseitig in `presence.manual_status` gespeichert und auf allen Geräten dieses Kontos übernommen.
- Solange die App läuft und jemand angemeldet ist, sendet sie etwa alle 25 Sekunden einen Heartbeat. Beim Abmelden und beim regulären Schließen meldet sie sich zusätzlich ab.
- Andere sehen:
  - grün/„Online“, wenn Heartbeat frisch und Status `online` ist;
  - gelb/„Abwesend“, wenn Status `away` ist;
  - rot/„Beschäftigt“, wenn Status `busy` ist;
  - grau/„Offline“, wenn Status `invisible` ist oder der letzte Heartbeat zu alt ist.
- Der eigene Status bleibt für die betroffene Person selbst immer korrekt sichtbar, auch bei „Unsichtbar“.
- Dieselbe Anzeige erscheint bei den Chat-Partnern, damit vor dem Schreiben sichtbar ist, wer gerade da ist.

### 3.5 Chats

- Beim Öffnen des Chat-Bereichs werden die eigenen Chats und die neuesten Nachrichten vom Server geladen.
- Supabase Realtime abonniert neue Nachrichten in den eigenen Chats; zusätzlich dient ein zurückhaltender Polling-Fallback der Sicherheit, falls eine Realtime-Verbindung abreißt.
- Senden funktioniert optimistisch mit lokalem „wird gesendet“-Zustand; Serverbestätigung setzt die Zustell-/Gelesen-Anzeige.
- Ungelesene Zähler und die Glocke werden aus serverseitigen Nachrichten abgeleitet, nicht mehr aus einem nur lokalen Stand.
- Profilbild und Status eines Partners kommen aus `accounts` und `presence`, nicht aus einer lokalen Kopie eines anderen Geräts.

### 3.6 Verbesserungsvorschläge, Sprachnotizen und Administrator Panel

- Textvorschläge werden direkt in `suggestions` gespeichert.
- Sprachnotizen werden zuerst in den privaten Bucket `voice-notes` hochgeladen; danach wird der Datensatz mit `audio_path` angelegt.
- Das Administrator Panel erscheint nur im Konto `b`. Zusätzlich zur UI-Prüfung verhindern RLS-Regeln, dass andere Konten Vorschläge lesen.
- Konto `b` kann Vorschläge chronologisch ansehen, Sprachnotizen über signierte URLs abspielen und Einträge als gelesen/erledigt markieren.
- Die anderen Konten sehen nur ihre eigene Senden-Funktion und ihre eigenen noch nicht synchronisierten Einträge in der Outbox, nicht das Panel und nicht fremde Vorschläge.

---

## 4) Einrichtung in Reihenfolge

### Muse kann allein vorbereiten

1. Diesen Plan in konkrete Datenbank-Migrationen und RLS-Policies übersetzen.
2. SQL für Tabellen, Indizes, Storage-Buckets und Policies erstellen und lokal prüfen.
3. Die Electron-App auf eine austauschbare Backend-Schicht vorbereiten, ohne echte Schlüssel einzubauen.
4. Login-, Sync-, Presence-, Chat- und Admin-Panel-Abläufe gegen eine Testkonfiguration entwickeln.
5. Testfälle für Kontotrennung, RLS, Offline-Outbox, Statusanzeige und Admin-Zugriff vorbereiten.
6. GitHub-Release-Prozess und Installer-Build wie bisher vorbereiten.
7. Eine kurze Einrichtungs- und Testanleitung für die vier Nutzer schreiben.

### Biel muss selbst tun bzw. bestätigen

1. **Supabase-Konto registrieren** und sich mit seinem eigenen Konto anmelden; falls angeboten, Zwei-Faktor-Absicherung aktivieren.
2. **Projekt erstellen:** Projektname, Region und ein starkes Datenbankpasswort selbst festlegen bzw. bestätigen. Das Datenbankpasswort gehört in Biels Passwortmanager, nicht in den Chat und nicht ins Repo.
3. **Projekt-URL und `anon`-Key übergeben:** Diese beiden Werte sind für den App-Client vorgesehen. Die Übergabe soll trotzdem kontrolliert erfolgen, damit keine Verwechslung mit dem `service_role`-Key passiert.
4. **`service_role`-Key nicht herausgeben:** Falls ein einmaliger serverseitiger Einrichtungsschritt ihn benötigt, wird er nur in einer geschützten Server-/Edge-Function-Umgebung hinterlegt, niemals in der Electron-App.
5. **SQL-Migration ausführen oder die Ausführung im Supabase-Dashboard bestätigen:** Muse kann die fertige SQL-Datei bereitstellen; das Einspielen in Biels echtes Projekt muss in seinem angemeldeten Dashboard bzw. über eine von ihm freigegebene Verbindung geschehen.
6. **Vier Auth-Konten bestätigen:** Die Konten `b`, `c`, `f`, `edin` werden im Projekt angelegt. Jede Person sollte anschließend ihr eigenes Passwort selbst setzen oder ändern; ein dauerhaft geteiltes Anfangspasswort ist nicht sicher.
7. **Gemeinsamen Zwei-Geräte-Test freigeben:** Biel testet mit Laptop und PC bzw. zwei Konten, ob Einstellungen, Profilbild, Status, Chats und Admin-Panel korrekt synchron laufen.
8. **Release 1.1.0 freigeben:** Erst nach erfolgreichem Test wird das große Update allgemein für die vier Nutzer veröffentlicht.

### Danach erledigt Muse

- Migration und Policies in der vereinbarten Reihenfolge einspielen bzw. die Ausführung begleiten.
- App mit Projekt-URL und `anon`-Key konfigurieren.
- Testdaten bereinigen, ohne echte Nutzerdaten zu löschen.
- End-to-End-Tests dokumentieren und das GitHub-Release vorbereiten.

---

## 5) Ehrliche Grenzen und Sicherheitsregeln

- **Gmail bleibt ein Folgeprojekt:** Dass jeder seine eigenen E-Mails in BCF-Home sieht, erfordert pro Person einen eigenen Google-OAuth-Verbindungsablauf und eine sichere serverseitige Token-Verwaltung. Dieser Plan schafft nur die Konto- und Backend-Grundlage; die Gmail-Anbindung wird danach getrennt geplant und umgesetzt.
- **Passwörter nie im Klartext:** Keine Passwörter in der Datenbank-App-Tabelle, im Code, in GitHub, in Logs oder in Chatnachrichten. Supabase Auth speichert sie gehasht.
- **Kein `service_role`-Key in der App:** Dieser Schlüssel umgeht RLS und darf nur in einer geschützten Serverumgebung existieren.
- **GitHub ist nur Update-Kanal:** Dort liegen App-Code und Releases, aber keine Kontodaten, Chats, Einstellungen, Profilbilder oder Sprachnotizen.
- **Supabase ist ein externer Dienst:** Verfügbarkeit, Free-Tier-Grenzen und mögliche Projektpausen müssen beim Testen beobachtet werden. Vor einer dauerhaften Nutzung sollten Backups/Exporte der Datenbank vorgesehen werden.
- **Offline ist nicht dasselbe wie synchronisiert:** Ohne Internet kann die App lokale Daten anzeigen und Aktionen vormerken; andere Nutzer sehen sie erst nach erfolgreicher Serverzustellung.
- **Geräteverlust bleibt ein Restrisiko:** „Angemeldet bleiben“ ist Komfort. Bei Verlust eines Geräts muss die jeweilige Sitzung bzw. das Passwort serverseitig zurückgesetzt werden können.

---

## 6) Versions- und Release-Plan für 1.1.0

1. **Backend vorbereiten:** Supabase-Projekt, Schema, Storage und RLS in einer Testphase einrichten.
2. **App umbauen:** Auth, Backend-Client, Sync, Presence/Status, echte Chats und Admin-Panel integrieren.
3. **Migration testen:** Lokale Bestandsdaten eines Testgeräts importieren und auf einem zweiten Gerät gegenprüfen.
4. **Sicherheit testen:** Jedes Konto gegen die Daten der anderen testen; besonders Einstellungen, Chats, Storage und Vorschläge.
5. **Zwei-Geräte-Test:** Zwei Konten gleichzeitig anmelden, Statuswechsel, Heartbeat/Ausfall, Chatversand, Sprachnotiz und Admin-Panel prüfen.
6. **Version setzen:** App-Version auf `1.1.0` erhöhen und die Änderung als großes Update kennzeichnen.
7. **GitHub-Release wie bisher:** Tag `v1.1.0`, Windows-Installer durch den bestehenden GitHub-Actions-Ablauf bauen lassen und Release mit Installer, Blockmap und `latest.yml` veröffentlichen.
8. **Automatischer App-Updatefluss bleibt:** Installierte Apps laden das Update wie bisher herunter; der Neustart erfolgt über den eingeführten Button „Jetzt neu starten“, sobald der Nutzer bereit ist.
9. **Nachkontrolle:** Nach dem Update prüfen alle vier einmal Login, Profilbild, Status und Chat. Bei einem schweren Fehler kann über GitHub auf die vorherige App-Version zurückgewechselt werden; bereits serverseitig migrierte Daten bleiben dabei im Backend und werden nicht in lokale Altdaten zurückverwandelt.

**Fertig-Kriterium:** Version 1.1.0 gilt erst als fertig, wenn ein Konto auf zwei Geräten denselben Einstellungs- und Profilstand zeigt, zwei Konten in Echtzeit chatten können, der manuelle Status korrekt angezeigt wird und eine Sprachnotiz aus einem anderen Konto sicher im Administrator Panel von `b` ankommt.
