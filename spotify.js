'use strict';
/* =====================================================================
   BCF-Home 2.1.0 – Spotify-Modul (reines Node, KEIN Electron nötig)
   ---------------------------------------------------------------------
   Alles Netzige rund um Spotify an EINER Stelle (Vorbild: gmail.js):
   - OAuth 2.0 Authorization Code + PKCE (S256, mit state) gegen
     accounts.spotify.com – KEIN Client Secret (Public Client).
   - Token-Tausch + Refresh (Refresh-Token-Rotation wird vom
     Aufrufer zurückgeschrieben).
   - Web-API-Aufrufe (Profil, Playlists, Titel, Suche, Player,
     Warteschlange) über die eingebaute fetch-API (Node 18+/Electron).
   - HTML-Seiten für den Loopback-Listener: Erfolgs-/Fehlerseite nach
     dem Login und die versteckte SDK-Player-Seite (/spotify-player),
     die der Main-Prozess in einem versteckten Fenster lädt.
   Die Client ID wird NICHT hier gespeichert – sie kommt per
   Einrichtungs-Assistenten (Ablage: safeStorage im Main-Prozess,
   bcf-spotify-config.bin). Tokens verwaltet ebenfalls der Main-
   Prozess (bcf-spotify.bin, pro Launcher-Konto getrennt).
   ===================================================================== */

const crypto = require('crypto');

const AUTH_URL = 'https://accounts.spotify.com/authorize';
const TOKEN_URL = 'https://accounts.spotify.com/api/token';
const API_BASE = 'https://api.spotify.com/v1';

/* Fester Loopback-Port (Plan Abschnitt 5.1): Die Redirect-URI muss
   in der Spotify-App exakt so hinterlegt sein:
   http://127.0.0.1:47842/spotify-callback */
const LOOPBACK_PORT = 47842;
const REDIRECT_URI = 'http://127.0.0.1:' + LOOPBACK_PORT + '/spotify-callback';
const CALLBACK_PATH = '/spotify-callback';
const PLAYER_PATH = '/spotify-player';
const DEVICE_NAME = 'BCF-Home';

/* Scopes exakt nach Plan Abschnitt 5.1 – nicht erweitern, ohne dass
   Biel es freigibt (jeder Scope muss beim Login bestätigt werden). */
const SCOPES = [
  'streaming',
  'user-read-email',
  'user-read-private',
  'user-read-playback-state',
  'user-modify-playback-state',
  'user-read-currently-playing',
  'playlist-read-private',
  'playlist-read-collaborative',
  'user-library-read'
].join(' ');

class SpotifyError extends Error {
  constructor(message, code) {
    super(message);
    this.name = 'SpotifyError';
    this.code = code || 'spotify_error';
  }
}

/* ---------- PKCE + Zufall ---------- */
function base64url(buf) {
  return Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}
function makeState() { return base64url(crypto.randomBytes(24)); }
function makeVerifier() { return base64url(crypto.randomBytes(48)); }
function challengeFor(verifier) {
  return base64url(crypto.createHash('sha256').update(String(verifier)).digest());
}

/* ---------- Client-ID-Prüfung (Assistent) ---------- */
/* Spotify-Client-IDs sind 32 Hex-Zeichen. Ehrlich prüfen, aber nicht
   überstreng: Leerzeichen werden entfernt, sonst klare Fehlermeldung. */
function validateClientId(raw) {
  const v = String(raw == null ? '' : raw).trim();
  if (!v) throw new SpotifyError('Bitte die Spotify-Client-ID einfügen.', 'client_id_empty');
  if (!/^[0-9a-fA-F]{32}$/.test(v)) {
    throw new SpotifyError('Das sieht nicht nach einer Spotify-Client-ID aus (32 Zeichen, Zahlen + a–f). Bitte aus dem Spotify-Dashboard kopieren.', 'client_id_format');
  }
  return v.toLowerCase();
}

/* ---------- OAuth-URLs + Token ---------- */
function buildAuthUrl(clientId, state, challenge) {
  const q = new URLSearchParams({
    client_id: clientId,
    response_type: 'code',
    redirect_uri: REDIRECT_URI,
    scope: SCOPES,
    state: state,
    code_challenge_method: 'S256',
    code_challenge: challenge
  });
  return AUTH_URL + '?' + q.toString();
}

async function tokenRequest(params) {
  let res;
  try {
    res = await fetch(TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(params).toString()
    });
  } catch (e) {
    throw new SpotifyError('Spotify-Anmeldung nicht erreichbar (Netzwerk?): ' + e.message, 'network');
  }
  let data = null;
  try { data = await res.json(); } catch (e) { /* leer */ }
  if (!res.ok || !data || !data.access_token) {
    const desc = (data && (data.error_description || data.error)) || ('HTTP ' + res.status);
    throw new SpotifyError('Spotify hat die Anmeldung abgelehnt: ' + desc, 'token_' + res.status);
  }
  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token || null,
    expiresAt: Date.now() + (Number(data.expires_in || 3600) * 1000),
    scope: data.scope || ''
  };
}

function exchangeCode(clientId, code, verifier) {
  return tokenRequest({
    grant_type: 'authorization_code',
    code: code,
    redirect_uri: REDIRECT_URI,
    client_id: clientId,
    code_verifier: verifier
  });
}

function refreshAccessToken(clientId, refreshToken) {
  return tokenRequest({
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
    client_id: clientId
  });
}

/* ---------- Web-API ---------- */
async function api(accessToken, method, pathAndQuery, body) {
  let res;
  try {
    res = await fetch(API_BASE + pathAndQuery, {
      method: method || 'GET',
      headers: Object.assign(
        { 'Authorization': 'Bearer ' + accessToken },
        body !== undefined ? { 'Content-Type': 'application/json' } : {}
      ),
      body: body !== undefined ? JSON.stringify(body) : undefined
    });
  } catch (e) {
    throw new SpotifyError('Spotify-API nicht erreichbar (Netzwerk?): ' + e.message, 'network');
  }
  if (res.status === 204) return null;
  let data = null;
  const txt = await res.text().catch(() => '');
  if (txt) { try { data = JSON.parse(txt); } catch (e) { data = null; } }
  if (!res.ok) {
    const msg = (data && data.error && data.error.message) || ('HTTP ' + res.status);
    const err = new SpotifyError('Spotify-API: ' + msg, 'api_' + res.status);
    err.status = res.status;
    throw err;
  }
  return data;
}

/* Schlanke, anzeigefertige Formen – der Renderer bekommt nie das
   rohe Spotify-Objekt (kleiner, stabiler, testbar). */
function slimTrack(t, addedAt) {
  if (!t || !t.uri) return null;
  const img = (t.album && Array.isArray(t.album.images) && t.album.images.length)
    ? (t.album.images[t.album.images.length - 1].url || null) : null;
  return {
    uri: t.uri,
    id: t.id || '',
    name: t.name || 'Unbekannter Titel',
    artists: Array.isArray(t.artists) ? t.artists.map(a => a.name).filter(Boolean).join(', ') : '',
    album: (t.album && t.album.name) || '',
    cover: img,
    durationMs: Number(t.duration_ms || 0),
    addedAt: addedAt || null
  };
}
function slimPlaylist(p) {
  if (!p || !p.id) return null;
  const img = (Array.isArray(p.images) && p.images.length) ? (p.images[p.images.length - 1].url || null) : null;
  return {
    id: p.id,
    uri: p.uri || ('spotify:playlist:' + p.id),
    name: p.name || 'Playlist',
    cover: img,
    total: (p.tracks && Number(p.tracks.total)) || 0,
    owner: (p.owner && p.owner.display_name) || ''
  };
}

const apiCalls = {
  me: (tok) => api(tok, 'GET', '/me'),
  playlists: (tok, limit, offset) => api(tok, 'GET', '/me/playlists?limit=' + (limit || 50) + '&offset=' + (offset || 0)),
  playlistTracks: (tok, id, limit, offset) => api(tok, 'GET', '/playlists/' + encodeURIComponent(id) + '/tracks?limit=' + (limit || 50) + '&offset=' + (offset || 0) + '&fields=items(added_at,track(uri,id,name,artists(name),album(name,images),duration_ms)),total,next'),
  likedTracks: (tok, limit, offset) => api(tok, 'GET', '/me/tracks?limit=' + (limit || 50) + '&offset=' + (offset || 0)),
  searchTracks: (tok, q, limit) => api(tok, 'GET', '/search?type=track&limit=' + (limit || 20) + '&q=' + encodeURIComponent(q)),
  playerState: (tok) => api(tok, 'GET', '/me/player'),
  queue: (tok) => api(tok, 'GET', '/me/player/queue'),
  devices: (tok) => api(tok, 'GET', '/me/player/devices'),
  play: (tok, deviceId, body) => api(tok, 'PUT', '/me/player/play' + (deviceId ? '?device_id=' + encodeURIComponent(deviceId) : ''), body || {}),
  pause: (tok, deviceId) => api(tok, 'PUT', '/me/player/pause' + (deviceId ? '?device_id=' + encodeURIComponent(deviceId) : '')),
  next: (tok, deviceId) => api(tok, 'POST', '/me/player/next' + (deviceId ? '?device_id=' + encodeURIComponent(deviceId) : '')),
  previous: (tok, deviceId) => api(tok, 'POST', '/me/player/previous' + (deviceId ? '?device_id=' + encodeURIComponent(deviceId) : '')),
  seek: (tok, deviceId, positionMs) => api(tok, 'PUT', '/me/player/seek?position_ms=' + Math.max(0, Math.round(positionMs)) + (deviceId ? '&device_id=' + encodeURIComponent(deviceId) : '')),
  volume: (tok, deviceId, pct) => api(tok, 'PUT', '/me/player/volume?volume_percent=' + Math.max(0, Math.min(100, Math.round(pct))) + (deviceId ? '&device_id=' + encodeURIComponent(deviceId) : '')),
  shuffle: (tok, deviceId, on) => api(tok, 'PUT', '/me/player/shuffle?state=' + (on ? 'true' : 'false') + (deviceId ? '&device_id=' + encodeURIComponent(deviceId) : '')),
  repeat: (tok, deviceId, mode) => api(tok, 'PUT', '/me/player/repeat?state=' + encodeURIComponent(mode) + (deviceId ? '&device_id=' + encodeURIComponent(deviceId) : '')),
  transfer: (tok, deviceId, play) => api(tok, 'PUT', '/me/player', { device_ids: [deviceId], play: !!play })
};

/* ---------- HTML-Seiten des Loopback-Listeners ---------- */
function pageShell(title, emoji, heading, text) {
  return '<!DOCTYPE html><html lang="de"><head><meta charset="utf-8"><title>' + title + ' – BCF-Home</title>' +
    '<style>body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#14100d;color:#f3e9dc;font-family:Segoe UI,system-ui,sans-serif}' +
    '.card{background:rgba(38,30,24,.92);border:1px solid rgba(255,154,31,.45);border-radius:20px;padding:34px 38px;max-width:430px;text-align:center;box-shadow:0 24px 60px rgba(0,0,0,.5)}' +
    '.em{font-size:44px}h1{font-size:21px;margin:12px 0 8px}p{color:#cbbca6;line-height:1.6;font-size:14.5px;margin:0}</style></head>' +
    '<body><div class="card"><div class="em">' + emoji + '</div><h1>' + heading + '</h1><p>' + text + '</p></div></body></html>';
}
function successPage(name) {
  return pageShell('Spotify verbunden', '🎵', 'Spotify ist verbunden' + (name ? ', ' + String(name).replace(/[<>&"]/g, '') : '') + '! 🎉',
    'Du kannst dieses Fenster jetzt schließen und zu BCF-Home zurückwechseln – deine Musik wartet schon im Spotify-Bereich.');
}
function errorPage(msg) {
  return pageShell('Spotify-Anmeldung fehlgeschlagen', '⚠️', 'Das hat nicht geklappt',
    'Grund: ' + String(msg || 'Unbekannter Fehler').replace(/[<>&"]/g, '') + '<br><br>Bitte in BCF-Home einfach noch einmal auf „Mit Spotify verbinden" tippen.');
}

/* Versteckte SDK-Player-Seite (Plan Abschnitt 5.2): Läuft im
   versteckten Fenster (Partition persist:spotify-sdk – die EINZIGE
   Spotify-Partition, die es noch gibt; die alten Webview-
   Partitionen pro Konto sind Geschichte). Holt sich
   das Access Token per fetch von /spotify-token (Loopback, Main
   antwortet mit dem Token des AKTUELLEN Launcher-Kontos) und meldet
   Geräte-ID + Fehler über fetch an /spotify-sdk-event zurück.
   Fehler werden EHRLICH durchgereicht (playback_error/account_error),
   die App zeigt sie an statt Wiedergabe vorzutäuschen. */
function playerPage() {
  return '<!DOCTYPE html><html lang="de"><head><meta charset="utf-8"><title>BCF-Home Spotify Player</title>' +
    '<script src="https://sdk.scdn.co/spotify-player.js"></script></head><body><script>' +
    'function ev(kind, data){ try{ fetch("/spotify-sdk-event", { method:"POST", headers:{"Content-Type":"application/json"}, body: JSON.stringify(Object.assign({ kind: kind }, data || {})) }).catch(function(){}); }catch(e){} }' +
    'window.onSpotifyWebPlaybackSDKReady = function(){' +
    '  ev("sdk_ready", {});' +
    '  var player = new Spotify.Player({ name: ' + JSON.stringify(DEVICE_NAME) + ', volume: 0.8,' +
    '    getOAuthToken: function(cb){ fetch("/spotify-token").then(function(r){ return r.json(); }).then(function(j){ if(j && j.accessToken) cb(j.accessToken); }).catch(function(){}); } });' +
    '  player.addListener("ready", function(d){ ev("ready", { deviceId: d.device_id }); });' +
    '  player.addListener("not_ready", function(d){ ev("not_ready", { deviceId: d && d.device_id }); });' +
    '  player.addListener("initialization_error", function(e){ ev("initialization_error", { message: e && e.message }); });' +
    '  player.addListener("authentication_error", function(e){ ev("authentication_error", { message: e && e.message }); });' +
    '  player.addListener("account_error", function(e){ ev("account_error", { message: e && e.message }); });' +
    '  player.addListener("playback_error", function(e){ ev("playback_error", { message: e && e.message }); });' +
    '  player.addListener("player_state_changed", function(s){ if(s) ev("state", { paused: !!s.paused, position: s.position || 0, duration: (s.track_window && s.track_window.current_track && s.duration) || 0 }); });' +
    '  window.__bcfPlayer = player;' +
    '  player.connect().then(function(ok){ ev("connect_result", { ok: !!ok }); });' +
    '};' +
    'setTimeout(function(){ if(!window.Spotify) ev("sdk_missing", {}); }, 8000);' +
    '</' + 'script></body></html>';
}

module.exports = {
  SpotifyError,
  AUTH_URL, TOKEN_URL, API_BASE,
  LOOPBACK_PORT, REDIRECT_URI, CALLBACK_PATH, PLAYER_PATH, DEVICE_NAME, SCOPES,
  makeState, makeVerifier, challengeFor,
  validateClientId, buildAuthUrl, exchangeCode, refreshAccessToken,
  api, apiCalls, slimTrack, slimPlaylist,
  successPage, errorPage, playerPage
};
