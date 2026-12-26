# 📧 Gmail einrichten – Google-Client-ID holen (einmalig, ca. 5 Minuten)

Damit BCF-Home deine **echten** E-Mails von Google laden kann, braucht die App eine eigene „Client-ID" von Google. Das ist eine einmalige Einrichtung in der Google Cloud Console. Danach klickst du in der App nur noch auf „Mit Google verbinden" und meldest dich normal bei Google an – dein Passwort sieht die App nie.

Jeder macht das **für sein eigenes Google-Konto** (Biel für seins, Clemens für seins usw.). Die Client-ID ist kein Passwort und nicht geheim wie ein Schlüssel – sie sagt Google nur: „Diese App möchte (nur lesend) auf Mails zugreifen."

---

## Schritt für Schritt

### 1. Google Cloud Console öffnen
- Im Browser: **https://console.cloud.google.com**
- Mit dem Google-Konto anmelden, dessen Mails geladen werden sollen.

### 2. Projekt anlegen
- Oben in der Leiste auf die **Projekt-Auswahl** klicken → **„Neues Projekt"**.
- Name: z. B. `BCF-Home` → **Erstellen**.
- Kurz warten und das neue Projekt oben auswählen, falls es nicht automatisch aktiv ist.

### 3. Gmail-API aktivieren
- Links im Menü: **„APIs und Dienste" → „Bibliothek"**.
- Nach **„Gmail API"** suchen, anklicken → **„Aktivieren"**.

### 4. Zustimmungsbildschirm (OAuth Consent Screen) einrichten
- Links: **„APIs und Dienste" → „OAuth-Zustimmungsbildschirm"**.
- Nutzertyp: **„Extern"** wählen → **Erstellen**.
- App-Name: `BCF-Home`, Support-E-Mail: deine eigene Adresse. Rest kann leer bleiben → **Speichern und weiter** bis zum Ende.
- Wichtig: Im Bereich **„Testnutzer"** deine eigene Gmail-Adresse eintragen (sonst lehnt Google die Anmeldung mit Fehler 403 „access_blocked" ab, solange die App unveröffentlicht ist).

### 5. OAuth-Client (Desktop) erstellen
- Links: **„APIs und Dienste" → „Anmeldedaten"**.
- Oben **„+ Anmeldedaten erstellen" → „OAuth-Client-ID"**.
- Anwendungstyp: **„Desktop-App"**, Name: z. B. `BCF-Home Windows`.
- **Erstellen** → Google zeigt jetzt die **Client-ID** (endet auf `.apps.googleusercontent.com`) und ein Client-Secret.

### 6. Client-ID in die App eintragen
- Öffne im App-Ordner die Datei **`gmail-config.json`** (liegt neben `backend-config.json`).
- Trage die Werte ein:
  ```json
  { "clientId": "DEINE-CLIENT-ID.apps.googleusercontent.com", "clientSecret": "DEIN-CLIENT-SECRET" }
  ```
  Das `clientSecret` darf bei Desktop-Apps auch leer bleiben – wenn Google eins anzeigt, trage es einfach mit ein.
- Datei speichern. **Fertig!**

### 7. In der App verbinden
- BCF-Home öffnen → **Einstellungen → Verbundene Accounts**.
- Bei deiner Adresse auf **„🔗 Mit Google verbinden"** klicken.
- Es öffnet sich der Browser mit der Google-Anmeldung: Konto wählen, Zugriff **nur lesend** bestätigen.
  - Erscheint „Google hat diese App nicht überprüft"? Das ist normal für die eigene, unveröffentlichte App: **„Erweitert" → „Zu BCF-Home (unsicher)"** – unsicher heißt hier nur „nicht von Google geprüft", die App läuft komplett auf deinem PC.
- Zurück in der App steht die Adresse auf **„Mit Gmail verbunden ✅"**. In der E-Mail-Ansicht lädt **„Von Gmail abrufen"** deine echten Mails (Zeitraum wählbar: 10 Tage / 30 Tage / 1 Jahr / alle).

---

## Gut zu wissen

- 🔒 **Nur Lesen:** Die App bekommt ausschließlich Lese-Zugriff (`gmail.readonly`). Sie kann bei Google nichts löschen, verschieben oder senden.
- 🔑 **Tokens:** Nach dem Verbinden speichert die App ein Zugangs-Token **verschlüsselt** (Windows-Systemverschlüsselung) auf deinem PC – niemals im Klartext und niemals im Protokoll.
- 👥 **Jeder sein eigenes:** Clemens, Francesco und Edin machen dieselben Schritte mit ihrem eigenen Google-Konto und tragen ihre Client-ID in die `gmail-config.json` auf ihrem PC ein.
- ❌ **Zugriff entziehen:** Jederzeit in der App über „Trennen" – oder direkt im Google-Konto unter „Sicherheit → Drittanbieter-Apps".
- ⏱️ **Zeitraum:** Standard sind 30 Tage. In der E-Mail-Ansicht (oder in den Einstellungen) kannst du auf 10 Tage, 1 Jahr oder „Alle" umstellen; „Weiter laden" holt die nächsten 50 Mails.
