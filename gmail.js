'use strict';
/* =====================================================================
   BCF-Home Gmail-Anschluss (ab 1.1.3)
   ---------------------------------------------------------------------
   Reines Node-Modul OHNE Electron-Abhängigkeit (isolierbar testbar).
   Enthält: OAuth-2.0-Desktop-Ablauf (Loopback), Token-Austausch und
   -Erneuerung, Gmail-API-Abruf mit Paginierung, Fortschritt, Abbruch,
   Rate-Limit-Backoff und ehrlichen Google-Fehlergründen sowie das
   Umwandeln der Gmail-Nachrichten in die Mail-Form der App.

   SICHERHEIT:
   - KEINE Tokens in diesem Modul speichern und NIEMALS loggen. Der
     Main-Prozess verwahrt die Refresh-Tokens verschlüsselt
     (safeStorage) und übergibt Access-Tokens nur zur Laufzeit.
   - Es wird nur LESEND zugegriffen (Scope gmail.readonly). Verschieben/
     Status-Änderungen bei Google führt die App weiterhin nicht aus –
     sie werden lokal vorgemerkt (gmailOutbox in der Oberfläche).
   ===================================================================== */

const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const REVOKE_URL = 'https://oauth2.googleapis.com/revoke';
const API_BASE = 'https://gmail.googleapis.com/gmail/v1/users/me';
const SCOPES = ['https://www.googleapis.com/auth/gmail.readonly'];

/* Wählbare Abruf-Zeiträume (Einstellung + Auswahl am Aktualisieren). */
const PERIODS = {
  d10: { days: 10, label: 'Letzte 10 Tage' },
  d30: { days: 30, label: 'Letzte 30 Tage' },
  y1: { days: 365, label: 'Letztes Jahr' },
  all: { days: 0, label: 'Alle Mails' }
};
function periodDays(key) {
  const p = PERIODS[key];
  return p ? p.days : PERIODS.d30.days;
}
function periodLabel(key) {
  const p = PERIODS[key];
  return p ? p.label : PERIODS.d30.label;
}

/* Gmail-Suchbegriff für den Zeitraum. nowMs sollte die (per Server-Zeit
   korrigierte) aktuelle Zeit sein, damit ein falsch gehender PC-Takt
   den Filter nicht danebenlegt. */
function buildQuery(periodKey, nowMs) {
  const days = periodDays(periodKey);
  if (!days) return '';
  const epochSec = Math.floor((nowMs - days * 24 * 60 * 60 * 1000) / 1000);
  return 'after:' + epochSec;
}

function buildAuthUrl(opts) {
  const params = new URLSearchParams({
    client_id: opts.clientId,
    redirect_uri: opts.redirectUri,
    response_type: 'code',
    scope: SCOPES.join(' '),
    access_type: 'offline',
    prompt: 'consent',
    state: opts.state || ''
  });
  if (opts.loginHint) params.set('login_hint', opts.loginHint);
  return AUTH_URL + '?' + params.toString();
}

/* ---------------- HTTP mit Backoff + ehrlichen Fehlern ---------------- */

class GmailError extends Error {
  constructor(message, status, reason) {
    super(message);
    this.status = status || 0;
    this.reason = reason || '';
  }
}

function sleep(ms) { return new Promise((res) => setTimeout(res, ms)); }

/* Zentrale Anfrage an Google. Fängt Rate-Limits (429 bzw. 403 mit
   Rate-Grund) und Server-Fehler (5xx) mit exponentiellem Backoff ab
   (Retry-After wird respektiert, max. 4 Versuche). Bei anderen Fehlern
   wird der ECHTE Grund von Google (error.message) als GmailError
   geworfen – die App zeigt ihn an, statt nur „Fehler" zu sagen.
   Merkt sich nebenbei die Server-Zeit (Date-Header) für den
   Zeit-Abgleich des Zeitraum-Filters. */
async function googleFetch(client, url, opts) {
  opts = opts || {};
  const maxTries = 4;
  let lastErr = null;
  for (let attempt = 0; attempt < maxTries; attempt++) {
    let res;
    try {
      res = await client.fetchImpl(url, {
        method: opts.method || 'GET',
        headers: opts.headers || {},
        body: opts.body != null ? (typeof opts.body === 'string' ? opts.body : new URLSearchParams(opts.body).toString()) : undefined
      });
    } catch (e) {
      lastErr = new GmailError('Google nicht erreichbar: ' + (e && e.message ? e.message : e), 0, 'network');
      if (attempt < maxTries - 1) { await sleep(600 * Math.pow(2, attempt)); continue; }
      throw lastErr;
    }
    // Server-Zeit für den Zeit-Abgleich merken (Date-Header).
    try {
      const d = res.headers && typeof res.headers.get === 'function' ? res.headers.get('date') : null;
      if (d) { const t = Date.parse(d); if (!isNaN(t)) client.serverTimeMs = t; }
    } catch (e) { /* nur Komfort */ }
    const text = await res.text().catch(() => '');
    let data = null;
    if (text) { try { data = JSON.parse(text); } catch (e) { data = null; } }
    if (res.ok) return data;
    const gErr = (data && data.error) || {};
    const reason = (gErr.errors && gErr.errors[0] && gErr.errors[0].reason) || gErr.status || '';
    const message = gErr.message || ('HTTP ' + res.status);
    const retryable = res.status === 429 || res.status >= 500 ||
      reason === 'rateLimitExceeded' || reason === 'userRateLimitExceeded' || reason === 'quotaExceeded';
    lastErr = new GmailError(message, res.status, reason);
    if (retryable && attempt < maxTries - 1) {
      let waitMs = 800 * Math.pow(2, attempt);
      try {
        const ra = res.headers && typeof res.headers.get === 'function' ? res.headers.get('retry-after') : null;
        if (ra && !isNaN(parseInt(ra, 10))) waitMs = Math.max(waitMs, parseInt(ra, 10) * 1000);
      } catch (e) { /* Backoff-Standard gilt */ }
      await sleep(Math.min(waitMs, 15000));
      continue;
    }
    throw lastErr;
  }
  throw lastErr || new GmailError('Unbekannter Fehler', 0, '');
}

class GmailClient {
  constructor(opts) {
    opts = opts || {};
    this.fetchImpl = opts.fetchImpl || (typeof fetch !== 'undefined' ? fetch : null);
    this.serverTimeMs = 0; // zuletzt gesehene Google-Server-Zeit (Date-Header)
  }
  /* Abweichung Server-Zeit zu lokaler Zeit (ms). 0, wenn unbekannt. */
  timeSkewMs() {
    if (!this.serverTimeMs) return 0;
    return this.serverTimeMs - Date.now();
  }
  /* Aktuelle Zeit, um die Server-Abweichung korrigiert. */
  correctedNowMs() { return Date.now() + this.timeSkewMs(); }

  async apiGet(accessToken, path) {
    return googleFetch(this, API_BASE + path, {
      headers: { Authorization: 'Bearer ' + accessToken }
    });
  }

  async getProfile(accessToken) {
    return this.apiGet(accessToken, '/profile');
  }

  async listLabels(accessToken) {
    const r = await this.apiGet(accessToken, '/labels');
    const map = {};
    (r && r.labels || []).forEach((l) => { map[l.id] = { name: l.name || l.id, type: l.type || '' }; });
    return map;
  }

  async listMessageIds(accessToken, query, pageToken, maxResults) {
    const params = new URLSearchParams({ maxResults: String(maxResults || 50) });
    if (query) params.set('q', query);
    if (pageToken) params.set('pageToken', pageToken);
    const r = await this.apiGet(accessToken, '/messages?' + params.toString());
    return {
      ids: (r && r.messages || []).map((m) => m.id),
      nextPageToken: (r && r.nextPageToken) || null,
      resultSizeEstimate: (r && r.resultSizeEstimate) || 0
    };
  }

  async getMessageMeta(accessToken, id) {
    const params = new URLSearchParams({
      format: 'metadata',
      metadataHeaders: ['From', 'To', 'Subject', 'Date'].join(',')
    });
    // URLSearchParams kodiert das Komma – Gmail akzeptiert auch mehrere
    // metadataHeaders-Parameter; darum manuell zusammensetzen:
    const qs = 'format=metadata&metadataHeaders=From&metadataHeaders=To&metadataHeaders=Subject&metadataHeaders=Date';
    void params;
    return this.apiGet(accessToken, '/messages/' + encodeURIComponent(id) + '?' + qs);
  }

  async getMessageFull(accessToken, id) {
    return this.apiGet(accessToken, '/messages/' + encodeURIComponent(id) + '?format=full');
  }
}

/* ---------------- OAuth: Code-Tausch + Token-Erneuerung ---------------- */

async function exchangeCode(client, opts) {
  const body = {
    code: opts.code,
    client_id: opts.clientId,
    redirect_uri: opts.redirectUri,
    grant_type: 'authorization_code'
  };
  if (opts.clientSecret) body.client_secret = opts.clientSecret;
  return googleFetch(client, TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body
  });
}

async function refreshAccessToken(client, opts) {
  const body = {
    refresh_token: opts.refreshToken,
    client_id: opts.clientId,
    grant_type: 'refresh_token'
  };
  if (opts.clientSecret) body.client_secret = opts.clientSecret;
  return googleFetch(client, TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body
  });
}

async function revokeToken(client, token) {
  try {
    await googleFetch(client, REVOKE_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: { token }
    });
    return true;
  } catch (e) { return false; }
}

/* ------------- Token-Zustand klassifizieren (ab 1.1.7) -------------
   EINE Wahrheitsquelle für den Verbindungsstatus einer Adresse: Der
   Main-Prozess prüft den gespeicherten Refresh-Token echt gegen Google
   (Erneuerung + Profil-Abgleich) und ordnet das Ergebnis hiermit in
   genau einen Zustand ein:
   - 'none'        kein Token gespeichert
   - 'connected'   Token erneuert, Profil-Adresse stimmt überein
   - 'expired'     Google hat die Erneuerung ABGELEHNT (Token ungültig/
                   widerrufen) – gilt überall als NICHT verbunden
   - 'unreachable' Google war nicht erreichbar (kein Netz) – die
                   Gültigkeit ist unbekannt; der vorhandene Token gilt
                   weiter als verbunden (Offline-Schutz), ein Abruf
                   meldet seinen Fehler dann ehrlich selbst
   - 'mismatch'    Token gehört zu einer ANDEREN Google-Adresse
   Reine Funktion ohne I/O – wird vom Logik-Test direkt geprüft. */
function classifyTokenCheck(o) {
  o = o || {};
  if (!o.hasToken) return 'none';
  if (o.networkFail) return 'unreachable';
  if (o.refreshError) return 'expired';
  const prof = String(o.profileEmail || '').toLowerCase();
  const addr = String(o.addr || '').toLowerCase();
  if (prof && addr && prof !== addr) return 'mismatch';
  return 'connected';
}

/* ------------- Einrichtungs-Assistent (ab 1.2.0): Prüfung + JSON -------------
   Der Assistent im Launcher nimmt die von der Google Cloud Console
   heruntergeladene JSON-Datei (oder eine eingefügte Client-ID) und
   speichert die Werte über den Main-Prozess – der Nutzer fasst nie
   eine Datei an. Diese Helfer sind reine Funktionen (testbar):
   - validateClientId: echtes Format einer Desktop-Client-ID.
   - validateClientSecret: optional; wenn gesetzt, grobe Formprüfung.
   - parseClientJson: liest client_id/client_secret aus der Console-
     JSON (Schlüssel „installed" oder „web").
   SICHERHEIT: Das Client-Secret wird hier nur durchgereicht – es
   gehört NIEMALS in Logs, Chats oder ins Repo. Der Main-Prozess legt
   die Konfiguration ausschließlich safeStorage-verschlüsselt ab. */
function validateClientId(id) {
  const s = String(id || '').trim();
  return /^\d+-[A-Za-z0-9_-]+\.apps\.googleusercontent\.com$/.test(s);
}
function validateClientSecret(sec) {
  const s = String(sec || '').trim();
  if (!s) return true; // optional (Desktop-Apps)
  return s.length >= 10 && !/\s/.test(s);
}
function parseClientJson(text) {
  let j;
  try { j = JSON.parse(String(text || '')); } catch (e) { return { ok: false, error: 'Die Datei ist kein gültiges JSON' }; }
  const root = (j && (j.installed || j.web)) || j || {};
  const clientId = String(root.client_id || '').trim();
  const clientSecret = String(root.client_secret || '').trim();
  if (!clientId) return { ok: false, error: 'In der Datei steht keine Client-ID (client_id fehlt) – bitte die JSON aus der Console verwenden (wird beim Erstellen der Client-ID angeboten)' };
  if (!validateClientId(clientId)) return { ok: false, error: 'Die Client-ID in der Datei hat ein unerwartetes Format (sie muss auf .apps.googleusercontent.com enden)' };
  return { ok: true, clientId, clientSecret };
}

/* ---------------- Nachrichten in die App-Form bringen ---------------- */

function headerValue(headers, name) {
  const h = (headers || []).find((x) => String(x.name || '').toLowerCase() === name.toLowerCase());
  return h ? String(h.value || '') : '';
}

/* „Name <addr@x>" oder nur „addr@x" zerlegen. */
function parseSender(raw) {
  const s = String(raw || '').trim();
  const m = s.match(/^(.*?)<([^>]+)>\s*$/);
  if (m) return { name: m[1].replace(/^["']|["']$/g, '').trim() || m[2].trim(), addr: m[2].trim() };
  return { name: s || 'Unbekannt', addr: s };
}

function decodeBase64Url(data) {
  if (!data) return '';
  const b64 = String(data).replace(/-/g, '+').replace(/_/g, '/');
  try { return Buffer.from(b64, 'base64').toString('utf8'); } catch (e) { return ''; }
}

function htmlToText(html) {
  return String(html || '')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>/gi, '\n\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/[ \t]+\n/g, '\n').replace(/\n[ \t]+/g, '\n').replace(/\n{3,}/g, '\n\n')
    .trim();
}

/* Textkörper aus einer Gmail-Nachricht (format=full) ziehen:
   text/plain bevorzugt, sonst text/html in Text gewandelt. */
function extractBody(payload) {
  let plain = '';
  let html = '';
  const walk = (part) => {
    if (!part) return;
    const mime = String(part.mimeType || '');
    const data = part.body && part.body.data;
    if (data && mime === 'text/plain' && !plain) plain = decodeBase64Url(data);
    else if (data && mime === 'text/html' && !html) html = decodeBase64Url(data);
    (part.parts || []).forEach(walk);
  };
  walk(payload);
  if (plain) return plain.trim();
  if (html) return htmlToText(html);
  return '';
}

function fmtTime(internalDateMs) {
  const d = new Date(Number(internalDateMs) || Date.now());
  return d.toLocaleDateString('de-DE') + ', ' + d.toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' });
}

/* Gmail-Metadaten -> Mail-Objekt der App. Dubletten-Schutz läuft über
   die Gmail-Message-ID: Die App-ID ist fest 'g:' + Gmail-ID, doppelte
   Einträge können so beim Zusammenführen sicher erkannt werden.
   labelNames: Map Label-ID -> {name, type} (aus labels.list). */
function mapMessage(meta, labelNames) {
  labelNames = labelNames || {};
  const labelIds = meta.labelIds || [];
  const sender = parseSender(headerValue(meta.payload && meta.payload.headers, 'From'));
  const subject = headerValue(meta.payload && meta.payload.headers, 'Subject') || '(kein Betreff)';
  const snippet = String(meta.snippet || '').replace(/\s+/g, ' ').trim();
  // Ordner aus den System-Labels ableiten (App-Ordner-IDs).
  let folder = 'archiv';
  if (labelIds.includes('TRASH')) folder = 'papierkorb';
  else if (labelIds.includes('SPAM')) folder = 'spam';
  else if (labelIds.includes('SENT')) folder = 'gesendet';
  else if (labelIds.includes('DRAFT')) folder = 'archiv';
  else if (labelIds.includes('INBOX')) folder = 'posteingang';
  // Nutzer-Labels (keine System-Labels) mit übernehmen.
  const glabels = labelIds
    .filter((id) => labelNames[id] && labelNames[id].type !== 'system')
    .map((id) => labelNames[id].name);
  const unread = labelIds.includes('UNREAD');
  return {
    id: 'g:' + meta.id,
    gid: meta.id,
    gmail: true,
    folder,
    label: 'sonstiges',
    glabels,
    from: sender.name,
    addr: sender.addr,
    subject,
    time: fmtTime(meta.internalDate),
    ts: Number(meta.internalDate) || 0,
    unread,
    preview: snippet,
    body: '',
    bodyLoaded: false,
    wichtigste: [
      ['📌 Status', unread ? 'Ungelesen' : 'Gelesen'],
      ['🏷️ Labels', glabels.length ? glabels.join(', ') : 'Keine eigenen Labels']
    ]
  };
}

/* Voll-Nachricht: nur den Textkörper übernehmen (für die geöffnete Mail). */
function mapBody(full) {
  return extractBody(full && full.payload);
}

module.exports = {
  PERIODS, periodDays, periodLabel, buildQuery, buildAuthUrl,
  GmailClient, GmailError, exchangeCode, refreshAccessToken, revokeToken, classifyTokenCheck,
  validateClientId, validateClientSecret, parseClientJson,
  headerValue, parseSender, decodeBase64Url, extractBody, htmlToText,
  mapMessage, mapBody, SCOPES
};
