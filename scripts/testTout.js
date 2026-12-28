// ============================================================
// ✅ npm test : lance toutes les suites sur une base JETABLE
//
//  - En local : démarre un mongod temporaire (port 27999, dossier temporaire supprimé à la fin).
//    mongod est cherché dans MONGOD_PATH, puis dans C:\Program Files\MongoDB\Server\*\bin, puis le PATH.
//  - En CI (MONGO_DEJA_LANCE=1) : utilise le mongod déjà démarré sur 127.0.0.1:27999 (--replSet rs0).
//  La base configurée (MONGODB_URI) n'est JAMAIS utilisée.
//
//  Suites : npm test -- securite ventes   (par défaut : toutes)
// ============================================================
const path = require('path');
const fs = require('fs');
const os = require('os');
const net = require('net');
const { spawn, spawnSync } = require('child_process');

const SUITES = { securite: 'testSecurite.js', atelier: 'testAtelier.js', ventes: 'testVentes.js', inscription: 'testInscription.js', assistant: 'testAssistant.js', occasion: 'testOccasion.js', qualites: 'testQualites.js', migocc: 'testMigrationOccasion.js', sms: 'testSms.js', defectueux: 'testDefectueux.js', credit: 'testCreditEmploye.js', vendus: 'testStockVendus.js', compte: 'testCompteClient.js', comptefournisseur: 'testCompteFournisseur.js', boutiquesarticle: 'testBoutiquesArticle.js', anciens: 'testAnciensSoldes.js', promotions: 'testPromotions.js', copies: 'testCopiesInternes.js', diagnostic: 'testDiagnosticPropose.js', gardien: 'testGardien.js', briefing: 'testBriefing.js', relances: 'testRelances.js', recherche: 'testRecherche.js', achatsdestination: 'testAchatsDestination.js', stockorganisation: 'testStockOrganisation.js' };
const PORT = Number(process.env.TEST_MONGO_PORT) || 27999;
const choisies = process.argv.slice(2).filter((a) => SUITES[a]);
const aLancer = choisies.length ? choisies : Object.keys(SUITES);

const trouverMongod = () => {
  if (process.env.MONGOD_PATH) return process.env.MONGOD_PATH;
  const base = 'C:\\Program Files\\MongoDB\\Server';
  if (process.platform === 'win32' && fs.existsSync(base)) {
    const versions = fs.readdirSync(base).sort((a, b) => parseFloat(b) - parseFloat(a));
    for (const v of versions) {
      const p = path.join(base, v, 'bin', 'mongod.exe');
      if (fs.existsSync(p)) return p;
    }
  }
  const w = spawnSync(process.platform === 'win32' ? 'where' : 'which', ['mongod'], { encoding: 'utf8' });
  return w.status === 0 ? w.stdout.split(/\r?\n/)[0].trim() : null;
};

const portOuvert = (port) => new Promise((ok) => {
  const s = net.connect(port, '127.0.0.1');
  s.once('connect', () => { s.destroy(); ok(true); });
  s.once('error', () => ok(false));
});

(async () => {
  let mongod = null; let dossier = null;
  if (!process.env.MONGO_DEJA_LANCE) {
    if (await portOuvert(PORT)) {
      console.error(`Le port ${PORT} est déjà utilisé : arrêtez le processus ou définissez MONGO_DEJA_LANCE=1 s'il s'agit d'un mongod de test.`);
      process.exit(2);
    }
    const bin = trouverMongod();
    if (!bin) { console.error('mongod introuvable : installez MongoDB ou définissez MONGOD_PATH.'); process.exit(2); }
    dossier = fs.mkdtempSync(path.join(os.tmpdir(), 'safiteck-mongotest-'));
    mongod = spawn(bin, ['--dbpath', dossier, '--port', String(PORT), '--replSet', 'rs0', '--bind_ip', '127.0.0.1', '--quiet'], { stdio: 'ignore' });
    for (let i = 0; i < 60 && !(await portOuvert(PORT)); i += 1) await new Promise((r) => setTimeout(r, 500));
    console.log(`🧪 mongod de test démarré (port ${PORT})`);
  }

  const bilan = [];
  for (const nom of aLancer) {
    console.log(`\n━━━━━━━━ Suite ${nom} ━━━━━━━━`);
    const r = spawnSync(process.execPath, [path.join(__dirname, SUITES[nom])], {
      stdio: 'inherit',
      env: { ...process.env, TEST_MONGODB_URI: `mongodb://127.0.0.1:${PORT}/safiteck_test_${nom}?replicaSet=rs0` },
    });
    bilan.push({ nom, ok: r.status === 0 });
  }

  if (mongod) {
    mongod.kill();
    await new Promise((r) => setTimeout(r, 1500));
    try { fs.rmSync(dossier, { recursive: true, force: true }); } catch { /* fichier encore verrouillé : dossier temporaire */ }
  }
  console.log('\n━━━━━━━━ Bilan ━━━━━━━━');
  bilan.forEach((b) => console.log(`${b.ok ? '✅' : '❌'} ${b.nom}`));
  process.exit(bilan.every((b) => b.ok) ? 0 : 1);
})();
