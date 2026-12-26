# BCF-Home – Automatische Support-Mail einrichten

**Ziel:** Sobald jemand in der App per Support-/Fehler-Button etwas meldet, bekommt Biel automatisch eine E-Mail an **biel20092@gmail.com** – mit Absender-Konto, Betreff, Nachricht und einem Download-Link auf die mitgeschickte Logdatei.

**So läuft es Ende-zu-Ende:**

1. Die App legt einen Eintrag in der Tabelle `suggestions` an (`kind = 'support'`, mit `subject`, `body` und ggf. `attachment_path` auf die Logdatei im privaten Bucket `support-files`).
2. Ein **Database Webhook** in Supabase feuert bei jedem neuen Eintrag und ruft die Edge Function `send-support-email` auf.
3. Die Function prüft ein gemeinsames Geheimnis (Header `x-webhook-secret`), erzeugt eine **7 Tage gültige signierte URL** zur Logdatei und schickt die Mail über **Resend**.

**Die Mail selbst** ist im Launcher-Thema gestaltet: dunkler Hintergrund (#171310), Orange (#ff7a1a) als Akzent, BCF-Home-Kopfbereich, Emoji-Überschriften (👤 Von · 🕒 Zeitpunkt · 💬 Nachricht · 📎 Anhänge · 🔧 Version/Technik), dünne Trennlinien und ein reiner Text-Fallback mit derselben Gliederung. In der Fußzeile sitzt das **BCF-Logo als Signatur** – als eingebettetes Bild (Content-ID), damit es auch ohne externe Bildfreigabe angezeigt wird; falls ein Mailprogramm das nicht mag, gibt es eine gehostete Logo-URL als Ersatz. **Wichtig:** Diese Signatur steckt nur in dieser automatischen Empfangs-Mail. An Biels eigenen, selbst geschriebenen E-Mails wird nichts verändert und keine Signatur eingebaut.

Dateien dazu im Projekt:

- `supabase/functions/send-support-email/index.ts` – die Function
- `supabase/functions/send-support-email/logo.ts` – das Logo als Base64 (aus `app/assets/logo.png` erzeugt)

---

## Schritt 0 (Voraussetzung): Support-Migration muss gelaufen sein

Die Tabelle braucht vorher die Erweiterung aus **`support-schema.sql`** (Enum-Wert `support`, Spalten `subject` + `attachment_path`, Bucket `support-files`) – Anleitung steht in der Datei selbst (Supabase-Dashboard → SQL Editor, Schritt 1 einzeln, dann Schritt 2 + 3). Ohne sie gibt es keine Support-Einträge und damit auch keine Mails.

## Schritt 1: Resend-Konto anlegen (braucht Biels Hand ✋)

1. Auf [resend.com](https://resend.com) mit **biel20092@gmail.com** registrieren.
2. Bestätigungsmail im Postfach anklicken.
3. Unter **API Keys → Create API Key** einen Key erzeugen (Name z. B. „BCF-Home Support", Berechtigung „Sending access").
4. Den Key **nicht** in den Chat und **nicht** ins Repo kopieren – er wird in Schritt 2 direkt in Supabase eingetragen.

> **Absender:** Solange keine eigene Domain hinterlegt ist, sendet die Function über den Resend-Testabsender `onboarding@resend.dev`. Der darf **nur an die Adresse des Resend-Kontos selbst** senden – das ist hier genau richtig, weil Empfänger und Konto beide biel20092@gmail.com sind. Wer später einen eigenen Absender will, hinterlegt eine Domain in Resend und setzt das Secret `SUPPORT_MAIL_FROM` (Schritt 2).

## Schritt 2: Secrets in Supabase setzen (Key-Eingabe macht Biel selbst ✋)

Supabase-Dashboard → Projekt **BCF-Home** → **Edge Functions → Secrets** (bzw. Project Settings → Edge Functions):

| Secret              | Wert                                                                 |
|---------------------|----------------------------------------------------------------------|
| `RESEND_API_KEY`    | der Key aus Schritt 1                                                |
| `WEBHOOK_SECRET`    | frei gewähltes, langes Geheimnis (z. B. 32+ Zufallszeichen) – wird in Schritt 4 wieder gebraucht |
| `SUPPORT_MAIL_TO`   | optional; ohne Angabe geht die Mail an biel20092@gmail.com (steht als Fallback in der Function) |
| `SUPPORT_MAIL_FROM` | optional; eigener Absender, falls später eine Domain in Resend liegt |

`SUPABASE_URL` und `SUPABASE_SERVICE_ROLE_KEY` sind in Edge Functions **automatisch vorhanden** – nicht selbst anlegen und nirgends eintragen.

## Schritt 3: Function deployen

**Weg A – Dashboard (ohne Installation):**

1. **Edge Functions → Create a new function**, Name exakt: `send-support-email`
2. Inhalt von `index.ts` in den Editor einfügen, dazu eine zweite Datei `logo.ts` anlegen und deren Inhalt einfügen.
3. **Verify JWT: AUS** schalten (der Aufruf kommt vom Webhook und sichert sich über das eigene `WEBHOOK_SECRET`, nicht über ein Login-Token).
4. **Deploy** klicken.

**Weg B – CLI:**

```bash
supabase link --project-ref gklvmpokzsmskkuthcmy
supabase functions deploy send-support-email --no-verify-jwt
```

(Die Dateien liegen schon am richtigen Ort: `supabase/functions/send-support-email/`.)

## Schritt 4: Database Webhook einrichten

Supabase-Dashboard → **Database → Webhooks → Create a new hook**:

- **Name:** z. B. `support-email`
- **Table:** `public.suggestions`
- **Events:** nur **Insert**
- **Type:** HTTP Request
- **Method:** POST
- **URL:** `https://gklvmpokzsmskkuthcmy.supabase.co/functions/v1/send-support-email`
- **HTTP Headers:** einen Header hinzufügen: Name `x-webhook-secret`, Wert = dasselbe Geheimnis wie das Secret `WEBHOOK_SECRET` aus Schritt 2

Die Function reagiert nur auf Einträge mit `kind = 'support'` – normale Vorschläge lösen keine Mail aus.

## Schritt 5: Testen

1. In der App (ab 1.1.2) einen **Fehler-Bericht** per Knopfdruck senden. Alternativ ein Test-Eintrag per SQL (SQL Editor):
   ```sql
   insert into public.suggestions (sender_account_id, kind, subject, body)
   values ('b', 'support', 'Test', 'Das ist ein Test der Support-Mail.');
   ```
2. In Supabase unter **Edge Functions → send-support-email → Logs** prüfen: Antwort `200` mit einer `resendId` = Mail ist raus.
3. Postfach **biel20092@gmail.com** prüfen (auch Spam-Ordner): Betreff „🆘 BCF-Home Support – …".
4. Falls eine Logdatei dabei war: Download-Button in der Mail testen (Link gilt 7 Tage).

## Wenn etwas klemmt

- **401 im Function-Log:** Das Secret im Webhook-Header stimmt nicht mit `WEBHOOK_SECRET` überein.
- **502 im Function-Log:** Resend hat abgelehnt – meist Absender/Empfänger-Regel des Testabsenders (Empfänger muss die Konto-Adresse sein) oder falscher API-Key. Details stehen im Log und im Resend-Dashboard unter „Emails".
- **Gar kein Eintrag im Function-Log:** Webhook feuert nicht (falsche Tabelle/Event?) oder die Support-Migration (Schritt 0) fehlt.
- **Mail da, aber Log-Link tot:** Link ist nur 7 Tage gültig; die Datei selbst liegt dauerhaft im Bucket `support-files` und ist über den Admin-Bereich erreichbar.

---

**Wer macht was:** Resend-Konto + API-Key (Schritt 1) und das Eintragen der Secrets (Schritt 2) brauchen Biels Hand, weil dabei Zugangsdaten entstehen, die nicht durch den Chat wandern. Migration (Schritt 0), Deploy (Schritt 3) und Webhook (Schritt 4) kann Muse per Browser im Dashboard erledigen, sobald die Secrets stehen.
