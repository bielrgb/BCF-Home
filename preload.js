const { contextBridge, ipcRenderer } = require('electron');

// Sichere Brücke für das Update-Fenster (update.html): nur Status
// empfangen. Das Fenster ist ein reines Info-Fenster – der Download läuft
// automatisch, installiert wird erst per Button in der Hauptoberfläche.
contextBridge.exposeInMainWorld('updateAPI', {
  onStatus: (callback) => ipcRenderer.on('update-status', (_event, data) => callback(data))
});

// Sichere Brücke für die Hauptoberfläche (app/index.html):
// „Nach Updates suchen" aus den Einstellungen, „Jetzt neu starten" aus der
// Neustart-Leiste, die Meldung des aktiven Designs (Farben + Schrift),
// damit das Update-Fenster im gleichen Thema erscheint, und seit 1.0.12:
// „Update bereit"-Meldung (zeigt den orangen Neustart-Button unten links)
// plus der Installations-Aufruf bei Klick auf diesen Button.
contextBridge.exposeInMainWorld('bcfAPI', {
  checkForUpdates: () => ipcRenderer.send('check-for-updates'),
  relaunch: () => ipcRenderer.send('app-relaunch'),
  sendTheme: (theme) => ipcRenderer.send('ui-theme', theme),
  onUpdateReady: (callback) => ipcRenderer.on('update-ready', (_event, data) => callback(data)),
  installUpdate: () => ipcRenderer.send('install-update')
});
