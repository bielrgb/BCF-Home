# BCF-Home – Windows-App

Privater Launcher von BCF als echte Windows-App (Electron).
Die App prüft bei **jedem Start** und danach **alle 60 Sekunden im Hintergrund**
auf GitHub (Repo `bielrgb/BCF-Home`, Releases), ob es eine neue Version gibt.
Der Download läuft **automatisch**: Ein gefundenes Update lädt von selbst
herunter. Seit 1.0.12 startet die App danach aber **nicht mehr von selbst
neu**: Unten links neben der Mini-Zeile erscheint ein orangefarbener Button
„🔄 Jetzt neu starten" – erst der Klick darauf installiert das Update still
(`quitAndInstall(true, true)` – der NSIS-Assistent mit seinen Klick-Seiten
erscheint bei Updates nie) und startet die App in die neue Version. So kann
man erst fertig machen, was man gerade tut. Ein Info-Fenster zeigt den
Download-Fortschritt – im aktuell eingestellten Thema und in der
eingestellten Schrift der App; nach dem Download darf es geschlossen werden.

**Keine Adminrechte nötig:** Der NSIS-Installer läuft als Per-User-Installation
(`perMachine: false`, `allowElevation: false`) in den Benutzerordner –
keine UAC-Abfrage, auch Auto-Updates laufen ohne Adminrechte.

**Versionswechsel:** Jede Version liegt als eigenes Release auf GitHub.
Im Launcher unter Einstellungen → Updates werden die aktuelle Version und
die letzten fünf älteren Versionen aufgelistet; per Knopfdruck lädt der
Installer der gewählten Version herunter und ersetzt die installierte
Version.

## Verbundene Version (1.1.0)

Ab 1.1.0 hängen die Konten an einem eigenen Supabase-Server
(seit 1.1.4 fünf Konten: B, C, F, E und M – Konto M wird serverseitig
per markus-account.sql angelegt)
(EU/Frankfurt, Free-Plan): Server-Login mit serverseitig gehashten
Passwörtern, eigene Einstellungen/Profilbilder/verbundene Accounts pro
Profil – synchron auf allen Geräten –, echte Chats zwischen den PCs,
Anwesenheit mit Discord-Status (Online/Abwesend/Beschäftigt/Unsichtbar)
und „Zuletzt online"-Anzeige wie bei WhatsApp. Dazu: Admin-Fenster nur
im Konto von B (alle Konten sehen, Passwort/Einstellungen/PIN
zurücksetzen, aus Logins werfen, mit Admin-Protokoll), Geräte-Verwaltung
pro Profil, optionaler PIN-Schutz beim Start und Direkteinstieg ins
gemerkte Profil. In der App liegt nur der öffentliche anon-Key –
der service_role-Key existiert in der App nirgends. Die Datenbank wird
mit `supabase-schema.sql` im Supabase-Dashboard angelegt (SQL-Editor);
RLS-Policies sorgen dafür, dass jedes Konto nur seine Daten sieht.
Ohne Verbindung läuft der lokale Stand weiter (Offline-Hinweis in der
Sidebar), Chat-Nachrichten warten in einer Warteschlange und werden
automatisch nachgesendet.

## So kommt die App auf GitHub

1. **Repo:** `https://github.com/bielrgb/BCF-Home` (existiert bereits).
2. **Code hochladen:** Inhalt dieses Ordners ins Repo (ohne `node_modules`).
3. **Tag setzen:** Version in der `package.json` prüfen, dann Tag erstellen:
   `git tag v1.1.0` und `git push origin v1.1.0`.
4. **Release erscheint:** Die GitHub Action (`.github/workflows/build-windows.yml`)
   baut auf einem Windows-Runner den NSIS-Installer und hängt ihn samt
   `latest.yml` ans Release zum Tag. Das dauert ein paar Minuten.

## So laufen Updates

- Neue Version bauen: Zahl in der `package.json` hochzählen
  (`1.0.12` → `1.1.0` …), committen, neuen Tag `v1.1.0` pushen.
- Fertig. Jede installierte App findet das Release beim nächsten Start oder
  innerhalb von 60 Sekunden im laufenden Betrieb (Hintergrund-Prüfung) und
  lädt es automatisch herunter. Installiert und neu gestartet wird erst per
  Klick auf den Button „🔄 Jetzt neu starten" unten links in der App
  (Installation still, kein Installations-Assistent).
  Niemand muss Dateien von Hand weiterschicken.
- **Zurückwechseln:** Einstellungen → Updates → „Version wechseln" –
  ältere Version aus der Liste wählen, Installer lädt herunter, starten, fertig.

## Lokal testen

- `npm install`
- `npm start` – startet die App mit der Oberfläche unter `app/`.
- `npm run dist` – baut den Windows-Installer lokal in den Ordner `dist/`.

## Hinweise

- **Oberfläche:** Die komplette BCF-Home-Oberfläche (Stand 1.1.0) liegt
  eigenständig unter `app/` (Startseite, E-Mail, Labels, Chats, Projekte,
  Einstellungen mit Themen/Schriftarten/Tönen/Effekten/Info). Zustand wird
  lokal pro Konto im Gerät gespeichert (localStorage).
- **Profil-Trennung (ab 1.0.11):** Jedes der fünf Profile (B, C, F, E, M) hat
  seinen eigenen, getrennten Bereich: eigene Einstellungen, eigenes
  Profilbild, eigener Anzeigename, eigene verbundene Dienste, eigene
  Entwürfe, eigene Chat-Töne, eigene Sidebar-Reihenfolge – alles wird pro
  Konto im localStorage gespeichert (`u_<konto>_…`). Standardmäßig ist bei
  keinem Profil ein Dienst verbunden.
- **Ehrliche Grenzen:** Konten, Einstellungen, Profilbilder, Chats,
  Anwesenheit und Vorschläge laufen ab 1.1.0 echt über den Server (siehe
  oben) – dafür muss die Migration `supabase-schema.sql` einmal im
  Supabase-Dashboard ausgeführt worden sein. E-Mails sind weiterhin der
  gekennzeichnete Stand vom 23. Dezember 2026 und erscheinen nur im Profil
  von B; der echte Live-Abruf pro Adresse läuft über die jeweilige
  Gmail-Verbindung (OAuth pro Adresse) und ist ein Folgeprojekt. Mail-
  Verschiebungen und Status-Änderungen werden bis dahin pro Konto in einer
  Warteschlange vorgemerkt (Gmail-Abgleich), nicht als erledigt behauptet.
  Bis zu 5 E-Mail-Adressen pro Profil lassen sich hinterlegen/verwalten;
  der Umschalter in der E-Mail-Ansicht wirkt sofort, ohne Neustart.
  Instagram-DMs werden bewusst nicht im Launcher angezeigt (kein sauberer
  API-Zugang in der App) – sie laufen weiter direkt über Instagram.
  News und Wetter werden live geladen, wenn möglich.
- **Code-Signing:** Der Installer ist nicht signiert. Windows zeigt beim
  ersten Installieren deshalb eine SmartScreen-Warnung („Weitere Informationen"
  → „Trotzdem ausführen"). Für den privaten Gebrauch ist das in Ordnung.
- **Icon:** Eigenes BCF-Logo als `build/icon.ico` (mehrere Größen) und
  `build/icon.png` – wird für App, Installer und Taskleiste verwendet.
