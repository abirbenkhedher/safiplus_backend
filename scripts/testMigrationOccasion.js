/* Test — transfert des anciennes ventes d'occasion (réparations) vers Vente occasion.
 * Base ISOLÉE : TEST_MONGODB_URI="mongodb://127.0.0.1:27999/safiteck_test_migocc?replicaSet=rs0" node scripts/testMigrationOccasion.js
 */
const path = require('path');
const { spawnSync } = require('child_process');
const BACK = path.join(__dirname, '..');
const req = (p) => require(path.join(BACK, p));
const mongoose = req('node_modules/mongoose');
const { runAsSystem } = req('src/config/tenantContext');

const URI = process.env.TEST_MONGODB_URI || '';
const dbName = (URI.split('/')[3] || '').split('?')[0];
if (!URI.startsWith('mongodb://') || !/test/i.test(dbName)) {
  console.error('Refus : TEST_MONGODB_URI doit pointer vers une base dont le nom contient "test".');
  process.exit(2);
}
const RS_HOST = new URL(URI.replace('mongodb://', 'http://')).host;
const results = [];
const check = (name, cond, info) => {
  results.push({ name, ok: !!cond });
  console.log(`${cond ? '✅' : '❌'} ${name}${cond ? '' : ' → ' + JSON.stringify(info)}`);
};
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const J = (s) => new Date(`${s}T10:00:00`);

async function initReplicaSet() {
  const c = await mongoose.createConnection(`mongodb://${RS_HOST}/admin?directConnection=true`).asPromise();
  try { await c.db.admin().command({ replSetInitiate: { _id: 'rs0', members: [{ _id: 0, host: RS_HOST }] } }); } catch (e) { if (!/already initialized/.test(e.message)) throw e; }
  for (let i = 0; i < 60; i++) { if ((await c.db.admin().command({ hello: 1 })).isWritablePrimary) break; await wait(500); }
  await c.close();
}

const migrer = (apply) => spawnSync(process.execPath, ['scripts/migrateOccasion.js', ...(apply ? ['--apply'] : [])], {
  cwd: BACK, env: { ...process.env, MIGRATE_MONGODB_URI: URI }, encoding: 'utf8',
});

async function main() {
  await initReplicaSet();
  await mongoose.connect(URI);
  await mongoose.connection.dropDatabase();
  const M = (n) => req(`src/models/${n}`);
  const [Organisation, Boutique, User, Famille, Categorie, Objet, Marque, Status, Client, Reparation, VenteOccasion] =
    ['Organisation', 'Boutique', 'User', 'Famille', 'Categorie', 'Objet', 'Marque', 'Status', 'Client', 'Reparation', 'VenteOccasion'].map(M);
  ['Modele', 'User', 'Client', 'Categorie', 'Objet', 'Marque'].forEach((n) => req(`src/models/${n}`)); // modèles utilisés par les populate
  const caisse = req('src/services/caisseService');
  const occ = req('src/services/venteOccasionService');

  const S = await runAsSystem(async () => {
    const org = await Organisation.create({ nom: 'Org MO' });
    const A = await Boutique.create({ organisation: org._id, nom: 'Atelier A', code: 'TMO' });
    const u = await User.create({ username: 'own_mo', password: 'secret123', firstName: 'O', lastName: 'T', role: 'ADMIN', isOwner: true, organisation: org._id });
    const u2 = await User.create({ username: 'rep_mo', password: 'secret123', firstName: 'R', lastName: 'T', role: 'REPARATEUR', organisation: org._id, boutiques: [A._id] });
    const fam = await Famille.create({ organisation: org._id, nom: 'GSM' });
    const catOcc = await Categorie.create({ organisation: org._id, nom: 'VENTE GSM OCCASION', famille: fam._id });
    const catRep = await Categorie.create({ organisation: org._id, nom: 'Smartphone', famille: fam._id });
    const obj = await Objet.create({ organisation: org._id, nom: 'Téléphone' });
    const mar = await Marque.create({ organisation: org._id, nom: 'Samsung', objet: obj._id });
    const st = {};
    for (const l of ['SORTIE REPARE', 'EN COURS', 'NON REPARE']) st[l] = await Status.create({ organisation: org._id, label: l });
    const cli = await Client.create({ organisation: org._id, boutique: A._id, nom: 'Client Mo', phone: '20000077' });
    const base = { organisation: org._id, boutique: A._id, client: cli._id, categorie: catOcc._id, objet: obj._id, marque: mar._id, createdBy: u._id };
    const mk = async (extra, createdAt) => {
      const r = await Reparation.create({ ...base, ...extra });
      await Reparation.collection.updateOne({ _id: r._id }, { $set: { createdAt } });
      return r;
    };
    // R1 : livré, acompte 200 à la création puis +300 (espèces) → vendu, soldé
    const r1 = await mk({ panneType: ['Bon état'], status: st['SORTIE REPARE']._id, prix: 500, acompte: 500, dateLivraison: J('2025-03-10'),
      modifications: [{ field: 'acompte', oldValue: 200, newValue: 500, modifiedBy: u._id, modifiedAt: J('2025-03-10'), modePaiement: 'ESPECES' }] }, J('2025-03-01'));
    // R2 : en cours, acompte 100 (carte) → réservé, reste 200 en 1 tranche
    const r2 = await mk({ panneType: ['Rayures'], status: st['EN COURS']._id, prix: 300, acompte: 100, modeAcompte: 'CARTE', datePrevisionnelle: J('2025-04-20') }, J('2025-04-02'));
    // R3 : non réparé → annulé
    const r3 = await mk({ panneType: ['Écran fissuré'], status: st['NON REPARE']._id, prix: 200, acompte: 50 }, J('2025-04-05'));
    // R4 : payé par un règlement → paiement hors caisse
    const r4 = await mk({ panneType: ['Neuf'], status: st['SORTIE REPARE']._id, prix: 100, acompte: 100,
      modifications: [{ field: 'acompte', oldValue: 0, newValue: 100, modifiedBy: u._id, modifiedAt: J('2025-04-06'), source: 'reglement' }] }, J('2025-04-06'));
    // R5 : sans marque → ignoré
    const r5 = await mk({ panneType: ['?'], status: st['EN COURS']._id, prix: 0, acompte: 0 }, J('2025-04-07')); // sans prix → ignoré
    // R6 : vraie réparation → jamais touchée
    const r6 = await mk({ categorie: catRep._id, panneType: ['Écran'], status: st['EN COURS']._id, prix: 90, acompte: 20 }, J('2025-04-02'));
    return { org, A, u, u2, r1, r2, r3, r4, r5, r6 };
  });

  const from = J('2025-01-01'); const to = J('2025-12-31');
  const avant = await runAsSystem(() => caisse.acomptesReparations(S.A._id, from, to));

  // ---------- Simulation ----------
  const sim = migrer(false);
  const nbApresSim = await VenteOccasion.collection.countDocuments({});
  check('Simulation : 4 à transférer, 1 ignoré, rien écrit', /4 à transférer/.test(sim.stdout) && /1 ignoré/.test(sim.stdout) && nbApresSim === 0, sim.stdout + sim.stderr);

  // ---------- Exécution ----------
  const run = migrer(true);
  check('Exécution terminée', run.status === 0 && /Transfert terminé/.test(run.stdout), run.stdout + run.stderr);
  const ventes = await VenteOccasion.collection.find({}).toArray();
  const de = (r) => ventes.find((v) => String(v.origine?.reparation) === String(r._id));
  const v1 = de(S.r1); const v2 = de(S.r2); const v3 = de(S.r3); const v4 = de(S.r4);
  check('4 ventes créées (R5 ignoré, vraie réparation intacte)', ventes.length === 4 && !de(S.r5) && !de(S.r6), ventes.length);
  check('R1 livré → Vendu, date de création d\'origine, remis le 10/03', v1?.statut === 'vendu' && +v1.createdAt === +J('2025-03-01') && +v1.dateVente === +J('2025-03-10'), v1);
  check('R1 : paiements 200 (01/03) + 300 (10/03), numéro VO-2025-…, ancien n° gardé',
    v1?.paiements.length === 2 && v1.paiements[0].montant === 200 && +v1.paiements[1].date === +J('2025-03-10') && /^VO-2025-\d{4}$/.test(v1.numero) && v1.origine.numero === S.r1.numero, v1);
  check('R2 en cours → Réservé, reste 200 en 1 tranche au 20/04, déjà vue (pas de popup)',
    v2?.statut === 'reserve' && v2.echeances.length === 1 && v2.echeances[0].montant === 200 && +v2.echeances[0].date === +J('2025-04-20') && v2.echeances[0].vuPar.length === 2 && v2.paiements[0].mode === 'CARTE', v2);
  check('R3 non réparé → Annulé', v3?.statut === 'annule' && v3.echeances.length === 0, v3);
  check('R4 payé par règlement → paiement « hors caisse »', v4?.paiements.length === 1 && v4.paiements[0].horsCaisse === true, v4?.paiements);

  const reps = await Reparation.collection.find({}).toArray();
  const rep = (r) => reps.find((x) => String(x._id) === String(r._id));
  check('Anciens dossiers masqués et liés à la vente', rep(S.r1).isDeleted === true && String(rep(S.r1).transfereeVers) === String(v1._id), rep(S.r1));
  check('Dossier ignoré et vraie réparation : intacts', !rep(S.r5).isDeleted && !rep(S.r6).isDeleted && !rep(S.r6).transfereeVers);

  // ---------- Caisse : identique ----------
  const apresRep = await runAsSystem(() => caisse.acomptesReparations(S.A._id, from, to));
  const apresOcc = await runAsSystem(() => occ.paiementsCaisse(S.A._id, from, to));
  check('Caisse espèces identique (acomptes réparations → ventes occasion)',
    Math.round((apresRep.total + apresOcc.total) * 1000) === Math.round(avant.total * 1000), { avant: avant.total, rep: apresRep.total, occ: apresOcc.total });
  check('Caisse autres modes identique (carte)',
    ((apresRep.autresModes.CARTE || 0) + (apresOcc.autresModes.CARTE || 0)) === (avant.autresModes.CARTE || 0), { avant: avant.autresModes, occ: apresOcc.autresModes });

  // ---------- Filtre par période (date d'origine) ----------
  const mars = await runAsSystem(() => occ.list({ du: '2025-03-01', au: '2025-03-31' }));
  const avril = await runAsSystem(() => occ.list({ du: '2025-04-01', au: '2025-04-30', statut: 'reserve' }));
  check('Filtre période : mars 2025 → R1 seule', mars.length === 1 && mars[0].origine?.numero === S.r1.numero, mars.map((v) => v.numero));
  check('Filtre période + statut : avril réservées → R2', avril.length === 1 && avril[0].origine?.numero === S.r2.numero, avril.map((v) => v.numero));

  // ---------- Relance : rien en double ----------
  const re = migrer(true);
  check('Relance : aucun doublon', /0 à transférer/.test(re.stdout) && (await VenteOccasion.collection.countDocuments({})) === 4, re.stdout);

  await mongoose.disconnect();
  const ko = results.filter((r) => !r.ok);
  console.log(`\n${results.length - ko.length}/${results.length} OK`);
  process.exit(ko.length ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
