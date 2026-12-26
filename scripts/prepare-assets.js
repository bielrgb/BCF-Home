// Stellt die Binärdateien (Logo-PNG, App-Icon) aus ihren Base64-Textkopien
// wieder her. Die Binärdateien liegen zusätzlich als *.b64.txt im Repo,
// damit der komplette Projektstand als Text hochgeladen werden kann.
// Läuft automatisch im GitHub-Workflow vor dem Build; lokal bei Bedarf
// per `node scripts/prepare-assets.js` ausführen.
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const pairs = [
  ['app/assets/logo.b64.txt', 'app/assets/logo.png'],
  ['app/assets/logo-tile.b64.txt', 'app/assets/logo-tile.png'],
  ['build/icon.png.b64.txt', 'build/icon.png'],
  ['build/icon.ico.b64.txt', 'build/icon.ico']
];

for (const [src, dst] of pairs) {
  const srcPath = path.join(root, src);
  const dstPath = path.join(root, dst);
  if (!fs.existsSync(srcPath)) {
    console.log('Übersprungen (fehlt):', src);
    continue;
  }
  const b64 = fs.readFileSync(srcPath, 'utf8').replace(/\s+/g, '');
  fs.mkdirSync(path.dirname(dstPath), { recursive: true });
  fs.writeFileSync(dstPath, Buffer.from(b64, 'base64'));
  console.log('Erstellt:', dst);
}
