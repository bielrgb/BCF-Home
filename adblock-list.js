/* =====================================================================
   BCF-Home – AdBlocker-Basisliste (ab 1.12.0-Vorbereitung)
   Eigene, im Projekt gepflegte Liste bekannter Werbe- und Tracking-
   Domains plus weniger, eindeutiger URL-Muster. Der Main-Prozess
   (main.js) laedt diese Datei und bricht passende Anfragen der
   Browser-Session (Partition "persist:bcf-browser") per webRequest ab.

   Ehrliche Einordnung: Das ist ein solider BASIS-Blocker gegen die
   gaengigen Werbe-/Tracking-Netze – KEIN vollwertiges uBlock Origin
   (keine kosmetischen Filter, keine Skriptlet-Regeln, keine laufend
   aktualisierten Community-Listen). Werbung, die direkt von der
   besuchten Seite selbst kommt (gleiche Domain), laeuft weiter.

   Pflege: Neue Domains einfach in die Liste unten eintragen
   (Kleinschreibung, ohne "www."). Ein Eintrag blockiert die Domain
   selbst UND alle ihre Subdomains.
   ===================================================================== */

const ADBLOCK_DOMAINS = [
  // Google / Alphabet Werbe- und Messnetze
  'doubleclick.net', 'googlesyndication.com', 'googleadservices.com',
  'google-analytics.com', 'adservice.google.com', 'ads.google.com',
  'admob.com', 'pagead2.googlesyndication.com', 'tpc.googlesyndication.com',
  'partner.googleadservices.com', 'securepubads.g.doubleclick.net',
  // Amazon / Microsoft / Yahoo
  'amazon-adsystem.com', 'ads.yahoo.com', 'analytics.yahoo.com',
  'bat.bing.com', 'ads.microsoft.com', 'c.bing.com',
  // Grosse Ad-Netze / SSP / DSP
  'criteo.com', 'criteo.net', 'rubiconproject.com', 'pubmatic.com',
  'openx.net', 'adsrvr.org', 'adnxs.com', 'smartadserver.com',
  'adform.net', 'casalemedia.com', 'indexww.com', 'bidswitch.net',
  'mathtag.com', 'bluekai.com', 'demdex.net', 'omtrdc.net',
  'everesttech.net', 'krxd.net', 'agkn.com', 'crwdcntrl.net',
  'exelator.com', 'dataxu.com', 'turn.com', 'advertising.com',
  'yieldmanager.com', 'serving-sys.com', 'bs.serving-sys.com',
  'moatads.com', 'doubleverify.com', 'adsafeprotected.com',
  'sharethrough.com', 'triplelift.com', 'gumgum.com', 'sovrn.com',
  'lijit.com', 'contextweb.com', 'adtech.de', 'spotxchange.com',
  'springserve.com', 'teads.tv', 'unrulymedia.com', 'brightroll.com',
  'zemanta.com', 'eyeota.net', 'rlcdn.com', 'rfihub.com', 'pippio.com',
  'adsymptotic.com', 'smartclip.net', 'tremorhub.com', 'videology.com',
  // Content-Empfehlungs- und Pop-Netze
  'outbrain.com', 'taboola.com', 'mgid.com', 'revcontent.com',
  'content.ad', 'popads.net', 'popcash.net', 'propellerads.com',
  'adsterra.com', 'hilltopads.net', 'trafficjunky.com', 'exoclick.com',
  'juicyads.com', 'plugrush.com', 'adcash.com', 'bidvertiser.com',
  'revenuehits.com',
  // Messung / Reichweite / Session-Tracking
  'scorecardresearch.com', 'sb.scorecardresearch.com',
  'quantserve.com', 'quantcount.com', 'chartbeat.com',
  'hotjar.com', 'api.hotjar.com', 'fullstory.com', 'mouseflow.com',
  'luckyorange.com', 'crazyegg.com', 'clicktale.net', 'sessioncam.com',
  'inspectlet.com', 'api.mixpanel.com', 'api.amplitude.com',
  'cdn.segment.com', 'api.segment.io', 'parsely.com', 'nr-data.net',
  'bam.nr-data.net', 'bugsnag.com', // Fehler-Tracking laeuft oft als Tracker mit
  // Social-Tracking-Pixel
  'ads.linkedin.com', 'px.ads.linkedin.com', 'analytics.twitter.com',
  'ads-twitter.com', 'static.ads-twitter.com',
  // Mobile / In-App Ad-SDKs (falls Seiten sie einbetten)
  'mopub.com', 'ads.mopub.com', 'applovin.com', 'unityads.unity3d.com',
  'vungle.com', 'chartboost.com', 'ironsrc.com', 'supersonicads.com',
  'inmobi.com', 'smaato.net', 'airpush.com', 'leadbolt.com',
  'millennialmedia.com',
  // Deutsche / europaeische Vermarkter
  'adition.com', 'adition.de', 'adspirit.de', 'adscale.de',
  'yieldlab.net', 'emediate.eu', 'active-agent.de', 'stroeerdigital.de',
  'ad.allerweb.com'
];

/* Eindeutige URL-Muster (Teilstrings, kleingeschrieben). Bewusst kurz
   und konservativ, damit normale Seitenfunktionen nicht brechen. */
const ADBLOCK_PATTERNS = [
  '/pagead/', '/ads/', '/adservice/', '/bannerads/', '/ad-delivery/',
  '/track/?', '/tracking/?', 'ad.doubleclick', '/prebid/'
];

function adblockHostOf(url) {
  try { return new URL(String(url || '')).hostname.toLowerCase(); }
  catch (e) { return ''; }
}

/* true, wenn die Anfrage von der Basisliste blockiert wird:
   Domain-Treffer (exakt oder Subdomain) oder URL-Muster-Treffer. */
function isBlockedUrl(url) {
  const u = String(url || '');
  if (!/^https?:\/\//i.test(u)) return false;
  const host = adblockHostOf(u);
  if (host) {
    for (const d of ADBLOCK_DOMAINS) {
      if (host === d || host.endsWith('.' + d)) return true;
    }
  }
  const low = u.toLowerCase();
  for (const p of ADBLOCK_PATTERNS) {
    if (low.includes(p)) return true;
  }
  return false;
}

module.exports = { ADBLOCK_DOMAINS, ADBLOCK_PATTERNS, isBlockedUrl };
