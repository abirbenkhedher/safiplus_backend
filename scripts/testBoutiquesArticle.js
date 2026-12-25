/* Test — Ajout d'un produit dans plusieurs boutiques (copie telle quelle + quantité par boutique). Base ISOLÉE.
 * npm run test:boutiquesarticle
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
  const Stock = req('src/models/Stock');
  const MouvementStock = req('src/models/MouvementStock');
  const LotStock = req('src/models/LotStock');
  const service = req('src/services/boutiquesArticleService');
  const oid = () => new mongoose.Types.ObjectId();
  const org = oid(); const A = oid(); const B = oid(); const C = oid(); const user = oid();
  const db = mongoose.connection.db;
  await db.collection('boutiques').insertMany([
    { _id: A, organisation: org, nom: 'Centre' }, { _id: B, organisation: org, nom: 'Lycée' }, { _id: C, organisation: org, nom: 'Dépôt' },
  ]);
  const ctxA = { organisation: org, boutiques: [A], boutique: A, allowed: [A, B, C] };
  const cat = oid(); const type = oid(); const noeud = oid();
  const origine = await runWithTenant(ctxA, () => Stock.create({
    organisation: org, boutique: A, categorie: cat, typeArticle: type, designation: 'Chargeur 45 W', reference: '1200',
    code: 'CH45', unite: 'pièce', prixVente: 35, prixIndicatif: 30, tauxTVA: 19, tvaSource: 'article', usage: 'vente',
    seuilAlerte: 4, catalogue: noeud, observation: 'Rapide', quantite: 6, cmp: 18.5, dernierCoutAchat: 18.5, createdBy: user,
  }));

  const r = await runWithTenant(ctxA, () => service.appliquer(origine._id, [String(A), String(B), String(C)], user, { [B]: 3, [C]: '' }));
  check('2 fiches créées (Lycée, Dépôt)', r.crees.length === 2 && !r.erreurs.length, r);
  const large = { ...ctxA, boutiques: [A, B, C] };
  const fB = await runWithTenant(large, async () => Stock.findOne({ boutique: B, reference: '1200' }).lean());
  const fC = await runWithTenant(large, async () => Stock.findOne({ boutique: C, reference: '1200' }).lean());
  check('Lycée : quantité 3', fB?.quantite === 3, fB?.quantite);
  check('Dépôt : quantité vide = 0', fC?.quantite === 0, fC?.quantite);
  const memes = ['designation', 'code', 'unite', 'prixVente', 'prixIndicatif', 'tauxTVA', 'tvaSource', 'usage', 'seuilAlerte', 'observation', 'cmp', 'dernierCoutAchat'];
  const diff = memes.filter((k) => String(fB?.[k]) !== String(origine[k]));
  check('Lycée : mêmes champs que la fiche d\'origine (prix, TVA, code, coût…)', !diff.length, diff);
  check('Même catalogue / catégorie / type', String(fB?.catalogue) === String(noeud) && String(fB?.categorie) === String(cat) && String(fB?.typeArticle) === String(type));
  const mvB = await runWithTenant(large, async () => MouvementStock.findOne({ stock: fB._id, type: 'CREATION' }).lean());
  check('Mouvement de création à Lycée (+3)', mvB?.quantite === 3 && mvB?.quantiteApres === 3, mvB);
  const lotB = await runWithTenant(large, async () => LotStock.findOne({ stock: fB._id }).lean());
  check('Lot valorisé au même coût (18,5) à Lycée', lotB?.quantiteRestante === 3 && lotB?.coutUnitaire === 18.5, lotB);
  const lotC = await runWithTenant(large, async () => LotStock.findOne({ stock: fC._id }).lean());
  check('Pas de lot quand la quantité est 0', !lotC);
  const fA = await runWithTenant(large, async () => Stock.findById(origine._id).lean());
  check('Boutique d\'origine inchangée (6)', fA.quantite === 6, fA.quantite);
  const r2 = await runWithTenant(ctxA, () => service.appliquer(origine._id, [String(A), String(B), String(C)], user, { [B]: 50 }));
  const fB2 = await runWithTenant(large, async () => Stock.findById(fB._id).lean());
  check('Réappliquer : rien recréé, la quantité existante n\'est pas écrasée', !r2.crees.length && fB2.quantite === 3, { r2, q: fB2.quantite });
  const r3 = await runWithTenant(ctxA, () => service.appliquer(origine._id, [String(A), String(B)], user));
  check('Ancien appel sans quantités : décocher Dépôt le désactive', r3.desactives.length === 1, r3);

  // ✅ Modification : tout est recopié dans les boutiques cochées, SAUF la quantité
  await runWithTenant(large, async () => Stock.updateOne({ _id: origine._id }, { $set: { cmp: 21, dernierCoutAchat: 21, coutManuel: 22, prixVente: 39, prixGros: 33, seuilAlerte: 7, designation: 'Chargeur 45 W rapide', observation: 'Neuf' } }));
  const avantB = (await runWithTenant(large, async () => Stock.findById(fB._id).lean())).quantite;
  const r4 = await runWithTenant(ctxA, () => service.appliquer(origine._id, [String(A), String(B), String(C)], user, {}, { recopier: true }));
  const fB4 = await runWithTenant(large, async () => Stock.findById(fB._id).lean());
  const fC4 = await runWithTenant(large, async () => Stock.findById(fC._id).lean());
  const fA4 = await runWithTenant(large, async () => Stock.findById(origine._id).lean());
  check('Recopie : Lycée a le nouveau prix d\'achat (CMP 21, dernier coût 21, coût 22)', fB4.cmp === 21 && fB4.dernierCoutAchat === 21 && fB4.coutManuel === 22, fB4);
  check('Recopie : prix de vente, gros, seuil, nom, observation', fB4.prixVente === 39 && fB4.prixGros === 33 && fB4.seuilAlerte === 7 && fB4.designation === 'Chargeur 45 W rapide' && fB4.observation === 'Neuf', fB4);
  check('Recopie : quantité de Lycée inchangée', fB4.quantite === avantB, { avant: avantB, apres: fB4.quantite });
  check('Recopie : Dépôt (désactivé, recoché) réactivé et recopié, quantité 0 gardée', fC4.isActive === true && fC4.cmp === 21 && fC4.quantite === 0, fC4);
  check('Recopie : boutique d\'origine quantité 6 inchangée', fA4.quantite === 6, fA4.quantite);
  check('Recopie : message clair', /recopiées à .*Lycée/.test(r4.message) && /quantités inchangées/.test(r4.message), r4.message);
  const h = await mongoose.connection.db.collection('histories').findOne({ entityId: fB._id });
  check('Recopie : historique sur la fiche de Lycée', !!h && h.changes?.cmp?.new === 21, h);
  const r5 = await runWithTenant(ctxA, () => service.appliquer(origine._id, [String(A), String(B), String(C)], user, {}, { recopier: true }));
  check('Recopie : rien à refaire quand tout est déjà identique', !r5.recopies.length, r5);
  const r6 = await runWithTenant(ctxA, () => service.appliquer(origine._id, [String(A), String(B)], user, {}, { recopier: true }));
  check('Recopie : une boutique décochée est désactivée, pas recopiée', r6.desactives.length === 1 && !r6.recopies.length, r6);

  await mongoose.disconnect();
  const ko = results.filter((x) => !x.ok).length;
  console.log(`\n${results.length - ko}/${results.length} vérifications OK`);
  process.exit(ko ? 1 : 0);
})().catch(async (e) => { console.error(e); try { await mongoose.disconnect(); } catch (_) { /* */ } process.exit(1); });
