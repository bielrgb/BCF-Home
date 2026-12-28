'use strict';
/* =====================================================================
   BCF-Home 2.2.0 – Steam-Modul (reines Node, KEIN Electron nötig)
   ---------------------------------------------------------------------
   Alles Netzige rund um Steam an EINER Stelle (Vorbild: spotify.js):
   - Offizielle Steam Web API (api.steampowered.com) mit dem
     persönlichen API-Key des Nutzers. Der Key wird NICHT hier
     gespeichert – er kommt per Einrichtungs-Assistenten (Ablage:
     safeStorage im Main-Prozess, bcf-steam.bin, pro Launcher-Konto
     getrennt, zusammen mit der SteamID des Kontos).
   - Profil, Level, zuletzt gespielt, eigene Spiele (Bibliothek),
     Freundesliste (Batch-Summaries), Erfolge (Schema + Fortschritt)
     und die Wunschliste (Store-Daten, Region DE/EUR, nur ansehen).
   - KEINE Käufe, KEINE Kaufhistorie (Biel hat das ausdrücklich
     gekippt) – hier gibt es bewusst keine Store-Kauf-Funktion.
   Schlanke, anzeigefertige Datenformen – der Renderer bekommt nie
   das rohe Steam-Objekt (kleiner, stabiler, testbar).
   ===================================================================== */

const API_BASE = 'https://api.steampowered.com';
const STORE_BASE = 'https://store.steampowered.com';
const CDN = 'https://cdn.cloudflare.steamstatic.com/steam/apps/';

class SteamError extends Error {
  constructor(message, code) {
    super(message);
    this.name = 'SteamError';
    this.code = code || 'steam_error';
  }
}

/* ---------- Key- + Eingabe-Prüfung (Assistent) ---------- */
/* Steam-API-Keys sind 32 Hex-Zeichen. Ehrlich prüfen wie bei der
   Spotify-Client-ID: Leerzeichen raus, sonst klare Fehlermeldung. */
function validateApiKey(raw) {
  const v = String(raw == null ? '' : raw).trim();
  if (!v) throw new SteamError('Bitte den Steam-API-Key einfügen.', 'key_empty');
  if (!/^[0-9a-fA-F]{32}$/.test(v)) {
    throw new SteamError('Das sieht nicht nach einem Steam-API-Key aus (32 Zeichen, Zahlen + a–f). Bitte von der Steam-Key-Seite kopieren.', 'key_format');
  }
  return v.toUpperCase();
}

function isSteamId64(v) {
  return /^7656119\d{10}$/.test(String(v || ''));
}

/* Eingabe des Assistenten einordnen: SteamID64 direkt, Profil-Link
   mit /profiles/<id> oder /id/<vanity>, oder reiner Vanity-Name.
   Liefert { kind:'id64'|'vanity', value } – das Auflösen des Vanity-
   Namens passiert in resolveSteamId (braucht den Key + Netz). */
function parseSteamIdInput(raw) {
  const v = String(raw == null ? '' : raw).trim();
  if (!v) throw new SteamError('Bitte deine SteamID oder deinen Steam-Profil-Link einfügen.', 'id_empty');
  const prof = v.match(/steamcommunity\.com\/profiles\/(\d{17})/i);
  if (prof) {
    if (!isSteamId64(prof[1])) throw new SteamError('Die SteamID im Link sieht nicht gültig aus (17 Ziffern).', 'id_format');
    return { kind: 'id64', value: prof[1] };
  }
  const van = v.match(/steamcommunity\.com\/id\/([^\/?#\s]+)/i);
  if (van) return { kind: 'vanity', value: decodeURIComponent(van[1]) };
  if (isSteamId64(v)) return { kind: 'id64', value: v };
  if (/^\d+$/.test(v)) throw new SteamError('Das ist keine gültige SteamID64 (17 Ziffern, beginnt mit 7656119…). Am einfachsten: deinen Steam-Profil-Link einfügen.', 'id_format');
  if (/^[A-Za-z0-9_\-]{2,64}$/.test(v)) return { kind: 'vanity', value: v };
  throw new SteamError('Bitte eine SteamID64 oder deinen Steam-Profil-Link einfügen.', 'id_format');
}

/* ---------- Links (Spiel starten / im Client öffnen) ---------- */
function launchUrl(appId) { return 'steam://rungameid/' + String(appId || ''); }
function storeUrl(appId) { return 'steam://store/' + String(appId || ''); }

/* ---------- HTTP ---------- */
async function fetchJson(url, what) {
  let res;
  try {
    res = await fetch(url);
  } catch (e) {
    throw new SteamError((what || 'Steam') + ' nicht erreichbar (Netzwerk?): ' + e.message, 'network');
  }
  if (res.status === 401 || res.status === 403) {
    const err = new SteamError('Steam hat die Anfrage abgelehnt (HTTP ' + res.status + ') – API-Key ungültig oder das Profil ist dafür zu privat eingestellt.', 'http_' + res.status);
    err.status = res.status;
    throw err;
  }
  if (!res.ok) {
    const err = new SteamError((what || 'Steam') + ': HTTP ' + res.status, 'http_' + res.status);
    err.status = res.status;
    throw err;
  }
  try { return await res.json(); }
  catch (e) { throw new SteamError((what || 'Steam') + ': Antwort war kein gültiges JSON.', 'bad_json'); }
}

function apiUrl(iface, method, version, params) {
  const q = new URLSearchParams(params || {});
  return API_BASE + '/' + iface + '/' + method + '/' + version + '/?' + q.toString();
}

async function apiGet(apiKey, iface, method, version, params) {
  const p = Object.assign({ key: apiKey, format: 'json' }, params || {});
  return fetchJson(apiUrl(iface, method, version, p), 'Steam-API');
}

/* ---------- Schlanke Datenformen ---------- */
const PERSONA_LABELS = {
  0: 'Offline', 1: 'Online', 2: 'Beschäftigt', 3: 'Abwesend',
  4: 'Schlummern', 5: 'Handeln', 6: 'Spielen'
};
function unixToIso(sec) {
  const n = Number(sec || 0);
  return n > 0 ? new Date(n * 1000).toISOString() : null;
}
function slimPlayer(p) {
  if (!p || !p.steamid) return null;
  const state = Number(p.personastate || 0);
  const gameId = p.gameid ? String(p.gameid) : '';
  return {
    steamId: String(p.steamid),
    name: p.personaname || 'Steam-Nutzer',
    avatar: p.avatarfull || p.avatarmedium || p.avatar || '',
    avatarMedium: p.avatarmedium || p.avatar || '',
    personaState: state,
    stateLabel: gameId ? 'Im Spiel' : (PERSONA_LABELS[state] || 'Offline'),
    inGame: !!gameId,
    gameId: gameId,
    gameName: p.gameextrainfo || '',
    profileUrl: p.profileurl || '',
    visibility: Number(p.communityvisibilitystate || 0),
    lastLogoff: unixToIso(p.lastlogoff),
    country: p.loccountrycode || '',
    created: unixToIso(p.timecreated),
    friendsSince: null
  };
}
function coverUrls(appId) {
  return {
    cover: CDN + appId + '/header.jpg',
    coverTall: CDN + appId + '/library_600x900.jpg'
  };
}
function slimGame(g) {
  if (!g || g.appid == null) return null;
  const appId = String(g.appid);
  const c = coverUrls(appId);
  return {
    appId: appId,
    name: g.name || ('App ' + appId),
    cover: c.cover,
    coverTall: c.coverTall,
    playtimeForever: Number(g.playtime_forever || 0),
    playtime2Weeks: (g.playtime_2weeks == null ? null : Number(g.playtime_2weeks)),
    lastPlayed: unixToIso(g.rtime_last_played)
  };
}

/* ---------- API-Aufrufe ---------- */
async function playerSummaries(apiKey, steamIds) {
  const ids = (steamIds || []).map(String).filter(Boolean);
  const out = [];
  for (let i = 0; i < ids.length; i += 100) {
    const chunk = ids.slice(i, i + 100);
    const data = await apiGet(apiKey, 'ISteamUser', 'GetPlayerSummaries', 'v2', { steamids: chunk.join(',') });
    const players = (data && data.response && data.response.players) || [];
    for (const p of players) { const s = slimPlayer(p); if (s) out.push(s); }
  }
  return out;
}

async function mySummary(apiKey, steamId) {
  const list = await playerSummaries(apiKey, [steamId]);
  return list.length ? list[0] : null;
}

async function resolveVanity(apiKey, vanity) {
  const data = await apiGet(apiKey, 'ISteamUser', 'ResolveVanityURL', 'v1', { vanityurl: String(vanity || '') });
  const r = (data && data.response) || {};
  if (Number(r.success) === 1 && isSteamId64(r.steamid)) return String(r.steamid);
  throw new SteamError('Steam konnte den Profil-Namen „' + String(vanity || '') + '" nicht finden. Bitte prüfe den Namen oder füge direkt deinen Profil-Link ein.', 'vanity_not_found');
}

async function resolveSteamId(apiKey, rawInput) {
  const parsed = parseSteamIdInput(rawInput);
  if (parsed.kind === 'id64') return parsed.value;
  return resolveVanity(apiKey, parsed.value);
}

async function steamLevel(apiKey, steamId) {
  const data = await apiGet(apiKey, 'IPlayerService', 'GetSteamLevel', 'v1', { steamid: steamId });
  const lvl = data && data.response && data.response.player_level;
  return (lvl == null ? null : Number(lvl));
}

async function ownedGames(apiKey, steamId) {
  const data = await apiGet(apiKey, 'IPlayerService', 'GetOwnedGames', 'v1', {
    steamid: steamId, include_appinfo: '1', include_played_free_games: '1'
  });
  const resp = (data && data.response) || {};
  /* Privates Profil: Steam liefert ein leeres response-Objekt ganz
     ohne „games" – ehrlich als „privat/leer" melden statt Fake. */
  if (!Array.isArray(resp.games)) return { available: false, games: [], total: 0 };
  const games = resp.games.map(slimGame).filter(Boolean);
  games.sort((a, b) => {
    const ta = a.lastPlayed ? Date.parse(a.lastPlayed) : 0;
    const tb = b.lastPlayed ? Date.parse(b.lastPlayed) : 0;
    if (tb !== ta) return tb - ta;
    return b.playtimeForever - a.playtimeForever;
  });
  return { available: true, games: games, total: Number(resp.game_count != null ? resp.game_count : games.length) };
}

async function recentlyPlayed(apiKey, steamId, count) {
  const data = await apiGet(apiKey, 'IPlayerService', 'GetRecentlyPlayedGames', 'v1', {
    steamid: steamId, count: String(count || 10)
  });
  const resp = (data && data.response) || {};
  if (!Array.isArray(resp.games)) return [];
  return resp.games.map(slimGame).filter(Boolean);
}

/* Freunde: Liste (IDs + „Freunde seit") + Summaries im Batch.
   Sortierung: im Spiel zuerst, dann online, dann offline;
   innerhalb der Gruppe nach Name. */
function sortFriends(list) {
  const rank = (f) => f.inGame ? 0 : (f.personaState > 0 ? 1 : 2);
  return list.slice().sort((a, b) => {
    const d = rank(a) - rank(b);
    if (d) return d;
    return String(a.name).localeCompare(String(b.name), 'de');
  });
}
async function friends(apiKey, steamId) {
  const data = await apiGet(apiKey, 'ISteamUser', 'GetFriendList', 'v1', {
    steamid: steamId, relationship: 'friend'
  });
  const raw = (data && data.friendslist && data.friendslist.friends) || [];
  const since = {};
  const ids = [];
  for (const f of raw) {
    if (f && f.steamid) { ids.push(String(f.steamid)); since[String(f.steamid)] = unixToIso(f.friend_since); }
  }
  if (!ids.length) return [];
  const sums = await playerSummaries(apiKey, ids);
  for (const s of sums) s.friendsSince = since[s.steamId] || null;
  return sortFriends(sums);
}

/* Erfolge eines Spiels: Schema (Namen/Icons/Beschreibungen) +
   Spieler-Fortschritt zusammenführen. Spiele ohne Erfolge oder
   mit gesperrten Statistiken melden ehrlich „nicht verfügbar". */
async function gameAchievements(apiKey, steamId, appId) {
  const id = String(appId || '');
  if (!/^\d+$/.test(id)) throw new SteamError('Ungültige Spiel-ID.', 'bad_appid');
  let schema = null;
  try {
    schema = await apiGet(apiKey, 'ISteamUserStats', 'GetSchemaForGame', 'v2', { appid: id, l: 'german' });
  } catch (e) { schema = null; }
  const stats = schema && schema.game && schema.game.availableGameStats;
  const schemaAchs = (stats && Array.isArray(stats.achievements)) ? stats.achievements : [];
  if (!schemaAchs.length) {
    return { available: false, reason: 'no_achievements', appId: id, gameName: (schema && schema.game && schema.game.gameName) || '', items: [], total: 0, unlocked: 0, percent: 0 };
  }
  let player = null;
  try {
    player = await apiGet(apiKey, 'ISteamUserStats', 'GetPlayerAchievements', 'v1', { appid: id, steamid: steamId, l: 'german' });
  } catch (e) {
    return { available: false, reason: 'stats_locked', appId: id, gameName: (schema.game && schema.game.gameName) || '', items: [], total: schemaAchs.length, unlocked: 0, percent: 0 };
  }
  const ps = (player && player.playerstats) || {};
  if (!ps.success || !Array.isArray(ps.achievements)) {
    return { available: false, reason: 'stats_locked', appId: id, gameName: ps.gameName || (schema.game && schema.game.gameName) || '', items: [], total: schemaAchs.length, unlocked: 0, percent: 0 };
  }
  const mine = {};
  for (const a of ps.achievements) if (a && a.apiname) mine[a.apiname] = a;
  const items = schemaAchs.map((s) => {
    const m = mine[s.name] || {};
    return {
      apiName: s.name,
      name: s.displayName || s.name,
      description: s.description || '',
      icon: m.achieved ? (s.icon || '') : (s.icongray || s.icon || ''),
      iconColor: s.icon || '',
      iconGray: s.icongray || '',
      hidden: Number(s.hidden || 0) === 1,
      achieved: Number(m.achieved || 0) === 1,
      unlockTime: unixToIso(m.unlocktime)
    };
  });
  items.sort((a, b) => (b.achieved - a.achieved) || String(a.name).localeCompare(String(b.name), 'de'));
  const unlocked = items.filter(i => i.achieved).length;
  return {
    available: true, reason: '', appId: id,
    gameName: ps.gameName || (schema.game && schema.game.gameName) || '',
    items: items, total: items.length, unlocked: unlocked,
    percent: items.length ? Math.round((unlocked / items.length) * 100) : 0
  };
}

/* Wunschliste – NUR ANSEHEN: Store-Wunschlisten-Daten (öffentlich)
   + Preise über appdetails (Region DE, EUR). Kein Kauf, nirgends.
   Privates Profil → available:false statt Fake-Einträgen. */
async function wishlist(steamId) {
  const items = [];
  for (let page = 0; page < 10; page++) {
    const data = await fetchJson(STORE_BASE + '/wishlist/profiles/' + encodeURIComponent(steamId) + '/wishlistdata/?p=' + page, 'Steam-Wunschliste');
    if (!data || typeof data !== 'object' || Array.isArray(data) || (data.success != null && Number(data.success) !== 1 && !Object.keys(data).length)) {
      if (page === 0) return { available: false, items: [] };
      break;
    }
    const keys = Object.keys(data).filter(k => /^\d+$/.test(k));
    if (!keys.length) break;
    for (const k of keys) {
      const it = data[k] || {};
      items.push({
        appId: String(k),
        name: it.name || ('App ' + k),
        cover: coverUrls(String(k)).cover,
        priority: Number(it.priority || 0),
        added: unixToIso(it.date_added),
        releaseText: (it.release_date && it.release_date !== '0') ? String(it.release_date) : '',
        priceFinal: null, priceInitial: null, discountPercent: 0,
        currency: 'EUR', free: false, priceText: ''
      });
    }
    if (keys.length < 100) break;
  }
  if (!items.length) return { available: true, items: [] };
  /* Preise in Bloecken holen (appdetails, cc=de). Fehler bei einem
     Block lassen die Spiele einfach ohne Preis stehen (ehrlich:
     kein Preis statt falscher Preis). */
  for (let i = 0; i < items.length; i += 20) {
    const chunk = items.slice(i, i + 20);
    let det = null;
    try {
      det = await fetchJson(STORE_BASE + '/api/appdetails?appids=' + chunk.map(x => x.appId).join(',') + '&cc=de&filters=basic,price_overview', 'Steam-Store');
    } catch (e) { det = null; }
    if (!det) continue;
    for (const it of chunk) {
      const d = det[it.appId];
      if (!d || !d.success || !d.data) continue;
      it.free = !!d.data.is_free;
      const po = d.data.price_overview;
      if (po) {
        it.priceFinal = Number(po.final || 0);
        it.priceInitial = Number(po.initial || 0);
        it.discountPercent = Number(po.discount_percent || 0);
        it.currency = po.currency || 'EUR';
        it.priceText = po.final_formatted || '';
      } else if (it.free) {
        it.priceText = 'Kostenlos';
      }
    }
  }
  items.sort((a, b) => (a.priority - b.priority) || String(a.name).localeCompare(String(b.name), 'de'));
  return { available: true, items: items };
}

module.exports = {
  SteamError,
  API_BASE, STORE_BASE,
  validateApiKey, isSteamId64, parseSteamIdInput,
  launchUrl, storeUrl,
  playerSummaries, mySummary, resolveVanity, resolveSteamId,
  steamLevel, ownedGames, recentlyPlayed, friends, sortFriends,
  gameAchievements, wishlist,
  slimPlayer, slimGame
};
