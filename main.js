const { app, BrowserWindow, ipcMain } = require('electron');
const path = require('path');
const { autoUpdater } = require('electron-updater');

// Update-Quelle: GitHub-Releases (bielrgb / BCF-Home, siehe package.json
// unter "build.publish"). Geprüft wird bei JEDEM Start und danach alle
// 60 Sekunden im Hintergrund – ein neu veröffentlichtes Update wird also
// auch bei laufender App praktisch sofort gefunden.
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
    height: 360,
    resizable: false,
    maximizable: false,
    minimizable: false,
    closable: false, // während des Downloads kein X – danach wird es freigegeben (siehe update-downloaded)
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
  // Download ist fertig – aber KEIN automatischer Neustart mehr (seit
  // 1.0.12): Das Update liegt bereit und wartet, bis der Nutzer in der
  // Oberfläche unten links auf „🔄 Jetzt neu starten" klickt (IPC
  // „install-update"). So kann er erst fertig machen, was er gerade tut.
  sendUpdateStatus({ state: 'downloaded', version: info.version });
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('update-ready', { version: info.version });
  }
  // Info-Fenster: Ab jetzt darf der Nutzer es schließen, und es schließt
  // sich nach kurzer Zeit (8 Sekunden) von selbst. Der Neustart-Button in
  // der App bleibt als Aufforderung stehen.
  if (updateWindow && !updateWindow.isDestroyed()) {
    updateWindowAllowedToClose = true;
    updateWindow.setClosable(true);
    const win = updateWindow;
    setTimeout(() => {
      if (win && !win.isDestroyed()) {
        updateWindowAllowedToClose = true;
        win.close();
      }
    }, 8000);
  }
});

// „🔄 Jetzt neu starten" aus der Oberfläche (Button unten links neben der
// Mini-Zeile): Erst jetzt wird das fertig geladene Update installiert.
// quitAndInstall(true, true): isSilent = true → der NSIS-Installer läuft
// komplett still, KEINE Assistenten-Seiten („Wird installiert …" /
// „Fertigstellen") werden gezeigt; isForceRunAfter = true → die App
// startet danach von selbst in die neue Version.
ipcMain.on('install-update', () => {
  updateWindowAllowedToClose = true;
  autoUpdater.quitAndInstall(true, true);
});

autoUpdater.on('error', (err) => {
  // Fehler bei der Prüfung (z. B. kein Netz) bleiben still –
  // die App startet normal weiter.
  console.error('Update-Fehler:', err == null ? 'unbekannt' : err.message);
});

// „Nach Updates suchen" aus den Einstellungen der Oberfläche –
// nutzt denselben Ablauf (finden → automatisch laden → Neustart per
// Button „🔄 Jetzt neu starten" unten links in der App).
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

/* =====================================================================
   BACKEND (verbundene Version, ab 1.1.0) – Supabase über backend.js
   ---------------------------------------------------------------------
   - Nur Projekt-URL + anon-Key (backend-config.json). KEIN
     service_role-Key in der App – der Schutz läuft über RLS.
   - Die Session (Access-/Refresh-Token) wird mit safeStorage
     verschlüsselt im userData-Ordner gespeichert – niemals das
     Passwort. Gespeichert wird nur, wenn der Nutzer „Anmeldung
     merken" gewählt hat; sonst gilt die Sitzung nur für diesen Lauf.
   - Login-Schutz: Nach 5 Fehlversuchen greift eine Sperre
     (30 s, danach jeweils verdoppelt, max. 5 Min) – zusätzlich zu den
     Rate-Limits von Supabase Auth selbst.
   - Geräte: Jede Installation hat eine eigene Geräte-ID. Der Admin
     (Konto b) kann Geräte widerrufen; die App prüft das bei jedem
     Heartbeat und meldet sich dann selbst ab.
   ===================================================================== */
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const { safeStorage } = require('electron');
const { Backend, ACCOUNT_IDS } = require('./backend.js');

let backendCfg = { url: '', anonKey: '' };
try {
  const rawCfg = JSON.parse(fs.readFileSync(path.join(__dirname, 'backend-config.json'), 'utf8'));
  backendCfg = { url: rawCfg.projectUrl || '', anonKey: rawCfg.anonKey || '' };
} catch (e) { /* ohne Config läuft die App rein lokal weiter */ }

const backend = new Backend({ url: backendCfg.url, anonKey: backendCfg.anonKey });
let currentAccountId = null;   // 'b' | 'c' | 'f' | 'edin' | null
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
  if (g.fails >= 5) {
    const over = Math.min(g.fails - 5, 4);
    g.lockedUntil = Date.now() + Math.min(30000 * Math.pow(2, over), 300000);
  }
  all[username] = g;
  saveLoginGuard(all);
}
function guardReset(username) {
  const all = loginGuard();
  delete all[username];
  saveLoginGuard(all);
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
  const me = await backend.getMyAccount();
  if (!me.ok) return me;
  const myId = me.data.id;
  currentAccountId = myId;
  const out = { ok: true, account: me.data, light: !!light };
  const [accounts, presence] = await Promise.all([backend.listAccounts(), backend.listPresence()]);
  out.accounts = accounts.ok ? accounts.data : [];
  out.presence = presence.ok ? presence.data : [];
  // Signierte Avatar-URLs für alle Konten mit Server-Profilbild.
  out.avatars = {};
  for (const a of out.accounts) {
    if (a.avatar_path) {
      const u = await backend.storageSignedUrl('avatars', a.avatar_path, 604800);
      if (u.ok && u.data.url) out.avatars[a.id] = u.data.url;
    }
  }
  // Chats + Nachrichten; Zustellung für an mich gerichtete vermerken.
  const chatsR = await backend.listChats();
  out.chats = chatsR.ok ? chatsR.data : [];
  out.messages = {};
  for (const ch of out.chats) {
    const mr = await backend.listMessages(ch.id, 300);
    out.messages[ch.id] = mr.ok ? mr.data.slice().reverse() : [];
    await backend.markDelivered(ch.id, myId);
  }
  if (!light) {
    const [settings, security, devices] = await Promise.all([
      backend.getSettings(myId), backend.getMySecurity(), backend.listDevices(myId)
    ]);
    out.settingsRow = settings.ok ? settings.data : null;
    out.security = security.ok && security.data
      ? { pinEnabled: !!security.data.pin_enabled, pinHash: security.data.pin_hash || '', pinSalt: security.data.pin_salt || '' }
      : { pinEnabled: false, pinHash: '', pinSalt: '' };
    out.devices = devices.ok ? devices.data : [];
    if (me.data.is_admin) {
      const sg = await backend.listSuggestions();
      out.suggestions = sg.ok ? sg.data : [];
      for (const s of out.suggestions) {
        if (s.kind === 'voice' && s.audio_path) {
          const u = await backend.storageSignedUrl('voice-notes', s.audio_path, 604800);
          if (u.ok && u.data.url) s.audio_url = u.data.url;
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

/* ---------------- IPC: Backend ---------------- */

ipcMain.handle('backend:login', async (_e, args) => {
  if (!backend.configured) return { ok: false, error: 'Kein Server konfiguriert', unconfigured: true };
  const username = String((args && args.username) || '').trim().toLowerCase();
  const chk = guardCheck(username);
  if (chk.locked) return { ok: false, locked: true, waitSec: chk.waitSec, error: 'Zu viele Fehlversuche – bitte kurz warten.' };
  sessionRemember = !!(args && args.remember);
  const r = await backend.signIn(username, (args && args.password) || '');
  if (!r.ok) {
    if (!r.offline) guardFail(username);
    return { ok: false, offline: !!r.offline, error: r.offline ? 'Server nicht erreichbar' : 'Falsches Passwort' };
  }
  guardReset(username);
  const me = await backend.getMyAccount();
  if (!me.ok) return { ok: false, error: 'Konto konnte nicht geladen werden' };
  currentAccountId = me.data.id;
  const device = await registerDevice(me.data.id);
  await backend.upsertPresence(me.data.id, { last_seen_at: new Date().toISOString() });
  return { ok: true, account: me.data, device };
});

ipcMain.handle('backend:restore', async () => {
  if (!backend.configured) return { ok: false, unconfigured: true };
  const sess = loadSessionFromDisk();
  if (!sess) return { ok: false, error: 'Keine gemerkte Anmeldung' };
  sessionRemember = true;
  backend.setSession(sess);
  const rr = await backend.refreshSession();
  if (!rr.ok) return { ok: false, error: 'Sitzung abgelaufen' };
  const me = await backend.getMyAccount();
  if (!me.ok) return { ok: false, error: 'Konto konnte nicht geladen werden' };
  currentAccountId = me.data.id;
  const device = await registerDevice(me.data.id);
  return { ok: true, account: me.data, device };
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
  try { return await buildPull(false); }
  catch (e) { return { ok: false, offline: true, error: 'Server nicht erreichbar' }; }
});

ipcMain.handle('backend:pullChats', async () => {
  const n = needLogin(); if (n) return n;
  try { return await buildPull(true); }
  catch (e) { return { ok: false, offline: true, error: 'Server nicht erreichbar' }; }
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
  const status = ['online', 'away', 'busy', 'invisible'].includes(args && args.status) ? args.status : 'online';
  const r = await backend.upsertPresence(currentAccountId, {
    manual_status: status, last_seen_at: new Date().toISOString()
  });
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
  const r = await backend.insertMessage({
    chat_id: args.chatId,
    sender_account_id: currentAccountId,
    body: String(args.body || '').slice(0, 4000),
    client_message_id: args.clientId || null
  });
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
  const r = await backend.insertSuggestion({
    sender_account_id: currentAccountId, kind: 'text',
    body: String((args && args.body) || '').slice(0, 4000)
  });
  return r.ok ? { ok: true } : { ok: false, offline: !!r.offline, error: r.error };
});

ipcMain.handle('backend:sendSuggestionVoice', async (_e, args) => {
  const n = needLogin(); if (n) return n;
  const fileName = crypto.randomUUID() + '.webm';
  const storagePath = currentAccountId + '/' + fileName;
  const up = await backend.storageUpload('voice-notes', storagePath, (args && args.base64) || '', 'audio/webm');
  if (!up.ok) return { ok: false, offline: !!up.offline, error: up.error };
  const r = await backend.insertSuggestion({
    sender_account_id: currentAccountId, kind: 'voice',
    audio_path: storagePath,
    audio_duration_seconds: Math.max(0, Math.round((args && args.duration) || 0))
  });
  return r.ok ? { ok: true } : { ok: false, offline: !!r.offline, error: r.error };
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
    icon: appIcon(),
    title: 'BCF-Home · Admin Panel',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false
    }
  });
  adminWindow.loadFile(path.join(__dirname, 'app', 'admin.html'));
  adminWindow.on('closed', () => { adminWindow = null; });
  return { ok: true };
});

ipcMain.handle('backend:adminData', async () => {
  const n = needAdmin(); if (n) return n;
  const [accounts, presence, devices, settingsRows, suggestions, actions] = await Promise.all([
    backend.listAccounts(), backend.listPresence(), backend.listDevices(null),
    backend.rest('/account_settings?select=account_id,version,updated_at'),
    backend.listSuggestions(), backend.listAdminActions(100)
  ]);
  const suggData = suggestions.ok ? suggestions.data : [];
  for (const s of suggData) {
    if (s.kind === 'voice' && s.audio_path) {
      const u = await backend.storageSignedUrl('voice-notes', s.audio_path, 604800);
      if (u.ok && u.data.url) s.audio_url = u.data.url;
    }
  }
  return {
    ok: true,
    accounts: accounts.ok ? accounts.data : [],
    presence: presence.ok ? presence.data : [],
    devices: devices.ok ? devices.data : [],
    settingsMeta: settingsRows.ok ? settingsRows.data : [],
    suggestions: suggData,
    actions: actions.ok ? actions.data : []
  };
});

ipcMain.handle('backend:adminResetPassword', async (_e, args) => {
  const n = needAdmin(); if (n) return n;
  const r = await backend.rpc('admin_reset_password', {
    target: args && args.target, new_password: (args && args.newPassword) || ''
  });
  if (r.ok) await backend.logAdminAction(currentAccountId, 'password_reset', args && args.target, 'Passwort zurückgesetzt, Sitzungen widerrufen').catch(() => {});
  return r.ok ? { ok: true } : { ok: false, error: r.error };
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
