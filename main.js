const { app, BrowserWindow, ipcMain, shell, screen, Notification, session } = require('electron');
const http = require('http');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { spawn, execFile } = require('child_process');
const { autoUpdater } = require('electron-updater');
const { isBlockedUrl } = require('./adblock-list');

/* =====================================================================
   1.25.0 (Biel): ADMIN-ZWEITFENSTER – eigener Prozess, eigene Daten.
   ---------------------------------------------------------------------
   Der Admin kann aus dem Hauptfenster ein ZWEITES, eigenstaendiges
   App-Fenster oeffnen (Button oben in der Titelleiste), um dort mit
   einem anderen Konto (z. B. zum Testen) parallel zu arbeiten –
   ohne sich im Hauptfenster abzumelden.
   Architektur (EHRLICH, keine Spiegelung): Ein zweites Fenster im
   SELBEN Prozess wuerde sich Backend-Sitzung, currentAccountId und
   die Session-Datei mit dem Hauptfenster teilen – eine Anmeldung
   dort wuerde die Haupt-Anmeldung kapern. Deshalb startet der
   Button einen EIGENEN App-Prozess mit dem Flag --bcf-zweitfenster
   und einem EIGENEN userData-Ordner (bcf-home-zweit daneben):
   eigene Session-Datei (bcf-session.bin), eigenes localStorage,
   eigene Geraete-Identitaet, eigene Einstellungen – komplett
   getrennt und dauerhaft: Die Anmeldung im Zweitfenster bleibt
   ueber seine eigene „Angemeldet bleiben"-Ablage bestehen, bis man
   sich DORT bewusst abmeldet. Der Updater laeuft NUR im
   Hauptfenster (checkForUpdates ist in der Zweit-Instanz ein
   No-Op). Schliessen des Zweitfensters beendet nur diesen Prozess.
   Kommunikation Haupt<->Zweit laeuft ueber zwei kleine Dateien in
   einem gemeinsamen Ordner (bcf-home-zweit-shared): status.json
   (Zweit meldet: offen, PID, Konto) und anordnen.json (Haupt bittet
   um Nebeneinander-Anordnung, Zweit reagiert per Herzschlag).
   ===================================================================== */
const SECOND_INSTANCE = process.argv.includes('--bcf-zweitfenster');
if (SECOND_INSTANCE) {
  try { app.setPath('userData', path.join(path.dirname(app.getPath('userData')), 'bcf-home-zweit')); } catch (e) {}
}
const ZWEIT_SHARED_DIR = path.join(path.dirname(app.getPath('userData')), 'bcf-home-zweit-shared');
const ZWEIT_STATUS_FILE = path.join(ZWEIT_SHARED_DIR, 'status.json');
const ZWEIT_ARRANGE_FILE = path.join(ZWEIT_SHARED_DIR, 'anordnen.json');

/* =====================================================================
   DIAGNOSE-LOG (seit 1.1.1)
   ---------------------------------------------------------------------
   Der Main-Prozess schreibt ein fortlaufendes Protokoll in den
   Windows-Temp-Ordner: %TEMP%\BCF-Home-Log.txt (os.tmpdir()).
   Darin stehen NUR Schritte, Zeitpunkte, Dauern und Fehlertexte –
   NIEMALS Passwörter, Tokens oder Inhalte. Wenn etwas hängt, kann
   der Nutzer die Datei einfach mitschicken, und man sieht genau,
   welcher Schritt wie lange gedauert hat bzw. wo es klemmt.
   ===================================================================== */
const LOG_FILE = path.join(os.tmpdir(), 'BCF-Home-Log.txt');
function diagLog(tag, msg) {
  try {
    const line = '[' + new Date().toISOString() + '] [' + tag + '] ' +
      String(msg == null ? '' : msg).replace(/[\r\n]+/g, ' ') + '\n';
    fs.appendFileSync(LOG_FILE, line, 'utf8');
  } catch (e) { /* Loggen darf die App niemals stören */ }
}
function diagErrorText(r) {
  if (!r) return 'keine Antwort';
  let t = r.error || 'unbekannter Fehler';
  if (r.status) t += ' (HTTP ' + r.status + ')';
  return t;
}
/* Einen Backend-Schritt ausführen und mit Dauer + Ergebnis loggen. */
async function loggedStep(name, promise) {
  const t0 = Date.now();
  try {
    const r = await promise;
    const ms = Date.now() - t0;
    if (r && r.ok === false) diagLog('BACKEND', name + ': FEHLER nach ' + ms + ' ms – ' + diagErrorText(r));
    else diagLog('BACKEND', name + ': ok (' + ms + ' ms)');
    return r;
  } catch (e) {
    diagLog('BACKEND', name + ': AUSNAHME nach ' + (Date.now() - t0) + ' ms – ' + (e && e.message ? e.message : e));
    throw e;
  }
}
/* Lade-Ereignisse und Renderer-Fehler eines Fensters ins Log holen. */
function attachDiag(win, label) {
  if (!win || !win.webContents) return;
  const wc = win.webContents;
  wc.on('did-finish-load', () => diagLog('FENSTER', label + ': did-finish-load'));
  wc.on('did-fail-load', (_e, code, desc) => diagLog('FENSTER', label + ': did-fail-load ' + code + ' ' + desc));
  wc.on('console-message', (_e, level, message, line, sourceId) => {
    // Level: 0=verbose, 1=info, 2=Warnung, 3=Fehler – ab Warnung loggen.
    if (level >= 2) {
      diagLog('RENDERER', label + ' Konsole L' + level + ': ' + String(message).slice(0, 400) +
        ' (' + String(sourceId || '').split('/').pop() + ':' + line + ')');
    }
  });
  wc.on('render-process-gone', (_e, details) => {
    diagLog('RENDERER', label + ': render-process-gone – ' + (details && details.reason) +
      ' (Exit ' + (details && details.exitCode) + ')');
  });
}
/* Unbehandelte Fehler im Main-Prozess ins Log schreiben statt still
   zu sterben – so bleibt auch ein Absturz-Grund nachvollziehbar. */
process.on('uncaughtException', (err) => {
  diagLog('MAIN', 'uncaughtException: ' + (err && err.stack ? err.stack.split('\n').slice(0, 3).join(' | ') : err));
  console.error('Unbehandelter Fehler:', err);
});
process.on('unhandledRejection', (reason) => {
  diagLog('MAIN', 'unhandledRejection: ' + (reason && reason.message ? reason.message : reason));
});
/* Die Oberfläche meldet ihre Boot-/Login-Schritte über diesen Kanal. */
ipcMain.on('diag:log', (_e, msg) => {
  diagLog('UI', String(msg == null ? '' : msg).slice(0, 300));
});
/* Fehler-Bericht (seit 1.1.2): Die Oberfläche liest hier die letzten
   Zeilen der Logdatei, um sie an eine Support-Nachricht zu hängen
   (oder ohne Login lokal vorzumerken). Nur LESEN – die Datei enthält
   laut Log-Regel keine Passwörter/Tokens/Inhalte. */
ipcMain.handle('diag:logTail', async (_e, args) => {
  const maxLines = Math.min(Math.max(parseInt(args && args.maxLines, 10) || 500, 10), 2000);
  try {
    if (!fs.existsSync(LOG_FILE)) return { ok: true, text: '', lines: 0, bytes: 0 };
    const raw = fs.readFileSync(LOG_FILE, 'utf8');
    const all = raw.split(/\r?\n/);
    const tail = all.slice(-maxLines).join('\n');
    diagLog('SUPPORT', 'Logdatei gelesen für Fehler-Bericht: letzte ' + Math.min(maxLines, all.length) + ' von ' + all.length + ' Zeilen (' + raw.length + ' Zeichen)');
    return { ok: true, text: tail, lines: all.length, bytes: raw.length };
  } catch (e) {
    diagLog('SUPPORT', 'Logdatei konnte nicht gelesen werden: ' + (e && e.message ? e.message : e));
    return { ok: false, error: 'Logdatei nicht lesbar', text: '', lines: 0, bytes: 0 };
  }
});
diagLog('START', 'Main-Prozess geladen · BCF-Home ' + app.getVersion() + ' · ' + os.platform() + ' ' + os.release() + ' (' + os.arch() + ')');

// Update-Quelle: GitHub-Releases (bielrgb / BCF-Home, siehe package.json
// unter "build.publish"). Geprüft wird bei JEDEM Start und danach alle
// 30 Sekunden im Hintergrund (Intervall seit 1.25.0 halbiert, Biel) –
// ein neu veröffentlichtes Update wird also auch bei laufender App
// praktisch sofort gefunden.
// Ablauf (seit 1.0.12): Sobald ein Update da ist, lädt es von selbst
// herunter (autoDownload bleibt). Danach startet die App aber NICHT mehr
// von selbst neu: main.js meldet der Oberfläche per IPC „update-ready",
// und dort erscheint unten links neben der Mini-Zeile ein orangefarbener
// Button „🔄 Jetzt neu starten". Erst der Klick darauf installiert das
// Update still (quitAndInstall) und startet die App in die neue Version.
// Ein Info-Fenster zeigt den Download-Fortschritt an und darf nach dem
// Download geschlossen werden.
autoUpdater.autoDownload = true; // Download startet sofort von selbst
autoUpdater.autoInstallOnAppQuit = true;

let mainWindow = null;
/* Update-Anzeige (bis 1.21.x ein separates Fenster, update.html):
   AB 1.22.0 (Biel) ist das Update-Fenster eine Anzeige IN der App
   selbst – ein Overlay im Hauptfenster mit der freigegebenen
   Neon-Rand-Umrandung (1.13.1), KEIN eigenes BrowserWindow mehr.
   REGEL (final ab 1.1.9, gilt weiter): Die Anzeige schließt NIE von
   selbst – sie bleibt offen, bis der Nutzer selbst handelt:
   „Jetzt neu starten" drücken oder „Später" wählen. Die frühere
   Auto-Schließ-Logik ist komplett entfernt; updateAutoCloseDelay
   bleibt als reine Funktion bestehen und liefert für JEDEN Zustand
   0 (= nie), damit der Logik-Test die Regel direkt prüfen kann. */
let updateAutoCloseTimer = null;
/* „Später"-Verhalten (Biel, 26.12.): Schließt der Nutzer das Update-
   Fenster per „Später"/OK oder über das Fenster-X, öffnet es sich für
   DIESELBE Version nie mehr von selbst – die laufende 60-s-Prüfung
   darf es nicht erneut aufpoppen lassen. Sichtbar bleibt nur der
   „Jetzt neu starten"-Button unten links in der App. Erst eine NEUE,
   andere Version darf das Fenster wieder von selbst bringen. Die
   weggeklickte Version wird im Nutzerordner gemerkt (überlebt auch
   einen App-Neustart). shouldOpenUpdateWindow ist eine reine
   Funktion und wird vom Logik-Test direkt geprüft. */
let updateWindowVersion = ''; // Version, die das Fenster zeigt/zeigte
let updateDismissedVersion = '';
/* 1.25.0 (Biel): Die Ja/Nein-Anfrage kommt SOFORT bei update-available
   (nicht erst nach dem vollen Download). Dafuer merkt sich der Main:
   - updatePromptSentFor: Version, fuer die die Anfrage in DIESER
     Sitzung schon raus ist (kein Doppel-Aufploppen ueber die Events
     available -> downloaded hinweg; die Persistenz ueber Sitzungen
     laeuft weiter ueber updateDismissedVersion).
   - updateDownloadReady/updateReadyVersionMain: Download fertig?
     Die per „Ja" frueh geoeffnete Anzeige startet im Lade-Zustand
     und wird bei update-downloaded per state 'ready' umgeschaltet.
   - updatePanelOpen: Anzeige ist offen (nur dann wird umgeschaltet,
     nie etwas neu geoeffnet). */
let updatePromptSentFor = '';
let updateDownloadReady = false;
let updateReadyVersionMain = '';
let updatePanelOpen = false;
try {
  const d = JSON.parse(fs.readFileSync(userFile('bcf-update-dismissed.json'), 'utf8'));
  if (d && d.version) updateDismissedVersion = String(d.version);
} catch (e) { /* noch nichts weggeklickt */ }
function shouldOpenUpdateWindow(version, dismissedVersion) {
  return !(version && dismissedVersion && String(version) === String(dismissedVersion));
}
function dismissUpdateWindowFor(version) {
  if (!version) return;
  updateDismissedVersion = String(version);
  try { fs.writeFileSync(userFile('bcf-update-dismissed.json'), JSON.stringify({ version: updateDismissedVersion })); } catch (e) {}
  diagLog('UPDATE', 'Update-Fenster für Version ' + updateDismissedVersion + ' geschlossen („Später") – öffnet sich für diese Version nicht mehr von selbst');
}
function updateAutoCloseDelay(state) {
  void state;
  return 0; // NIE automatisch schließen (Biels finale Regel).
}
function clearUpdateAutoClose() {
  if (updateAutoCloseTimer) { clearTimeout(updateAutoCloseTimer); updateAutoCloseTimer = null; }
}
function scheduleUpdateAutoClose(reason) {
  // Bewusst ein No-Op (nur noch Alt-Aufrufe abfangen): Es wird NIE ein
  // Auto-Schließen geplant – das Fenster bleibt offen, bis der Nutzer
  // selbst handelt.
  void reason;
  clearUpdateAutoClose();
}
// Aktuell aktives Design der Hauptoberfläche (Farben + Schrift), wird von
// der UI per IPC gemeldet. (Bis 1.21.x ans separate Update-Fenster
// übergeben; die In-App-Anzeige ab 1.22.0 nutzt das App-Design direkt.)
let uiTheme = null;

function appIcon() {
  return path.join(__dirname, 'build', 'icon.png');
}

function createMainWindow() {
  /* 1.25.0 (Biel): Rahmenlos (frame:false) – die native Windows-
     Titelleiste ist weg, die App zeichnet oben ihren eigenen
     Glas-Balken (Zieh-Fläche + eigene Fenster-Knöpfe per IPC,
     siehe app/index.html #winBar und die win:*-Kanaele unten).
     Fenstertitel bleibt „BCF-Home" (Taskleiste/Alt+Tab).
     Das Zweitfenster (eigene Instanz) bekommt zusaetzlich seine
     zuletzt gespeicherte Position/Groesse zurueck. */
  const zb = SECOND_INSTANCE ? zweitLoadBounds() : null;
  mainWindow = new BrowserWindow({
    width: zb ? zb.width : 1280,
    height: zb ? zb.height : 800,
    ...(zb && typeof zb.x === 'number' && typeof zb.y === 'number' ? { x: zb.x, y: zb.y } : {}),
    minWidth: 960,
    minHeight: 600,
    backgroundColor: '#04060c',
    autoHideMenuBar: true,
    frame: false,
    icon: appIcon(),
    title: 'BCF-Home',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      // 1.11.0, Punkt 9: Browser-Bereich nutzt <webview> (abgegrenzte
      // Gast-Seiten ohne Node-Zugriff, eigenes webPreferences-Profil
      // im Renderer gesetzt).
      webviewTag: true
    }
  });
  attachDiag(mainWindow, 'Hauptfenster');
  diagLog('FENSTER', 'Hauptfenster erstellt, lade Oberfläche');
  /* 1.25.0: Maximiert-Zustand an die Oberflaeche melden (der eigene
     Maximieren-Knopf wechselt sein Symbol ▢/❐). */
  const sendMaxState = () => { try { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('window-max-state', mainWindow.isMaximized()); } catch (e) {} };
  mainWindow.on('maximize', sendMaxState);
  mainWindow.on('unmaximize', sendMaxState);
  if (SECOND_INSTANCE) {
    /* Zweitfenster: Position/Groesse merken + Status „zu" melden –
       beendet nur diese Instanz, das Hauptfenster laeuft weiter. */
    mainWindow.on('close', () => { zweitSaveBounds(); zweitWriteStatus(false); });
  }
  /* Die Zweit-Instanz meldet sich per URL-Marker (?zweit=1), damit
     die Oberflaeche ihre Kennung („🪟 Zweitfenster · …") zeigen und
     den Oeffnen-Button ausblenden kann. */
  mainWindow.loadFile(path.join(__dirname, 'app', 'index.html'), SECOND_INSTANCE ? { query: { zweit: '1' } } : undefined);
}

// --- Update-Anzeige in der App (ab 1.22.0, Biel) -----------------------
// Das Update-Fenster ist kein separates BrowserWindow mehr (die alte
// update.html wird nicht mehr geoeffnet), sondern ein Overlay im
// Hauptfenster: gleiche Neon-Rand-Umrandung wie das freigegebene
// Fenster von 1.13.1, aber OHNE eigenen Fenster-Rahmen/Titelleiste.
// Ablauf (Biel, exakt): Update fertig geladen -> kleine Anfrage
// „Moechtest du updaten?" (Ja/Nein) in der App -> NUR bei „Ja" geht
// die Update-Anzeige in der App auf (Kanal 'update-panel'), bei
// „Nein" passiert nichts weiter (Version unterdrueckt wie „Spaeter").
// Die Aenderungsliste wird per fetchReleaseNotes nachgereicht
// (state 'notes'), sobald sie von GitHub da ist.
function sendUpdatePanel(payload) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('update-panel', payload);
  }
}
function openUpdatePanel(version) {
  if (!shouldOpenUpdateWindow(version, updateDismissedVersion)) {
    diagLog('UPDATE', 'Update-Anzeige für Version ' + version + ' bleibt geschlossen (per „Später"/„Nein" weggeklickt) – nur der Button unten links bleibt sichtbar');
    return;
  }
  if (version) updateWindowVersion = String(version);
  clearUpdateAutoClose();
  updatePanelOpen = true;
  /* 1.25.0: Die Anzeige weiss beim Oeffnen, ob der Download schon
     fertig ist (downloaded) – sonst startet sie im Lade-Zustand mit
     Fortschrittsbalken und wird bei update-downloaded per 'ready'
     umgeschaltet. */
  sendUpdatePanel({ state: 'open', version: String(version || ''), downloaded: !!(updateDownloadReady && updateReadyVersionMain === String(version || '')) });
  if (version) {
    fetchReleaseNotes(version).then(hit => {
      sendUpdatePanel({ state: 'notes', version: String(version), notes: hit ? (hit.notes || '') : '', date: hit ? (hit.date || '') : '' });
    });
  }
}

/* Release-Notes der neuen Version von GitHub holen (fuer das
   Changelog im Update-Fenster). Gleiche Quelle wie der „Was ist
   neu"-Bereich der Startseite. Keine Notes -> ehrlich leer. */
let releaseNotesCache = { at: 0, map: {} };
async function fetchReleaseNotes(version) {
  try {
    if (Date.now() - releaseNotesCache.at > 10 * 60 * 1000) {
      const res = await fetch('https://api.github.com/repos/bielrgb/BCF-Home/releases?per_page=30', {
        headers: { 'User-Agent': 'BCF-Home' }
      });
      if (!res.ok) return '';
      const rels = await res.json();
      const map = {};
      (Array.isArray(rels) ? rels : []).forEach(r => {
        if (r && r.tag_name) map[String(r.tag_name).replace(/^v/, '')] = { notes: String(r.body || '').trim(), date: r.published_at || r.created_at || '' };
      });
      releaseNotesCache = { at: Date.now(), map };
    }
    const hit = releaseNotesCache.map[String(version || '').replace(/^v/, '')];
    return hit || '';
  } catch (e) { return ''; }
}

/* (Bis 1.21.x: sendUpdateStatus ans separate Update-Fenster –
   ab 1.22.0 ersetzt durch sendUpdatePanel ans Hauptfenster.) */

function checkForUpdates() {
  /* 1.25.0: Im ZWEITFENSTER laeuft KEIN Update-Ablauf – keine
     Pruefung, kein Download, keine Anfragen/Anzeigen. Der Updater
     ist allein Sache des Hauptfensters. */
  if (SECOND_INSTANCE) return;
  if (app.isPackaged) {
    diagLog('UPDATE', 'Update-Prüfung gestartet');
    autoUpdater.checkForUpdates().catch((e) => {
      diagLog('UPDATE', 'Update-Prüfung FEHLER: ' + (e && e.message ? e.message : e));
    });
  }
}

// --- Update-Ablauf -------------------------------------------------------

autoUpdater.on('update-available', (info) => {
  const v = info && info.version ? String(info.version) : '';
  diagLog('UPDATE', 'Update verfügbar: Version ' + v + ' – Download startet automatisch');
  if (v) updateWindowVersion = v;
  /* 1.25.0 (Biel): Die Ja/Nein-Anfrage kommt SOFORT bei
     update-available – der Nutzer soll nicht erst auf den vollen
     Download (~104 MB) warten, bis er ueberhaupt etwas sieht. Der
     Download laeuft wie bisher automatisch im Hintergrund weiter.
     Einmal pro Version und Sitzung (updatePromptSentFor); wer hier
     „Nein" sagt, ist ueber die Persistenz (bcf-update-dismissed.json
     / shouldOpenUpdateWindow) auch bei update-downloaded ruhig
     gestellt – es kommt KEINE zweite Anfrage. */
  if (v && updatePromptSentFor !== v && shouldOpenUpdateWindow(v, updateDismissedVersion)) {
    updatePromptSentFor = v;
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('update-prompt', { version: v, downloaded: false });
    }
  }
});
autoUpdater.on('update-not-available', (info) => {
  diagLog('UPDATE', 'Kein Update verfügbar (installiert ist aktuell, Server meldet ' + (info && info.version) + ')');
});

// Download-Fortschritt: Der Download laeuft automatisch im
// Hintergrund. Das Loggen bleibt gedrosselt; ZUSAETZLICH wird der
// Fortschritt seit 1.25.0 ans Hauptfenster durchgereicht – die per
// fruehem „Ja" geoeffnete Update-Anzeige zeigt ihn als Lade-Zustand
// („Wird geladen … X %" + Balken). Ist die Anzeige zu, ignoriert die
// Oberflaeche die Meldung einfach.
let lastSentPercent = -1;
autoUpdater.on('download-progress', (progress) => {
  const p = Math.round(progress.percent);
  if (p === lastSentPercent) return;
  lastSentPercent = p;
  if (p % 25 === 0) diagLog('UPDATE', 'Download-Fortschritt: ' + p + ' %');
  sendUpdatePanel({ state: 'progress', version: updateWindowVersion, percent: p });
});
autoUpdater.on('update-downloaded', (info) => {
  if (info && info.version) updateWindowVersion = String(info.version);
  /* 1.25.0: Download-Ende merken – die schon offene Anzeige wird
     unten in den Bereit-Zustand umgeschaltet, und ein spaetes
     Oeffnen der Anzeige startet direkt als „bereit". */
  updateDownloadReady = true;
  updateReadyVersionMain = info && info.version ? String(info.version) : '';
  diagLog('UPDATE', 'Update ' + (info && info.version) + ' fertig heruntergeladen – wartet auf „Jetzt neu starten"');

  // Download ist fertig – aber KEIN automatischer Neustart mehr (seit
  // 1.0.12): Das Update liegt bereit und wartet, bis der Nutzer in der
  // Oberfläche unten links auf „🔄 Jetzt neu starten" klickt (IPC
  // „install-update"). So kann er erst fertig machen, was er gerade tut.
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('update-ready', { version: info.version });
    /* 1.12.0 (Biel): Ja/Nein-Anfrage nur, wenn sie fuer diese Version
       noch nicht beantwortet/weggeklickt wurde (gleiche Persistenz
       wie die „Spaeter"-Regel: bcf-update-dismissed.json). Sie kommt
       einmal pro Version – auch bei einem frischen App-Start, bei dem
       ein schon geladenes Update wartet (der Download-Event feuert
       dann erneut), aber nie doppelt fuer eine beantwortete Version. */
    if (shouldOpenUpdateWindow(info.version, updateDismissedVersion)) {
      /* 1.25.0: Kam die Anfrage schon bei update-available, ist sie
         entweder beantwortet (dann ist shouldOpenUpdateWindow bei
         „Nein" falsch bzw. die Anzeige bei „Ja" schon offen und die
         Oberflaeche dedupliziert) oder sie steht noch offen – dann
         frischt dieses erneute Senden nur ihren Text auf („ist
         heruntergeladen"), es ploppt nichts neu auf. */
      updatePromptSentFor = String(info.version);
      mainWindow.webContents.send('update-prompt', { version: info.version, downloaded: true });
    }
    /* 1.25.0: Ist die Anzeige per fruehem „Ja" schon offen, NUR den
       Zustand auf „bereit" wechseln – nichts neu oeffnen. */
    if (updatePanelOpen) {
      sendUpdatePanel({ state: 'ready', version: updateReadyVersionMain });
    }
  }
  // Update-Anzeige (Regel ab 1.1.7, Biels Wunsch): Sie schließt sich
  // NICHT von selbst. Erst die Ja/Nein-Anfrage oben entscheidet: Bei
  // „Ja" oeffnet sich die Anzeige IN der App mit dem orangen Button
  // „🔄 Jetzt neu starten" (gleicher Installations-Pfad wie der
  // Button unten links) plus „Später". Bei „Nein" bleibt nur der
  // Button unten links. Kein Auto-Neustart, kein Auto-Schließen.
  clearUpdateAutoClose();
});

// „🔄 Jetzt neu starten" aus der Oberfläche (Button unten links neben der
// Mini-Zeile): Erst jetzt wird das fertig geladene Update installiert.
// quitAndInstall(true, true): isSilent = true → der NSIS-Installer läuft
// komplett still, KEINE Assistenten-Seiten („Wird installiert …" /
// „Fertigstellen") werden gezeigt; isForceRunAfter = true → die App
// startet danach von selbst in die neue Version.
ipcMain.on('install-update', () => {
  diagLog('UPDATE', '„Jetzt neu starten" geklickt – Update wird installiert');
  clearUpdateAutoClose();
  autoUpdater.quitAndInstall(true, true);
});

/* „Später" in der In-App-Update-Anzeige (ab 1.22.0): Die Anzeige
   schließt sich, und für DIESE Version kommt weder Anfrage noch
   Anzeige wieder von selbst – nur der blinkende Neustart-Button
   unten links bleibt (gleiche Persistenz wie früher beim Fenster:
   bcf-update-dismissed.json). */
ipcMain.on('update-panel-later', (_e, args) => {
  const version = String((args && args.version) || updateWindowVersion || '');
  updatePanelOpen = false;
  diagLog('UPDATE', 'Update-Anzeige per „Später" geschlossen (Version ' + version + ') – nur der Button unten links bleibt');
  if (version) dismissUpdateWindowFor(version);
});

autoUpdater.on('error', (err) => {
  // Fehler bei Prüfung/Download (z. B. kein Netz beim Start) bleiben
  // still – die App startet normal weiter, es gibt KEINEN
  // Auto-Neustart. Der Fehler steht im Diagnose-Log; beim nächsten
  // 30-Sekunden-Check wird es erneut versucht.
  const msg = err == null ? 'unbekannt' : err.message;
  diagLog('UPDATE', 'Update-Fehler: ' + msg);
  console.error('Update-Fehler:', msg);
});

// „Nach Updates suchen" aus den Einstellungen der Oberfläche –
// nutzt denselben Ablauf (finden → automatisch laden → Neustart per
// Button „🔄 Jetzt neu starten" unten links in der App).
ipcMain.on('check-for-updates', () => {
  checkForUpdates();
});

/* =====================================================================
   1.25.0 (Biel): Eigene Fenster-Knöpfe + Zweitfenster-Kanäle.
   Die rahmenlose Titelleiste der Oberfläche (app/index.html #winBar)
   steuert ihr Fenster per IPC – die Kanäle wirken immer auf das
   Fenster des ABSENDERS (Haupt- und Zweitfenster teilen sich die
   Schale, aber nie die Sitzung).
   ===================================================================== */
function winOfSender(e) { try { return BrowserWindow.fromWebContents(e.sender); } catch (err) { return null; } }
ipcMain.on('win:minimize', (e) => { const w = winOfSender(e); if (w) w.minimize(); });
ipcMain.on('win:toggleMaximize', (e) => { const w = winOfSender(e); if (!w) return; if (w.isMaximized()) w.unmaximize(); else w.maximize(); });
ipcMain.on('win:close', (e) => { const w = winOfSender(e); if (w) w.close(); });

/* Zweitfenster öffnen – NUR Admin (Konto b, serverseitig hier im
   Main geprueft) und NUR aus dem Hauptfenster. Laeuft es schon,
   holt der Aufruf es stattdessen in den Vordergrund. */
ipcMain.handle('app:openSecondWindow', async () => {
  if (SECOND_INSTANCE) return { ok: false, error: 'Das hier ist schon das Zweitfenster.' };
  if (currentAccountId !== 'b') return { ok: false, error: 'Nur für den Admin.' };
  const st = zweitReadStatus();
  if (st.open) { await focusSecondWindowPid(st.pid); return { ok: true, focused: true }; }
  try {
    const args = [];
    if (!app.isPackaged) args.push(app.getAppPath());
    args.push('--bcf-zweitfenster');
    const child = spawn(process.execPath, args, { detached: true, stdio: 'ignore' });
    child.unref();
    diagLog('ZWEIT', 'Zweitfenster-Prozess gestartet (PID ' + child.pid + ', eigener userData-Ordner bcf-home-zweit)');
    return { ok: true, started: true };
  } catch (e) {
    return { ok: false, error: 'Start fehlgeschlagen: ' + (e && e.message ? e.message : e) };
  }
});
ipcMain.handle('app:secondWindowStatus', async () => zweitReadStatus());

/* 1.25.0: Performance-Scan (Einstellungen → Grafik) – echte Werte
   aus dem Main-Prozess: Speicher aller App-Prozesse (Summe der
   Working Sets) + freier Plattenplatz am App-Ordner + RAM. */
ipcMain.handle('app:perfInfo', async () => {
  try {
    const metrics = app.getAppMetrics();
    const totalMB = Math.round(metrics.reduce((sum, m) => sum + (m.memory ? m.memory.workingSetSize : 0), 0) / 1024);
    let disk = null;
    try {
      const st = fs.statfsSync(app.getPath('userData'));
      disk = { freeGB: Math.round(st.bavail * st.bsize / 1073741824 * 10) / 10, totalGB: Math.round(st.blocks * st.bsize / 1073741824 * 10) / 10 };
    } catch (e) { /* Plattenplatz ist ein Zusatzwert */ }
    return { ok: true, totalMB, disk, freeRamGB: Math.round(os.freemem() / 1073741824 * 10) / 10, totalRamGB: Math.round(os.totalmem() / 1073741824 * 10) / 10 };
  } catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
});
ipcMain.handle('app:focusSecondWindow', async () => {
  const st = zweitReadStatus();
  if (!st.open) return { ok: false, error: 'Das Zweitfenster ist nicht offen.' };
  const okF = await focusSecondWindowPid(st.pid);
  return okF ? { ok: true } : { ok: false, error: 'Konnte das Zweitfenster nicht nach vorne holen.' };
});
/* Nebeneinander: Hauptfenster auf die linke Bildschirmhälfte, das
   Zweitfenster reagiert per Herzschlag auf die Anordnen-Datei und
   legt sich auf die rechte Hälfte. */
ipcMain.handle('app:arrangeWindows', async () => {
  if (SECOND_INSTANCE) return { ok: false, error: 'Anordnen geht nur aus dem Hauptfenster.' };
  try {
    const wa = screen.getPrimaryDisplay().workArea;
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (mainWindow.isMaximized()) mainWindow.unmaximize();
      mainWindow.setBounds({ x: wa.x, y: wa.y, width: Math.floor(wa.width / 2), height: wa.height });
    }
    fs.mkdirSync(ZWEIT_SHARED_DIR, { recursive: true });
    fs.writeFileSync(ZWEIT_ARRANGE_FILE, JSON.stringify({ at: Date.now() }), 'utf8');
    return { ok: true };
  } catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
});

/* 1.12.0 (Biel): Antwort auf die Ja/Nein-Anfrage in der Oberflaeche.
   AB 1.22.0 (Biel): „Ja" → die Anfrage schließt sich und ERST DANN
   oeffnet sich die Update-Anzeige IN der App (Overlay im Haupt-
   fenster, Neon-Rand-Umrandung, Changelog + Neustart-/Später-Knopf,
   nie Auto-Schliessen) – kein separates Fenster mehr.
   „Nein" → wie „Spaeter": fuer diese Version kommt nichts mehr von
   selbst; nur der Neustart-Knopf unten links bleibt (mit Warn-Badge). */
ipcMain.on('update-prompt-answer', (_e, args) => {
  const version = String((args && args.version) || updateWindowVersion || '');
  if (args && args.yes) {
    diagLog('UPDATE', 'Anfrage mit „Ja" beantwortet – Update-Anzeige oeffnet sich IN der App (Version ' + version + ')');
    openUpdatePanel(version);
  } else {
    diagLog('UPDATE', 'Anfrage mit „Nein" beantwortet (Version ' + version + ') – nur der Button unten links bleibt');
    if (version) dismissUpdateWindowFor(version);
  }
});

// Aktives Design der Hauptoberfläche (Farben + Schrift) entgegennehmen.
// (Bis 1.21.x fuer das separate Update-Fenster genutzt; die In-App-
// Anzeige ab 1.22.0 nutzt das App-Design direkt – der Kanal bleibt
// harmlos bestehen.)
ipcMain.on('ui-theme', (_event, theme) => {
  if (theme && typeof theme === 'object') {
    const clean = {};
    ['bg', 'surface', 'surface2', 'border', 'text', 'muted', 'accent', 'font'].forEach((k) => {
      if (typeof theme[k] === 'string') clean[k] = theme[k];
    });
    uiTheme = clean;
  }
});

// „Jetzt neu starten" aus der Oberfläche (Neustart-Hinweis nach „Übernehmen"
// bzw. nach einem Zurücksetzen): App neu starten und selbst wieder öffnen.
ipcMain.on('app-relaunch', () => {
  app.relaunch();
  app.exit(0);
});

/* =====================================================================
   BACKEND (verbundene Version, ab 1.1.0) – Supabase über backend.js
   ---------------------------------------------------------------------
   - Nur Projekt-URL + anon-Key (backend-config.json). KEIN
     service_role-Key in der App – der Schutz läuft über RLS.
   - Die Session (Access-/Refresh-Token) wird mit safeStorage
     verschlüsselt im userData-Ordner gespeichert – niemals das
     Passwort. Gespeichert wird nur, wenn der Nutzer „Anmeldung
     merken" gewählt hat; sonst gilt die Sitzung nur für diesen Lauf.
   - Login-Schutz: Nach 10 Fehlversuchen greift eine Sperre
     (30 s, danach jeweils verdoppelt, max. 5 Min) – zusätzlich zu den
     Rate-Limits von Supabase Auth selbst.
   - Geräte: Jede Installation hat eine eigene Geräte-ID. Der Admin
     (Konto b) kann Geräte widerrufen; die App prüft das bei jedem
     Heartbeat und meldet sich dann selbst ab.
   ===================================================================== */
const crypto = require('crypto');
const { safeStorage } = require('electron');
const { Backend, ACCOUNT_IDS } = require('./backend.js');

let backendCfg = { url: '', anonKey: '' };
try {
  const rawCfg = JSON.parse(fs.readFileSync(path.join(__dirname, 'backend-config.json'), 'utf8'));
  backendCfg = { url: rawCfg.projectUrl || '', anonKey: rawCfg.anonKey || '' };
} catch (e) { /* ohne Config läuft die App rein lokal weiter */ }

const backend = new Backend({ url: backendCfg.url, anonKey: backendCfg.anonKey });
let currentAccountId = null;   // 'b' | 'c' | 'f' | 'edin' | 'm' | null
let sessionRemember = false;   // nur dann wird die Session auf Platte gelegt

function userFile(name) { return path.join(app.getPath('userData'), name); }

function saveSessionToDisk() {
  try {
    const f = userFile('bcf-session.bin');
    if (!backend.session || !sessionRemember) {
      if (fs.existsSync(f)) fs.unlinkSync(f);
      return;
    }
    const payload = JSON.stringify(backend.session);
    if (safeStorage.isEncryptionAvailable()) {
      fs.writeFileSync(f, safeStorage.encryptString(payload));
    } else {
      // Fallback ohne System-Verschlüsselung: nur Tokens, kein Passwort.
      fs.writeFileSync(f, payload, 'utf8');
    }
  } catch (e) { /* Speichern ist Komfort, kein Muss */ }
}
function loadSessionFromDisk() {
  try {
    const f = userFile('bcf-session.bin');
    if (!fs.existsSync(f)) return null;
    const buf = fs.readFileSync(f);
    let text;
    if (safeStorage.isEncryptionAvailable()) {
      try { text = safeStorage.decryptString(buf); }
      catch (e) { text = buf.toString('utf8'); }
    } else {
      text = buf.toString('utf8');
    }
    const sess = JSON.parse(text);
    return (sess && sess.accessToken && sess.refreshToken) ? sess : null;
  } catch (e) { return null; }
}
backend.onSession = () => saveSessionToDisk();

/* ---------------- Zweitfenster-Helfer (1.25.0) ----------------------
   Status-Datei: NUR die Zweit-Instanz schreibt sie (Herzschlag alle
   2 s + beim Schliessen), das Hauptfenster liest sie fuer die
   Offen-Anzeige im Titelleisten-Button. Fenster-Position/-Groesse
   des Zweitfensters liegt in SEINEM userData (Extra: oeffnet wieder
   wie zuletzt geschlossen). */
function zweitWriteStatus(open) {
  if (!SECOND_INSTANCE) return;
  try {
    fs.mkdirSync(ZWEIT_SHARED_DIR, { recursive: true });
    fs.writeFileSync(ZWEIT_STATUS_FILE, JSON.stringify({ open: !!open, pid: process.pid, account: open ? (currentAccountId || null) : null, at: Date.now() }), 'utf8');
  } catch (e) { /* Status ist Komfort, kein Muss */ }
}
function zweitReadStatus() {
  try {
    const s = JSON.parse(fs.readFileSync(ZWEIT_STATUS_FILE, 'utf8'));
    if (!s || !s.open || !s.pid) return { open: false };
    let alive = false;
    try { process.kill(s.pid, 0); alive = true; } catch (e) { alive = false; }
    if (!alive) return { open: false };
    return { open: true, pid: s.pid, account: s.account || null, at: s.at || 0 };
  } catch (e) { return { open: false }; }
}
function zweitLoadBounds() {
  try {
    const b = JSON.parse(fs.readFileSync(userFile('bcf-zweit-fenster.json'), 'utf8'));
    if (b && b.width >= 960 && b.height >= 600) return b;
  } catch (e) {}
  return null;
}
function zweitSaveBounds() {
  if (!SECOND_INSTANCE || !mainWindow || mainWindow.isDestroyed()) return;
  try {
    const b = mainWindow.getBounds();
    fs.writeFileSync(userFile('bcf-zweit-fenster.json'), JSON.stringify(b), 'utf8');
  } catch (e) {}
}
function focusSecondWindowPid(pid) {
  return new Promise((resolve) => {
    if (process.platform !== 'win32' || !pid) return resolve(false);
    execFile('powershell.exe', ['-NoProfile', '-Command', 'try { (New-Object -ComObject WScript.Shell).AppActivate(' + Number(pid) + ') | Out-Null; exit 0 } catch { exit 1 }'], { windowsHide: true }, (err) => resolve(!err));
  });
}

/* Geräte-Identität dieser Installation (kein Personen-Bezug). */
function deviceIdentity() {
  const f = userFile('bcf-device.json');
  try {
    const d = JSON.parse(fs.readFileSync(f, 'utf8'));
    if (d && d.deviceKey) return d;
  } catch (e) {}
  const d = { deviceKey: crypto.randomUUID(), deviceName: os.hostname() || 'Windows-PC' };
  try { fs.writeFileSync(f, JSON.stringify(d), 'utf8'); } catch (e) {}
  return d;
}

/* Login-Fehlversuche begrenzen (pro Benutzername, auf diesem Gerät). */
function loginGuard() {
  const f = userFile('bcf-login-guard.json');
  try { return JSON.parse(fs.readFileSync(f, 'utf8')) || {}; } catch (e) { return {}; }
}
function saveLoginGuard(g) {
  try { fs.writeFileSync(userFile('bcf-login-guard.json'), JSON.stringify(g), 'utf8'); } catch (e) {}
}
function guardCheck(username) {
  const g = loginGuard()[username] || {};
  if (g.lockedUntil && g.lockedUntil > Date.now()) {
    return { locked: true, waitSec: Math.ceil((g.lockedUntil - Date.now()) / 1000) };
  }
  return { locked: false };
}
function guardFail(username) {
  const all = loginGuard();
  const g = all[username] || { fails: 0 };
  g.fails = (g.fails || 0) + 1;
  let lockSec = 0;
  if (g.fails >= 10) {
    const over = Math.min(g.fails - 10, 4);
    lockSec = Math.min(30 * Math.pow(2, over), 300);
    g.lockedUntil = Date.now() + lockSec * 1000;
  }
  all[username] = g;
  saveLoginGuard(all);
  diagLog('LOGIN', 'guardFail: Fehlversuch Nr. ' + g.fails + ' für Konto „' + username + '"' +
    (lockSec ? ' – Sperre für ' + lockSec + ' s gesetzt' : ' (noch keine Sperre)'));
}
function guardReset(username) {
  const all = loginGuard();
  const had = !!all[username];
  delete all[username];
  saveLoginGuard(all);
  if (had) diagLog('LOGIN', 'guardReset: Fehlversuch-Zähler für Konto „' + username + '" zurückgesetzt');
}
/* Beim App-Start aktive Zeit-Sperren aufheben (1.1.1): Wer die App neu
   startet, soll nicht von einer alten Sperre ausgesperrt werden. Der
   Fehlversuch-Zähler bleibt bestehen – ein weiterer Fehlversuch ab
   Zähler 10 sperrt sofort wieder. So blockiert die Sperre nach einem
   Neustart nie fälschlich, schützt aber weiter vor Dauer-Raten. */
function clearLoginLocksOnStart() {
  try {
    const g = loginGuard();
    let changed = false;
    Object.keys(g).forEach((k) => {
      if (g[k] && g[k].lockedUntil) { delete g[k].lockedUntil; changed = true; }
    });
    if (changed) {
      saveLoginGuard(g);
      diagLog('LOGIN', 'Aktive Login-Sperren beim App-Start aufgehoben (Fehlversuch-Zähler bleiben bestehen)');
    }
  } catch (e) { /* Sperren-Aufräumen darf den Start nie verhindern */ }
}

async function registerDevice(accountId) {
  const dev = deviceIdentity();
  const r = await backend.upsertDevice({
    account_id: accountId,
    device_key: dev.deviceKey,
    device_name: dev.deviceName,
    platform: 'windows',
    last_seen_at: new Date().toISOString(),
    revoked: false
  });
  const row = r.ok && Array.isArray(r.data) ? r.data[0] : null;
  return { deviceKey: dev.deviceKey, deviceName: dev.deviceName, rowId: row ? row.id : null };
}

async function buildPull(light) {
  const me = await loggedStep('Pull: getMyAccount', backend.getMyAccount());
  if (!me.ok) return me;
  const myId = me.data.id;
  currentAccountId = myId;
  const out = { ok: true, account: me.data, light: !!light };
  const [accounts, presence] = await Promise.all([
    loggedStep('Pull: listAccounts', backend.listAccounts()),
    loggedStep('Pull: listPresence', backend.listPresence())
  ]);
  out.accounts = accounts.ok ? accounts.data : [];
  out.presence = presence.ok ? presence.data : [];
  // Hauptprojekte (ab 1.4.0): gemeinsame Liste fuer alle Konten.
  // Fehlt die Tabelle noch (SQL nicht ausgefuehrt), kommt hier null
  // + mainProjectsMissing=true zurueck – die App laeuft dann ehrlich
  // im bisherigen lokalen Stand weiter.
  const mp = await loggedStep('Pull: listMainProjects', backend.listMainProjects());
  out.mainProjects = mp.ok ? mp.data : null;
  out.mainProjectsMissing = !mp.ok && (mp.status === 404 || /PGRST205|schema cache|does not exist/i.test(String(mp.error || '') + ' ' + JSON.stringify(mp.data || '')));
  // App-Infos (ab 1.4.0): zentrale Anzeige-Texte fuer den Info-Bereich.
  const ai = await loggedStep('Pull: getAppInfo', backend.getAppInfo());
  out.appInfo = ai.ok ? (ai.data ? ai.data.data : null) : null;
  out.appInfoMissing = !ai.ok && (ai.status === 404 || /PGRST205|schema cache|does not exist/i.test(String(ai.error || '') + ' ' + JSON.stringify(ai.data || '')));
  // Admin-Rundnachrichten (ab 1.6.0): kommen mit jedem Pull mit.
  const bc = await loggedStep('Pull: listBroadcasts', backend.listBroadcasts());
  out.broadcasts = bc.ok ? bc.data : null;
  out.broadcastsMissing = !bc.ok && (bc.status === 404 || /PGRST205|schema cache|does not exist/i.test(String(bc.error || '') + ' ' + JSON.stringify(bc.data || '')));
  // Feeds (ab 1.10.0): Posts + Kommentare + Reaktionen kommen mit
  // jedem Pull mit (voll + leicht, damit der Feed-Bereich im Poll-
  // Takt frisch bleibt). Fehlen die Tabellen (feeds-schema.sql nicht
  // ausgefuehrt), meldet der Pull ehrlich feedsMissing – der Bereich
  // zeigt dann „noch nicht eingerichtet" statt einer leeren Wand.
  const fp = await loggedStep('Pull: listFeedPosts', backend.listFeedPosts(100));
  if (fp.missing) {
    out.feedsMissing = true;
  } else if (fp.ok) {
    let posts = fp.data || [];
    // 1.11.0: Sind die Erweiterungs-Spalten (pinned/kind/…) schon da?
    // Fehlt feeds-update-schema.sql, meldet der Pull ehrlich
    // feedUpdateMissing – Anpinnen/Bearbeiten/News-Posts warten dann
    // sichtbar auf die SQL, der Rest des Feeds laeuft normal weiter.
    const probe = await loggedStep('Pull: probeFeedColumns', backend.probeFeedColumns());
    out.feedUpdateMissing = !probe.ok;
    // 1.11.0: 30-Tage-Auto-Loeschen (clientseitig beim Laden, einmal
    // pro Sitzung): Posts aelter als 30 Tage werden serverseitig
    // entfernt – Kommentare/Reaktionen fallen per CASCADE mit weg,
    // eigene Bilder werden aus dem Storage geraeumt. Angepinnte
    // Posts sind AUSGENOMMEN. Die RLS begrenzt ehrlich: Normalnutzer
    // loeschen nur ihre eigenen abgelaufenen Posts, der Admin (b)
    // alle. Serverseitig gibt es ohne neue SQL keinen besseren Weg
    // (kein Cron im Projekt) – deshalb hier, transparent geloggt.
    // 1.12.0 (Biel-Wunsch): Posts MIT Kommentaren bleiben erhalten –
    // geloescht werden nur alte Posts ganz ohne Kommentare (wer
    // darauf geantwortet hat, soll die Unterhaltung nicht verlieren).
    if (!feedCleanupDone) {
      feedCleanupDone = true;
      try {
        const all = await backend.listFeedPosts(500);
        if (all.ok) {
          const cl = await backend.listFeedComments(500).catch(() => ({ ok: false, data: [] }));
          const postsWithComments = new Set(((cl && cl.data) || []).map(cm => cm.post_id));
          const cutoff = Date.now() - FEED_MAX_AGE_MS;
          const expired = (all.data || []).filter(p => feedPostExpired(p, cutoff) && !postsWithComments.has(p.id) && (currentAccountId === 'b' || p.account_id === currentAccountId));
          const deletedIds = new Set();
          for (const p of expired) {
            const dr = await backend.deleteFeedPost(p.id).catch(() => ({ ok: false }));
            if (dr.ok) {
              deletedIds.add(p.id);
              if (p.image_path && !/^https?:\/\//i.test(p.image_path)) {
                await backend.storageRemove('feed-images', [p.image_path]).catch(() => {});
              }
              diagLog('FEED', 'Auto-Loeschen (30 Tage): Post entfernt (' + p.id + ')');
            }
          }
          if (deletedIds.size) posts = posts.filter(p => !deletedIds.has(p.id));
        }
      } catch (e) { /* Aufraeumen ist Zusatz – nie den Pull blockieren */ }
    }
    const [fc, fr] = await Promise.all([
      loggedStep('Pull: listFeedComments', backend.listFeedComments(500)),
      loggedStep('Pull: listFeedReactions', backend.listFeedReactions(1000))
    ]);
    // Signierte URLs fuer die Feed-Bilder (privater Bucket). Externe
    // http-Bilder (News-Posts) werden direkt durchgereicht.
    for (const p of posts) {
      if (p.image_path) {
        if (/^https?:\/\//i.test(p.image_path)) { p.image_url = p.image_path; continue; }
        const u = await loggedStep('Pull: storageSignedUrl (Feed-Bild)', backend.storageSignedUrl('feed-images', p.image_path, 604800));
        if (u.ok && u.data.url) p.image_url = u.data.url;
      }
    }
    out.feed = { posts, comments: fc.ok ? (fc.data || []) : [], reactions: fr.ok ? (fr.data || []) : [] };
  }
  // Erinnerungen (ab 1.10.0, Punkt 7): Die RLS auf dem Server
  // entscheidet, was dieses Konto sehen darf (eigene immer, geteilte
  // von allen, private anderer nie). Fehlt die Tabelle
  // (erinnerungen-schema.sql nicht ausgefuehrt), kommt ehrlich
  // memoriesMissing zurueck.
  const mem = await loggedStep('Pull: listMemories', backend.listMemories(500));
  if (mem.missing) out.memoriesMissing = true;
  else if (mem.ok) out.memories = mem.data || [];
  // Signierte Avatar-URLs für alle Konten mit Server-Profilbild.
  out.avatars = {};
  for (const a of out.accounts) {
    if (a.avatar_path) {
      const u = await loggedStep('Pull: storageSignedUrl (Avatar Konto ' + a.id + ')', backend.storageSignedUrl('avatars', a.avatar_path, 604800));
      if (u.ok && u.data.url) out.avatars[a.id] = u.data.url;
    }
  }
  // Chats + Nachrichten; Zustellung für an mich gerichtete vermerken.
  const chatsR = await loggedStep('Pull: listChats', backend.listChats());
  out.chats = chatsR.ok ? chatsR.data : [];
  // Chat-Extras (1.9.0): Reaktionen + Anhaenge je Chat mitliefern.
  // Fehlen die Tabellen (chat-extras-schema.sql nicht ausgefuehrt),
  // meldet der Pull ehrlich chatExtrasMissing statt still zu tun.
  out.reactions = {};
  out.attachments = {};
  for (const ch of out.chats) {
    const rr = await backend.listReactions(ch.id);
    if (rr.missing) { out.chatExtrasMissing = true; break; }
    if (rr.ok) out.reactions[ch.id] = rr.data || [];
    const ar = await backend.listAttachments(ch.id);
    if (ar.missing) { out.chatExtrasMissing = true; break; }
    if (ar.ok) out.attachments[ch.id] = ar.data || [];
  }
  out.messages = {};
  for (const ch of out.chats) {
    const mr = await loggedStep('Pull: listMessages (Chat ' + ch.id + ')', backend.listMessages(ch.id, 300));
    out.messages[ch.id] = mr.ok ? mr.data.slice().reverse() : [];
    await loggedStep('Pull: markDelivered (Chat ' + ch.id + ')', backend.markDelivered(ch.id, myId));
  }
  if (!light) {
    const [settings, security, devices] = await Promise.all([
      loggedStep('Pull: getSettings', backend.getSettings(myId)),
      loggedStep('Pull: getMySecurity', backend.getMySecurity()),
      loggedStep('Pull: listDevices', backend.listDevices(myId))
    ]);
    out.settingsRow = settings.ok ? settings.data : null;
    out.security = security.ok && security.data
      ? { pinEnabled: !!security.data.pin_enabled, pinHash: security.data.pin_hash || '', pinSalt: security.data.pin_salt || '' }
      : { pinEnabled: false, pinHash: '', pinSalt: '' };
    out.devices = devices.ok ? devices.data : [];
    if (me.data.is_admin) {
      const sg = await loggedStep('Pull: listSuggestions', backend.listSuggestions());
      out.suggestions = sg.ok ? sg.data : [];
      for (const s of out.suggestions) {
        if ((s.kind === 'voice' || s.kind === 'support') && s.audio_path) {
          const u = await loggedStep('Pull: storageSignedUrl (Sprachnotiz)', backend.storageSignedUrl('voice-notes', s.audio_path, 604800));
          if (u.ok && u.data.url) s.audio_url = u.data.url;
        }
        if (s.attachment_path) {
          const u = await loggedStep('Pull: storageSignedUrl (Log-Anhang)', backend.storageSignedUrl('support-files', s.attachment_path, 604800));
          if (u.ok && u.data.url) s.attachment_url = u.data.url;
        }
      }
      /* 2.0.0: Gast-Tickets vom Anmelde-Fenster in denselben Eingang
         mischen (eigene Tabelle guest_support_tickets, Lese-Policy nur
         fuer den Admin). Fehlt die Tabelle noch (SQL nicht gelaufen),
         bleibt der Eingang ehrlich ohne Gast-Tickets. Die Zeilen sind
         als guest markiert: keine Antworten/kein Papierkorb im
         Ticket-System – die Antwort laeuft per E-Mail (Adresse steht
         an der Zeile). */
      const gt = await loggedStep('Pull: listGuestTickets', backend.rest('/guest_support_tickets?select=id,email,name,category,subject,body,state,created_at&order=created_at.desc&limit=100'));
      if (gt.ok && Array.isArray(gt.data)) {
        for (const g of gt.data) {
          out.suggestions.push({
            id: 'gast-' + g.id, sender_account_id: 'gast', kind: 'support',
            category: g.category || 'allgemein',
            subject: g.subject || null, body: g.body || '',
            state: g.state || 'new', created_at: g.created_at,
            guest: true, guest_email: g.email || '', guest_name: g.name || '', guest_category: g.category || 'allgemein'
          });
        }
      }
    }
  }
  return out;
}

function needLogin() {
  return (backend.loggedIn && currentAccountId)
    ? null
    : { ok: false, error: 'Nicht angemeldet' };
}
function needAdmin() {
  const n = needLogin();
  if (n) return n;
  return currentAccountId === 'b' ? null : { ok: false, error: 'Nur für den Administrator' };
}

/* Windows-Benachrichtigung (ab 1.6.0, fuer Admin-Rundnachrichten):
   Der Renderer meldet eine NEU angekommene Rundnachricht, der
   Main-Prozess zeigt die echte Electron-Notification. */
ipcMain.handle('app:notify', async (_e, args) => {
  const n = needLogin(); if (n) return n;
  try {
    if (Notification && Notification.isSupported()) {
      new Notification({
        title: String((args && args.title) || 'BCF-Home').slice(0, 80),
        body: String((args && args.body) || '').slice(0, 220)
      }).show();
      return { ok: true };
    }
  } catch (e) { /* Benachrichtigung ist Zusatz – nie die App stoeren */ }
  return { ok: false, error: 'Benachrichtigungen nicht verfügbar' };
});

/* ---------------- IPC: Backend ---------------- */

/* Server-Gesundheits-Check (1.1.1): Die Login-Anzeige zeigt ehrlich an,
   ob der Server erreichbar ist; jedes Ergebnis landet im Diagnose-Log. */
ipcMain.handle('backend:ping', async () => {
  const p = await backend.ping();
  diagLog('HEALTH', 'Server-Check: ' + (p.ok ? 'erreichbar (' + p.ms + ' ms)' : 'NICHT erreichbar – ' + (p.error || 'unbekannt')));
  return p;
});

ipcMain.handle('backend:login', async (_e, args) => {
  const loginT0 = Date.now();
  const username = String((args && args.username) || '').trim().toLowerCase();
  diagLog('LOGIN', 'Login-Versuch für Konto „' + username + '" gestartet');
  try {
    if (!backend.configured) {
      diagLog('LOGIN', 'FEHLER: Kein Server konfiguriert');
      return { ok: false, error: 'Kein Server konfiguriert', unconfigured: true };
    }
    const chk = guardCheck(username);
    diagLog('LOGIN', 'guardCheck: ' + (chk.locked ? 'GESPERRT (noch ' + chk.waitSec + ' s)' : 'offen'));
    if (chk.locked) return { ok: false, locked: true, waitSec: chk.waitSec, error: 'Zu viele Fehlversuche – bitte kurz warten.' };
    sessionRemember = !!(args && args.remember);
    const r = await loggedStep('signIn', backend.signIn(username, (args && args.password) || ''));
    if (!r.ok) {
      // Ehrliche Klassifizierung (1.1.1): „Falsches Passwort" NUR bei
      // echter Auth-Ablehnung (HTTP 400/401). Server-Fehler und Netz-
      // Probleme heißen auch so – und nur echte Passwort-Fehler zählen
      // für die Login-Sperre.
      const wrongPw = !r.offline && (r.status === 400 || r.status === 401);
      if (wrongPw) guardFail(username);
      diagLog('LOGIN', 'Login abgelehnt nach ' + (Date.now() - loginT0) + ' ms: ' +
        (r.offline ? 'Server nicht erreichbar' : (wrongPw ? 'Falsches Passwort' : 'Server-Fehler – ' + diagErrorText(r))));
      return {
        ok: false, offline: !!r.offline, wrongPw,
        error: r.offline ? 'Server nicht erreichbar' : (wrongPw ? 'Falsches Passwort' : 'Server-Fehler: ' + diagErrorText(r))
      };
    }
    guardReset(username);
    const me = await loggedStep('getMyAccount (Login)', backend.getMyAccount());
    if (!me.ok) {
      // Das Passwort war RICHTIG – nur die Konto-Daten laden nicht.
      // Nutzer trotzdem reinlassen (degradiert/Offline-Modus in der UI),
      // statt den Login mit einer falschen Meldung zu verweigern.
      diagLog('LOGIN', 'DEGRADIERT nach ' + (Date.now() - loginT0) + ' ms: Angemeldet, aber Konto-Daten nicht ladbar – ' + diagErrorText(me));
      return { ok: true, degraded: true, reason: 'Konto-Daten konnten nicht geladen werden', account: { id: username } };
    }
    currentAccountId = me.data.id;
    // Geräte-Registrierung und Presence sind NICHT kritisch für den
    // Eintritt: Fehler werden geloggt, blockieren den Login aber nicht.
    let device = null;
    try { device = await loggedStep('registerDevice', registerDevice(me.data.id)); }
    catch (e) { diagLog('LOGIN', 'registerDevice fehlgeschlagen (nicht kritisch): ' + (e && e.message ? e.message : e)); }
    // Login-Freigabe (1.9.0): Ist dasselbe Konto auf einem ANDEREN
    // Geraet gerade aktiv (last_seen < 90 s, nicht widerrufen), muss
    // die aktive Sitzung den neuen Login erst erlauben. Die
    // Oberflaeche startet dafuer die Warteschleife (loginGateWait).
    let needsGate = false;
    try {
      const devs = await backend.listDevices(me.data.id);
      if (devs.ok && Array.isArray(devs.data)) {
        const myKey = deviceIdentity().deviceKey;
        needsGate = devs.data.some(d => d.device_key !== myKey && !d.revoked && d.last_seen_at && (Date.now() - new Date(d.last_seen_at).getTime() < 90000));
      }
    } catch (e) { diagLog('LOGIN', 'Gate-Pruefung fehlgeschlagen (nicht kritisch): ' + (e && e.message ? e.message : e)); }
    if (needsGate) diagLog('LOGIN', 'Login-Freigabe noetig: anderes Geraet desselben Kontos ist aktiv');
    try { await loggedStep('upsertPresence (Login)', backend.upsertPresence(me.data.id, { last_seen_at: new Date().toISOString() })); }
    catch (e) { diagLog('LOGIN', 'upsertPresence fehlgeschlagen (nicht kritisch): ' + (e && e.message ? e.message : e)); }
    diagLog('LOGIN', 'Login erfolgreich nach ' + (Date.now() - loginT0) + ' ms');
    return { ok: true, account: me.data, device, needsGate };
  } catch (e) {
    diagLog('LOGIN', 'AUSNAHME im Login-Ablauf nach ' + (Date.now() - loginT0) + ' ms: ' + (e && e.message ? e.message : e));
    return { ok: false, error: 'Unerwarteter Fehler bei der Anmeldung' };
  }
});

ipcMain.handle('backend:restore', async () => {
  diagLog('LOGIN', 'Sitzungswiederherstellung (Auto-Login) gestartet');
  try {
    if (!backend.configured) { diagLog('LOGIN', 'Restore FEHLER: Kein Server konfiguriert'); return { ok: false, unconfigured: true }; }
    const sess = loadSessionFromDisk();
    if (!sess) { diagLog('LOGIN', 'Restore: Keine gemerkte Anmeldung vorhanden'); return { ok: false, error: 'Keine gemerkte Anmeldung' }; }
    sessionRemember = true;
    backend.setSession(sess);
    const rr = await loggedStep('refreshSession (Restore)', backend.refreshSession());
    if (!rr.ok) { diagLog('LOGIN', 'Restore FEHLER: Sitzung abgelaufen/nicht erneuerbar – ' + diagErrorText(rr)); return { ok: false, error: 'Sitzung abgelaufen' }; }
    const me = await loggedStep('getMyAccount (Restore)', backend.getMyAccount());
    if (!me.ok) { diagLog('LOGIN', 'Restore FEHLER: Konto konnte nicht geladen werden – ' + diagErrorText(me)); return { ok: false, error: 'Konto konnte nicht geladen werden' }; }
    currentAccountId = me.data.id;
    let device = null;
    try { device = await loggedStep('registerDevice (Restore)', registerDevice(me.data.id)); }
    catch (e) { diagLog('LOGIN', 'registerDevice (Restore) fehlgeschlagen (nicht kritisch): ' + (e && e.message ? e.message : e)); }
    diagLog('LOGIN', 'Sitzung erfolgreich wiederhergestellt');
    return { ok: true, account: me.data, device };
  } catch (e) {
    diagLog('LOGIN', 'Restore AUSNAHME: ' + (e && e.message ? e.message : e));
    return { ok: false, error: 'Sitzung konnte nicht wiederhergestellt werden' };
  }
});

/* ---------- 1.9.0: Login-Freigabe (IPC) ---------- */
ipcMain.handle('backend:loginGateCreate', async () => {
  const n = needLogin(); if (n) return n;
  const dev = deviceIdentity();
  const r = await backend.insertLoginRequest({
    account_id: currentAccountId, device_key: dev.deviceKey, device_name: dev.deviceName
  });
  if (!r.ok) return { ok: false, missing: !!r.missing, error: r.error };
  const row = Array.isArray(r.data) ? r.data[0] : null;
  if (!row) return { ok: false, error: 'Anfrage konnte nicht angelegt werden' };
  diagLog('LOGIN', 'Login-Freigabe angefragt (Geraet ' + dev.deviceName + ')');
  return { ok: true, id: row.id };
});

ipcMain.handle('backend:loginGateStatus', async (_e, args) => {
  const n = needLogin(); if (n) return n;
  const r = await backend.getLoginRequest(String((args && args.id) || ''));
  if (!r.ok) return { ok: false, missing: !!r.missing, error: r.error };
  if (!r.data) return { ok: false, error: 'Anfrage nicht gefunden' };
  let status = r.data.status;
  if (status === 'pending' && r.data.expires_at && new Date(r.data.expires_at).getTime() < Date.now()) status = 'expired';
  return { ok: true, status };
});

ipcMain.handle('backend:loginGatePending', async () => {
  const n = needLogin(); if (n) return n;
  const r = await backend.listPendingLoginRequests(currentAccountId);
  if (!r.ok) return { ok: false, missing: !!r.missing, error: r.error };
  const myKey = deviceIdentity().deviceKey;
  const now = Date.now();
  const list = (r.data || []).filter(x => x.device_key !== myKey && (!x.expires_at || new Date(x.expires_at).getTime() > now));
  return { ok: true, requests: list };
});

ipcMain.handle('backend:loginGateDecide', async (_e, args) => {
  const n = needLogin(); if (n) return n;
  const r = await backend.decideLoginRequest(String((args && args.id) || ''), args && args.allow ? 'approved' : 'denied');
  if (!r.ok) return { ok: false, missing: !!r.missing, error: r.error };
  diagLog('LOGIN', 'Login-Freigabe entschieden: ' + (args && args.allow ? 'ERLAUBT' : 'ABGELEHNT'));
  return { ok: true };
});

/* ---------- 1.9.0: Chat-Extras (IPC) ---------- */
ipcMain.handle('backend:react', async (_e, args) => {
  const n = needLogin(); if (n) return n;
  const r = await backend.insertReaction({
    chat_id: args.chatId, message_id: args.messageId,
    account_id: currentAccountId, emoji: String(args.emoji || '').slice(0, 16)
  });
  if (!r.ok && r.status === 409) return { ok: true, duplicate: true }; // schon reagiert
  if (!r.ok) return { ok: false, missing: !!r.missing, error: r.error };
  return { ok: true };
});

ipcMain.handle('backend:unreact', async (_e, args) => {
  const n = needLogin(); if (n) return n;
  const r = await backend.deleteReaction(args.chatId, args.messageId, currentAccountId, String(args.emoji || '').slice(0, 16));
  if (!r.ok) return { ok: false, missing: !!r.missing, error: r.error };
  return { ok: true };
});

const ATT_BLOCKED_EXT_MAIN = ['exe','msi','bat','cmd','com','scr','ps1','vbs','js','jse','jar','sh','dll','sys','reg','apk','dmg','iso','img'];
ipcMain.handle('backend:uploadChatFile', async (_e, args) => {
  const n = needLogin(); if (n) return n;
  const name = String((args && args.fileName) || 'datei').replace(/[\\/:*?"<>|]/g, '_').slice(0, 120);
  const ext = (name.toLowerCase().match(/\.([a-z0-9]+)$/) || [])[1] || '';
  if (ATT_BLOCKED_EXT_MAIN.includes(ext)) return { ok: false, error: 'Dateityp aus Sicherheitsgründen gesperrt' };
  const buf = Buffer.from(String((args && args.base64) || ''), 'base64');
  if (buf.length > 10 * 1024 * 1024) return { ok: false, error: 'Datei zu groß (max. 10 MB)' };
  if (!buf.length) return { ok: false, error: 'Datei ist leer' };
  const pathName = String(args.chatId) + '/' + currentAccountId + '/' + Date.now() + '-' + name;
  const r = await backend.storageUpload('chat-files', pathName, String(args.base64 || ''), String(args.contentType || 'application/octet-stream'));
  if (!r.ok) {
    const missing = /bucket not found/i.test(String(r.error || ''));
    return { ok: false, missing, error: r.error };
  }
  diagLog('CHAT', 'Anhang hochgeladen: ' + name + ' (' + buf.length + ' Bytes)');
  return { ok: true, path: pathName };
});

ipcMain.handle('backend:attachFile', async (_e, args) => {
  const n = needLogin(); if (n) return n;
  const a = (args && args.att) || {};
  const r = await backend.insertAttachment({
    chat_id: args.chatId, message_id: args.messageId, sender_account_id: currentAccountId,
    file_name: String(a.name || 'datei').slice(0, 200), file_size: a.size || 0,
    content_type: String(a.type || ''), storage_path: String(a.path || '')
  });
  if (!r.ok) return { ok: false, missing: !!r.missing, error: r.error };
  return { ok: true };
});

ipcMain.handle('backend:chatFileUrl', async (_e, args) => {
  const n = needLogin(); if (n) return n;
  const r = await backend.storageSignedUrl('chat-files', String((args && args.path) || ''), 3600);
  if (!r.ok) return { ok: false, error: r.error };
  return { ok: true, url: r.data && r.data.url };
});

/* ---------- 1.10.0: Feeds (IPC) ---------- */
const FEED_IMG_EXT = ['png', 'jpg', 'jpeg', 'gif', 'webp'];
ipcMain.handle('backend:uploadFeedImage', async (_e, args) => {
  const n = needLogin(); if (n) return n;
  const name = String((args && args.fileName) || 'bild').replace(/[\\/:*?"<>|]/g, '_').slice(0, 120);
  const ext = (name.toLowerCase().match(/\.([a-z0-9]+)$/) || [])[1] || '';
  if (!FEED_IMG_EXT.includes(ext)) return { ok: false, error: 'Nur Bilder (PNG, JPG, GIF, WebP) sind im Feed erlaubt' };
  const buf = Buffer.from(String((args && args.base64) || ''), 'base64');
  if (buf.length > 10 * 1024 * 1024) return { ok: false, error: 'Bild zu groß (max. 10 MB)' };
  if (!buf.length) return { ok: false, error: 'Bild ist leer' };
  const pathName = currentAccountId + '/' + Date.now() + '-' + name;
  const r = await backend.storageUpload('feed-images', pathName, String(args.base64 || ''), String(args.contentType || 'application/octet-stream'));
  if (!r.ok) {
    const missing = /bucket not found/i.test(String(r.error || ''));
    return { ok: false, missing, error: r.error };
  }
  diagLog('FEED', 'Feed-Bild hochgeladen: ' + name + ' (' + buf.length + ' Bytes)');
  return { ok: true, path: pathName };
});

/* ---------- Erinnerungen (1.10.0, Punkt 7) ----------
   Speichern/loeschen/schlummern nur fuer EIGENE Eintraege – die RLS
   auf dem Server erzwingt das zusaetzlich (updateMemory meldet ein
   leeres Ergebnis als missing/kein Zugriff). */
function sanitizeMemory(a) {
  const colors = ['orange', 'blue', 'green', 'red', 'purple', 'yellow'];
  const repeats = ['none', 'daily', 'weekly', 'monthly', 'yearly'];
  const day = String((a && a.day) || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return null;
  const timeOk = (t) => t === null || t === '' || /^\d{2}:\d{2}(:\d{2})?$/.test(String(t));
  const tf = a.timeFrom ? String(a.timeFrom) : null;
  const tt = a.timeTo ? String(a.timeTo) : null;
  const rt = a.remindTime ? String(a.remindTime) : null;
  if (!timeOk(tf) || !timeOk(tt) || !timeOk(rt)) return null;
  const title = String((a && a.title) || '').trim().slice(0, 140);
  if (!title) return null;
  return {
    title,
    body: String((a && a.body) || '').trim().slice(0, 2000) || null,
    day,
    time_from: tf, time_to: tt,
    color: colors.includes(a.color) ? a.color : 'orange',
    repeat_rule: repeats.includes(a.repeat) ? a.repeat : 'none',
    remind: a.remind !== false,
    remind_time: rt,
    shared: !!a.shared
  };
}

ipcMain.handle('backend:memorySave', async (_e, args) => {
  const n = needLogin(); if (n) return n;
  const row = sanitizeMemory(args || {});
  if (!row) return { ok: false, error: 'Bitte Titel und ein gültiges Datum angeben' };
  if (args && args.id) {
    const r = await backend.updateMemory(String(args.id), row);
    if (!r.ok) return { ok: false, missing: !!r.missing, error: r.error };
    diagLog('MEMORY', 'Eintrag aktualisiert: ' + row.title);
    return { ok: true };
  }
  row.account_id = currentAccountId;
  const r = await backend.insertMemory(row);
  if (!r.ok) return { ok: false, missing: !!r.missing, error: r.error };
  diagLog('MEMORY', 'Eintrag erstellt: ' + row.title + (row.shared ? ' (geteilt)' : ' (privat)'));
  return { ok: true };
});

ipcMain.handle('backend:memoryDelete', async (_e, args) => {
  const n = needLogin(); if (n) return n;
  const r = await backend.deleteMemory(String((args && args.id) || ''));
  if (!r.ok) return { ok: false, missing: !!r.missing, error: r.error };
  diagLog('MEMORY', 'Eintrag geloescht');
  return { ok: true };
});

ipcMain.handle('backend:memorySnooze', async (_e, args) => {
  const n = needLogin(); if (n) return n;
  const minutes = Math.max(1, Math.min(60 * 48, parseInt((args && args.minutes) || '10', 10) || 10));
  const until = new Date(Date.now() + minutes * 60000).toISOString();
  const r = await backend.updateMemory(String((args && args.id) || ''), { snooze_until: until });
  if (!r.ok) return { ok: false, missing: !!r.missing, error: r.error };
  diagLog('MEMORY', 'Erinnerung geschlummert um ' + minutes + ' Min');
  return { ok: true, snoozeUntil: until };
});

ipcMain.handle('backend:feedPost', async (_e, args) => {
  const n = needLogin(); if (n) return n;
  const text = String((args && args.text) || '').trim().slice(0, 2000);
  const imagePath = args && args.imagePath ? String(args.imagePath) : null;
  if (!text && !imagePath) return { ok: false, error: 'Der Post ist leer' };
  // 1.12.0: Bildunterschrift (Spalte caption, feed-bildunterschrift-
  // schema.sql). Fehlt die Spalte auf dem Server noch, wird der Post
  // ehrlich OHNE Unterschrift angelegt und captionMissing gemeldet –
  // der Post selbst geht nie verloren.
  const caption = String((args && args.caption) || '').trim().slice(0, 500);
  let captionMissing = false;
  let r = await backend.insertFeedPost({ account_id: currentAccountId, text, image_path: imagePath, ...(caption ? { caption } : {}) });
  if (!r.ok && caption && /caption/i.test(String(r.error || ''))) {
    const r2 = await backend.insertFeedPost({ account_id: currentAccountId, text, image_path: imagePath });
    if (r2.ok) { r = r2; captionMissing = true; }
  }
  if (!r.ok) return { ok: false, missing: !!r.missing, error: r.error };
  const row = Array.isArray(r.data) ? r.data[0] : null;
  diagLog('FEED', 'Post erstellt' + (imagePath ? ' (mit Bild)' : '') + (caption ? (captionMissing ? ' (Unterschrift wartet auf SQL)' : ' (mit Bildunterschrift)') : ''));
  return { ok: true, post: row, captionMissing };
});

ipcMain.handle('backend:feedDeletePost', async (_e, args) => {
  const n = needLogin(); if (n) return n;
  // Eigene Posts darf jeder loeschen; fremde nur der Admin –
  // beides erzwingt der Server per RLS (feeds-schema.sql).
  const r = await backend.deleteFeedPost(String((args && args.id) || ''));
  if (!r.ok) return { ok: false, missing: !!r.missing, error: r.error };
  if (currentAccountId === 'b') await backend.logAdminAction('b', 'feed_post_delete', null, 'Feed-Post gelöscht: ' + String((args && args.id) || '')).catch(() => {});
  diagLog('FEED', 'Post gelöscht: ' + String((args && args.id) || ''));
  return { ok: true };
});

/* Kommentar-Spam-Schutz (1.11.0): Mindestabstand zwischen zwei
   Kommentaren + kein identischer Doppel-Kommentar am selben Post.
   Der Renderer zeigt dieselben Regeln freundlich an; hier im Main
   wird sie verbindlich durchgesetzt (pro Sitzung/Konto). */
let lastFeedComment = { at: 0, postId: '', text: '' };
const FEED_COMMENT_MIN_GAP_MS = 3000;
const FEED_COMMENT_DUP_MS = 60000;
ipcMain.handle('backend:feedComment', async (_e, args) => {
  const n = needLogin(); if (n) return n;
  const text = String((args && args.text) || '').trim().slice(0, 1000);
  if (!text) return { ok: false, error: 'Der Kommentar ist leer' };
  const postId = String((args && args.postId) || '');
  const now = Date.now();
  if (lastFeedComment.postId === postId && lastFeedComment.text === text && now - lastFeedComment.at < FEED_COMMENT_DUP_MS) {
    return { ok: false, spam: true, error: 'Denselben Kommentar hast du gerade schon geschickt (Spam-Schutz)' };
  }
  if (now - lastFeedComment.at < FEED_COMMENT_MIN_GAP_MS) {
    return { ok: false, spam: true, error: 'Bitte kurz warten, bevor du wieder kommentierst (Spam-Schutz)' };
  }
  const r = await backend.insertFeedComment({ post_id: postId, account_id: currentAccountId, text });
  if (!r.ok) return { ok: false, missing: !!r.missing, error: r.error };
  lastFeedComment = { at: Date.now(), postId, text };
  const row = Array.isArray(r.data) ? r.data[0] : null;
  return { ok: true, comment: row };
});

ipcMain.handle('backend:feedDeleteComment', async (_e, args) => {
  const n = needLogin(); if (n) return n;
  const r = await backend.deleteFeedComment(String((args && args.id) || ''));
  if (!r.ok) return { ok: false, missing: !!r.missing, error: r.error };
  return { ok: true };
});

ipcMain.handle('backend:feedReact', async (_e, args) => {
  const n = needLogin(); if (n) return n;
  const r = await backend.insertFeedReaction({
    post_id: String((args && args.postId) || ''), account_id: currentAccountId,
    emoji: String((args && args.emoji) || '').slice(0, 16)
  });
  if (!r.ok && r.status === 409) return { ok: true, duplicate: true }; // schon reagiert
  if (!r.ok) return { ok: false, missing: !!r.missing, error: r.error };
  return { ok: true };
});

ipcMain.handle('backend:feedUnreact', async (_e, args) => {
  const n = needLogin(); if (n) return n;
  const r = await backend.deleteFeedReaction(String((args && args.postId) || ''), currentAccountId, String((args && args.emoji) || '').slice(0, 16));
  if (!r.ok) return { ok: false, missing: !!r.missing, error: r.error };
  return { ok: true };
});

ipcMain.handle('backend:feedImageUrl', async (_e, args) => {
  const n = needLogin(); if (n) return n;
  const r = await backend.storageSignedUrl('feed-images', String((args && args.path) || ''), 3600);
  if (!r.ok) return { ok: false, error: r.error };
  return { ok: true, url: r.data && r.data.url };
});

/* ---------- 1.11.0: Feeds-Erweiterung (Bearbeiten, Anpinnen, News,
   Feeds leeren) – braucht feeds-update-schema.sql fuer die neuen
   Spalten/Rechte; ohne die SQL melden die Handler ehrlich
   updateMissing statt so zu tun, als haette es geklappt. ---------- */
const FEED_MAX_AGE_MS = 30 * 24 * 3600 * 1000;
let feedCleanupDone = false;
function feedPostExpired(p, cutoff) {
  if (!p || p.pinned || p.top_pinned) return false; // Angepinnte + Admin-Top-Pin sind ausgenommen
  const t = new Date(p.created_at).getTime();
  return Number.isFinite(t) && t < (cutoff || (Date.now() - FEED_MAX_AGE_MS));
}

ipcMain.handle('backend:feedUpdatePost', async (_e, args) => {
  const n = needLogin(); if (n) return n;
  const id = String((args && args.id) || '');
  const pin = (args && args.patch) || {};
  const patch = {};
  if (typeof pin.text === 'string') {
    patch.text = pin.text.trim().slice(0, 2000);
    patch.edited_at = new Date().toISOString();
  }
  if (typeof pin.pinned === 'boolean') patch.pinned = pin.pinned;
  /* Admin-Top-Pin (1.12.0-Vorbereitung): NUR Konto b (Admin). Neuer
     Top-Pin loest den alten serverseitig ab (hoechstens einer). Die
     DB sperrt Aenderungen an top_pinned fuer Nicht-Admins zusaetzlich
     per Trigger (feeds-update-schema.sql). */
  if (typeof pin.topPinned === 'boolean') {
    if (currentAccountId !== 'b') return { ok: false, error: 'Nur der Admin darf den Top-Pin setzen oder entfernen' };
    if (pin.topPinned) {
      const cr = await backend.clearFeedTopPins(id);
      if (!cr.ok) return { ok: false, missing: !!cr.missing, updateMissing: !!cr.updateMissing, error: cr.error };
    }
    patch.top_pinned = pin.topPinned;
  }
  if (!Object.keys(patch).length) return { ok: false, error: 'Nichts zu ändern' };
  const r = await backend.updateFeedPost(id, patch);
  if (!r.ok) return { ok: false, missing: !!r.missing, updateMissing: !!r.updateMissing, error: r.error };
  diagLog('FEED', 'Post aktualisiert: ' + id + ' (' + Object.keys(patch).join(', ') + ')');
  return { ok: true, post: Array.isArray(r.data) ? r.data[0] : null };
});

ipcMain.handle('backend:feedNewsPost', async (_e, args) => {
  const n = needLogin(); if (n) return n;
  const title = String((args && args.title) || '').trim().slice(0, 2000);
  const link = String((args && args.link) || '').trim().slice(0, 1000);
  const source = String((args && args.source) || 'News').trim().slice(0, 160);
  const img = String((args && args.img) || '').trim().slice(0, 1000);
  if (!title || !/^https?:\/\//i.test(link)) return { ok: false, error: 'News ohne Titel oder Link' };
  const r = await backend.insertFeedPost({
    account_id: currentAccountId, text: title,
    image_path: /^https?:\/\//i.test(img) ? img : null,
    kind: 'news', source, link
  });
  // Unique-Index auf (link) bei News: existiert der Artikel schon als
  // News-Post, ist das KEIN Fehler – nur kein zweiter Eintrag.
  if (!r.ok && r.status === 409) return { ok: true, duplicate: true };
  if (!r.ok) return { ok: false, missing: !!r.missing, updateMissing: !r.missing && backend._missingColumn(r), error: r.error };
  diagLog('FEED', 'News-Post erstellt: ' + title.slice(0, 60));
  return { ok: true, post: Array.isArray(r.data) ? r.data[0] : null };
});

ipcMain.handle('backend:feedClear', async (_e, args) => {
  const n = needAdmin(); if (n) return n;
  const r = await backend.deleteAllFeedPosts();
  if (!r.ok) return { ok: false, missing: !!r.missing, error: r.error };
  const count = Array.isArray(r.data) ? r.data.length : 0;
  // Feed-Bilder im Storage mit aufraeumen (Ordner je Konto).
  let imgCount = 0;
  try {
    for (const acc of ACCOUNT_IDS) {
      const lr = await backend.storageList('feed-images', acc);
      if (lr.ok && Array.isArray(lr.data)) {
        const paths = lr.data.filter(o => o && o.id && o.name).map(o => acc + '/' + o.name);
        if (paths.length) {
          const rr = await backend.storageRemove('feed-images', paths);
          if (rr.ok) imgCount += paths.length;
        }
      }
    }
  } catch (e) { /* Bilder-Aufraeumen ist Zusatz – Posts sind die Hauptsache */ }
  await backend.logAdminAction('b', 'feed_clear', null, 'Feed komplett geleert: ' + count + ' Posts gelöscht' + (imgCount ? ', ' + imgCount + ' Bilder entfernt' : '')).catch(() => {});
  diagLog('FEED', 'Feed durch Admin geleert: ' + count + ' Posts, ' + imgCount + ' Bilder');
  return { ok: true, count, images: imgCount };
});

/* ---------- 1.11.0, Punkt 13: Display-Erkennung ----------
   Der Launcher erkennt bei jedem Start selbst, worauf er laeuft:
   primaeres Display (Aufloesung in CSS-Pixeln = Arbeitsflaeche),
   Skalierungsfaktor und ob es das eingebaute Display ist (Laptop-
   Heuristik: internes Display = Laptop, externes = PC/Monitor).
   Der Renderer leitet daraus die Groessen-Stufe (S/M/L/XL) ab und
   passt Layout + Chat-Kaestchen an; der manuelle Zoom (UI-Skalierung)
   kommt als eigene Ebene obendrauf und bleibt unveraendert. */
function displayInfoPayload() {
  try {
    const d = screen.getPrimaryDisplay();
    const wa = d.workAreaSize || d.size || { width: 0, height: 0 };
    return {
      ok: true,
      width: wa.width || 0,
      height: wa.height || 0,
      scaleFactor: d.scaleFactor || 1,
      internal: d.internal === true,
      kind: d.internal === true ? 'laptop' : 'pc',
      displays: screen.getAllDisplays().length
    };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  }
}
ipcMain.handle('app:displayInfo', async () => displayInfoPayload());

/* App-Version fuer die Oberflaeche (ab 1.11.0, Start-Animation):
   app.getVersion() liest die echte Version aus der package.json –
   die Anzeige im Splash kommt damit immer aus dem Build selbst. */
ipcMain.handle('app:getVersion', () => app.getVersion());

/* =====================================================================
   BROWSER-BEREICH (1.12.0-Vorbereitung)
   ---------------------------------------------------------------------
   - Eigene Session-Partition "persist:bcf-browser" NUR fuer die
     eingebetteten Web-Ansichten (webview) und die Pop-out-Fenster:
     Web-Logins bleiben unter sich, getrennt vom Rest der App.
   - AdBlocker (Basis): webRequest auf GENAU dieser Session bricht
     Anfragen an bekannte Werbe-/Tracking-Domains ab (eigene Liste in
     adblock-list.js – solider Basis-Blocker, kein uBlock). Standard:
     AN; die Oberflaeche meldet den Pro-Konto-Zustand per IPC.
   - Link-Verhalten: Schalter in der Browser-Leiste ("Links in
     eigenem Fenster oeffnen"). AN = Fenster-Links der Gast-Seiten
     werden ein eigenes Pop-out-Fenster (wie beim Gmail-Assistenten),
     AUS = sie gehen als neuer Tab in den Browser-Bereich (Event an
     den Renderer). Zustand meldet der Renderer per IPC.
   ===================================================================== */
const BROWSER_PARTITION = 'persist:bcf-browser';
let browserLinkPopout = false;
let adblockEnabled = true;
let adblockBlockedTotal = 0;
let adblockPushTimer = null;

function browserSession() {
  return session.fromPartition(BROWSER_PARTITION);
}

function pushAdblockCount() {
  if (adblockPushTimer) return;
  adblockPushTimer = setTimeout(() => {
    adblockPushTimer = null;
    try {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('adblock:count', { enabled: adblockEnabled, blocked: adblockBlockedTotal });
      }
    } catch (e) { /* Fenster evtl. schon zu */ }
  }, 300);
}

let browserSessionReady = false;
function setupBrowserSession() {
  if (browserSessionReady) return;
  browserSessionReady = true;
  try {
    browserSession().webRequest.onBeforeRequest({ urls: ['*://*/*'] }, (details, callback) => {
      if (adblockEnabled && isBlockedUrl(details.url)) {
        adblockBlockedTotal++;
        pushAdblockCount();
        callback({ cancel: true });
      } else {
        callback({});
      }
    });
    // Downloads aus dem Browser-Bereich (1.12.0-Vorbereitung): Es gab
    // bisher KEINEN Download-Handler – Dateien aus Webviews (auch aus
    // Steam-/Xbox-Seiten) liefen unkontrolliert. Jetzt: fester
    // Zielordner „Downloads" des Windows-Kontos, kein Überschreiben
    // (Zähler-Suffix), Eintrag ins Diagnose-Log + Toast-Meldung ans
    // Hauptfenster. Kein Speichern-Dialog, damit ein Klick auf der
    // Webseite nicht in einem zweiten Fenster hängen bleibt.
    browserSession().on('will-download', (_event, item) => {
      let name = item.getFilename() || 'download';
      try {
        const dir = app.getPath('downloads');
        let candidate = path.join(dir, name);
        let n = 1;
        const ext = path.extname(name), base = path.basename(name, ext);
        while (fs.existsSync(candidate)) { candidate = path.join(dir, base + ' (' + n + ')' + ext); n++; }
        item.setSavePath(candidate);
        name = path.basename(candidate);
      } catch (e) { /* ohne Zielpfad laedt Electron in den Standard-Ordner */ }
      item.once('done', (_e, state) => {
        diagLog('BROWSER', 'Download ' + state + ': ' + name);
        try {
          if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send('browser:download-done', { name, state });
          }
        } catch (e) { /* Fenster evtl. schon zu */ }
      });
    });
    diagLog('BROWSER', 'Browser-Session eingerichtet (Partition ' + BROWSER_PARTITION + ', AdBlocker-Standard: an)');
  } catch (e) {
    diagLog('BROWSER', 'Browser-Session FEHLER: ' + String((e && e.message) || e));
  }
}

/* Eigenes Fenster fuer eine Webseite (Pop-out): BCF-Rahmen (Icon,
   dunkler Grund, keine Menueleiste), gleiche Browser-Session wie der
   Browser-Bereich (Web-Logins bleiben erhalten), Launcher bleibt
   offen daneben. Fenster-Links INNERHALB eines Pop-outs oeffnen ein
   weiteres Pop-out – wie in einem echten Browser. */
const browserPopouts = new Set();
function openBrowserPopout(url, title) {
  if (!/^https?:\/\//i.test(String(url || ''))) return null;
  const win = new BrowserWindow({
    width: 1100,
    height: 750,
    minWidth: 480,
    minHeight: 320,
    backgroundColor: '#171310',
    autoHideMenuBar: true,
    icon: appIcon(),
    title: title ? String(title).slice(0, 80) + ' – BCF-Home' : 'BCF-Home Browser',
    webPreferences: {
      session: browserSession(),
      contextIsolation: true,
      nodeIntegration: false,
      webviewTag: false
    }
  });
  attachDiag(win, 'Browser-Popout');
  win.webContents.setWindowOpenHandler(({ url: next }) => {
    if (/^https?:\/\//i.test(next)) openBrowserPopout(next);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e, navUrl) => {
    if (!/^(https?|about):/i.test(navUrl)) {
      e.preventDefault();
      if (/^(mailto|tel):/i.test(navUrl)) shell.openExternal(navUrl).catch(() => {});
    }
  });
  win.webContents.on('page-title-updated', (_e, t) => {
    if (t && !win.isDestroyed()) win.setTitle(String(t).slice(0, 80) + ' – BCF-Home');
  });
  browserPopouts.add(win);
  win.on('closed', () => browserPopouts.delete(win));
  win.loadURL(url).catch(() => {});
  diagLog('BROWSER', 'Pop-out-Fenster geoeffnet');
  return win;
}

ipcMain.handle('browser:popout', (_e, args) => {
  const win = openBrowserPopout(args && args.url, args && args.title);
  return { ok: !!win };
});
ipcMain.on('browser:setLinkPopout', (_e, on) => { browserLinkPopout = !!on; });
ipcMain.on('adblock:setEnabled', (_e, on) => {
  adblockEnabled = !!on;
  diagLog('BROWSER', 'AdBlocker ' + (adblockEnabled ? 'aktiviert' : 'deaktiviert') + ' (Oberflaeche)');
  pushAdblockCount();
});
ipcMain.handle('adblock:getState', () => ({ enabled: adblockEnabled, blocked: adblockBlockedTotal }));

/* =====================================================================
   XBOX (1.12.0-Vorbereitung) – ehrlicher Session-Status
   ---------------------------------------------------------------------
   Die App speichert KEINE Xbox-Zugangsdaten und KEINE Tokens.
   „Verbunden" heisst nur: In der Browser-Session (Partition
   persist:bcf-browser) liegt eine erkannte Anmelde-Session der
   offiziellen Seite (Cookie-Nachweis unten). „Trennen" loescht die
   Cookies + den Webspeicher dieses Dienstes in genau dieser Session
   (echtes Abmelden auf der offiziellen Seite). Es werden nur
   Dienst-Namen und Zaehler geloggt – niemals Cookie-Werte.
   (Steam lief bis 2.1.0 über denselben Weg und hat seit 2.2.0 die
   echte API-Anbindung weiter unten – eigener STEAM-ANSCHLUSS-Block.)
   ===================================================================== */
const SERVICE_COOKIE_DOMAINS = {
  xbox: ['xbox.com', 'live.com', 'microsoft.com', 'microsoftonline.com']
  /* 2.1.0: Spotify ist hier RAUS – der alte Webview-Weg (Cookie-
     Nachweis auf open.spotify.com) ist ersetzt durch die echte
     API-Anbindung weiter unten (eigener SPOTIFY-ANSCHLUSS-Block).
     2.2.0: Steam ist hier ebenfalls RAUS – der alte Session-Weg
     (Cookie-Nachweis auf steamcommunity.com) ist ersetzt durch die
     echte Steam-Web-API-Anbindung (eigener STEAM-ANSCHLUSS-Block). */
};
const SERVICE_CLEAR_ORIGINS = {
  xbox: ['https://www.xbox.com', 'https://account.xbox.com', 'https://login.live.com', 'https://account.microsoft.com']
};
function serviceDomainMatch(cookieDomain, domains) {
  const d = String(cookieDomain || '').replace(/^\./, '');
  return domains.some(x => d === x || d.endsWith('.' + x));
}
async function serviceLoggedIn(service) {
  const domains = SERVICE_COOKIE_DOMAINS[service];
  if (!domains) return false;
  try {
    const cookies = await browserSession().cookies.get({});
    // Xbox/Microsoft: Anmelde-Cookies der Microsoft-Anmeldung
    // (login.live.com) oder ein Auth-Cookie direkt auf xbox.com.
    return cookies.some(c => /^(MSPAuth|MSPProf|WLSSC)$/i.test(c.name) && serviceDomainMatch(c.domain, domains))
        || cookies.some(c => /auth|token/i.test(c.name) && serviceDomainMatch(c.domain, ['xbox.com']));
  } catch (e) { return false; }
}
ipcMain.handle('browser:serviceStatus', async () => ({
  xbox: await serviceLoggedIn('xbox')
  /* 2.1.0: Kein Spotify mehr hier – der Spotify-Status kommt aus
     der API-Anbindung (spotify:status), nicht mehr aus Cookies.
     2.2.0: Kein Steam mehr hier – der Steam-Status kommt aus der
     Steam-Web-API-Anbindung (steam:getState), nicht aus Cookies. */
}));
ipcMain.handle('browser:clearServiceSession', async (_e, args) => {
  const service = String((args && args.service) || '');
  const domains = SERVICE_COOKIE_DOMAINS[service];
  if (!domains) return { ok: false, error: 'Unbekannter Dienst' };
  const ses = browserSession();
  let removed = 0;
  try {
    const cookies = await ses.cookies.get({});
    for (const c of cookies) {
      if (!serviceDomainMatch(c.domain, domains)) continue;
      const host = String(c.domain || '').replace(/^\./, '');
      const url = (c.secure ? 'https://' : 'http://') + host + (c.path || '/');
      try { await ses.cookies.remove(url, c.name); removed++; } catch (e) { /* einzelnes Cookie evtl. schon weg */ }
    }
    for (const origin of SERVICE_CLEAR_ORIGINS[service] || []) {
      try {
        await ses.clearStorageData({ origin, storages: ['localstorage', 'indexdb', 'cachestorage', 'serviceworkers'] });
      } catch (e) { /* Herkunft evtl. leer */ }
    }
    if (ses.cookies.flushStore) await ses.cookies.flushStore().catch(() => {});
  } catch (e) {
    diagLog('BROWSER', 'Service-Session loeschen FEHLER (' + service + '): ' + String((e && e.message) || e));
    return { ok: false, error: 'Löschen fehlgeschlagen' };
  }
  diagLog('BROWSER', 'Service-Session getrennt: ' + service + ' (' + removed + ' Cookies gelöscht)');
  return { ok: true, removed };
});

/* =====================================================================
   SPOTIFY-WEBVIEW (1.21.0) – IN 2.1.0 ENTFERNT
   ---------------------------------------------------------------------
   Die alte Einbettung der Spotify-Webseite (webview mit Partition
   „Spotify-Partition pro Konto", Cookie-Status und die alten Browser-IPC-Wege) ist komplett entfernt. Spotify läuft
   jetzt über die echte API-Anbindung (Web Playback SDK + Web API,
   OAuth + PKCE pro Launcher-Konto) – siehe den SPOTIFY-ANSCHLUSS-
   Block weiter unten. Die alten Partitionen werden beim ersten
   Start von 2.1.0 einmalig bereinigt (migrateSpotifyPartitions210).
   ===================================================================== */

/* =====================================================================
   FREUNDE-FENSTER (1.12.0-Vorbereitung) – wie die Steam-Freundesliste
   ---------------------------------------------------------------------
   Eigenes kleines Electron-Fenster (app/friends.html) – ausdruecklich
   ein echtes separates Fenster wie bei Steam, KEIN schwebendes
   Fenster im Launcher. Die Daten (echte Presence + Ungelesen-Zaehler)
   liefert das Hauptfenster per IPC; Klicks im Fenster („Chat
   oeffnen") gehen ans Hauptfenster zurueck. Position + Groesse merkt
   sich die App in userData/friends-window.json.
   ===================================================================== */
let friendsWindow = null;
let friendsDataCache = null;
const FRIENDS_BOUNDS_PATH = () => path.join(app.getPath('userData'), 'friends-window.json');
function loadFriendsBounds() {
  try {
    const b = JSON.parse(fs.readFileSync(FRIENDS_BOUNDS_PATH(), 'utf8'));
    if (b && [b.x, b.y, b.width, b.height].every(v => Number.isFinite(v)) && b.width >= 300 && b.height >= 380) return b;
  } catch (e) { /* noch keine gemerkte Position */ }
  return null;
}
let friendsBoundsTimer = null;
function saveFriendsBoundsSoon() {
  if (friendsBoundsTimer) return;
  friendsBoundsTimer = setTimeout(() => {
    friendsBoundsTimer = null;
    try {
      if (friendsWindow && !friendsWindow.isDestroyed()) {
        fs.writeFileSync(FRIENDS_BOUNDS_PATH(), JSON.stringify(friendsWindow.getBounds()), 'utf8');
      }
    } catch (e) { /* Merken ist Komfort, kein Muss */ }
  }, 400);
}
function openFriendsWindow(data) {
  if (data) friendsDataCache = data;
  if (friendsWindow && !friendsWindow.isDestroyed()) {
    if (friendsWindow.isMinimized()) friendsWindow.restore();
    friendsWindow.focus();
    if (friendsDataCache) friendsWindow.webContents.send('friends:data', friendsDataCache);
    return friendsWindow;
  }
  const saved = loadFriendsBounds();
  const opts = {
    width: saved ? saved.width : 380,
    height: saved ? saved.height : 640,
    minWidth: 300,
    minHeight: 380,
    backgroundColor: '#16181a',
    autoHideMenuBar: true,
    frame: false, /* 1.25.0: gleiche Glas-Titelleiste wie überall */
    icon: appIcon(),
    title: 'Freunde – BCF-Home',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      webviewTag: false
    }
  };
  if (saved) { opts.x = saved.x; opts.y = saved.y; }
  friendsWindow = new BrowserWindow(opts);
  attachDiag(friendsWindow, 'Freunde-Fenster');
  friendsWindow.on('resize', saveFriendsBoundsSoon);
  friendsWindow.on('move', saveFriendsBoundsSoon);
  friendsWindow.on('closed', () => { friendsWindow = null; });
  friendsWindow.webContents.on('did-finish-load', () => {
    if (friendsDataCache && friendsWindow && !friendsWindow.isDestroyed()) {
      friendsWindow.webContents.send('friends:data', friendsDataCache);
    }
  });
  friendsWindow.loadFile(path.join(__dirname, 'app', 'friends.html')).catch(() => {});
  diagLog('FREUNDE', 'Freunde-Fenster geoeffnet');
  return friendsWindow;
}
ipcMain.handle('friends:open', (_e, data) => { openFriendsWindow(data); return { ok: true }; });
ipcMain.on('friends:update', (_e, data) => {
  friendsDataCache = data;
  try {
    if (friendsWindow && !friendsWindow.isDestroyed()) friendsWindow.webContents.send('friends:data', data);
  } catch (e) { /* Fenster evtl. schon zu */ }
});
ipcMain.handle('friends:getData', () => friendsDataCache);
ipcMain.on('friends:close', () => {
  try { if (friendsWindow && !friendsWindow.isDestroyed()) friendsWindow.close(); } catch (e) {}
});
ipcMain.on('friends:openChat', (_e, args) => {
  const id = String((args && args.id) || '');
  if (!id) return;
  try {
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
      mainWindow.webContents.send('friends:open-chat', { id });
    }
  } catch (e) { /* Hauptfenster evtl. schon zu */ }
  diagLog('FREUNDE', 'Chat-Oeffnen gemeldet: ' + id);
});
/* 1.22.0: Weitere Aktionen aus dem Freunde-Fenster ans Hauptfenster
   weiterreichen (Anpinnen, Stumm, Erinnerung, eigener Status). Das
   Hauptfenster fuehrt sie mit seinen eigenen Funktionen aus und
   schiebt den neuen Datenstand zurueck (friends:update). Anders als
   „Chat oeffnen" holen diese Aktionen das Hauptfenster NICHT nach
   vorne – sie laufen leise im Hintergrund. */
function relayFriendsAction(channel, payload) {
  try {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(channel, payload);
  } catch (e) { /* Hauptfenster evtl. schon zu */ }
}
ipcMain.on('friends:pinChat', (_e, args) => {
  const id = String((args && args.id) || '');
  if (id) relayFriendsAction('friends:pin-chat', { id });
});
ipcMain.on('friends:muteChat', (_e, args) => {
  const id = String((args && args.id) || '');
  if (id) relayFriendsAction('friends:mute-chat', { id });
});
ipcMain.on('friends:remind', (_e, args) => {
  const id = String((args && args.id) || '');
  if (id) relayFriendsAction('friends:remind-me', { id });
});
ipcMain.on('friends:setStatus', (_e, args) => {
  const st = String((args && args.status) || '');
  if (['online', 'away', 'busy', 'invisible'].includes(st)) relayFriendsAction('friends:set-status', { status: st });
});

/* ---------- 1.10.0: Admin bearbeitet ein fremdes Konto ----------
   Nur Konto b (needAdmin). JEDE Aenderung wird mit altem und neuem
   Wert ins Admin-Protokoll geschrieben (admin_actions, RLS: nur
   Admin). Die Rechte sitzen serverseitig: Name ueber die bestehende
   Policy accounts_update_admin, Rang/Status ueber
   admin-user-edit-schema.sql – ohne die SQL degradiert der Handler
   ehrlich mit missing=true, NICHTS wird lokal vorgetaeuscht.
   Der Admin-Rang von b selbst ist geschuetzt: Fuer Ziel 'b' wird
   kein Rang gesetzt (is_admin bleibt die einzige Wahrheit). */
async function adminTargetAccount(target) {
  const r = await backend.listAccounts();
  if (!r.ok) return null;
  return (r.data || []).find(a => a.id === target) || null;
}

ipcMain.handle('backend:adminSetName', async (_e, args) => {
  const n = needAdmin(); if (n) return n;
  const target = String((args && args.target) || '');
  const name = String((args && args.name) || '').trim().slice(0, 60);
  if (!ACCOUNT_IDS.includes(target)) return { ok: false, error: 'Unbekanntes Konto' };
  if (!name) return { ok: false, error: 'Der Name darf nicht leer sein' };
  const before = await adminTargetAccount(target);
  const oldName = before ? before.display_name : '';
  const r = await backend.adminUpdateAccount(target, { display_name: name });
  if (!r.ok) return { ok: false, missing: !!r.missing, error: r.error || 'Änderung abgelehnt' };
  await backend.logAdminAction('b', 'user_name_change', target, 'Anzeigename: „' + oldName + '" → „' + name + '"').catch(() => {});
  diagLog('ADMIN', 'Anzeigename von ' + target + ' geändert: „' + oldName + '" → „' + name + '"');
  return { ok: true };
});

ipcMain.handle('backend:adminSetRank', async (_e, args) => {
  const n = needAdmin(); if (n) return n;
  const target = String((args && args.target) || '');
  const label = String((args && args.label) || '').trim().slice(0, 40);
  if (!ACCOUNT_IDS.includes(target)) return { ok: false, error: 'Unbekanntes Konto' };
  if (target === 'b') return { ok: false, error: 'Der Admin-Rang von Konto b ist geschützt' };
  const before = await adminTargetAccount(target);
  const oldLabel = before ? (before.rank_label || '') : '';
  const r = await backend.adminUpdateAccount(target, { rank_label: label || null });
  if (!r.ok) return { ok: false, missing: !!r.missing, error: r.error || 'Änderung abgelehnt' };
  await backend.logAdminAction('b', 'user_rank_change', target, 'Rang: „' + (oldLabel || 'Member') + '" → „' + (label || 'Member') + '"').catch(() => {});
  diagLog('ADMIN', 'Rang von ' + target + ' geändert: „' + (oldLabel || 'Member') + '" → „' + (label || 'Member') + '"');
  return { ok: true };
});

ipcMain.handle('backend:adminSetStatus', async (_e, args) => {
  const n = needAdmin(); if (n) return n;
  const target = String((args && args.target) || '');
  const status = String((args && args.status) || '');
  if (!ACCOUNT_IDS.includes(target)) return { ok: false, error: 'Unbekanntes Konto' };
  if (!['online', 'away', 'busy', 'invisible'].includes(status)) return { ok: false, error: 'Unbekannter Status' };
  const pr = await backend.listPresence();
  const oldRow = pr.ok ? (pr.data || []).find(p => p.account_id === target) : null;
  const oldStatus = oldRow ? oldRow.manual_status : '';
  const r = await backend.adminSetPresence(target, status);
  if (!r.ok) return { ok: false, missing: !!r.missing, error: r.error || 'Änderung abgelehnt' };
  await backend.logAdminAction('b', 'user_status_change', target, 'Status: ' + (oldStatus || '?') + ' → ' + status).catch(() => {});
  diagLog('ADMIN', 'Status von ' + target + ' gesetzt: ' + (oldStatus || '?') + ' → ' + status);
  return { ok: true };
});

/* 1.16.0: Oeffentliche Profil-Gestaltung lesen (jedes angemeldete
   Konto) und schreiben (nur die EIGENE Zeile – das Ziel wird hier
   erzwungen, nicht aus den Argumenten uebernommen). */
ipcMain.handle('backend:getPublicProfile', async (_e, args) => {
  const n = needLogin(); if (n) return n;
  const target = String((args && args.target) || '');
  if (!ACCOUNT_IDS.includes(target)) return { ok: false, error: 'Unbekanntes Konto' };
  const r = await backend.getPublicProfile(target);
  if (!r.ok) return { ok: false, missing: !!r.missing, error: r.error || 'Abruf fehlgeschlagen' };
  return { ok: true, data: r.data };
});

ipcMain.handle('backend:setPublicProfile', async (_e, args) => {
  const n = needLogin(); if (n) return n;
  const fx = (args && typeof args.fx === 'object' && args.fx) ? args.fx : {};
  const r = await backend.setPublicProfile(currentAccountId, fx);
  if (!r.ok) return { ok: false, missing: !!r.missing, error: r.error || 'Speichern fehlgeschlagen' };
  return { ok: true };
});

ipcMain.handle('backend:logout', async () => {
  if (currentAccountId) {
    await backend.upsertPresence(currentAccountId, { last_seen_at: new Date(Date.now() - 10 * 60 * 1000).toISOString() }).catch(() => {});
  }
  await backend.signOut();
  currentAccountId = null;
  sessionRemember = false;
  saveSessionToDisk();
  return { ok: true };
});

ipcMain.handle('backend:pull', async () => {
  const n = needLogin(); if (n) return n;
  const t0 = Date.now();
  diagLog('PULL', 'Pull (voll) gestartet');
  try {
    const out = await buildPull(false);
    diagLog('PULL', 'Pull (voll) beendet: ' + (out && out.ok ? 'ok' : 'FEHLER – ' + diagErrorText(out)) + ' (' + (Date.now() - t0) + ' ms)');
    return out;
  } catch (e) {
    diagLog('PULL', 'Pull (voll) AUSNAHME nach ' + (Date.now() - t0) + ' ms – ' + (e && e.message ? e.message : e));
    return { ok: false, offline: true, error: 'Server nicht erreichbar' };
  }
});

ipcMain.handle('backend:pullChats', async () => {
  const n = needLogin(); if (n) return n;
  const t0 = Date.now();
  diagLog('PULL', 'Pull (leicht, nur Chats) gestartet');
  try {
    const out = await buildPull(true);
    diagLog('PULL', 'Pull (leicht) beendet: ' + (out && out.ok ? 'ok' : 'FEHLER – ' + diagErrorText(out)) + ' (' + (Date.now() - t0) + ' ms)');
    return out;
  } catch (e) {
    diagLog('PULL', 'Pull (leicht) AUSNAHME nach ' + (Date.now() - t0) + ' ms – ' + (e && e.message ? e.message : e));
    return { ok: false, offline: true, error: 'Server nicht erreichbar' };
  }
});

ipcMain.handle('backend:heartbeat', async () => {
  const n = needLogin(); if (n) return n;
  const dev = deviceIdentity();
  const nowIso = new Date().toISOString();
  const p = await backend.upsertPresence(currentAccountId, { last_seen_at: nowIso });
  if (!p.ok) return { ok: false, offline: !!p.offline, error: p.error };
  await backend.upsertDevice({
    account_id: currentAccountId, device_key: dev.deviceKey,
    device_name: dev.deviceName, platform: 'windows', last_seen_at: nowIso
  });
  const mine = await backend.listDevices(currentAccountId);
  let kicked = false;
  if (mine.ok) {
    const row = (mine.data || []).find(d => d.device_key === dev.deviceKey);
    kicked = !row || !!row.revoked;
  }
  return { ok: true, kicked };
});

ipcMain.handle('backend:setPresence', async (_e, args) => {
  const n = needLogin(); if (n) return n;
  const raw = args && args.status;
  /* „Offline gehen" (Abmelden / App wird geschlossen): Das Presence-Enum
     kennt keinen Wert 'offline' – stattdessen wird last_seen_at alt
     gesetzt. Die Anzeige der anderen fällt damit sofort auf „Offline ·
     Zuletzt online …" (Frische-Fenster in statusOf: 70 s), der gewählte
     Dauer-Status (manual_status) bleibt unberührt. Bis 1.1.2 wurde ein
     'offline'-Aufruf hier still auf 'online' umgebogen – gefixt. */
  if (raw === 'offline') {
    const r = await backend.upsertPresence(currentAccountId, {
      last_seen_at: new Date(Date.now() - 10 * 60 * 1000).toISOString()
    });
    diagLog('PRESENCE', 'Auf Offline gesetzt (last_seen zurückdatiert): ' + (r.ok ? 'ok' : 'FEHLER – ' + diagErrorText(r)));
    return r.ok ? { ok: true, status: 'offline' } : { ok: false, offline: !!r.offline, error: r.error };
  }
  const status = ['online', 'away', 'busy', 'invisible'].includes(raw) ? raw : 'online';
  const r = await backend.upsertPresence(currentAccountId, {
    manual_status: status, last_seen_at: new Date().toISOString()
  });
  diagLog('PRESENCE', 'Status gesetzt: ' + status + ' – ' + (r.ok ? 'serverseitig gespeichert' : 'FEHLER – ' + diagErrorText(r)));
  return r.ok ? { ok: true, status } : { ok: false, offline: !!r.offline, error: r.error };
});

ipcMain.handle('backend:setTyping', async (_e, args) => {
  const n = needLogin(); if (n) return n;
  const partner = args && args.partner ? String(args.partner) : null;
  if (partner && !ACCOUNT_IDS.includes(partner)) return { ok: false, error: 'Unbekanntes Konto' };
  const r = await backend.setTyping(currentAccountId, partner);
  return r.ok ? { ok: true } : { ok: false, offline: !!r.offline, error: r.error };
});

ipcMain.handle('backend:pushSettings', async (_e, args) => {
  const n = needLogin(); if (n) return n;
  const r = await backend.upsertSettings(currentAccountId, (args && args.settings) || {});
  return r.ok ? { ok: true } : { ok: false, offline: !!r.offline, error: r.error };
});

ipcMain.handle('backend:updateProfile', async (_e, args) => {
  const n = needLogin(); if (n) return n;
  const patch = {};
  if (args && typeof args.displayName === 'string') patch.display_name = args.displayName;
  const r = await backend.updateMyAccount(patch);
  return r.ok ? { ok: true } : { ok: false, offline: !!r.offline, error: r.error };
});

ipcMain.handle('backend:changePassword', async (_e, args) => {
  const n = needLogin(); if (n) return n;
  const r = await backend.updatePassword((args && args.newPassword) || '');
  return r.ok ? { ok: true } : { ok: false, error: r.error || 'Passwort konnte nicht geändert werden' };
});

ipcMain.handle('backend:sendMessage', async (_e, args) => {
  const n = needLogin(); if (n) return n;
  // Punkt 15 (1.11.0): Der Sende-Pfad steht im Diagnose-Log (Schritt,
  // Dauer, Ergebnis – KEINE Nachrichteninhalte), damit ein haengender
  // Versand kuenftig sofort sichtbar ist statt still zu versanden.
  if (!args.chatId) diagLog('CHAT', 'sendMessage OHNE chatId aufgerufen – Nachricht kann nicht raus (chatIds-Abgleich fehlt?)');
  const r = await loggedStep('Chat: insertMessage', backend.insertMessage({
    chat_id: args.chatId,
    sender_account_id: currentAccountId,
    body: String(args.body || '').slice(0, 4000),
    client_message_id: args.clientId || null
  }));
  if (!r.ok) return { ok: false, offline: !!r.offline, error: r.error };
  return { ok: true, message: Array.isArray(r.data) ? r.data[0] : r.data };
});

ipcMain.handle('backend:markRead', async (_e, args) => {
  const n = needLogin(); if (n) return n;
  const r = await backend.markRead(args.chatId, currentAccountId);
  return r.ok ? { ok: true } : { ok: false, error: r.error };
});

ipcMain.handle('backend:sendSuggestionText', async (_e, args) => {
  const n = needLogin(); if (n) return n;
  // Versand wird im Diagnose-Log vermerkt (1.1.2): So ist nachvollziehbar,
  // ob ein Vorschlag den Server erreicht hat oder vorgemerkt bleiben muss.
  const r = await loggedStep('Vorschlag senden (Text)', backend.insertSuggestion({
    sender_account_id: currentAccountId, kind: 'text',
    body: String((args && args.body) || '').slice(0, 4000)
  }));
  if (!r.ok) diagLog('VORSCHLAG', 'Text-Vorschlag NICHT zugestellt – bleibt in der Sende-Warteschlange: ' + diagErrorText(r));
  return r.ok ? { ok: true } : { ok: false, offline: !!r.offline, error: r.error };
});

ipcMain.handle('backend:sendSuggestionVoice', async (_e, args) => {
  const n = needLogin(); if (n) return n;
  const fileName = crypto.randomUUID() + '.webm';
  const storagePath = currentAccountId + '/' + fileName;
  const up = await loggedStep('Vorschlag senden (Sprach-Upload)', backend.storageUpload('voice-notes', storagePath, (args && args.base64) || '', 'audio/webm'));
  if (!up.ok) { diagLog('VORSCHLAG', 'Sprach-Vorschlag NICHT zugestellt (Upload) – bleibt in der Sende-Warteschlange: ' + diagErrorText(up)); return { ok: false, offline: !!up.offline, error: up.error }; }
  const r = await loggedStep('Vorschlag senden (Sprachnotiz)', backend.insertSuggestion({
    sender_account_id: currentAccountId, kind: 'voice',
    audio_path: storagePath,
    audio_duration_seconds: Math.max(0, Math.round((args && args.duration) || 0))
  }));
  if (!r.ok) diagLog('VORSCHLAG', 'Sprach-Vorschlag NICHT zugestellt – bleibt in der Sende-Warteschlange: ' + diagErrorText(r));
  return r.ok ? { ok: true } : { ok: false, offline: !!r.offline, error: r.error };
});

/* ---------------- Support-Anfragen & Fehler-Berichte (1.1.2) ---------
   Zustellung laeuft VOLLAUTOMATISCH mit einem Knopfdruck: Der Client
   laedt Anhaenge (Logdatei) selbst in den privaten Bucket
   "support-files" und legt den Eintrag kind='support' in der Tabelle
   "suggestions" an. Biel sieht ihn im Administrator-Bereich und oeffnet
   die Logdatei dort per signierter URL. KEIN Mailprogramm, KEIN
   manuelles Anhaengen. (Ein echter automatischer E-Mail-Versand an
   Biel wird spaeter separat ueber einen Mail-Dienst am Server
   eingerichtet – nicht Teil dieser Version.)
   Server-Voraussetzung: Migration support-schema.sql. Solange sie
   fehlt, lehnt der Server ab und die App merkt die Nachricht lokal
   vor (Warteschlange) – das wird hier ehrlich zurueckgemeldet. */

/* 2.0.0: Gast-Support vom Anmelde-Fenster. KEIN Login noetig – der
   Main-Prozess ruft die Edge Function „guest-support" mit dem
   oeffentlichen anon-Key (KEIN Service-Key im Client). Die Function
   validiert + bremst Spam und legt das Ticket serverseitig an. Ist
   sie noch nicht eingerichtet (404), meldet die App ehrlich
   { ok:false, notSetup:true } zurueck – kein falscher Erfolg. */
ipcMain.handle('backend:guestSupport', async (_e, args) => {
  const a = args || {};
  const payload = {
    email: String(a.email || '').slice(0, 200),
    name: String(a.name || '').slice(0, 80),
    category: String(a.category || 'allgemein').slice(0, 30),
    message: String(a.message || '').slice(0, 2000)
  };
  if (!backendCfg.url || !backendCfg.anonKey) return { ok: false, error: 'Server-Konfiguration fehlt auf diesem Gerät.' };
  try {
    const ctl = new AbortController();
    const to = setTimeout(() => ctl.abort(), 12000);
    const res = await fetch(backendCfg.url + '/functions/v1/guest-support', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', apikey: backendCfg.anonKey, Authorization: 'Bearer ' + backendCfg.anonKey },
      body: JSON.stringify(payload),
      signal: ctl.signal
    });
    clearTimeout(to);
    if (res.status === 404) return { ok: false, notSetup: true };
    let data = null;
    try { data = await res.json(); } catch (e) {}
    if (res.ok && data && data.ok) { diagLog('GAST-SUPPORT', 'Gast-Ticket zugestellt (Kategorie ' + payload.category + ')'); return { ok: true }; }
    if (res.status === 429) return { ok: false, error: 'Zu viele Tickets in kurzer Zeit – bitte später erneut versuchen.' };
    diagLog('GAST-SUPPORT', 'Gast-Ticket NICHT zugestellt: ' + ((data && data.error) || ('HTTP ' + res.status)));
    return { ok: false, error: (data && data.error) || ('Server-Antwort ' + res.status) };
  } catch (e) {
    diagLog('GAST-SUPPORT', 'Gast-Ticket NICHT zugestellt (Server nicht erreichbar)');
    return { ok: false, offline: true, error: 'Server nicht erreichbar – bitte Verbindung prüfen und später erneut versuchen.' };
  }
});

ipcMain.handle('backend:sendSupportText', async (_e, args) => {
  const n = needLogin(); if (n) return n;
  const r = await loggedStep('Support senden (Text)', backend.insertSupport({
    sender_account_id: currentAccountId, kind: 'support',
    subject: String((args && args.subject) || '').slice(0, 200) || null,
    body: String((args && args.body) || '').slice(0, 4000)
  }));
  if (!r.ok) diagLog('SUPPORT', 'Support-Nachricht NICHT zugestellt – bleibt in der Warteschlange: ' + diagErrorText(r));
  return r.ok ? { ok: true } : { ok: false, offline: !!r.offline, error: r.error };
});

ipcMain.handle('backend:sendSupportVoice', async (_e, args) => {
  const n = needLogin(); if (n) return n;
  const fileName = crypto.randomUUID() + '.webm';
  const storagePath = currentAccountId + '/' + fileName;
  const up = await loggedStep('Support senden (Sprach-Upload)', backend.storageUpload('voice-notes', storagePath, (args && args.base64) || '', 'audio/webm'));
  if (!up.ok) { diagLog('SUPPORT', 'Support-Sprachnotiz NICHT zugestellt (Upload) – bleibt in der Warteschlange: ' + diagErrorText(up)); return { ok: false, offline: !!up.offline, error: up.error }; }
  const r = await loggedStep('Support senden (Sprachnotiz)', backend.insertSupport({
    sender_account_id: currentAccountId, kind: 'support',
    subject: String((args && args.subject) || '').slice(0, 200) || null,
    audio_path: storagePath,
    audio_duration_seconds: Math.max(0, Math.round((args && args.duration) || 0))
  }));
  if (!r.ok) diagLog('SUPPORT', 'Support-Sprachnotiz NICHT zugestellt – bleibt in der Warteschlange: ' + diagErrorText(r));
  return r.ok ? { ok: true } : { ok: false, offline: !!r.offline, error: r.error };
});

/* Fehler-Bericht: EIN Knopfdruck genuegt. Der Main-Prozess liest die
   Logdatei selbst (oder nimmt den von der Oberfläche vorgemerkten
   Log-Ausschnitt aus der Warteschlange), laedt sie als Datei in den
   Bucket "support-files" und legt den Support-Eintrag mit Anhang-
   Pfad an. Klappt der Upload nicht (z. B. Migration fehlt), kommt
   der Log-Ausschnitt gekuerzt direkt in den Nachrichtentext – und
   wenn auch der Eintrag scheitert, meldet die App ehrlich
   { ok:false } und die Nachricht bleibt in der Warteschlange. */
ipcMain.handle('backend:sendSupportReport', async (_e, args) => {
  const n = needLogin(); if (n) return n;
  const subject = String((args && args.subject) || '🐞 Fehler-Bericht').slice(0, 200);
  const userText = String((args && args.body) || '').slice(0, 1200);
  let logText = String((args && args.logText) || '');
  if (!logText) {
    try {
      const raw = fs.existsSync(LOG_FILE) ? fs.readFileSync(LOG_FILE, 'utf8') : '';
      logText = raw.split(/\r?\n/).slice(-500).join('\n');
    } catch (e) { logText = ''; }
  }
  diagLog('SUPPORT', 'Fehler-Bericht wird gesendet: Betreff „' + subject + '", Log-Ausschnitt ' + logText.length + ' Zeichen');
  let attachmentPath = null;
  if (logText) {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const p = currentAccountId + '/log-' + stamp + '.txt';
    const b64 = Buffer.from(logText, 'utf8').toString('base64');
    const up = await loggedStep('Fehler-Bericht: Log-Upload', backend.storageUpload('support-files', p, b64, 'text/plain'));
    if (up.ok) attachmentPath = p;
    else diagLog('SUPPORT', 'Log-Upload fehlgeschlagen – Log kommt gekürzt in den Text: ' + diagErrorText(up));
  }
  let body = userText;
  if (!attachmentPath && logText) {
    const tail = logText.slice(-2600);
    body = (body ? body + '\n\n' : '') + '--- Log-Ausschnitt (letzte Zeilen, gekürzt) ---\n' + tail;
  }
  body = body.slice(0, 4000) || 'Fehler-Bericht ohne Beschreibung.';
  const r = await loggedStep('Fehler-Bericht: Eintrag anlegen', backend.insertSupport({
    sender_account_id: currentAccountId, kind: 'support',
    subject, body, attachment_path: attachmentPath
  }));
  if (!r.ok) {
    diagLog('SUPPORT', 'Fehler-Bericht NICHT zugestellt – bleibt in der Warteschlange: ' + diagErrorText(r));
    return { ok: false, offline: !!r.offline, error: r.error };
  }
  diagLog('SUPPORT', 'Fehler-Bericht zugestellt' + (attachmentPath ? ' (Logdatei: ' + attachmentPath + ')' : ' (Log im Text)'));
  return { ok: true, attachment: !!attachmentPath };
});

ipcMain.handle('backend:uploadAvatar', async (_e, args) => {
  const n = needLogin(); if (n) return n;
  const ext = ['png', 'jpg', 'webp'].includes(args && args.ext) ? args.ext : 'png';
  const mime = ext === 'jpg' ? 'image/jpeg' : (ext === 'webp' ? 'image/webp' : 'image/png');
  const storagePath = currentAccountId + '/avatar.' + ext;
  const up = await backend.storageUpload('avatars', storagePath, (args && args.base64) || '', mime);
  if (!up.ok) return { ok: false, offline: !!up.offline, error: up.error };
  const upd = await backend.updateMyAccount({ avatar_path: storagePath });
  if (!upd.ok) return { ok: false, error: upd.error };
  const u = await backend.storageSignedUrl('avatars', storagePath, 604800);
  return { ok: true, url: u.ok ? u.data.url : '', path: storagePath };
});

ipcMain.handle('backend:listDevices', async () => {
  const n = needLogin(); if (n) return n;
  const r = await backend.listDevices(currentAccountId);
  if (!r.ok) return { ok: false, offline: !!r.offline, error: r.error };
  const dev = deviceIdentity();
  return {
    ok: true,
    devices: (r.data || []).map(d => Object.assign({}, d, { isThisDevice: d.device_key === dev.deviceKey })),
    deviceName: dev.deviceName
  };
});

ipcMain.handle('backend:removeDevice', async (_e, args) => {
  const n = needLogin(); if (n) return n;
  const r = await backend.deleteDevice(args && args.id);
  return r.ok ? { ok: true } : { ok: false, error: r.error };
});

ipcMain.handle('backend:setPin', async (_e, args) => {
  const n = needLogin(); if (n) return n;
  const r = await backend.upsertMySecurity(currentAccountId, {
    pin_hash: (args && args.pinHash) || null,
    pin_salt: (args && args.pinSalt) || null,
    pin_enabled: !!(args && args.enabled)
  });
  return r.ok ? { ok: true } : { ok: false, offline: !!r.offline, error: r.error };
});

ipcMain.handle('backend:deleteMyPin', async () => {
  const n = needLogin(); if (n) return n;
  const r = await backend.deleteSecurity(currentAccountId);
  return r.ok ? { ok: true } : { ok: false, error: r.error };
});

/* ---------------- IPC: Admin (nur Konto b) ---------------- */

let adminWindow = null;
ipcMain.handle('backend:openAdmin', async () => {
  const n = needAdmin(); if (n) return n;
  if (adminWindow && !adminWindow.isDestroyed()) { adminWindow.focus(); return { ok: true }; }
  adminWindow = new BrowserWindow({
    width: 1020,
    height: 740,
    minWidth: 860,
    minHeight: 600,
    backgroundColor: '#16181a',
    autoHideMenuBar: true,
    frame: false, /* 1.25.0: gleiche Glas-Titelleiste wie überall */
    icon: appIcon(),
    title: 'BCF-Home · Admin Panel',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false
    }
  });
  attachDiag(adminWindow, 'Admin-Fenster');
  adminWindow.loadFile(path.join(__dirname, 'app', 'admin.html'));
  adminWindow.on('closed', () => { adminWindow = null; });
  return { ok: true };
});

ipcMain.handle('backend:adminData', async () => {
  const n = needAdmin(); if (n) return n;
  const [accounts, presence, devices, settingsRows, suggestions, actions, mainProjectsR, appInfoR, broadcastsR] = await Promise.all([
    backend.listAccounts(), backend.listPresence(), backend.listDevices(null),
    backend.rest('/account_settings?select=account_id,version,updated_at'),
    backend.listSuggestions(), backend.listAdminActions(100),
    backend.listMainProjects(), backend.getAppInfo(), backend.listBroadcasts()
  ]);
  const suggData = suggestions.ok ? suggestions.data : [];
  for (const s of suggData) {
    if ((s.kind === 'voice' || s.kind === 'support') && s.audio_path) {
      const u = await backend.storageSignedUrl('voice-notes', s.audio_path, 604800);
      if (u.ok && u.data.url) s.audio_url = u.data.url;
    }
    if (s.attachment_path) {
      const u = await backend.storageSignedUrl('support-files', s.attachment_path, 604800);
      if (u.ok && u.data.url) s.attachment_url = u.data.url;
    }
  }
  /* 1.22.0: Antwort-Meta fuer die Support-Tickets (Anzahl, letzte
     Aktivitaet, letzter Autor) – Karten-Anzeige im Ticket-Bereich
     (Eingang). Fehlt die Tabelle support_replies noch
     (support-tickets-schema.sql nicht gelaufen), bleibt die Meta
     ehrlich leer, statt adminData scheitern zu lassen. */
  const ticketMeta = {};
  const supportIds = suggData.filter(s => s.kind === 'support').map(s => s.id);
  if (supportIds.length) {
    const mr = await backend.listRepliesMeta(supportIds);
    if (mr.ok && Array.isArray(mr.data)) {
      for (const row of mr.data) {
        const m = ticketMeta[row.ticket_id] || (ticketMeta[row.ticket_id] = { count: 0, lastAt: null, lastBy: null });
        if (!row.is_status) { m.count++; m.lastBy = row.author_account_id; }
        if (!m.lastAt || row.created_at > m.lastAt) m.lastAt = row.created_at;
      }
    }
  }
  /* 2.0.0: Gast-Tickets vom Anmelde-Fenster in denselben Eingang
     mischen (eigene Tabelle guest_support_tickets, Lese-Policy nur
     Admin). Fehlt die Tabelle noch, bleibt der Eingang ehrlich ohne
     Gast-Tickets. Als guest markiert: kein Verlauf/keine Aktionen im
     Ticket-System – Antwort laeuft per E-Mail (Adresse an der Zeile). */
  const gt = await loggedStep('AdminData: listGuestTickets', backend.rest('/guest_support_tickets?select=id,email,name,category,subject,body,state,created_at&order=created_at.desc&limit=100'));
  if (gt.ok && Array.isArray(gt.data)) {
    for (const g of gt.data) {
      suggData.push({
        id: 'gast-' + g.id, sender_account_id: 'gast', kind: 'support',
        category: g.category || 'allgemein',
        subject: g.subject || null, body: g.body || '',
        state: g.state || 'new', created_at: g.created_at,
        guest: true, guest_email: g.email || '', guest_name: g.name || '', guest_category: g.category || 'allgemein'
      });
    }
  }
  return {
    ok: true,
    accounts: accounts.ok ? accounts.data : [],
    presence: presence.ok ? presence.data : [],
    devices: devices.ok ? devices.data : [],
    settingsMeta: settingsRows.ok ? settingsRows.data : [],
    suggestions: suggData,
    ticketMeta,
    actions: actions.ok ? actions.data : [],
    mainProjects: mainProjectsR.ok ? mainProjectsR.data : null,
    appInfo: appInfoR.ok && appInfoR.data ? appInfoR.data.data : null,
    broadcasts: broadcastsR.ok ? broadcastsR.data : null
  };
});

ipcMain.handle('backend:adminSendBroadcast', async (_e, args) => {
  const n = needAdmin(); if (n) return n;
  const body = String((args && args.body) || '').trim().slice(0, 1000);
  if (!body) return { ok: false, error: 'Leere Nachricht' };
  const r = await backend.insertBroadcast(body);
  if (r.ok) await backend.logAdminAction(currentAccountId, 'broadcast_send', null, 'Rundnachricht an alle: „' + body.slice(0, 80) + '"').catch(() => {});
  return r.ok ? { ok: true, data: r.data } : { ok: false, error: r.error };
});

/* Rundnachricht loeschen (1.9.0, Admin-Wunsch): serverseitig echt –
   die Zeile wird geloescht, der naechste Pull liefert sie an kein
   Konto mehr aus, also poppt sie auch bei den ersten drei Starts
   nicht mehr auf. RLS (broadcasts_delete_admin) laesst nur den
   Admin loeschen; needAdmin ist die zweite Schranke in der App. */
ipcMain.handle('backend:adminDeleteBroadcast', async (_e, args) => {
  const n = needAdmin(); if (n) return n;
  const id = String((args && args.id) || '');
  if (!id) return { ok: false, error: 'Keine Nachricht gewählt' };
  const r = await backend.deleteBroadcast(id);
  if (!r.ok) return { ok: false, error: r.error || 'Löschen fehlgeschlagen' };
  await backend.logAdminAction(currentAccountId, 'broadcast_delete', null, 'Rundnachricht gelöscht (ID ' + id.slice(0, 8) + '…)').catch(() => {});
  diagLog('ADMIN', 'Rundnachricht geloescht: ' + id);
  return { ok: true };
});

/* App-Info-Texte sauber begrenzen (Whitelist der Anzeige-Felder).
   version_label ist reiner Anzeigetext – der Updater liest ihn nie. */
function sanitizeAppInfo(data) {
  /* 1.21.3: coming_soon steht jetzt mit in der Whitelist – es fehlte
     bisher, dadurch wurde die „Was kommt"-Liste beim Speichern der
     App-Infos serverseitig still verworfen (lokal sah es gespeichert
     aus, nach dem Neuladen vom Server war sie wieder auf Standard). */
  if (!data || typeof data !== 'object') return null;
  const str = (v, max) => String(v == null ? '' : v).slice(0, max);
  return {
    title: str(data.title, 120),
    tagline: str(data.tagline, 160),
    subtitle: str(data.subtitle, 240),
    creator: str(data.creator, 60),
    audience: str(data.audience, 80),
    app_name: str(data.app_name, 60),
    version_label: str(data.version_label, 24),
    first_version: str(data.first_version, 24),
    created_label: str(data.created_label, 60),
    design_label: str(data.design_label, 80),
    coming_soon: str(data.coming_soon, 600),
    /* 2.1.0: Spotify-Freigabe-Liste (Admin-Einstellung, Biels Slot-
       Regel) – nur gültige Konto-IDs überleben, Rest wird ehrlich
       verworfen. Standard (leer) heißt: b,c,f,edin. */
    spotify_slots: String(data.spotify_slots == null ? '' : data.spotify_slots)
      .split(',').map((s) => s.trim().toLowerCase()).filter((id) => ACCOUNT_IDS.includes(id)).join(','),
    without_text: str(data.without_text, 1200),
    footer_text: str(data.footer_text, 240)
  };
}

ipcMain.handle('backend:adminSaveAppInfo', async (_e, args) => {
  const n = needAdmin(); if (n) return n;
  const data = sanitizeAppInfo(args && args.data);
  if (!data) return { ok: false, error: 'Ungültige Info-Daten' };
  const r = await backend.upsertAppInfo(data);
  if (r.ok) await backend.logAdminAction(currentAccountId, 'app_info_save', null, 'App-Infos bearbeitet (gelten für alle Konten)').catch(() => {});
  return r.ok ? { ok: true } : { ok: false, error: r.error };
});

/* Hauptprojekt-Daten sauber begrenzen (Whitelist). Die eigentliche
   Schreib-Sperre erzwingt der Server per RLS (nur Admin) – hier geht
   es nur um saubere Daten. */
function sanitizeMainProject(row) {
  if (!row || typeof row !== 'object') return null;
  const id = String(row.id || '');
  if (!/^[a-zA-Z0-9_-]{1,60}$/.test(id)) return null;
  const str = (v, max) => String(v == null ? '' : v).slice(0, max);
  const history = Array.isArray(row.history)
    ? row.history.slice(0, 60).map(h => [str(Array.isArray(h) ? h[0] : '', 20), str(Array.isArray(h) ? h[1] : '', 300)])
    : [];
  return {
    id,
    name: str(row.name, 120) || 'Projekt',
    folder: str(row.folder, 60) || 'Sonstiges',
    status: str(row.status, 40) || 'in Arbeit',
    partner: str(row.partner, 60),
    feature: str(row.feature, 400),
    history,
    sort: Number.isFinite(+row.sort) ? +row.sort : 0,
    created_by: 'b'
  };
}

ipcMain.handle('backend:adminUpsertMainProject', async (_e, args) => {
  const n = needAdmin(); if (n) return n;
  const row = sanitizeMainProject(args && args.row);
  if (!row) return { ok: false, error: 'Ungültige Projekt-Daten' };
  const r = await backend.upsertMainProject(row);
  if (r.ok) await backend.logAdminAction(currentAccountId, 'main_project_save', null, 'Hauptprojekt „' + row.name + '" gespeichert').catch(() => {});
  return r.ok ? { ok: true, data: r.data } : { ok: false, error: r.error };
});

ipcMain.handle('backend:adminDeleteMainProject', async (_e, args) => {
  const n = needAdmin(); if (n) return n;
  const id = String((args && args.id) || '');
  if (!/^[a-zA-Z0-9_-]{1,60}$/.test(id)) return { ok: false, error: 'Ungültige Projekt-ID' };
  const r = await backend.deleteMainProject(id);
  if (r.ok) await backend.logAdminAction(currentAccountId, 'main_project_delete', null, 'Hauptprojekt ' + id + ' gelöscht').catch(() => {});
  return r.ok ? { ok: true } : { ok: false, error: r.error };
});

/* 1.21.3 (Biel, Sicherheits-Regel): SICHERER Passwort-Reset NUR ueber
   ein „Passwort Hilfe"-Ticket des betroffenen Nutzers. Der Admin
   loest den Reset nur aus – er sieht/setzt NIEMALS ein Passwort
   (die alte Strecke adminResetPassword, bei der der Admin ein
   Passwort eintippte, ist entfernt; die Server-Funktion
   admin_trigger_password_reset nimmt die Konto-ID AUS dem Ticket,
   ein freies Ziel gibt es nicht – ohne offenes Passwort-Hilfe-Ticket
   desselben Kontos verweigert der Server. Das Konto bekommt
   serverseitig ein Zufalls-Passwort, das niemand kennt, alle
   Sitzungen werden widerrufen, und der Nutzer vergibt an seiner
   Anmeldung SELBST ein neues (siehe pwResetStatus/pwResetComplete).
   Server-Voraussetzung: passwort-reset-sicher-schema.sql. */
ipcMain.handle('backend:adminTriggerPasswordReset', async (_e, args) => {
  const n = needAdmin(); if (n) return n;
  const ticketId = String((args && args.ticketId) || '');
  if (!ticketId) return { ok: false, error: 'Kein Ticket angegeben' };
  const r = await backend.rpc('admin_trigger_password_reset', { ticket_id: ticketId });
  if (!r.ok) {
    const fehl = /admin_trigger_password_reset|PGRST202|Could not find the function/i.test(String(r.error || '')) ? 'Dafür muss zuerst die Datei passwort-reset-sicher-schema.sql im Supabase-Dashboard ausgeführt werden.' : r.error;
    return { ok: false, error: fehl };
  }
  // Die RPC gibt die Konto-ID DES TICKETS zurueck (kein Geheimnis) –
  // nur damit wird die Admin-Aktion protokolliert.
  const target = (typeof r.data === 'string' && r.data) ? r.data : null;
  await backend.logAdminAction(currentAccountId, 'password_reset_trigger', target, 'Passwort-Reset über Support-Ticket ausgelöst – Nutzer vergibt neues Passwort selbst').catch(() => {});
  return { ok: true, target };
});

/* Anmelde-Bildschirm (noch NICHT angemeldet): Laeuft fuer dieses
   Konto ein ausgeloester Passwort-Reset? Antwortet nur Ja/Nein –
   keine weiteren Daten. Fehler (z. B. Schema fehlt) = „kein Reset",
   damit die normale Anmeldung nie blockiert wird. */
ipcMain.handle('backend:pwResetStatus', async (_e, args) => {
  const username = String((args && args.username) || '').trim().toLowerCase();
  if (!username) return { ok: false, pending: false };
  const r = await backend.rpc('password_reset_pending', { p_username: username });
  if (!r.ok) return { ok: false, pending: false };
  return { ok: true, pending: r.data === true };
});

/* Der Nutzer vergibt an der Anmeldung SELBST sein neues Passwort
   (nur moeglich, solange der Server einen offenen Reset fuer das
   Konto fuehrt – Marker + 72-Stunden-Fenster, Einmal-Gebrauch).
   Das Passwort laeuft nur durch diese Anfrage in die Server-Funktion
   (dort gehasht) und wird NIRGENDS protokolliert oder angezeigt. */
ipcMain.handle('backend:pwResetComplete', async (_e, args) => {
  const username = String((args && args.username) || '').trim().toLowerCase();
  const newPassword = String((args && args.newPassword) || '');
  if (!username) return { ok: false, error: 'Kein Konto angegeben' };
  if (newPassword.length < 6) return { ok: false, error: 'Passwort zu kurz (mind. 6 Zeichen)' };
  const r = await backend.rpc('complete_password_reset', { p_username: username, p_new_password: newPassword });
  if (!r.ok) {
    const fehl = /complete_password_reset|PGRST202|Could not find the function/i.test(String(r.error || '')) ? 'Der sichere Passwort-Reset ist auf dem Server noch nicht eingerichtet (passwort-reset-sicher-schema.sql fehlt).' : r.error;
    return { ok: false, error: fehl };
  }
  return { ok: true };
});

ipcMain.handle('backend:adminRevoke', async (_e, args) => {
  const n = needAdmin(); if (n) return n;
  const r = await backend.rpc('admin_revoke_devices', { target: args && args.target });
  if (r.ok) await backend.logAdminAction(currentAccountId, 'revoke_devices', args && args.target, 'Aus allen Logins geworfen').catch(() => {});
  return r.ok ? { ok: true } : { ok: false, error: r.error };
});

ipcMain.handle('backend:adminResetSettings', async (_e, args) => {
  const n = needAdmin(); if (n) return n;
  const r = await backend.rpc('admin_reset_settings', { target: args && args.target });
  if (r.ok) await backend.logAdminAction(currentAccountId, 'settings_reset', args && args.target, 'Einstellungen auf Standard zurückgesetzt').catch(() => {});
  return r.ok ? { ok: true } : { ok: false, error: r.error };
});

ipcMain.handle('backend:adminResetPin', async (_e, args) => {
  const n = needAdmin(); if (n) return n;
  const r = await backend.deleteSecurity(args && args.target);
  if (r.ok) await backend.logAdminAction(currentAccountId, 'pin_reset', args && args.target, 'PIN-Schutz gelöscht').catch(() => {});
  return r.ok ? { ok: true } : { ok: false, error: r.error };
});

ipcMain.handle('backend:setSuggestionState', async (_e, args) => {
  const n = needAdmin(); if (n) return n;
  const patch = { state: args && args.state };
  if (patch.state === 'read' || patch.state === 'done') patch.read_at = new Date().toISOString();
  const r = await backend.updateSuggestion(args && args.id, patch);
  if (r.ok) await backend.logAdminAction(currentAccountId, 'suggestion_state', null, 'Vorschlag auf „' + patch.state + '" gesetzt').catch(() => {});
  return r.ok ? { ok: true } : { ok: false, error: r.error };
});

/* ---------------- Support-TICKETS (ab 1.22.0) -------------------------
   Eigener Bereich „🎫 Support Tickets" in der App. Dieselbe Tabelle
   "suggestions" (kind='support') + Verlauf in "support_replies" –
   Admin Panel und Ticket-Bereich teilen sich EIN System.
   Server-Voraussetzung: support-tickets-schema.sql. Fehlt sie, melden
   die Handler ehrlich { missing:true } statt still zu scheitern.
   Datenschutz erzwingt der Server per RLS: Nutzer lesen nur eigene,
   nicht geschlossene Tickets; Status-Wechsel nur Admin (needAdmin
   hier + Update-Policy nur Admin auf dem Server). */
const TICKET_CATEGORIES = ['allgemein', 'passwort', 'problem', 'sonstiges'];
const TICKET_CAT_PREFIX = { passwort: '🔑 Passwort Hilfe', problem: '🐞 Problem', sonstiges: '💬 Sonstiges', allgemein: '' };
const TICKET_STATUS_TO_STATE = { offen: 'new', in_bearbeitung: 'read', beantwortet: 'read', geschlossen: 'done' };
const TICKET_STATUS_LABEL = { offen: 'Offen', in_bearbeitung: 'In Bearbeitung', beantwortet: 'Beantwortet', geschlossen: 'Geschlossen' };
function ticketSchemaMissing(err) {
  return /support_replies|ticket_status|ticket_pinned|ticket_no|category|PGRST204|schema cache|does not exist|Could not find/i.test(String((err && err.error) || err || ''));
}
const TICKET_SQL_HINT = 'Dafür muss zuerst die Datei support-tickets-schema.sql im Supabase-Dashboard ausgeführt werden.';

ipcMain.handle('backend:createTicket', async (_e, args) => {
  const n = needLogin(); if (n) return n;
  const category = TICKET_CATEGORIES.includes(args && args.category) ? args.category : 'allgemein';
  const rawSubject = String((args && args.subject) || '').trim().slice(0, 160);
  const body = String((args && args.body) || '').trim().slice(0, 4000);
  if (!body) return { ok: false, error: 'Bitte eine Nachricht schreiben.' };
  const prefix = TICKET_CAT_PREFIX[category] || '';
  const subject = (prefix ? (rawSubject ? prefix + ' – ' + rawSubject : prefix) : rawSubject).slice(0, 200) || null;
  /* Optionaler Screenshot-Anhang (Bild, max. 5 MB) – laeuft ueber die
     bestehende Anhang-Strecke: privater Bucket "support-files",
     eigener Ordner pro Konto (Server-Policies aus support-schema.sql
     + support-tickets-schema.sql). */
  let attachmentPath = null;
  const att = args && args.attachment;
  if (att && att.base64) {
    const ext = ['png', 'jpg', 'webp', 'gif'].includes(String(att.ext || '').toLowerCase()) ? String(att.ext).toLowerCase() : 'png';
    const b64 = String(att.base64);
    if (b64.length > 7000000) return { ok: false, error: 'Der Anhang ist zu groß (max. 5 MB).' };
    const mime = ext === 'jpg' ? 'image/jpeg' : ext === 'webp' ? 'image/webp' : ext === 'gif' ? 'image/gif' : 'image/png';
    const p = currentAccountId + '/' + crypto.randomUUID() + '.' + ext;
    const up = await loggedStep('Ticket: Anhang-Upload', backend.storageUpload('support-files', p, b64, mime));
    if (!up.ok) return { ok: false, offline: !!up.offline, error: 'Anhang-Upload fehlgeschlagen: ' + (up.error || 'Server-Fehler') };
    attachmentPath = p;
  }
  const r = await loggedStep('Ticket erstellen', backend.insertSupport({
    sender_account_id: currentAccountId, kind: 'support',
    subject, body, category, ticket_status: 'offen', state: 'new',
    attachment_path: attachmentPath
  }));
  if (!r.ok) {
    if (ticketSchemaMissing(r)) return { ok: false, missing: true, error: TICKET_SQL_HINT };
    diagLog('TICKETS', 'Ticket NICHT erstellt: ' + diagErrorText(r));
    return { ok: false, offline: !!r.offline, error: r.error };
  }
  return { ok: true };
});

/* Eigene Tickets des angemeldeten Kontos (RLS filtert serverseitig:
   nur eigene, geschlossene ausgeblendet). Anhang-/Audio-URLs werden
   wie bei adminData signiert mitgeliefert; dazu Antwort-Meta
   (Anzahl, letzte Aktivitaet, letzter Autor) fuer die Karten. */
ipcMain.handle('backend:myTickets', async () => {
  const n = needLogin(); if (n) return n;
  const r = await backend.listMyTickets(currentAccountId);
  if (!r.ok) {
    if (ticketSchemaMissing(r)) return { ok: false, missing: true, error: TICKET_SQL_HINT };
    return { ok: false, offline: !!r.offline, error: r.error };
  }
  const tickets = r.data || [];
  for (const t of tickets) {
    if (t.audio_path) {
      const u = await backend.storageSignedUrl('voice-notes', t.audio_path, 604800);
      if (u.ok && u.data.url) t.audio_url = u.data.url;
    }
    if (t.attachment_path) {
      const u = await backend.storageSignedUrl('support-files', t.attachment_path, 604800);
      if (u.ok && u.data.url) t.attachment_url = u.data.url;
    }
  }
  const meta = {};
  const mr = await backend.listRepliesMeta(tickets.map(t => t.id));
  if (mr.ok && Array.isArray(mr.data)) {
    for (const row of mr.data) {
      const m = meta[row.ticket_id] || (meta[row.ticket_id] = { count: 0, lastAt: null, lastBy: null });
      if (!row.is_status) { m.count++; m.lastBy = row.author_account_id; }
      if (!m.lastAt || row.created_at > m.lastAt) m.lastAt = row.created_at;
    }
  }
  return { ok: true, tickets, meta };
});

ipcMain.handle('backend:ticketReplies', async (_e, args) => {
  const n = needLogin(); if (n) return n;
  const ticketId = String((args && args.ticketId) || '');
  if (!ticketId) return { ok: false, error: 'Kein Ticket angegeben' };
  const r = await backend.listTicketReplies(ticketId);
  if (!r.ok) {
    if (ticketSchemaMissing(r)) return { ok: false, missing: true, error: TICKET_SQL_HINT };
    return { ok: false, offline: !!r.offline, error: r.error };
  }
  return { ok: true, replies: r.data || [] };
});

/* Antwort in einen Ticket-Verlauf schreiben. Wer schreiben darf
   (Eigentümer am offenen Ticket / Admin), erzwingt die Server-RLS;
   der Status folgt serverseitig per Trigger (Admin-Antwort ->
   „beantwortet", Nutzer-Antwort auf beantwortetes Ticket ->
   „in Bearbeitung"). */
ipcMain.handle('backend:ticketReply', async (_e, args) => {
  const n = needLogin(); if (n) return n;
  const ticketId = String((args && args.ticketId) || '');
  const body = String((args && args.body) || '').trim().slice(0, 4000);
  if (!ticketId) return { ok: false, error: 'Kein Ticket angegeben' };
  if (!body) return { ok: false, error: 'Bitte eine Nachricht schreiben.' };
  const r = await backend.insertTicketReply({
    ticket_id: ticketId, author_account_id: currentAccountId, body, is_status: false
  });
  if (!r.ok) {
    if (ticketSchemaMissing(r)) return { ok: false, missing: true, error: TICKET_SQL_HINT };
    return { ok: false, offline: !!r.offline, error: r.error };
  }
  return { ok: true, data: Array.isArray(r.data) ? r.data[0] : r.data };
});

/* Status eines Tickets setzen – NUR Admin (needAdmin + Server-RLS).
   Schreibt ticket_status + das alte state-Feld im Gleichschritt
   (der Server-Trigger haelt sie zusaetzlich synchron) und legt eine
   Status-Zeile in den Verlauf („Status: …"), damit der Wechsel fuer
   Nutzer + Admin im Verlauf nachvollziehbar ist. Schliessen
   (status='geschlossen' -> state='done') blendet das Ticket fuer
   den Nutzer per RLS aus; der Admin behaelt es inkl. Verlauf. */
ipcMain.handle('backend:adminSetTicketStatus', async (_e, args) => {
  const n = needAdmin(); if (n) return n;
  const ticketId = String((args && args.ticketId) || '');
  const status = String((args && args.status) || '');
  if (!ticketId || !(status in TICKET_STATUS_TO_STATE)) return { ok: false, error: 'Ungültiger Status' };
  const patch = { ticket_status: status, state: TICKET_STATUS_TO_STATE[status] };
  if (patch.state === 'read' || patch.state === 'done') patch.read_at = new Date().toISOString();
  const r = await backend.updateSuggestion(ticketId, patch);
  if (!r.ok) {
    if (ticketSchemaMissing(r)) return { ok: false, missing: true, error: TICKET_SQL_HINT };
    return { ok: false, error: r.error };
  }
  await backend.insertTicketReply({
    ticket_id: ticketId, author_account_id: currentAccountId,
    body: 'Status: ' + TICKET_STATUS_LABEL[status], is_status: true
  }).catch(() => {});
  await backend.logAdminAction(currentAccountId, 'ticket_status', null, 'Ticket auf „' + TICKET_STATUS_LABEL[status] + '" gesetzt').catch(() => {});
  return { ok: true };
});

/* Wichtiges Ticket anpinnen (nur Admin) – angepinnte Tickets stehen
   in der Eingangs-Liste oben. */
ipcMain.handle('backend:adminSetTicketPinned', async (_e, args) => {
  const n = needAdmin(); if (n) return n;
  const ticketId = String((args && args.ticketId) || '');
  if (!ticketId) return { ok: false, error: 'Kein Ticket angegeben' };
  const r = await backend.updateSuggestion(ticketId, { ticket_pinned: !!(args && args.pinned) });
  if (!r.ok) {
    if (ticketSchemaMissing(r)) return { ok: false, missing: true, error: TICKET_SQL_HINT };
    return { ok: false, error: r.error };
  }
  await backend.logAdminAction(currentAccountId, 'ticket_pin', null, args && args.pinned ? 'Ticket angepinnt' : 'Ticket-Pin gelöst').catch(() => {});
  return { ok: true };
});

/* ---------------- Papierkorb (1.25.0, nur Admin) -------------------
   Geschlossene Tickets lassen sich in den Papierkorb verschieben
   (Soft-Delete ueber ticket_trashed, Status bleibt 'geschlossen' –
   fuer den Ticket-Ersteller aendert sich nichts, er sieht
   geschlossene Tickets per RLS ohnehin nicht). Wiederherstellen
   bringt sie als geschlossene Tickets zurueck; „Endgueltig
   loeschen" entfernt Zeile + Verlauf (CASCADE) – nur aus dem
   Papierkorb. Server-Voraussetzung: ticket-papierkorb-schema.sql
   (Spalten + DELETE-Policies). Fehlt sie, melden die Handler ehrlich
   { missing:true } mit dem Datei-Hinweis. */
const TRASH_SQL_HINT = 'Dafür muss zuerst die Datei ticket-papierkorb-schema.sql im Supabase-Dashboard ausgeführt werden.';

ipcMain.handle('backend:adminTrashTicket', async (_e, args) => {
  const n = needAdmin(); if (n) return n;
  const ticketId = String((args && args.ticketId) || '');
  if (!ticketId) return { ok: false, error: 'Kein Ticket angegeben' };
  const r = await backend.trashTicket(ticketId);
  if (!r.ok) {
    if (r.trashMissing) return { ok: false, missing: true, error: TRASH_SQL_HINT };
    return { ok: false, error: r.error };
  }
  await backend.logAdminAction(currentAccountId, 'ticket_trash', null, 'Ticket in den Papierkorb verschoben').catch(() => {});
  return { ok: true };
});

ipcMain.handle('backend:adminRestoreTicket', async (_e, args) => {
  const n = needAdmin(); if (n) return n;
  const ticketId = String((args && args.ticketId) || '');
  if (!ticketId) return { ok: false, error: 'Kein Ticket angegeben' };
  const r = await backend.restoreTicket(ticketId);
  if (!r.ok) {
    if (r.trashMissing) return { ok: false, missing: true, error: TRASH_SQL_HINT };
    return { ok: false, error: r.error };
  }
  await backend.logAdminAction(currentAccountId, 'ticket_restore', null, 'Ticket aus dem Papierkorb wiederhergestellt').catch(() => {});
  return { ok: true };
});

ipcMain.handle('backend:adminDeleteTicketForever', async (_e, args) => {
  const n = needAdmin(); if (n) return n;
  const ticketId = String((args && args.ticketId) || '');
  if (!ticketId) return { ok: false, error: 'Kein Ticket angegeben' };
  const r = await backend.deleteTicketForever(ticketId);
  if (!r.ok) {
    if (r.trashMissing) return { ok: false, missing: true, error: TRASH_SQL_HINT };
    return { ok: false, error: r.error };
  }
  await backend.logAdminAction(currentAccountId, 'ticket_delete_forever', null, 'Ticket ENDGÜLTIG gelöscht (samt Verlauf)').catch(() => {});
  return { ok: true };
});


/* =====================================================================
   GMAIL-ANSCHLUSS (ab 1.1.3) – echter Abruf über die Gmail-API
   ---------------------------------------------------------------------
   - OAuth-2.0-Desktop-Ablauf: Die App startet einen lokalen
     Loopback-Server (127.0.0.1, Zufalls-Port), öffnet den Google-
     Zustimmungsbildschirm im Standardbrowser und tauscht den Code
     gegen Tokens. Kein Passwort berührt je die App.
   - Die Refresh-Tokens liegen pro BCF-Konto und Adresse in
     bcf-gmail.bin – mit safeStorage VERSCHLÜSSELT (wie die Session).
     Ist keine System-Verschlüsselung verfügbar, werden die Tokens
     ehrlich NUR im Arbeitsspeicher gehalten (nicht auf Platte) und
     das im Log vermerkt (offener Punkt, kein Klartext auf der Platte).
   - Tokens werden NIEMALS geloggt. Ins Log kommen nur Adresse,
     Zeitraum, Trefferzahlen und Fehlergründe von Google.
   - Die Client-ID kommt seit 1.2.0 normalerweise aus dem
     Einrichtungs-Assistenten (verschlüsselt im Nutzerordner,
     loadGmailConfig) – die gmail-config.json bleibt Rückfall.
     Solange sie leer ist, meldet die App ehrlich „Gmail noch nicht
     eingerichtet" – es wird nichts vorgetäuscht.
   ===================================================================== */
const gmailMod = require('./gmail.js');

let gmailCfg = { clientId: '', clientSecret: '' };
let gmailCfgSource = ''; // 'assistent' | 'datei' | ''
function gmailUserCfgFile() { return userFile('bcf-gmail-config.bin'); }
/* Konfiguration laden (ab 1.2.0 zweistufig):
   1) Der Stand aus dem Einrichtungs-Assistenten – safeStorage-
      VERSCHLÜSSELT im Nutzerordner (bcf-gmail-config.bin), genau wie
      die Tokens. Das Client-Secret liegt damit nie im Klartext auf
      der Platte, nie im Repo, nie im Log.
   2) Die gebündelte gmail-config.json (manueller Weg, GOOGLE-SETUP.md)
      als Rückfall, falls (noch) nichts über den Assistenten kam. */
function loadGmailConfig() {
  try {
    const f = gmailUserCfgFile();
    if (fs.existsSync(f) && safeStorage.isEncryptionAvailable()) {
      const parsed = JSON.parse(safeStorage.decryptString(fs.readFileSync(f)));
      if (parsed && String(parsed.clientId || '').trim()) {
        gmailCfg = { clientId: String(parsed.clientId).trim(), clientSecret: String(parsed.clientSecret || '').trim() };
        gmailCfgSource = 'assistent';
        return;
      }
    }
  } catch (e) { /* ehrlich auf die Datei zurückfallen */ }
  try {
    const rawG = JSON.parse(fs.readFileSync(path.join(__dirname, 'gmail-config.json'), 'utf8'));
    gmailCfg = { clientId: String(rawG.clientId || '').trim(), clientSecret: String(rawG.clientSecret || '').trim() };
    if (gmailCfg.clientId) gmailCfgSource = 'datei';
  } catch (e) { /* ohne Config ehrlich „nicht eingerichtet" */ }
}
loadGmailConfig();
/* Konfiguration aus dem Assistenten speichern: AUSSCHLIESSLICH
   verschlüsselt. Ohne System-Verschlüsselung wird ehrlich NICHTS auf
   Platte geschrieben (kein Klartext) – der Stand gilt dann nur bis
   zum App-Neustart, was die Oberfläche auch so anzeigt. */
function saveGmailConfigUser(cfg) {
  if (!safeStorage.isEncryptionAvailable()) return false;
  try {
    fs.writeFileSync(gmailUserCfgFile(), safeStorage.encryptString(JSON.stringify(cfg)));
    return true;
  } catch (e) { return false; }
}

const gmailClient = new gmailMod.GmailClient({});
/* Token-Ablage: { [owner]: { [addrLower]: { refreshToken, email } } } */
let gmailTokens = {};
let gmailTokensLoaded = false;
let gmailPersistEncrypted = true;
function gmailTokenFile() { return userFile('bcf-gmail.bin'); }
function loadGmailTokens() {
  if (gmailTokensLoaded) return;
  gmailTokensLoaded = true;
  try {
    const f = gmailTokenFile();
    if (!fs.existsSync(f)) return;
    const buf = fs.readFileSync(f);
    let text = null;
    if (safeStorage.isEncryptionAvailable()) {
      try { text = safeStorage.decryptString(buf); } catch (e) { text = null; }
    }
    if (text == null) {
      diagLog('GMAIL', 'Token-Datei vorhanden, aber nicht entschlüsselbar – Tokens werden ignoriert (bitte Adressen neu verbinden)');
      return;
    }
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === 'object') gmailTokens = parsed;
  } catch (e) { /* kaputte Datei darf den Start nicht blockieren */ }
}
function saveGmailTokens() {
  try {
    if (!safeStorage.isEncryptionAvailable()) {
      gmailPersistEncrypted = false;
      diagLog('GMAIL', 'OFFENER PUNKT: safeStorage nicht verfügbar – Gmail-Tokens werden NICHT auf Platte gespeichert (nur Arbeitsspeicher, kein Klartext)');
      return;
    }
    fs.writeFileSync(gmailTokenFile(), safeStorage.encryptString(JSON.stringify(gmailTokens)));
  } catch (e) {
    diagLog('GMAIL', 'Token-Speichern fehlgeschlagen: ' + (e && e.message ? e.message : e));
  }
}
function gmailOwner(args) {
  const o = args && args.owner;
  return ACCOUNT_IDS.includes(o) ? o : (currentAccountId || 'local');
}
function gmailEntry(owner, addr) {
  loadGmailTokens();
  const byOwner = gmailTokens[owner] || {};
  return byOwner[String(addr || '').toLowerCase()] || null;
}
function gmailSetEntry(owner, addr, entry) {
  loadGmailTokens();
  if (!gmailTokens[owner]) gmailTokens[owner] = {};
  if (entry) gmailTokens[owner][String(addr || '').toLowerCase()] = entry;
  else delete gmailTokens[owner][String(addr || '').toLowerCase()];
  saveGmailTokens();
  // Prüf-Zwischenspeicher für diese Adresse verwerfen – der nächste
  // Status wird frisch gegen Google geprüft.
  gmailVerifyCache.delete(owner + '|' + String(addr || '').toLowerCase());
}
/* Access-Tokens nur im Arbeitsspeicher (kurzlebig, werden erneuert). */
const gmailAccessCache = new Map(); // addrLower -> { token, expiresAt }
async function gmailAccessToken(owner, addr) {
  const key = String(addr || '').toLowerCase();
  const cached = gmailAccessCache.get(key);
  if (cached && cached.expiresAt - Date.now() > 60 * 1000) return cached.token;
  const entry = gmailEntry(owner, addr);
  if (!entry || !entry.refreshToken) return null;
  const r = await gmailMod.refreshAccessToken(gmailClient, {
    refreshToken: entry.refreshToken, clientId: gmailCfg.clientId, clientSecret: gmailCfg.clientSecret
  });
  const token = r && r.access_token;
  if (!token) throw new gmailMod.GmailError('Google hat das Sitzungstoken nicht erneuert', 0, 'refresh');
  gmailAccessCache.set(key, { token, expiresAt: Date.now() + (r.expires_in || 3600) * 1000 });
  return token;
}
function gmailProgress(data) {
  try { if (mainWindow && mainWindow.webContents) mainWindow.webContents.send('gmail:progress', data); } catch (e) {}
}
let gmailFetchCancel = false;

/* ---------- EINE Wahrheitsquelle für den Gmail-Status (ab 1.1.7) ----
   Bis 1.1.6 meldete gmail:status jede Adresse als „verbunden", für die
   nur IRGENDEIN Token-Eintrag lag – ob der Token noch gültig war, wurde
   nie geprüft, und die Oberfläche führte daneben eigene lokale
   „connected"-Häkchen (Adressliste, Server-Sync, Profil-Import), die
   davon abweichen konnten. Ergebnis: „verbunden" an einer Stelle,
   Fehlermeldung an der anderen.
   Jetzt prüft der Main-Prozess jeden gespeicherten Token ECHT gegen
   Google (Erneuerung + Profil-Abgleich, Einordnung über
   gmailMod.classifyTokenCheck) und liefert pro Adresse genau einen
   Zustand. Die Oberfläche leitet ALLE Anzeigen (Adress-Zeile,
   „Verbundene Accounts", E-Mail-Bereich) nur noch aus dieser Antwort
   ab. Ergebnisse werden 120 s zwischengespeichert, damit nicht jede
   Status-Abfrage bei Google anfragt; Verbinden/Trennen verwirft den
   Eintrag sofort (siehe gmailSetEntry). Tokens werden nie geloggt. */
const GMAIL_VERIFY_TTL_MS = 120 * 1000;
const gmailVerifyCache = new Map(); // owner|addrLower -> { state, email, at }
async function gmailVerify(owner, addr) {
  const key = owner + '|' + String(addr || '').toLowerCase();
  const hit = gmailVerifyCache.get(key);
  if (hit && Date.now() - hit.at < GMAIL_VERIFY_TTL_MS) return hit;
  const entry = gmailEntry(owner, addr);
  let result;
  if (!entry || !entry.refreshToken) {
    result = { state: 'none', email: '' };
  } else {
    try {
      const token = await gmailAccessToken(owner, addr);
      if (!token) {
        result = { state: 'expired', email: entry.email || addr };
        diagLog('GMAIL', 'Token-Prüfung ' + addr + ': expired (keine Erneuerung möglich)');
      } else {
        const profile = await gmailClient.getProfile(token);
        const realAddr = String((profile && profile.emailAddress) || '').toLowerCase();
        const state = gmailMod.classifyTokenCheck({ hasToken: true, profileEmail: realAddr, addr });
        result = { state, email: realAddr || entry.email || addr };
        diagLog('GMAIL', 'Token-Prüfung ' + addr + ': ' + state);
      }
    } catch (e) {
      const networkFail = !e || !e.status || e.reason === 'network';
      const state = gmailMod.classifyTokenCheck({
        hasToken: true, networkFail, refreshError: !networkFail
      });
      result = { state, email: entry.email || addr };
      diagLog('GMAIL', 'Token-Prüfung ' + addr + ': ' + state + ' (' + (e && e.message ? e.message : e) + ')');
    }
  }
  const stamped = { state: result.state, email: result.email, at: Date.now() };
  gmailVerifyCache.set(key, stamped);
  return stamped;
}

/* Einrichtungs-Assistent (ab 1.2.0): Konfiguration lesen/schreiben.
   getConfig gibt die Client-ID zurück (kein Geheimnis – sie steht so
   auch in jeder Console), vom Secret aber nur, OB eines hinterlegt
   ist. setConfig prüft das Format echt (gmailMod.validateClientId)
   und speichert ausschließlich verschlüsselt (saveGmailConfigUser).
   Werte werden NIEMALS geloggt. */
ipcMain.handle('gmail:getConfig', async () => {
  return { ok: true, configured: !!gmailCfg.clientId, clientId: gmailCfg.clientId || '', hasSecret: !!gmailCfg.clientSecret, source: gmailCfgSource };
});
ipcMain.handle('gmail:setConfig', async (_e, args) => {
  const clientId = String((args && args.clientId) || '').trim();
  const clientSecret = String((args && args.clientSecret) || '').trim();
  if (!gmailMod.validateClientId(clientId)) {
    diagLog('GMAIL', 'Assistent: Client-ID wegen falschen Formats abgelehnt');
    return { ok: false, error: 'Die Client-ID hat kein gültiges Format – sie muss auf .apps.googleusercontent.com enden' };
  }
  if (!gmailMod.validateClientSecret(clientSecret)) {
    diagLog('GMAIL', 'Assistent: Client-Secret wegen falschen Formats abgelehnt');
    return { ok: false, error: 'Das Client-Secret hat kein gültiges Format' };
  }
  gmailCfg = { clientId, clientSecret };
  gmailCfgSource = 'assistent';
  const persisted = saveGmailConfigUser(gmailCfg);
  diagLog('GMAIL', 'Assistent: Client-ID gespeichert (Format ok, dauerhaft verschlüsselt abgelegt: ' + persisted + ')');
  return { ok: true, configured: true, persisted };
});

ipcMain.handle('gmail:status', async (_e, args) => {
  const owner = gmailOwner(args);
  loadGmailTokens();
  const byOwner = gmailTokens[owner] || {};
  const states = {};
  await Promise.all(Object.keys(byOwner).map(async (addr) => {
    const v = await gmailVerify(owner, addr);
    states[addr] = { state: v.state, email: v.email || byOwner[addr].email || addr };
  }));
  // „connected" enthält NUR echt geprüfte Adressen (gültiger Token,
  // Adresse stimmt) plus 'unreachable' (Token vorhanden, Google gerade
  // nicht erreichbar – Offline-Schutz). 'expired'/'mismatch' gelten
  // überall als NICHT verbunden.
  const connected = {};
  Object.keys(states).forEach((addr) => {
    const st = states[addr].state;
    if (st === 'connected' || st === 'unreachable') connected[addr] = { email: states[addr].email };
  });
  return { ok: true, configured: !!gmailCfg.clientId, connected, states, persistEncrypted: gmailPersistEncrypted };
});

/* Verbindung herstellen: Browser-Zustimmung per Loopback-Ablauf. */
ipcMain.handle('gmail:connect', async (_e, args) => {
  const owner = gmailOwner(args);
  const addr = String((args && args.addr) || '').trim();
  if (!gmailCfg.clientId) {
    diagLog('GMAIL', 'Verbinden abgelehnt: Keine Client-ID in gmail-config.json (Gmail noch nicht eingerichtet)');
    return { ok: false, notConfigured: true, error: 'Gmail noch nicht eingerichtet – es fehlt die Google-Client-ID (siehe GOOGLE-SETUP.md)' };
  }
  if (!addr || !addr.includes('@')) return { ok: false, error: 'Keine gültige Adresse' };
  diagLog('GMAIL', 'OAuth-Verbindung gestartet für Adresse ' + addr + ' (Konto ' + owner + ')');
  let server = null;
  try {
    const code = await new Promise((resolve, reject) => {
      const state = crypto.randomBytes(16).toString('hex');
      let settled = false;
      const done = (fn, val) => { if (!settled) { settled = true; try { server.close(); } catch (e) {} fn(val); } };
      server = http.createServer((req, res) => {
        try {
          const u = new URL(req.url, 'http://127.0.0.1');
          if (u.pathname !== '/oauth') { res.writeHead(404); res.end(); return; }
          const gotState = u.searchParams.get('state');
          const err = u.searchParams.get('error');
          const gotCode = u.searchParams.get('code');
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end('<html><body style="font-family:sans-serif;background:#171310;color:#f3ece4;text-align:center;padding-top:60px"><h2>BCF-Home</h2><p>' +
            (gotCode ? 'Verbunden ✅ Du kannst dieses Fenster schließen und zu BCF-Home zurückgehen.' : 'Nicht verbunden – du kannst dieses Fenster schließen und es in BCF-Home erneut versuchen.') +
            '</p></body></html>');
          if (gotState !== state) return done(reject, new Error('Sicherheitsprüfung fehlgeschlagen (state)'));
          if (err) return done(reject, new Error('Google meldet: ' + err));
          if (!gotCode) return done(reject, new Error('Kein Code von Google erhalten'));
          done(resolve, gotCode);
        } catch (e2) { done(reject, e2); }
      });
      server.on('error', (e) => done(reject, e));
      server.listen(0, '127.0.0.1', () => {
        const port = server.address().port;
        const redirectUri = 'http://127.0.0.1:' + port + '/oauth';
        server._bcfRedirect = redirectUri;
        const url = gmailMod.buildAuthUrl({ clientId: gmailCfg.clientId, redirectUri, state, loginHint: addr });
        shell.openExternal(url).catch(() => {});
        diagLog('GMAIL', 'Zustimmungsbildschirm im Browser geöffnet (Loopback-Port ' + port + ')');
      });
      setTimeout(() => done(reject, new Error('Zeitüberschreitung – keine Rückmeldung aus dem Browser (5 Minuten)')), 5 * 60 * 1000);
    });
    const redirectUri = server && server._bcfRedirect;
    const tok = await gmailMod.exchangeCode(gmailClient, {
      code, clientId: gmailCfg.clientId, clientSecret: gmailCfg.clientSecret, redirectUri
    });
    if (!tok || !tok.refresh_token) {
      diagLog('GMAIL', 'OAuth: Google hat KEIN Refresh-Token geliefert (Zustimmung evtl. schon erteilt – Zugriff in den Google-Kontoeinstellungen entziehen und neu verbinden)');
      return { ok: false, error: 'Google hat kein dauerhaftes Token geliefert. Bitte im Google-Konto den Zugriff von BCF-Home einmal entziehen und dann neu verbinden.' };
    }
    // Access-Token sofort nutzbar machen und die echte Adresse prüfen.
    gmailAccessCache.set(addr.toLowerCase(), {
      token: tok.access_token, expiresAt: Date.now() + (tok.expires_in || 3600) * 1000
    });
    const profile = await gmailClient.getProfile(tok.access_token);
    const realAddr = String((profile && profile.emailAddress) || '').toLowerCase();
    if (realAddr && realAddr !== addr.toLowerCase()) {
      gmailAccessCache.delete(addr.toLowerCase());
      diagLog('GMAIL', 'OAuth: Verbundenes Google-Konto (' + realAddr + ') passt NICHT zur gewählten Adresse (' + addr + ') – Verbindung verworfen');
      return { ok: false, error: 'Das verbundene Google-Konto ist ' + realAddr + ' – das passt nicht zur gewählten Adresse ' + addr + '. Verbindung wurde nicht gespeichert.' };
    }
    gmailSetEntry(owner, addr, { refreshToken: tok.refresh_token, email: realAddr || addr.toLowerCase() });
    diagLog('GMAIL', 'OAuth: Adresse ' + addr + ' erfolgreich verbunden (Token verschlüsselt gespeichert: ' + gmailPersistEncrypted + ')');
    return { ok: true, email: realAddr || addr };
  } catch (e) {
    try { if (server) server.close(); } catch (e2) {}
    const msg = e && e.message ? e.message : String(e);
    diagLog('GMAIL', 'OAuth-Verbindung fehlgeschlagen für ' + addr + ': ' + msg);
    return { ok: false, error: msg };
  }
});

ipcMain.handle('gmail:disconnect', async (_e, args) => {
  const owner = gmailOwner(args);
  const addr = String((args && args.addr) || '').trim();
  const entry = gmailEntry(owner, addr);
  if (entry && entry.refreshToken) {
    await gmailMod.revokeToken(gmailClient, entry.refreshToken).catch(() => false);
  }
  gmailSetEntry(owner, addr, null);
  gmailAccessCache.delete(addr.toLowerCase());
  diagLog('GMAIL', 'Verbindung getrennt: ' + addr + ' (Konto ' + owner + ')');
  return { ok: true };
});

/* Eine Seite Mails abrufen (max. 50) – mit Fortschritt + Abbruch.
   Dubletten-Schutz: Die Oberfläche führt die Mails über ihre feste
   Gmail-ID zusammen ('g:' + ID), hier kommen nur Roh-Treffer der Seite. */
ipcMain.handle('gmail:fetchPage', async (_e, args) => {
  const owner = gmailOwner(args);
  const addr = String((args && args.addr) || '').trim();
  const period = ['d10', 'd30', 'y1', 'all'].includes(args && args.period) ? args.period : 'd30';
  const pageToken = (args && args.pageToken) || null;
  gmailFetchCancel = false;
  const t0 = Date.now();
  try {
    const token = await gmailAccessToken(owner, addr);
    if (!token) return { ok: false, error: 'Diese Adresse ist nicht mit Gmail verbunden' };
    const labelNames = await gmailClient.listLabels(token);
    const query = gmailMod.buildQuery(period, gmailClient.correctedNowMs());
    const page = await gmailClient.listMessageIds(token, query, pageToken, 50);
    diagLog('GMAIL', 'Abruf: Adresse ' + addr + ' · Zeitraum ' + gmailMod.periodLabel(period) +
      ' (' + period + ') · Treffer dieser Seite: ' + page.ids.length + ' · geschätzt gesamt: ' + page.resultSizeEstimate +
      ' · App-Zeit ' + new Date().toISOString() + ' · Gmail-Server-Zeit ' + (gmailClient.serverTimeMs ? new Date(gmailClient.serverTimeMs).toISOString() : 'unbekannt') +
      ' · Zeit-Abweichung ' + Math.round(gmailClient.timeSkewMs() / 1000) + ' s');
    const mails = [];
    let done = 0;
    // In kleinen Gruppen parallel laden (schont das Rate-Limit).
    const GROUP = 5;
    for (let i = 0; i < page.ids.length; i += GROUP) {
      if (gmailFetchCancel) {
        diagLog('GMAIL', 'Abruf abgebrochen durch Nutzer: ' + addr + ' · ' + mails.length + ' von ' + page.ids.length + ' Mails dieser Seite übernommen');
        return { ok: true, cancelled: true, mails, nextPageToken: pageToken, resultSizeEstimate: page.resultSizeEstimate, period };
      }
      const slice = page.ids.slice(i, i + GROUP);
      const metas = await Promise.all(slice.map((id) => gmailClient.getMessageMeta(token, id)));
      metas.forEach((meta) => { if (meta && meta.id) mails.push(gmailMod.mapMessage(meta, labelNames)); });
      done += slice.length;
      gmailProgress({ addr, done, total: page.ids.length, phase: 'Mails werden geladen' });
    }
    mails.sort((a, b) => (b.ts || 0) - (a.ts || 0));
    diagLog('GMAIL', 'Abruf fertig: ' + addr + ' · ' + mails.length + ' Mails geladen in ' + (Date.now() - t0) + ' ms' +
      (page.nextPageToken ? ' · weitere Seiten vorhanden' : ' · keine weiteren Seiten'));
    return { ok: true, mails, nextPageToken: page.nextPageToken, resultSizeEstimate: page.resultSizeEstimate, period };
  } catch (e) {
    const msg = e && e.message ? e.message : String(e);
    diagLog('GMAIL', 'Abruf FEHLER: ' + addr + ' · Zeitraum ' + period + ' · Grund: ' + msg + (e && e.status ? ' (HTTP ' + e.status + ')' : ''));
    return { ok: false, error: msg, status: e && e.status ? e.status : 0 };
  }
});

ipcMain.handle('gmail:cancelFetch', async () => {
  gmailFetchCancel = true;
  diagLog('GMAIL', 'Abbruch des laufenden Abrufs angefordert');
  return { ok: true };
});

/* Volltext einer geöffneten Mail nachladen (Bodies werden nicht in der
   Liste mitgeschleppt – das hält den Abruf schnell). */
ipcMain.handle('gmail:getBody', async (_e, args) => {
  const owner = gmailOwner(args);
  const addr = String((args && args.addr) || '').trim();
  const gid = String((args && args.gid) || '');
  try {
    const token = await gmailAccessToken(owner, addr);
    if (!token) return { ok: false, error: 'Nicht verbunden' };
    const full = await gmailClient.getMessageFull(token, gid);
    return { ok: true, body: gmailMod.mapBody(full) };
  } catch (e) {
    const msg = e && e.message ? e.message : String(e);
    diagLog('GMAIL', 'Mail-Text laden FEHLER: ' + addr + ' · Grund: ' + msg);
    return { ok: false, error: msg };
  }
});

/* =====================================================================
   SPOTIFY-ANSCHLUSS (2.1.0, Biel) – Web Playback SDK + Web API
   ---------------------------------------------------------------------
   Ersetzt die alte Webview-Einbettung (1.21.0) komplett:
   - OAuth 2.0 Authorization Code + PKCE (S256, state) pro Launcher-
     Konto gegen accounts.spotify.com. KEIN Client Secret (Public
     Client). Die Client ID kommt aus dem Einrichtungs-Assistenten
     und liegt safeStorage-verschlüsselt in bcf-spotify-config.bin
     (app-global, Muster: Gmail-Assistent). Solange sie fehlt, meldet
     die App ehrlich „Spotify noch nicht eingerichtet".
   - Tokens pro Launcher-Konto in bcf-spotify.bin (safeStorage-
     verschlüsselt, Muster: bcf-gmail.bin). Ohne System-Verschlüsse-
     lung ehrlich nur im Arbeitsspeicher (kein Klartext auf Platte).
     Tokens werden NIEMALS geloggt.
   - EIN Loopback-Server auf dem FESTEN Port 47842 (127.0.0.1):
     /spotify-callback (OAuth-Rücksprung), /spotify-player (versteckte
     SDK-Player-Seite), /spotify-token (Access Token für die SDK-
     Seite, nur Loopback), /spotify-sdk-event (Geräte-ID + Fehler
     der SDK zurück an die App). Die Redirect-URI muss in der
     Spotify-App exakt http://127.0.0.1:47842/spotify-callback sein.
   - Das SDK läuft in einem versteckten Fenster (Partition
     persist:spotify-sdk – die einzige Spotify-Partition, die es noch
     gibt). Gerät heißt „BCF-Home". Steuerung läuft über die Web API.
   - SDK-Fehler (playback_error = EVS-Signierung fehlt, account_error
     = Free-Konto) werden EHRLICH an die Oberfläche durchgereicht –
     die App tut nie so, als würde etwas spielen.
   - Widevine: Beim Start wird components.whenReady() angestoßen
     (castLabs ECS lädt das CDM; auf Stock-Electron wirkungslos).
   ===================================================================== */
const spotifyMod = require('./spotify.js');

/* ---------- Client-ID (Assistent, app-global) ---------- */
let spotifyCfg = { clientId: '' };
let spotifyCfgSource = ''; // 'assistent' | ''
let spotifyCfgPersisted = true;
function spotifyCfgFile() { return userFile('bcf-spotify-config.bin'); }
function loadSpotifyConfig() {
  try {
    const f = spotifyCfgFile();
    if (fs.existsSync(f) && safeStorage.isEncryptionAvailable()) {
      const parsed = JSON.parse(safeStorage.decryptString(fs.readFileSync(f)));
      if (parsed && String(parsed.clientId || '').trim()) {
        spotifyCfg = { clientId: String(parsed.clientId).trim() };
        spotifyCfgSource = 'assistent';
      }
    }
  } catch (e) { /* ohne Config ehrlich „nicht eingerichtet" */ }
}
loadSpotifyConfig();
function saveSpotifyConfigUser(cfg) {
  if (!safeStorage.isEncryptionAvailable()) { spotifyCfgPersisted = false; return false; }
  try {
    fs.writeFileSync(spotifyCfgFile(), safeStorage.encryptString(JSON.stringify(cfg)));
    spotifyCfgPersisted = true;
    return true;
  } catch (e) { return false; }
}

/* ---------- Tokens pro Launcher-Konto ---------- */
/* { [konto]: { accessToken, refreshToken, expiresAt, spotifyUserId,
   displayName, product, email, scopes } } */
let spotifyTokens = {};
let spotifyTokensLoaded = false;
let spotifyPersistEncrypted = true;
function spotifyTokenFile() { return userFile('bcf-spotify.bin'); }
function loadSpotifyTokens() {
  if (spotifyTokensLoaded) return;
  spotifyTokensLoaded = true;
  try {
    const f = spotifyTokenFile();
    if (!fs.existsSync(f)) return;
    const buf = fs.readFileSync(f);
    let text = null;
    if (safeStorage.isEncryptionAvailable()) {
      try { text = safeStorage.decryptString(buf); } catch (e) { text = null; }
    }
    if (text == null) {
      diagLog('SPOTIFY', 'Token-Datei vorhanden, aber nicht entschlüsselbar – Verbindungen werden ignoriert (bitte neu verbinden)');
      return;
    }
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === 'object') spotifyTokens = parsed;
  } catch (e) { /* kaputte Datei darf den Start nicht blockieren */ }
}
function saveSpotifyTokens() {
  try {
    if (!safeStorage.isEncryptionAvailable()) {
      spotifyPersistEncrypted = false;
      diagLog('SPOTIFY', 'OFFENER PUNKT: safeStorage nicht verfügbar – Spotify-Tokens werden NICHT auf Platte gespeichert (nur Arbeitsspeicher, kein Klartext)');
      return;
    }
    fs.writeFileSync(spotifyTokenFile(), safeStorage.encryptString(JSON.stringify(spotifyTokens)));
  } catch (e) {
    diagLog('SPOTIFY', 'Token-Speichern fehlgeschlagen: ' + (e && e.message ? e.message : e));
  }
}
function spotifyOwner(args) {
  const o = args && args.owner;
  return ACCOUNT_IDS.includes(o) ? o : (currentAccountId || 'local');
}
function spotifyEntry(owner) {
  loadSpotifyTokens();
  return spotifyTokens[owner] || null;
}
function spotifySetEntry(owner, entry) {
  loadSpotifyTokens();
  if (entry) spotifyTokens[owner] = entry;
  else delete spotifyTokens[owner];
  saveSpotifyTokens();
  spotifyAccessCache.delete(owner);
}

/* Access Token beschaffen: gespeicherten nutzen, sonst per Refresh
   Token erneuern (Rotation: neues Refresh-Token zurückschreiben). */
const spotifyAccessCache = new Map(); // owner -> { token, expiresAt }
async function spotifyAccessToken(owner, forceRefresh) {
  const entry = spotifyEntry(owner);
  if (!entry || !entry.refreshToken) return null;
  const cached = spotifyAccessCache.get(owner);
  if (!forceRefresh && cached && cached.expiresAt > Date.now() + 30000) return cached.token;
  if (!forceRefresh && entry.accessToken && entry.expiresAt > Date.now() + 30000) {
    spotifyAccessCache.set(owner, { token: entry.accessToken, expiresAt: entry.expiresAt });
    return entry.accessToken;
  }
  if (!spotifyCfg.clientId) return null;
  const r = await spotifyMod.refreshAccessToken(spotifyCfg.clientId, entry.refreshToken);
  const updated = Object.assign({}, entry, {
    accessToken: r.accessToken,
    expiresAt: r.expiresAt,
    refreshToken: r.refreshToken || entry.refreshToken // Rotation übernehmen
  });
  spotifySetEntry(owner, updated);
  spotifyAccessCache.set(owner, { token: r.accessToken, expiresAt: r.expiresAt });
  return r.accessToken;
}
/* API-Aufruf mit ehrlicher Fehlerweitergabe; bei 401 EINMAL mit
   frischem Token wiederholen (danach gilt der Fehler). */
async function spotifyCall(owner, fn) {
  const token = await spotifyAccessToken(owner, false);
  if (!token) { const e = new Error('Spotify ist für dieses Konto nicht verbunden'); e.notConnected = true; throw e; }
  try {
    return await fn(token);
  } catch (e) {
    if (e && e.status === 401) {
      const fresh = await spotifyAccessToken(owner, true).catch(() => null);
      if (fresh) return await fn(fresh);
    }
    throw e;
  }
}
function spotifyPublicProfile(entry) {
  if (!entry) return null;
  return {
    spotifyUserId: entry.spotifyUserId || '',
    displayName: entry.displayName || '',
    product: entry.product || '',
    email: entry.email || ''
  };
}

/* ---------- Loopback-Server + SDK-Player-Fenster ---------- */
let spotifyServer = null;
let spotifyServerError = '';
let spotifyPendingAuth = null; // { state, verifier, owner, resolve, reject, timer }
let spotifyPlayerWin = null;
let spotifyDeviceId = '';
let spotifySdkError = '';      // letzter ehrlicher SDK-Fehler ('' = keiner)
let spotifySdkReady = false;

function spotifyPushEvent(data) {
  try {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('spotify:playerEvent', data);
  } catch (e) {}
}
function spotifyHandleSdkEvent(data) {
  const kind = String((data && data.kind) || '');
  if (kind === 'ready') {
    spotifyDeviceId = String(data.deviceId || '');
    spotifySdkReady = true;
    spotifySdkError = '';
    diagLog('SPOTIFY', 'SDK-Player bereit (Gerät „' + spotifyMod.DEVICE_NAME + '")');
  } else if (kind === 'not_ready') {
    spotifySdkReady = false;
    diagLog('SPOTIFY', 'SDK-Player nicht bereit (Gerät offline)');
  } else if (kind === 'playback_error' || kind === 'account_error' ||
             kind === 'authentication_error' || kind === 'initialization_error' || kind === 'sdk_missing') {
    spotifySdkError = kind;
    diagLog('SPOTIFY', 'SDK-Fehler: ' + kind + (data && data.message ? ' – ' + String(data.message).slice(0, 160) : ''));
  }
  spotifyPushEvent(data || {});
}

function ensureSpotifyServer() {
  if (spotifyServer) return Promise.resolve(true);
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      try {
        const u = new URL(req.url, 'http://127.0.0.1:' + spotifyMod.LOOPBACK_PORT);
        if (u.pathname === spotifyMod.CALLBACK_PATH) {
          const p = spotifyPendingAuth;
          const gotState = u.searchParams.get('state');
          const err = u.searchParams.get('error');
          const code = u.searchParams.get('code');
          if (!p) {
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end(spotifyMod.errorPage('Es läuft gerade keine Anmeldung – bitte in BCF-Home neu starten.'));
            return;
          }
          if (gotState !== p.state) {
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end(spotifyMod.errorPage('Sicherheitsprüfung fehlgeschlagen (state).'));
            p.reject(new Error('Sicherheitsprüfung fehlgeschlagen (state)'));
            return;
          }
          if (err) {
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end(spotifyMod.errorPage('Spotify meldet: ' + err));
            p.reject(new Error('Spotify meldet: ' + err));
            return;
          }
          if (!code) {
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end(spotifyMod.errorPage('Kein Code von Spotify erhalten.'));
            p.reject(new Error('Kein Code von Spotify erhalten'));
            return;
          }
          // Erfolgsseite kommt erst nach dem Token-Tausch (im Connect-
          // Ablauf) – hier nur den Code weiterreichen.
          p.resolve({ code, res });
          return;
        }
        if (u.pathname === spotifyMod.PLAYER_PATH) {
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(spotifyMod.playerPage());
          return;
        }
        if (u.pathname === '/spotify-token') {
          // Nur Loopback (Server bindet ausschließlich 127.0.0.1).
          // Liefert das Token des AKTUELL angemeldeten Launcher-Kontos
          // an die versteckte SDK-Seite – sonst nichts.
          const owner = currentAccountId || 'local';
          spotifyAccessToken(owner, false)
            .then((token) => {
              res.writeHead(200, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify(token ? { accessToken: token } : {}));
            })
            .catch(() => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{}'); });
          return;
        }
        if (u.pathname === '/spotify-sdk-event' && req.method === 'POST') {
          let body = '';
          req.on('data', (c) => { body += c; if (body.length > 8192) req.destroy(); });
          req.on('end', () => {
            let data = {};
            try { data = JSON.parse(body || '{}'); } catch (e) {}
            spotifyHandleSdkEvent(data);
            res.writeHead(204); res.end();
          });
          return;
        }
        res.writeHead(404); res.end();
      } catch (e) {
        try { res.writeHead(500); res.end(); } catch (e2) {}
      }
    });
    srv.on('error', (e) => {
      spotifyServerError = (e && e.code === 'EADDRINUSE')
        ? 'Der Spotify-Port ' + spotifyMod.LOOPBACK_PORT + ' ist schon belegt – läuft BCF-Home vielleicht zweimal?'
        : String((e && e.message) || e);
      diagLog('SPOTIFY', 'Loopback-Server FEHLER: ' + spotifyServerError);
      resolve(false);
    });
    srv.listen(spotifyMod.LOOPBACK_PORT, '127.0.0.1', () => {
      spotifyServer = srv;
      spotifyServerError = '';
      diagLog('SPOTIFY', 'Loopback-Server läuft auf 127.0.0.1:' + spotifyMod.LOOPBACK_PORT);
      resolve(true);
    });
  });
}

function ensureSpotifyPlayerWindow() {
  if (spotifyPlayerWin && !spotifyPlayerWin.isDestroyed()) return spotifyPlayerWin;
  spotifyPlayerWin = new BrowserWindow({
    width: 320, height: 200, show: false,
    webPreferences: {
      partition: 'persist:spotify-sdk',
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true
    }
  });
  spotifyPlayerWin.on('closed', () => { spotifyPlayerWin = null; spotifySdkReady = false; spotifyDeviceId = ''; });
  spotifyPlayerWin.loadURL('http://127.0.0.1:' + spotifyMod.LOOPBACK_PORT + spotifyMod.PLAYER_PATH).catch(() => {});
  diagLog('SPOTIFY', 'Verstecktes SDK-Player-Fenster erstellt (Partition persist:spotify-sdk)');
  return spotifyPlayerWin;
}
function closeSpotifyPlayerWindow() {
  if (spotifyPlayerWin && !spotifyPlayerWin.isDestroyed()) { try { spotifyPlayerWin.destroy(); } catch (e) {} }
  spotifyPlayerWin = null;
  spotifySdkReady = false;
  spotifyDeviceId = '';
}

/* ---------- IPC: Einrichtung + Status ---------- */
ipcMain.handle('spotify:getConfig', async () => {
  return { ok: true, configured: !!spotifyCfg.clientId, clientId: spotifyCfg.clientId || '', source: spotifyCfgSource, persisted: spotifyCfgPersisted, redirectUri: spotifyMod.REDIRECT_URI };
});
ipcMain.handle('spotify:setConfig', async (_e, args) => {
  let clientId = '';
  try {
    clientId = spotifyMod.validateClientId(args && args.clientId);
  } catch (e) {
    diagLog('SPOTIFY', 'Assistent: Client-ID wegen falschen Formats abgelehnt');
    return { ok: false, error: e.message };
  }
  spotifyCfg = { clientId };
  spotifyCfgSource = 'assistent';
  const persisted = saveSpotifyConfigUser(spotifyCfg);
  diagLog('SPOTIFY', 'Assistent: Client-ID gespeichert (Format ok, dauerhaft verschlüsselt abgelegt: ' + persisted + ')');
  return { ok: true, configured: true, persisted };
});

ipcMain.handle('spotify:status', async (_e, args) => {
  const owner = spotifyOwner(args);
  const entry = spotifyEntry(owner);
  return {
    ok: true,
    configured: !!spotifyCfg.clientId,
    connected: !!(entry && entry.refreshToken),
    profile: spotifyPublicProfile(entry),
    deviceId: spotifyDeviceId,
    sdkReady: spotifySdkReady,
    sdkError: spotifySdkError,
    serverError: spotifyServerError,
    persistEncrypted: spotifyPersistEncrypted
  };
});

/* ---------- IPC: Verbinden (OAuth + PKCE, Loopback) ---------- */
ipcMain.handle('spotify:connect', async (_e, args) => {
  const owner = spotifyOwner(args);
  if (!spotifyCfg.clientId) {
    diagLog('SPOTIFY', 'Verbinden abgelehnt: Keine Client-ID hinterlegt (Spotify noch nicht eingerichtet)');
    return { ok: false, notConfigured: true, error: 'Spotify noch nicht eingerichtet – es fehlt die Client-ID (Assistent im Spotify-Bereich)' };
  }
  if (spotifyPendingAuth) return { ok: false, error: 'Es läuft schon eine Spotify-Anmeldung – bitte kurz warten' };
  const serverOk = await ensureSpotifyServer();
  if (!serverOk) return { ok: false, error: spotifyServerError || 'Der lokale Spotify-Server konnte nicht starten' };
  diagLog('SPOTIFY', 'OAuth-Verbindung gestartet (Konto ' + owner + ')');
  let pendingVerifier = '';
  try {
    const result = await new Promise((resolve, reject) => {
      const state = spotifyMod.makeState();
      const verifier = spotifyMod.makeVerifier();
      pendingVerifier = verifier;
      const timer = setTimeout(() => {
        if (spotifyPendingAuth) { spotifyPendingAuth = null; reject(new Error('Zeitüberschreitung – keine Rückmeldung aus dem Browser (5 Minuten)')); }
      }, 5 * 60 * 1000);
      spotifyPendingAuth = {
        state, verifier, owner,
        resolve: (v) => { clearTimeout(timer); spotifyPendingAuth = null; resolve(v); },
        reject: (e) => { clearTimeout(timer); spotifyPendingAuth = null; reject(e); },
        timer
      };
      const url = spotifyMod.buildAuthUrl(spotifyCfg.clientId, state, spotifyMod.challengeFor(verifier));
      shell.openExternal(url).catch(() => {});
      diagLog('SPOTIFY', 'Zustimmungsbildschirm im Browser geöffnet (Loopback-Port ' + spotifyMod.LOOPBACK_PORT + ')');
    });
    const tok = await spotifyMod.exchangeCode(spotifyCfg.clientId, result.code, pendingVerifier);
    return await spotifyFinishConnect(owner, tok, result.res);
  } catch (e) {
    const msg = e && e.message ? e.message : String(e);
    diagLog('SPOTIFY', 'OAuth-Verbindung fehlgeschlagen (Konto ' + owner + '): ' + msg);
    return { ok: false, error: msg };
  }
});
async function spotifyFinishConnect(owner, tok, res) {
  try {
    if (!tok || !tok.refreshToken) {
      if (res) { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); res.end(spotifyMod.errorPage('Spotify hat kein dauerhaftes Token geliefert.')); }
      return { ok: false, error: 'Spotify hat kein dauerhaftes Token geliefert. Bitte den Zugriff in den Spotify-Kontoeinstellungen einmal entziehen und neu verbinden.' };
    }
    const me = await spotifyMod.apiCalls.me(tok.accessToken).catch(() => null);
    const entry = {
      accessToken: tok.accessToken,
      refreshToken: tok.refreshToken,
      expiresAt: tok.expiresAt,
      spotifyUserId: (me && me.id) || '',
      displayName: (me && me.displayName) || (me && me.display_name) || '',
      product: (me && me.product) || '',
      email: (me && me.email) || '',
      scopes: tok.scope || spotifyMod.SCOPES
    };
    spotifySetEntry(owner, entry);
    if (res) { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); res.end(spotifyMod.successPage(entry.displayName)); }
    diagLog('SPOTIFY', 'OAuth: Konto ' + owner + ' verbunden (Spotify-Nutzer ' + (entry.spotifyUserId || '?') + ', Produkt ' + (entry.product || '?') + ', verschlüsselt gespeichert: ' + spotifyPersistEncrypted + ')');
    ensureSpotifyPlayerWindow();
    return { ok: true, profile: spotifyPublicProfile(entry) };
  } catch (e) {
    if (res) { try { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); res.end(spotifyMod.errorPage(e.message)); } catch (e2) {} }
    return { ok: false, error: e && e.message ? e.message : String(e) };
  }
}

ipcMain.handle('spotify:disconnect', async (_e, args) => {
  const owner = spotifyOwner(args);
  spotifySetEntry(owner, null);
  if ((currentAccountId || 'local') === owner) closeSpotifyPlayerWindow();
  diagLog('SPOTIFY', 'Verbindung getrennt (Konto ' + owner + ') – nur der Token-Eintrag dieses Kontos wurde gelöscht');
  return { ok: true };
});

ipcMain.handle('spotify:ensurePlayer', async () => {
  const serverOk = await ensureSpotifyServer();
  if (!serverOk) return { ok: false, error: spotifyServerError || 'Loopback-Server startet nicht' };
  ensureSpotifyPlayerWindow();
  return { ok: true, deviceId: spotifyDeviceId, sdkReady: spotifySdkReady, sdkError: spotifySdkError };
});

/* ---------- IPC: Daten + Steuerung (Web API) ---------- */
function spotifyApiFail(e) {
  const msg = e && e.message ? e.message : String(e);
  return { ok: false, notConnected: !!(e && e.notConnected), error: msg };
}
ipcMain.handle('spotify:playlists', async (_e, args) => {
  const owner = spotifyOwner(args);
  try {
    const data = await spotifyCall(owner, (tok) => spotifyMod.apiCalls.playlists(tok, 50, 0));
    const items = ((data && data.items) || []).map(spotifyMod.slimPlaylist).filter(Boolean);
    return { ok: true, items, total: (data && data.total) || items.length };
  } catch (e) { return spotifyApiFail(e); }
});
ipcMain.handle('spotify:playlistTracks', async (_e, args) => {
  const owner = spotifyOwner(args);
  const id = String((args && args.id) || '');
  const offset = Math.max(0, Number((args && args.offset) || 0));
  if (!id) return { ok: false, error: 'Playlist fehlt' };
  try {
    const data = await spotifyCall(owner, (tok) => spotifyMod.apiCalls.playlistTracks(tok, id, 50, offset));
    const items = ((data && data.items) || []).map((it) => spotifyMod.slimTrack(it && it.track, it && it.added_at)).filter(Boolean);
    return { ok: true, items, total: (data && data.total) || 0, offset };
  } catch (e) { return spotifyApiFail(e); }
});
ipcMain.handle('spotify:liked', async (_e, args) => {
  const owner = spotifyOwner(args);
  const offset = Math.max(0, Number((args && args.offset) || 0));
  try {
    const data = await spotifyCall(owner, (tok) => spotifyMod.apiCalls.likedTracks(tok, 50, offset));
    const items = ((data && data.items) || []).map((it) => spotifyMod.slimTrack(it && it.track, it && it.added_at)).filter(Boolean);
    return { ok: true, items, total: (data && data.total) || 0, offset };
  } catch (e) { return spotifyApiFail(e); }
});
ipcMain.handle('spotify:search', async (_e, args) => {
  const owner = spotifyOwner(args);
  const q = String((args && args.q) || '').trim();
  if (!q) return { ok: true, items: [] };
  try {
    const data = await spotifyCall(owner, (tok) => spotifyMod.apiCalls.searchTracks(tok, q, 20));
    const items = ((data && data.tracks && data.tracks.items) || []).map((t) => spotifyMod.slimTrack(t, null)).filter(Boolean);
    return { ok: true, items };
  } catch (e) { return spotifyApiFail(e); }
});
ipcMain.handle('spotify:playerState', async (_e, args) => {
  const owner = spotifyOwner(args);
  try {
    const data = await spotifyCall(owner, (tok) => spotifyMod.apiCalls.playerState(tok));
    if (!data || !data.item) return { ok: true, state: null, deviceId: spotifyDeviceId, sdkError: spotifySdkError };
    return {
      ok: true,
      state: {
        isPlaying: !!data.is_playing,
        progressMs: Number(data.progress_ms || 0),
        durationMs: Number((data.item && data.item.duration_ms) || 0),
        shuffle: !!data.shuffle_state,
        repeat: data.repeat_state || 'off',
        volume: (data.device && Number.isFinite(data.device.volume_percent)) ? data.device.volume_percent : null,
        deviceName: (data.device && data.device.name) || '',
        deviceId: (data.device && data.device.id) || '',
        track: spotifyMod.slimTrack(data.item, null),
        contextUri: (data.context && data.context.uri) || ''
      },
      deviceId: spotifyDeviceId,
      sdkError: spotifySdkError
    };
  } catch (e) { return spotifyApiFail(e); }
});
ipcMain.handle('spotify:queue', async (_e, args) => {
  const owner = spotifyOwner(args);
  try {
    const data = await spotifyCall(owner, (tok) => spotifyMod.apiCalls.queue(tok));
    const items = ((data && data.queue) || []).map((t) => spotifyMod.slimTrack(t, null)).filter(Boolean);
    return { ok: true, items, current: data && data.currently_playing ? spotifyMod.slimTrack(data.currently_playing, null) : null };
  } catch (e) { return spotifyApiFail(e); }
});
ipcMain.handle('spotify:devices', async (_e, args) => {
  const owner = spotifyOwner(args);
  try {
    const data = await spotifyCall(owner, (tok) => spotifyMod.apiCalls.devices(tok));
    const devices = ((data && data.devices) || []).map((d) => ({ id: d.id, name: d.name, type: d.type, isActive: !!d.is_active, volume: d.volume_percent }));
    return { ok: true, devices, ownDeviceId: spotifyDeviceId };
  } catch (e) { return spotifyApiFail(e); }
});
function spotifyDeviceArg(args) {
  const d = String((args && args.deviceId) || '') || spotifyDeviceId;
  return d || undefined;
}
async function spotifyControl(owner, fn) {
  try { await spotifyCall(owner, fn); return { ok: true }; }
  catch (e) { return spotifyApiFail(e); }
}
ipcMain.handle('spotify:play', async (_e, args) => {
  const owner = spotifyOwner(args);
  const body = {};
  if (args && args.contextUri) body.context_uri = String(args.contextUri);
  if (args && Array.isArray(args.uris) && args.uris.length) body.uris = args.uris.map(String);
  if (args && args.offsetUri) body.offset = { uri: String(args.offsetUri) };
  else if (args && Number.isFinite(args.offsetPosition)) body.offset = { position: Math.max(0, Number(args.offsetPosition)) };
  return spotifyControl(owner, (tok) => spotifyMod.apiCalls.play(tok, spotifyDeviceArg(args), body));
});
ipcMain.handle('spotify:pause', async (_e, args) => spotifyControl(spotifyOwner(args), (tok) => spotifyMod.apiCalls.pause(tok, spotifyDeviceArg(args))));
ipcMain.handle('spotify:next', async (_e, args) => spotifyControl(spotifyOwner(args), (tok) => spotifyMod.apiCalls.next(tok, spotifyDeviceArg(args))));
ipcMain.handle('spotify:previous', async (_e, args) => spotifyControl(spotifyOwner(args), (tok) => spotifyMod.apiCalls.previous(tok, spotifyDeviceArg(args))));
ipcMain.handle('spotify:seek', async (_e, args) => spotifyControl(spotifyOwner(args), (tok) => spotifyMod.apiCalls.seek(tok, spotifyDeviceArg(args), Number((args && args.positionMs) || 0))));
ipcMain.handle('spotify:volume', async (_e, args) => spotifyControl(spotifyOwner(args), (tok) => spotifyMod.apiCalls.volume(tok, spotifyDeviceArg(args), Number((args && args.pct) || 0))));
ipcMain.handle('spotify:shuffle', async (_e, args) => spotifyControl(spotifyOwner(args), (tok) => spotifyMod.apiCalls.shuffle(tok, spotifyDeviceArg(args), !!(args && args.on))));
ipcMain.handle('spotify:repeat', async (_e, args) => {
  const mode = ['off', 'context', 'track'].includes(args && args.mode) ? args.mode : 'off';
  return spotifyControl(spotifyOwner(args), (tok) => spotifyMod.apiCalls.repeat(tok, spotifyDeviceArg(args), mode));
});
ipcMain.handle('spotify:transfer', async (_e, args) => {
  const deviceId = String((args && args.deviceId) || '') || spotifyDeviceId;
  if (!deviceId) return { ok: false, error: 'Das BCF-Home-Gerät ist noch nicht bereit – bitte einen Moment warten' };
  return spotifyControl(spotifyOwner(args), (tok) => spotifyMod.apiCalls.transfer(tok, deviceId, !!(args && args.play)));
});

/* ---------- Migration: alte Webview-Partitionen weg (einmalig) ------
   1.21.0 legte pro Konto eine eigene Spotify-Webview-Partition an
   (Webview-Session der Spotify-Webseite). Die fliegt in 2.1.0 raus:
   Beim ersten Start werden die Sessions geleert und die Partitions-
   Ordner gelöscht. Einmal-Flag in userData, damit es nie wieder
   läuft. Die neue SDK-Partition „persist:spotify-sdk" bleibt. */
async function migrateSpotifyPartitions210() {
  try {
    const flag = userFile('bcf-spotify-migration-210.done');
    if (fs.existsSync(flag)) return;
    const partsDir = path.join(app.getPath('userData'), 'Partitions');
    let names = [];
    try { names = fs.readdirSync(partsDir); } catch (e) { /* kein Ordner = nichts zu tun */ }
    const old = names.filter((n) => /^spotify-(b|c|f|edin|m)$/.test(n));
    for (const n of old) {
      try {
        const ses = session.fromPartition('persist:' + n);
        await ses.clearStorageData();
        await ses.clearCache().catch(() => {});
      } catch (e) { /* Session evtl. schon weg */ }
      try { fs.rmSync(path.join(partsDir, n), { recursive: true, force: true }); } catch (e) { /* Ordner evtl. gesperrt */ }
      diagLog('SPOTIFY', 'Migration 2.1.0: alte Webview-Partition „persist:' + n + '" entfernt');
    }
    try { fs.writeFileSync(flag, new Date().toISOString(), 'utf8'); } catch (e) {}
    if (old.length) diagLog('SPOTIFY', 'Migration 2.1.0 abgeschlossen: ' + old.length + ' alte Spotify-Partition(en) bereinigt');
  } catch (e) {
    diagLog('SPOTIFY', 'Migration 2.1.0 FEHLER (nicht kritisch): ' + String((e && e.message) || e));
  }
}

/* ---------- Widevine-CDM-Start (castLabs ECS) ----------
   components.whenReady() stößt das Laden des Widevine-CDM an. Gibt
   es auf Stock-Electron nicht (dort wirkungslos) – deshalb bewacht.
   Blockiert den Start NICHT (Promise läuft im Hintergrund). */
function startWidevineCdm() {
  try {
    const el = require('electron');
    if (el.components && typeof el.components.whenReady === 'function') {
      diagLog('SPOTIFY', 'Widevine-CDM wird geladen (castLabs-Komponenten) …');
      el.components.whenReady()
        .then(() => diagLog('SPOTIFY', 'Widevine-CDM bereit'))
        .catch((e) => diagLog('SPOTIFY', 'Widevine-CDM FEHLER: ' + String((e && e.message) || e)));
    } else {
      diagLog('SPOTIFY', 'Kein castLabs-Komponenten-System in diesem Electron – Widevine-Wiedergabe nicht möglich (ehrlicher Hinweis in der App)');
    }
  } catch (e) { /* CDM-Start darf die App nie blockieren */ }
}

/* =====================================================================
   STEAM-ANSCHLUSS (2.2.0, Biel) – Steam Web API
   ---------------------------------------------------------------------
   Ersetzt die alte Steam-Ansicht (News + Browser-Session-Hinweis aus
   1.12.0) durch einen eigenen Steam-Bereich mit echten Daten:
   - Der persönliche Steam-API-Key + die SteamID werden pro
     Launcher-Konto per Einrichtungs-Assistenten eingetippt und
     liegen safeStorage-verschlüsselt in bcf-steam.bin
     ({ [konto]: { apiKey, steamId, steamName } }) – getrennt pro
     Konto (Dauer-Regel), nie im Code, nie auf dem Server, der Key
     wird NIEMALS geloggt. Ohne System-Verschlüsselung ehrlich nur
     im Arbeitsspeicher (kein Klartext auf Platte).
   - Daten über die offizielle Steam Web API (steam.js): Profil,
     Level, zuletzt gespielt, Bibliothek, Freundesliste, Erfolge,
     Wunschliste (Store, nur ansehen). KEINE Käufe, KEINE Kauf-
     historie – Biel hat das ausdrücklich gekippt.
   - Spiele starten über den Steam-Client des PCs
     (steam://rungameid/<appid> per shell.openExternal).
   - Ehrliche Zustände: kein Key → Assistent; Profil privat → die
     API liefert nichts, die App sagt das und erklärt die nötige
     Steam-Einstellung; API-Fehler → Fehlerkarte mit Erneut-Knopf.
   ===================================================================== */
const steamMod = require('./steam.js');

let steamConns = {};
let steamConnsLoaded = false;
let steamPersistEncrypted = true;
function steamFile() { return userFile('bcf-steam.bin'); }
function loadSteamConns() {
  if (steamConnsLoaded) return;
  steamConnsLoaded = true;
  try {
    const f = steamFile();
    if (!fs.existsSync(f)) return;
    const buf = fs.readFileSync(f);
    let text = null;
    if (safeStorage.isEncryptionAvailable()) {
      try { text = safeStorage.decryptString(buf); } catch (e) { text = null; }
    }
    if (text == null) {
      diagLog('STEAM', 'Verbindungs-Datei vorhanden, aber nicht entschlüsselbar – Verbindungen werden ignoriert (bitte neu einrichten)');
      return;
    }
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === 'object') steamConns = parsed;
  } catch (e) { /* kaputte Datei darf den Start nicht blockieren */ }
}
function saveSteamConns() {
  try {
    if (!safeStorage.isEncryptionAvailable()) {
      steamPersistEncrypted = false;
      diagLog('STEAM', 'OFFENER PUNKT: safeStorage nicht verfügbar – Steam-Verbindungen werden NICHT auf Platte gespeichert (nur Arbeitsspeicher, kein Klartext)');
      return;
    }
    fs.writeFileSync(steamFile(), safeStorage.encryptString(JSON.stringify(steamConns)));
  } catch (e) {
    diagLog('STEAM', 'Verbindungs-Speichern fehlgeschlagen: ' + (e && e.message ? e.message : e));
  }
}
function steamOwner(args) {
  const o = args && args.owner;
  return ACCOUNT_IDS.includes(o) ? o : (currentAccountId || 'local');
}
function steamEntry(owner) {
  loadSteamConns();
  const e = steamConns[owner];
  return (e && e.apiKey && e.steamId) ? e : null;
}
function steamSetEntry(owner, entry) {
  loadSteamConns();
  if (entry) steamConns[owner] = entry;
  else delete steamConns[owner];
  saveSteamConns();
}
function steamNeedConn(owner) {
  const entry = steamEntry(owner);
  if (!entry) {
    const err = new Error('Steam ist für dieses Konto noch nicht eingerichtet – es fehlt der API-Key (Assistent im Steam-Bereich)');
    err.notConnected = true;
    throw err;
  }
  return entry;
}
function steamApiFail(e) {
  const msg = e && e.message ? e.message : String(e);
  return {
    ok: false,
    notConnected: !!(e && e.notConnected),
    keyInvalid: !!e && (e.status === 401 || e.status === 403 || e.code === 'http_401' || e.code === 'http_403'),
    error: msg
  };
}

ipcMain.handle('steam:getState', async (_e, args) => {
  const owner = steamOwner(args);
  const entry = steamEntry(owner);
  return {
    ok: true,
    connected: !!entry,
    steamId: entry ? entry.steamId : '',
    steamName: entry ? (entry.steamName || '') : '',
    persisted: steamPersistEncrypted
  };
});

/* Einrichtung: Key prüfen, SteamID (oder Vanity/Profil-Link)
   auflösen, Profil zur Bestätigung lesen, dann verschlüsselt
   pro Konto ablegen. Der Key selbst wird nie geloggt. */
ipcMain.handle('steam:setup', async (_e, args) => {
  const owner = steamOwner(args);
  let apiKey = '';
  try {
    apiKey = steamMod.validateApiKey(args && args.apiKey);
  } catch (e) {
    diagLog('STEAM', 'Assistent: API-Key wegen falschen Formats abgelehnt (Konto ' + owner + ')');
    return { ok: false, error: e.message };
  }
  let steamId = '';
  try {
    steamId = await steamMod.resolveSteamId(apiKey, args && args.idInput);
  } catch (e) {
    diagLog('STEAM', 'Assistent: SteamID-Auflösung fehlgeschlagen (Konto ' + owner + '): ' + (e && e.message ? e.message : e));
    return steamApiFail(e);
  }
  let profile = null;
  try { profile = await steamMod.mySummary(apiKey, steamId); } catch (e) { profile = null; }
  if (!profile) {
    diagLog('STEAM', 'Assistent: Profil zur SteamID nicht lesbar (Konto ' + owner + ') – Key oder ID passt nicht');
    return { ok: false, error: 'Steam hat zu dieser SteamID kein Profil geliefert – stimmen API-Key und SteamID/Profil-Link?' };
  }
  steamSetEntry(owner, { apiKey, steamId, steamName: profile.name || '' });
  diagLog('STEAM', 'Assistent: Verbindung eingerichtet (Konto ' + owner + ', Steam-Nutzer ' + (profile.name || steamId) + ', verschlüsselt gespeichert: ' + steamPersistEncrypted + ')');
  return { ok: true, steamId, profile, persisted: steamPersistEncrypted };
});

ipcMain.handle('steam:disconnect', async (_e, args) => {
  const owner = steamOwner(args);
  steamSetEntry(owner, null);
  diagLog('STEAM', 'Verbindung getrennt (Konto ' + owner + ') – nur Key + SteamID dieses Kontos wurden gelöscht');
  return { ok: true };
});

/* Übersicht: Profil + Level + zuletzt gespielt + Statistik aus der
   Bibliothek + „Wer spielt gerade was". Teil-Fehler bleiben ehrlich
   pro Abschnitt (partial), statt alles kippen zu lassen. */
ipcMain.handle('steam:overview', async (_e, args) => {
  const owner = steamOwner(args);
  let entry;
  try { entry = steamNeedConn(owner); } catch (e) { return steamApiFail(e); }
  const { apiKey, steamId } = entry;
  const safe = (p, dflt) => p.then(v => ({ v })).catch(e => ({ err: e, v: dflt }));
  const [profileR, levelR, recentR, ownedR, friendsR] = await Promise.all([
    safe(steamMod.mySummary(apiKey, steamId), null),
    safe(steamMod.steamLevel(apiKey, steamId), null),
    safe(steamMod.recentlyPlayed(apiKey, steamId, 10), []),
    safe(steamMod.ownedGames(apiKey, steamId), { available: false, games: [], total: 0 }),
    safe(steamMod.friends(apiKey, steamId), [])
  ]);
  if (profileR.err && !profileR.v) return steamApiFail(profileR.err);
  const profile = profileR.v;
  const owned = ownedR.v || { available: false, games: [], total: 0 };
  const games = owned.games || [];
  const totalMinutes = games.reduce((s, g) => s + (g.playtimeForever || 0), 0);
  const twoWeeksMinutes = games.reduce((s, g) => s + (g.playtime2Weeks || 0), 0);
  const top5 = games.slice().sort((a, b) => b.playtimeForever - a.playtimeForever).slice(0, 5);
  const friendList = friendsR.v || [];
  const playingNow = friendList.filter(f => f.inGame);
  /* Privat-Erkennung: Sichtbarkeit != 3 (öffentlich) ODER die
     Bibliothek kommt leer-privat zurück. Der Hinweis erklärt dann,
     was auf Steam auf „öffentlich" muss. */
  const isPrivate = !!profile && (profile.visibility !== 3 || !owned.available);
  if (profile && profile.name && entry.steamName !== profile.name) {
    steamSetEntry(owner, { apiKey, steamId, steamName: profile.name });
  }
  return {
    ok: true,
    profile,
    level: levelR.v,
    recent: recentR.v || [],
    stats: { totalMinutes, twoWeeksMinutes, totalGames: owned.total || games.length, top5 },
    playingNow,
    friendsCount: friendList.length,
    isPrivate,
    partial: {
      level: !!levelR.err, recent: !!recentR.err,
      library: !!ownedR.err || !owned.available, friends: !!friendsR.err
    }
  };
});

ipcMain.handle('steam:friends', async (_e, args) => {
  const owner = steamOwner(args);
  let entry;
  try { entry = steamNeedConn(owner); } catch (e) { return steamApiFail(e); }
  try {
    const friends = await steamMod.friends(entry.apiKey, entry.steamId);
    return { ok: true, friends };
  } catch (e) { return steamApiFail(e); }
});

/* Level eines Freundes für die Mini-Profilkarte (wird erst beim
   Öffnen der Karte geladen – nicht für die ganze Liste). */
ipcMain.handle('steam:friendLevel', async (_e, args) => {
  const owner = steamOwner(args);
  let entry;
  try { entry = steamNeedConn(owner); } catch (e) { return steamApiFail(e); }
  const sid = String((args && args.steamId) || '');
  if (!steamMod.isSteamId64(sid)) return { ok: false, error: 'Ungültige SteamID' };
  try {
    const level = await steamMod.steamLevel(entry.apiKey, sid);
    return { ok: true, level };
  } catch (e) { return steamApiFail(e); }
});

ipcMain.handle('steam:library', async (_e, args) => {
  const owner = steamOwner(args);
  let entry;
  try { entry = steamNeedConn(owner); } catch (e) { return steamApiFail(e); }
  try {
    const owned = await steamMod.ownedGames(entry.apiKey, entry.steamId);
    return { ok: true, available: owned.available, games: owned.games, total: owned.total };
  } catch (e) { return steamApiFail(e); }
});

ipcMain.handle('steam:achievements', async (_e, args) => {
  const owner = steamOwner(args);
  let entry;
  try { entry = steamNeedConn(owner); } catch (e) { return steamApiFail(e); }
  const appId = String((args && args.appId) || '');
  if (!/^\d+$/.test(appId)) return { ok: false, error: 'Ungültige Spiel-ID' };
  try {
    const r = await steamMod.gameAchievements(entry.apiKey, entry.steamId, appId);
    return Object.assign({ ok: true }, r);
  } catch (e) { return steamApiFail(e); }
});

ipcMain.handle('steam:wishlist', async (_e, args) => {
  const owner = steamOwner(args);
  let entry;
  try { entry = steamNeedConn(owner); } catch (e) { return steamApiFail(e); }
  try {
    const r = await steamMod.wishlist(entry.steamId);
    return { ok: true, available: r.available, items: r.items };
  } catch (e) { return steamApiFail(e); }
});

/* Spiel über den Steam-Client starten / Store-Seite im Client
   öffnen – die Links baut steam.js (steam://rungameid/<appid>). */
ipcMain.handle('steam:launch', async (_e, args) => {
  const appId = String((args && args.appId) || '');
  if (!/^\d+$/.test(appId)) return { ok: false, error: 'Ungültige Spiel-ID' };
  const url = steamMod.launchUrl(appId);
  try {
    await shell.openExternal(url);
    diagLog('STEAM', 'Spiel-Start an den Steam-Client übergeben (App ' + appId + ')');
    return { ok: true, url };
  } catch (e) {
    return { ok: false, error: 'Der Steam-Client konnte nicht geöffnet werden: ' + (e && e.message ? e.message : e) };
  }
});
ipcMain.handle('steam:openStore', async (_e, args) => {
  const appId = String((args && args.appId) || '');
  if (!/^\d+$/.test(appId)) return { ok: false, error: 'Ungültige Spiel-ID' };
  const url = steamMod.storeUrl(appId);
  try {
    await shell.openExternal(url);
    return { ok: true, url };
  } catch (e) {
    return { ok: false, error: 'Der Steam-Client konnte nicht geöffnet werden: ' + (e && e.message ? e.message : e) };
  }
});


// --- App-Start -----------------------------------------------------------

/* 1.11.0, Punkt 9 / 1.12.0-Erweiterung: Links, die eine eingebettete
   Browser-Ansicht (webview) in einem NEUEN Fenster oeffnen wollen,
   folgen dem Schalter in der Browser-Leiste ("Links in eigenem
   Fenster oeffnen", Pro-Konto-Zustand meldet der Renderer):
   AN  = eigenes Pop-out-Fenster in der App (wie Gmail-Assistent),
   AUS = neuer Tab im Browser-Bereich (Event an den Renderer).
   Vor 1.12.0 gingen sie stattdessen in den echten Standard-Browser;
   dafuer bleibt der Button "↗️ Browser" in der Leiste bestehen. */
app.on('web-contents-created', (e, contents) => {
  if (contents.getType() === 'webview') {
    contents.setWindowOpenHandler(({ url }) => {
      if (/^https?:\/\//i.test(url)) {
        if (browserLinkPopout) {
          openBrowserPopout(url);
        } else if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('browser:open-tab', { url });
        }
      }
      return { action: 'deny' };
    });
  }
});

app.whenReady().then(() => {
  // Sitzungs-Trennlinie im Diagnose-Log: neuer App-Start ist klar erkennbar.
  diagLog('START', '================================================================');
  diagLog('START', 'BCF-Home ' + app.getVersion() + ' gestartet · OS: ' + os.platform() + ' ' + os.release() + ' (' + os.arch() + ') · userData: ' + app.getPath('userData') + ' · Logdatei: ' + LOG_FILE);
  clearLoginLocksOnStart();
  setupBrowserSession();
  /* 2.1.0: Widevine-CDM-Ladung anstoßen (Spotify-Wiedergabe) und die
     alten Webview-Partitionen einmalig bereinigen – beides läuft im
     Hintergrund und blockiert den Start nicht. */
  startWidevineCdm();
  migrateSpotifyPartitions210();
  createMainWindow();
  // Server-Gesundheits-Check beim Start (nur ins Log, blockiert nichts).
  backend.ping()
    .then((p) => diagLog('HEALTH', 'Server-Check beim Start: ' + (p.ok ? 'erreichbar (' + p.ms + ' ms)' : 'NICHT erreichbar – ' + (p.error || 'unbekannt'))))
    .catch(() => {});
  // Bei jedem Start die installierte Version gegen GitHub prüfen.
  checkForUpdates();
  // Zusätzlich alle 30 Sekunden im Hintergrund prüfen (1.25.0, Biel:
  // schneller finden), damit ein neu veröffentlichtes Update auch bei
  // laufender App praktisch sofort aufploppt.
  setInterval(checkForUpdates, 30 * 1000);
  /* 1.25.0: ZWEITFENSTER-Herzschlag (nur in der Zweit-Instanz):
     Status-Datei frisch halten (offen + aktuelles Konto fuer die
     Anzeige im Hauptfenster) und auf die Nebeneinander-Anordnung
     reagieren (rechte Bildschirmhaelfte). */
  if (SECOND_INSTANCE) {
    zweitWriteStatus(true);
    let lastArrange = 0;
    try { lastArrange = JSON.parse(fs.readFileSync(ZWEIT_ARRANGE_FILE, 'utf8')).at || 0; } catch (e) {}
    setInterval(() => {
      zweitWriteStatus(true);
      try {
        const a = JSON.parse(fs.readFileSync(ZWEIT_ARRANGE_FILE, 'utf8'));
        if (a && a.at && a.at > lastArrange) {
          lastArrange = a.at;
          const wa = screen.getPrimaryDisplay().workArea;
          if (mainWindow && !mainWindow.isDestroyed()) {
            if (mainWindow.isMaximized()) mainWindow.unmaximize();
            mainWindow.setBounds({ x: wa.x + Math.floor(wa.width / 2), y: wa.y, width: wa.width - Math.floor(wa.width / 2), height: wa.height });
            mainWindow.focus();
          }
        }
      } catch (e) { /* keine Anordnung offen – normal */ }
    }, 2000);
    diagLog('ZWEIT', 'Zweit-Instanz bereit (eigener userData: ' + app.getPath('userData') + ')');
  }
});

/* Beim Schließen der App den Status ehrlich auf „Offline" fallen lassen:
   last_seen_at wird (wie beim Abmelden) zurückdatiert, damit die anderen
   sofort „Offline · Zuletzt online …" sehen statt eines veralteten
   „Online". Das ist ein Best-Effort-Versuch ohne Warten – selbst wenn der
   Aufruf das Beenden nicht mehr schafft, greift die Absicherung in der
   Anzeige: Eine Presence-Zeile gilt nur 70 s als „frisch" (statusOf),
   danach zeigt sie ohnehin Offline + zuletzt online. */
let quitPresenceSent = false;
app.on('before-quit', () => {
  if (quitPresenceSent) return;
  quitPresenceSent = true;
  if (backend.loggedIn && currentAccountId) {
    diagLog('PRESENCE', 'App wird geschlossen – Status wird auf Offline gesetzt (last_seen zurückdatiert)');
    backend.upsertPresence(currentAccountId, {
      last_seen_at: new Date(Date.now() - 10 * 60 * 1000).toISOString()
    }).then((r) => diagLog('PRESENCE', 'Offline-Setzen beim Schließen: ' + (r && r.ok ? 'ok' : 'nicht durchgekommen – Anzeige fällt per 70-s-Frische-Regel auf Offline')))
      .catch(() => diagLog('PRESENCE', 'Offline-Setzen beim Schließen fehlgeschlagen – Anzeige fällt per 70-s-Frische-Regel auf Offline'));
  }
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) createMainWindow();
});
