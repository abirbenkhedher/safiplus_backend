/* Test — Prix promotionnel programmé (retour automatique au prix normal). Base ISOLÉE.
 * npm run test:promotions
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
const erreur = async (fn) => { try { await fn(); return null; } catch (e) { return e; } };

(async () => {
  await initReplicaSet();
  await mongoose.connect(URI);
  await mongoose.connection.dropDatabase();
  ['TypeArticle', 'Marque', 'Modele', 'Qualite', 'Categorie', 'Boutique', 'Client'].forEach((m) => req(`src/models/${m}`));
  const Stock = req('src/models/Stock');
  const Promotion = req('src/models/Promotion');
  const promos = req('src/services/promotionService');
  const { buildLignes } = req('src/services/venteService');
  const { getParametres } = req('src/services/atelierService');
  const { jourKey } = req('src/utils/appError');
  const oid = () => new mongoose.Types.ObjectId();
  const org = oid(); const A = oid(); const B = oid(); const user = { _id: oid() };
  const db = mongoose.connection.db;
  await db.collection('boutiques').insertMany([{ _id: A, organisation: org, nom: 'Centre' }, { _id: B, organisation: org, nom: 'Lycée' }]);
  const ctxA = { organisation: org, boutiques: [A], boutique: A, allowed: [A, B] };
  const large = { ...ctxA, boutiques: [A, B] };
  const cat = oid(); const type = oid();
  const fiche = (boutique, extra) => ({
    organisation: org, boutique, categorie: cat, typeArticle: type, unite: 'pièce', tauxTVA: 19, tvaSource: 'article',
    usage: 'vente', quantite: 10, createdBy: user._id, ...extra,
  });
  const [chA, chB, ec] = await runWithTenant(large, async () => Stock.create([
    fiche(A, { designation: 'Chargeur 45 W', reference: '1200', prixVente: 35, cmp: 18.5 }),
    fiche(B, { designation: 'Chargeur 45 W', reference: '1200', prixVente: 36, cmp: 18.5 }),
    fiche(A, { designation: 'Écouteurs', reference: '1300', prixVente: 50, cmp: 20 }),
  ]));
  const jour = (n) => jourKey(new Date(Date.now() + n * 86400000));
  const enA = (fn) => runWithTenant(ctxA, async () => fn());

  // --- Création (même référence dans les 2 boutiques)
  const r = await enA(() => promos.creer({ libelle: 'Soldes', dateDebut: jour(0), dateFin: jour(10), articles: [{ stock: chA._id, typePromo: 'prix', valeurPromo: 25 }], boutiques: [String(A), String(B)] }, user));
  check('Promotion créée dans les 2 boutiques (même référence)', r.crees === 2, r);
  const pB = await runWithTenant(large, async () => Promotion.findOne({ stock: chB._id }).lean());
  check('Lycée : promotion sur sa propre fiche', !!pB && pB.dateFin === jour(10), pB);
  const fA = await runWithTenant(large, async () => Stock.findById(chA._id).lean());
  check('Le prix de vente normal n\'est pas modifié (35)', fA.prixVente === 35, fA.prixVente);

  // --- Règles
  const e1 = await erreur(() => enA(() => promos.creer({ dateDebut: jour(5), dateFin: jour(20), articles: [{ stock: chA._id, valeurPromo: 20 }] }, user)));
  check('Deux promotions sur les mêmes dates : refusé', e1?.code === 'PROMO_CHEVAUCHEMENT', e1?.message);
  const e2 = await erreur(() => enA(() => promos.creer({ dateDebut: jour(0), dateFin: jour(3), articles: [{ stock: ec._id, valeurPromo: 50 }] }, user)));
  check('Prix promo pas plus bas que le prix normal : refusé', e2 && /plus bas/.test(e2.message), e2?.message);
  const e3 = await erreur(() => enA(() => promos.creer({ dateDebut: jour(0), dateFin: jour(3), articles: [{ stock: ec._id, valeurPromo: 20 }] }, user)));
  check('Prix sous le coût d\'achat : confirmation demandée', e3?.code === 'PROMO_SOUS_COUT', e3?.message);
  const e4 = await erreur(() => enA(() => promos.creer({ dateDebut: jour(-5), dateFin: jour(-1), articles: [{ stock: ec._id, valeurPromo: 40 }] }, user)));
  check('Date de fin passée : refusé', e4 && /passée/.test(e4.message), e4?.message);
  const e5 = await erreur(() => enA(() => promos.creer({ dateDebut: jour(4), dateFin: jour(2), articles: [{ stock: ec._id, valeurPromo: 40 }] }, user)));
  check('Fin avant début : refusé', e5 && /après/.test(e5.message), e5?.message);

  // --- Prix proposé à la vente : pendant / après
  const [art] = await enA(() => promos.enrichir([fA]));
  check('Liste d\'articles : promo 25 (normal 35)', art.promo?.prix === 25 && art.promo?.prixNormal === 35, art.promo);
  const apres = await enA(() => promos.enCours([chA._id], new Date(Date.now() + 11 * 86400000)));
  check('Après la date de fin : plus de promotion (prix normal revient seul)', apres.size === 0, [...apres.keys()]);

  const params = await enA(() => getParametres(A));
  const lignes = (raw, date) => enA(() => buildLignes(raw, { boutique: A, client: null, params, type: 'TICKET', date }));
  const [l1] = await lignes([{ type: 'article', stock: chA._id, quantite: 1 }], new Date());
  check('Vente pendant la promo : prix 25, promotion notée, prix normal 35', l1.prixUnitaire === 25 && String(l1.promotion) === String((await enA(() => Promotion.findOne({ stock: chA._id }).lean()))._id) && l1.prixNormal === 35, l1);
  const [l2] = await lignes([{ type: 'article', stock: chA._id, quantite: 1 }], new Date(Date.now() + 11 * 86400000));
  check('Vente après la promo : prix normal 35, pas de promotion', l2.prixUnitaire === 35 && !l2.promotion, l2);
  const [l3] = await lignes([{ type: 'article', stock: chA._id, quantite: 1, prixUnitaire: 30 }], new Date());
  check('Prix changé à la main : pas compté comme promo', l3.prixUnitaire === 30 && !l3.promotion, l3);
  const [l4] = await lignes([{ type: 'article', stock: chA._id, quantite: 1, prixUnitaire: 25, promotion: l1.promotion, prixNormal: 35 }], new Date(Date.now() + 30 * 86400000));
  check('Document modifié après la fin : le prix de la date de la vente reste (25, promo gardée)', l4.prixUnitaire === 25 && String(l4.promotion) === String(l1.promotion), l4);
  const [l5] = await enA(() => buildLignes([{ type: 'article', stock: chA._id, quantite: 1 }], { boutique: A, client: null, params, type: 'AVOIR' }));
  check('Avoir : jamais de prix promo automatique', l5.prixUnitaire === 35 && !l5.promotion, l5);

  // --- Remise en %
  await enA(() => promos.creer({ dateDebut: jour(0), dateFin: jour(2), articles: [{ stock: ec._id, typePromo: 'remise', valeurPromo: 10 }] }, user));
  const [l6] = await lignes([{ type: 'article', stock: ec._id, quantite: 2 }], new Date());
  check('Remise 10 % : 45 au lieu de 50', l6.prixUnitaire === 45 && !!l6.promotion && l6.prixNormal === 50, l6);

  // --- Liste et arrêt
  const enCoursListe = await enA(() => promos.lister({ etat: 'en_cours' }));
  check('Liste « en cours » de la boutique : 2 promotions (Centre seulement)', enCoursListe.length === 2 && enCoursListe.every((p) => p.etat === 'en_cours'), enCoursListe.map((p) => p.designation));
  const pA = enCoursListe.find((p) => String(p.stock) === String(chA._id));
  check('Liste : prix normal 35 et prix promo 25', pA?.prixNormal === 35 && pA?.prixPromo === 25, pA);
  const s1 = await enA(() => promos.arreter(pA._id, user));
  check('Arrêter une promotion en cours : arrêtée (gardée dans l\'historique)', !s1.supprimee && !!s1.promotion.arreteeLe, s1);
  const apresArret = await enA(() => promos.enCours([chA._id]));
  check('Après l\'arrêt : prix normal tout de suite', apresArret.size === 0);
  const termines = await enA(() => promos.lister({ etat: 'terminee' }));
  check('Promotion arrêtée dans « terminées »', termines.some((p) => String(p._id) === String(pA._id) && p.etat === 'arretee'), termines.map((p) => p.etat));
  const futur = await enA(() => promos.creer({ dateDebut: jour(20), dateFin: jour(25), articles: [{ stock: chA._id, valeurPromo: 30 }] }, user));
  check('Nouvelle promotion programmée à l\'avance (après l\'arrêt)', futur.crees === 1, futur);
  const fut = (await enA(() => promos.lister({ etat: 'a_venir' })))[0];
  check('Liste « à venir »', fut?.etat === 'a_venir', fut);
  const s2 = await enA(() => promos.arreter(fut._id, user));
  check('Arrêter une promotion pas encore commencée : supprimée', s2.supprimee === true, s2);

  // ============ PRIX DE GROS (client revendeur) ============
  const revendeur = oid(); const particulier = oid();
  await db.collection('clients').insertMany([
    { _id: revendeur, organisation: org, nom: 'Revendeur Sfax', revendeur: true },
    { _id: particulier, organisation: org, nom: 'Particulier', revendeur: false },
  ]);
  await runWithTenant(large, async () => {
    await Stock.updateOne({ _id: chA._id }, { prixGros: 28 });
    await Stock.updateOne({ _id: ec._id }, { prixGros: 47 });
  });
  const cable = await enA(() => Stock.create(fiche(A, { designation: 'Câble USB-C', reference: '1400', prixVente: 10 })));
  const pour = (client, raw, t = 'TICKET') => enA(() => buildLignes(raw, { boutique: A, client, params, type: t }));
  const [g1] = await pour(revendeur, [{ type: 'article', stock: chA._id, quantite: 3 }]);
  check('Revendeur : prix de gros 28 (normal 35), ligne marquée « gros »', g1.prixUnitaire === 28 && g1.tarifGros === true && g1.prixNormal === 35 && !g1.promotion, g1);
  const [g2] = await pour(particulier, [{ type: 'article', stock: chA._id, quantite: 1 }]);
  check('Particulier : prix normal 35', g2.prixUnitaire === 35 && !g2.tarifGros, g2);
  const [g3] = await pour(revendeur, [{ type: 'article', stock: ec._id, quantite: 1 }]);
  check('Revendeur + promo : le plus bas (promo 45 < gros 47)', g3.prixUnitaire === 45 && !!g3.promotion && !g3.tarifGros, g3);
  const [g4] = await pour(revendeur, [{ type: 'article', stock: cable._id, quantite: 1 }]);
  check('Article sans prix de gros : prix normal même pour un revendeur', g4.prixUnitaire === 10 && !g4.tarifGros, g4);
  const [g5] = await pour(revendeur, [{ type: 'article', stock: chA._id, quantite: 1, prixUnitaire: 30 }]);
  check('Prix changé à la main : pas compté en gros', g5.prixUnitaire === 30 && !g5.tarifGros, g5);
  const [g6] = await pour(revendeur, [{ type: 'article', stock: chA._id, quantite: 1 }], 'AVOIR');
  check('Avoir : jamais de prix de gros automatique', g6.prixUnitaire === 35 && !g6.tarifGros, g6);
  const [g7] = await pour(revendeur, [{ type: 'article', stock: chA._id, quantite: 1, prixUnitaire: 28, tarifGros: true, prixNormal: 34 }], 'FACTURE');
  check('Document modifié plus tard : prix normal d\'origine gardé', g7.tarifGros === true && g7.prixNormal === 34, g7);

  await mongoose.disconnect();
  const ko = results.filter((x) => !x.ok).length;
  console.log(`\n${results.length - ko}/${results.length} vérifications OK`);
  process.exit(ko ? 1 : 0);
})().catch(async (e) => { console.error(e); try { await mongoose.disconnect(); } catch (_) { /* */ } process.exit(1); });
