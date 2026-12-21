/* Test — Cahier V1.9 §11–17 : compte fournisseur (crédit libre, traites et chèques émis, échéances). Base ISOLÉE.
 * npm run test:comptefournisseur
 */
const path = require('path');
const BACK = path.join(__dirname, '..');
const req = (p) => require(path.join(BACK, p));
const mongoose = req('node_modules/mongoose');
const { runWithTenant } = req('src/config/tenantContext');

const URI = process.env.TEST_MONGODB_URI || '';
const dbName = (URI.split('/')[3] || '').split('?')[0];
if (!URI.startsWith('mongodb://') || !/test/i.test(dbName)) {
  console.error('Refus : TEST_MONGODB_URI doit pointer vers une base dont le nom contient "test".');
  process.exit(2);
}
const results = [];
const check = (name, cond, info) => {
  results.push({ name, ok: !!cond });
  console.log(`${cond ? '✅' : '❌'} ${name}${cond ? '' : ' → ' + JSON.stringify(info)}`);
};
const RS_HOST = new URL(URI.replace('mongodb://', 'http://')).host;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function initReplicaSet() {
  const c = await mongoose.createConnection(`mongodb://${RS_HOST}/admin?directConnection=true`).asPromise();
  try { await c.db.admin().command({ replSetInitiate: { _id: 'rs0', members: [{ _id: 0, host: RS_HOST }] } }); } catch (e) { if (!/already initialized/.test(e.message)) throw e; }
  for (let i = 0; i < 60; i++) {
    if ((await c.db.admin().command({ hello: 1 })).isWritablePrimary) break;
    await wait(500);
  }
  await c.close();
}

(async () => {
  await initReplicaSet();
  await mongoose.connect(URI);
  await mongoose.connection.dropDatabase();
  const cf = req('src/services/compteFournisseurService');
  const tf = req('src/services/titresFournisseurService');
  const achats = req('src/services/achatService');
  const oid = () => new mongoose.Types.ObjectId();
  const db = mongoose.connection.db;
  const d = (s) => new Date(s);
  const org = oid(); const A = oid(); const B = oid(); const user = oid();
  const abc = oid(); const bx = oid(); const cx = oid();
  await db.collection('boutiques').insertMany([{ _id: A, organisation: org, nom: 'Centre-ville', code: 'CV' }, { _id: B, organisation: org, nom: 'Lycée', code: 'LY' }]);
  await db.collection('users').insertOne({ _id: user, username: 'ali', firstName: 'Ali', lastName: 'T', organisation: org });
  await db.collection('fournisseurs').insertMany([[abc, 'ABC Distribution', '001'], [bx, 'Fournisseur B', '002'], [cx, 'Fournisseur C', '003']].map(([_id, nom, reference]) => ({ _id, organisation: org, nom, reference, isActive: true })));
  const fa1 = oid(); const fa2 = oid();
  const dep = (x) => ({ organisation: org, boutique: A, type: 'ACHAT', statut: 'validee', isDeleted: false, createdBy: user, montantAvoirs: 0, montantRegle: 0, paiementDiffere: true, lignes: [], ...x });
  await db.collection('depenses').insertMany([
    dep({ _id: fa1, numero: 'FA-001', factureNumero: 'F-ABC-77', fournisseurRef: abc, montant: 10000, dateDepense: d('2026-11-05'),
      lignes: [{ designation: 'Chargeur', quantite: 100, prixUnitaire: 30, montant: 3000 }, { designation: 'Écouteurs', quantite: 200, prixUnitaire: 20, montant: 4000 }, { designation: 'Câble', quantite: 300, prixUnitaire: 10, montant: 3000 }] }),
    dep({ _id: fa2, numero: 'FA-002', fournisseurRef: abc, montant: 5000, dateDepense: d('2026-11-20') }),
    // C : payée comptant → rien à payer
    dep({ _id: oid(), numero: 'FA-003', fournisseurRef: cx, montant: 1000, dateDepense: d('2026-11-21'), paiementDiffere: false }),
  ]);
  const ctx = { organisation: org, boutiques: [A], boutique: A, allowed: [A] };
  const sur = (fn) => runWithTenant(ctx, fn);
  const compte = async (id) => cf.formater((await sur(() => cf.calculer([id]))).get(String(id)) || {});
  const payer = (x) => sur(() => achats.creerReglement({ fournisseurRef: abc, ...x }, user));

  // §12 / §15 : ABC Distribution
  const t1 = await payer({ mode: 'TRAITE', montant: 4000, reference: '001', banque: 'BIAT', dateEcheance: '2026-12-05', date: '2026-11-05T10:00:00', affectations: [{ depense: fa1, montant: 4000 }] });
  const t2 = await payer({ mode: 'TRAITE', montant: 4000, reference: '002', banque: 'BIAT', dateEcheance: '2027-01-05', date: '2026-11-05T10:00:00', affectations: [{ depense: fa1, montant: 4000 }] });
  check('Traite émise et remise au fournisseur : état remis, date de remise, suivi', t1.etatTitre === 'remis' && t1.dateRemise && t1.suiviTitre?.[0]?.etat === 'remis', t1);
  await payer({ mode: 'ESPECES', montant: 3000, date: '2026-11-20T12:00:00', affectations: [{ depense: fa2, montant: 3000 }] });
  let c = await compte(abc);
  check('ABC : reste à payer 4 000 (crédit libre), traites 8 000, engagement 12 000, réglé 3 000, achats 15 000', c.creditLibre === 4000 && c.traites === 8000 && c.engagementTotal === 12000 && c.regle === 3000 && c.achats === 15000, c);
  const det = await sur(() => cf.detail(String(abc)));
  const doc = (n) => det.documents.find((x) => x.numero === n);
  check('Détail FA-001 : traites 8 000, crédit libre 2 000, 3 lignes ; FA-002 : réglé 3 000, crédit libre 2 000', doc('FA-001').traites === 8000 && doc('FA-001').creditLibre === 2000 && doc('FA-001').lignes.length === 3 && doc('FA-002').regle === 3000 && doc('FA-002').creditLibre === 2000, det.documents);
  check('Détail : 2 traites listées en échéances (05/12 et 05/01) + crédits libres', det.echeances.filter((e) => e.type === 'Traite').length === 2 && det.echeances.some((e) => e.type === 'Crédit libre'), det.echeances);
  check('Articles achetés : 100 chargeurs, 200 écouteurs, 300 câbles', det.articles.find((a) => a.designation === 'Chargeur')?.quantite === 100 && det.articles.length === 3);

  const deb = await sur(() => tf.debiter(t1._id, { date: '2026-12-05' }, user));
  c = await compte(abc);
  check('Débit confirmé de la traite 001 : définitif, crédit libre inchangé 4 000, traites 4 000, engagement 8 000', deb.etatTitre === 'debite' && c.creditLibre === 4000 && c.traites === 4000 && c.engagementTotal === 8000, c);
  let err = null;
  try { await sur(() => tf.debiter(t1._id, {}, user)); } catch (e) { err = e; }
  check('Débit une seule fois (2e refus 409)', err?.statusCode === 409);
  err = null;
  try { await sur(() => tf.rejeter(t1._id, { motif: 'x' }, user)); } catch (e) { err = e; }
  check('Titre déjà débité : rejet refusé (409)', err?.statusCode === 409);
  await payer({ mode: 'ESPECES', montant: 1000, date: '2026-12-15T09:00:00' });
  c = await compte(abc);
  check('Paiement du crédit libre 1 000 : reste 3 000, engagement 7 000', c.creditLibre === 3000 && c.engagementTotal === 7000, c);
  let rel = (await sur(() => cf.detail(String(abc)))).releve;
  const fin = rel[rel.length - 1];
  check('Relevé §15 : dernière ligne 3 000 / 4 000 / 7 000', fin.libre === 3000 && fin.titres === 4000 && fin.creance === 7000, rel.map((e) => [e.operation, e.libre, e.titres, e.creance]));
  check('Relevé : achat, traites remises, espèces, débit confirmé', ['Achat FA-001', 'remis au fournisseur', 'Espèces versées', 'Débit confirmé'].every((t) => rel.some((e) => e.operation.includes(t))), rel.map((e) => e.operation));

  // Chèque préparé, pas encore remis : ne couvre rien tant qu'il n'est pas remis
  const ch = await payer({ mode: 'CHEQUE', montant: 500, reference: 'CH-9', banque: 'STB', nonRemis: true, dateEcheance: '2027-02-10', affectations: [{ depense: fa2, montant: 500 }] });
  c = await compte(abc);
  check('Chèque émis (pas remis) : crédit libre toujours 3 000, chèques 0', ch.etatTitre === 'emis' && c.creditLibre === 3000 && c.cheques === 0, c);
  await sur(() => tf.remettre(ch._id, {}, user));
  c = await compte(abc);
  check('Chèque remis : crédit libre 2 500, chèques 500', c.creditLibre === 2500 && c.cheques === 500, c);
  const rej = await sur(() => tf.rejeter(ch._id, { motif: 'Signature manquante' }, user));
  c = await compte(abc);
  check('Rejet : règlement annulé, le montant revient dans ce que je dois (3 000), chèques 0', rej.statut === 'annule' && rej.etatTitre === 'rejete' && c.creditLibre === 3000 && c.cheques === 0, { rej: [rej.statut, rej.etatTitre], c });
  const remp = await sur(() => tf.remplacer(t2._id, { mode: 'CHEQUE', reference: 'CH-10', banque: 'STB', motif: 'Demande du fournisseur' }, user));
  c = await compte(abc);
  check('Remplacement de la traite 002 par un chèque : liés, seul le chèque compte (libre 3 000, traites 0, chèques 4 000)', remp.ancien.etatTitre === 'remplace' && String(remp.ancien.remplacePar) === String(remp.nouveau._id) && remp.nouveau.etatTitre === 'remis' && c.creditLibre === 3000 && c.traites === 0 && c.cheques === 4000, c);
  rel = (await sur(() => cf.detail(String(abc)))).releve;
  check('Relevé après rejet et remplacement : 3 000 / 4 000 / 7 000', rel[rel.length - 1].libre === 3000 && rel[rel.length - 1].titres === 4000, rel.map((e) => [e.operation, e.libre, e.titres]));
  const lst = await sur(() => tf.lister({ fournisseur: String(abc) }));
  const st = (ref) => lst.lignes.find((x) => x.reference === ref)?.statutTitre;
  check('Portefeuille : 001 débité, 002 remplacé, CH-9 rejeté, CH-10 remis', st('001') === 'debite' && st('002') === 'remplace' && st('CH-9') === 'rejete' && st('CH-10') === 'remis', lst.lignes.map((x) => [x.reference, x.statutTitre]));

  // Avance au fournisseur B sans facture
  const av = await sur(() => achats.creerReglement({ fournisseurRef: bx, mode: 'ESPECES', montant: 200, avance: true }, user));
  let b = await compte(bx);
  check('Avance sans facture : avance 200, rien à payer', av.avance === true && b.avance === 200 && b.creditLibre === 0, b);
  await db.collection('depenses').insertOne(dep({ _id: oid(), numero: 'FA-010', fournisseurRef: bx, montant: 500, dateDepense: d('2026-12-01'), dateEcheance: d('2026-12-10') }));
  b = await compte(bx);
  check('Facture B 500 − avance 200 → reste 300, échu (échéance 10/12)', b.creditLibre === 300 && b.avance === 0 && b.echu > 0 && b.etat === 'retard', b);
  check('Fournisseur C payé comptant : soldé', (await compte(cx)).creditLibre === 0 && (await compte(cx)).etat === 'solde');

  // Liste : comptes + totaux des fournisseurs filtrés
  const L = await sur(() => cf.comptes({}));
  check('Liste : total crédit libre 3 300 (ABC 3 000 + B 300)', L.totaux.creditLibre === 3300 && L.comptes[String(abc)].creditLibre === 3000, L.totaux);
  const Lr = await sur(() => cf.comptes({ compte: 'retard' }));
  check('Filtre retards : seulement B (300)', Lr.totaux.creditLibre === 300 && Lr.totaux.nb === 1, Lr.totaux);
  const Lc = await sur(() => cf.comptes({ compte: 'cheque' }));
  check('Filtre chèques : ABC', Lc.totaux.nb === 1 && Lc.totaux.cheques === 4000, Lc.totaux);

  // Par boutique
  await db.collection('depenses').insertOne(dep({ _id: oid(), boutique: B, numero: 'FA-B1', fournisseurRef: abc, montant: 700, dateDepense: d('2026-12-02') }));
  const ctx2 = { ...ctx, allowed: [A, B] };
  const dT = await runWithTenant(ctx2, () => cf.detail(String(abc), { boutique: 'toutes' }));
  const pb = dT.parBoutique;
  check('Par boutique : Centre-ville 3 000, Lycée 700, total 3 700', pb?.lignes.find((x) => x.nom === 'Centre-ville')?.creditLibre === 3000 && pb.lignes.find((x) => x.nom === 'Lycée')?.creditLibre === 700 && pb.total.creditLibre === 3700 && dT.compte.creditLibre === 3700, pb);
  err = null;
  try { await runWithTenant(ctx2, () => cf.detail(String(abc), { boutique: String(oid()) })); } catch (e) { err = e; }
  check('Boutique non autorisée → 403', err?.statusCode === 403);
  check('Relevé fournisseur Excel généré', (await cf.excelReleve(dT, { du: '2026-11-15' }).xlsx.writeBuffer()).byteLength > 1000);

  // §16 Échéances : dates relatives à aujourd'hui
  const dz = oid(); const fz = oid();
  const dans = (n) => { const x = new Date(); x.setHours(12, 0, 0, 0); x.setDate(x.getDate() + n); return x; };
  await db.collection('fournisseurs').insertOne({ _id: dz, organisation: org, nom: 'Zed', reference: '009', isActive: true });
  await db.collection('depenses').insertOne(dep({ _id: fz, numero: 'FA-Z1', fournisseurRef: dz, montant: 1000, dateDepense: d('2026-12-01'), dateEcheance: dans(20) }));
  await db.collection('depenses').insertOne(dep({ _id: oid(), numero: 'FA-Z2', fournisseurRef: dz, montant: 150, dateDepense: d('2026-12-01') }));
  await sur(() => achats.creerReglement({ fournisseurRef: dz, mode: 'TRAITE', montant: 300, reference: 'TZ', dateEcheance: dans(0), affectations: [{ depense: fz, montant: 300 }] }, user));
  await sur(() => achats.creerReglement({ fournisseurRef: dz, mode: 'CHEQUE', montant: 200, reference: 'CZ', banque: 'BIAT', compteBancaire: 'BIAT 01', dateEcheance: dans(5), affectations: [{ depense: fz, montant: 200 }] }, user));
  const e = await sur(() => cf.echeances({ fournisseur: String(dz) }));
  check('Échéances Zed : crédit libre 650 (500 daté + 150 sans échéance), traites 300, chèques 200, engagement 1 150', e.kpis.creditLibre === 650 && e.kpis.traites === 300 && e.kpis.cheques === 200 && e.kpis.engagementTotal === 1150 && e.kpis.sansEcheance === 150, e.kpis);
  check('Prévisions : aujourd\'hui 300, 7 jours 500, 30 jours 1 000 (sans échéance exclu)', e.previsions.aujourdhui === 300 && e.previsions.j7 === 500 && e.previsions.j30 === 1000, e.previsions);
  const n = async (q) => (await sur(() => cf.echeances({ fournisseur: String(dz), ...q }))).lignes.length;
  check('Filtres : banque 1, compte bancaire 1, type crédit 2, sans échéance 1', (await n({ banque: 'biat' })) === 1 && (await n({ compteBancaire: 'biat 01' })) === 1 && (await n({ type: 'CREDIT' })) === 2 && (await n({ statut: 'sans_echeance' })) === 1);
  check('Échéances Excel généré', (await cf.excelEcheances(e).xlsx.writeBuffer()).byteLength > 1000);

  // ✅ Acompte / traite saisis avec la facture d'achat (créés à la validation)
  const ctrlDep = req('src/controllers/depensesController');
  const valider = (id) => sur(() => new Promise((resolve, reject) => {
    const res = { statusCode: 200, status(c) { this.statusCode = c; return this; }, json(b) { resolve({ code: this.statusCode, ...b }); return this; } };
    Promise.resolve(ctrlDep.validate({ params: { id: String(id) }, body: {}, user: { _id: user }, headers: {}, ip: '127.0.0.1', get: () => '' }, res)).catch(reject);
  }));
  const fw = oid(); const fac1 = oid(); const fac2 = oid();
  await db.collection('fournisseurs').insertOne({ _id: fw, organisation: org, nom: 'Wafa', reference: '010', isActive: true });
  await db.collection('depenses').insertMany([
    dep({ _id: fac1, numero: 'FA-W1', factureNumero: 'W-1', fournisseurRef: fw, montant: 1000, statut: 'brouillon', dateDepense: d('2026-12-10'), reglementSaisi: { montant: 300, mode: 'ESPECES', reglement: null } }),
    dep({ _id: fac2, numero: 'FA-W2', factureNumero: 'W-2', fournisseurRef: fw, montant: 600, statut: 'brouillon', dateDepense: d('2026-12-11'), modePaiement: 'TRAITE', reglementSaisi: { montant: null, mode: 'TRAITE', reference: 'TW-1', banque: 'BIAT', dateEcheance: d('2027-02-11'), nonRemis: false, reglement: null } }),
  ]);
  const v1 = await valider(fac1);
  let w = await compte(fw);
  check('Facture à crédit avec acompte 300 espèces : règlement créé, reste à payer 700', v1.success && v1.reglement?.montant === 300 && w.creditLibre === 700 && w.regle === 300, { v1: v1.message, w });
  const v2 = await valider(fac2);
  w = await compte(fw);
  check('Facture payée par traite : traite suivie (remise, à débiter 600), rien de plus à payer', v2.success && v2.reglement?.etatTitre === 'remis' && v2.reglement?.reference === 'TW-1' && w.traites === 600 && w.creditLibre === 700, { v2: v2.message, w });
  const lie = await db.collection('depenses').findOne({ _id: fac2 });
  check('Le règlement est rattaché à la facture (pas de doublon possible)', String(lie.reglementSaisi.reglement) === String(v2.reglement._id));

  await mongoose.disconnect();
  const ko = results.filter((r) => !r.ok).length;
  console.log(`\n${results.length - ko}/${results.length} OK`);
  process.exit(ko ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
