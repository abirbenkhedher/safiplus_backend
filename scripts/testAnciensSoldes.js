/* Test — Cahier V1.9 §14 : anciennes créances et dettes sans document. Base ISOLÉE.
 * npm run test:anciens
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
  const AS = req('src/services/ancienSoldeService');
  const cc = req('src/services/compteClientService');
  const cf = req('src/services/compteFournisseurService');
  const vs = req('src/services/venteService');
  const ts = req('src/services/titresClientService');
  const achats = req('src/services/achatService');
  const ech = req('src/services/echeancesClientsService');
  const oid = () => new mongoose.Types.ObjectId();
  const db = mongoose.connection.db;
  const org = oid(); const A = oid(); const B = oid();
  const admin = { _id: oid(), role: 'ADMIN' }; const vendeur = { _id: oid(), role: 'COMMERCIAL' };
  const ahmed = oid(); const abc = oid();
  await db.collection('boutiques').insertMany([{ _id: A, organisation: org, nom: 'Centre-ville', code: 'CV' }, { _id: B, organisation: org, nom: 'Lycée', code: 'LY' }]);
  await db.collection('users').insertMany([admin, vendeur].map((u, i) => ({ _id: u._id, username: `u${i}`, firstName: `U${i}`, organisation: org, role: u.role })));
  await db.collection('clients').insertOne({ _id: ahmed, organisation: org, nom: 'Ahmed', code: 'C-001' });
  await db.collection('fournisseurs').insertOne({ _id: abc, organisation: org, nom: 'ABC Distribution', reference: '001', isActive: true });
  const ctx = { organisation: org, boutiques: [A], boutique: A, allowed: [A, B] };
  const sur = (fn) => runWithTenant(ctx, fn);
  const compteC = async () => cc.formater((await sur(() => cc.calculer([ahmed]))).get(String(ahmed)) || {});
  const compteF = async () => cf.formater((await sur(() => cf.calculer([abc]))).get(String(abc)) || {});
  const compter = async () => Object.fromEntries(await Promise.all(['documentventes', 'mouvementstocks', 'depenses', 'stocks'].map(async (c) => [c, await db.collection(c).countDocuments()])));
  const avant = await compter();

  // §14 exemple : 350 DT dus par Ahmed
  const a1 = await sur(() => AS.creer('client', ahmed, { montant: 350, motif: 'Ancien carnet de crédit', dateOrigine: '2025-06-10', dateEcheance: '2027-01-15', referenceExterne: 'CARNET-12', observation: 'repris le 22/12' }, vendeur));
  check('Ancien solde client créé : AS-AAAA-0001, boutique connectée, type ouverture', /^AS-\d{4}-0001$/.test(a1.numero) && String(a1.boutique) === String(A) && a1.type === 'OUVERTURE' && a1.montant === 350, a1);
  let c = await compteC();
  check('Ahmed : reste à payer 350, prochaine échéance 15/01, encaissé 0, repris 350', c.creditLibre === 350 && c.encaisse === 0 && c.anciensSoldes === 350 && new Date(c.prochaineEcheance).getMonth() === 0, c);
  check('Aucune vente, mouvement de stock, dépense ni article créé', JSON.stringify(await compter()) === JSON.stringify(avant), await compter());

  // Règlement partiel par chèque puis espèces/virement
  const ch = await sur(() => vs.creerReglement({ client: ahmed, mode: 'CHEQUE', montant: 200, reference: 'CH-1', dateEcheance: '2027-01-10', ancienSolde: a1._id }, vendeur._id));
  check("Règlement par chèque : lié à l'ancien solde, aucune facture, pas d'avance", String(ch.ancienSolde) === String(a1._id) && !ch.affectations.length && ch.montantAffecte === 200, ch);
  c = await compteC();
  check('Après chèque 200 : reste 150, chèques à encaisser 200, créance 350, avance 0', c.creditLibre === 150 && c.cheques === 200 && c.creanceTotale === 350 && c.avance === 0, c);
  let err = null;
  try { await sur(() => vs.creerReglement({ client: ahmed, mode: 'VIREMENT', montant: 200, ancienSolde: a1._id }, vendeur._id)); } catch (e) { err = e; }
  check('Payer plus que le reste (200 > 150) : refusé', err && /supérieur/.test(err.message), err?.message);
  const det = await sur(() => cc.detail(String(ahmed)));
  const ligne = det.documents.find((x) => x.source === 'AncienSolde');
  check('Compte : ligne ancien solde (couvert par chèque 200, crédit libre 150), relevé, échéances', ligne && ligne.cheques === 200 && ligne.creditLibre === 150 && det.releve.some((e) => /Solde d'ouverture AS-/.test(e.operation)) && det.echeances.some((e) => e.type === 'Ancien solde' && e.montant === 150), { ligne, ech: det.echeances });
  check('Relevé : solde final 350 (crédit libre 150 + chèque 200)', det.releve.at(-1).creance === 350 && det.releve.at(-1).libre === 150, det.releve);
  check('Onglet règlements : le chèque indique AS-…', det.reglements.find((r) => r.numero === ch.numero)?.documents.includes(a1.numero));
  check('Anciens soldes listés avec reste 150', det.anciensSoldes.length === 1 && det.anciensSoldes[0].reste === 150);
  const tab = await sur(() => ech.lister({}));
  check('Tableau des échéances clients : ligne « Ancien solde » 150', tab.lignes.some((l) => l.type === 'ANCIEN' && l.montant === 150), tab.lignes);
  const s = await sur(() => vs.soldeClient(ahmed));
  check('Ancien solde client (créances) : solde 350 − … = 150 dû', s.solde === 150, s);

  // Chèque rejeté : le montant revient sur l'ancien solde
  await sur(() => ts.rejeter(ch._id, { motif: 'Sans provision' }, vendeur._id));
  c = await compteC();
  let as = await db.collection('anciensoldes').findOne({ _id: a1._id });
  check('Chèque rejeté : reste à payer 350 de nouveau, montantRegle 0', c.creditLibre === 350 && c.cheques === 0 && as.montantRegle === 0, { c, as });
  await sur(() => vs.creerReglement({ client: ahmed, mode: 'VIREMENT', montant: 350, ancienSolde: a1._id }, vendeur._id));
  c = await compteC();
  check('Virement 350 : soldé (reste 0, avance 0, encaissé 350)', c.creditLibre === 0 && c.avance === 0 && c.encaisse === 350 && c.etat === 'solde', c);

  // Annulation : refusée avec règlements, possible sans
  err = null;
  try { await sur(() => AS.annuler(a1._id, 'erreur', admin)); } catch (e) { err = e; }
  check('Annuler un ancien solde déjà réglé : refusé (409)', err?.statusCode === 409, err?.message);
  const a2 = await sur(() => AS.creer('client', ahmed, { type: 'CREDIT_LIBRE', montant: 80, motif: 'Vente non saisie' }, vendeur));
  await sur(() => AS.annuler(a2._id, 'Saisie en double', admin));
  c = await compteC();
  check('Crédit sans facture puis annulé : reste à payer 0', c.creditLibre === 0, c);

  // Régularisation : admin seulement, plafonnée
  err = null;
  try { await sur(() => AS.creer('client', ahmed, { type: 'REGULARISATION', montant: 10, motif: 'x' }, vendeur)); } catch (e) { err = e; }
  check('Régularisation par un employé : refusée (403)', err?.statusCode === 403, err?.message);
  const a3 = await sur(() => AS.creer('client', ahmed, { type: 'OUVERTURE', montant: 100, motif: 'Reprise' }, vendeur));
  err = null;
  try { await sur(() => AS.creer('client', ahmed, { type: 'REGULARISATION', sens: 'DIMINUE', montant: 150, motif: 'Remise' }, admin)); } catch (e) { err = e; }
  check('Régularisation en diminution supérieure au reste (150 > 100) : refusée', err?.statusCode === 409, err?.message);
  await sur(() => AS.creer('client', ahmed, { type: 'REGULARISATION', sens: 'DIMINUE', montant: 30, motif: 'Geste commercial' }, admin));
  c = await compteC();
  check('Régularisation −30 sur 100 : reste à payer 70', c.creditLibre === 70, c);
  err = null;
  try { await sur(() => AS.creer('client', ahmed, { montant: 10, motif: '' }, vendeur)); } catch (e) { err = e; }
  check('Motif obligatoire', err && /motif/i.test(err.message));
  err = null;
  try { await sur(() => AS.creer('client', ahmed, { montant: 10, motif: 'x', boutique: String(oid()) }, vendeur)); } catch (e) { err = e; }
  check('Boutique non autorisée : refusée (403)', err?.statusCode === 403);
  // Boutique B : invisible depuis A, réglable seulement depuis B
  const ctxB = { organisation: org, boutiques: [B], boutique: B, allowed: [A, B] };
  const aB = await runWithTenant(ctxB, () => AS.creer('client', ahmed, { montant: 40, motif: 'Lycée' }, vendeur));
  c = await compteC();
  check('Ancien solde de la boutique B : pas dans le compte de A (reste 70)', c.creditLibre === 70, c);
  err = null;
  try { await sur(() => vs.creerReglement({ client: ahmed, mode: 'VIREMENT', montant: 40, ancienSolde: aB._id }, vendeur._id)); } catch (e) { err = e; }
  check('Régler depuis une autre boutique : refusé', !!err, err?.message);
  const tous = await runWithTenant({ ...ctx, boutiques: [A, B], globalView: true }, async () => cc.formater((await cc.calculer([ahmed])).get(String(ahmed))));
  check('Vue toutes boutiques : reste 110 (70 + 40)', tous.creditLibre === 110, tous);
  void a3;

  // §14 exemple : 2 500 DT dus à ABC Distribution
  const f1 = await sur(() => AS.creer('fournisseur', abc, { montant: 2500, motif: 'Ancienne facture', referenceExterne: 'F-ABC-2025-88', dateOrigine: '2025-12-01', dateEcheance: '2026-01-31' }, vendeur));
  let w = await compteF();
  check('ABC : reste à payer 2 500, échu (échéance passée), aucun achat', w.creditLibre === 2500 && w.echu === 2500 && w.achats === 0 && w.anciensSoldes === 2500, w);
  const sf = await sur(() => achats.soldeFournisseur(abc));
  check('« Ce que je dois » : solde 2 500', sf.solde === 2500 && sf.aPayer === 2500, sf);
  const dettes = await sur(() => achats.dettes());
  check('Liste des dettes fournisseurs : ABC présent (2 500)', dettes.fournisseurs.some((x) => String(x.fournisseur._id) === String(abc) && x.solde === 2500), dettes);
  const tr = await sur(() => achats.creerReglement({ fournisseurRef: abc, mode: 'TRAITE', montant: 1000, reference: 'T-9', dateEcheance: '2027-02-01', ancienSolde: f1._id }, vendeur._id));
  w = await compteF();
  check('Traite 1 000 remise sur l\'ancienne dette : reste 1 500, traites 1 000, engagement 2 500', tr.etatTitre === 'remis' && w.creditLibre === 1500 && w.traites === 1000 && w.engagementTotal === 2500, w);
  const ve = await sur(() => achats.creerReglement({ fournisseurRef: abc, mode: 'VIREMENT', montant: 500, ancienSolde: f1._id }, vendeur._id));
  w = await compteF();
  check('Virement 500 : reste 1 000', w.creditLibre === 1000, w);
  await sur(() => achats.annulerReglement(ve._id, 'Erreur'));
  w = await compteF();
  check('Virement annulé : reste 1 500 de nouveau', w.creditLibre === 1500, w);
  const emis = await sur(() => achats.creerReglement({ fournisseurRef: abc, mode: 'CHEQUE', montant: 300, reference: 'CH-F', nonRemis: true, ancienSolde: f1._id }, vendeur._id));
  w = await compteF();
  check('Chèque émis pas encore remis : ne couvre pas encore (reste 1 500)', emis.etatTitre === 'emis' && w.creditLibre === 1500, w);
  const detF = await sur(() => cf.detail(String(abc)));
  const lf = detF.documents.find((x) => x.source === 'AncienSolde');
  check('Compte fournisseur : ligne ancien solde, relevé, échéances', lf && lf.traites === 1000 && lf.creditLibre === 1500 && detF.releve.some((e) => /AS-/.test(e.operation)) && detF.echeances.some((e) => e.type === 'Ancien solde'), { lf, e: detF.echeances });
  const echF = await sur(() => cf.echeances({}));
  check('Échéances fournisseurs : ligne « Ancien solde » 1 200 (1 500 − chèque émis 300 listé à part)', echF.lignes.some((l) => l.type === 'ANCIEN' && l.montant === 1200) && echF.lignes.some((l) => l.type === 'CHEQUE'), echF.lignes);
  check('Toujours aucune dépense, vente ni mouvement de stock', JSON.stringify(await compter()) === JSON.stringify(avant), await compter());

  await mongoose.disconnect();
  const ko = results.filter((r) => !r.ok).length;
  console.log(`\n${results.length - ko}/${results.length} OK`);
  process.exit(ko ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
