const { app, BrowserWindow, ipcMain } = require('electron');
const path = require('path');
const { autoUpdater } = require('electron-updater');

// Update-Quelle: GitHub-Releases (bielrgb / BCF-Home, siehe package.json
// unter "build.publish"). Geprüft wird bei JEDEM Start und danach alle
// 60 Sekunden im Hintergrund – ein neu veröffentlichtes Update wird also
// auch bei laufender App praktisch sofort gefunden.
// Ablauf (seit 1.0.9 VOLLAUTOMATISCH): Sobald ein Update da ist, lädt es
// von selbst herunter, installiert sich still (ohne Installations-Klicks)
// und die App startet von selbst in die neue Version neu. Kein einziger
// Knopfdruck nötig. Ein nicht schließbares Info-Fenster zeigt nur den
// Download-Fortschritt an.
autoUpdater.autoDownload = true; // Download startet sofort von selbst
autoUpdater.autoInstallOnAppQuit = true;

let mainWindow = null;
let updateWindow = null;
let updateWindowAllowedToClose = false;
// Aktuell aktives Design der Hauptoberfläche (Farben + Schrift), wird von
// der UI per IPC gemeldet und ans Update-Fenster übergeben, damit es im
// gleichen Thema erscheint. Ohne Meldung gilt in update.html „Kohle".
let uiTheme = null;

function appIcon() {
  return path.join(__dirname, 'build', 'icon.png');
}

function createMainWindow() {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 1024,
    minHeight: 640,
    backgroundColor: '#171310',
    autoHideMenuBar: true,
    icon: appIcon(),
    title: 'BCF-Home',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false
    }
  });
  mainWindow.loadFile(path.join(__dirname, 'app', 'index.html'));
}

function openUpdateWindow(version) {
  if (updateWindow) {
    updateWindow.focus();
    return;
  }
  updateWindowAllowedToClose = false;
  updateWindow = new BrowserWindow({
    width: 480,
    height: 340,
    resizable: false,
    maximizable: false,
    minimizable: false,
    closable: false, // kein X – reines Info-Fenster, Update läuft automatisch
    alwaysOnTop: true,
    backgroundColor: '#171310',
    autoHideMenuBar: true,
    parent: mainWindow,
    modal: true, // blockiert das Hauptfenster, egal was der Nutzer gerade tut
    icon: appIcon(),
    title: 'BCF-Home Update',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false
    }
  });
  // Design-Werte (Farben + Schrift) als Query-Parameter mitgeben, damit das
  // Update-Fenster im aktuell aktiven Thema der App erscheint.
  updateWindow.loadFile(
    path.join(__dirname, 'update.html'),
    uiTheme ? { query: uiTheme } : undefined
  );
  updateWindow.webContents.on('did-finish-load', () => {
    updateWindow.webContents.send('update-status', {
      state: 'available',
      version
    });
  });
  updateWindow.on('close', (event) => {
    if (!updateWindowAllowedToClose) event.preventDefault();
  });
  updateWindow.on('closed', () => {
    updateWindow = null;
  });
}

function sendUpdateStatus(payload) {
  if (updateWindow && !updateWindow.isDestroyed()) {
    updateWindow.webContents.send('update-status', payload);
  }
}

function checkForUpdates() {
  if (app.isPackaged) {
    autoUpdater.checkForUpdates().catch(() => {});
  }
}

// --- Update-Ablauf -------------------------------------------------------

autoUpdater.on('update-available', (info) => {
  // Direkt Bescheid sagen, egal was der Nutzer gerade in der App macht.
  openUpdateWindow(info.version);
});

autoUpdater.on('download-progress', (progress) => {
  sendUpdateStatus({ state: 'downloading', percent: Math.round(progress.percent) });
});

autoUpdater.on('update-downloaded', (info) => {
  // Download ist fertig: kurz den Hinweis zeigen (ca. 3 Sekunden), dann
  // automatisch installieren und neu starten – ganz ohne Zutun.
  // quitAndInstall(true, true): isSilent = true → der NSIS-Installer läuft
  // komplett still, KEINE Assistenten-Seiten („Wird installiert …" /
  // „Fertigstellen") werden gezeigt; isForceRunAfter = true → die App
  // startet danach von selbst in die neue Version.
  sendUpdateStatus({ state: 'downloaded', version: info.version });
  setTimeout(() => {
    // Info-Fenster darf jetzt schließen, damit es den App-Abschied für die
    // Installation nicht blockiert.
    updateWindowAllowedToClose = true;
    autoUpdater.quitAndInstall(true, true);
  }, 3000);
});

autoUpdater.on('error', (err) => {
  // Fehler bei der Prüfung (z. B. kein Netz) bleiben still –
  // die App startet normal weiter.
  console.error('Update-Fehler:', err == null ? 'unbekannt' : err.message);
});

// „Nach Updates suchen" aus den Einstellungen der Oberfläche –
// nutzt denselben vollautomatischen Ablauf (finden → laden → still
// installieren → Neustart), ganz ohne Knopfdruck.
ipcMain.on('check-for-updates', () => {
  checkForUpdates();
});

// Aktives Design der Hauptoberfläche (Farben + Schrift) entgegennehmen,
// damit das Update-Fenster im gleichen Thema erscheint.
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

// --- App-Start -----------------------------------------------------------

app.whenReady().then(() => {
  createMainWindow();
  // Bei jedem Start die installierte Version gegen GitHub prüfen.
  checkForUpdates();
  // Zusätzlich alle 60 Sekunden im Hintergrund prüfen, damit ein neu
  // veröffentlichtes Update auch bei laufender App praktisch sofort aufploppt.
  setInterval(checkForUpdates, 60 * 1000);
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) createMainWindow();
});
