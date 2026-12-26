const { contextBridge, ipcRenderer } = require('electron');

// Sichere Brücke für das Update-Fenster (update.html): nur Status
// empfangen. Das Fenster ist ein reines Info-Fenster – der Download läuft
// automatisch, installiert wird erst per Button in der Hauptoberfläche.
contextBridge.exposeInMainWorld('updateAPI', {
  onStatus: (callback) => ipcRenderer.on('update-status', (_event, data) => callback(data))
});

// Sichere Brücke für die Hauptoberfläche (app/index.html) und das
// Admin-Fenster (app/admin.html):
// - Update-Funktionen (Prüfen, Neustart-Button, Design-Meldung)
// - Backend (ab 1.1.0): feste, kleine IPC-API zum Supabase-Server.
//   Die Oberfläche bekommt KEINEN Datenbank-Rohzugriff und KEINEN
//   service_role-Key – nur diese definierten Aufrufe über den
//   Main-Prozess, der die Session (Tokens) verschlüsselt verwahrt.
const backendInvoke = (channel) => (...args) => ipcRenderer.invoke(channel, args[0] || {});

contextBridge.exposeInMainWorld('bcfAPI', {
  checkForUpdates: () => ipcRenderer.send('check-for-updates'),
  relaunch: () => ipcRenderer.send('app-relaunch'),
  sendTheme: (theme) => ipcRenderer.send('ui-theme', theme),
  onUpdateReady: (callback) => ipcRenderer.on('update-ready', (_event, data) => callback(data)),
  installUpdate: () => ipcRenderer.send('install-update'),
  backend: {
    login: (username, password, remember) => ipcRenderer.invoke('backend:login', { username, password, remember }),
    restore: () => ipcRenderer.invoke('backend:restore'),
    logout: () => ipcRenderer.invoke('backend:logout'),
    pull: () => ipcRenderer.invoke('backend:pull'),
    pullChats: () => ipcRenderer.invoke('backend:pullChats'),
    heartbeat: () => ipcRenderer.invoke('backend:heartbeat'),
    setPresence: (status) => ipcRenderer.invoke('backend:setPresence', { status }),
    setTyping: (partner) => ipcRenderer.invoke('backend:setTyping', { partner }),
    pushSettings: (settings) => ipcRenderer.invoke('backend:pushSettings', { settings }),
    updateProfile: (data) => ipcRenderer.invoke('backend:updateProfile', data || {}),
    changePassword: (newPassword) => ipcRenderer.invoke('backend:changePassword', { newPassword }),
    sendMessage: (chatId, body, clientId) => ipcRenderer.invoke('backend:sendMessage', { chatId, body, clientId }),
    markRead: (chatId) => ipcRenderer.invoke('backend:markRead', { chatId }),
    sendSuggestionText: (body) => ipcRenderer.invoke('backend:sendSuggestionText', { body }),
    sendSuggestionVoice: (base64, duration) => ipcRenderer.invoke('backend:sendSuggestionVoice', { base64, duration }),
    uploadAvatar: (base64, ext) => ipcRenderer.invoke('backend:uploadAvatar', { base64, ext }),
    listDevices: () => ipcRenderer.invoke('backend:listDevices'),
    removeDevice: (id) => ipcRenderer.invoke('backend:removeDevice', { id }),
    setPin: (data) => ipcRenderer.invoke('backend:setPin', data || {}),
    deleteMyPin: () => ipcRenderer.invoke('backend:deleteMyPin'),
    openAdmin: () => ipcRenderer.invoke('backend:openAdmin'),
    adminData: () => ipcRenderer.invoke('backend:adminData'),
    adminResetPassword: (target, newPassword) => ipcRenderer.invoke('backend:adminResetPassword', { target, newPassword }),
    adminRevoke: (target) => ipcRenderer.invoke('backend:adminRevoke', { target }),
    adminResetSettings: (target) => ipcRenderer.invoke('backend:adminResetSettings', { target }),
    adminResetPin: (target) => ipcRenderer.invoke('backend:adminResetPin', { target }),
    setSuggestionState: (id, state) => ipcRenderer.invoke('backend:setSuggestionState', { id, state })
  }
});
