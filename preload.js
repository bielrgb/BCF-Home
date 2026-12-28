const { contextBridge, ipcRenderer } = require('electron');

// (Bis 1.21.x: eigene updateAPI-Brücke für das separate Update-
// Fenster update.html. AB 1.22.0 ist die Update-Anzeige ein Overlay
// im Hauptfenster – sie nutzt die bcfAPI unten (onUpdatePanel,
// updatePanelLater, installUpdate). Die alte Brücke ist entfernt,
// update.html wird nicht mehr geöffnet.)

// Sichere Brücke für die Hauptoberfläche (app/index.html) und das
// Admin-Fenster (app/admin.html):
// - Update-Funktionen (Prüfen, Neustart-Button, Design-Meldung)
// - Backend (ab 1.1.0): feste, kleine IPC-API zum Supabase-Server.
//   Die Oberfläche bekommt KEINEN Datenbank-Rohzugriff und KEINEN
//   service_role-Key – nur diese definierten Aufrufe über den
//   Main-Prozess, der die Session (Tokens) verschlüsselt verwahrt.
const backendInvoke = (channel) => (...args) => ipcRenderer.invoke(channel, args[0] || {});

// Sichere Brücke für das Freunde-Fenster (app/friends.html,
// 1.12.0-Vorbereitung) und das Hauptfenster: Das Hauptfenster öffnet
// das Fenster mit den echten Daten (open) und schiebt Änderungen nach
// (update); das Freunde-Fenster holt den letzten Stand (getData),
// abonniert Updates (onData) und meldet „Chat öffnen" (openChat) bzw.
// „Schließen" (close, ESC-Taste) zurück. Das Hauptfenster empfängt
// die Chat-Öffnen-Meldung über onOpenChat.
contextBridge.exposeInMainWorld('friendsAPI', {
  open: (data) => ipcRenderer.invoke('friends:open', data || {}),
  update: (data) => ipcRenderer.send('friends:update', data || {}),
  getData: () => ipcRenderer.invoke('friends:getData'),
  onData: (callback) => ipcRenderer.on('friends:data', (_event, data) => callback(data)),
  openChat: (id) => ipcRenderer.send('friends:openChat', { id }),
  close: () => ipcRenderer.send('friends:close'),
  onOpenChat: (callback) => ipcRenderer.on('friends:open-chat', (_event, data) => callback(data)),
  /* 1.22.0: Mehr Aktionen aus dem Freunde-Fenster (Rechtsklick-Menü
     + eigener Status). Das Hauptfenster fuehrt sie mit denselben
     Funktionen aus wie in der App selbst (Anpinnen, Stumm, Erinnerung,
     setMyStatus) und schiebt danach den frischen Stand zurueck. */
  pinChat: (id) => ipcRenderer.send('friends:pinChat', { id }),
  muteChat: (id) => ipcRenderer.send('friends:muteChat', { id }),
  remind: (id) => ipcRenderer.send('friends:remind', { id }),
  setStatus: (status) => ipcRenderer.send('friends:setStatus', { status }),
  onPinChat: (callback) => ipcRenderer.on('friends:pin-chat', (_event, data) => callback(data)),
  onMuteChat: (callback) => ipcRenderer.on('friends:mute-chat', (_event, data) => callback(data)),
  onRemind: (callback) => ipcRenderer.on('friends:remind-me', (_event, data) => callback(data)),
  onSetStatus: (callback) => ipcRenderer.on('friends:set-status', (_event, data) => callback(data))
});

contextBridge.exposeInMainWorld('bcfAPI', {
  // Diagnose-Log (seit 1.1.1): Die Oberfläche meldet Boot-/Login-Schritte
  // an den Main-Prozess, der sie nach %TEMP%\BCF-Home-Log.txt schreibt.
  // Nur kurze Schritt-Texte schicken – niemals Passwörter oder Inhalte.
  log: (msg) => ipcRenderer.send('diag:log', String(msg == null ? '' : msg).slice(0, 300)),
  // Fehler-Bericht (seit 1.1.2): Die Oberfläche holt sich die letzten
  // Zeilen der Diagnose-Logdatei vom Main-Prozess (nur Lesen, zum
  // Anhaengen an eine Support-Nachricht bzw. zum Vormerken ohne Login).
  getLogTail: (maxLines) => ipcRenderer.invoke('diag:logTail', { maxLines: maxLines || 500 }),
  checkForUpdates: () => ipcRenderer.send('check-for-updates'),
  // Display-Erkennung (ab 1.11.0, Punkt 13): echtes Display des
  // Geraets aus dem Main-Prozess (Electron screen) – Aufloesung,
  // Skalierung, Laptop/PC-Heuristik fuer die Auto-Anpassung.
  displayInfo: () => ipcRenderer.invoke('app:displayInfo'),
  // App-Version (ab 1.11.0): echte Version aus dem Main-Prozess
  // (app.getVersion() = package.json) – u. a. fuer die Start-Animation,
  // damit dort nie eine hart eingetragene Nummer stehen muss.
  getVersion: () => ipcRenderer.invoke('app:getVersion'),
  // Browser-Bereich (ab 1.12.0-Vorbereitung): Pop-out-Fenster fuer
  // Tabs/Links, Link-Verhalten (Fenster vs. neuer Tab) und das Event,
  // mit dem der Main-Prozess einen Fenster-Link als neuen Tab an die
  // Oberflaeche meldet (Schalter steht auf AUS).
  browser: {
    popout: (url, title) => ipcRenderer.invoke('browser:popout', { url, title }),
    setLinkPopout: (on) => ipcRenderer.send('browser:setLinkPopout', !!on),
    onOpenTab: (callback) => ipcRenderer.on('browser:open-tab', (_event, data) => callback(data)),
    // Steam/Xbox (1.12.0-Vorbereitung): ehrlicher Session-Status
    // (Cookie-Nachweis im Main-Prozess, KEINE Zugangsdaten hier) und
    // „Trennen" = Session des Dienstes im Browser loeschen.
    serviceStatus: () => ipcRenderer.invoke('browser:serviceStatus'),
    clearServiceSession: (service) => ipcRenderer.invoke('browser:clearServiceSession', { service }),
    onDownloadDone: (callback) => ipcRenderer.on('browser:download-done', (_event, data) => callback(data))
  },
  // AdBlocker (ab 1.12.0-Vorbereitung): Zustand an den Main-Prozess
  // melden (wirkt auf der Browser-Session), Gesamtzahl geblockter
  // Elemente abfragen und laufende Zaehler-Updates empfangen.
  adblock: {
    setEnabled: (on) => ipcRenderer.send('adblock:setEnabled', !!on),
    getState: () => ipcRenderer.invoke('adblock:getState'),
    onCount: (callback) => ipcRenderer.on('adblock:count', (_event, data) => callback(data))
  },
  notify: (title, body) => ipcRenderer.invoke('app:notify', { title, body }),
  relaunch: () => ipcRenderer.send('app-relaunch'),
  sendTheme: (theme) => ipcRenderer.send('ui-theme', theme),
  onUpdateReady: (callback) => ipcRenderer.on('update-ready', (_event, data) => callback(data)),
  onUpdatePrompt: (callback) => ipcRenderer.on('update-prompt', (_event, data) => callback(data)),
  updatePromptAnswer: (yes, version) => ipcRenderer.send('update-prompt-answer', { yes: !!yes, version: String(version || '') }),
  // Update-Anzeige IN der App (ab 1.22.0): Der Main meldet „open"
  // (nach „Ja" in der Anfrage) und reicht die Änderungsliste per
  // „notes" nach; „Später" in der Anzeige läuft über updatePanelLater.
  onUpdatePanel: (callback) => ipcRenderer.on('update-panel', (_event, data) => callback(data)),
  updatePanelLater: (version) => ipcRenderer.send('update-panel-later', { version: String(version || '') }),
  installUpdate: () => ipcRenderer.send('install-update'),
  // Eigene Fenster-Knöpfe der rahmenlosen Titelleiste (ab 1.25.0) –
  // wirken immer auf das Fenster, in dem geklickt wird.
  winMinimize: () => ipcRenderer.send('win:minimize'),
  winToggleMaximize: () => ipcRenderer.send('win:toggleMaximize'),
  winClose: () => ipcRenderer.send('win:close'),
  onWinMaxState: (callback) => ipcRenderer.on('window-max-state', (_event, maximized) => callback(maximized)),
  // Admin-Zweitfenster (ab 1.25.0): eigener Prozess mit eigener
  // Anmeldung – Öffnen, Status (offen + Konto), in den Vordergrund
  // holen, beide Fenster nebeneinander anordnen.
  openSecondWindow: () => ipcRenderer.invoke('app:openSecondWindow'),
  secondWindowStatus: () => ipcRenderer.invoke('app:secondWindowStatus'),
  focusSecondWindow: () => ipcRenderer.invoke('app:focusSecondWindow'),
  arrangeWindows: () => ipcRenderer.invoke('app:arrangeWindows'),
  // Performance-Scan (ab 1.25.0): echte Prozess-/Speicher-Werte.
  perfInfo: () => ipcRenderer.invoke('app:perfInfo'),
  // Gmail-Anschluss (ab 1.1.3): echter Abruf über die Gmail-API.
  // Die Oberfläche bekommt KEINE Tokens zu sehen – OAuth, Token-Ablage
  // (safeStorage-verschlüsselt) und alle Google-Aufrufe laufen im
  // Main-Prozess. Hier gibt es nur diese festen Aufrufe + Fortschritt.
  gmail: {
    status: (owner) => ipcRenderer.invoke('gmail:status', { owner }),
    getConfig: () => ipcRenderer.invoke('gmail:getConfig'),
    setConfig: (cfg) => ipcRenderer.invoke('gmail:setConfig', cfg || {}),
    connect: (owner, addr) => ipcRenderer.invoke('gmail:connect', { owner, addr }),
    disconnect: (owner, addr) => ipcRenderer.invoke('gmail:disconnect', { owner, addr }),
    fetchPage: (args) => ipcRenderer.invoke('gmail:fetchPage', args || {}),
    getBody: (owner, addr, gid) => ipcRenderer.invoke('gmail:getBody', { owner, addr, gid }),
    cancelFetch: () => ipcRenderer.invoke('gmail:cancelFetch'),
    onProgress: (callback) => ipcRenderer.on('gmail:progress', (_event, data) => callback(data))
  },
  // Spotify-Anschluss (ab 2.1.0): Web Playback SDK + Web API.
  // Die Oberfläche bekommt KEINE Tokens zu sehen – OAuth + PKCE,
  // Token-Ablage (safeStorage-verschlüsselt, pro Launcher-Konto)
  // und alle Spotify-Aufrufe laufen im Main-Prozess. Die Client-ID
  // nimmt der Einrichtungs-Assistent entgegen (getConfig/setConfig).
  spotify: {
    getConfig: () => ipcRenderer.invoke('spotify:getConfig'),
    setConfig: (cfg) => ipcRenderer.invoke('spotify:setConfig', cfg || {}),
    status: (owner) => ipcRenderer.invoke('spotify:status', { owner }),
    connect: (owner) => ipcRenderer.invoke('spotify:connect', { owner }),
    disconnect: (owner) => ipcRenderer.invoke('spotify:disconnect', { owner }),
    ensurePlayer: () => ipcRenderer.invoke('spotify:ensurePlayer'),
    playlists: (owner) => ipcRenderer.invoke('spotify:playlists', { owner }),
    playlistTracks: (owner, id, offset) => ipcRenderer.invoke('spotify:playlistTracks', { owner, id, offset }),
    liked: (owner, offset) => ipcRenderer.invoke('spotify:liked', { owner, offset }),
    search: (owner, q) => ipcRenderer.invoke('spotify:search', { owner, q }),
    playerState: (owner) => ipcRenderer.invoke('spotify:playerState', { owner }),
    queue: (owner) => ipcRenderer.invoke('spotify:queue', { owner }),
    devices: (owner) => ipcRenderer.invoke('spotify:devices', { owner }),
    play: (owner, args) => ipcRenderer.invoke('spotify:play', Object.assign({ owner }, args || {})),
    pause: (owner, args) => ipcRenderer.invoke('spotify:pause', Object.assign({ owner }, args || {})),
    next: (owner, args) => ipcRenderer.invoke('spotify:next', Object.assign({ owner }, args || {})),
    previous: (owner, args) => ipcRenderer.invoke('spotify:previous', Object.assign({ owner }, args || {})),
    seek: (owner, positionMs, args) => ipcRenderer.invoke('spotify:seek', Object.assign({ owner, positionMs }, args || {})),
    volume: (owner, pct, args) => ipcRenderer.invoke('spotify:volume', Object.assign({ owner, pct }, args || {})),
    shuffle: (owner, on, args) => ipcRenderer.invoke('spotify:shuffle', Object.assign({ owner, on }, args || {})),
    repeat: (owner, mode, args) => ipcRenderer.invoke('spotify:repeat', Object.assign({ owner, mode }, args || {})),
    transfer: (owner, args) => ipcRenderer.invoke('spotify:transfer', Object.assign({ owner }, args || {})),
    onPlayerEvent: (callback) => ipcRenderer.on('spotify:playerEvent', (_event, data) => callback(data))
  },
  // Steam-Anschluss (ab 2.2.0): Steam Web API. Der API-Key bleibt im
  // Main-Prozess (safeStorage-verschlüsselt, pro Launcher-Konto in
  // bcf-steam.bin) – die Oberfläche sieht ihn nie wieder. Spiele
  // starten über den Steam-Client (steam:launch → steam://-Link).
  steam: {
    getState: (owner) => ipcRenderer.invoke('steam:getState', { owner }),
    setup: (owner, args) => ipcRenderer.invoke('steam:setup', Object.assign({ owner }, args || {})),
    disconnect: (owner) => ipcRenderer.invoke('steam:disconnect', { owner }),
    overview: (owner) => ipcRenderer.invoke('steam:overview', { owner }),
    friends: (owner) => ipcRenderer.invoke('steam:friends', { owner }),
    friendLevel: (owner, steamId) => ipcRenderer.invoke('steam:friendLevel', { owner, steamId }),
    library: (owner) => ipcRenderer.invoke('steam:library', { owner }),
    achievements: (owner, appId) => ipcRenderer.invoke('steam:achievements', { owner, appId }),
    wishlist: (owner) => ipcRenderer.invoke('steam:wishlist', { owner }),
    launch: (appId) => ipcRenderer.invoke('steam:launch', { appId }),
    openStore: (appId) => ipcRenderer.invoke('steam:openStore', { appId })
  },
  backend: {
    ping: () => ipcRenderer.invoke('backend:ping'),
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
    sendSupportText: (subject, body) => ipcRenderer.invoke('backend:sendSupportText', { subject, body }),
    guestSupport: (payload) => ipcRenderer.invoke('backend:guestSupport', payload || {}),
    sendSupportVoice: (base64, duration, subject) => ipcRenderer.invoke('backend:sendSupportVoice', { base64, duration, subject }),
    sendSupportReport: (data) => ipcRenderer.invoke('backend:sendSupportReport', data || {}),
    uploadAvatar: (base64, ext) => ipcRenderer.invoke('backend:uploadAvatar', { base64, ext }),
    listDevices: () => ipcRenderer.invoke('backend:listDevices'),
    removeDevice: (id) => ipcRenderer.invoke('backend:removeDevice', { id }),
    setPin: (data) => ipcRenderer.invoke('backend:setPin', data || {}),
    deleteMyPin: () => ipcRenderer.invoke('backend:deleteMyPin'),
    openAdmin: () => ipcRenderer.invoke('backend:openAdmin'),
    adminData: () => ipcRenderer.invoke('backend:adminData'),
    adminTriggerPasswordReset: (ticketId) => ipcRenderer.invoke('backend:adminTriggerPasswordReset', { ticketId }),
    pwResetStatus: (username) => ipcRenderer.invoke('backend:pwResetStatus', { username }),
    pwResetComplete: (username, newPassword) => ipcRenderer.invoke('backend:pwResetComplete', { username, newPassword }),
    adminRevoke: (target) => ipcRenderer.invoke('backend:adminRevoke', { target }),
    adminResetSettings: (target) => ipcRenderer.invoke('backend:adminResetSettings', { target }),
    adminResetPin: (target) => ipcRenderer.invoke('backend:adminResetPin', { target }),
    setSuggestionState: (id, state) => ipcRenderer.invoke('backend:setSuggestionState', { id, state }),
    // Support-Tickets (ab 1.22.0): eigener Bereich in der App –
    // erstellen (mit Kategorie + optionalem Screenshot), eigene
    // Tickets + Verlauf lesen, antworten; Status/Pin nur Admin.
    createTicket: (data) => ipcRenderer.invoke('backend:createTicket', data || {}),
    myTickets: () => ipcRenderer.invoke('backend:myTickets'),
    ticketReplies: (ticketId) => ipcRenderer.invoke('backend:ticketReplies', { ticketId }),
    ticketReply: (ticketId, body) => ipcRenderer.invoke('backend:ticketReply', { ticketId, body }),
    adminSetTicketStatus: (ticketId, status) => ipcRenderer.invoke('backend:adminSetTicketStatus', { ticketId, status }),
    adminSetTicketPinned: (ticketId, pinned) => ipcRenderer.invoke('backend:adminSetTicketPinned', { ticketId, pinned }),
    // Papierkorb (ab 1.25.0, nur Admin): geschlossenes Ticket weglegen,
    // wiederherstellen, endgültig löschen (nur aus dem Papierkorb).
    adminTrashTicket: (ticketId) => ipcRenderer.invoke('backend:adminTrashTicket', { ticketId }),
    adminRestoreTicket: (ticketId) => ipcRenderer.invoke('backend:adminRestoreTicket', { ticketId }),
    adminDeleteTicketForever: (ticketId) => ipcRenderer.invoke('backend:adminDeleteTicketForever', { ticketId }),
    adminUpsertMainProject: (row) => ipcRenderer.invoke('backend:adminUpsertMainProject', { row }),
    adminDeleteMainProject: (id) => ipcRenderer.invoke('backend:adminDeleteMainProject', { id }),
    adminSaveAppInfo: (data) => ipcRenderer.invoke('backend:adminSaveAppInfo', { data }),
    adminSendBroadcast: (body) => ipcRenderer.invoke('backend:adminSendBroadcast', { body }),
    adminDeleteBroadcast: (id) => ipcRenderer.invoke('backend:adminDeleteBroadcast', { id }),
    loginGateCreate: () => ipcRenderer.invoke('backend:loginGateCreate'),
    loginGateStatus: (id) => ipcRenderer.invoke('backend:loginGateStatus', { id }),
    loginGatePending: () => ipcRenderer.invoke('backend:loginGatePending'),
    loginGateDecide: (id, allow) => ipcRenderer.invoke('backend:loginGateDecide', { id, allow }),
    react: (chatId, messageId, emoji) => ipcRenderer.invoke('backend:react', { chatId, messageId, emoji }),
    unreact: (chatId, messageId, emoji) => ipcRenderer.invoke('backend:unreact', { chatId, messageId, emoji }),
    uploadChatFile: (chatId, fileName, base64, contentType) => ipcRenderer.invoke('backend:uploadChatFile', { chatId, fileName, base64, contentType }),
    attachFile: (chatId, messageId, att) => ipcRenderer.invoke('backend:attachFile', { chatId, messageId, att }),
    chatFileUrl: (path) => ipcRenderer.invoke('backend:chatFileUrl', { path }),
    // Feeds (ab 1.10.0): Posts/Kommentare/Reaktionen + Bild-Upload.
    feedPost: (text, imagePath, caption) => ipcRenderer.invoke('backend:feedPost', { text, imagePath, caption }),
    feedDeletePost: (id) => ipcRenderer.invoke('backend:feedDeletePost', { id }),
    feedComment: (postId, text) => ipcRenderer.invoke('backend:feedComment', { postId, text }),
    feedDeleteComment: (id) => ipcRenderer.invoke('backend:feedDeleteComment', { id }),
    feedReact: (postId, emoji) => ipcRenderer.invoke('backend:feedReact', { postId, emoji }),
    feedUnreact: (postId, emoji) => ipcRenderer.invoke('backend:feedUnreact', { postId, emoji }),
    uploadFeedImage: (fileName, base64, contentType) => ipcRenderer.invoke('backend:uploadFeedImage', { fileName, base64, contentType }),
    feedImageUrl: (path) => ipcRenderer.invoke('backend:feedImageUrl', { path }),
    // Feeds-Erweiterung (ab 1.11.0): Bearbeiten/Anpinnen, News-Posts,
    // Admin „Feeds leeren" (nur Konto b, Main prueft Admin-Recht).
    feedUpdatePost: (id, patch) => ipcRenderer.invoke('backend:feedUpdatePost', { id, patch }),
    feedNewsPost: (n) => ipcRenderer.invoke('backend:feedNewsPost', n || {}),
    feedClear: () => ipcRenderer.invoke('backend:feedClear'),
    // Admin bearbeitet fremde Konten (ab 1.10.0, nur Konto b).
    memorySave: (entry) => ipcRenderer.invoke('backend:memorySave', entry || {}),
    memoryDelete: (id) => ipcRenderer.invoke('backend:memoryDelete', { id }),
    memorySnooze: (id, minutes) => ipcRenderer.invoke('backend:memorySnooze', { id, minutes }),
    adminSetName: (target, name) => ipcRenderer.invoke('backend:adminSetName', { target, name }),
    adminSetRank: (target, label) => ipcRenderer.invoke('backend:adminSetRank', { target, label }),
    adminSetStatus: (target, status) => ipcRenderer.invoke('backend:adminSetStatus', { target, status }),
    // Oeffentliche Profil-Gestaltung (1.16.0): lesen fuer alle, schreiben nur eigenes Konto.
    getPublicProfile: (target) => ipcRenderer.invoke('backend:getPublicProfile', { target }),
    setPublicProfile: (fx) => ipcRenderer.invoke('backend:setPublicProfile', { fx })
  }
});
