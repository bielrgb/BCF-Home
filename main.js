const { app, BrowserWindow, ipcMain } = require('electron');
const path = require('path');
const { autoUpdater } = require('electron-updater');

// Update-Quelle: GitHub-Releases (bielrgb / BCF-Home, siehe package.json
// unter "build.publish"). Geprüft wird bei JEDEM Start.
// Ablauf (von Biel festgelegt): Sobald ein Update da ist, erscheint ein
// blockierendes Fenster – der Nutzer kann nur „Update" (lädt automatisch
// herunter und installiert) oder „Später" wählen. Kein Wegklicken.
autoUpdater.autoDownload = false; // Start erst per „Update"-Knopf
autoUpdater.autoInstallOnAppQuit = true;

let mainWindow = null;
let updateWindow = null;
let updateWindowAllowedToClose = false;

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
    closable: false, // kein X – nur „Update" oder „Später"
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
  updateWindow.loadFile(path.join(__dirname, 'update.html'));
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

function closeUpdateWindow() {
  updateWindowAllowedToClose = true;
  if (updateWindow && !updateWindow.isDestroyed()) updateWindow.close();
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
  // „Update" wurde gedrückt und der Download ist fertig:
  // automatisch installieren (App startet dafür einmal neu).
  sendUpdateStatus({ state: 'downloaded', version: info.version });
  setTimeout(() => autoUpdater.quitAndInstall(), 1200);
});

autoUpdater.on('error', (err) => {
  // Fehler bei der Prüfung (z. B. kein Netz) bleiben still –
  // die App startet normal weiter.
  console.error('Update-Fehler:', err == null ? 'unbekannt' : err.message);
});

// Knöpfe im Update-Fenster
ipcMain.on('update-download', () => {
  sendUpdateStatus({ state: 'downloading', percent: 0 });
  autoUpdater.downloadUpdate().catch(() => {});
});

ipcMain.on('update-later', () => {
  closeUpdateWindow();
});

// „Nach Updates suchen" aus den Einstellungen der Oberfläche
ipcMain.on('check-for-updates', () => {
  checkForUpdates();
});

// --- App-Start -----------------------------------------------------------

app.whenReady().then(() => {
  createMainWindow();
  // Bei jedem Start die installierte Version gegen GitHub prüfen.
  checkForUpdates();
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) createMainWindow();
});
