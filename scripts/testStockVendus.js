/* Test — Cahier V1.9 §1 : « Quantité vendue » de la liste des articles. Base ISOLÉE.
 * npm run test:vendus   (ou TEST_MONGODB_URI=".../safiteck_test_vendus?replicaSet=rs0" node scripts/testStockVendus.js)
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
  const { quantitesVendues } = req('src/services/stockVendusService');
  const oid = () => new mongoose.Types.ObjectId();
  const org = oid(); const A = oid(); const B = oid(); const C = oid(); const user = oid();
  const db = mongoose.connection.db;
  const st = (boutique, reference) => ({ _id: oid(), organisation: org, boutique, reference, quantite: 5 });
  const a12 = st(A, 'ART-1'); const a12B = st(B, 'ART-1'); const a12C = st(C, 'ART-1');
  const sansRef = st(A, ''); const rien = st(A, 'ART-2');
  await db.collection('stocks').insertMany([a12, a12B, a12C, sansRef, rien]);
  const d = (s) => new Date(s);
  const mv = (stock, type, quantite, date, extra = {}) => ({
    _id: oid(), organisation: org, boutique: stock.boutique, stock: stock._id, type, quantite,
    quantiteAvant: 0, quantiteApres: 0, createdBy: user, createdAt: d(date), updatedAt: d(date), ...extra,
  });
  const docRetour = oid();
  await db.collection('mouvementstocks').insertMany([
    mv(a12, 'SORTIE_VENTE', -2, '2026-01-05T10:00:00Z'),
    mv(a12, 'SORTIE_VENTE', -5, '2026-01-12T10:00:00Z'),
    mv(a12, 'SORTIE_VENTE', -3, '2026-04-20T10:00:00Z'),
    mv(a12, 'RETOUR_VENTE', 1, '2026-04-21T10:00:00Z'),          // retour déduit
    mv(a12, 'RETRAIT_REPARATION', -4, '2026-02-01T10:00:00Z'),   // atelier : exclu
    mv(a12, 'TRANSFERT_SORTIE', -6, '2026-02-02T10:00:00Z'),     // transfert : exclu
    mv(a12, 'INVENTAIRE', -1, '2026-02-03T10:00:00Z'),           // inventaire : exclu
    mv(a12, 'RETOUR_DEFECTUEUX', 0, '2026-05-02T10:00:00Z', { sourceType: 'DocumentVente', sourceId: docRetour }),
    mv(a12, 'SORTIE_VENTE', -9, '2025-12-31T10:00:00Z'),         // année précédente
    mv(a12B, 'SORTIE_VENTE', -7, '2026-03-01T10:00:00Z'),
    mv(a12C, 'SORTIE_VENTE', -100, '2026-03-01T10:00:00Z'),      // boutique non autorisée
    mv(sansRef, 'SORTIE_VENTE', -4, '2026-03-01T10:00:00Z'),
  ]);
  await db.collection('articledefectueuxes').insertOne({ _id: oid(), organisation: org, boutique: A, stock: a12._id, document: docRetour, quantite: 2, origine: 'RETOUR_CLIENT', createdBy: user });

  const ctx = { organisation: org, boutiques: [A], boutique: A, allowed: [A, B] };
  const run = (q) => runWithTenant(ctx, () => quantitesVendues([a12, sansRef, rien], q));
  const v = (m, s) => m.get(String(s._id))?.vendu || 0;

  const an = await run({ vendusDu: '2026-01-01', vendusAu: '2026-12-21' });
  check('Année : ventes − retours − défectueux, hors atelier/transfert/inventaire (2+5+3−1−2 = 7)', v(an, a12) === 7, v(an, a12));
  check('Article sans vente → absent (0 affiché)', v(an, rien) === 0 && !an.has(String(rien._id)));
  check("Article sans référence : sa propre boutique", v(an, sansRef) === 4, v(an, sansRef));

  const t1 = await run({ vendusDu: '2026-01-01', vendusAu: '2026-03-31' });
  check('1er trimestre : 2 + 5 = 7', v(t1, a12) === 7, v(t1, a12));
  const prec = await run({ vendusDu: '2025-01-01', vendusAu: '2025-12-31' });
  check('Année précédente : 9', v(prec, a12) === 9, v(prec, a12));

  const toutes = await run({ vendusDu: '2026-01-01', vendusAu: '2026-12-21', vendusBoutique: 'toutes' });
  check('Toutes les boutiques autorisées (même référence), jamais une boutique non autorisée : 7 + 7 = 14', v(toutes, a12) === 14, v(toutes, a12));
  check('Toutes : article sans référence = sa fiche', v(toutes, sansRef) === 4, v(toutes, sansRef));

  const seuleB = await run({ vendusDu: '2026-01-01', vendusAu: '2026-12-21', vendusBoutique: String(B) });
  check('Une autre boutique (B) : 7', v(seuleB, a12) === 7, v(seuleB, a12));
  check('Boutique B : article sans référence de A → 0', v(seuleB, sansRef) === 0, v(seuleB, sansRef));

  let refus = null;
  try { await run({ vendusDu: '2026-01-01', vendusAu: '2026-12-21', vendusBoutique: String(C) }); } catch (e) { refus = e; }
  check('Boutique non autorisée → refus 403', refus?.statusCode === 403, refus?.message);

  // ============================================================
  // ✅ Cahier V1.9 §2–3 : fiche article et onglets de l'historique
  // ============================================================
  const fa = req('src/services/ficheArticleService');
  await db.collection('boutiques').insertMany([
    { _id: A, organisation: org, nom: 'Centre-ville', code: 'CV' }, { _id: B, organisation: org, nom: 'Lycée', code: 'LY' }, { _id: C, organisation: org, nom: 'Autre', code: 'AU' },
  ]);
  await db.collection('users').insertOne({ _id: user, username: 'ali', firstName: 'Ali', lastName: 'T', organisation: org });
  const client = oid();
  await db.collection('clients').insertOne({ _id: client, organisation: org, nom: 'Ahmed', reference: 'C-001' });
  // Vente TK-001 (2 × 10) rattachée au premier mouvement
  const ventes = await db.collection('mouvementstocks').find({ stock: a12._id, type: 'SORTIE_VENTE' }).sort({ createdAt: 1 }).toArray();
  const tk = oid();
  await db.collection('documentventes').insertOne({
    _id: tk, organisation: org, boutique: A, type: 'TICKET', numero: 'TK-001', statut: 'valide', client, clientSnapshot: { nom: 'Ahmed', code: 'C-001' },
    createdBy: user, prixSaisis: 'TTC', netAPayer: 20, montantRegleDirect: 20, montantAvoirs: 0,
    lignes: [{ _id: oid(), type: 'article', stock: a12._id, designation: 'Silicone A12', quantite: 2, prixUnitaire: 10, remisePct: 0, montantHT: 20, montantTTC: 20, mouvementStock: ventes[1]._id }],
  });
  await db.collection('mouvementstocks').updateOne({ _id: ventes[1]._id }, { $set: { sourceType: 'DocumentVente', sourceId: tk } });
  // Achat (avec CMUP après) + transfert A → B (sortie A, entrée B)
  await db.collection('mouvementstocks').insertMany([
    mv(a12, 'ENTREE_ACHAT', 30, '2026-01-04T10:00:00Z', { coutUnitaire: 4, cmpApres: 4.2, motif: 'Achat FA-1', quantiteAvant: 20, quantiteApres: 50 }),
    mv(a12, 'TRANSFERT_SORTIE', -10, '2026-01-10T10:00:00Z', { motif: 'Transfert vers Lycée · TR-2026-0001', sourceType: 'Transfert', sourceId: a12B._id, quantiteAvant: 45, quantiteApres: 35 }),
    mv(a12B, 'TRANSFERT_ENTREE', 10, '2026-01-10T10:00:00Z', { motif: 'Transfert depuis Centre-ville · TR-2026-0001', sourceType: 'Transfert', sourceId: a12._id }),
  ]);
  await db.collection('histories').insertOne({ _id: oid(), organisation: org, boutique: A, entityType: 'Stock', entityId: a12._id, action: 'UPDATE', user, createdAt: d('2026-03-01T10:00:00Z'), changes: { prixVente: { old: 10, new: 12 }, cmp: { old: 4, new: 5 } } });

  const voit = { voitCouts: true };
  const f = await runWithTenant(ctx, () => fa.fiche(String(a12._id), { du: '2026-01-01', au: '2026-12-21' }, voit));
  const ligneB = (n) => f.boutiques.find((x) => x.boutique.nom === n);
  check('Fiche : Centre-ville en premier (article ouvert), vendu 7', f.boutiques[0].courante && ligneB('Centre-ville').vendu === 7, f.boutiques);
  check('Fiche : Lycée vendu 7, boutique non autorisée absente, total vendu 14', ligneB('Lycée')?.vendu === 7 && !ligneB('Autre') && f.total.vendu === 14, f.total);
  check('Fiche : cumul acheté 30, dernier achat connu, vendu depuis la création 16 (avec 2025)', f.article.cumulAchete === 30 && f.article.dernierAchat && f.article.cumulVendu === 16, f.article);

  const h = (onglet, q = {}, opts = voit) => runWithTenant(ctx, () => fa.historique(String(a12._id), onglet, q, opts));
  const hv = await h('ventes', { du: '2026-01-01', au: '2026-12-21' });
  const tkL = hv.lignes.find((l) => l.numero === 'TK-001');
  check('Ventes : TK-001, client C-001 Ahmed, 2 × 10 = 20, payé, caissier Ali', tkL && tkL.client === 'Ahmed' && tkL.clientReference === 'C-001' && tkL.quantite === 2 && tkL.prixUnitaire === 10 && tkL.total === 20 && tkL.reglement === 'Payé' && tkL.caissier === 'Ali T', tkL);
  check('Ventes : total quantité = ventes − retours (7), sur toutes les pages', hv.totaux.quantite === 7, hv.totaux);
  const hp = await h('ventes', { du: '2026-01-01', au: '2026-12-21', limit: 2, page: 2 });
  check('Ventes : page 2 de 2 lignes, totaux inchangés', hp.page === 2 && hp.lignes.length === 2 && hp.totaux.quantite === 7, { page: hp.page, n: hp.lignes.length, t: hp.totaux });

  const ha = await h('achats');
  check('Achats : prix, coût final et CMUP après (droit coûts)', ha.lignes[0]?.coutUnitaire === 4 && ha.lignes[0]?.cmpApres === 4.2, ha.lignes[0]);
  const haSans = await h('achats', {}, { voitCouts: false });
  check('Achats sans droit : aucun prix d\'achat', !('coutUnitaire' in haSans.lignes[0]) && !('prixAchat' in haSans.lignes[0]) && !('cmpApres' in haSans.lignes[0]), haSans.lignes[0]);

  const ht = await h('transferts', { boutique: 'toutes' });
  const tr = ht.lignes.filter((l) => l.numero === 'TR-2026-0001');
  check('Transferts (toutes) : TR-2026-0001 une seule fois, Centre-ville → Lycée, reçu 10', tr.length === 1 && tr[0].depart === 'Centre-ville' && tr[0].destination === 'Lycée' && tr[0].recu === 10, ht.lignes);
  const htB = await h('transferts', { boutique: String(B) });
  check('Transferts (Lycée seule) : l\'entrée de TR-2026-0001 apparaît', htB.total === 1 && htB.lignes[0].sens === 'recu' && htB.lignes[0].depart === 'Centre-ville', htB.lignes);

  const hm = await h('modifications');
  check('Modifications : prix de vente 10 → 12 et CMUP', hm.lignes.some((l) => l.champ === 'Prix de vente' && l.ancien === '10' && l.nouveau === '12') && hm.lignes.some((l) => l.champ === 'CMUP'), hm.lignes);
  const hmSans = await h('modifications', {}, { voitCouts: false });
  check('Modifications sans droit : CMUP caché', !hmSans.lignes.some((l) => l.champ === 'CMUP'), hmSans.lignes);

  const hj = await h('journal', { mouvement: 'TRANSFERT_SORTIE' });
  const jt = hj.lignes.find((l) => l.document === 'TR-2026-0001');
  check('Journal filtré par mouvement : 2 transferts seulement, avant 45 → après 35, sortie 10, document TR', hj.total === 2 && hj.lignes.every((l) => l.mouvement === 'TRANSFERT_SORTIE') && jt?.avant === 45 && jt.apres === 35 && jt.sortie === 10, hj.lignes);
  const hjq = await h('journal', { q: 'tk-001' });
  check('Journal : recherche par n° de document', hjq.total === 1 && hjq.lignes[0].document === 'TK-001', hjq.lignes);
  let refus2 = null;
  try { await h('journal', { boutique: String(C) }); } catch (e) { refus2 = e; }
  check('Historique d\'une boutique non autorisée → 403', refus2?.statusCode === 403, refus2?.message);

  await mongoose.disconnect();
  const ko = results.filter((r) => !r.ok).length;
  console.log(`\n${results.length - ko}/${results.length} OK`);
  process.exit(ko ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
