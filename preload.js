const { contextBridge, ipcRenderer } = require('electron');

// Sichere Brücke für das Update-Fenster (update.html)
contextBridge.exposeInMainWorld('updateAPI', {
  onStatus: (callback) => ipcRenderer.on('update-status', (_event, data) => callback(data)),
  download: () => ipcRenderer.send('update-download'),
  later: () => ipcRenderer.send('update-later')
});

// Sichere Brücke für die Hauptoberfläche (app/index.html):
// nur „Nach Updates suchen" aus den Einstellungen.
contextBridge.exposeInMainWorld('bcfAPI', {
  checkForUpdates: () => ipcRenderer.send('check-for-updates')
});
