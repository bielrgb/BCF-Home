'use strict';
/* =====================================================================
   BCF-Home 2.1.0 – EVS-Signing (castLabs Electron Verification Service)
   ---------------------------------------------------------------------
   electron-builder-afterPack-Hook: Signiert das gepackte Windows-
   Paket per EVS (VMP, Streaming-Signatur), damit das Widevine-CDM
   im castLabs-Electron (ECS) die Spotify-Wiedergabe freigibt.
   Ohne EVS-Signatur verweigert Spotify jeden Titel (playback_error).

   Verhalten:
   - Nur Windows (electronPlatformName 'win32').
   - OHNE die Secrets EVS_ACCOUNT_NAME / EVS_PASSWD (Umgebung) wird
     das Signing SAUBER ÜBERSPRUNGEN (deutliche Log-Zeile) und der
     Build läuft grün weiter – Biels ausdrücklicher Wunsch: Alles
     wird vorab gebaut, seine castLabs-Anmeldung + Secrets kommen
     später dazu. Die App zeigt den unsignierten Zustand ehrlich an.
   - MIT Secrets: sign-pkg + verify-pkg auf dem entpackten App-
     Ordner (context.appOutDir = dist/win-unpacked). Schlägt die
     Prüfung fehl, schlägt der Build fehl (kein stilles Durchwinken).
   - Reihenfolge: Unsere Builds sind NICHT code-signiert – es gibt
     keine Code-Signatur, die das VMP-Siegel brechen könnte; der
     afterPack-Punkt (nach dem Packen, vor dem Installer-Bau) ist
     damit der richtige. Käme je ein Code-Signing-Zertifikat dazu,
     müsste das VMP-Signing HINTER die Signierung wandern.
   Zugangsdaten kommen AUSSCHLIESSLICH aus der Umgebung (GitHub-
   Secrets) – hier stehen keine Werte und keine Platzhalter.
   ===================================================================== */

module.exports = async function afterPack(context) {
  if (!context || context.electronPlatformName !== 'win32') return;
  if (!process.env.EVS_ACCOUNT_NAME || !process.env.EVS_PASSWD) {
    console.log('[EVS] Keine EVS-Secrets gesetzt – VMP-Signing ÜBERSPRUNGEN. ' +
      'Dieser Build kann Spotify NICHT abspielen (Widevine-VMP fehlt). ' +
      'Sobald EVS_ACCOUNT_NAME + EVS_PASSWD als Secrets gesetzt sind, wird automatisch signiert.');
    return; // Build läuft sauber weiter.
  }
  const { execFileSync } = require('child_process');
  const outDir = context.appOutDir; // = dist/win-unpacked
  const env = Object.assign({}, process.env, { EVS_NO_ASK: '1' });
  console.log('[EVS] VMP-Signing startet für ' + outDir + ' …');
  execFileSync('python', ['-m', 'castlabs_evs.vmp', 'sign-pkg', outDir], { stdio: 'inherit', env });
  console.log('[EVS] Signatur wird geprüft (verify-pkg) …');
  execFileSync('python', ['-m', 'castlabs_evs.vmp', 'verify-pkg', outDir], { stdio: 'inherit', env });
  console.log('[EVS] VMP-Signing OK – dieser Build kann Spotify abspielen.');
};
