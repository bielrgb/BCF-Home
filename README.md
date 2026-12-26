# BCF-Home – Windows-App

Privater Launcher von BCF als echte Windows-App (Electron).
Die App prüft bei **jedem Start** und danach **alle 60 Sekunden im Hintergrund**
auf GitHub (Repo `bielrgb/BCF-Home`, Releases), ob es eine neue Version gibt.
Wenn ja, erscheint sofort ein blockierendes Update-Fenster – der Nutzer kann
nur **„Update"** (lädt automatisch herunter und installiert) oder **„Später"**
wählen. Nie automatisch ohne Fragen. Der „Update"-Knopf wird erst nach einem
sichtbaren 5-Sekunden-Countdown aktiv; das Fenster erscheint im aktuell
eingestellten Thema und in der eingestellten Schrift der App.

**Keine Adminrechte nötig:** Der NSIS-Installer läuft als Per-User-Installation
(`perMachine: false`, `allowElevation: false`) in den Benutzerordner –
keine UAC-Abfrage, auch Auto-Updates laufen ohne Adminrechte.

**Versionswechsel:** Jede Version liegt als eigenes Release auf GitHub.
Im Launcher unter Einstellungen → Updates werden alle Releases aufgelistet;
per Knopfdruck lädt der Installer der gewählten Version herunter und ersetzt
die installierte Version.

## So kommt die App auf GitHub

1. **Repo:** `https://github.com/bielrgb/BCF-Home` (existiert bereits).
2. **Code hochladen:** Inhalt dieses Ordners ins Repo (ohne `node_modules`).
3. **Tag setzen:** Version in der `package.json` prüfen, dann Tag erstellen:
   `git tag v1.0.8` und `git push origin v1.0.8`.
4. **Release erscheint:** Die GitHub Action (`.github/workflows/build-windows.yml`)
   baut auf einem Windows-Runner den NSIS-Installer und hängt ihn samt
   `latest.yml` ans Release zum Tag. Das dauert ein paar Minuten.

## So laufen Updates

- Neue Version bauen: Zahl in der `package.json` hochzählen
  (`1.0.7` → `1.0.8` …), committen, neuen Tag `v1.0.8` pushen.
- Fertig. Jede installierte App findet das Release beim nächsten Start oder
  innerhalb von 60 Sekunden im laufenden Betrieb (Hintergrund-Prüfung),
  zeigt das blockierende Update-Fenster und installiert auf Wunsch.
  Niemand muss Dateien von Hand weiterschicken.
- **Zurückwechseln:** Einstellungen → Updates → „Version wechseln" –
  ältere Version aus der Liste wählen, Installer lädt herunter, starten, fertig.

## Lokal testen

- `npm install`
- `npm start` – startet die App mit der Oberfläche unter `app/`.
- `npm run dist` – baut den Windows-Installer lokal in den Ordner `dist/`.

## Hinweise

- **Oberfläche:** Die komplette BCF-Home-Oberfläche (Stand 1.0.8) liegt
  eigenständig unter `app/` (Startseite, E-Mail, Labels, Chats, Projekte,
  Einstellungen mit Themen/Schriftarten/Tönen/Effekten/Info). Zustand wird
  lokal pro Konto im Gerät gespeichert (localStorage).
- **Ehrliche Grenzen:** E-Mails sind in der Standalone-App der gekennzeichnete
  Stand vom 23. Dezember 2026; der Live-Abruf aller Mails läuft über die
  verknüpfte Version. News und Wetter werden live geladen, wenn möglich.
- **Code-Signing:** Der Installer ist nicht signiert. Windows zeigt beim
  ersten Installieren deshalb eine SmartScreen-Warnung („Weitere Informationen"
  → „Trotzdem ausführen"). Für den privaten Gebrauch ist das in Ordnung.
- **Icon:** Eigenes BCF-Logo als `build/icon.ico` (mehrere Größen) und
  `build/icon.png` – wird für App, Installer und Taskleiste verwendet.
