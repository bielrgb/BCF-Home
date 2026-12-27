'use strict';
/* =====================================================================
   BCF-Home Backend-Client (verbundene Version, ab 1.1.0)
   ---------------------------------------------------------------------
   Reines Node-Modul OHNE Electron-Abhängigkeit (isolierbar testbar).
   Spricht mit Supabase über die offiziellen HTTP-Schnittstellen
   (Auth, PostgREST, Storage, RPC) – nur mit Projekt-URL + anon-Key.

   SICHERHEIT:
   - Es gibt hier bewusst KEINEN service_role-Key. Der umgeht die
     Row-Level-Security und darf niemals in der App liegen.
   - Passwörter werden nur an den Supabase-Auth-Endpunkt geschickt und
     liegen serverseitig ausschließlich als bcrypt-Hash vor.
   - In der App werden nur Session-Tokens gehalten (Access/Refresh),
     niemals das Passwort.
   - Alle Zugriffe laufen über HTTPS und serverseitige RLS-Policies:
     Jedes Konto sieht nur seine eigenen Daten; Admin-Zugriff (Konto b)
     wird zusätzlich in den Datenbank-Funktionen geprüft.
   ===================================================================== */

/* Feste Konto-Liste der App (seit 1.1.4 fünf Konten: b, c, f, edin,
   m). Dient als Fallback/Validierung – die sichtbare Konto-Liste
   kommt im verbundenen Modus immer vom Server (listAccounts). */
const ACCOUNT_IDS = ['b', 'c', 'f', 'edin', 'm'];

/* Sichtbarer Benutzername -> technische Login-Kennung für Supabase Auth.
   Das ist KEIN Passwort und kein Geheimnis, nur eine feste Zuordnung. */
function loginEmail(username) {
  return String(username || '').trim().toLowerCase() + '@bcf-home.local';
}

class Backend {
  constructor(opts) {
    opts = opts || {};
    this.url = String(opts.url || '').replace(/\/+$/, '');
    this.anonKey = String(opts.anonKey || '');
    this.fetchImpl = opts.fetchImpl || (typeof fetch !== 'undefined' ? fetch : null);
    this.session = null; // { accessToken, refreshToken, expiresAt, userId }
    this.onSession = null; // Callback(session|null) – main.js speichert verschlüsselt
  }

  get configured() { return !!(this.url && this.anonKey && this.fetchImpl); }
  get loggedIn() { return !!(this.session && this.session.accessToken); }

  setSession(session) {
    this.session = session || null;
    if (this.onSession) { try { this.onSession(this.session); } catch (e) {} }
  }

  _headers(extra) {
    const h = {
      apikey: this.anonKey,
      Authorization: 'Bearer ' + (this.loggedIn ? this.session.accessToken : this.anonKey),
      'Content-Type': 'application/json'
    };
    return Object.assign(h, extra || {});
  }

  /* Zentraler Request: normalisiert Fehler. Netzwerkfehler werden als
     { ok:false, offline:true } gemeldet – die App zeigt dann ehrlich
     den Offline-Stand statt eines Absturzes.
     Seit 1.1.1: JEDE Anfrage hat ein hartes Timeout (15 s per
     AbortController). Ein hängender Server/Fetch blockiert die App
     nie mehr endlos – nach 15 s kommt sauber
     { ok:false, offline:true, error:'Zeitüberschreitung' } zurück. */
  async _raw(fullUrl, opts) {
    opts = opts || {};
    let res;
    const ctrl = new AbortController();
    const timer = setTimeout(() => { try { ctrl.abort(); } catch (e) {} }, 15000);
    try {
      res = await this.fetchImpl(fullUrl, {
        method: opts.method || 'GET',
        headers: opts.headers || this._headers(opts.headersExtra),
        body: opts.body != null ? (typeof opts.body === 'string' ? opts.body : JSON.stringify(opts.body)) : undefined,
        signal: ctrl.signal
      });
    } catch (e) {
      clearTimeout(timer);
      if (e && (e.name === 'AbortError' || e.code === 20)) {
        return { ok: false, offline: true, status: 0, error: 'Zeitüberschreitung' };
      }
      return { ok: false, offline: true, status: 0, error: 'Server nicht erreichbar' };
    }
    let data = null;
    const text = await res.text().catch(() => '');
    clearTimeout(timer);
    if (text) { try { data = JSON.parse(text); } catch (e) { data = text; } }
    if (!res.ok) {
      const msg = (data && (data.message || data.msg || data.error_description || data.error)) || ('HTTP ' + res.status);
      return { ok: false, status: res.status, error: String(msg), data };
    }
    return { ok: true, status: res.status, data };
  }

  _auth(path, opts) { return this._raw(this.url + '/auth/v1' + path, opts); }
  _rest(path, opts) { return this._raw(this.url + '/rest/v1' + path, opts); }
  _storage(path, opts) { return this._raw(this.url + '/storage/v1' + path, opts); }

  /* Leichter Server-Gesundheits-Check (seit 1.1.1): fragt nur die
     öffentlichen Auth-Einstellungen des Projekts ab (anon-Key genügt,
     keine Anmeldung nötig). Läuft über _raw → hat das 15-s-Timeout.
     Ergebnis: { ok, ms, error } – ok=true heißt: Server erreichbar. */
  async ping() {
    if (!this.configured) return { ok: false, ms: 0, error: 'Kein Server konfiguriert' };
    const t0 = Date.now();
    const r = await this._auth('/settings');
    return { ok: r.ok, ms: Date.now() - t0, error: r.ok ? '' : (r.error || 'Server nicht erreichbar') };
  }

  /* ---------------- Auth ---------------- */

  async signIn(username, password) {
    const r = await this._auth('/token?grant_type=password', {
      method: 'POST',
      body: { email: loginEmail(username), password: String(password || '') }
    });
    if (!r.ok) return r;
    // Absicherung (1.1.1): Eine „ok"-Antwort ohne Token darf keine
    // kaputte Sitzung erzeugen – ehrlich als Server-Fehler melden.
    if (!r.data || !r.data.access_token) {
      return { ok: false, status: r.status, error: 'Unerwartete Antwort vom Server (kein Token)' };
    }
    this.setSession({
      accessToken: r.data.access_token,
      refreshToken: r.data.refresh_token,
      expiresAt: Date.now() + (r.data.expires_in || 3600) * 1000,
      userId: r.data.user && r.data.user.id
    });
    return { ok: true, data: r.data.user };
  }

  async refreshSession() {
    if (!this.session || !this.session.refreshToken) return { ok: false, error: 'Keine Sitzung' };
    const r = await this._auth('/token?grant_type=refresh_token', {
      method: 'POST',
      headers: this._headers(),
      body: { refresh_token: this.session.refreshToken }
    });
    if (!r.ok) { this.setSession(null); return r; }
    this.setSession({
      accessToken: r.data.access_token,
      refreshToken: r.data.refresh_token,
      expiresAt: Date.now() + (r.data.expires_in || 3600) * 1000,
      userId: r.data.user && r.data.user.id
    });
    return { ok: true };
  }

  /* Access-Token bei Bedarf (60 s Puffer) erneuern. */
  async ensureToken() {
    if (!this.loggedIn) return false;
    if (this.session.expiresAt - Date.now() > 60 * 1000) return true;
    const r = await this.refreshSession();
    return r.ok;
  }

  async signOut() {
    if (this.loggedIn) {
      await this._auth('/logout', { method: 'POST' }).catch(() => {});
    }
    this.setSession(null);
    return { ok: true };
  }

  async updatePassword(newPassword) {
    if (!(await this.ensureToken())) return { ok: false, error: 'Nicht angemeldet' };
    return this._auth('/user', { method: 'PUT', body: { password: String(newPassword || '') } });
  }

  /* REST mit gültigem Token; bei 401 einmal Token erneuern und wiederholen. */
  async rest(path, opts) {
    opts = opts || {};
    if (this.loggedIn) await this.ensureToken();
    let r = await this._rest(path, opts);
    if (r.status === 401 && this.session && this.session.refreshToken) {
      const rr = await this.refreshSession();
      if (rr.ok) r = await this._rest(path, opts);
    }
    return r;
  }

  _q(params) {
    const parts = [];
    Object.keys(params || {}).forEach(k => { if (params[k] != null) parts.push(k + '=' + encodeURIComponent(params[k])); });
    return parts.length ? '?' + parts.join('&') : '';
  }

  /* ---------------- Fachliche Zugriffe ---------------- */

  async getMyAccount() {
    if (!this.loggedIn) return { ok: false, error: 'Nicht angemeldet' };
    const r = await this.rest('/accounts' + this._q({ select: '*', auth_user_id: 'eq.' + this.session.userId }));
    if (!r.ok) return r;
    const row = Array.isArray(r.data) ? r.data[0] : null;
    if (!row) return { ok: false, error: 'Kein Konto gefunden' };
    return { ok: true, data: row };
  }

  async listAccounts() {
    // 1.10.0: rank_label (individueller Rang pro Konto) kommt mit –
    // ABER nur, wenn die Spalte schon existiert (admin-user-edit-
    // schema.sql). Fehlt sie, wuerde PostgREST die GANZE Abfrage mit
    // 400 ablehnen und kein Konto wuerde mehr laden – darum bei einem
    // rank_label-Fehler ehrlich auf die alte Spaltenliste zurueck-
    // fallen (Rang-Anzeige laeuft dann im bisherigen Admin/Member-
    // Modell weiter, Admin-Rangwechsel degradiert sichtbar).
    const withRank = await this.rest('/accounts' + this._q({ select: 'id,username,display_name,avatar_path,is_admin,rank_label,created_at,updated_at', order: 'id.asc' }));
    if (withRank.ok) { this.accountsHaveRank = true; return withRank; }
    if (/rank_label/i.test(String(withRank.error || '') + ' ' + JSON.stringify(withRank.data || ''))) {
      this.accountsHaveRank = false;
      return this.rest('/accounts' + this._q({ select: 'id,username,display_name,avatar_path,is_admin,created_at,updated_at', order: 'id.asc' }));
    }
    return withRank;
  }

  /* ---------- 1.10.0: Admin bearbeitet fremde Konten ----------
     Name: geht mit den BESTEHENDEN Policies des Hauptschemas
     (accounts_update_admin + GRANTs) – keine neue SQL noetig.
     Rang (rank_label): braucht die neue Spalte aus
     admin-user-edit-schema.sql – fehlt sie, kommt ehrlich
     { ok:false, missing:true } zurueck.
     Status (presence): braucht die Admin-Update-Policy aus
     derselben SQL – ohne sie filtert RLS alle Zeilen weg, die
     Antwort ist leer und wird hier als missing gemeldet.
     NICHTS davon wird lokal vorgetaeuscht. */
  _missingColumn(r) {
    return !!r && (r.status === 400 || r.status === 404) && /rank_label|PGRST204|column .* does not exist|schema cache/i.test(String(r.error || '') + ' ' + JSON.stringify(r.data || ''));
  }

  async adminUpdateAccount(id, patch) {
    const r = await this.rest('/accounts' + this._q({ id: 'eq.' + id }), {
      method: 'PATCH', body: patch, headersExtra: { Prefer: 'return=representation' }
    });
    if (!r.ok && this._missingColumn(r)) return { ok: false, missing: true, error: r.error };
    if (r.ok && Array.isArray(r.data) && !r.data.length) return { ok: false, error: 'Keine Server-Erlaubnis für diese Änderung' };
    return r;
  }

  async adminSetPresence(accountId, status) {
    const r = await this.rest('/presence' + this._q({ account_id: 'eq.' + accountId }), {
      method: 'PATCH', body: { manual_status: status },
      headersExtra: { Prefer: 'return=representation' }
    });
    if (!r.ok && this._missingTable(r)) return { ok: false, missing: true, error: r.error };
    // Ohne die Admin-Policy (admin-user-edit-schema.sql) laesst RLS
    // den Admin keine fremde Presence-Zeile anfassen: PostgREST
    // antwortet dann mit Erfolg, aber NULL betroffenen Zeilen.
    if (r.ok && Array.isArray(r.data) && !r.data.length) {
      return { ok: false, missing: true, error: 'Server erlaubt dem Admin noch keine fremden Status (admin-user-edit-schema.sql fehlt)' };
    }
    return r;
  }

  /* ---------- 1.10.0: Feeds (feed_posts / feed_comments / feed_reactions) ----------
     Braucht feeds-schema.sql. Fehlen die Tabellen, melden alle
     Methoden ehrlich { ok:false, missing:true } – der Feed-Bereich
     zeigt dann „noch nicht eingerichtet" statt leerer Versprechen. */
  /* ---------- 1.10.0: Erinnerungen (memories) ----------
     Braucht erinnerungen-schema.sql. RLS auf dem Server regelt die
     Sichtbarkeit: eigene Eintraege immer, geteilte von allen fuenf,
     private Eintraege anderer NIE. Fehlt die Tabelle, melden alle
     Methoden ehrlich { ok:false, missing:true }. */
  async listMemories(limit) {
    const r = await this.rest('/memories' + this._q({ select: '*', order: 'day.asc', limit: String(limit || 500) }));
    if (!r.ok && this._missingTable(r)) return { ok: false, missing: true, error: r.error };
    return r;
  }

  async insertMemory(row) {
    const r = await this.rest('/memories', {
      method: 'POST', body: row, headersExtra: { Prefer: 'return=representation' }
    });
    if (!r.ok && this._missingTable(r)) return { ok: false, missing: true, error: r.error };
    return r;
  }

  async updateMemory(id, patch) {
    const r = await this.rest('/memories' + this._q({ id: 'eq.' + id }), {
      method: 'PATCH', body: patch, headersExtra: { Prefer: 'return=representation' }
    });
    if (!r.ok && this._missingTable(r)) return { ok: false, missing: true, error: r.error };
    // Leeres Ergebnis = RLS hat den Zugriff verweigert (nicht mein Eintrag).
    if (r.ok && Array.isArray(r.data) && r.data.length === 0) return { ok: false, missing: true, error: 'Kein Zugriff (RLS)' };
    return r;
  }

  async deleteMemory(id) {
    const r = await this.rest('/memories' + this._q({ id: 'eq.' + id }), { method: 'DELETE' });
    if (!r.ok && this._missingTable(r)) return { ok: false, missing: true, error: r.error };
    return r;
  }

  async listFeedPosts(limit) {
    const r = await this.rest('/feed_posts' + this._q({ select: '*', order: 'created_at.desc', limit: String(limit || 100) }));
    if (!r.ok && this._missingTable(r)) return { ok: false, missing: true, error: r.error };
    return r;
  }

  async insertFeedPost(row) {
    const r = await this.rest('/feed_posts', {
      method: 'POST', body: row, headersExtra: { Prefer: 'return=representation' }
    });
    if (!r.ok && this._missingTable(r)) return { ok: false, missing: true, error: r.error };
    return r;
  }

  async deleteFeedPost(id) {
    const r = await this.rest('/feed_posts' + this._q({ id: 'eq.' + id }), { method: 'DELETE' });
    if (!r.ok && this._missingTable(r)) return { ok: false, missing: true, error: r.error };
    return r;
  }

  async listFeedComments(limit) {
    const r = await this.rest('/feed_comments' + this._q({ select: '*', order: 'created_at.asc', limit: String(limit || 500) }));
    if (!r.ok && this._missingTable(r)) return { ok: false, missing: true, error: r.error };
    return r;
  }

  async insertFeedComment(row) {
    const r = await this.rest('/feed_comments', {
      method: 'POST', body: row, headersExtra: { Prefer: 'return=representation' }
    });
    if (!r.ok && this._missingTable(r)) return { ok: false, missing: true, error: r.error };
    return r;
  }

  async deleteFeedComment(id) {
    const r = await this.rest('/feed_comments' + this._q({ id: 'eq.' + id }), { method: 'DELETE' });
    if (!r.ok && this._missingTable(r)) return { ok: false, missing: true, error: r.error };
    return r;
  }

  async listFeedReactions(limit) {
    const r = await this.rest('/feed_reactions' + this._q({ select: '*', order: 'created_at.asc', limit: String(limit || 1000) }));
    if (!r.ok && this._missingTable(r)) return { ok: false, missing: true, error: r.error };
    return r;
  }

  async insertFeedReaction(row) {
    const r = await this.rest('/feed_reactions', {
      method: 'POST', body: row, headersExtra: { Prefer: 'return=representation' }
    });
    if (!r.ok && this._missingTable(r)) return { ok: false, missing: true, error: r.error };
    return r;
  }

  async deleteFeedReaction(postId, accountId, emoji) {
    const r = await this.rest('/feed_reactions' + this._q({
      post_id: 'eq.' + postId, account_id: 'eq.' + accountId, emoji: 'eq.' + emoji
    }), { method: 'DELETE' });
    if (!r.ok && this._missingTable(r)) return { ok: false, missing: true, error: r.error };
    return r;
  }

  /* ---------- 1.11.0: Feeds-Erweiterung (feeds-update-schema.sql) ----------
     pinned / edited_at / kind / source / link + UPDATE-Rechte.
     Fehlen die Spalten noch (SQL nicht ausgefuehrt), melden die
     Methoden ehrlich { ok:false, missing:true, updateMissing:true } –
     der Feed laeuft dann im 1.10.0-Stand weiter (Posten, Reagieren,
     Kommentieren, Loeschen), nur Anpinnen/Bearbeiten/News-Posts
     warten auf die SQL-Datei. */
  _missingColumn(r) {
    return !!r && (r.status === 400 || r.status === 404) &&
      /PGRST204|42703|column .* does not exist|could not find the .* column|schema cache/i.test(String(r.error || '') + ' ' + JSON.stringify((r && r.data) || ''));
  }

  async probeFeedColumns() {
    const r = await this.rest('/feed_posts' + this._q({ select: 'id,pinned,edited_at,kind,source,link', limit: '1' }));
    if (!r.ok && (this._missingTable(r) || this._missingColumn(r))) return { ok: false, missing: true, error: r.error };
    return r;
  }

  async updateFeedPost(id, patch) {
    const r = await this.rest('/feed_posts' + this._q({ id: 'eq.' + id }), {
      method: 'PATCH', body: patch, headersExtra: { Prefer: 'return=representation' }
    });
    if (!r.ok && (this._missingTable(r) || this._missingColumn(r))) return { ok: false, missing: true, updateMissing: true, error: r.error };
    // Leeres Ergebnis = RLS hat den Zugriff verweigert (nicht mein Post
    // und kein Admin) ODER feeds-update-schema.sql fehlt (keine
    // UPDATE-Policy) – beides ehrlich als missing melden.
    if (r.ok && Array.isArray(r.data) && r.data.length === 0) {
      return { ok: false, missing: true, updateMissing: true, error: 'Kein Zugriff (RLS) oder UPDATE-Rechte fehlen (feeds-update-schema.sql)' };
    }
    return r;
  }

  /* Admin-Top-Pin (1.12.0-Vorbereitung): alle bisherigen Top-Pins
     loesen, bevor ein neuer gesetzt wird – es gibt hoechstens EINEN
     (die DB sichert das zusaetzlich per Unique-Index ab). Fehlt die
     Spalte top_pinned noch (aktualisierte feeds-update-schema.sql
     nicht ausgefuehrt), kommt ehrlich updateMissing zurueck. */
  async clearFeedTopPins(exceptId) {
    const r = await this.rest('/feed_posts' + this._q({ top_pinned: 'eq.true', id: 'neq.' + exceptId }), {
      method: 'PATCH', body: { top_pinned: false }, headersExtra: { Prefer: 'return=representation' }
    });
    if (!r.ok && (this._missingTable(r) || this._missingColumn(r))) return { ok: false, missing: true, updateMissing: true, error: r.error };
    return r;
  }

  /* Admin „Feeds leeren" (1.11.0): loescht ALLE Posts serverseitig.
     Kommentare/Reaktionen fallen per ON DELETE CASCADE mit weg.
     PostgREST verlangt einen Filter – „id ungleich Nil-UUID" trifft
     jede Zeile. Die RLS-Delete-Policy des Admins (feeds-schema.sql)
     erlaubt das nur dem Admin-Konto. */
  async deleteAllFeedPosts() {
    const r = await this.rest('/feed_posts' + this._q({ id: 'neq.00000000-0000-0000-0000-000000000000' }), {
      method: 'DELETE', headersExtra: { Prefer: 'return=representation' }
    });
    if (!r.ok && this._missingTable(r)) return { ok: false, missing: true, error: r.error };
    return r;
  }

  async updateMyAccount(patch) {
    return this.rest('/accounts' + this._q({ auth_user_id: 'eq.' + this.session.userId }), {
      method: 'PATCH', body: patch, headersExtra: { Prefer: 'return=representation' }
    });
  }

  async getSettings(accountId) {
    const r = await this.rest('/account_settings' + this._q({ select: '*', account_id: 'eq.' + accountId }));
    if (!r.ok) return r;
    return { ok: true, data: Array.isArray(r.data) ? (r.data[0] || null) : null };
  }

  async upsertSettings(accountId, settingsObj) {
    const cur = await this.getSettings(accountId);
    const version = (cur.ok && cur.data ? (cur.data.version || 1) : 0) + 1;
    return this.rest('/account_settings' + this._q({ on_conflict: 'account_id' }), {
      method: 'POST',
      body: { account_id: accountId, settings: settingsObj, version },
      headersExtra: { Prefer: 'resolution=merge-duplicates,return=representation' }
    });
  }

  async getMySecurity() {
    const r = await this.rest('/account_security' + this._q({ select: '*' }));
    if (!r.ok) return r;
    return { ok: true, data: Array.isArray(r.data) ? (r.data[0] || null) : null };
  }

  async upsertMySecurity(accountId, patch) {
    return this.rest('/account_security' + this._q({ on_conflict: 'account_id' }), {
      method: 'POST',
      body: Object.assign({ account_id: accountId }, patch),
      headersExtra: { Prefer: 'resolution=merge-duplicates,return=representation' }
    });
  }

  async deleteSecurity(accountId) {
    return this.rest('/account_security' + this._q({ account_id: 'eq.' + accountId }), { method: 'DELETE' });
  }

  async listPresence() {
    return this.rest('/presence' + this._q({ select: '*' }));
  }

  async upsertPresence(accountId, patch) {
    return this.rest('/presence' + this._q({ on_conflict: 'account_id' }), {
      method: 'POST',
      body: Object.assign({ account_id: accountId }, patch),
      headersExtra: { Prefer: 'resolution=merge-duplicates' }
    });
  }

  /* 1.16.0: Oeffentliche Profil-Gestaltung (public_profiles).
     Fehlt die Tabelle (SQL nicht gelaufen), kommt ehrlich
     { ok:false, missing:true } zurueck – die App laeuft dann mit
     lokalem Fallback weiter und zeigt das offen an. */
  _pubFxMissing(r) {
    return !r.ok && (r.status === 404 || /public_profiles|PGRST205|does not exist|relation/i.test(String(r.error || '') + ' ' + JSON.stringify(r.data || '')));
  }
  async getPublicProfile(accountId) {
    const r = await this.rest('/public_profiles' + this._q({ select: 'fx,updated_at', account_id: 'eq.' + accountId }));
    if (!r.ok) return { ok: false, missing: this._pubFxMissing(r), error: r.error || 'Abruf fehlgeschlagen' };
    const row = Array.isArray(r.data) ? r.data[0] : null;
    if (!row) return { ok: true, data: null };
    return { ok: true, data: { fx: row.fx || {}, updatedAt: row.updated_at || null } };
  }
  async setPublicProfile(accountId, fx) {
    const r = await this.rest('/public_profiles' + this._q({ on_conflict: 'account_id' }), {
      method: 'POST',
      body: { account_id: accountId, fx: fx || {}, updated_at: new Date().toISOString() },
      headersExtra: { Prefer: 'resolution=merge-duplicates' }
    });
    if (!r.ok) return { ok: false, missing: this._pubFxMissing(r), error: r.error || 'Speichern fehlgeschlagen' };
    return { ok: true };
  }

  /* Tipp-Anzeige: Partner sieht „schreibt gerade …" (Presence-Zeile). */
  async setTyping(accountId, partnerId) {
    return this.upsertPresence(accountId, {
      typing_to: partnerId || null,
      typing_at: partnerId ? new Date().toISOString() : null
    });
  }

  /* Admin-Protokoll: Aktionen des Administrators nachvollziehbar halten. */
  async logAdminAction(adminId, action, target, detail) {
    return this.rest('/admin_actions', {
      method: 'POST',
      body: { admin_id: adminId, action, target: target || null, detail: detail || null },
      headersExtra: { Prefer: 'return=minimal' }
    });
  }

  async listAdminActions(limit) {
    return this.rest('/admin_actions' + this._q({
      select: '*', order: 'created_at.desc', limit: String(limit || 100)
    }));
  }

  async listDevices(accountId) {
    const params = { select: '*', order: 'last_seen_at.desc' };
    if (accountId) params.account_id = 'eq.' + accountId;
    return this.rest('/devices' + this._q(params));
  }

  async upsertDevice(row) {
    return this.rest('/devices' + this._q({ on_conflict: 'account_id,device_key' }), {
      method: 'POST',
      body: row,
      headersExtra: { Prefer: 'resolution=merge-duplicates,return=representation' }
    });
  }

  async deleteDevice(id) {
    return this.rest('/devices' + this._q({ id: 'eq.' + id }), { method: 'DELETE' });
  }

  async listChats() {
    return this.rest('/chats' + this._q({ select: '*' }));
  }

  async listMessages(chatId, limit) {
    return this.rest('/messages' + this._q({
      select: '*', chat_id: 'eq.' + chatId,
      order: 'created_at.desc', limit: String(limit || 300)
    }));
  }

  async insertMessage(row) {
    return this.rest('/messages', {
      method: 'POST', body: row,
      headersExtra: { Prefer: 'return=representation' }
    });
  }

  /* Nachrichten an mich als zugestellt markieren. */
  async markDelivered(chatId, myAccountId) {
    return this.rest('/messages' + this._q({
      chat_id: 'eq.' + chatId,
      sender_account_id: 'neq.' + myAccountId,
      delivered_at: 'is.null'
    }), { method: 'PATCH', body: { delivered_at: new Date().toISOString() } });
  }

  /* Nachrichten des Partners in diesem Chat als gelesen markieren. */
  async markRead(chatId, myAccountId) {
    const now = new Date().toISOString();
    return this.rest('/messages' + this._q({
      chat_id: 'eq.' + chatId,
      sender_account_id: 'neq.' + myAccountId,
      read_at: 'is.null'
    }), { method: 'PATCH', body: { read_at: now, delivered_at: now } });
  }

  async listSuggestions() {
    return this.rest('/suggestions' + this._q({ select: '*', order: 'created_at.desc', limit: '200' }));
  }

  async insertSuggestion(row) {
    // WICHTIG (Fix 1.1.2, per Live-Test gefunden): KEIN
    // return=representation! Auf "suggestions" gibt es bewusst keine
    // SELECT-Policy fuer normale Konten (lesen darf nur der Admin) –
    // mit RETURNING wendet PostgREST die SELECT-Policy auf die neue
    // Zeile an und der INSERT scheitert mit einem RLS-Fehler (403),
    // obwohl die INSERT-Policy den Eintrag erlaubt. Mit
    // return=minimal kommt der Vorschlag zuverlaessig an.
    return this.rest('/suggestions', {
      method: 'POST', body: row,
      headersExtra: { Prefer: 'return=minimal' }
    });
  }

  /* Support-Anfrage / Fehler-Bericht (seit 1.1.2): eigener Eintragstyp
     kind='support' in derselben Tabelle wie die Vorschlaege, mit
     Betreff (subject) und optionalem Log-Anhang (attachment_path im
     privaten Bucket "support-files") oder Sprachnotiz (audio_path).
     ACHTUNG: Der Server braucht dafuer die Migration aus
     support-schema.sql (Enum-Wert 'support' + neue Spalten + Bucket).
     Solange sie nicht ausgefuehrt ist, lehnt der Server den Eintrag
     ab und die App merkt ihn lokal vor (Warteschlange). */
  async insertSupport(row) {
    // Wie bei insertSuggestion: return=minimal ist Pflicht, weil es
    // fuer normale Konten keine SELECT-Policy auf der Tabelle gibt
    // (siehe Kommentar dort).
    return this.rest('/suggestions', {
      method: 'POST', body: row,
      headersExtra: { Prefer: 'return=minimal' }
    });
  }

  async updateSuggestion(id, patch) {
    return this.rest('/suggestions' + this._q({ id: 'eq.' + id }), {
      method: 'PATCH', body: patch,
      headersExtra: { Prefer: 'return=representation' }
    });
  }

  /* ---------------- Support-TICKETS (ab 1.22.0) ----------------
     Eigener Bereich „🎫 Support Tickets" in der App – auf derselben
     Tabelle "suggestions" (kind='support') wie bisher, KEINE zweite
     Datenquelle. Der Server braucht dafuer die Migration
     support-tickets-schema.sql (Spalten category/ticket_status/
     ticket_pinned/ticket_no, Tabelle support_replies, RLS):
     - Nutzer lesen per RLS nur ihre eigenen, NICHT geschlossenen
       Tickets (geschlossen = fuer den Nutzer ausgeblendet; der
       Admin sieht per Admin-Policy weiter alles inkl. Verlauf).
     - Der Verlauf liegt in "support_replies"; schreiben duerfen
       Ticket-Eigentümer + Admin, der Status nur der Admin. */
  async listMyTickets(accountId) {
    return this.rest('/suggestions' + this._q({
      select: '*', kind: 'eq.support',
      sender_account_id: 'eq.' + accountId,
      order: 'created_at.desc', limit: '200'
    }));
  }

  /* ---------------- Papierkorb (1.25.0, nur Admin) ----------------
     Weglegen ist ein Soft-Delete ueber die Spalten ticket_trashed /
     ticket_trashed_at (ticket-papierkorb-schema.sql). Der PATCH zum
     Weglegen ist serverseitig auf GESCHLOSSENE Tickets begrenzt
     (Filter ticket_status='geschlossen') – offene Tickets koennen
     nicht weggelegt werden, auch nicht mit Hand gebastelt. Fehlt die
     Spalte (SQL nicht gelaufen), kommt { missing:true,
     trashMissing:true } zurueck und die App zeigt den ehrlichen
     Hinweis statt eines Fehlers. Fuer den Ticket-Ersteller aendert
     sich NICHTS: Weggelegte sind geschlossen (state='done') und damit
     per RLS schon heute fuer ihn unsichtbar. */
  async trashTicket(id) {
    const r = await this.rest('/suggestions' + this._q({
      id: 'eq.' + id, kind: 'eq.support', ticket_status: 'eq.geschlossen'
    }), {
      method: 'PATCH',
      body: { ticket_trashed: true, ticket_trashed_at: new Date().toISOString() },
      headersExtra: { Prefer: 'return=representation' }
    });
    if (!r.ok && this._missingColumn(r)) return { ok: false, missing: true, trashMissing: true, error: r.error };
    if (r.ok && (!Array.isArray(r.data) || !r.data.length)) return { ok: false, error: 'Nur geschlossene Tickets können in den Papierkorb verschoben werden.' };
    return r;
  }

  /* Wiederherstellen: Das Ticket kommt als GESCHLOSSENES Ticket in
     die normale Eingangs-Liste zurueck (Status bleibt 'geschlossen',
     fuer den Nutzer weiter unsichtbar wie jedes geschlossene). */
  async restoreTicket(id) {
    const r = await this.rest('/suggestions' + this._q({
      id: 'eq.' + id, kind: 'eq.support', ticket_trashed: 'eq.true'
    }), {
      method: 'PATCH',
      body: { ticket_trashed: false, ticket_trashed_at: null },
      headersExtra: { Prefer: 'return=representation' }
    });
    if (!r.ok && this._missingColumn(r)) return { ok: false, missing: true, trashMissing: true, error: r.error };
    if (r.ok && (!Array.isArray(r.data) || !r.data.length)) return { ok: false, error: 'Das Ticket liegt nicht im Papierkorb.' };
    return r;
  }

  /* Endgueltig loeschen – NUR aus dem Papierkorb (Filter
     ticket_trashed=true). Der Verlauf in support_replies faellt per
     ON DELETE CASCADE mit weg. Die DELETE-Policy (nur Admin) kommt
     aus ticket-papierkorb-schema.sql; ohne sie trifft der DELETE
     serverseitig keine Zeile (RLS) und es kommt ehrlich „nicht
     geloescht" zurueck statt eines stillen Erfolgs. */
  async deleteTicketForever(id) {
    const r = await this.rest('/suggestions' + this._q({
      id: 'eq.' + id, kind: 'eq.support', ticket_trashed: 'eq.true'
    }), {
      method: 'DELETE',
      headersExtra: { Prefer: 'return=representation' }
    });
    if (!r.ok && this._missingColumn(r)) return { ok: false, missing: true, trashMissing: true, error: r.error };
    if (r.ok && (!Array.isArray(r.data) || !r.data.length)) return { ok: false, error: 'Nicht gelöscht – das Ticket liegt nicht (mehr) im Papierkorb oder die Server-Rechte fehlen (ticket-papierkorb-schema.sql ausführen).' };
    return r;
  }

  async listTicketReplies(ticketId) {
    return this.rest('/support_replies' + this._q({
      select: '*', ticket_id: 'eq.' + ticketId,
      order: 'created_at.asc', limit: '500'
    }));
  }

  /* Nur die Meta-Daten aller Antworten zu einer Liste von Tickets
     (fuer Karten-Anzeige: Anzahl, letzte Aktivitaet, letzter Autor). */
  async listRepliesMeta(ticketIds) {
    const ids = (ticketIds || []).filter(Boolean);
    if (!ids.length) return { ok: true, data: [] };
    return this.rest('/support_replies' + this._q({
      select: 'ticket_id,author_account_id,created_at,is_status',
      ticket_id: 'in.(' + ids.join(',') + ')',
      order: 'created_at.asc', limit: '2000'
    }));
  }

  async insertTicketReply(row) {
    // return=representation ist hier ok: Anders als bei "suggestions"
    // gibt es auf "support_replies" eine SELECT-Policy fuer die
    // Beteiligten (Eigentümer + Admin), die neue Zeile ist also fuer
    // den Verfasser lesbar.
    return this.rest('/support_replies', {
      method: 'POST', body: row,
      headersExtra: { Prefer: 'return=representation' }
    });
  }

  async rpc(name, args) {
    if (this.loggedIn) await this.ensureToken();
    return this._rest('/rpc/' + name, { method: 'POST', body: args || {} });
  }

  /* ---------------- Hauptprojekte (ab 1.4.0) ----------------
     Gemeinsame Projektliste in public.main_projects. RLS auf dem
     Server: alle angemeldeten Konten duerfen LESEN, schreiben
     (insert/update/delete) darf NUR der Admin (public.is_admin()).
     Die Sperre ist also serverseitig echt – die App blendet fuer
     Nicht-Admins nur zusaetzlich die Bedienelemente aus.
     Braucht die Migration main-projects-schema.sql; solange die
     Tabelle fehlt, meldet listMainProjects einen 404-Fehler und die
     App laeuft ehrlich im bisherigen lokalen Stand weiter. */
  async listMainProjects() {
    return this.rest('/main_projects' + this._q({ select: '*', order: 'sort.asc,created_at.asc' }));
  }

  async upsertMainProject(row) {
    return this.rest('/main_projects' + this._q({ on_conflict: 'id' }), {
      method: 'POST', body: row,
      headersExtra: { Prefer: 'resolution=merge-duplicates,return=representation' }
    });
  }

  async deleteMainProject(id) {
    return this.rest('/main_projects' + this._q({ id: 'eq.' + id }), { method: 'DELETE' });
  }

  /* App-Infos (ab 1.4.0, gleiche Migration): EINE Zeile (id='global')
     mit allen Anzeige-Texten des Info-Bereichs als JSONB. Alle lesen,
     nur der Admin schreibt (RLS). Das Feld version_label ist reiner
     Anzeigetext – die Update-Pruefung nutzt es NIRGENDS. */
  async getAppInfo() {
    const r = await this.rest('/app_info' + this._q({ select: '*', id: 'eq.global' }));
    if (!r.ok) return r;
    return { ok: true, data: Array.isArray(r.data) ? (r.data[0] || null) : null };
  }

  async upsertAppInfo(data) {
    return this.rest('/app_info' + this._q({ on_conflict: 'id' }), {
      method: 'POST', body: { id: 'global', data },
      headersExtra: { Prefer: 'resolution=merge-duplicates,return=representation' }
    });
  }

  /* Admin-Rundnachrichten (ab 1.6.0, gleiche Migration): Alle lesen,
     senden darf nur der Admin (RLS erzwingt). */
  async listBroadcasts() {
    return this.rest('/broadcasts' + this._q({ select: '*', order: 'created_at.desc', limit: '50' }));
  }

  async deleteBroadcast(id) {
    return this.rest('/broadcasts' + this._q({ id: 'eq.' + id }), { method: 'DELETE' });
  }

  async insertBroadcast(body) {
    return this.rest('/broadcasts', {
      method: 'POST', body: { body, created_by: 'b' },
      headersExtra: { Prefer: 'return=representation' }
    });
  }

  /* ---------------- Storage (private Buckets, signierte URLs) ---------------- */

  /* ---------- 1.9.0: Login-Freigabe (login_requests) ----------
     Fehlt die Tabelle (SQL nicht ausgefuehrt), melden die Methoden
     ehrlich { ok:false, missing:true } – die App degradiert dann
     sichtbar statt so zu tun, als gaebe es die Freigabe. */
  _missingTable(r) {
    return !!r && (r.status === 404 || /PGRST205|schema cache|does not exist|relation .* does not exist/i.test(String(r.error || '')));
  }

  async insertLoginRequest(row) {
    const r = await this.rest('/login_requests', {
      method: 'POST', body: row, headersExtra: { Prefer: 'return=representation' }
    });
    if (!r.ok && this._missingTable(r)) return { ok: false, missing: true, error: r.error };
    return r;
  }

  async getLoginRequest(id) {
    const r = await this.rest('/login_requests' + this._q({ select: '*', id: 'eq.' + id }));
    if (!r.ok && this._missingTable(r)) return { ok: false, missing: true, error: r.error };
    if (!r.ok) return r;
    const row = Array.isArray(r.data) ? r.data[0] : null;
    return { ok: true, data: row };
  }

  async listPendingLoginRequests(accountId) {
    const r = await this.rest('/login_requests' + this._q({
      select: '*', account_id: 'eq.' + accountId, status: 'eq.pending',
      order: 'created_at.asc', limit: '5'
    }));
    if (!r.ok && this._missingTable(r)) return { ok: false, missing: true, error: r.error };
    return r;
  }

  async decideLoginRequest(id, status) {
    const r = await this.rest('/login_requests' + this._q({ id: 'eq.' + id, status: 'eq.pending' }), {
      method: 'PATCH', body: { status, decided_at: new Date().toISOString() },
      headersExtra: { Prefer: 'return=representation' }
    });
    if (!r.ok && this._missingTable(r)) return { ok: false, missing: true, error: r.error };
    return r;
  }

  /* ---------- 1.9.0: Chat-Extras (Reaktionen + Anhaenge) ---------- */
  async listReactions(chatId) {
    const r = await this.rest('/message_reactions' + this._q({
      select: '*', chat_id: 'eq.' + chatId, order: 'created_at.asc', limit: '500'
    }));
    if (!r.ok && this._missingTable(r)) return { ok: false, missing: true, error: r.error };
    return r;
  }

  async insertReaction(row) {
    const r = await this.rest('/message_reactions', {
      method: 'POST', body: row, headersExtra: { Prefer: 'return=representation' }
    });
    if (!r.ok && this._missingTable(r)) return { ok: false, missing: true, error: r.error };
    return r;
  }

  async deleteReaction(chatId, messageId, accountId, emoji) {
    const r = await this.rest('/message_reactions' + this._q({
      chat_id: 'eq.' + chatId, message_id: 'eq.' + messageId,
      account_id: 'eq.' + accountId, emoji: 'eq.' + emoji
    }), { method: 'DELETE' });
    if (!r.ok && this._missingTable(r)) return { ok: false, missing: true, error: r.error };
    return r;
  }

  async listAttachments(chatId) {
    const r = await this.rest('/message_attachments' + this._q({
      select: '*', chat_id: 'eq.' + chatId, order: 'created_at.asc', limit: '500'
    }));
    if (!r.ok && this._missingTable(r)) return { ok: false, missing: true, error: r.error };
    return r;
  }

  async insertAttachment(row) {
    const r = await this.rest('/message_attachments', {
      method: 'POST', body: row, headersExtra: { Prefer: 'return=representation' }
    });
    if (!r.ok && this._missingTable(r)) return { ok: false, missing: true, error: r.error };
    return r;
  }

  async storageUpload(bucket, pathName, base64, contentType) {
    if (!(await this.ensureToken())) return { ok: false, error: 'Nicht angemeldet' };
    const buf = Buffer.from(String(base64 || ''), 'base64');
    let res;
    const ctrl = new AbortController();
    const timer = setTimeout(() => { try { ctrl.abort(); } catch (e) {} }, 15000);
    try {
      res = await this.fetchImpl(this.url + '/storage/v1/object/' + bucket + '/' + pathName, {
        method: 'POST',
        headers: {
          apikey: this.anonKey,
          Authorization: 'Bearer ' + this.session.accessToken,
          'Content-Type': contentType || 'application/octet-stream',
          'x-upsert': 'true'
        },
        body: buf,
        signal: ctrl.signal
      });
    } catch (e) {
      clearTimeout(timer);
      if (e && (e.name === 'AbortError' || e.code === 20)) {
        return { ok: false, offline: true, status: 0, error: 'Zeitüberschreitung' };
      }
      return { ok: false, offline: true, status: 0, error: 'Server nicht erreichbar' };
    }
    clearTimeout(timer);
    const text = await res.text().catch(() => '');
    let data = null; try { data = text ? JSON.parse(text) : null; } catch (e) { data = text; }
    if (!res.ok) return { ok: false, status: res.status, error: (data && data.message) || ('HTTP ' + res.status), data };
    return { ok: true, data };
  }

  /* Storage-Objekte auflisten (1.11.0, fuer die Feed-Bild-Aufraeumung
     beim Auto-Loeschen und bei „Feeds leeren"). */
  async storageList(bucket, prefix) {
    if (!(await this.ensureToken())) return { ok: false, error: 'Nicht angemeldet' };
    const r = await this._storage('/object/list/' + bucket, {
      method: 'POST', body: { prefix: prefix || '', limit: 1000, offset: 0, sortBy: { column: 'name', order: 'asc' } }
    });
    return r;
  }

  /* Storage-Objekte loeschen (1.11.0). Die Storage-Policies regeln,
     wer darf: eigene Dateien jeder, Feed-Bilder zusaetzlich der Admin
     (bcf_feedimages_delete_admin). */
  async storageRemove(bucket, paths) {
    if (!(await this.ensureToken())) return { ok: false, error: 'Nicht angemeldet' };
    const list = (paths || []).filter(Boolean);
    if (!list.length) return { ok: true, data: [] };
    const r = await this._storage('/object/' + bucket, {
      method: 'DELETE', body: { prefixes: list }
    });
    return r;
  }

  async storageSignedUrl(bucket, pathName, expiresIn) {
    if (this.loggedIn) await this.ensureToken();
    const r = await this._storage('/object/sign/' + bucket + '/' + pathName, {
      method: 'POST', body: { expiresIn: expiresIn || 604800 }
    });
    if (!r.ok) return r;
    const signed = r.data && r.data.signedURL ? r.data.signedURL : '';
    return { ok: true, data: { url: signed ? (this.url + '/storage/v1' + signed) : '' } };
  }
}

module.exports = { Backend, loginEmail, ACCOUNT_IDS };
