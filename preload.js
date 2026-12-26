const { contextBridge, ipcRenderer } = require('electron');

// Sichere Brücke für das Update-Fenster (update.html): nur Status
// empfangen. Das Fenster ist ein reines Info-Fenster – Updates laufen
// vollautomatisch, es gibt keine Knöpfe mehr.
contextBridge.exposeInMainWorld('updateAPI', {
  onStatus: (callback) => ipcRenderer.on('update-status', (_event, data) => callback(data))
});

// Sichere Brücke für die Hauptoberfläche (app/index.html):
// „Nach Updates suchen" aus den Einstellungen, „Jetzt neu starten" aus der
// Neustart-Leiste und die Meldung des aktiven Designs (Farben + Schrift),
// damit das Update-Fenster im gleichen Thema erscheint.
contextBridge.exposeInMainWorld('bcfAPI', {
  checkForUpdates: () => ipcRenderer.send('check-for-updates'),
  relaunch: () => ipcRenderer.send('app-relaunch'),
  sendTheme: (theme) => ipcRenderer.send('ui-theme', theme)
});
