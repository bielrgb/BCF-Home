// =====================================================================
// BCF-Home – Automatische Support-Mail (Supabase Edge Function, Deno)
// ---------------------------------------------------------------------
// Zweck: Sobald in der App jemand per Support-/Fehler-Button etwas
// meldet (neuer Eintrag in der Tabelle "suggestions" mit kind =
// 'support'), schickt diese Funktion automatisch eine schoen
// aufgebaute E-Mail an den Admin (Biel): Absender-Konto, Betreff,
// Nachricht und ein signierter Download-Link auf die hochgeladene
// Logdatei (privater Bucket "support-files").
//
// Aufruf: Supabase Database Webhook (INSERT auf public.suggestions),
//         der Webhook sendet einen Kopf "x-webhook-secret" mit.
//         Die Funktion prueft dieses Shared-Secret, bevor sie etwas tut.
//
// Design: Launcher-Thema (dunkler Hintergrund #171310, Orange #ff7a1a),
//         Emoji-Ueberschriften, duenne Trennlinien, Fusszeile mit dem
//         BCF-Logo als eingebettetem Bild (Content-ID, keine externe
//         Bildfreigabe noetig). Dazu ein Text-Fallback mit derselben
//         Gliederung. NUR diese automatische Empfangs-Mail traegt die
//         Logo-Signatur – an Biels eigenen, selbst geschriebenen
//         E-Mails wird nichts veraendert.
//
// Secrets (Supabase Dashboard -> Edge Functions -> Secrets):
//   RESEND_API_KEY        (Pflicht)  API-Key von Resend
//   WEBHOOK_SECRET        (Pflicht)  frei gewaehltes Geheimnis,
//                                    muss im Database Webhook als
//                                    Header x-webhook-secret stehen
//   SUPPORT_MAIL_TO       (optional) Empfaenger; Fallback unten
//   SUPPORT_MAIL_FROM     (optional) Absender; Standard ist der
//                                    Resend-Testabsender (s. Anleitung)
// Automatisch vorhanden (von Supabase gesetzt, NICHT selbst anlegen):
//   SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY
// Es stehen KEINE Schluessel und KEINE Passwoerter in dieser Datei.
// =====================================================================

import { LOGO_PNG_BASE64 } from "./logo.ts";

// Empfaenger-Fallback, falls das Secret SUPPORT_MAIL_TO nicht gesetzt
// ist. Diese Adresse hat Biel ausdruecklich fuer die Support-Mails
// angegeben.
const FALLBACK_MAIL_TO = "biel20092@gmail.com";

// Standard-Absender von Resend. Funktioniert ohne eigene Domain, darf
// aber nur an die E-Mail-Adresse des Resend-Kontos selbst senden –
// genau unser Fall. Spaeter per Secret SUPPORT_MAIL_FROM ersetzbar.
const DEFAULT_MAIL_FROM = "BCF-Home Support <onboarding@resend.dev>";

// Gehostete Logo-URL als Ersatz, falls ein Mailprogramm das
// eingebettete Bild (cid:) nicht anzeigt.
const LOGO_FALLBACK_URL =
  "https://raw.githubusercontent.com/bielrgb/BCF-Home/main/app/assets/logo.png";

// Signierte Links auf Logdatei/Sprachnotiz gelten 7 Tage.
const SIGNED_URL_SECONDS = 604800;

// Launcher-Thema
const C = {
  bg: "#171310",
  surface: "#241c16",
  surface2: "#2e241b",
  border: "#3a2e23",
  text: "#f3ece4",
  muted: "#a8977f",
  accent: "#ff7a1a",
};

// ---------------------------------------------------------------------

type SuggestionRecord = {
  id?: string;
  sender_account_id?: string;
  kind?: string;
  subject?: string | null;
  body?: string | null;
  audio_path?: string | null;
  audio_duration_seconds?: number | null;
  attachment_path?: string | null;
  state?: string;
  created_at?: string;
};

type WebhookPayload = {
  type?: string;
  table?: string;
  schema?: string;
  record?: SuggestionRecord;
};

function json(status: number, data: Record<string, unknown>): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function esc(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function secretMatches(given: string, expected: string): boolean {
  if (given.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < given.length; i++) {
    diff |= given.charCodeAt(i) ^ expected.charCodeAt(i);
  }
  return diff === 0;
}

function formatTime(iso: string | undefined): string {
  if (!iso) return "–";
  const d = new Date(iso);
  if (isNaN(d.getTime())) return iso;
  return new Intl.DateTimeFormat("de-DE", {
    timeZone: "Europe/Berlin",
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).format(d) + " Uhr";
}

// Signierte URL fuer eine Datei in einem privaten Bucket erzeugen
// (gleicher Weg wie in der App, hier mit dem Service-Key der Function).
async function createSignedUrl(
  supabaseUrl: string,
  serviceKey: string,
  bucket: string,
  path: string,
): Promise<string | null> {
  const signHeaders: Record<string, string> = {
    apikey: serviceKey,
    Authorization: `Bearer ${serviceKey}`,
    "Content-Type": "application/json",
  };
  try {
    const r = await fetch(
      `${supabaseUrl}/storage/v1/object/sign/${bucket}/${path}`,
      {
        method: "POST",
        headers: signHeaders,
        body: JSON.stringify({ expiresIn: SIGNED_URL_SECONDS }),
      },
    );
    if (!r.ok) return null;
    const data = (await r.json().catch(() => null)) as { signedURL?: string } | null;
    const signed = data && data.signedURL ? data.signedURL : "";
    return signed ? `${supabaseUrl}/storage/v1${signed}` : null;
  } catch (_e) {
    return null;
  }
}

// ---------------------------------------------------------------------

Deno.serve(async (req: Request): Promise<Response> => {
  if (req.method !== "POST") {
    return json(405, { error: "Nur POST erlaubt" });
  }

  const supabaseUrl = Deno.env.get("SUPABASE_URL") || "";
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
  const resendKey = Deno.env.get("RESEND_API_KEY") || "";
  const webhookSecret = Deno.env.get("WEBHOOK_SECRET") || "";
  const mailTo = Deno.env.get("SUPPORT_MAIL_TO") || FALLBACK_MAIL_TO;
  const mailFrom = Deno.env.get("SUPPORT_MAIL_FROM") || DEFAULT_MAIL_FROM;

  if (!webhookSecret) {
    return json(500, { error: "Secret WEBHOOK_SECRET fehlt" });
  }
  const givenSecret = req.headers.get("x-webhook-secret") || "";
  if (!secretMatches(givenSecret, webhookSecret)) {
    return json(401, { error: "Falsches oder fehlendes Webhook-Secret" });
  }
  if (!resendKey) {
    return json(500, { error: "Secret RESEND_API_KEY fehlt" });
  }
  if (!supabaseUrl || !serviceKey) {
    return json(500, { error: "Supabase-Umgebung unvollstaendig" });
  }

  let payload: WebhookPayload;
  try {
    payload = (await req.json()) as WebhookPayload;
  } catch (_e) {
    return json(400, { error: "Kein gueltiges JSON" });
  }

  const rec: SuggestionRecord = payload.record || {};

  // Nur neue Support-Eintraege ausloesen lassen – alles andere wird
  // freundlich ignoriert (kein Fehler, damit der Webhook nicht klemmt).
  if (
    payload.type !== "INSERT" ||
    payload.table !== "suggestions" ||
    rec.kind !== "support"
  ) {
    return json(200, { ignored: true, reason: "Kein Support-Eintrag" });
  }

  const account = String(rec.sender_account_id || "–");
  const subjectRaw = String(rec.subject || "").trim();
  const bodyRaw = String(rec.body || "").trim();
  const timeText = formatTime(rec.created_at);

  // Anhaenge signieren (Logdatei aus "support-files", Sprachnotiz
  // aus "voice-notes"). Schlaegt das Signieren fehl, geht die Mail
  // trotzdem raus – der Technik-Teil weist dann ehrlich darauf hin.
  let logUrl: string | null = null;
  if (rec.attachment_path) {
    logUrl = await createSignedUrl(
      supabaseUrl,
      serviceKey,
      "support-files",
      rec.attachment_path,
    );
  }
  let voiceUrl: string | null = null;
  if (rec.audio_path) {
    voiceUrl = await createSignedUrl(
      supabaseUrl,
      serviceKey,
      "voice-notes",
      rec.audio_path,
    );
  }

  const mailSubject =
    `🆘 BCF-Home Support – ${subjectRaw || "Neue Meldung aus der App"}`;

  // ------------------------- Text-Fallback -------------------------
  const lines: string[] = [];
  lines.push(mailSubject);
  lines.push("---");
  lines.push("👤 Von");
  lines.push(`Konto: ${account}`);
  lines.push("---");
  lines.push("🕒 Zeitpunkt");
  lines.push(timeText);
  lines.push("---");
  lines.push("💬 Nachricht");
  if (subjectRaw) lines.push(`Betreff: ${subjectRaw}`);
  lines.push(bodyRaw || "(keine Beschreibung angegeben)");
  lines.push("---");
  lines.push("📎 Anhänge");
  if (rec.attachment_path) {
    lines.push(
      logUrl
        ? `Logdatei herunterladen (Link 7 Tage gültig): ${logUrl}`
        : "Logdatei ist angehängt, der Download-Link konnte aber nicht erzeugt werden. Bitte im Admin-Bereich öffnen.",
    );
  }
  if (rec.audio_path) {
    const dur = typeof rec.audio_duration_seconds === "number"
      ? ` (${rec.audio_duration_seconds} Sek.)`
      : "";
    lines.push(
      voiceUrl
        ? `Sprachnachricht${dur} anhören (Link 7 Tage gültig): ${voiceUrl}`
        : `Sprachnachricht${dur} liegt bei, der Link konnte aber nicht erzeugt werden. Bitte im Admin-Bereich öffnen.`,
    );
  }
  if (!rec.attachment_path && !rec.audio_path) {
    lines.push("Keine Anhänge.");
  }
  lines.push("---");
  lines.push("🔧 Version/Technik");
  lines.push(`Eintrags-ID: ${rec.id || "–"}`);
  lines.push(`Art: ${rec.kind || "–"} · Status: ${rec.state || "–"}`);
  if (rec.attachment_path) lines.push(`Log-Pfad: ${rec.attachment_path}`);
  if (rec.audio_path) lines.push(`Audio-Pfad: ${rec.audio_path}`);
  lines.push("---");
  lines.push("BCF-Home Support-System · Automatische Nachricht aus der App");
  const textBody = lines.join("\n");

  // --------------------------- HTML-Mail ---------------------------
  const sectionHead = (label: string): string =>
    `<tr><td style="padding:18px 24px 4px 24px;font-family:Arial,Helvetica,sans-serif;font-size:13px;font-weight:bold;letter-spacing:1px;color:${C.accent};">${label}</td></tr>`;
  const sectionBody = (inner: string): string =>
    `<tr><td style="padding:0 24px 6px 24px;font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.55;color:${C.text};">${inner}</td></tr>`;
  const divider =
    `<tr><td style="padding:10px 24px 0 24px;"><div style="border-top:1px solid ${C.border};font-size:0;line-height:0;">&nbsp;</div></td></tr>`;

  let attachHtml = "";
  if (rec.attachment_path) {
    attachHtml += logUrl
      ? `<p style="margin:0 0 6px 0;">📎 <b>Logdatei</b> ist dabei:</p>` +
        `<p style="margin:0 0 4px 0;"><a href="${esc(logUrl)}" style="display:inline-block;background:${C.accent};color:${C.bg};font-weight:bold;text-decoration:none;padding:10px 18px;border-radius:8px;">⬇️ Logdatei herunterladen</a></p>` +
        `<p style="margin:0;font-size:12px;color:${C.muted};">Der Link ist 7 Tage gültig.</p>`
      : `<p style="margin:0;">📎 Eine Logdatei ist angehängt, der Download-Link konnte aber nicht erzeugt werden. Bitte im Admin-Bereich öffnen.</p>`;
  }
  if (rec.audio_path) {
    const dur = typeof rec.audio_duration_seconds === "number"
      ? ` (${rec.audio_duration_seconds} Sek.)`
      : "";
    attachHtml += voiceUrl
      ? `<p style="margin:10px 0 0 0;">🎙️ <a href="${esc(voiceUrl)}" style="color:${C.accent};">Sprachnachricht${dur} anhören</a> <span style="font-size:12px;color:${C.muted};">(Link 7 Tage gültig)</span></p>`
      : `<p style="margin:10px 0 0 0;">🎙️ Eine Sprachnachricht${dur} liegt bei, der Link konnte aber nicht erzeugt werden. Bitte im Admin-Bereich öffnen.</p>`;
  }
  if (!attachHtml) {
    attachHtml = `<p style="margin:0;">Keine Anhänge.</p>`;
  }

  const techHtml =
    `Eintrags-ID: ${esc(String(rec.id || "–"))}<br>` +
    `Art: ${esc(String(rec.kind || "–"))} · Status: ${esc(String(rec.state || "–"))}` +
    (rec.attachment_path
      ? `<br>Log-Pfad: ${esc(rec.attachment_path)}`
      : "") +
    (rec.audio_path ? `<br>Audio-Pfad: ${esc(rec.audio_path)}` : "");

  const htmlBody = `<!DOCTYPE html>
<html lang="de"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:0;background:${C.bg};">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${C.bg};padding:24px 0;">
<tr><td align="center">
<table role="presentation" width="600" cellpadding="0" cellspacing="0" style="max-width:600px;width:100%;background:${C.surface};border:1px solid ${C.border};border-radius:12px;overflow:hidden;">
  <tr><td style="background:${C.surface2};padding:20px 24px;border-bottom:3px solid ${C.accent};">
    <span style="font-family:Arial,Helvetica,sans-serif;font-size:22px;font-weight:bold;color:${C.text};">BCF-Home</span>
    <span style="font-family:Arial,Helvetica,sans-serif;font-size:14px;color:${C.accent};font-weight:bold;">&nbsp;&nbsp;🆘 Support</span>
    <div style="font-family:Arial,Helvetica,sans-serif;font-size:12px;color:${C.muted};margin-top:4px;">Neue Meldung aus der App – automatisch zugestellt</div>
  </td></tr>
  ${sectionHead("👤 VON")}
  ${sectionBody(`Konto: <b>${esc(account)}</b>`)}
  ${divider}
  ${sectionHead("🕒 ZEITPUNKT")}
  ${sectionBody(esc(timeText))}
  ${divider}
  ${sectionHead("💬 NACHRICHT")}
  ${sectionBody(
    (subjectRaw
      ? `<p style="margin:0 0 8px 0;"><b>${esc(subjectRaw)}</b></p>`
      : "") +
      `<p style="margin:0;">${esc(bodyRaw || "(keine Beschreibung angegeben)").replace(/\n/g, "<br>")}</p>`,
  )}
  ${divider}
  ${sectionHead("📎 ANHÄNGE")}
  ${sectionBody(attachHtml)}
  ${divider}
  ${sectionHead("🔧 VERSION/TECHNIK")}
  ${sectionBody(`<span style="font-size:13px;color:${C.muted};">${techHtml}</span>`)}
  <tr><td style="padding:20px 24px 22px 24px;">
    <div style="border-top:1px solid ${C.border};padding-top:16px;">
      <table role="presentation" cellpadding="0" cellspacing="0"><tr>
        <td style="vertical-align:middle;"><img src="cid:bcf-logo" width="44" height="44" alt="BCF" style="display:block;border-radius:10px;"></td>
        <td style="vertical-align:middle;padding-left:12px;font-family:Arial,Helvetica,sans-serif;">
          <div style="font-size:15px;font-weight:bold;color:${C.text};">BCF-Home <span style="color:${C.accent};">Support-System</span></div>
          <div style="font-size:12px;color:${C.muted};">Automatische Nachricht – wurde erstellt, weil jemand in der App etwas gemeldet hat.</div>
        </td>
      </tr></table>
    </div>
  </td></tr>
</table>
</td></tr></table>
</body></html>`;

  // --------------------------- Versand ------------------------------
  const resendHeaders: Record<string, string> = {
    Authorization: `Bearer ${resendKey}`,
    "Content-Type": "application/json",
  };
  const resendRes = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: resendHeaders,
    body: JSON.stringify({
      from: mailFrom,
      to: [mailTo],
      subject: mailSubject,
      html: htmlBody,
      text: textBody,
      attachments: [
        {
          filename: "bcf-logo.png",
          content: LOGO_PNG_BASE64,
          content_id: "bcf-logo",
        },
      ],
    }),
  });

  if (!resendRes.ok) {
    const errText = await resendRes.text().catch(() => "");
    return json(502, {
      error: "Resend hat den Versand abgelehnt",
      status: resendRes.status,
      detail: errText.slice(0, 300),
    });
  }

  const resendData = (await resendRes.json().catch(() => null)) as { id?: string } | null;
  return json(200, {
    ok: true,
    mailedTo: mailTo,
    resendId: resendData && resendData.id ? resendData.id : null,
    entryId: rec.id || null,
  });
});
