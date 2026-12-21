/* Test E2E gestion commerciale — base ISOLÉE (jamais la base configurée). */
const path = require('path');
const { spawn } = require('child_process');
const BACK = path.join(__dirname, '..');
const req = (p) => require(path.join(BACK, p));
const mongoose = req('node_modules/mongoose');
const { runAsSystem } = req('src/config/tenantContext');

// ⚠️ Ce script SUPPRIME la base indiquée : uniquement une base de test dédiée.
// TEST_MONGODB_URI="mongodb://127.0.0.1:27999/safiteck_test_ventes?replicaSet=rs0" npm run test:ventes
const URI = process.env.TEST_MONGODB_URI || '';
const dbName = (URI.split('/')[3] || '').split('?')[0];
if (!URI.startsWith('mongodb://') || !/test/i.test(dbName)) {
  console.error('Refus : TEST_MONGODB_URI doit pointer vers une base dont le nom contient "test".');
  process.exit(2);
}
const RS_HOST = new URL(URI.replace('mongodb://', 'http://')).host;
const PORT = 5998;
const BASE = `http://127.0.0.1:${PORT}/api`;

const results = [];
const check = (name, cond, info) => {
  results.push({ name, ok: !!cond });
  console.log(`${cond ? '✅' : '❌'} ${name}${cond ? '' : ' → ' + JSON.stringify(info)}`);
};
const api = async (method, url, { token, boutique, body, key } = {}) => {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (boutique) headers['X-Boutique-Id'] = String(boutique);
  if (key) headers['Idempotency-Key'] = key;
  const r = await fetch(BASE + url, { method, headers, body: body ? JSON.stringify(body) : undefined });
  const ct = r.headers.get('content-type') || '';
  return { status: r.status, body: ct.includes('json') ? await r.json() : null, headers: r.headers };
};
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

async function initReplicaSet() {
  const c = await mongoose.createConnection(`mongodb://${RS_HOST}/admin?directConnection=true`).asPromise();
  try { await c.db.admin().command({ replSetInitiate: { _id: 'rs0', members: [{ _id: 0, host: RS_HOST }] } }); } catch (e) { if (!/already initialized/.test(e.message)) throw e; }
  for (let i = 0; i < 60; i++) {
    const h = await c.db.admin().command({ hello: 1 });
    if (h.isWritablePrimary) break;
    await wait(500);
  }
  await c.close();
}

async function seed() {
  await mongoose.connect(URI);
  await mongoose.connection.dropDatabase();
  const M = (n) => req(`src/models/${n}`);
  const [Organisation, Boutique, User, Famille, Categorie, Objet, Marque, TypeArticle, Status, Client, Reparation] =
    ['Organisation', 'Boutique', 'User', 'Famille', 'Categorie', 'Objet', 'Marque', 'TypeArticle', 'Status', 'Client', 'Reparation'].map(M);
  return runAsSystem(async () => {
    const org = await Organisation.create({ nom: 'Org Test' });
    const org2 = await Organisation.create({ nom: 'Org Autre' });
    const A = await Boutique.create({ organisation: org._id, nom: 'Atelier A', code: 'TSTA' });
    const B = await Boutique.create({ organisation: org._id, nom: 'Atelier B', code: 'TSTB' });
    await Boutique.create({ organisation: org2._id, nom: 'Atelier C', code: 'TSTC' });
    const mk = (u) => User.create({ password: 'secret123', firstName: u.username, lastName: 'T', ...u });
    const owner = await mk({ username: 'owner_v', role: 'ADMIN', isOwner: true, organisation: org._id });
    await mk({ username: 'rep_v', role: 'REPARATEUR', organisation: org._id, boutiques: [A._id] });
    await mk({ username: 'vend_v', role: 'COMMERCIAL', organisation: org._id, boutiques: [A._id], permissions: ['ventes', 'reglements'] });
    await mk({ username: 'other_v', role: 'ADMIN', isOwner: true, organisation: org2._id });
    await mk({ username: 'caisse_v', role: 'COMMERCIAL', organisation: org._id, boutiques: [A._id], permissions: ['comptoir'] });
    // Vendeur qui consulte le stock des autres boutiques (sans y avoir accès)
    await mk({ username: 'dispo_v', role: 'COMMERCIAL', organisation: org._id, boutiques: [A._id], permissions: ['comptoir', 'voir_stock_boutiques'] });
    // Magasinier : stock seulement (analyses sans coûts ni marges)
    await mk({ username: 'mag_v', role: 'COMMERCIAL', organisation: org._id, boutiques: [A._id], permissions: ['stock'] });
    const fam = await Famille.create({ organisation: org._id, nom: 'Téléphonie' });
    const cat = await Categorie.create({ organisation: org._id, nom: 'Smartphone', famille: fam._id });
    const obj = await Objet.create({ organisation: org._id, nom: 'Téléphone' });
    const mar = await Marque.create({ organisation: org._id, nom: 'MarqueX', objet: obj._id });
    const ta = await TypeArticle.create({ organisation: org._id, nom: 'Coque', tauxTVA: 19 }); // §2.8 taux de la catégorie
    const stSortie = await Status.create({ organisation: org._id, label: 'Sortie réparée' });
    const cli = await Client.create({ organisation: org._id, boutique: A._id, nom: 'Client Pro', phone: '20000001', matriculeFiscal: '1234567/A/M/000' });
    const cli2 = await Client.create({ organisation: org._id, boutique: A._id, nom: 'Client Deux', phone: '20000002' });
    const mkRep = (extra) => Reparation.create({
      organisation: org._id, boutique: A._id, client: cli._id, categorie: cat._id, objet: obj._id, marque: mar._id,
      panneType: ['Ecran'], status: stSortie._id, createdBy: owner._id, prix: 300, acompte: 100, ...extra,
    });
    const r1 = await mkRep({});
    const r2 = await mkRep({ client: cli2._id, prix: 80, acompte: 0 });
    const ta2 = await TypeArticle.create({ organisation: org._id, nom: 'Câble', tauxTVA: 19 }); // §2.8 taux de la catégorie
    // Création de réparations supplémentaires plus tard dans la suite (mode retard)
    const mkRepRetard = (statusId, joursAvant) => runAsSystem(async () => mkRep({
      status: statusId, dateReception: new Date(Date.now() - joursAvant * 24 * 3600 * 1000),
    }));
    return { org, A, B, cat, mar, ta, ta2, cli, cli2, r1, r2, mkRepRetard };
  });
}

async function main() {
  await initReplicaSet();
  const S = await seed();
  const Reparation = req('src/models/Reparation');
  const getRep = (id) => runAsSystem(async () => Reparation.findById(id).lean().exec());

  const server = spawn(process.execPath, ['server.js'], {
    cwd: BACK, env: { ...process.env, MONGODB_URI: URI, PORT: String(PORT), NODE_ENV: 'test' }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let serverErr = '';
  server.stderr.on('data', (d) => { serverErr += d; });
  server.stdout.on('data', (d) => { serverErr += d; });
  global.__serverErr = () => serverErr;
  try {
    for (let i = 0; i < 60; i++) { try { await fetch(BASE + '/auth/login', { method: 'POST' }); break; } catch { await wait(500); } }
    const login = async (u) => {
      const b = (await api('POST', '/auth/login', { body: { username: u, password: 'secret123' } })).body;
      return b.accessToken || b.token || b.data?.accessToken;
    };
    const T = await login('owner_v');
    const tRep = await login('rep_v');
    const tVend = await login('vend_v');
    const tOther = await login('other_v');
    check('Logins', T && tRep && tVend && tOther);
    const A = String(S.A._id); const B = String(S.B._id);
    const o = (extra = {}) => ({ token: T, boutique: A, ...extra });
    const year = new Date().getFullYear();

    // ---------- Mode simple (défaut) : boutique neuve, sans BC / BL ----------
    let mc = await api('GET', '/ventes/parametres', o());
    check('Mode simple par défaut (boutique sans BC / BL)', mc.status === 200 && mc.body.data.commerce.modeComplet === false, mc.body);

    // ---------- Raccourcis clavier (Paramètres > Raccourcis clavier) ----------
    {
      const rc = mc.body.data.raccourcis;
      check('Raccourcis par défaut : F1 enregistrer, F2 valider (documents), F2 encaisser (comptoir)',
        rc?.document?.enregistrer === 'F1' && rc?.document?.valider === 'F2' && rc?.comptoir?.encaisser === 'F2', rc);
      check('Raccourcis par défaut : achats (F2 valider, F4 fournisseur) et nouvelle pièce (F2 enregistrer + nouvelle)',
        rc?.achat?.valider === 'F2' && rc?.achat?.fournisseur === 'F4' && rc?.piece?.enregistrerNouveau === 'F2', rc);
      let x = await api('PUT', '/atelier/parametres', o({ body: { raccourcis: { document: { enregistrer: 'F5' } } } }));
      check('Raccourci F5 (recharge la page) refusé (400)', x.status === 400, x.body);
      x = await api('PUT', '/atelier/parametres', o({ body: { raccourcis: { document: { enregistrer: 'F2' } } } }));
      check('Touche déjà utilisée par une autre action refusée (400)', x.status === 400, x.body);
      x = await api('PUT', '/atelier/parametres', o({ body: { raccourcis: { document: { ligneLibre: 'A' } } } }));
      check('Lettre seule refusée (gênerait la saisie)', x.status === 400, x.body);
      x = await api('PUT', '/atelier/parametres', o({ body: { raccourcis: { document: { enregistrer: 'F8', ligneLibre: 'Alt+L' }, comptoir: { reimprimer: '' } } } }));
      check('Raccourcis modifiés enregistrés', x.status === 200, x.body);
      const apres = (await api('GET', '/ventes/parametres', o())).body.data.raccourcis;
      check('Raccourcis lus par la vente : modifiés + défauts + désactivé',
        apres.document.enregistrer === 'F8' && apres.document.ligneLibre === 'Alt+L' && apres.document.valider === 'F2' && apres.comptoir.reimprimer === '' && apres.comptoir.encaisser === 'F2', apres);
      const atelier = (await api('GET', '/atelier/parametres', o())).body.data.raccourcis;
      check('Raccourcis renvoyés à l\'écran des paramètres', atelier?.document?.enregistrer === 'F8', atelier);
      await api('PUT', '/atelier/parametres', o({ body: { raccourcis: {} } })); // retour aux valeurs par défaut
      const reset = (await api('GET', '/ventes/parametres', o())).body.data.raccourcis;
      check('Raccourcis remis par défaut', reset.document.enregistrer === 'F1' && reset.comptoir.reimprimer === 'F9', reset);
    }

    // ---------- Paramètres + stock ----------
    let r = await api('PUT', '/atelier/parametres', o({ body: {
      modeStock: 'detaille', confirmationModeStock: true, prixTTC: true, tauxTVA: 19,
      commerce: { raisonSociale: 'Atelier A SARL', matriculeFiscal: '0000000/X', timbreFiscal: 1, validiteDevisJours: 10 },
    } }));
    check('Paramètres commerce enregistrés', r.status === 200 && r.body.data?.commerce?.raisonSociale === 'Atelier A SARL', r.body);
    r = await api('POST', '/stock', o({ body: { categorie: S.cat._id, typeArticle: S.ta._id, marque: S.mar._id, quantite: 0, prixIndicatif: 100, code: 'coq1', usage: 'vente' } }));
    const coque = r.body.data?._id;
    check('Article créé comme « produit de vente »', r.body.data?.usage === 'vente', r.body);

    // ---------- Usage des articles : pièce de réparation / produit de vente ----------
    r = await api('POST', '/stock', o({ body: { categorie: S.cat._id, typeArticle: S.ta._id, quantite: 3, prixIndicatif: 80, code: 'ECR1' } }));
    const piece = r.body.data?._id;
    check('Article sans usage = pièce de réparation (défaut)', r.body.data?.usage === 'reparation', r.body);
    r = await api('GET', '/stock?usage=vente', o());
    const vendables = (r.body.data || []).map((x) => String(x._id));
    check('Liste « vente » : produit présent, pièce absente', vendables.includes(String(coque)) && !vendables.includes(String(piece)), vendables);
    r = await api('GET', '/stock?usage=reparation', o());
    const pieces = (r.body.data || []).map((x) => String(x._id));
    check('Liste « réparation » : pièce présente, produit absent', pieces.includes(String(piece)) && !pieces.includes(String(coque)), pieces);
    r = await api('POST', '/stock/consommer', o({ body: { reparationId: S.r2._id, stockId: coque, quantite: 1 } }));
    check('Produit de vente refusé dans une réparation', r.status === 400 && r.body.code === 'USAGE_ARTICLE', r.body);
    r = await api('POST', '/ventes', o({ body: { type: 'DEVIS', client: S.cli._id, lignes: [{ stock: piece, quantite: 1 }] } }));
    check('Pièce de réparation refusée dans un document de vente', r.status === 400 && r.body.code === 'USAGE_ARTICLE', r.body);
    r = await api('GET', '/ventes/comptoir/articles?search=ecr1', o());
    check('Comptoir : la pièce n\'est pas proposée', r.status === 200 && (r.body.data || []).length === 0, r.body);
    r = await api('PUT', `/stock/${piece}`, o({ body: { usage: 'mixte' } }));
    r = await api('GET', '/ventes/comptoir/articles?search=ecr1', o());
    check('Usage « les deux » : proposée au comptoir', (r.body.data || []).length === 1, r.body);
    r = await api('GET', '/stock/referentiels', o());
    check('Référentiels : familles + famille des catégories', Array.isArray(r.body.data?.familles) && r.body.data.categories.some((x) => x.famille), r.body.data?.categories);

    // ---- Lot 1 : prix de vente ≠ prix de réparation, TVA par produit figée ----
    r = await api('GET', '/stock?usage=mixte', o());
    let lp = (r.body.data || []).find((x) => String(x._id) === String(piece));
    check('Produit sans TVA saisie → TVA de sa catégorie (19 %), suit sa catégorie', lp?.tauxTVA === 19 && lp.tvaSource === 'categorie', lp && { t: lp.tauxTVA, s: lp.tvaSource });
    check('Ancien article : prixVente vide (repli sur le prix unique)', lp?.prixVente === null || lp?.prixVente === undefined, lp?.prixVente);
    r = await api('GET', '/ventes/comptoir/articles?search=ecr1', o());
    check('Comptoir : sans prix de vente → prix unique d\'avant (80)', r.body.data?.[0]?.prix === 80, r.body.data);
    r = await api('PUT', `/stock/${piece}`, o({ body: { prixVente: 120 } }));
    check('Prix de vente 120 enregistré, prix réparation inchangé (80)', r.status === 200 && r.body.data.prixVente === 120 && r.body.data.prixIndicatif === 80, r.body.data);
    r = await api('GET', '/ventes/comptoir/articles?search=ecr1', o());
    check('Comptoir : utilise le prix de VENTE (120), pas celui de réparation', r.body.data?.[0]?.prix === 120, r.body.data);
    r = await api('PUT', `/stock/${piece}`, o({ body: { tauxTVA: 7 } }));
    check('Sans mouvement : TVA modifiable (19 → 7)', r.status === 200 && r.body.data.tauxTVA === 7, r.body);
    await api('POST', `/stock/${piece}/increment`, o({ body: { delta: 1 } }));
    await api('POST', `/stock/${piece}/increment`, o({ body: { delta: -1 } }));
    r = await api('PUT', `/stock/${piece}`, { token: tRep, boutique: A, body: { tauxTVA: 19 } });
    check('Après un mouvement : TVA figée pour un réparateur (409 TVA_FIGEE)', r.status === 409 && r.body.code === 'TVA_FIGEE', r.body);
    // ✅ ADMIN (« modifier tous les champs ») : TVA modifiable même figée, changement historisé
    r = await api('PUT', `/stock/${piece}`, o({ body: { tauxTVA: 19 } }));
    check('Admin : TVA figée modifiable quand même (19)', r.status === 200 && r.body.data.tauxTVA === 19, r.body);
    r = await api('PUT', `/stock/${piece}`, o({ body: { tauxTVA: 7 } }));
    r = await api('PUT', `/stock/${piece}`, o({ body: { tauxTVA: 7, prixVente: 125 } }));
    check('Même TVA renvoyée : pas de blocage (autres champs modifiés)', r.status === 200 && r.body.data.prixVente === 125, r.body);
    r = await api('GET', '/stock?usage=mixte', o());
    lp = (r.body.data || []).find((x) => String(x._id) === String(piece));
    check('Liste : indicateur tvaVerrouillee', lp?.tvaVerrouillee === true, lp);
    // ---- Lot 2 : bouton « + » = entrée en stock avec CMUP ----
    r = await api('POST', `/stock/${piece}/entree`, o({ body: { quantite: 0, coutUnitaireHT: 10 } }));
    check('Entrée : quantité 0 refusée (400)', r.status === 400, r.body);
    r = await api('POST', `/stock/${piece}/entree`, o({ body: { quantite: 2 } }));
    check('Entrée : prix d\'achat obligatoire (400)', r.status === 400, r.body);
    r = await api('POST', `/stock/${piece}/entree`, o({ body: { quantite: 2, coutUnitaireHT: 50 } }));
    check('Entrée sans CMP connu : +2 → stock 5, CMP = 50, dernier achat 50',
      r.status === 200 && r.body.data.quantite === 5 && r.body.data.cmp === 50 && r.body.data.dernierCoutAchat === 50, r.body);
    r = await api('POST', `/stock/${piece}/entree`, o({ body: { quantite: 5, coutUnitaireHT: 64, motif: 'Fournisseur X' } }));
    check('Entrée +5 à 64 : CMUP (5×50 + 5×64)/10 = 57, dernier achat 64, TVA inchangée (7)',
      r.status === 200 && r.body.data.quantite === 10 && r.body.data.cmp === 57 && r.body.data.dernierCoutAchat === 64 && r.body.data.tauxTVA === 7 && r.body.cmpAvant === 50, r.body);
    r = await api('GET', `/stock/${piece}/mouvements`, o());
    const mvE = (r.body.data || []).find((m) => m.motif === 'Fournisseur X');
    check('Entrée tracée en mouvement ENTREE_ACHAT (coût 64)', mvE?.type === 'ENTREE_ACHAT' && mvE.coutUnitaire === 64 && mvE.quantite === 5, r.body.data?.[0]);
    r = await api('POST', `/stock/${piece}/entree`, { token: tVend, boutique: A, body: { quantite: 1, coutUnitaireHT: 10 } });
    check('Entrée en stock sans permission stock → 403', r.status === 403, r.status);

    // ---- Modifier tous les champs (ADMIN / permission stock_modifier_tout), référence ----
    {
      r = await api('PUT', `/stock/${piece}`, o({ body: { reference: 'REF-ECRAN-01', code: 'ECR1' } }));
      check('Référence enregistrée, distincte du code-barres', r.status === 200 && r.body.data.reference === 'REF-ECRAN-01' && r.body.data.code === 'ECR1', r.body.data);
      r = await api('GET', '/ventes/comptoir/articles?search=ref-ecran-01', o());
      check('Comptoir : article trouvé par sa référence', (r.body.data || []).length === 1 && r.body.data[0].reference === 'REF-ECRAN-01', r.body.data);
      r = await api('GET', '/stock?search=REF-ECRAN', o());
      check('Liste du stock : recherche par référence', (r.body.data || []).some((x) => String(x._id) === String(piece)), r.body.data?.length);
      // Réparateur sans la permission : classement et CMP ignorés
      r = await api('PUT', `/stock/${piece}`, { token: tRep, boutique: A, body: { typeArticle: S.ta2._id, cmp: 1 } });
      check('Sans permission : type et CMP non modifiés', r.status === 200 && String(r.body.data.typeArticle?._id || r.body.data.typeArticle) === String(S.ta._id) && r.body.data.cmp !== 1, r.body.data);
      r = await api('PUT', `/stock/${piece}`, o({ body: { typeArticle: S.ta2._id, cmp: 55 } }));
      check('Admin : type d\'article et CMP modifiés', r.status === 200 && String(r.body.data.typeArticle?._id || r.body.data.typeArticle) === String(S.ta2._id) && r.body.data.cmp === 55, r.body.data);
      r = await api('PUT', `/stock/${piece}`, o({ body: { typeArticle: '' } }));
      check('Admin : type d\'article obligatoire (400)', r.status === 400, r.body);
      r = await api('PUT', `/stock/${piece}`, o({ body: { typeArticle: S.ta._id, cmp: 57 } })); // état d'avant
      check('Admin : retour à l\'état d\'avant', r.status === 200 && r.body.data.cmp === 57, r.body.data);
      // Dépense : désignation (« c'est quoi cette dépense »)
      r = await api('POST', '/depenses', o({ body: { type: 'DIVERSE', categorieDiverse: 'Autre', montant: 12, factureNumero: 'F-77', designation: 'Réparation climatiseur' } }));
      check('Dépense : désignation enregistrée', r.status === 201 && r.body.data?.designation === 'Réparation climatiseur', r.body);
      r = await api('GET', '/depenses?search=climatiseur', o());
      const lDep = r.body.data || r.body.depenses || [];
      check('Dépenses : recherche par désignation', lDep.some((d) => d.designation === 'Réparation climatiseur'), r.body);
    }

    r = await api('PUT', '/atelier/parametres', o({ body: { tauxTVAAutorises: '19, 7' } }));
    check('Taux proposés : ordre de saisie gardé (19, 7), le 1er = TVA par défaut',
      r.status === 200 && JSON.stringify(r.body.data?.tauxTVAAutorises) === '[19,7]' && r.body.data?.tauxTVA === 19, r.body.data);
    r = await api('PUT', '/atelier/parametres', o({ body: { tauxTVAAutorises: '7, 19' } }));
    check('Taux proposés « 7, 19 » : TVA par défaut = 7', r.status === 200 && r.body.data?.tauxTVA === 7, r.body.data);
    r = await api('PUT', '/atelier/parametres', o({ body: { tauxTVAAutorises: '19, 7' } })); // défaut 19 pour la suite
    r = await api('POST', '/stock', o({ body: { categorie: S.cat._id, typeArticle: S.ta2._id, quantite: 5, prixIndicatif: 30, code: 'CABLE1', usage: 'vente', tauxTVA: 7, coutUnitaire: 20 } }));
    const cable = r.body.data?._id;
    check('Produit : TVA 7 %, coût d\'achat 20 → CMP et dernier coût 20', r.body.data?.tauxTVA === 7 && r.body.data.cmp === 20 && r.body.data.dernierCoutAchat === 20, r.body.data);
    r = await api('POST', '/ventes', o({ body: { type: 'DEVIS', client: S.cli._id, lignes: [{ stock: cable, quantite: 1 }] } }));
    check('Ligne sans TVA précisée : TVA de l\'article (7 %)', r.body.data?.lignes?.[0]?.tauxTVA === 7, r.body.data?.lignes);
    await api('DELETE', `/ventes/${r.body.data?._id}`, o());
    const ach = await api('POST', '/depenses', o({ body: { type: 'ACHAT', lignes: [{ stock: coque, quantite: 10, prixUnitaire: 40 }] } }));
    await api('POST', `/depenses/${ach.body.data._id}/validate`, o());
    const Stock = req('src/models/Stock');
    const qte = () => runAsSystem(async () => Stock.findById(coque).lean().exec());
    check('Stock initial 10 (CMP 40)', (await qte())?.quantite === 10, await qte());

    // ---------- Permissions / isolation ----------
    r = await api('GET', '/ventes', { token: tRep, boutique: A });
    check('Réparateur sans permission ventes → 403', r.status === 403, r.status);

    // ---------- Devis ----------
    r = await api('POST', '/ventes', o({ body: { type: 'DEVIS', client: S.cli._id, lignes: [
      { stock: coque, quantite: 2 }, { designation: 'Main d\'oeuvre', quantite: 1, prixUnitaire: 50 },
    ] } }));
    const devis = r.body.data;
    check('Devis brouillon : TTC 250, sans timbre, sans numéro', r.status === 201 && devis.netAPayer === 250 && devis.timbreFiscal === 0 && !devis.numero, r.body);
    check('Devis : HT = 250/1.19 ≈ 210.084, TVA 39.916', devis.totalHT === 210.084 && devis.totalTVA === 39.916, devis);
    check('Devis : date de validité = +10 jours', !!devis.dateValidite, devis.dateValidite);
    r = await api('POST', `/ventes/${devis._id}/valider`, o({ key: 'v-devis' }));
    check(`Devis validé → DV-${year}-0001`, r.status === 200 && r.body.data.numero === `DV-${year}-0001`, r.body);
    const rep = await api('POST', `/ventes/${devis._id}/valider`, o({ key: 'v-devis' }));
    check('Idempotence validation (rejeu)', rep.headers.get('idempotent-replay') === 'true', rep.status);
    r = await api('PUT', `/ventes/${devis._id}`, o({ body: { observation: 'x' } }));
    check('Devis validé non modifiable (409)', r.status === 409, r.body);
    check('Stock inchangé par un devis', (await qte()).quantite === 10);
    r = await api('POST', `/ventes/${devis._id}/statut`, o({ body: { statut: 'accepte' } }));
    check('Devis accepté', r.body.data?.statut === 'accepte', r.body);

    // ---------- Devis → BL → Facture ----------
    r = await api('POST', `/ventes/${devis._id}/transformer`, o({ body: { type: 'BL' } }));
    const bl = r.body.data;
    check('Devis → BL brouillon', r.status === 201 && bl.type === 'BL' && bl.prixSaisis === 'TTC', r.body);
    r = await api('POST', `/ventes/${devis._id}/transformer`, o({ body: { type: 'FACTURE' } }));
    check('Deuxième transformation du même devis refusée (409)', r.status === 409, r.body);
    r = await api('POST', `/ventes/${bl._id}/valider`, o());
    check(`BL validé → BL-${year}-0001, stock 10 → 8`, r.body.data?.numero === `BL-${year}-0001` && (await qte()).quantite === 8, r.body);
    r = await api('GET', `/ventes/${devis._id}`, o());
    check('Devis marqué « transformé »', r.body.data.statut === 'transforme', r.body.data.statut);
    r = await api('POST', `/ventes/${bl._id}/transformer`, o({ body: { type: 'FACTURE' } }));
    const fa1 = r.body.data;
    check('BL → facture brouillon (lignes « stock déjà sorti »)', fa1?.lignes?.[0]?.stockSorti === true, r.body);
    r = await api('POST', `/ventes/${fa1._id}/valider`, o());
    const fa1v = r.body.data;
    check(`Facture FA-${year}-0001 : net 251 (timbre 1), stock reste 8`, fa1v?.numero === `FA-${year}-0001` && fa1v.netAPayer === 251 && (await qte()).quantite === 8, r.body);
    check('Snapshot client (matricule fiscal) figé', fa1v.clientSnapshot?.matriculeFiscal === '1234567/A/M/000', fa1v.clientSnapshot);
    r = await api('PUT', `/ventes/${fa1._id}`, o({ body: { observation: 'x' } }));
    check('Facture validée non modifiable (409)', r.status === 409, r.body);
    r = await api('POST', `/ventes/${fa1._id}/annuler`, o({ body: { motif: 'test' } }));
    check('Facture : annulation refusée (avoir obligatoire)', r.status === 409, r.body);

    // ---------- Facture directe (stock) + tentative de fraude ----------
    r = await api('POST', '/ventes', o({ body: { type: 'FACTURE', client: S.cli2._id, lignes: [
      { stock: coque, quantite: 1, stockSorti: true, origineDocument: bl._id, coutUnitaire: 0 },
    ] } }));
    const fa2 = r.body.data;
    check('Champs « stock déjà sorti » forgés ignorés', fa2?.lignes?.[0]?.stockSorti === false && fa2.lignes[0].coutUnitaire === null, r.body);
    r = await api('POST', `/ventes/${fa2._id}/valider`, o());
    check(`Facture directe FA-${year}-0002 : stock 8 → 7, coût figé 40`, r.body.data?.numero === `FA-${year}-0002` && (await qte()).quantite === 7 && r.body.data.lignes[0].coutUnitaire === 40, r.body);

    // ---------- Facture depuis réparation ----------
    r = await api('GET', `/ventes/a-facturer?client=${S.cli._id}`, o());
    check('Réparation proposée à la facturation', r.body.data?.reparations?.some((x) => String(x._id) === String(S.r1._id)), r.body);
    r = await api('POST', '/ventes/depuis', o({ body: { type: 'FACTURE', reparations: [S.r1._id] } }));
    const fa3 = r.body.data;
    check('Facture brouillon depuis réparation (300 TTC + timbre)', r.status === 201 && fa3.netAPayer === 301 && fa3.lignes[0].type === 'reparation', r.body);
    r = await api('POST', '/ventes/depuis', o({ body: { type: 'FACTURE', reparations: [S.r2._id], client: S.cli._id } }));
    check('Réparation d\'un autre client refusée', r.status === 400, r.body);
    r = await api('POST', `/ventes/${fa3._id}/valider`, o());
    check(`Facture réparation FA-${year}-0003`, r.body.data?.numero === `FA-${year}-0003`, r.body);
    r = await api('GET', `/ventes/${fa3._id}`, o());
    check('Acompte réparation (100) compté : reste 201', r.body.data.paiement?.regle === 100 && r.body.data.paiement.reste === 201, r.body.data.paiement);
    r = await api('POST', '/ventes/depuis', o({ body: { type: 'FACTURE', reparations: [S.r1._id] } }));
    check('Réparation déjà facturée refusée (409)', r.status === 409, r.body);
    r = await api('PUT', `/reparations/${S.r1._id}`, o({ body: { prix: 350 } }));
    check('Prix d\'une réparation facturée non modifiable (409)', r.status === 409, r.body);

    // ---------- Règlements ----------
    r = await api('POST', '/reglements', { token: tVend, boutique: A, key: 'reg-1', body: {
      client: S.cli._id, mode: 'ESPECES', montant: 201, affectations: [{ document: fa3._id, montant: 201 }],
    } });
    const reg1 = r.body.data;
    check(`Règlement RG-${year}-0001 (201) sur facture réparation`, r.status === 201 && reg1.numero === `RG-${year}-0001` && reg1.montantAffecte === 201, r.body);
    let rp = await getRep(S.r1._id);
    check('Report sur l\'acompte réparation : 300, payée, clôturée', rp.acompte === 300 && rp.paymentType === 'paid' && !!rp.dateCloture, rp);
    check('Part directe sur la facture = 1 (timbre)', reg1.affectations[0].direct === 1, reg1.affectations);
    r = await api('GET', `/ventes/${fa3._id}`, o());
    check('Facture réparation payée', r.body.data.paiement?.etat === 'paye', r.body.data.paiement);
    check('Commissions lot 1 : facture soldée → date de règlement complet (regleLe)', !!r.body.data.regleLe, r.body.data.regleLe);
    check('Commissions lot 1 : commercial par défaut = créateur de la facture', String(r.body.data.commercial?._id) === String(r.body.data.createdBy?._id), { c: r.body.data.commercial, by: r.body.data.createdBy });
    r = await api('POST', '/reglements', o({ body: { client: S.cli._id, mode: 'ESPECES', montant: 10, affectations: [{ document: fa3._id, montant: 10 }] } }));
    check('Surpaiement d\'une facture refusé', r.status === 400, r.body);

    r = await api('POST', '/reglements', o({ body: { client: S.cli._id, mode: 'CARTE', montant: 300 } }));
    const reg2 = r.body.data;
    check('Règlement auto 300 : 251 affectés à FA-0001, 49 en avance', reg2?.montantAffecte === 251, r.body);
    r = await api('GET', `/reglements/solde/${S.cli._id}`, o());
    check('Solde client = −49 (crédit)', r.body.data.solde === -49, r.body.data);

    // ---------- Bon de retour (marchandise en stock + argent) ----------
    r = await api('POST', `/ventes/${fa1._id}/avoir`, o({ body: { nature: 'retour' } }));
    const av = r.body.data;
    check('Bon de retour brouillon depuis facture (articles seulement)', r.status === 201 && av.type === 'AVOIR' && av.nature === 'retour' && av.factureOrigine === fa1._id && av.lignes.every((l) => l.type === 'article' && l.retourStock), r.body);
    r = await api('PUT', `/ventes/${av._id}`, o({ body: { lignes: [{ stock: coque, quantite: 1, prixUnitaire: 100, retourStock: true, coutUnitaire: 999 }] } }));
    check('Avoir : coût forgé ignoré (coût de la facture)', r.body.data?.lignes?.[0]?.coutUnitaire === null || r.body.data?.lignes?.[0]?.coutUnitaire !== 999, r.body);
    r = await api('POST', `/ventes/${av._id}/valider`, o());
    check(`Bon de retour BR-${year}-0001 (100) : stock 7 → 8`, r.body.data?.numero === `BR-${year}-0001` && (await qte()).quantite === 8, r.body);
    {
      const f1 = (await api('GET', `/ventes/${fa1._id}`, o())).body.data;
      const b1 = (await api('GET', `/ventes/${av._id}`, o())).body.data;
      check('Commissions lot 1 : bon de retour = commercial de sa facture, clôturé avec elle (facture soldée)',
        String(b1.commercial?._id) === String(f1.commercial?._id) && !!f1.regleLe && !!b1.regleLe && new Date(b1.regleLe) >= new Date(f1.regleLe), { f: [f1.commercial, f1.regleLe], b: [b1.commercial, b1.regleLe] });
    }
    r = await api('GET', `/reglements/solde/${S.cli._id}`, o());
    check('Solde client = −149 après avoir', r.body.data.solde === -149, r.body.data);
    r = await api('POST', `/ventes/${fa1._id}/avoir`, o());
    const av2 = r.body.data;
    await api('PUT', `/ventes/${av2._id}`, o({ body: { lignes: [{ designation: 'Geste', quantite: 1, prixUnitaire: 200 }] } }));
    r = await api('POST', `/ventes/${av2._id}/valider`, o());
    check('Avoir supérieur au restant de la facture refusé', r.status === 400, r.body);
    await api('DELETE', `/ventes/${av2._id}`, o());

    r = await api('POST', '/reglements', o({ body: { client: S.cli._id, sens: 'REMBOURSEMENT', mode: 'ESPECES', montant: 200 } }));
    check('Remboursement > crédit refusé', r.status === 400, r.body);
    r = await api('POST', '/reglements', o({ body: { client: S.cli._id, sens: 'REMBOURSEMENT', mode: 'ESPECES', montant: 149 } }));
    check('Remboursement du crédit (149)', r.status === 201, r.body);
    r = await api('GET', `/reglements/releve/${S.cli._id}`, o());
    const rel = r.body.data;
    const last = rel.ecritures[rel.ecritures.length - 1];
    check('Relevé : solde final = 0 et cohérent', rel.solde.solde === 0 && last.solde === 0, { solde: rel.solde, last });

    // ---------- Annulation / chèque impayé ----------
    r = await api('POST', `/reglements/${reg1._id}/annuler`, { token: tVend, boutique: A, body: { motif: 'erreur' } });
    check('Annulation sans permission operations_annuler → 403', r.status === 403, r.status);
    r = await api('POST', `/reglements/${reg1._id}/annuler`, o({ body: { motif: 'erreur de saisie' } }));
    rp = await getRep(S.r1._id);
    check('Annulation règlement : acompte réparation revient à 100', r.status === 200 && rp.acompte === 100, { s: r.status, acompte: rp.acompte });
    r = await api('GET', `/ventes/${fa3._id}`, o());
    check('Facture réparation : reste 201 à nouveau', r.body.data.paiement?.reste === 201, r.body.data.paiement);
    check('Commissions lot 1 : règlement annulé → facture plus soldée (regleLe vide)', r.body.data.regleLe === null, r.body.data.regleLe);
    r = await api('POST', '/reglements', o({ body: { client: S.cli._id, mode: 'CHEQUE', montant: 201, reference: 'CHQ1', affectations: [{ document: fa3._id, montant: 201 }] } }));
    const chq = r.body.data;
    check('Chèque en portefeuille', chq?.etatCheque === 'en_portefeuille', r.body);
    r = await api('POST', `/reglements/${chq._id}/cheque`, o({ body: { etat: 'impaye' } }));
    check('Chèque impayé → annulé, facture de nouveau due', r.body.data?.statut === 'annule' && r.body.data.etatCheque === 'impaye', r.body);
    r = await api('GET', '/reglements/creances', o());
    check('Créances : client à 201', r.body.data?.find((x) => x.client === String(S.cli._id))?.solde === 201, r.body.data);

    // ---------- Traite (lettre de change) ----------
    r = await api('POST', '/ventes', o({ body: { type: 'BL', client: S.cli._id, modePaiement: 'TRAITE', dateEcheance: '2026-12-31', lignes: [{ designation: 'Service', quantite: 1, prixUnitaire: 10 }] } }));
    check('BL : mode de paiement « Traite » + échéance enregistrés', r.status === 201 && r.body.data.modePaiement === 'TRAITE' && !!r.body.data.dateEcheance, r.body);
    await api('DELETE', `/ventes/${r.body.data._id}`, o());
    r = await api('POST', '/ventes', o({ body: { type: 'BL', client: S.cli._id, modePaiement: 'BITCOIN', lignes: [] } }));
    check('Mode de paiement inconnu refusé (400)', r.status === 400, r.body);
    r = await api('POST', '/reglements', o({ body: { client: S.cli._id, mode: 'TRAITE', montant: 201, reference: 'TR-01', banque: 'BIAT', dateEcheance: '2026-12-31', affectations: [{ document: fa3._id, montant: 201 }] } }));
    const tr = r.body.data;
    check('Règlement par traite : en portefeuille avec échéance', r.status === 201 && tr.mode === 'TRAITE' && tr.etatCheque === 'en_portefeuille' && !!tr.dateEcheance, r.body);
    r = await api('GET', '/reglements?' + new URLSearchParams({ mode: 'CHEQUE,TRAITE', statut: 'valide', etatCheque: 'en_portefeuille' }), o());
    check('Portefeuille chèques & traites : la traite y figure', (r.body.data || []).some((x) => x._id === tr._id), r.body.data);
    r = await api('POST', `/reglements/${tr._id}/cheque`, o({ body: { etat: 'impaye' } }));
    check('Traite impayée → règlement annulé, facture de nouveau due', r.body.data?.statut === 'annule' && r.body.data.etatCheque === 'impaye', r.body);

    // ---------- Isolation ----------
    r = await api('GET', `/ventes/${fa1._id}`, { token: T, boutique: B });
    check('Boutique B ne voit pas la facture de A (404)', r.status === 404, r.status);
    r = await api('GET', `/ventes/${fa1._id}`, { token: tOther });
    check('Autre organisation : 404', r.status === 404 || r.status === 403, r.status);
    r = await api('POST', '/ventes', { token: T, boutique: 'all', body: { type: 'DEVIS', client: S.cli._id, lignes: [] } });
    check('Vue globale : création refusée', r.status >= 400, r.status);

    r = await api('GET', '/reglements/synthese', o());
    check('Synthèse : 3 factures, 1 avoir', r.body.data?.factures?.nombre === 3 && r.body.data.avoirs.nombre === 1, r.body.data);

    // ---------- Vente comptoir ----------
    const tCaisse = await login('caisse_v');
    const c = (extra = {}) => ({ token: tCaisse, boutique: A, ...extra });
    r = await api('GET', '/ventes/comptoir/articles?search=coq1', c());
    check('Caissier : recherche article par code', r.body.data?.[0]?.code === 'COQ1' && r.body.data[0].prix === 100, r.body);
    check('Caissier sans droit « voir marges » : CMUP non envoyé', r.body.data?.[0] && !('cmp' in r.body.data[0]), r.body.data?.[0]);
    r = await api('GET', '/ventes/comptoir/articles?search=coq1', o());
    check('Responsable : CMUP envoyé au comptoir (affiché, jamais imprimé)', r.body.data?.[0] && 'cmp' in r.body.data[0], r.body.data?.[0]);

    // ✅ Stock des autres boutiques (consultation seule, même référence)
    {
      const dA = (await api('POST', '/stock', o({ body: { typeArticle: S.ta2._id, usage: 'vente', prixVente: 30, quantite: 3, coutUnitaire: 12, designation: 'Batterie Dispo', reference: 'DISPO-1' } }))).body.data;
      await api('POST', '/stock', o({ boutique: B, body: { typeArticle: S.ta2._id, usage: 'vente', prixVente: 32, quantite: 5, coutUnitaire: 12, designation: 'Batterie Dispo', reference: 'DISPO-1' } }));
      r = await api('GET', '/stock/boutiques/disponibilite?search=dispo-1', c());
      check('Stock des autres boutiques : refusé sans le droit', r.status === 403, r.status);
      const tDispo = await login('dispo_v');
      const dv = (extra = {}) => ({ token: tDispo, boutique: A, ...extra });
      r = await api('GET', '/stock/boutiques/disponibilite?search=dispo-1', dv());
      const art = r.body.data?.articles?.find((x) => x.reference === 'DISPO-1');
      check('Stock des autres boutiques : quantité et prix par boutique (A 3 à 30, B 5 à 32)',
        r.status === 200 && r.body.data.boutiques.length >= 2 && art?.parBoutique?.[A]?.quantite === 3 && art.parBoutique[B]?.quantite === 5 && art.parBoutique[B].prix === 32, r.body.data);
      check('Stock des autres boutiques : seulement les boutiques de MON organisation (A et B, jamais « Atelier C » d\'une autre organisation)',
        r.body.data?.boutiques?.length === 2 && r.body.data.boutiques.every((b) => ['Atelier A', 'Atelier B'].includes(b.nom)), r.body.data?.boutiques);
      check("Stock des autres boutiques : jamais de coût d'achat", !JSON.stringify(r.body.data).match(/cmp|cout|coutUnitaire|dernierCoutAchat/), art);
      r = await api('GET', `/stock/${dA._id}/autres-boutiques`, dv());
      check('Au comptoir : article A disponible ailleurs (Atelier B : 5)', r.status === 200 && r.body.data.autres.length === 1 && r.body.data.autres[0].boutique.nom === 'Atelier B' && r.body.data.autres[0].quantite === 5, r.body.data);
      r = await api('GET', '/stock?search=DISPO-1', dv({ boutique: B }));
      check("Le vendeur n'a toujours pas accès à la boutique B elle-même", r.status === 403 || (r.body.data || []).every((x) => String(x.boutique) !== B), r.status);
      // ✅ « Ajouter ici » : article présent en A, absent de B → même fiche créée en B (sans transfert)
      await api('POST', '/stock', o({ body: { typeArticle: S.ta2._id, usage: 'vente', prixVente: 5, quantite: 10, coutUnitaire: 2, designation: 'Sim Modele', reference: 'MODELE-1' } }));
      r = await api('GET', '/stock/boutiques/modele?reference=MODELE-1', dv());
      check('Ajouter ici : réservé au droit de créer des produits', r.status === 403, r.status);
      r = await api('GET', '/stock/boutiques/modele?reference=MODELE-1', o({ boutique: B }));
      const mod = r.body.data;
      check('Ajouter ici : fiche de l\'autre boutique (nom, classement, prix de vente ET prix d\'achat)',
        r.status === 200 && mod?.fiche?.designation === 'Sim Modele' && mod.fiche.prixVente === 5 && mod.fiche.prixAchat === 2 && mod.source?.nom === 'Atelier A', mod);
      const fm1 = mod.fiche;
      r = await api('POST', '/stock', o({ boutique: B, body: { designation: fm1.designation, reference: fm1.reference, typeArticle: fm1.typeArticle, categorie: fm1.categorie, objet: fm1.objet, marque: fm1.marque, modele: fm1.modele, usage: fm1.usage, prixVente: 6, quantite: 4, coutUnitaire: 2.5 } }));
      const copieB = r.body.data;
      check('Ajouter ici : créée en B avec la même référence, quantité et prix d\'achat à soi (sans transfert)', r.status === 201 && copieB?.reference === 'MODELE-1' && copieB.quantite === 4 && copieB.prixVente === 6, r.body);
      r = await api('PUT', `/stock/${copieB._id}`, o({ boutique: B, body: { designation: 'Sim Modele B' } }));
      check('Ajouter ici : le nom reste modifiable ensuite (cette boutique seulement)', r.status === 200 && r.body.data?.designation === 'Sim Modele B', r.body);
      r = await api('GET', '/stock/boutiques/modele?reference=MODELE-1', o({ boutique: B }));
      check('Ajouter ici : déjà présent → signalé (pas de doublon)', r.body.data?.dejaIci?._id === copieB._id, r.body.data);
    }
    r = await api('GET', '/ventes', c());
    check('Caissier (permission comptoir seule) : pas d\'accès aux factures', r.status === 403, r.status);
    r = await api('POST', '/ventes', o({ body: { type: 'TICKET', client: S.cli._id, lignes: [] } }));
    check('Ticket non créable par la route générique', r.status === 400, r.body);
    const stock0 = (await qte()).quantite;
    r = await api('POST', '/ventes/comptoir', c({ key: 'tk-1', body: { lignes: [{ stock: coque, quantite: 2 }], paiements: [{ mode: 'ESPECES', montant: 250 }] } }));
    const tk1 = r.body.data;
    check(`Ticket TK-${year}-0001 : 200 TTC sans timbre, rendu 50`, r.status === 201 && tk1.ticket.numero === `TK-${year}-0001` && tk1.ticket.netAPayer === 200 && tk1.rendu === 50, r.body);
    check('Ticket : client comptoir, payé, 1 règlement espèces de 200', tk1?.ticket?.client?.nom === 'Client Comptoir' && tk1.ticket.paiement?.etat === 'paye' && tk1.reglements.length === 1 && tk1.reglements[0].montant === 200, tk1?.ticket);
    check('Ticket : stock −2, coût figé 40', (await qte()).quantite === stock0 - 2 && tk1.ticket.lignes[0].coutUnitaire === 40, tk1?.ticket?.lignes);
    const rep2 = await api('POST', '/ventes/comptoir', c({ key: 'tk-1', body: { lignes: [{ stock: coque, quantite: 2 }], paiements: [{ mode: 'ESPECES', montant: 250 }] } }));
    check('Double clic (même clé) : pas de second ticket', rep2.headers.get('idempotent-replay') === 'true' && (await qte()).quantite === stock0 - 2, rep2.status);

    // ---------- Grille du comptoir personnalisée ----------
    r = await api('GET', '/ventes/comptoir/favoris', c());
    check('Grille : automatique par défaut (coque vendue en tête)', r.body.perso === false && String(r.body.data?.[0]?._id) === String(coque), r.body);
    r = await api('PUT', '/ventes/comptoir/grille', c({ body: { articles: [coque] } }));
    check('Grille : caissier (comptoir seul) ne peut pas la modifier', r.status === 403, r.status);
    r = await api('PUT', '/ventes/comptoir/grille', o({ body: { articles: ['pas-un-id'] } }));
    check('Grille : identifiant invalide refusé', r.status === 400, r.body);
    const etranger = new mongoose.Types.ObjectId();
    r = await api('PUT', '/ventes/comptoir/grille', o({ body: { articles: [etranger, coque, coque] } }));
    check('Grille : article inconnu ignoré, doublon retiré', r.status === 200 && r.body.data?.articles?.length === 1 && r.body.data.articles[0] === String(coque), r.body);
    r = await api('GET', '/ventes/comptoir/favoris', c());
    check('Grille : seuls les produits choisis sont affichés', r.body.perso === true && r.body.data?.length === 1 && String(r.body.data[0]._id) === String(coque), r.body);
    r = await api('PUT', '/ventes/comptoir/grille', o({ body: { articles: [] } }));
    r = await api('GET', '/ventes/comptoir/favoris', c());
    check('Grille : tout retiré = aucun produit (pas les plus vendus)', r.body.perso === true && (r.body.data || []).length === 0, r.body);
    r = await api('PUT', '/ventes/comptoir/grille', o({ body: { articles: [], automatique: true } }));
    r = await api('GET', '/ventes/comptoir/favoris', c());
    check('Grille : retour à l\'automatique', r.body.perso === false && (r.body.data || []).length >= 1, r.body);
    r = await api('POST', '/ventes/comptoir', c({ body: { lignes: [{ stock: coque, quantite: 1 }], paiements: [{ mode: 'ESPECES', montant: 50 }] } }));
    check('Sans client : paiement incomplet refusé, stock inchangé', r.status === 400 && (await qte()).quantite === stock0 - 2, r.body);
    r = await api('POST', '/ventes/comptoir', c({ body: { lignes: [{ stock: coque, quantite: 1 }], paiements: [{ mode: 'CARTE', montant: 150 }] } }));
    check('Carte supérieure au total refusée', r.status === 400, r.body);
    r = await api('POST', '/ventes/comptoir', c({ body: { lignes: [{ stock: coque, quantite: 1 }], paiements: [{ mode: 'CARTE', montant: 60 }, { mode: 'ESPECES', montant: 40 }] } }));
    check(`Paiement mixte : TK-${year}-0002, 2 règlements (carte 60, espèces 40)`, r.body.data?.ticket?.numero === `TK-${year}-0002` && r.body.data.reglements.length === 2, r.body);
    r = await api('POST', '/ventes/comptoir', c({ body: { client: S.cli2._id, lignes: [{ stock: coque, quantite: 1 }], paiements: [{ mode: 'ESPECES', montant: 30 }] } }));
    const tk3 = r.body.data;
    check('Client nommé : vente à crédit (reste 70)', tk3?.ticket?.paiement?.reste === 70 && tk3.reste === 70, r.body);
    r = await api('GET', `/reglements/solde/${S.cli2._id}`, o());
    check('Solde client 2 = facture 101 + ticket 70 = 171', r.body.data.solde === 171, r.body.data);
    r = await api('POST', '/ventes/comptoir', c({ body: { lignes: [{ stock: coque, quantite: 99 }], paiements: [{ mode: 'ESPECES', montant: 9900 }] } }));
    check('Stock insuffisant : vente refusée', r.status === 400 && r.body.code === 'STOCK_INSUFFISANT', r.body);
    r = await api('POST', '/ventes/comptoir', c({ body: { lignes: [{ reparation: S.r1._id }], paiements: [] } }));
    check('Ligne réparation refusée au comptoir', r.status === 400, r.body);
    r = await api('POST', '/ventes/comptoir', c({ body: { lignes: [{ designation: 'Collage film', quantite: 1, prixUnitaire: 10 }], paiements: [{ mode: 'ESPECES', montant: 10 }] } }));
    check(`Numérotation sans trou après échec : TK-${year}-0004`, r.body.data?.ticket?.numero === `TK-${year}-0004`, r.body);
    r = await api('GET', '/ventes/comptoir/jour', c());
    const j = r.body.data?.totaux;
    check('Ventes du jour : 4 tickets, 410 TTC, espèces 280, carte 60', j?.nombre === 4 && j.ttc === 410 && j.parMode.ESPECES === 280 && j.parMode.CARTE === 60, j);
    check('Marge articles du jour = 336.135 − 160 = 176.135', j?.margeArticles === 176.135 && j.coutArticles === 160, j);
    r = await api('POST', `/ventes/${tk1.ticket._id}/avoir`, o({ body: { nature: 'retour' } }));
    r = await api('POST', `/ventes/${r.body.data._id}/valider`, o({ body: { remboursement: { mode: 'CARTE' } } }));
    check('Bon de retour sur ticket payé : stock remis (+2) ET 200 remboursés', r.status === 200 && (await qte()).quantite === stock0 - 2 - 1 - 1 + 2 && r.body.rembourse === 200 && !!r.body.data.reglementRemboursement, r.body);
    // ---------- Avoir : l'argent sort, la pièce NE revient PAS ----------
    const tk2 = (await api('GET', '/ventes?type=TICKET', o())).body.data.find((d) => d.numero === `TK-${year}-0002`);
    const avantAvoir = (await qte()).quantite;
    r = await api('POST', `/ventes/${tk2._id}/avoir`, o());
    check('Avoir brouillon (nature avoir) : aucune ligne remise en stock', r.status === 201 && r.body.data.nature === 'avoir' && r.body.data.lignes.every((l) => !l.retourStock), r.body.data);
    const avT = r.body.data;
    await api('PUT', `/ventes/${avT._id}`, o({ body: { lignes: [{ stock: coque, quantite: 1, prixUnitaire: 100, retourStock: true }] } }));
    r = await api('POST', `/ventes/${avT._id}/valider`, o({ body: { remboursement: { mode: 'CARTE' } } }));
    check('Avoir validé : 100 remboursés, stock INCHANGÉ (même si retourStock forcé)', r.status === 200 && r.body.rembourse === 100 && /^AV-/.test(r.body.data.numero) && (await qte()).quantite === avantAvoir, r.body);
    r = await api('POST', `/ventes/${tk3.ticket._id}/avoir`, o());
    await api('PUT', `/ventes/${r.body.data._id}`, o({ body: { lignes: [{ designation: 'Geste commercial', quantite: 1, prixUnitaire: 20 }] } }));
    r = await api('POST', `/ventes/${r.body.data._id}/valider`, o({ body: { remboursement: { mode: 'CARTE' } } }));
    check('Avoir 20 sur ticket payé 30/100 : rien à rembourser (la dette baisse)', r.status === 200 && r.body.rembourse === 0, r.body);
    r = await api('POST', `/ventes/${fa3._id}/avoir`, o({ body: { nature: 'retour' } }));
    check('Bon de retour sur facture sans article : refusé (409)', r.status === 409, r.body);

    // ---------- Bon de commande CLIENT : devis → BC → facture ----------
    r = await api('POST', '/ventes', o({ body: { type: 'DEVIS', client: S.cli._id, lignes: [{ stock: coque, quantite: 1 }] } }));
    await api('POST', `/ventes/${r.body.data._id}/valider`, o());
    const dvBC = r.body.data;
    const stockAvantBC = (await qte()).quantite;
    r = await api('POST', `/ventes/${dvBC._id}/transformer`, o({ body: { type: 'BC' } }));
    check('Devis → bon de commande client (brouillon)', r.status === 201 && r.body.data.type === 'BC', r.body);
    const bc = r.body.data;
    r = await api('POST', `/ventes/${bc._id}/valider`, o());
    check(`BC-${year}-0001 validé : ni stock ni argent`, r.status === 200 && r.body.data.numero === `BC-${year}-0001` && (await qte()).quantite === stockAvantBC, r.body);
    r = await api('GET', `/reglements/solde/${S.cli._id}`, o());
    const soldeAvantBC = r.body.data.solde;
    r = await api('POST', `/ventes/${bc._id}/transformer`, o({ body: { type: 'FACTURE' } }));
    check('BC → facture (brouillon)', r.status === 201 && r.body.data.type === 'FACTURE' && String(r.body.data.origines?.[0]) === String(bc._id), r.body);
    const faBC = r.body.data;
    r = await api('POST', `/ventes/${faBC._id}/valider`, o());
    const bcApres = (await api('GET', `/ventes/${bc._id}`, o())).body.data;
    check('Facture du BC validée : stock −1, BC « transformé »', r.status === 200 && (await qte()).quantite === stockAvantBC - 1 && bcApres.statut === 'transforme', { s: r.status, statut: bcApres.statut });
    r = await api('GET', `/reglements/solde/${S.cli._id}`, o());
    check('Solde client : seule la facture compte (pas le BC)', r.body.data.solde > soldeAvantBC, { avant: soldeAvantBC, apres: r.body.data.solde });

    // ---------- §2.2 Référence interne obligatoire et unique ----------
    {
      const mk = (body, extra = {}) => api('POST', '/stock', o({ body: { typeArticle: S.ta2._id, usage: 'vente', prixVente: 10, quantite: 1, coutUnitaire: 4, ...body }, ...extra }));
      r = await api('GET', `/stock/reference/apercu?typeArticle=${S.ta2._id}`, o());
      const apercu = r.body.data?.reference;
      r = await mk({ designation: 'Ref Auto Un' });
      const a1 = r.body.data;
      check('Référence : générée automatiquement (plus grande référence de la société + 1, tous types)', r.status === 201 && /^([A-Z0-9]+-)?\d+$/.test(a1?.reference || ''), r.body);
      check('Référence : l\'aperçu annonçait la bonne', apercu === a1?.reference, { apercu, ref: a1?.reference });
      r = await mk({ designation: 'Ref Auto Deux' });
      const [, p1 = '', c1] = /^(?:([A-Z0-9]+)-)?(\d+)$/.exec(a1.reference);
      check('Référence : numéro suivant (même format)', r.body.data?.reference === `${p1 ? `${p1}-` : ''}${String(Number(c1) + 1).padStart(c1.length, '0')}`, r.body.data?.reference);
      r = await mk({ designation: 'Ref Manuelle', reference: ' ch 045 ' });
      const man = r.body.data;
      check('Référence manuelle normalisée (« ch 045 » → CH-045)', r.status === 201 && man.reference === 'CH-045', r.body);
      r = await mk({ designation: 'Ref Doublon', reference: 'ch-045' });
      check('Référence déjà utilisée dans la boutique : refusée', r.status === 400 && r.body.code === 'REFERENCE_DEJA_UTILISEE', r.body);
      r = await api('PUT', `/stock/${man._id}`, o({ body: { reference: '' } }));
      check('Référence vidée à la modification : conservée', r.status === 200 && r.body.data.reference === 'CH-045', r.body);
      r = await api('PUT', `/stock/${a1._id}`, o({ body: { reference: 'CH-045' } }));
      check('Modification vers une référence prise : refusée', r.status === 400 && r.body.code === 'REFERENCE_DEJA_UTILISEE', r.body);
      r = await mk({ designation: 'Autre produit B', reference: 'CH-045' }, { boutique: B });
      check('Autre boutique, autre produit, même référence : refusé', r.status === 400 && r.body.code === 'REFERENCE_DEJA_UTILISEE', r.body);
      r = await mk({ designation: 'Ref Manuelle', reference: 'CH-045' }, { boutique: B });
      check('Autre boutique, MÊME produit : même référence acceptée', r.status === 201 && r.body.data.reference === 'CH-045', r.body);
      r = await api('PUT', `/typearticles/${S.ta2._id}`, o({ body: { prefixeReference: 'c!' } }));
      check('Préfixe invalide refusé', r.status === 400, r.body);
      r = await api('PUT', `/typearticles/${S.ta2._id}`, o({ body: { prefixeReference: 'cbl' } }));
      check('Préfixe du type modifié (CBL)', r.status === 200 && r.body.data.prefixeReference === 'CBL', r.body);
      r = await mk({ designation: 'Ref Apres Prefixe' });
      check('Références déjà existantes : la suite de la plus grande (CH-046), le préfixe du type ne sert que pour le tout premier article',
        r.body.data?.reference === 'CH-046' && (await api('GET', `/stock/${a1._id}/cout`, o())).status === 200, r.body.data?.reference);
      await api('PUT', `/typearticles/${S.ta2._id}`, o({ body: { prefixeReference: 'CAB' } }));

      // Lot 2 : une seule recherche, doublons
      r = await api('GET', `/ventes/comptoir/articles?search=${encodeURIComponent('un AUTO réf')}`, o());
      check('Recherche : mots dans le désordre, sans accents (« un AUTO réf » → Ref Auto Un)', r.body.data?.[0]?._id === String(a1._id), r.body.data?.slice(0, 3));
      r = await api('GET', `/ventes/comptoir/articles?search=${a1.reference.replace('-', '').toLowerCase()}`, o());
      check('Recherche : référence sans tiret ni majuscules → l\'article en tête', r.body.data?.[0]?._id === String(a1._id), r.body.data?.slice(0, 3));
      r = await api('GET', `/stock?search=${encodeURIComponent(a1.reference)}`, o());
      check('Liste du stock : référence exacte en tête', String(r.body.data?.[0]?._id) === String(a1._id), r.body.data?.slice(0, 2).map((x) => x.reference));
      r = await mk({ designation: 'Ref Code Conflit', code: 'CH-045' });
      check('Code-barres égal à la référence d\'un autre article : refusé', r.status === 400 && r.body.code === 'CODE_REFERENCE_CONFLIT', r.body);
      await mk({ designation: 'Ref Avec Code', code: 'CODEX1' });
      r = await mk({ designation: 'Ref Conflit Inverse', reference: 'codex1' });
      check('Référence égale au code-barres d\'un autre article : refusée', r.status === 400 && r.body.code === 'CODE_REFERENCE_CONFLIT', r.body);
      r = await mk({ designation: 'ref auto-UN' });
      check('Nom très proche d\'un article existant : confirmation demandée (409)', r.status === 409 && r.body.code === 'DESIGNATION_PROCHE' && String(r.body.existingId) === String(a1._id), r.body);
      r = await mk({ designation: 'ref auto-UN', confirmerDoublon: true });
      check('Nom proche confirmé : article créé', r.status === 201, r.body);
      r = await api('PUT', `/stock/${man._id}`, o({ body: { designation: 'Ref-Auto  Deux' } }));
      check('Renommer vers un nom très proche : confirmation demandée', r.status === 409 && r.body.code === 'DESIGNATION_PROCHE', r.body);

      // Lot 3 : code-barres généré (EAN-13 interne 200…)
      const cleEan = (d) => String((10 - (d.split('').reduce((t, c, i) => t + Number(c) * (i % 2 ? 3 : 1), 0) % 10)) % 10);
      r = await api('POST', '/stock/code-barres/generer', o());
      const g1 = r.body.data?.code;
      r = await api('POST', '/stock/code-barres/generer', o());
      const g2 = r.body.data?.code;
      check('Code-barres généré : EAN-13 interne (200…) avec clé valide', /^200\d{10}$/.test(g1) && cleEan(g1.slice(0, 12)) === g1[12], g1);
      check('Code-barres généré : deux appels → deux codes différents', g1 && g2 && g1 !== g2, [g1, g2]);
      r = await api('POST', '/stock/code-barres/completer', o({ body: { ids: [a1._id, man._id] } }));
      const complets = r.body.data || [];
      check('Avant étiquettes : codes générés pour les articles qui n\'en ont pas',
        r.status === 200 && r.body.generes === 2 && complets.every((x) => /^200\d{10}$/.test(x.code)) && complets[0].code !== complets[1].code, r.body);
      r = await api('POST', '/stock/code-barres/completer', o({ body: { ids: [a1._id] } }));
      check('Article qui a déjà un code : inchangé', r.body.generes === 0 && r.body.data?.[0]?.code === complets.find((x) => String(x._id) === String(a1._id))?.code, r.body);
      r = await api('GET', `/ventes/comptoir/articles?search=${complets[0].code}`, o());
      check('Code généré : retrouvé au comptoir (scan)', r.body.data?.[0]?.code === complets[0].code, r.body.data?.[0]);

      // Migration des anciens articles (écriture brute, comme avant le §2.2)
      const Stock = req('src/models/Stock');
      const { spawnSync } = require('child_process');
      const base = { organisation: S.org._id, boutique: S.A._id, categorie: S.cat._id, objet: null, typeArticle: S.ta._id, marque: null, modele: null, quantite: 3, createdBy: a1.createdBy, usage: 'vente', isActive: true, createdAt: new Date(), updatedAt: new Date() };
      await Stock.collection.insertMany([
        { ...base, designation: 'Ancien sans ref 1', reference: '' },
        { ...base, designation: 'Ancien sans ref 2' },
        { ...base, designation: 'Ancien doublon 1', reference: 'vieux 1' },
        { ...base, designation: 'Ancien doublon 2', reference: 'VIEUX-1' },
        { ...base, boutique: S.B._id, designation: 'Ancien sans ref 1', reference: '' },
      ]);
      const mig = spawnSync(process.execPath, ['scripts/migrateReferences.js', '--apply'], { cwd: BACK, env: { ...process.env, MIGRATE_MONGODB_URI: URI }, encoding: 'utf8' });
      const anciens = await Stock.collection.find({ designation: /^Ancien/ }).sort({ _id: 1 }).toArray();
      const refs = anciens.map((x) => x.reference);
      check('Migration : tous les anciens articles ont une référence', mig.status === 0 && refs.every((x) => /^[A-Z0-9]+-[0-9A-Z-]+$/.test(x)), { out: mig.stdout?.slice(-600), err: mig.stderr?.slice(-600), refs });
      check('Migration : référence normalisée gardée par le plus ancien, doublon renuméroté', refs[2] === 'VIEUX-1' && refs[3] !== 'VIEUX-1' && /^COQ-\d{4}$/.test(refs[3]), refs);
      check('Migration : même produit dans 2 boutiques → même référence', refs[4] === refs[0], refs);
      const idx = await Stock.collection.indexes();
      check('Migration : index d\'unicité des références créé', idx.some((i) => i.name === 'stock_reference_unique'), idx.map((i) => i.name));
      await Stock.collection.deleteMany({ designation: /^Ancien/ });
    }

    // ---------- §2.3 Catalogue d'articles : Collection › Famille › Catégorie › Sous-catégorie ----------
    {
      r = await api('GET', '/catalogue/parametres', o());
      check('Catalogue : désactivé par défaut, niveaux par défaut', r.body.data?.actif === false && r.body.data.niveaux?.length === 4, r.body);
      r = await api('PUT', '/catalogue/parametres', { token: tVend, boutique: A, body: { actif: true } });
      check('Catalogue : activation réservée à l\'administrateur', r.status === 403, r.status);
      r = await api('PUT', '/catalogue/parametres', o({ body: { actif: true, niveaux: ['Produit', 'Connectique', 'Marque', 'Puissance'] } }));
      check('Catalogue : activé ; noms des niveaux fixes (Collection › Famille › Catégorie › Sous-catégorie)', r.body.data?.actif === true && r.body.data.niveaux.join('|') === 'Collection|Famille|Catégorie|Sous-catégorie', r.body);
      const noeud = async (nom, parent) => (await api('POST', '/catalogue', o({ body: { nom, parent } }))).body.data;
      const chargeurs = await noeud('Chargeurs');
      const typeC = await noeud('Type C', chargeurs._id);
      const inkax = await noeud('Inkax', typeC._id);
      const w20 = await noeud('20W', inkax._id);
      check('Catalogue : 4 niveaux, chemin complet', w20?.niveau === 4 && w20.chemin === 'Chargeurs › Type C › Inkax › 20W', w20);
      r = await api('POST', '/catalogue', o({ body: { nom: 'Trop', parent: w20._id } }));
      check('Catalogue : 5e niveau refusé', r.status === 400, r.body);
      r = await api('POST', '/catalogue', o({ body: { nom: 'type c', parent: chargeurs._id } }));
      check('Catalogue : même nom au même endroit refusé', r.status === 409, r.body);
      const cables = await noeud('Câbles');
      r = await api('POST', '/catalogue', o({ body: { nom: 'Type C', parent: cables._id } }));
      check('Catalogue : même nom ailleurs accepté (Câbles › Type C)', r.status === 201, r.body);

      const mkc = (body) => api('POST', '/stock', o({ body: { typeArticle: S.ta2._id, usage: 'vente', prixVente: 20, quantite: 5, coutUnitaire: 8, ...body } }));
      r = await mkc({ designation: 'Cat Inkax 20W blanc', catalogue: w20._id });
      const c1 = r.body.data;
      check('Article créé dans le catalogue (fiche)', r.status === 201 && c1.catalogue?.chemin === w20.chemin, r.body);
      const c2 = (await mkc({ designation: 'Cat Inkax 35W' })).body.data;
      const c3 = (await mkc({ designation: 'Cat Samsung Type C' })).body.data;
      r = await api('POST', '/catalogue/classer', o({ body: { ids: [c2._id], noeud: inkax._id } }));
      await api('POST', '/catalogue/classer', o({ body: { ids: [c3._id], noeud: typeC._id } }));
      check('Classement groupé : articles classés', r.status === 200 && r.body.data?.modifies === 1, r.body);
      const ids = async (q) => ((await api('GET', `/stock?${q}`, o())).body.data || []).map((x) => String(x._id));
      const sousChargeurs = await ids(`catalogue=${chargeurs._id}`);
      check('Filtre « Chargeurs » : le nœud et tout ce qui est en dessous (3 articles)', [c1, c2, c3].every((x) => sousChargeurs.includes(String(x._id))) && sousChargeurs.length === 3, sousChargeurs);
      check('Filtre « Inkax » : 2 articles', (await ids(`catalogue=${inkax._id}`)).length === 2);
      check('Filtre « Non classés » : sans les articles classés', !(await ids('catalogue=aucun')).includes(String(c1._id)));
      r = await api('GET', '/catalogue/arbre', o());
      const nC = (r.body.data || []).find((x) => String(x._id) === String(chargeurs._id));
      check('Arbre : Chargeurs compte 3 articles en tout', nC?.articlesTotal === 3, nC);
      r = await api('PUT', `/catalogue/${typeC._id}`, o({ body: { nom: 'USB-C' } }));
      const w20b = ((await api('GET', '/catalogue/arbre', o())).body.data || []).find((x) => String(x._id) === String(w20._id));
      check('Renommer « Type C » → « USB-C » : chemins du dessous mis à jour', r.status === 200 && w20b?.chemin === 'Chargeurs › USB-C › Inkax › 20W', w20b);
      r = await api('PUT', `/catalogue/${chargeurs._id}`, o({ body: { parent: w20._id } }));
      check('Déplacer un niveau dans lui-même : refusé', r.status === 400, r.body);
      const access = await noeud('Accessoires');
      r = await api('PUT', `/catalogue/${chargeurs._id}`, o({ body: { parent: access._id } }));
      check('Déplacement qui dépasserait 4 niveaux : refusé', r.status === 400, r.body);
      r = await api('PUT', `/catalogue/${inkax._id}`, o({ body: { parent: chargeurs._id } }));
      const apres = ((await api('GET', '/catalogue/arbre', o())).body.data || []).find((x) => String(x._id) === String(w20._id));
      check('Déplacer « Inkax » sous Chargeurs : niveaux et chemins recalculés', r.status === 200 && apres?.niveau === 3 && apres.chemin === 'Chargeurs › Inkax › 20W', apres);
      r = await api('DELETE', `/catalogue/${inkax._id}`, o());
      check('Supprimer un niveau qui a des sous-niveaux : refusé', r.status === 409, r.body);
      r = await api('DELETE', `/catalogue/${w20._id}`, o());
      check('Supprimer un niveau qui a des articles : refusé', r.status === 409, r.body);
      await api('POST', '/catalogue/classer', o({ body: { ids: [c1._id], noeud: null } }));
      r = await api('DELETE', `/catalogue/${w20._id}`, o());
      check('Niveau vidé (article remis en « non classés ») : supprimé', r.status === 200, r.body);

      // Lot 2 : statistiques par catalogue (vente comptoir + retour)
      // c2 dans Chargeurs › Inkax, c3 dans Chargeurs › USB-C ; coût 8, TVA 19 %
      r = await api('POST', '/ventes/comptoir', o({ body: { prixSaisis: 'TTC', lignes: [{ stock: c2._id, quantite: 2, prixUnitaire: 23.8 }, { stock: c3._id, quantite: 1, prixUnitaire: 11.9 }], paiements: [{ mode: 'CARTE', montant: 59.5 }] } }));
      check('Stats catalogue : vente comptoir (2 Inkax + 1 USB-C)', r.status === 201, r.body);
      r = await api('POST', '/ventes/retour', o({ body: { nature: 'retour', lignes: [{ stock: c2._id, quantite: 1 }], remboursement: { mode: 'CARTE' } } }));
      check('Stats catalogue : retour d\'un Inkax', r.status === 201, r.body);
      r = await api('GET', '/catalogue/statistiques', o());
      const sc = r.body.data;
      const nd = (id) => sc?.noeuds?.find((x) => String(x._id) === String(id));
      const ar = (id) => sc?.articles?.find((x) => String(x._id) === String(id));
      check('Stats : article Inkax net du retour (1 vendu, CA HT 20, coût 8, marge 12, stock 4)',
        ar(c2._id)?.vendus === 1 && ar(c2._id).caHT === 20 && ar(c2._id).cout === 8 && ar(c2._id).marge === 12 && ar(c2._id).stock === 4, ar(c2._id));
      check('Stats : « Chargeurs » additionne tout le dessous (2 vendus, CA 30, marge 14)',
        nd(chargeurs._id)?.vendus === 2 && nd(chargeurs._id).caHT === 30 && nd(chargeurs._id).marge === 14, nd(chargeurs._id));
      check('Stats : « Inkax » seul (1 vendu)', nd(inkax._id)?.vendus === 1, nd(inkax._id));
      check('Stats : couverture = stock ÷ ventes par jour', ar(c3._id)?.couverture > 0 && ar(c3._id).parJour > 0, ar(c3._id));
      check('Stats : total = classés + non classés', Math.round((sc.total.caHT - sc.nonClasses.caHT - sc.noeuds.filter((x) => x.niveau === 1).reduce((s, x) => s + x.caHT, 0)) * 1000) === 0, { total: sc.total.caHT, nc: sc.nonClasses.caHT });
      r = await api('GET', '/catalogue/statistiques?format=xlsx', o());
      check('Stats : export Excel', r.status === 200 && /spreadsheetml/.test(r.headers.get('content-type') || ''), r.status);
      r = await api('GET', '/catalogue/statistiques', { token: tCaisse, boutique: A }); // caissier : comptoir seulement
      check('Stats : réservé (rapports / statistiques / stock)', r.status === 403, r.status);

      // Lot 3 : proposition d'achat. Inkax (c2) : 1 vendu net sur 30 j, stock 4 ; c1 : stock 5, jamais vendu
      const prop = async (q) => (await api('GET', `/achats/propositions?${q}`, o())).body.data;
      let pr = await prop('periode=30&couvrir=200');
      const lp = (id) => pr?.lignes?.find((x) => String(x._id) === String(id));
      check('Proposition : Inkax à commander (1/30 j × 200 j − 4 en stock → 3)', lp(c2._id)?.decision === 'commander' && lp(c2._id).besoin === 3, lp(c2._id));
      check('Proposition : article jamais vendu avec du stock → dormant', lp(c1._id)?.decision === 'dormant', lp(c1._id));
      pr = await prop('periode=30&couvrir=30');
      check('Proposition : 4 en stock pour 1 vente / mois → surstock (120 j > 90 j)', lp(c3._id)?.decision === 'surstock' && lp(c3._id).couverture === 120, lp(c3._id));
      const fProp = (await api('POST', '/atelier/fournisseurs', o({ body: { nom: 'Grossiste Proposition' } }))).body.data;
      r = await api('POST', '/achats/propositions/commandes', o({ body: { lignes: [{ stock: c2._id, quantite: 3, fournisseurRef: fProp._id }, { stock: c3._id, quantite: 1 }] } }));
      const bcs = r.body.data || [];
      check('Proposition → 2 bons de commande brouillon (un par fournisseur, un « à compléter »)',
        r.status === 201 && bcs.length === 2 && bcs.every((b) => b.statut === 'brouillon') && bcs.some((b) => String(b.fournisseurRef) === String(fProp._id) && b.lignes[0].quantite === 3), r.body);
      await api('POST', `/commandes-fournisseurs/${bcs.find((b) => b.fournisseurRef)._id}/valider`, o());
      pr = await prop('periode=30&couvrir=200');
      check('Proposition : commande envoyée déduite (3 en commande → rien à commander), fournisseur habituel retenu', lp(c2._id)?.enCommande === 3 && lp(c2._id).besoin === 0 && lp(c2._id).fournisseur === 'Grossiste Proposition', lp(c2._id));
      r = await api('POST', '/achats/propositions/commandes', o({ body: { lignes: [] } }));
      check('Proposition : création sans ligne refusée', r.status === 400, r.body);

      // §2.4 Modification / reclassement : historique complet, option « toutes les boutiques »
      const pa = (await mkc({ designation: 'Prop Cable', reference: 'PROP-01' })).body.data;
      const pb = (await api('POST', '/stock', o({ boutique: B, body: { typeArticle: S.ta2._id, usage: 'vente', prixVente: 20, quantite: 7, coutUnitaire: 8, designation: 'Prop Cable', reference: 'PROP-01' } }))).body.data;
      check('§2.4 : même produit (même référence) dans les deux boutiques', pa?._id && pb?._id, { pa, pb });
      const ficheB = async () => ((await api('GET', '/stock?search=PROP-01', o({ boutique: B }))).body.data || [])[0];
      r = await api('PUT', `/stock/${pa._id}`, { token: tRep, boutique: A, body: { catalogue: cables._id, toutesBoutiques: true } });
      check('§2.4 : « toutes les boutiques » réservé à l\'administrateur', r.status === 403, r.status);
      r = await api('PUT', `/stock/${pa._id}`, o({ body: { catalogue: cables._id, designation: 'Prop Cable USB', toutesBoutiques: true } }));
      let fb = await ficheB();
      check('§2.4 : reclassé + renommé, recopié dans l\'autre boutique (stock de B inchangé : 7)',
        r.status === 200 && r.body.propagation?.modifies === 1 && String(fb?.catalogue?._id) === String(cables._id) && fb.designation === 'Prop Cable USB' && fb.quantite === 7, { b: r.body, fb });
      // Renommé SANS la case, puis case cochée sans rien changer : le nom actuel est recopié
      await api('PUT', `/stock/${pa._id}`, o({ body: { designation: 'Prop Cable USB-C' } }));
      check('§2.4 : sans la case, l\'autre boutique ne change pas', (await ficheB())?.designation === 'Prop Cable USB', (await ficheB())?.designation);
      r = await api('PUT', `/stock/${pa._id}`, o({ body: { toutesBoutiques: true } }));
      fb = await ficheB();
      check('§2.4 : case cochée sans autre changement → nom actuel recopié, message clair',
        r.status === 200 && fb?.designation === 'Prop Cable USB-C' && fb.quantite === 7 && /1 fiche\(s\) mise\(s\) à jour/.test(r.body.message), { m: r.body.message, d: fb?.designation });
      r = await api('PUT', `/stock/${pa._id}`, o({ body: { toutesBoutiques: true } }));
      check('§2.4 : déjà identique → le message le dit', /déjà identique/.test(r.body.message), r.body.message);
      await api('PUT', `/stock/${pa._id}`, o({ body: { designation: 'Prop Cable USB', toutesBoutiques: true } }));
      r = await api('GET', `/history/entity/Stock/${pa._id}`, o());
      const h = (r.body.data || []).find((x) => x.changes?.designation && x.changes.designation.old === 'Prop Cable');
      check('§2.4 : historique de la fiche (désignation et catalogue : ancien → nouveau)', h?.changes.designation.old === 'Prop Cable' && h.changes.designation.new === 'Prop Cable USB' && !!h.changes.catalogue, r.body.data?.[0]);
      r = await api('POST', '/catalogue/classer', o({ body: { ids: [pa._id], noeud: chargeurs._id, toutesBoutiques: true } }));
      fb = await ficheB();
      check('§2.4 : reclassement groupé recopié dans l\'autre boutique', r.status === 200 && r.body.data?.autresBoutiques === 1 && String(fb?.catalogue?._id) === String(chargeurs._id), r.body);
      r = await api('GET', `/history/entity/Stock/${pa._id}`, o());
      check('§2.4 : reclassement groupé tracé article par article', (r.body.data || []).some((x) => /reclassement groupé/.test(x.comment || '') && x.changes?.catalogue), r.body.data?.[0]);
      r = await api('PUT', `/stock/${pa._id}`, o({ body: { designation: 'Prop Cable USB-C' } }));
      fb = await ficheB();
      check('§2.4 : sans l\'option, seule la boutique courante change', r.status === 200 && fb.designation === 'Prop Cable USB', fb?.designation);
    }

    // ---------- Transformations PARTIELLES : BC 10 → BL 6 + BL 4 → une facture ----------
    {
      const DocumentVente = req('src/models/DocumentVente');
      r = await api('POST', '/stock', o({ body: { designation: 'Adaptateur secteur BC', typeArticle: S.ta2._id, usage: 'vente', prixVente: 25, quantite: 30, coutUnitaire: 10 } }));
      const ch = r.body.data._id;
      const qCh = async () => (await runAsSystem(async () => Stock.findById(ch).lean().exec())).quantite;
      const get = async (id) => (await api('GET', `/ventes/${id}`, o())).body.data;
      const lignesPour = (d, quantite) => d.lignes.map((l) => ({ stock: l.stock, quantite, prixUnitaire: l.prixUnitaire, tauxTVA: l.tauxTVA, ligneOrigine: l.ligneOrigine }));
      r = await api('POST', '/ventes', o({ body: { type: 'BC', client: S.cli._id, prixSaisis: 'TTC', lignes: [{ stock: ch, quantite: 10, prixUnitaire: 25 }] } }));
      const bcP = r.body.data;
      await api('POST', `/ventes/${bcP._id}/valider`, o());
      r = await api('POST', `/ventes/${bcP._id}/transformer`, o({ body: { type: 'BL' } }));
      let bl1 = r.body.data;
      check('Partiel : BC 10 → BL brouillon de 10, ligne liée à la ligne du BC', r.status === 201 && bl1.lignes[0].quantite === 10 && String(bl1.lignes[0].ligneOrigine) === String(bcP.lignes[0]._id), r.body);
      r = await api('PUT', `/ventes/${bl1._id}`, o({ body: { lignes: lignesPour(bl1, 6) } }));
      bl1 = r.body.data;
      check('Partiel : BL ramené à 6 (lien conservé)', r.status === 200 && bl1.lignes[0].quantite === 6 && !!bl1.lignes[0].ligneOrigine, r.body);
      r = await api('POST', `/ventes/${bcP._id}/transformer`, o({ body: { type: 'BL' } }));
      const bl2 = r.body.data;
      check('Partiel : 2e BL proposé avec le reste (4)', r.status === 201 && bl2.lignes[0].quantite === 4, r.body);
      r = await api('PUT', `/ventes/${bl2._id}`, o({ body: { lignes: lignesPour(bl2, 5) } }));
      check('Partiel : 2e BL à 5 refusé (6 + 5 > 10)', r.status === 409 && r.body.code === 'RESTE_DEPASSE', r.body);
      r = await api('POST', `/ventes/${bcP._id}/transformer`, o({ body: { type: 'FACTURE' } }));
      check('Partiel : 3e transformation refusée (tout est repris par les brouillons)', r.status === 409 && r.body.code === 'DEJA_TRANSFORME', r.body);
      const s0 = await qCh();
      r = await api('POST', `/ventes/${bl1._id}/valider`, o());
      let bcEtat = await get(bcP._id);
      check('Partiel : BL 6 validé → stock −6, BC « partiellement livré » (toujours en cours)',
        r.status === 200 && (await qCh()) === s0 - 6 && bcEtat.statut === 'valide' && bcEtat.transformePartiel === true, { s: r.status, statut: bcEtat.statut, p: bcEtat.transformePartiel });
      const av = bcEtat.avancement?.lignes?.[String(bcP.lignes[0]._id)];
      check('Partiel : avancement de la ligne = 6 livrés, 4 en brouillon, reste 0', av?.fait === 6 && av.enCours === 4 && av.reste === 0, bcEtat.avancement);
      r = await api('POST', `/ventes/${bcP._id}/annuler`, o({ body: { motif: 'test' } }));
      check('Partiel : BC avec un BL validé non annulable', r.status === 409, r.body);
      r = await api('POST', `/ventes/${bl2._id}/valider`, o());
      bcEtat = await get(bcP._id);
      check('Partiel : BL 4 validé → stock −10 au total, BC « transformé »',
        r.status === 200 && (await qCh()) === s0 - 10 && bcEtat.statut === 'transforme' && bcEtat.transformePartiel === false, { s: r.status, statut: bcEtat.statut });
      const soldeAvant = (await api('GET', `/reglements/solde/${S.cli._id}`, o())).body.data.solde;
      r = await api('POST', '/ventes/depuis', o({ body: { type: 'FACTURE', bls: [bl1._id, bl2._id] } }));
      const faP = r.body.data;
      check('Partiel : une facture reprend les 2 BL (6 + 4, stock déjà sorti)',
        r.status === 201 && faP.lignes.length === 2 && faP.lignes.every((l) => l.stockSorti && l.ligneOrigine), r.body);
      r = await api('POST', `/ventes/${faP._id}/valider`, o());
      const soldeApres = (await api('GET', `/reglements/solde/${S.cli._id}`, o())).body.data.solde;
      check('Partiel : facture 250 + timbre, AUCUN nouveau mouvement de stock, une seule créance',
        r.status === 200 && r.body.data.netAPayer === 251 && (await qCh()) === s0 - 10 && Math.round((soldeApres - soldeAvant) * 1000) === 251000,
        { s: r.status, net: r.body.data?.netAPayer, d: soldeApres - soldeAvant });
      r = await api('POST', `/ventes/${bl1._id}/transformer`, o({ body: { type: 'FACTURE' } }));
      check('Partiel : BL déjà facturé → refus', r.status === 409, r.body);

      // BL facturé en deux fois
      r = await api('POST', '/ventes', o({ body: { type: 'BL', client: S.cli._id, prixSaisis: 'TTC', lignes: [{ stock: ch, quantite: 5, prixUnitaire: 25 }] } }));
      const bl5 = r.body.data;
      await api('POST', `/ventes/${bl5._id}/valider`, o());
      const s1 = await qCh();
      r = await api('POST', `/ventes/${bl5._id}/transformer`, o({ body: { type: 'FACTURE' } }));
      let fa2a = r.body.data;
      r = await api('PUT', `/ventes/${fa2a._id}`, o({ body: { lignes: lignesPour(fa2a, 2).map((l, i) => ({ ...l, origineDocument: fa2a.lignes[i].origineDocument })) } }));
      fa2a = r.body.data;
      r = await api('POST', `/ventes/${fa2a._id}/valider`, o());
      let blEtat = await get(bl5._id);
      check('Partiel : BL de 5 facturé pour 2 → stock inchangé, BL partiellement facturé',
        r.status === 200 && fa2a.lignes[0].stockSorti === true && (await qCh()) === s1 && blEtat.statut === 'valide' && blEtat.transformePartiel, { s: r.status, statut: blEtat.statut });
      r = await api('POST', `/ventes/${bl5._id}/transformer`, o({ body: { type: 'FACTURE' } }));
      check('Partiel : 2e facture du BL = reste (3)', r.status === 201 && r.body.data.lignes[0].quantite === 3, r.body);
      await api('DELETE', `/ventes/${r.body.data._id}`, o());

      // Solder le reste
      r = await api('POST', `/ventes/${bl5._id}/solder`, o({ body: { motif: '' } }));
      check('Solder : motif obligatoire', r.status === 400, r.body);
      r = await api('POST', `/ventes/${bl5._id}/solder`, o({ body: { motif: 'Client ne veut plus le reste' } }));
      blEtat = await get(bl5._id);
      check('Solder : BL « transformé », reste abandonné', r.status === 200 && blEtat.statut === 'transforme' && !!blEtat.soldeLe, blEtat);
      r = await api('POST', `/ventes/${bl5._id}/transformer`, o({ body: { type: 'FACTURE' } }));
      check('Solder : plus de transformation possible', r.status === 409, r.body);

      // Deux validations simultanées : jamais plus que la commande
      r = await api('POST', '/ventes', o({ body: { type: 'BC', client: S.cli._id, prixSaisis: 'TTC', lignes: [{ stock: ch, quantite: 4, prixUnitaire: 25 }] } }));
      const bc4 = r.body.data;
      await api('POST', `/ventes/${bc4._id}/valider`, o());
      r = await api('POST', `/ventes/${bc4._id}/transformer`, o({ body: { type: 'BL' } }));
      const blA = r.body.data;
      await api('PUT', `/ventes/${blA._id}`, o({ body: { lignes: lignesPour(blA, 2) } }));
      r = await api('POST', `/ventes/${bc4._id}/transformer`, o({ body: { type: 'BL' } }));
      const blB = r.body.data;
      // Contournement simulé (écriture directe) : BL B passe à 3 → 2 + 3 > 4
      await runAsSystem(async () => DocumentVente.updateOne({ _id: blB._id }, { $set: { 'lignes.0.quantite': 3 } }).exec());
      const s2 = await qCh();
      const [va, vb] = await Promise.all([
        api('POST', `/ventes/${blA._id}/valider`, o()), api('POST', `/ventes/${blB._id}/valider`, o()),
      ]);
      const sorti = s2 - (await qCh());
      check('Concurrence : une seule des deux validations passe, jamais plus que la commande',
        [va.status, vb.status].filter((x) => x === 200).length === 1 && sorti <= 4 && (sorti === 2 || sorti === 3), { a: va.status, b: vb.status, sorti });
      const blOk = va.status === 200 ? blA : blB;
      r = await api('POST', `/ventes/${blOk._id}/annuler`, o({ body: { motif: 'erreur' } }));
      const bc4Etat = await get(bc4._id);
      check('Annulation du BL : stock rendu, BC de nouveau entièrement à livrer',
        r.status === 200 && (await qCh()) === s2 && bc4Etat.statut === 'valide' && bc4Etat.transformePartiel === false, { s: r.status, statut: bc4Etat.statut, p: bc4Etat.transformePartiel });
    }

    // ---------- Bon de commande FOURNISSEUR → facture d'achat ----------
    r = await api('POST', '/commandes-fournisseurs', o({ body: { fournisseur: 'Grossiste X', lignes: [{ stock: coque, quantite: 10, prixUnitaire: 35 }] } }));
    const bcf = r.body.data;
    check('BC fournisseur brouillon : TVA de l\'article, total HT 350', r.status === 201 && bcf.totalHT === 350 && bcf.lignes[0].tauxTVA === 19, r.body);
    const stockAvantBCF = (await qte()).quantite;
    r = await api('POST', `/commandes-fournisseurs/${bcf._id}/facturer`, o());
    check('BC fournisseur non validé : pas de facture (409)', r.status === 409, r.body);
    r = await api('POST', `/commandes-fournisseurs/${bcf._id}/valider`, o());
    check(`BCF-${year}-0002 validé (le 0001 vient du test de proposition d'achat) : stock inchangé`, r.status === 200 && r.body.data.numero === `BCF-${year}-0002` && (await qte()).quantite === stockAvantBCF, r.body);
    r = await api('POST', `/commandes-fournisseurs/${bcf._id}/facturer`, o());
    const depBCF = r.body.depense;
    check('BC fournisseur → facture d\'achat BROUILLON (10 × 35 HT)', r.status === 201 && r.body.data.statut === 'recue' && depBCF?.type === 'ACHAT' && depBCF.statut === 'brouillon' && depBCF.lignes[0].quantite === 10, r.body);
    r = await api('POST', `/commandes-fournisseurs/${bcf._id}/facturer`, o());
    check('Double transformation refusée (409)', r.status === 409, r.body);
    r = await api('POST', `/depenses/${depBCF._id}/validate`, o());
    check('Facture d\'achat validée : entrée en stock +10', r.status === 200 && (await qte()).quantite === stockAvantBCF + 10, r.body);
    r = await api('GET', '/commandes-fournisseurs', { token: tVend, boutique: A });
    check('BC fournisseur : accès refusé sans permission achats (403)', r.status === 403, r.status);
    r = await api('GET', '/reglements/synthese', o());
    check('Synthèse : tickets, marge articles nette des retours', r.body.data?.tickets?.nombre >= 4 && r.body.data.articles.marge > 0, r.body.data);

    // ---------- Caisse journalière ----------
    const params0 = (await api('GET', '/atelier/parametres', o())).body.data;
    await api('PUT', '/atelier/parametres', o({ body: { commerce: { ...params0.commerce, caisseObligatoire: true } } }));
    r = await api('POST', '/ventes/comptoir', c({ body: { lignes: [{ designation: 'Service', quantite: 1, prixUnitaire: 5 }], paiements: [{ mode: 'ESPECES', montant: 5 }] } }));
    check('Caisse obligatoire et fermée : espèces refusées (409)', r.status === 409 && r.body.code === 'CAISSE_FERMEE', r.body);
    r = await api('POST', '/ventes/comptoir', c({ body: { lignes: [{ designation: 'Service', quantite: 1, prixUnitaire: 5 }], paiements: [{ mode: 'CARTE', montant: 5 }] } }));
    check('Caisse fermée : carte acceptée', r.status === 201, r.body);
    r = await api('POST', '/caisse/ouvrir', c({ body: { fondInitial: 100 } }));
    check('Caissier sans permission caisse : ouverture refusée (403)', r.status === 403, r.status);
    r = await api('POST', '/caisse/ouvrir', o({ body: { fondInitial: 100 } }));
    const sess = r.body.data;
    check(`Ouverture caisse CA-${year}-0001 (fond 100)`, r.status === 201 && sess.numero === `CA-${year}-0001`, r.body);
    r = await api('POST', '/caisse/ouvrir', o({ body: { fondInitial: 0 } }));
    check('Deuxième caisse ouverte refusée (409)', r.status === 409, r.body);
    r = await api('POST', '/ventes/comptoir', c({ body: { lignes: [{ stock: coque, quantite: 1 }], paiements: [{ mode: 'ESPECES', montant: 150 }] } }));
    check('Vente espèces rattachée à la caisse (rendu 50)', r.status === 201 && String(r.body.data.reglements[0].sessionCaisse) === String(sess._id) && r.body.data.rendu === 50, r.body);
    await api('POST', '/ventes/comptoir', c({ body: { lignes: [{ designation: 'Service carte', quantite: 1, prixUnitaire: 5 }], paiements: [{ mode: 'CARTE', montant: 5 }] } }));
    r = await api('PUT', `/reparations/${S.r2._id}`, o({ body: { acompte: 30 } }));
    check('Acompte 30 saisi dans un dossier de réparation', r.status === 200, r.body);
    r = await api('POST', '/reglements', o({ body: { client: S.cli._id, mode: 'ESPECES', montant: 201, affectations: [{ document: fa3._id, montant: 201 }] } }));
    check('Règlement espèces 201 (reporté sur l\'acompte réparation)', r.status === 201, r.body);
    r = await api('POST', `/caisse/sessions/${sess._id}/mouvements`, o({ body: { type: 'SORTIE', categorie: 'depense', montant: 20, motif: 'Café' } }));
    check('Sortie « dépense » 20 → dépense créée', r.status === 201 && !!r.body.data.depense, r.body);
    r = await api('POST', `/caisse/sessions/${sess._id}/mouvements`, o({ body: { type: 'ENTREE', categorie: 'apport', montant: 10, motif: 'Monnaie' } }));
    const mvtEntree = r.body.data;
    r = await api('POST', `/caisse/sessions/${sess._id}/mouvements`, o({ body: { type: 'SORTIE', montant: 5000, motif: 'Trop' } }));
    check('Sortie supérieure aux espèces refusée', r.status === 400, r.body);
    r = await api('GET', '/caisse/courante', c());
    let calc = r.body.data?.calcul;
    check('Théorique = 100 + 301 espèces − 20 + 10 + 30 acompte dossier = 421 (pas de double compte)', calc?.theorique === 421 && calc.acomptesReparations === 30 && calc.encaissementsEspeces === 301, calc);
    check('Autres modes : carte du jour visible', calc?.autresModes?.CARTE > 0, calc?.autresModes);
    check('Origine des espèces : réparations 231 (facture réparation 201 + acompte 30), ventes 100', calc?.dontReparations === 231 && calc.dontVentes === 100, calc);
    await api('POST', `/caisse/mouvements/${mvtEntree._id}/annuler`, o({ body: { motif: 'erreur' } }));
    r = await api('GET', '/caisse/courante', o());
    calc = r.body.data?.calcul;
    check('Annulation de l\'entrée : théorique 411', calc?.theorique === 411, calc);
    r = await api('POST', `/caisse/sessions/${sess._id}/fermer`, o({ body: { comptage: [{ valeur: 50, quantite: 8 }, { valeur: 10, quantite: 1 }], fondLaisse: 100 } }));
    check('Fermeture : compté 410, écart −1, remise banque 310', r.body.data?.montantCompte === 410 && r.body.data.ecart === -1 && r.body.data.remiseBanque === 310, r.body);
    r = await api('POST', '/ventes/comptoir', c({ body: { lignes: [{ designation: 'Service', quantite: 1, prixUnitaire: 5 }], paiements: [{ mode: 'ESPECES', montant: 5 }] } }));
    check('Après fermeture : espèces refusées', r.status === 409, r.body);
    r = await api('POST', '/caisse/ouvrir', o({ body: { fondInitial: 100 } }));
    check('Nouvelle caisse : fond proposé = 100 laissé la veille', r.body.data?.fondPropose === 100, r.body);
    r = await api('POST', `/caisse/sessions/${sess._id}/rouvrir`, o({ body: { motif: 'test' } }));
    check('Réouverture d\'une ancienne session refusée', r.status === 409, r.body);
    await api('PUT', '/atelier/parametres', o({ body: { commerce: { ...params0.commerce, caisseObligatoire: false } } }));

    // ✅ Liste des tickets : articles avec leur référence ; recherche par code / référence d'article
    r = await api('GET', '/ventes?type=TICKET', o());
    check('Liste des tickets : articles vendus avec leur référence', (r.body.data || []).some((t) => (t.articles || []).some((a) => a.reference === 'COQ-0001')), r.body.data?.[0]);
    r = await api('GET', '/ventes?type=TICKET&search=coq1', o());
    check('Recherche d\'un ticket par la référence de l\'article', r.status === 200 && r.body.data.length > 0 && r.body.data.every((t) => t.articles.some((a) => a.reference === 'COQ-0001')), r.body.data?.map((t) => t.articles));

    // ---------- Rapport commercial ----------
    r = await api('GET', '/rapport-commercial', o());
    const rap = r.body.data;
    check('Rapport : 8 tickets (dont la vente du test catalogue)', rap?.ca?.tickets?.nombre === 8, rap?.ca);
    // ✅ §2.7 Statistiques et fiscalité séparées
    check('§2.7 : aucune TVA dans les statistiques commerciales', rap && rap.tva === undefined && rap._tva === undefined && !JSON.stringify(rap).includes('"deductible"'), Object.keys(rap || {}));
    check('§2.7 : statistiques principales (CA, marge, charges, résultat, encaissements, créances, alertes)',
      rap?.ca?.netHT !== undefined && rap.articles?.marge !== undefined && rap.resultat?.charges !== undefined && rap.resultat?.resultat !== undefined
      && rap.encaissements && rap.creances?.total !== undefined && rap.alertes?.stockSousSeuil !== undefined, { resultat: rap?.resultat, alertes: rap?.alertes });
    r = await api('GET', '/rapport-commercial/etat-tva', o());
    const etv = r.body.data;
    check('§2.7 : État TVA séparé (calculs conservés : nette = collectée − déductible, par taux)', r.status === 200 && Math.abs(etv.nette - (etv.collectee - etv.deductible)) < 0.0005 && etv.parTaux?.length > 0 && etv.documents?.length > 0, etv && { nette: etv.nette, c: etv.collectee, d: etv.deductible });
    r = await api('GET', '/rapport-commercial/etat-tva', { token: tVend, boutique: A });
    check('§2.7 : État TVA réservé au droit « etat_tva » (même avec les ventes)', r.status === 403, r.status);
    r = await api('GET', '/rapport-commercial/etat-tva?format=xlsx', o());
    check('§2.7 : export Excel de l\'État TVA', r.status === 200 && (r.headers.get('content-type') || '').includes('spreadsheet'), r.status);
    check('Rapport : écart de caisse −1, top articles', rap?.caisse?.totalEcarts === -1 && rap.articles.top[0]?.code === 'COQ1', rap?.caisse);
    r = await api('GET', '/rapport-commercial?format=xlsx', o());
    check('Export Excel du rapport', r.status === 200 && (r.headers.get('content-type') || '').includes('spreadsheet'), r.status);
    r = await api('GET', '/rapport-commercial', c());
    check('Caissier : pas d\'accès au rapport (403)', r.status === 403, r.status);

    // ---------- Tableau de bord Commerce + vue globale ----------
    r = await api('GET', '/rapport-commercial/tableau-de-bord', o());
    const tdb = r.body.data;
    check('Tableau de bord commerce (jour, mois, caisse, dernières ventes)', r.status === 200 && tdb.jour?.tickets?.nombre >= 1 && tdb.caisse?.ouverte === true && tdb.dernieresVentes.length > 0, tdb);
    r = await api('GET', '/rapport-commercial/global', o());
    const g = r.body.data?.totaux;
    check('Vue globale : réparations comptées une seule fois (CA dossiers 380, facturées 300 exclues du commerce)', g?.reparations?.ca === 380 && g.reparations.facturees === 300, g);
    check('Vue globale : total = atelier + commerce', g && Math.abs(g.total.ca - (g.reparations.ca + g.commerce.ca)) < 0.0005 && Math.abs(g.total.encaisse - (g.reparations.encaisse + g.commerce.encaisse)) < 0.0005, g);

    // ---------- Module commercial désactivable (formule SaaS) ----------
    const Organisation = req('src/models/Organisation');
    await runAsSystem(async () => Organisation.updateOne({ _id: S.org._id }, { $set: { 'modules.commercial': false } }).exec());
    r = await api('GET', '/ventes', o());
    check('Module désactivé : routes commerciales refusées (MODULE_INACTIF)', r.status === 403 && r.body.code === 'MODULE_INACTIF', r.body);
    r = await api('GET', '/caisse/courante', o());
    check('Module désactivé : caisse refusée', r.status === 403, r.status);
    r = await api('GET', '/reparations', o());
    check('Module désactivé : réparations toujours accessibles', r.status === 200, r.status);
    const lg = (await api('POST', '/auth/login', { body: { username: 'owner_v', password: 'secret123' } })).body;
    const orgInfo = lg.data?.user?.organisation || lg.user?.organisation || lg.data?.organisation;
    check('Connexion : modules de l\'organisation transmis au frontend', orgInfo?.modules?.commercial === false, lg.data || lg);
    await runAsSystem(async () => Organisation.updateOne({ _id: S.org._id }, { $set: { 'modules.commercial': true } }).exec());
    r = await api('GET', '/ventes', o());
    check('Module réactivé : accès rétabli', r.status === 200, r.status);

    // ---------- Prix commerce TTC indépendant du réglage atelier ----------
    r = await api('PUT', '/atelier/parametres', o({ body: { prixTTC: false, tauxTVA: 19 } }));
    check('Atelier : prix de réparation/articles saisis HT', r.status === 200, r.body);
    r = await api('POST', '/stock', o({ body: { categorie: S.cat._id, typeArticle: S.ta2._id, marque: S.mar._id, quantite: 5, prixIndicatif: 100, coutUnitaire: 20, code: 'TTC1', usage: 'vente' } }));
    const art = r.body.data?._id;
    r = await api('POST', '/ventes/comptoir', o({ body: { lignes: [{ stock: art, quantite: 1 }], paiements: [{ mode: 'ESPECES', montant: 200 }] } }));
    const lt = r.body.data?.ticket;
    check('Comptoir (commerce TTC par défaut, atelier HT) : prix saisis TTC, article 100 HT → 119 TTC', lt?.prixSaisis === 'TTC' && lt.lignes?.[0]?.prixUnitaire === 119 && lt.netAPayer === 119, lt);
    r = await api('PUT', '/atelier/parametres', o({ body: { commerce: { prixTTC: false } } }));
    r = await api('POST', '/ventes/comptoir', o({ body: { lignes: [{ stock: art, quantite: 1 }], paiements: [{ mode: 'ESPECES', montant: 200 }] } }));
    const lh = r.body.data?.ticket;
    check('Commerce HT : prix saisis HT, 100 HT → net 119', lh?.prixSaisis === 'HT' && lh.lignes?.[0]?.prixUnitaire === 100 && lh.netAPayer === 119, lh);

    // ---------- Règlement daté « aujourd'hui » (date seule du formulaire) : après le ticket ----------
    const n = new Date();
    const auj = `${n.getFullYear()}-${String(n.getMonth() + 1).padStart(2, '0')}-${String(n.getDate()).padStart(2, '0')}`;
    r = await api('POST', '/ventes/comptoir', o({ body: { client: S.cli2._id, lignes: [{ stock: art, quantite: 1 }], paiements: [{ mode: 'ESPECES', montant: 25 }] } }));
    const tkA = r.body.data?.ticket;
    r = await api('POST', '/reglements', o({ body: { client: S.cli2._id, mode: 'ESPECES', montant: 5, date: auj, affectations: [{ document: tkA?._id, montant: 5 }] } }));
    const rgA = r.body.data;
    check('Règlement daté du jour : heure réelle, après le ticket (ordre du relevé)', !!rgA && new Date(rgA.date) >= new Date(tkA.date), { ticket: tkA?.date, reglement: rgA?.date, status: r.status, body: r.body });

    // ---------- Remises : par ligne (% / montant) + globale, calculs exacts ----------
    // L1 : 2 × 100 TTC, TVA 19, −10 % → 180 ; L2 : 1 × 50 TTC, TVA 7, −5 DT → 45 ; total 225
    // Remise globale 10 % = 22,5 → répartie 18 / 4,5 → 162 et 40,5 TTC
    // HT : 162/1,19 = 136,134 (TVA 25,866) ; 40,5/1,07 = 37,850 (TVA 2,650) → HT 173,984, TVA 28,516, TTC 202,5 (+ timbre 1)
    const lignesRem = [
      { designation: 'Prestation A', quantite: 2, prixUnitaire: 100, tauxTVA: 19, remiseType: 'pct', remisePct: 10 },
      { designation: 'Prestation B', quantite: 1, prixUnitaire: 50, tauxTVA: 7, remiseType: 'montant', remiseMontant: 5 },
    ];
    r = await api('POST', '/ventes', o({ body: { type: 'FACTURE', client: S.cli2._id, prixSaisis: 'TTC', remiseGlobaleType: 'pct', remiseGlobaleValeur: 10, lignes: lignesRem } }));
    const faR = r.body.data;
    check('Remises : avant remise 225, remise globale 22,5, HT 173,984, TVA 28,516, net 203,5',
      r.status === 201 && faR.totalAvantRemise === 225 && faR.remiseGlobaleMontant === 22.5 && faR.totalHT === 173.984 && faR.totalTVA === 28.516 && faR.netAPayer === 203.5, faR);
    check('Remises : TVA par taux exacte (19 % : 136,134 / 25,866 ; 7 % : 37,850 / 2,650)',
      JSON.stringify(faR?.tvaParTaux) === JSON.stringify([{ taux: 7, base: 37.85, montant: 2.65 }, { taux: 19, base: 136.134, montant: 25.866 }]), faR?.tvaParTaux);
    // ✅ Même résultat avec le calcul de l'interface (components/commercial/calculs.js)
    // Dossier du frontend : "safiplus_frontend" ou "frontend" selon le poste
    const frontDir = ['safiplus_frontend', 'frontend'].map((d) => require('path').join(BACK, '..', d))
      .find((d) => require('fs').existsSync(require('path').join(d, 'src/components/commercial/calculs.js')));
    const front = await import(require('url').pathToFileURL(require('path').join(frontDir, 'src/components/commercial/calculs.js')).href);
    const tf = front.calcTotaux(lignesRem, 'TTC', 1, { type: 'pct', valeur: 10 });
    check('Interface = serveur (HT, TVA, net, remise)', tf.ht === 173.984 && tf.tva === 28.516 && tf.net === 203.5 && tf.remise === 22.5, tf);
    r = await api('PUT', `/ventes/${faR._id}`, o({ body: { remiseGlobaleType: 'montant', remiseGlobaleValeur: 300 } }));
    check('Remise globale > total refusée (400)', r.status === 400, r.body);
    r = await api('PUT', `/ventes/${faR._id}`, o({ body: { lignes: [{ designation: 'X', quantite: 1, prixUnitaire: 10, remiseType: 'montant', remiseMontant: 11 }] } }));
    check('Remise de ligne > montant refusée (400)', r.status === 400, r.body);
    r = await api('PUT', `/ventes/${faR._id}`, o({ body: { remiseGlobaleType: 'montant', remiseGlobaleValeur: 22.5 } }));
    check('Remise globale 22,5 DT = même résultat que 10 %', r.status === 200 && r.body.data.netAPayer === 203.5, r.body.data);
    r = await api('POST', `/ventes/${faR._id}/valider`, o());
    check('Facture remisée validée : net 203,5 conservé', r.status === 200 && r.body.data.netAPayer === 203.5, r.body);
    r = await api('POST', `/ventes/${faR._id}/avoir`, o());
    check('Avoir de la facture remisée : 202,5 (remises reprises, sans timbre)', r.status === 201 && r.body.data.netAPayer === 202.5, r.body.data);
    await api('DELETE', `/ventes/${r.body.data._id}`, o());

    // ---------- Remises sur facture d'achat : coût de revient juste ----------
    // L1 : 2 × 50 HT, −10 % → 90 ; L2 libre 100 HT −10 DT → 90 ; remise globale 18 DT → 81 / 81
    r = await api('POST', '/depenses', o({ body: {
      type: 'ACHAT', fournisseur: 'Remises SA', remiseGlobaleType: 'montant', remiseGlobaleValeur: 18,
      lignes: [
        { stock: coque, quantite: 2, prixUnitaire: 50, tauxTVA: 19, remiseType: 'pct', remisePct: 10 },
        { designation: 'Accessoires', quantite: 1, prixUnitaire: 100, tauxTVA: 19, remiseType: 'montant', remise: 10 },
      ],
    } }));
    const acR = r.body.data;
    check('Achat remisé : HT 162, TVA 30,78, total 192,78, remise globale 18',
      r.status === 201 && acR.montantHT === 162 && acR.montantTVA === 30.78 && acR.montant === 192.78 && acR.remiseGlobaleMontant === 18, acR);
    check('Achat remisé : coût de revient unitaire de l\'article = 81 / 2 = 40,5', acR?.lignes?.[0]?.coutUnitaireRevient === 40.5 && acR.lignes[0].remise === 10, acR?.lignes);
    r = await api('POST', '/depenses', o({ body: { type: 'ACHAT', remiseGlobaleType: 'montant', remiseGlobaleValeur: 999, lignes: [{ designation: 'Y', quantite: 1, prixUnitaire: 10 }] } }));
    check('Achat : remise globale > total refusée', r.status >= 400, r.status);

    // ---------- Caisse : mode des acomptes, dépenses en espèces, lien avec la clôture journalière ----------
    const round3 = (v) => Math.round(v * 1000) / 1000;
    const courante = async () => (await api('GET', '/caisse/courante', o())).body.data;
    let cs = await courante();
    check('Fin de suite : une caisse est ouverte', !!cs?._id, cs);

    // ---------- ACHATS lot B : réception partielle → facture → dette → règlement → retour ----------
    {
      const Stock = req('src/models/Stock');
      const art = async (id) => runAsSystem(async () => Stock.findById(id).lean().exec());
      r = await api('POST', '/atelier/fournisseurs', o({ body: { nom: 'Grossiste Lot B' } }));
      const fr = r.body.data?._id;
      r = await api('POST', '/stock', o({ body: { designation: 'Ecouteur filaire LB', typeArticle: S.ta2._id, usage: 'vente', prixVente: 20, quantite: 2, coutUnitaire: 5 } }));
      const ec = r.body.data._id;
      const q0 = (await art(ec)).quantite;
      r = await api('POST', '/commandes-fournisseurs', o({ body: { fournisseurRef: fr, lignes: [{ stock: ec, quantite: 100, prixUnitaire: 4 }] } }));
      const cmd = r.body.data;
      await api('POST', `/commandes-fournisseurs/${cmd._id}/valider`, o());
      r = await api('POST', `/commandes-fournisseurs/${cmd._id}/receptionner`, o({ body: { lignes: [{ ligne: cmd.lignes[0]._id, quantite: 60 }] } }));
      const brf1 = r.body.data;
      check('Achat : réception partielle 60/100 → BRF, stock +60', r.status === 201 && /^BRF-/.test(brf1?.numero) && (await art(ec)).quantite === q0 + 60, r.body);
      r = await api('GET', `/commandes-fournisseurs/${cmd._id}`, o());
      const av1 = r.body.data?.avancement?.[cmd.lignes[0]._id];
      check('Achat : BC « reçu en partie » (60 reçus, 40 restants)', r.body.data?.statut === 'valide' && r.body.data.receptionPartielle === true && av1?.recu === 60 && av1.reste === 40, r.body.data);
      r = await api('POST', `/commandes-fournisseurs/${cmd._id}/receptionner`, o({ body: { lignes: [{ ligne: cmd.lignes[0]._id, quantite: 50 }] } }));
      check('Achat : réception de 50 refusée (reste 40)', r.status === 409 && r.body.code === 'RESTE_DEPASSE', r.body);
      r = await api('POST', `/commandes-fournisseurs/${cmd._id}/annuler`, o({ body: { motif: 'x' } }));
      check('Achat : BC déjà reçu en partie non annulable', r.status === 409, r.body);
      r = await api('POST', `/commandes-fournisseurs/${cmd._id}/facturer`, o());
      let fa1 = r.body.depense;
      check('Achat : facture brouillon depuis la réception (60, stock déjà entré)', r.status === 201 && fa1?.lignes?.[0]?.quantite === 60 && fa1.lignes[0].stockEntre === true, r.body);
      const lignesFa = (q, pu) => fa1.lignes.map((l) => ({ stock: l.stock, designation: l.designation, quantite: q, prixUnitaire: pu, tauxTVA: l.tauxTVA, receptionLigne: l.receptionLigne }));
      r = await api('PUT', `/depenses/${fa1._id}`, o({ body: { lignes: lignesFa(50, 4.5) } }));
      check('Achat : quantité reçue non modifiable sur la facture', r.status === 409, r.body);
      r = await api('PUT', `/depenses/${fa1._id}`, o({ body: { lignes: lignesFa(60, 4.5), paiementDiffere: true } }));
      check('Achat : prix facturé 4,5 (au lieu de 4) et facture à crédit', r.status === 200 && r.body.data.paiementDiffere === true && r.body.data.lignes[0].stockEntre === true, r.body);
      fa1 = r.body.data;
      const cmpAvant = (await art(ec)).cmp;
      r = await api('POST', `/depenses/${fa1._id}/validate`, o());
      const apres = await art(ec);
      check('Achat : facture validée → AUCUNE nouvelle entrée, coût corrigé (CMP ↑, dernier achat 4,5)',
        r.status === 200 && apres.quantite === q0 + 60 && apres.cmp > cmpAvant && apres.dernierCoutAchat === 4.5, { s: r.status, q: apres.quantite, cmpAvant, cmp: apres.cmp });
      r = await api('POST', `/achats/receptions/${brf1._id}/annuler`, o({ body: { motif: 'x' } }));
      check('Achat : réception facturée non annulable', r.status === 409, r.body);
      r = await api('POST', `/commandes-fournisseurs/${cmd._id}/receptionner`, o({ body: {} }));
      check('Achat : réception du reste (40) → BC « reçu »', r.status === 201 && r.body.data.lignes[0].quantite === 40
        && (await api('GET', `/commandes-fournisseurs/${cmd._id}`, o())).body.data.statut === 'recue', r.body);
      r = await api('POST', `/commandes-fournisseurs/${cmd._id}/facturer`, o());
      const fa2 = r.body.depense;
      await api('PUT', `/depenses/${fa2._id}`, o({ body: { modePaiement: 'VIREMENT' } })); // hors caisse
      await api('POST', `/depenses/${fa2._id}/validate`, o());
      check('Achat : stock total +100, une seule entrée par unité', (await art(ec)).quantite === q0 + 100, (await art(ec)).quantite);
      r = await api('POST', `/commandes-fournisseurs/${cmd._id}/facturer`, o());
      check('Achat : plus rien à facturer → refus', r.status === 409, r.body);

      // Dette fournisseur
      const du1 = 321.3; // 60 × 4,5 HT × 1,19 (facture à crédit) ; la 2e facture est payée comptant
      const solde = async () => (await api('GET', `/achats/dettes/${fr}`, o())).body.data;
      let sf = await solde();
      check('Dette : seule la facture à crédit est due (321,3)', sf?.solde === du1 && sf.aPayer === du1, sf);
      r = await api('GET', '/achats/dettes', o());
      check('Dette : fournisseur listé dans « ce que je dois »', r.body.data?.fournisseurs?.some((x) => String(x.fournisseur._id) === String(fr) && x.solde === du1), r.body.data);
      r = await api('POST', '/achats/reglements', o({ body: { fournisseurRef: fr, montant: 400, mode: 'CHEQUE' } }));
      check('Règlement supérieur à la dette refusé', r.status === 400, r.body);
      r = await api('POST', '/achats/reglements', o({ body: { fournisseurRef: fr, montant: 100, mode: 'CHEQUE', reference: 'CH-1' } }));
      const reg1 = r.body.data;
      sf = await solde();
      check('Règlement 100 par chèque : reste 221,3', r.status === 201 && /^RF-/.test(reg1.numero) && sf.solde === 221.3, { s: r.status, solde: sf.solde });
      r = await api('POST', `/depenses/${fa1._id}/annuler`, o({ body: { motif: 'x' } }));
      check('Facture d\'achat réglée en partie : annulation refusée', r.status === 409, r.body);

      // Retour / avoir fournisseur
      r = await api('POST', `/achats/factures/${fa1._id}/retour`, o({ body: { nature: 'retour', motif: 'Défectueux', lignes: [{ ligne: fa1.lignes[0]._id, quantite: 10 }] } }));
      sf = await solde();
      check('Retour 10 écouteurs : stock −10, dette −53,55', r.status === 201 && r.body.data.montant === 53.55 && (await art(ec)).quantite === q0 + 90 && sf.solde === 167.75, { s: r.status, b: r.body, solde: sf.solde });
      r = await api('POST', `/achats/factures/${fa1._id}/retour`, o({ body: { nature: 'retour', motif: 'x', lignes: [{ ligne: fa1.lignes[0]._id, quantite: 60 }] } }));
      check('Retour de plus que la quantité restante (50) refusé', r.status === 409 && r.body.code === 'RETOUR_DEPASSE', r.body);
      r = await api('POST', `/achats/factures/${fa1._id}/retour`, o({ body: { nature: 'avoir', motif: 'x', montant: 1000 } }));
      check('Avoir supérieur à la facture refusé', r.status === 400, r.body);
      r = await api('POST', `/achats/reglements/${reg1._id}/annuler`, o({ body: { motif: 'chèque rejeté' } }));
      sf = await solde();
      check('Annulation du règlement : la dette remonte (267,75)', r.status === 200 && sf.solde === 267.75, sf.solde);
      r = await api('POST', `/achats/factures/${fa2._id}/retour`, o({ body: { nature: 'avoir', motif: 'Remise de fin de mois', montant: 20 } }));
      sf = await solde();
      check('Avoir 20 sur une facture payée comptant : crédit déduit du solde (247,75)', r.status === 201 && sf.solde === 247.75, sf.solde);
      r = await api('POST', '/achats/reglements', o({ body: { fournisseurRef: fr, sens: 'REMBOURSEMENT', montant: 10, mode: 'ESPECES' } }));
      check('Remboursement fournisseur refusé tant qu\'on lui doit plus que son crédit', r.status === 400, r.body);

      // Caisse : paiement fournisseur en espèces
      const theoA = (await courante()).calcul.theorique;
      r = await api('POST', '/achats/reglements', o({ body: { fournisseurRef: fr, montant: 50, mode: 'ESPECES' } }));
      const theoB = (await courante()).calcul.theorique;
      check('Paiement fournisseur 50 en espèces : sort de la caisse', r.status === 201 && round3(theoA - theoB) === 50, { theoA, theoB });
      await api('POST', `/achats/reglements/${r.body.data._id}/annuler`, o({ body: { motif: 'test' } }));
      check('Annulation : la caisse revient', (await courante()).calcul.theorique === theoA);

      // ✅ Option « les paiements aux fournisseurs ne passent pas par la caisse »
      const pcH = (await api('GET', '/atelier/parametres', o())).body.data;
      await api('PUT', '/atelier/parametres', o({ body: { commerce: { ...pcH.commerce, fournisseursHorsCaisse: true } } }));
      r = await api('POST', '/achats/reglements', o({ body: { fournisseurRef: fr, montant: 50, mode: 'ESPECES' } }));
      const regH = r.body.data;
      check('Option hors caisse : paiement fournisseur en espèces, la caisse ne bouge pas', r.status === 201 && (await courante()).calcul.theorique === theoA, (await courante()).calcul);
      r = await api('POST', '/depenses', o({ body: { type: 'ACHAT', modePaiement: 'ESPECES', lignes: [{ designation: 'Fourniture HC', quantite: 1, prixUnitaire: 10, tauxTVA: 0 }] } }));
      const faH = r.body.data;
      r = await api('POST', `/depenses/${faH._id}/validate`, o());
      check('Option hors caisse : facture d\'achat payée en espèces, la caisse ne bouge pas', r.status === 200 && (await courante()).calcul.theorique === theoA, (await courante()).calcul);
      await api('POST', `/achats/reglements/${regH._id}/annuler`, o({ body: { motif: 'test' } }));
      await api('POST', `/depenses/${faH._id}/annuler`, o({ body: { motif: 'test' } }));
      await api('PUT', '/atelier/parametres', o({ body: { commerce: { ...pcH.commerce, fournisseursHorsCaisse: false } } }));
      check('Option retirée : la caisse redevient comme avant', (await courante()).calcul.theorique === theoA);
    }

    // ---------- ACHATS : livraisons du mois sans bon de commande → une facture à la fin du mois ----------
    {
      const Stock = req('src/models/Stock');
      const art = async (id) => runAsSystem(async () => Stock.findById(id).lean().exec());
      r = await api('POST', '/atelier/fournisseurs', o({ body: { nom: 'Grossiste Mensuel' } }));
      const fm = r.body.data?._id;
      r = await api('POST', '/atelier/fournisseurs', o({ body: { nom: 'Autre Grossiste' } }));
      const fx = r.body.data?._id;
      r = await api('POST', '/stock', o({ body: { designation: 'Telephone LM', typeArticle: S.ta2._id, usage: 'vente', prixVente: 150, quantite: 0, tauxTVA: 19 } }));
      const tel = r.body.data._id;
      r = await api('POST', '/achats/receptions', o({ body: { lignes: [{ stock: tel, quantite: 1, prixUnitaire: 100 }] } }));
      check('Réception directe : fournisseur obligatoire', r.status === 400, r.body);
      r = await api('POST', '/achats/receptions', o({ body: { fournisseurRef: fm, referenceFournisseur: 'BL-17', lignes: [{ stock: tel, quantite: 3, prixUnitaire: 100 }] } }));
      const rd1 = r.body.data;
      check('Réception directe 3 téléphones : BRF sans bon de commande, stock +3 tout de suite',
        r.status === 201 && /^BRF-/.test(rd1?.numero) && rd1.commande === null && rd1.referenceFournisseur === 'BL-17' && (await art(tel)).quantite === 3, r.body);
      r = await api('POST', '/achats/receptions', o({ body: { fournisseurRef: fm, lignes: [{ stock: tel, quantite: 1, prixUnitaire: 100 }] } }));
      const rd2 = r.body.data;
      check('2e livraison une semaine plus tard : stock +1 (4)', r.status === 201 && (await art(tel)).quantite === 4, r.body);
      r = await api('POST', '/achats/receptions', o({ body: { fournisseurRef: fx, lignes: [{ stock: tel, quantite: 1, prixUnitaire: 90 }] } }));
      const rdx = r.body.data;
      const ttc = (ht) => Math.round(ht * (1 + rd1.lignes[0].tauxTVA / 100) * 1000) / 1000;
      r = await api('GET', '/achats/dettes', o());
      const ligneFm = r.body.data?.fournisseurs?.find((x) => String(x.fournisseur._id) === String(fm));
      check('« Ce que je dois » : reçu non facturé 4 × 100 HT TTC, aucune dette facturée',
        ligneFm?.nonFacture === ttc(400) && ligneFm.nbNonFacturees === 2 && ligneFm.solde === 0, ligneFm);
      r = await api('GET', `/achats/receptions?fournisseur=${fm}&statut=aFacturer`, o());
      check('Liste des réceptions à facturer du fournisseur : 2', r.status === 200 && r.body.data?.length === 2, r.body);
      r = await api('POST', '/achats/receptions/facturer', o({ body: { receptions: [rd1._id, rdx._id] } }));
      check('Facture regroupée : deux fournisseurs différents refusés', r.status === 409, r.body);
      r = await api('POST', '/achats/receptions/facturer', o({ body: { receptions: [rd1._id, rd2._id] } }));
      const fm1 = r.body.data;
      check('Facture du mois : un brouillon avec les 2 livraisons (déjà en stock)',
        r.status === 201 && fm1?.statut === 'brouillon' && fm1.lignes.length === 2 && fm1.lignes.every((l) => l.stockEntre) && /BL-17/.test(fm1.observation), r.body);
      r = await api('POST', '/achats/receptions/facturer', o({ body: { receptions: [rd2._id] } }));
      check('Réception déjà facturée : refus', r.status === 409, r.body);
      r = await api('PUT', `/depenses/${fm1._id}`, o({ body: { paiementDiffere: true, modePaiement: 'VIREMENT' } }));
      r = await api('POST', `/depenses/${fm1._id}/validate`, o());
      check('Facture du mois validée : aucune nouvelle entrée (stock 5 = 3 + 1 + 1 chez un autre grossiste)', r.status === 200 && (await art(tel)).quantite === 5, r.body);
      r = await api('GET', `/achats/dettes/${fm}`, o());
      check('Dette : 4 téléphones à crédit, plus rien de non facturé', r.body.data?.solde === ttc(400) && r.body.data.nonFacture === 0 && r.body.data.receptionsNonFacturees.length === 0, r.body.data);
      // Brouillon supprimé : la réception redevient « à facturer »
      r = await api('POST', '/achats/receptions/facturer', o({ body: { receptions: [rdx._id] } }));
      await api('DELETE', `/depenses/${r.body.data._id}`, o());
      r = await api('GET', `/achats/receptions?fournisseur=${fx}&statut=aFacturer`, o());
      check('Brouillon supprimé : la réception est de nouveau à facturer', r.body.data?.length === 1, r.body);
      r = await api('POST', `/achats/receptions/${rdx._id}/annuler`, o({ body: { motif: 'erreur' } }));
      check('Réception directe annulée : la marchandise ressort (stock 4)', r.status === 200 && (await art(tel)).quantite === 4, r.body);
      // Ajouter des articles au même bon de livraison (pas encore facturé)
      r = await api('POST', `/achats/receptions/${rd1._id}/lignes`, o({ body: { lignes: [{ stock: tel, quantite: 1, prixUnitaire: 100 }] } }));
      check('Bon de livraison déjà facturé : ajout refusé', r.status === 409, r.body);
      r = await api('POST', '/achats/receptions', o({ body: { fournisseurRef: fm, lignes: [{ stock: tel, quantite: 1, prixUnitaire: 100 }] } }));
      const rd3 = r.body.data;
      r = await api('POST', `/achats/receptions/${rd3._id}/lignes`, o({ body: { lignes: [{ stock: tel, quantite: 2, prixUnitaire: 95 }, { designation: 'Frais de port', quantite: 1, prixUnitaire: 7 }] } }));
      check('Ajout au même bon : 3 lignes, seules les nouvelles entrent en stock (4 + 1 + 2 = 7), total HT 297',
        r.status === 200 && r.body.data?.lignes?.length === 3 && r.body.data.totalHT === 297 && (await art(tel)).quantite === 7, r.body);
      r = await api('POST', `/achats/receptions/${rd3._id}/lignes`, o({ body: { lignes: [] } }));
      check('Ajout sans article refusé', r.status === 400, r.body);
      r = await api('POST', `/achats/receptions/${rd3._id}/annuler`, o({ body: { motif: 'test' } }));
      check('Annulation du bon complété : tout ressort (stock 4)', r.status === 200 && (await art(tel)).quantite === 4, r.body);
      // Facture d'achat comme une facture de vente : timbre fiscal, échéance, conditions
      r = await api('POST', '/depenses', o({ body: { type: 'ACHAT', fournisseurRef: fm, timbreFiscal: 1, dateEcheance: '2027-01-31', conditionsPaiement: '30 jours',
        lignes: [{ stock: tel, quantite: 1, prixUnitaire: 100, tauxTVA: 19 }] } }));
      check('Facture d\'achat : timbre 1 ajouté au net (120), coût du stock inchangé (100), échéance et conditions gardées',
        r.status === 201 && r.body.data.montant === 120 && r.body.data.montantHT === 100 && r.body.data.lignes[0].coutUnitaireRevient === 100
        && r.body.data.conditionsPaiement === '30 jours' && /^2027-01-31/.test(r.body.data.dateEcheance), r.body);
      const faT = r.body.data;
      r = await api('PUT', `/depenses/${faT._id}`, o({ body: { timbreFiscal: 0 } }));
      check('Timbre retiré : net 119', r.status === 200 && r.body.data.montant === 119, r.body);
      r = await api('GET', '/achats/compteurs', o());
      check('Compteurs des onglets Achats (brouillons, bons à facturer)', r.status === 200 && r.body.data.factures >= 1 && typeof r.body.data.livraisons === 'number', r.body);
      r = await api('GET', '/achats/avoirs', o());
      check('Liste des retours & avoirs fournisseur', r.status === 200 && r.body.data.length >= 1 && r.body.data[0].fournisseurRef?.nom, r.body);
      await api('DELETE', `/depenses/${faT._id}`, o());

      // ✅ Avance au fournisseur sur un bon de livraison pas encore facturé (100 reçus, 20 payés)
      r = await api('POST', '/achats/receptions', o({ body: { fournisseurRef: fm, lignes: [{ designation: 'Article A', quantite: 2, prixUnitaire: 50, tauxTVA: 0 }] } }));
      const blA = r.body.data;
      r = await api('POST', `/achats/receptions/${blA._id}/avance`, o({ body: { montant: 120, mode: 'ESPECES' } }));
      check('Avance supérieure au bon de livraison refusée', r.status === 400, r.body);
      const theoAv = (await courante()).calcul.theorique;
      r = await api('POST', `/achats/receptions/${blA._id}/avance`, o({ body: { montant: 20, mode: 'CHEQUE', reference: 'CH-77' } }));
      const avA = r.body.data;
      check('Avance 20 par chèque sur le bon (hors caisse espèces)', r.status === 201 && avA.reception === blA._id && (await courante()).calcul.theorique === theoAv, r.body);
      r = await api('GET', `/achats/receptions?fournisseur=${fm}&statut=aFacturer`, o());
      const ligneA = (r.body.data || []).find((x) => x._id === blA._id);
      check('Bon de livraison : avance 20, reste à payer 80', ligneA?.avance === 20 && ligneA.resteAPayer === 80, ligneA);
      r = await api('GET', '/achats/dettes', o());
      const dA = r.body.data?.fournisseurs?.find((x) => String(x.fournisseur._id) === String(fm));
      check('« Ce que je dois » : avance 20 déduite du reçu non facturé', dA?.avances === 20 && dA.resteNonFacture === round3(dA.nonFacture - 20), dA);
      r = await api('POST', `/achats/receptions/${blA._id}/annuler`, o({ body: { motif: 'x' } }));
      check('Bon avec avance : annulation refusée tant que l\'avance existe', r.status === 409, r.body);
      r = await api('POST', '/achats/receptions/facturer', o({ body: { receptions: [blA._id] } }));
      const faA = r.body.data;
      check('Facture du mois : avance reprise (payé 20) et facture à crédit', r.status === 201 && faA.montantRegle === 20 && faA.paiementDiffere === true, r.body);
      r = await api('PUT', `/depenses/${faA._id}`, o({ body: { paiementDiffere: false } }));
      check('Facture avec avance : passage au comptant refusé', r.status === 409, r.body);
      r = await api('POST', `/depenses/${faA._id}/validate`, o());
      r = await api('GET', `/achats/factures/${faA._id}/suivi`, o());
      check('Facture finalisée : dû 100, payé 20, reste 80', r.body.data?.paiement?.du === 100 && r.body.data.paiement.regle === 20 && r.body.data.paiement.reste === 80, r.body.data?.paiement);
      // Brouillon supprimé : l'avance redevient libre sur le bon
      r = await api('POST', '/achats/receptions', o({ body: { fournisseurRef: fm, lignes: [{ designation: 'Article B', quantite: 1, prixUnitaire: 30, tauxTVA: 0 }] } }));
      const blB = r.body.data;
      r = await api('POST', `/achats/receptions/${blB._id}/avance`, o({ body: { montant: 10, mode: 'VIREMENT' } }));
      const avB = r.body.data;
      r = await api('POST', '/achats/receptions/facturer', o({ body: { receptions: [blB._id] } }));
      await api('DELETE', `/depenses/${r.body.data._id}`, o());
      r = await api('GET', `/achats/receptions?fournisseur=${fm}&statut=aFacturer`, o());
      check('Brouillon supprimé : l\'avance 10 revient sur le bon de livraison', (r.body.data || []).find((x) => x._id === blB._id)?.avance === 10, r.body.data);
      await api('POST', `/achats/reglements/${avB._id}/annuler`, o({ body: { motif: 'erreur' } }));
      r = await api('POST', `/achats/receptions/${blB._id}/annuler`, o({ body: { motif: 'test' } }));
      check('Avance annulée : le bon de livraison peut être annulé', r.status === 200, r.body);
    }
    cs = await courante();
    const theo0 = cs.calcul.theorique; const carte0 = cs.calcul.autresModes?.CARTE || 0;
    const ac0 = Number((await getRep(S.r2._id)).acompte) || 0;
    r = await api('PUT', `/reparations/${S.r2._id}`, o({ body: { acompte: ac0 + 15, modePaiementAcompte: 'CARTE' } }));
    cs = await courante();
    check('Acompte payé par carte : hors espèces, visible dans « Autres modes »',
      r.status === 200 && cs.calcul.theorique === theo0 && Math.abs(cs.calcul.autresModes.CARTE - carte0 - 15) < 0.0005, { theo0, c: cs.calcul });
    r = await api('PUT', `/reparations/${S.r2._id}`, o({ body: { acompte: ac0 + 20, modePaiementAcompte: 'ESPECES' } }));
    cs = await courante();
    check('Acompte en espèces : ajouté au théorique (+5)', cs.calcul.theorique === round3(theo0 + 5), cs.calcul);
    const repMode = await getRep(S.r2._id);
    const modsAc = (repMode.modifications || []).filter((m) => m.field === 'acompte').slice(-2).map((m) => m.modePaiement);
    check('Mode de chaque versement d\'acompte enregistré dans l\'historique du dossier', modsAc.join() === 'CARTE,ESPECES', modsAc);

    r = await api('POST', '/depenses', o({ body: { type: 'DIVERSE', categorieDiverse: 'Transport', motifDiverse: 'Taxi', montant: 12, modePaiement: 'ESPECES' } }));
    const depEsp = r.body.data;
    await api('POST', '/depenses', o({ body: { type: 'DIVERSE', categorieDiverse: 'Fourniture', montant: 7, modePaiement: 'CARTE' } }));
    cs = await courante();
    check('Dépense payée en espèces : retirée du théorique (−12), dépense par carte ignorée',
      cs.calcul.theorique === round3(theo0 + 5 - 12) && cs.calcul.depensesEspeces === 12 && cs.calcul.depensesDetails?.[0]?.libelle === 'Taxi', cs.calcul);
    await api('DELETE', `/depenses/${depEsp._id}`, o());
    cs = await courante();
    check('Dépense espèces supprimée : le théorique revient (+12)', cs.calcul.theorique === round3(theo0 + 5) && cs.calcul.depensesEspeces === 0, cs.calcul);
    await api('POST', '/depenses', o({ body: { type: 'DIVERSE', categorieDiverse: 'Transport', motifDiverse: 'Livraison', montant: 3, modePaiement: 'ESPECES' } }));
    cs = await courante();
    const theoFinal = cs.calcul.theorique;

    const today = new Date(); const p2 = (n) => String(n).padStart(2, '0');
    const jourTest = `${today.getFullYear()}-${p2(today.getMonth() + 1)}-${p2(today.getDate())}`;
    r = await api('POST', '/remuneration/clotures/jour', o({ body: { jour: jourTest } }));
    check('Clôture journalière refusée tant que la caisse est ouverte (CAISSE_OUVERTE)', r.status === 409 && r.body.code === 'CAISSE_OUVERTE', r.body);
    r = await api('POST', `/caisse/sessions/${cs._id}/fermer`, o({ body: { montantCompte: theoFinal, fondLaisse: 0 } }));
    check('Fermeture de la caisse : écart 0, dépenses espèces figées (3)', r.body.data?.ecart === 0 && r.body.data.totaux?.depensesEspeces === 3, r.body);
    r = await api('POST', '/remuneration/clotures/jour', o({ body: { jour: jourTest } }));
    check('Clôture journalière acceptée une fois la caisse fermée', r.status === 200 || r.status === 201, r.body);
    const cloJ = (await api('GET', '/remuneration/clotures', o())).body.data.find((x) => x.type === 'journaliere' && x.periode === jourTest);
    const cc = cloJ?.totaux?.caisse;
    check('Clôture : caisses du jour figées (2 sessions, écart total −1, dépenses espèces 3)',
      cc?.sessions?.length === 2 && cc.ecart === -1 && cc.depensesEspeces === 3 && cc.sessions[1].numero === cs.numero, cc);
    r = await api('POST', `/caisse/sessions/${cs._id}/rouvrir`, o({ body: { motif: 'test' } }));
    check('Caisse d\'une journée clôturée : réouverture refusée (PERIODE_CLOTUREE)', r.status === 409 && r.body.code === 'PERIODE_CLOTUREE', r.body);
    r = await api('POST', '/caisse/ouvrir', o({ body: { fondInitial: 0 } }));
    check('Journée clôturée : ouverture d\'une nouvelle caisse refusée', r.status === 409 && r.body.code === 'PERIODE_CLOTUREE', r.body);
    r = await api('POST', `/remuneration/clotures/${cloJ._id}/rouvrir`, o({ body: { motif: 'test' } }));
    r = await api('POST', `/caisse/sessions/${cs._id}/rouvrir`, o({ body: { motif: 'correction' } }));
    check('Clôture rouverte : la caisse peut de nouveau être rouverte', r.status === 200 && r.body.data?.statut === 'ouverte', r.body);

    // ---------- Réparations en retard : même résultat pour la cloche et la liste ----------
    // 2 réparations « en cours » anciennes (5 et 3 jours) + 1 récente (12 h)
    const Status = req('src/models/Status');
    const stEnCours = await runAsSystem(async () => Status.create({ organisation: S.org._id, label: 'En cours' }));
    S.enRetard1 = await S.mkRepRetard(stEnCours._id, 5);
    S.enRetard2 = await S.mkRepRetard(stEnCours._id, 3);
    S.recente = await S.mkRepRetard(stEnCours._id, 0.5);
    r = await api('GET', '/reparations/en-retard?heures=48', o());
    const cloche = r.body;
    const pgRet1 = (await api('GET', '/reparations?retard=1&heures=48&limit=1&page=1', o())).body;
    const pgRet2 = (await api('GET', '/reparations?retard=1&heures=48&limit=1&page=2', o())).body;
    const idsListe = [...(pgRet1.data || []), ...(pgRet2.data || [])].map((x) => String(x._id)).sort();
    const idsCloche = (cloche.data || []).map((x) => String(x._id)).sort();
    check('Retards : la cloche trouve les 2 réparations anciennes « en cours », pas la récente',
      cloche.total === 2 && idsCloche.includes(String(S.enRetard1._id)) && !idsCloche.includes(String(S.recente._id)), cloche);
    check('Retards : la liste filtrée par le serveur donne les mêmes réparations, sur toutes les pages (total 2, 1 par page)',
      pgRet1.pagination?.total === 2 && JSON.stringify(idsListe) === JSON.stringify(idsCloche), { p1: pgRet1.pagination, idsListe, idsCloche });
    const tous = (await api('GET', '/reparations?limit=200', o())).body.pagination?.total;
    check('Sans le mode retard : toutes les réparations restent listées', tous > 2, tous);

    // ---------- Suivi client public : lien secret vs ancien numéro ----------
    await runAsSystem(async () => Reparation.updateOne({ _id: S.r1._id }, { $unset: { suiviToken: 1 } }).exec());
    r = await api('GET', `/reparations/${S.r1._id}`, o());
    const tok = r.body.data?.suiviToken;
    check('Ancien dossier : code de suivi secret créé à l\'ouverture (16 caractères)', /^[A-Za-z0-9_-]{16}$/.test(tok || ''), r.body.data?.suiviToken);
    r = await api('GET', `/reparations/public/suivi/${tok}`);
    const pub = r.body.data;
    check('Lien secret : suivi complet (statut, montants, nom du client)', r.status === 200 && pub.restreint === false && typeof pub.reste === 'number' && pub.client?.nom === 'Client Pro', pub);
    check('Lien secret : téléphone masqué, ni adresse ni code fidélité ni téléphone en clair',
      pub?.client?.phoneMasque === '••••••01' && !('phone' in (pub.client || {})) && !('adresse' in (pub.client || {})) && !('codeFidelite' in (pub.client || {})), pub?.client);
    const rep1 = await getRep(S.r1._id);
    r = await api('GET', `/reparations/public/${encodeURIComponent(rep1.numero)}`);
    check('Ancien QR code (numéro devinable) : état seulement, aucune donnée personnelle ni montant',
      r.status === 200 && r.body.data.restreint === true && !r.body.data.client && r.body.data.prix === undefined && !!r.body.data.status, r.body.data);
    r = await api('GET', '/reparations/public/suivi/AAAAAAAAAAAAAAAAAAAAAA');
    check('Lien secret inconnu : 404', r.status === 404, r.status);
    const autre = await runAsSystem(async () => Reparation.findById(S.r2._id).select('suiviToken').lean().exec());
    check('Chaque dossier a son propre code', autre?.suiviToken && autre.suiviToken !== tok);

    // ---------- Produit de vente simple : nom libre, catégorie « Produits » par défaut ----------
    r = await api('POST', '/stock', o({ body: { designation: 'Chargeur 25W', typeArticle: S.ta2._id, usage: 'vente', prixVente: 30, quantite: 5, coutUnitaire: 12, code: 'ch25' } }));
    const ch25 = r.body.data;
    check('Produit simple créé sans catégorie : rangé dans « Produits »', r.status === 201 && ch25?.categorie?.nom === 'Produits' && ch25.designation === 'Chargeur 25W', r.body);
    r = await api('POST', '/stock', o({ body: { designation: 'Chargeur 65W', typeArticle: S.ta2._id, usage: 'vente', prixVente: 50, quantite: 3, coutUnitaire: 20 } }));
    const ch65 = r.body.data;
    check('Deux produits du même type sans marque coexistent (noms différents)', r.status === 201 && ch65?.categorie?._id === ch25?.categorie?._id, r.body);
    r = await api('POST', '/stock', o({ body: { designation: ' chargeur 25w ', typeArticle: S.ta._id, usage: 'vente', prixVente: 30 } }));
    check('Même nom (casse et espaces ignorés) : refusé (doublon)', r.status === 400 && /existe déjà/.test(r.body.message), r.body);
    r = await api('POST', '/stock', o({ body: { typeArticle: S.ta2._id, usage: 'vente', prixVente: 30 } }));
    check('Produit de vente sans désignation : refusé', r.status === 400, r.body);
    r = await api('POST', '/stock', o({ body: { designation: 'Autre', typeArticle: S.ta2._id, usage: 'vente', prixVente: 1, code: 'CH25' } }));
    check('Code-barres déjà utilisé : refusé', r.status === 400 && /déjà utilisé/.test(r.body.message), r.body);
    r = await api('GET', '/ventes/comptoir/articles?search=chargeur', o());
    check('Comptoir : produits trouvés et affichés sous leur désignation',
      (r.body.data || []).map((a) => a.designation).sort().join('|') === 'Chargeur 25W|Chargeur 65W', r.body.data);
    const idxStock = await mongoose.connection.db.collection('stocks').indexes();
    check('Index d\'unicité du stock migré (avec la désignation)',
      idxStock.some((i) => i.name === 'stock_combinaison_qualite_unique') && !idxStock.some((i) => i.name === 'stock_combinaison_unique') && !idxStock.some((i) => i.name === 'boutique_1_categorie_1_objet_1_typeArticle_1_marque_1_modele_1'), idxStock.map((i) => i.name));
    const qteVente = async (id) => (await api('GET', '/stock?usage=vente', o())).body.data.find((x) => x._id === id)?.quantite;

    // ---------- Retour client rapide (comptoir) ----------
    cs = await courante();
    const theoAvantRetour = cs.calcul.theorique;
    r = await api('POST', '/ventes/comptoir', o({ body: { prixSaisis: 'TTC', lignes: [{ stock: ch25._id, quantite: 2, prixUnitaire: 30 }], paiements: [{ mode: 'ESPECES', montant: 60 }] } }));
    check('Vente comptoir de 2 chargeurs (60)', r.status === 201 && r.body.data.ticket.netAPayer === 60, r.body);
    r = await api('POST', '/ventes/retour', o({ body: { nature: 'retour', lignes: [{ stock: ch25._id, quantite: 1 }] } }));
    check('Retour au « Client comptoir » sans remboursement : refusé (pas de crédit anonyme)', r.status === 400 && r.body.code === 'REMBOURSEMENT_REQUIS', r.body);
    r = await api('POST', '/ventes/retour', o({ key: 'ret-1', body: { nature: 'retour', lignes: [{ stock: ch25._id, quantite: 1 }], remboursement: { mode: 'ESPECES' } } }));
    check('Retour rapide : bon de retour créé ET validé en une fois, 30 remboursés',
      r.status === 201 && r.body.data?.[0]?.statut === 'valide' && /^BR-/.test(r.body.data[0].numero) && r.body.total === 30 && r.body.rembourse === 30, r.body);
    check('Retour rapide : le chargeur revient en stock (5 − 2 + 1 = 4)', await qteVente(ch25._id) === 4, await qteVente(ch25._id));
    cs = await courante();
    check('Retour rapide : la caisse diminue des 30 rendus (60 − 30)', cs.calcul.theorique === round3(theoAvantRetour + 60 - 30), { theoAvantRetour, c: cs.calcul });
    r = await api('POST', '/ventes/retour', o({ body: { nature: 'retour', lignes: [{ stock: ch25._id, quantite: 2 }], remboursement: { mode: 'ESPECES' } } }));
    check('Retour de plus que vendu : refusé (VENTE_INTROUVABLE)', r.status === 404 && r.body.code === 'VENTE_INTROUVABLE', r.body);

    // ---------- Crédit client : retour sans remboursement, puis utilisé au comptoir ----------
    const credit = async () => (await api('GET', `/reglements/solde/${S.cli2._id}`, o())).body.data?.creditDisponible;
    const credit0 = await credit();
    r = await api('POST', '/ventes/comptoir', o({ body: { prixSaisis: 'TTC', client: S.cli2._id, lignes: [{ stock: ch65._id, quantite: 1, prixUnitaire: 50 }], paiements: [{ mode: 'CARTE', montant: 50 }] } }));
    const tkCh65 = r.body.data?.ticket;
    r = await api('POST', '/ventes/retour', o({ body: { client: S.cli2._id, nature: 'retour', lignes: [{ stock: ch65._id, quantite: 1 }] } }));
    check('Retour d\'un client nommé sans remboursement : validé, l\'argent reste en crédit', r.status === 201 && r.body.rembourse === 0, r.body);
    check('Crédit client : +50', round3(await credit() - credit0) === 50, { credit0, apres: await credit() });
    cs = await courante();
    const theoCredit = cs.calcul.theorique;
    r = await api('POST', '/ventes/comptoir', o({ body: { prixSaisis: 'TTC', client: S.cli2._id, lignes: [{ stock: ch25._id, quantite: 1, prixUnitaire: 30 }], paiements: [{ mode: 'AVOIR', montant: 30 }] } }));
    const tkCredit = r.body.data;
    check('Vente payée avec le crédit client : ticket payé', r.status === 201 && tkCredit.ticket.paiement?.etat === 'paye', r.body);
    check('Crédit client utilisé : 50 − 30 = 20 restants', round3(await credit() - credit0) === 20, await credit());
    cs = await courante();
    check('Paiement par crédit : la caisse ne bouge pas', cs.calcul.theorique === theoCredit, cs.calcul);
    r = await api('POST', '/ventes/comptoir', o({ body: { prixSaisis: 'TTC', client: S.cli2._id, lignes: [{ stock: ch25._id, quantite: 1, prixUnitaire: 30 }], paiements: [{ mode: 'AVOIR', montant: 30 }] } }));
    check('Crédit insuffisant (20 pour 30) : refusé', r.status === 409 && r.body.code === 'CREDIT_INSUFFISANT', r.body);
    const jr = (await api('GET', `/reglements/journal?from=${jourTest}&to=${jourTest}`, o())).body.data;
    check('Journal des règlements : le crédit client n\'est pas compté comme argent encaissé', !('AVOIR' in (jr.totaux.parMode || {})), jr.totaux);
    const regCredit = tkCredit.reglements[0];
    r = await api('POST', `/reglements/${regCredit._id}/annuler`, o({ body: { motif: 'erreur' } }));
    check('Annulation du paiement par crédit : le crédit revient (50)', r.status === 200 && round3(await credit() - credit0) === 50, await credit());
    check('Ticket du chargeur 65W bien retourné (avoir 50)', (await api('GET', `/ventes/${tkCh65._id}`, o())).body.data?.montantAvoirs === 50);

    // ---------- Avoir / retour rapide depuis une facture ----------
    r = await api('POST', '/ventes', o({ body: { prixSaisis: 'TTC', type: 'FACTURE', client: S.cli._id, lignes: [{ stock: ch25._id, quantite: 2, prixUnitaire: 30 }] } }));
    const fac = r.body.data;
    r = await api('POST', `/ventes/${fac._id}/valider`, o({ body: {} }));
    const stockAvant = await qteVente(ch25._id);
    r = await api('POST', `/ventes/${fac._id}/avoir-rapide`, o({ body: { nature: 'retour', lignes: [{ index: 0, quantite: 5 }] } }));
    check('Avoir rapide : quantité > facturée refusée', r.status === 400, r.body);
    r = await api('POST', `/ventes/${fac._id}/avoir-rapide`, o({ body: { nature: 'retour', lignes: [{ index: 0, quantite: 1 }] } }));
    check('Avoir rapide depuis la facture : 1 ligne cochée, validé en une fois (30)', r.status === 201 && r.body.data?.[0]?.statut === 'valide' && r.body.total === 30, r.body);
    check('Avoir rapide : l\'article revient en stock (+1)', await qteVente(ch25._id) === stockAvant + 1);
    r = await api('GET', `/ventes/${fac._id}`, o());
    check('Facture : avoir déduit du reste à payer', r.body.data?.montantAvoirs === 30 && r.body.data.paiement?.reste === round3(r.body.data.netAPayer - 30), r.body.data?.paiement);

    // ---------- Brouillons à valider (badge) ----------
    const nb0 = (await api('GET', '/ventes/a-valider/nombre', o())).body.data;
    await api('POST', '/ventes', o({ body: { type: 'DEVIS', client: S.cli._id, lignes: [{ stock: ch25._id, quantite: 1 }] } }));
    const nb1 = (await api('GET', '/ventes/a-valider/nombre', o())).body.data;
    check('Badge « à valider » : un brouillon de plus', nb1 === nb0 + 1, { nb0, nb1 });

    // ---------- Modules par société : Atelier / Ventes / Achats ----------
    const OrgModel = req('src/models/Organisation');
    const setModules = (m) => runAsSystem(async () => OrgModel.updateOne({ _id: S.org._id }, { $set: { modules: m } }).exec());
    await setModules({ atelier: true, commercial: true, achats: false });
    r = await api('GET', '/commandes-fournisseurs', o());
    check('Module Achats désactivé : commandes fournisseur fermées (MODULE_INACTIF)', r.status === 403 && r.body.code === 'MODULE_INACTIF', r.body);
    r = await api('POST', '/depenses', o({ body: { type: 'ACHAT', lignes: [{ designation: 'X', quantite: 1, prixUnitaire: 1 }] } }));
    check('Module Achats désactivé : facture d\'achat refusée', r.status === 403 && r.body.code === 'MODULE_INACTIF', r.body);
    r = await api('POST', '/depenses', o({ body: { type: 'DIVERSE', categorieDiverse: 'Transport', montant: 2, modePaiement: 'CARTE' } }));
    check('Module Achats désactivé : dépense ordinaire toujours possible (socle)', r.status === 201 || r.status === 200, r.body);
    await setModules({ atelier: false, commercial: true, achats: true });
    r = await api('GET', '/reparations?limit=1', o());
    check('Module Atelier désactivé : réparations fermées', r.status === 403 && r.body.code === 'MODULE_INACTIF', r.body);
    r = await api('GET', '/remuneration/clotures', o());
    check('Module Atelier désactivé : la fin de journée (clôtures) reste accessible', r.status === 200, r.body);
    r = await api('GET', '/ventes?limit=1', o());
    check('Module Atelier désactivé : les ventes restent accessibles', r.status === 200, r.status);
    r = await api('GET', `/reparations/public/suivi/${tok}`);
    check('Suivi client public : jamais bloqué par les modules', r.status === 200, r.status);
    await setModules({ atelier: true, commercial: true, achats: true });
    r = await api('GET', '/reparations?limit=1', o());
    check('Modules réactivés : réparations de nouveau accessibles', r.status === 200, r.status);

    // ---------- Mode simple / complet ----------
    const ParamModel = req('src/models/ParametresAtelier');
    await runAsSystem(async () => ParamModel.updateOne({ boutique: S.A._id }, { $unset: { 'commerce.modeComplet': 1 } }).exec());
    mc = await api('GET', '/ventes/parametres', o());
    check('Mode jamais réglé + BL existants : mode complet automatique', mc.body.data?.commerce?.modeComplet === true, mc.body);
    const pc = (await api('GET', '/atelier/parametres', o())).body.data;
    await api('PUT', '/atelier/parametres', o({ body: { commerce: { ...pc.commerce, modeComplet: false } } }));
    mc = await api('GET', '/ventes/parametres', o());
    check('Mode simple choisi : respecté même avec des BL', mc.body.data?.commerce?.modeComplet === false, mc.body);
    await api('PUT', '/atelier/parametres', o({ body: { commerce: { ...pc.commerce, modeComplet: true } } }));
    mc = await api('GET', '/ventes/parametres', o());
    check('Mode complet choisi : enregistré', mc.body.data?.commerce?.modeComplet === true, mc.body);

    // ---------- Caisse : grille des produits les plus vendus + « Bien démarrer » ----------
    const fav = await api('GET', '/ventes/comptoir/favoris', o());
    check('Grille de la caisse : 12 articles au plus, les plus vendus en tête',
      fav.status === 200 && Array.isArray(fav.body.data) && fav.body.data.length > 0 && fav.body.data.length <= 12 && fav.body.data[0].vendu === true, fav.body);
    const favB = await api('GET', '/ventes/comptoir/favoris', o({ boutique: B }));
    const idsA = new Set((fav.body.data || []).map((a) => String(a._id)));
    check('Grille de la caisse : propre à la boutique (rien de la boutique A dans B)',
      favB.status === 200 && (favB.body.data || []).every((a) => !idsA.has(String(a._id))), favB.body);
    // ---------- Retours : prix remboursé = prix payé, modifiable à la baisse ----------
    r = await api('POST', '/stock', o({ body: { designation: 'Coque 22', typeArticle: S.ta2._id, usage: 'vente', prixVente: 22, quantite: 6, coutUnitaire: 8 } }));
    const coque22 = r.body.data;
    r = await api('POST', '/ventes/comptoir', o({ body: { prixSaisis: 'TTC', lignes: [{ stock: coque22._id, quantite: 4, prixUnitaire: 20 }], paiements: [{ mode: 'CARTE', montant: 80 }] } }));
    const tkCoque = r.body.data?.ticket;
    check('Produit à 22 vendu 20 au comptoir (4 × 20 = 80)', r.status === 201 && tkCoque?.netAPayer === 80, r.body);
    r = await api('POST', '/ventes/retour', o({ body: { nature: 'retour', lignes: [{ stock: coque22._id, quantite: 1 }], remboursement: { mode: 'CARTE' } } }));
    check('Retour sans prix saisi : rembourse le prix payé (20, pas 22)', r.status === 201 && r.body.total === 20, r.body);
    r = await api('POST', '/ventes/retour', o({ body: { nature: 'retour', lignes: [{ stock: coque22._id, quantite: 1, prix: 15 }], remboursement: { mode: 'CARTE' } } }));
    check('Retour avec prix saisi (15) : 15 remboursés', r.status === 201 && r.body.total === 15, r.body);
    r = await api('POST', '/ventes/retour', o({ body: { nature: 'retour', lignes: [{ stock: coque22._id, quantite: 1, prix: 22 }], remboursement: { mode: 'CARTE' } } }));
    check('Retour à un prix supérieur au prix payé (22 > 20) : refusé', r.status === 400 && r.body.code === 'PRIX_RETOUR_TROP_ELEVE', r.body);
    r = await api('POST', `/ventes/${tkCoque._id}/avoir-rapide`, o({ body: { nature: 'retour', lignes: [{ index: 0, quantite: 1, prix: 18 }], remboursement: { mode: 'CARTE' } } }));
    check('Retour depuis le ticket avec prix saisi (18) : 18 remboursés', r.status === 201 && r.body.total === 18, r.body);
    r = await api('POST', `/ventes/${tkCoque._id}/avoir-rapide`, o({ body: { nature: 'avoir', lignes: [{ index: 0, quantite: 1, prix: 0 }], remboursement: { mode: 'CARTE' } } }));
    check('Prix remboursé à 0 : refusé', r.status === 400, r.body);

    const caisseCour = await api('GET', '/caisse/courante', o());
    check('Caisse courante : indique si une caisse a déjà été fermée', caisseCour.status === 200 && caisseCour.body.dejaFermee === true, caisseCour.body);

    // ---------- §2.5 Transformation des tickets en factures ----------
    {
      const Stock = req('src/models/Stock');
      r = await api('POST', '/stock', o({ body: { designation: 'TK Article Facturation', typeArticle: S.ta2._id, usage: 'vente', prixVente: 10, quantite: 200, coutUnitaire: 4 } }));
      const art = r.body.data._id;
      const tk = async (ttc, client) => {
        const x = await api('POST', '/ventes/comptoir', o({ body: { ...(client ? { client } : {}), prixSaisis: 'TTC', lignes: [{ stock: art, quantite: 1, prixUnitaire: ttc }], paiements: [{ mode: 'CARTE', montant: ttc }] } }));
        return x.body.data?.ticket;
      };
      const synth = async () => (await api('GET', '/reglements/synthese', o())).body.data;
      const solde = async (id) => (await api('GET', `/reglements/solde/${id}`, o())).body.data.solde;
      const qteArt = async () => (await runAsSystem(async () => Stock.findById(art).lean().exec())).quantite;
      const etat = async (id) => (await api('GET', `/ventes/${id}`, o())).body.data.facturation;

      // Exemple « par client » : 30 + 50 + 20 = 100
      const t1 = await tk(30, S.cli2._id); const t2 = await tk(50, S.cli2._id); const t3 = await tk(20, S.cli2._id);
      const ca0 = (await synth()).caNetHT; const s0 = await solde(S.cli2._id); const q0 = await qteArt();
      r = await api('POST', '/ventes/facturation-tickets/apercu', o({ body: { mode: 'client', tickets: [t1._id, t2._id, t3._id] } }));
      check('§2.5 aperçu par client : 1 facture de 100 DT (3 tickets)', r.body.data?.factures?.length === 1 && r.body.data.factures[0].ttc === 100 && r.body.data.factures[0].tickets.length === 3, r.body);
      r = await api('POST', '/ventes/facturation-tickets', o({ body: { mode: 'client', tickets: [t1._id, t2._id, t3._id] } }));
      const fc = r.body.data?.factures?.[0];
      const factC = (await api('GET', `/ventes/${fc?._id}`, o())).body.data;
      check('§2.5 par client : facture FA- de 100 DT, sans timbre, liée aux 3 tickets', r.status === 201 && /^FA-/.test(fc?.numero) && factC.type === 'FACTURE_TICKETS' && factC.netAPayer === 100 && factC.timbreFiscal === 0 && factC.tickets.length === 3, { b: r.body, factC });
      check('§2.5 par client : les 3 tickets « facturés par regroupement »', (await etat(t1._id))?.statut === 'regroupe' && (await etat(t3._id))?.statut === 'regroupe');
      check('§2.5 : AUCUN nouveau CA, aucune créance, aucun mouvement de stock', (await synth()).caNetHT === ca0 && (await solde(S.cli2._id)) === s0 && (await qteArt()) === q0, { ca0, s0, q0 });
      r = await api('POST', '/ventes/facturation-tickets', o({ body: { mode: 'client', tickets: [t1._id, t2._id, t3._id] } }));
      check('§2.5 : seconde transformation bloquée', r.status === 409 && r.body.code === 'TICKET_DEJA_FACTURE', r.body);
      r = await api('POST', `/ventes/${t2._id}/avoir-rapide`, o({ body: { nature: 'retour', lignes: [{ index: 0, quantite: 1 }], remboursement: { mode: 'CARTE' } } }));
      check('§2.5 : retour sur un ticket facturé refusé (annuler la facture de tickets d\'abord)', r.status === 409 && r.body.code === 'TICKET_FACTURE', r.body);
      r = await api('POST', `/ventes/${fc._id}/avoir`, o({ body: { nature: 'avoir' } }));
      check('§2.5 : pas d\'avoir sur une facture de tickets', r.status >= 400, r.status);

      // Exemple « par journée » : 150 + 80 + 120 + 50 + 100 = 500 (passager) + un client identifié (matricule) à part
      const jour5 = [];
      for (const m of [150, 80, 120, 50, 100]) jour5.push(await tk(m));
      const tPro = await tk(40, S.cli._id); // Client Pro : matricule fiscal
      r = await api('POST', '/ventes/facturation-tickets', o({ body: { mode: 'journee', tickets: [...jour5.map((x) => x._id), tPro._id] } }));
      const fj = r.body.data?.factures || [];
      check('§2.5 par journée : facture « Client passager » de 500 DT + facture du client identifié (40) à part',
        r.status === 201 && fj.length === 2 && fj.some((f) => f.client === 'Client Passager' && f.netAPayer === 500) && fj.some((f) => f.client === 'Client Pro' && f.netAPayer === 40), r.body);
      const tkJ = (await api('GET', `/ventes/${jour5[0]._id}`, o())).body.data;
      check('§2.5 : le client réel reste sur le ticket', String(tkJ.client?._id) !== String(fj.find((f) => f.client === 'Client Passager')?._id) && tkJ.facturation?.statut === 'regroupe', tkJ.facturation);

      // Validations simultanées : un seul lot passe
      const c1 = await tk(15); const c2 = await tk(25);
      const [g1, g2] = await Promise.all([
        api('POST', '/ventes/facturation-tickets', o({ body: { mode: 'selection', tickets: [c1._id, c2._id] } })),
        api('POST', '/ventes/facturation-tickets', o({ body: { mode: 'selection', tickets: [c1._id, c2._id] } })),
      ]);
      check('§2.5 : deux validations simultanées → une seule facture', [g1.status, g2.status].filter((x) => x === 201).length === 1, [g1.status, g2.status, g1.body?.message, g2.body?.message]);

      // Correction tracée : annuler la facture de tickets libère les tickets
      r = await api('POST', `/ventes/${fc._id}/annuler`, o({ body: { motif: 'Erreur de client' } }));
      check('§2.5 : annulation de la facture de tickets → tickets de nouveau « non facturés »', r.status === 200 && !(await etat(t1._id))?.statut, r.body);
      r = await api('POST', '/ventes/facturation-tickets', o({ body: { mode: 'individuel', tickets: [t1._id] } }));
      check('§2.5 : une facture par ticket (statut « facturé individuellement »)', r.status === 201 && (await etat(t1._id))?.statut === 'individuel', r.body);

      // Réglage : regroupement « passager » non autorisé
      const pr0 = (await api('GET', '/atelier/parametres', o())).body.data;
      await api('PUT', '/atelier/parametres', o({ body: { commerce: { ...pr0.commerce, facturationTickets: { passagerAutorise: false, delaiMaxJours: 0 } } } }));
      const anon = await tk(12);
      r = await api('POST', '/ventes/facturation-tickets/apercu', o({ body: { mode: 'journee', tickets: [anon._id] } }));
      check('§2.5 : passager interdit par réglage → ticket anonyme non repris, avertissement', r.body.data?.factures?.length === 0 && r.body.data.avertissements?.length === 1, r.body);
      await api('PUT', '/atelier/parametres', o({ body: { commerce: { ...pr0.commerce, facturationTickets: { passagerAutorise: true, delaiMaxJours: 0 } } } }));

      // Liste, lots, rapprochement
      r = await api('GET', '/ventes/facturation-tickets', o());
      const rs = r.body.data?.resume;
      check('§2.5 : liste des tickets avec les 4 états', r.status === 200 && rs.regroupe.nombre >= 8 && rs.individuel.nombre >= 1 && rs.non_facture.nombre >= 1, rs);
      r = await api('GET', '/ventes/facturation-tickets/lots', o());
      check('§2.5 : historique des lots (clôtures de facturation)', r.body.data?.length >= 3 && /^LF-/.test(r.body.data[0].numero), r.body.data?.[0]);
      r = await api('GET', '/ventes/facturation-tickets/rapprochement', o());
      const rp = r.body.data;
      const m = (v) => Math.round(v * 1000);
      check('§2.5 rapprochement : ventes = factures + tickets − avoirs (chaque vente une seule fois)', m(rp.ventes.ttc) === m(rp.factures.ttc) + m(rp.tickets.ttc) - m(rp.avoirs.ttc), rp);
      check('§2.5 rapprochement : tickets = facturés + non facturés + retournés + hors délai',
        m(rp.tickets.ttc) === m(rp.ticketsFactures.ttc) + m(rp.ticketsNonFactures.ttc) + m(rp.ticketsRetournes.ttc) + m(rp.ticketsHorsDelai.ttc), rp);
      check('§2.5 rapprochement : contrôle OK (chaque ticket facturé a sa facture valide)', rp.controle?.ok === true, rp.controle);
      r = await api('GET', '/ventes/facturation-tickets/rapprochement?format=xlsx', o());
      check('§2.5 : export comptable Excel', r.status === 200 && /spreadsheetml/.test(r.headers.get('content-type') || ''), r.status);
    }

    // ---------- §2.8 TVA automatique par catégorie et par article ----------
    {
      const nd = async (nom, extra = {}) => (await api('POST', '/catalogue', o({ body: { nom } }))).body.data;
      const smart = await nd('Smartphones TVA');
      const divers = await nd('Divers TVA');
      r = await api('PUT', `/catalogue/${smart._id}`, o({ body: { tauxTVA: 19 } }));
      check('§2.8 : taux 19 % sur la catégorie Smartphones', r.status === 200 && r.body.data.tauxTVA === 19, r.body);
      const typeSans = (await api('POST', '/typearticles', o({ body: { nom: 'Divers sans TVA' } }))).body.data;
      const art = async (body) => (await api('POST', '/stock', o({ body: { usage: 'vente', quantite: 5, coutUnitaire: 50, ...body } }))).body.data;
      const tel = await art({ designation: 'Tel TVA 119', typeArticle: S.ta._id, catalogue: smart._id, prixVente: 119 });
      check('§2.8 exemple : article créé dans Smartphones → hérite 19 %', tel?.tauxTVA === 19 && tel.tvaSource === 'categorie', tel && { t: tel.tauxTVA, s: tel.tvaSource });
      r = await api('POST', '/ventes', o({ body: { type: 'DEVIS', client: S.cli._id, prixSaisis: 'TTC', lignes: [{ stock: tel._id, quantite: 1, prixUnitaire: 119 }] } }));
      check('§2.8 exemple : 119 DT TTC à 19 % = 100 DT HT', r.body.data?.totalHT === 100, r.body.data?.totalHT);
      const div = await art({ designation: 'Article Divers TVA', typeArticle: typeSans._id, catalogue: divers._id, prixVente: 20 });
      check('§2.8 exemple : Divers sans taux → 0 % par défaut, sans bloquer la création', div?.tauxTVA === 0 && div.tvaSource === 'categorie', div && { t: div.tauxTVA, s: div.tvaSource });
      const exc = await art({ designation: 'Tel exception 0', typeArticle: S.ta._id, catalogue: smart._id, prixVente: 50, tauxTVA: 0 });
      check('§2.8 : exception explicite à 0 % (mise à la main)', exc?.tauxTVA === 0 && exc.tvaSource === 'article', exc && { t: exc.tauxTVA, s: exc.tvaSource });
      // Facture validée à 19 % avant le changement de taux
      r = await api('POST', '/ventes', o({ body: { type: 'FACTURE', client: S.cli._id, prixSaisis: 'TTC', lignes: [{ stock: tel._id, quantite: 1, prixUnitaire: 119 }] } }));
      const fa19 = r.body.data;
      r = await api('POST', `/ventes/${fa19._id}/valider`, o());
      check('§2.8 : facture validée avec la ligne à 19 %', r.status === 200 && r.body.data.lignes[0].tauxTVA === 19, r.body);
      // Changement du taux de la catégorie : confirmation, héritiers mis à jour, exception conservée
      r = await api('PUT', `/catalogue/${smart._id}`, o({ body: { tauxTVA: 7 } }));
      check('§2.8 : changement de taux → confirmation demandée (articles concernés)', r.status === 409 && r.body.code === 'TVA_CONFIRMATION' && r.body.details?.nombre >= 1, r.body);
      r = await api('PUT', `/catalogue/${smart._id}`, o({ body: { tauxTVA: 7, confirmerTva: true } }));
      const stockTva = async (id) => (await api('GET', `/stock?search=${encodeURIComponent(id)}`, o())).body.data?.[0];
      const telApres = await stockTva(tel.reference); const excApres = await stockTva(exc.reference);
      check('§2.8 : confirmé → l\'article qui suit sa catégorie passe à 7 %, l\'exception reste à 0 %', r.status === 200 && telApres?.tauxTVA === 7 && excApres?.tauxTVA === 0, { tel: telApres?.tauxTVA, exc: excApres?.tauxTVA });
      r = await api('GET', `/ventes/${fa19._id}`, o());
      check('§2.8 : l\'ancienne facture garde 19 %', r.body.data?.lignes?.[0]?.tauxTVA === 19, r.body.data?.lignes?.[0]?.tauxTVA);
      r = await api('GET', `/stock/tva/categorie?catalogue=${smart._id}`, o());
      check('§2.8 : taux de la catégorie consultable (7 %, catalogue)', r.body.data?.taux === 7 && r.body.data.origine === 'catalogue', r.body);
      // Bouton « Utiliser le taux de la catégorie » et exonération
      r = await api('PUT', `/stock/${exc._id}`, o({ body: { tvaSource: 'categorie' } }));
      check('§2.8 : « Utiliser le taux de la catégorie » → 7 %', r.status === 200 && r.body.data.tauxTVA === 7 && r.body.data.tvaSource === 'categorie', r.body.data && { t: r.body.data.tauxTVA, s: r.body.data.tvaSource });
      r = await api('PUT', `/stock/${exc._id}`, o({ body: { tvaSource: 'exonere' } }));
      check('§2.8 : exonération distincte du 0 % (source « exonere »)', r.status === 200 && r.body.data.tauxTVA === 0 && r.body.data.tvaSource === 'exonere', r.body.data && { t: r.body.data.tauxTVA, s: r.body.data.tvaSource });
      // Reclassement d'un article qui suit sa catégorie : confirmation puis nouveau taux
      r = await api('POST', '/catalogue/classer', o({ body: { ids: [div._id], noeud: smart._id } }));
      check('§2.8 : reclasser change le taux → confirmation', r.status === 409 && r.body.code === 'TVA_CONFIRMATION', r.body);
      r = await api('POST', '/catalogue/classer', o({ body: { ids: [div._id], noeud: divers._id, confirmerTva: true } }));
      // Entreprise assujettie : facture bloquée tant que la TVA n'est pas qualifiée
      r = await api('POST', '/ventes', o({ body: { type: 'FACTURE', client: S.cli._id, prixSaisis: 'TTC', lignes: [{ stock: div._id, quantite: 1, prixUnitaire: 20 }] } }));
      const faDiv = r.body.data;
      r = await api('POST', `/ventes/${faDiv._id}/valider`, o());
      check('§2.8 : assujetti → facture refusée (TVA non renseignée), article cité', r.status === 409 && r.body.code === 'TVA_NON_QUALIFIEE' && r.body.details?.articles?.[0]?._id === String(div._id), r.body);
      const v = await api('POST', '/ventes/comptoir', o({ body: { prixSaisis: 'TTC', lignes: [{ stock: div._id, quantite: 1, prixUnitaire: 20 }], paiements: [{ mode: 'CARTE', montant: 20 }] } }));
      check('§2.8 : au comptoir, vente acceptée avec un avertissement', v.status === 201 && !!v.body.data?.avertissementTva, v.body);
      r = await api('PUT', `/stock/${div._id}`, o({ body: { tauxTVA: 0, tvaSource: 'article' } }));
      check('§2.8 : « 0 % voulu » sur l\'article (taux explicite)', r.status === 200 && r.body.data.tvaSource === 'article' && r.body.data.tauxTVA === 0, r.body.data && r.body.data.tvaSource);
      r = await api('POST', `/ventes/${faDiv._id}/valider`, o());
      check('§2.8 : TVA qualifiée → facture validée', r.status === 200, r.body);
      // Entreprise non assujettie : pas de contrôle
      const div2 = await art({ designation: 'Article Divers TVA 2', typeArticle: typeSans._id, catalogue: divers._id, prixVente: 10 });
      const pr0 = (await api('GET', '/atelier/parametres', o())).body.data;
      await api('PUT', '/atelier/parametres', o({ body: { commerce: { ...pr0.commerce, assujettiTVA: false } } }));
      r = await api('POST', '/ventes', o({ body: { type: 'FACTURE', client: S.cli._id, prixSaisis: 'TTC', lignes: [{ stock: div2._id, quantite: 1, prixUnitaire: 10 }] } }));
      r = await api('POST', `/ventes/${r.body.data._id}/valider`, o());
      check('§2.8 : entreprise non assujettie → pas de contrôle', r.status === 200, r.body);
      await api('PUT', '/atelier/parametres', o({ body: { commerce: { ...pr0.commerce, assujettiTVA: true } } }));
    }

    // ---------- §2.6 Résultat après dépenses : l'exemple des 100 câbles (boutique neuve) ----------
    //   Page existante « Résultat par activité » (/statistiques/financier) complétée pour le §2.6
    {
      const Boutique = req('src/models/Boutique');
      const EcritureRemuneration = req('src/models/EcritureRemuneration');
      const scenario = async (code, modeStock) => {
        const bt = await runAsSystem(async () => Boutique.create({ organisation: S.org._id, nom: `Boutique ${code}`, code }));
        const ob = (extra = {}) => ({ token: T, boutique: String(bt._id), ...extra });
        if (modeStock) {
          const p = (await api('GET', '/atelier/parametres', ob())).body.data;
          await api('PUT', '/atelier/parametres', ob({ body: { ...p, modeStock } }));
        }
        const cab = (await api('POST', '/stock', ob({ body: { designation: `Câble résultat ${code}`, typeArticle: S.ta2._id, usage: 'vente', prixVente: 7, quantite: 0, tauxTVA: 19 } }))).body.data;
        // Achat de 100 câbles à 4 DT HT (stocké : ce n'est PAS une charge)
        const ach = (await api('POST', '/depenses', ob({ body: { type: 'ACHAT', prixSaisis: 'HT', lignes: [{ stock: cab._id, quantite: 100, prixUnitaire: 4, tauxTVA: 19 }] } }))).body.data;
        await api('POST', `/depenses/${ach._id}/validate`, ob());
        // Vente de 30 câbles à 7 DT HT
        const v = await api('POST', '/ventes/comptoir', ob({ body: { prixSaisis: 'HT', lignes: [{ stock: cab._id, quantite: 30, prixUnitaire: 7, tauxTVA: 19 }], paiements: [{ mode: 'CARTE', montant: 249.9 }] } }));
        // Charges de 50 DT
        await api('POST', '/depenses', ob({ body: { type: 'DIVERSE', montant: 50, categorieDiverse: 'Autre', motifDiverse: 'Loyer', modePaiement: 'VIREMENT' } }));
        return { rr: await api('GET', '/statistiques/financier', ob()), vente: v, ob, bt, cab };
      };

      let { rr, vente, ob, bt, cab } = await scenario('TSTR1');
      let x = rr.body.data;
      check('§2.6 : vente des 30 câbles enregistrée', vente.status === 201, vente.body);
      check('§2.6 exemple : CA 210, coût des ventes 120, marge 90 (Commerce)', x?.commerce?.ca === 210 && x.commerce.couts_directs === 120 && x.commerce.marge_brute === 90, x?.commerce);
      check('§2.6 exemple : résultat 40 (les 400 DT des achats ne sont pas déduits)', x?.global?.benefice_final === 40, x?.global);
      check('§2.6 exemple : 70 câbles restants = 280 DT de stock (information)', x?.stock_valeur === 280, x?.stock_valeur);
      check('§2.6 : mention « pas le bénéfice net comptable officiel »', /pas le bénéfice net comptable officiel/.test(x?.avertissement || ''), x?.avertissement);
      // §2.7 exemple : le gérant voit CA HT 210, marge 90, résultat 40 — sans TVA
      const sc = (await api('GET', '/rapport-commercial', ob())).body.data;
      check('§2.7 exemple : CA HT 210, marge 90, résultat 40, aucune TVA', sc?.ca?.netHT === 210 && sc.articles?.marge === 90 && sc.resultat?.resultat === 40 && sc.tva === undefined, { ca: sc?.ca?.netHT, marge: sc?.articles?.marge, resultat: sc?.resultat });
      // Achat HORS stock (ligne sans article) = charge
      const hs = (await api('POST', '/depenses', ob({ body: { type: 'ACHAT', prixSaisis: 'HT', lignes: [{ designation: 'Sacs plastiques', quantite: 1, prixUnitaire: 10, tauxTVA: 0 }] } }))).body.data;
      await api('POST', `/depenses/${hs._id}/validate`, ob());
      x = (await api('GET', '/statistiques/financier', ob())).body.data;
      check('§2.6 : achat hors stock compté en charge (40 − 10 = 30)', x?.global?.benefice_final === 30, x?.global);
      // Salaires = charges (choix de l'utilisateur) : rattachés à la boutique
      const mois = new Date().toISOString().slice(0, 7);
      await runAsSystem(async () => EcritureRemuneration.create({ organisation: S.org._id, boutique: bt._id, reparateur: cab.createdBy, createdBy: cab.createdBy, type: 'salaire', periode: mois, montant: 5, statut: 'validee', date: new Date(), libelle: 'Salaire test' }));
      x = (await api('GET', '/statistiques/financier', ob())).body.data;
      check('§2.6 : salaires déduits du résultat global (30 − 5 = 25)', x?.global?.salaires === 5 && x.global.benefice_final === 25, x?.global);
      r = await api('GET', '/statistiques/financier', { token: tCaisse, boutique: A });
      check('§2.6 : réservé (permission statistiques)', r.status === 403, r.status);

      // Même exemple en mode « Atelier sans stock » : le résultat reste juste
      ({ rr } = await scenario('TSTR2', 'desactive'));
      x = rr.body.data;
      check('§2.6 mode sans stock : CA 210, coût 120, résultat 40', x?.commerce?.ca === 210 && x.commerce.couts_directs === 120 && x.global.benefice_final === 40, { c: x?.commerce, g: x?.global });
    }

    // ---------- Cahier Commerce déc. 2026 — lot 2 : bénéfice Commerce, charges communes, vue globale ----------
    {
      const near = (a, b, tol = 0.011) => Math.abs((Number(a) || 0) - (Number(b) || 0)) <= tol;
      const pad = (n) => String(n).padStart(2, '0');
      const now = new Date();
      const jour = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
      const moisCourant = jour.slice(0, 7);
      const p = new Date(Date.UTC(now.getFullYear(), now.getMonth() - 1, 15));
      const jourPrec = p.toISOString().slice(0, 10);
      const moisPrec = jourPrec.slice(0, 7);
      const per = { from: `${moisPrec}-01`, to: jour };
      const fin = async () => (await api('GET', '/statistiques/financier?' + new URLSearchParams(per), o())).body.data;
      const bfam = async () => (await api('GET', '/statistiques/benefice-familles?' + new URLSearchParams(per), o())).body;

      await api('PUT', '/statistiques/repartition-activites', o({ body: { mode: 'aucune', depuis: '2000-01' } }));
      const f0 = await fin();
      check('Lot 2 : tableau financier Atelier / Commerce / Global', f0 && f0.atelier && f0.commerce && f0.global && f0.regle?.mode === 'aucune', f0);
      check('Lot 2 : colonne Atelier = Bénéfice détaillé (bénéfice final)', near(f0.atelier.ecart_benefice_detaille, 0), f0.atelier);

      // Article acheté 30 (HT, TVA 0) puis vendu au comptoir ; un retour en stock
      let r = await api('POST', '/stock', o({ body: { designation: 'Chargeur résultat', typeArticle: S.ta2._id, usage: 'vente', prixVente: 119, quantite: 4, coutUnitaire: 30 } }));
      const art = r.body.data?._id;
      const fa = (await api('POST', '/depenses', o({ body: { type: 'ACHAT', dateDepense: jour, lignes: [{ stock: art, quantite: 1, prixUnitaire: 30, tauxTVA: 0 }] } }))).body.data;
      await api('POST', `/depenses/${fa._id}/validate`, o());
      r = await api('POST', '/ventes/comptoir', o({ body: { lignes: [{ stock: art, quantite: 2 }], paiements: [{ mode: 'ESPECES', montant: 1000 }] } }));
      const tk = r.body.data?.ticket;
      const lt = tk?.lignes?.[0];
      check('Lot 2 : vente comptoir de 2 articles (coût figé 30)', r.status === 201 && lt?.coutUnitaire === 30, r.body);
      const f1 = await fin();
      check('Lot 2 : Commerce CA HT / TTC / coût / marge de la vente ; achat de marchandise non compté en dépense',
        near(f1.commerce.ca - f0.commerce.ca, lt.montantHT) && near(f1.commerce.ca_ttc - f0.commerce.ca_ttc, lt.montantTTC)
        && near(f1.commerce.couts_directs - f0.commerce.couts_directs, 60) && near(f1.commerce.marge_brute - f0.commerce.marge_brute, lt.montantHT - 60)
        && near(f1.commerce.depenses_affectees, f0.commerce.depenses_affectees) && near(f1.atelier.benefice_final, f0.atelier.benefice_final),
        { f0: f0.commerce, f1: f1.commerce, lt });

      // Dépenses : Commerce 50, commune 100 (mois en cours) et 200 (mois précédent)
      const dCo = (await api('POST', '/depenses', o({ body: { type: 'DIVERSE', categorieDiverse: 'Autre', designation: 'Publicité', montant: 50, affectation: 'COMMERCE', dateDepense: jour } }))).body.data;
      const dC1 = (await api('POST', '/depenses', o({ body: { type: 'DIVERSE', categorieDiverse: 'Loyer', montant: 100, affectation: 'COMMUNE', dateDepense: jour } }))).body.data;
      const dC2 = await api('POST', '/depenses', o({ body: { type: 'DIVERSE', categorieDiverse: 'Loyer', montant: 200, affectation: 'COMMUNE', dateDepense: jourPrec } }));
      check('Lot 2 : dépenses Commerce et communes créées', dCo?.affectation === 'COMMERCE' && dC1?.affectation === 'COMMUNE' && dC2.status === 201, dC2.body);

      const f2 = await fin();
      const bf2 = await bfam();
      check('Sans répartition : dépense Commerce déduite du Commerce seulement ; communes seulement du global',
        near(f2.commerce.depenses_affectees - f1.commerce.depenses_affectees, 50) && near(f2.commerce.charges_communes, 0) && near(f2.atelier.charges_communes, 0)
        && near(f2.atelier.benefice_final, f1.atelier.benefice_final) && near(f2.global.charges_communes_non_reparties - f1.global.charges_communes_non_reparties, 300)
        && near(f2.global.benefice_final - f1.global.benefice_final, -350), { f1: f1.global, f2: f2.global });
      check('Global = Atelier + Commerce − communes non réparties (aucun double comptage)',
        near(f2.global.benefice_final, f2.atelier.benefice_final + f2.commerce.benefice_final - f2.global.charges_communes_non_reparties)
        && near(f2.global.ca, f2.atelier.ca + f2.commerce.ca), f2.global);
      check('Bénéfice détaillé : charges communes non réparties absentes', near(bf2.charges_communes?.atelier, 0) && near(bf2.charges_communes?.non_reparti, f2.communes.non_reparti), bf2.charges_communes);

      // % fixes 60 / 40 pour toute la période
      r = await api('PUT', '/statistiques/repartition-activites', { token: tVend, boutique: A, body: { mode: 'fixe', pctAtelier: 60, depuis: '2000-01' } });
      check('Répartition des charges communes : réservée à l\'administrateur', r.status === 403, r.status);
      r = await api('PUT', '/statistiques/repartition-activites', o({ body: { mode: 'fixe', pctAtelier: 160, depuis: '2000-01' } }));
      check('% Atelier hors 0-100 refusé', r.status === 400, r.body);
      r = await api('PUT', '/statistiques/repartition-activites', o({ body: { mode: 'fixe', pctAtelier: 60, depuis: '2000-01' } }));
      const f3 = await fin();
      check('% fixes : 60 % des communes à l\'Atelier, 40 % au Commerce, total inchangé',
        r.status === 200 && near(f3.atelier.charges_communes - f2.atelier.charges_communes, 180) && near(f3.commerce.charges_communes - f2.commerce.charges_communes, 120)
        && near(f3.global.charges_communes_non_reparties, f2.global.charges_communes_non_reparties - 300) && near(f3.global.benefice_final, f2.global.benefice_final)
        && near(f3.atelier.ecart_benefice_detaille, 0), { a: f3.atelier, c: f3.commerce, g: f3.global });
      check('Bénéfice détaillé : la part Atelier (180) s\'ajoute aux dépenses générales',
        near((await bfam()).totaux.benefice_final, f2.atelier.benefice_final - 180), null);

      // Historique : % fixes jusqu'au mois précédent, « aucune » à partir du mois en cours
      r = await api('PUT', '/statistiques/repartition-activites', o({ body: { mode: 'aucune', depuis: moisCourant } }));
      const f4 = await fin();
      const mPrec = f4.communes.mois.find((x) => x.mois === moisPrec);
      const mCour = f4.communes.mois.find((x) => x.mois === moisCourant);
      check('Règle par mois : mois précédent réparti (60 %), mois en cours non réparti ; historique conservé',
        r.body.data?.mode === 'aucune' && r.body.data.historique.length >= 2 && mPrec?.mode === 'fixe' && near(mPrec.atelier, 120 + (mPrec.total - 200) * 0.6)
        && mCour?.mode === 'aucune' && near(f4.global.benefice_final, f2.global.benefice_final), { mois: f4.communes.mois, h: r.body.data?.historique });

      // Au prorata du CA, puis de la marge
      await api('PUT', '/statistiques/repartition-activites', o({ body: { mode: 'ca', depuis: moisCourant } }));
      await api('PUT', '/statistiques/repartition-activites', o({ body: { mode: 'ca', depuis: moisPrec } }));
      const f5 = await fin();
      const rCa = f5.communes.ratios?.ca;
      check('Au prorata du CA : part Atelier = CA Atelier / CA total', rCa !== undefined
        && near(rCa, f5.communes.ratios.ca_atelier / (f5.communes.ratios.ca_atelier + f5.communes.ratios.ca_commerce), 0.0001)
        && near(f5.atelier.charges_communes + f5.commerce.charges_communes, f5.communes.total) && near(f5.global.charges_communes_non_reparties, 0), f5.communes);
      await api('PUT', '/statistiques/repartition-activites', o({ body: { mode: 'marge', depuis: moisPrec } }));
      await api('PUT', '/statistiques/repartition-activites', o({ body: { mode: 'marge', depuis: moisCourant } }));
      const f6 = await fin();
      const R6 = f6.communes.ratios;
      const attendu = Math.max(0, R6.marge_atelier) + Math.max(0, R6.marge_commerce) > 0
        ? Math.max(0, R6.marge_atelier) / (Math.max(0, R6.marge_atelier) + Math.max(0, R6.marge_commerce)) : R6.ca;
      check('Au prorata de la marge brute', near(R6.marge, attendu, 0.0001) && near(f6.atelier.charges_communes + f6.commerce.charges_communes, f6.communes.total), R6);
      check('Mode choisi sans effet sur le bénéfice global', near(f6.global.benefice_final, f2.global.benefice_final) && near(f5.global.benefice_final, f2.global.benefice_final), [f2.global.benefice_final, f5.global.benefice_final, f6.global.benefice_final]);

      // Détail des indicateurs
      const det = async (i) => (await api('GET', '/statistiques/financier/detail?' + new URLSearchParams({ ...per, indicateur: i }), o())).body.data;
      const dv = await det('ventes');
      check('Détail du CA Commerce : la vente est listée, total = CA', dv.lignes.some((x) => String(x._id) === String(tk._id)) && near(dv.total, f6.commerce.ca), { total: dv.total, ca: f6.commerce.ca });
      const dd = await det('depenses_commerce');
      check('Détail des dépenses Commerce (sans l\'achat de marchandises)', dd.lignes.some((x) => String(x._id) === String(dCo._id)) && !dd.lignes.some((x) => String(x._id) === String(fa._id)) && near(dd.total, f6.commerce.depenses_affectees), dd);
      const dc = await det('communes');
      const l1 = dc.lignes.find((x) => String(x._id) === String(dC1._id));
      check('Détail des charges communes : part Atelier + part Commerce = montant', l1 && near(l1.part_atelier + l1.part_commerce, 100), l1);
      r = await api('GET', '/statistiques/financier/detail?indicateur=xyz', o());
      check('Indicateur inconnu refusé (400)', r.status === 400, r.status);
      r = await api('GET', '/statistiques/financier', { token: tVend, boutique: A });
      check('Résultat financier : réservé aux statistiques (403)', r.status === 403, r.status);

      // Prime sur bénéfice du Commerce : aperçu
      r = await api('GET', '/remuneration/primes-benefice/apercu?' + new URLSearchParams({ cible: 'commerce', du: per.from, au: per.to }), o());
      check('Prime sur bénéfice « Commerce » : aperçu = bénéfice final du Commerce', r.status === 200 && near(r.body.data?.benefice, f6.commerce.benefice_final) && r.body.data?.source?.nom === 'Commerce', r.body);

      // Retour d'un article en stock : CA, coût et marge corrigés
      r = await api('POST', '/ventes/retour', o({ body: { nature: 'retour', numero: tk.numero, lignes: [{ stock: art, quantite: 1 }], remboursement: { mode: 'ESPECES' } } }));
      if (r.status === 201 || r.status === 200) {
        const f7 = await fin();
        check('Retour d\'un article : CA et coût du Commerce diminués d\'une unité',
          near(f6.commerce.ca - f7.commerce.ca, lt.montantHT / 2, 0.02) && near(f6.commerce.couts_directs - f7.commerce.couts_directs, 30), { f6: f6.commerce, f7: f7.commerce });
      } else check('Retour rapide (route)', false, r.body);

      await api('PUT', '/statistiques/repartition-activites', o({ body: { mode: 'aucune', depuis: '2000-01' } }));
    }

    // ---------- Cahier Commerce déc. 2026 — lots 3, 4, 5 : rayons, palmarès, santé, comparaison ----------
    {
      const near = (a, b, tol = 0.011) => Math.abs((Number(a) || 0) - (Number(b) || 0)) <= tol;
      const pad = (n) => String(n).padStart(2, '0');
      const now = new Date();
      const jour = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
      const debutMois = `${jour.slice(0, 7)}-01`;
      const prec = new Date(Date.UTC(now.getFullYear(), now.getMonth() - 1, 1));
      const precDebut = prec.toISOString().slice(0, 10);
      const precFin = new Date(Date.UTC(now.getFullYear(), now.getMonth(), 0)).toISOString().slice(0, 10);
      const per = { from: debutMois, to: jour };
      const tMag = (await api('POST', '/auth/login', { body: { username: 'mag_v', password: 'secret123' } })).body;
      const TM = tMag.accessToken || tMag.token || tMag.data?.accessToken;
      const qs = (p) => '?' + new URLSearchParams(p);

      // ---- Lot 3 : rayons au-dessus des familles ----
      let r = await api('GET', '/catalogue/parametres', { token: tOther });
      check('Lot 3 : niveaux Collection › Famille › Catégorie › Sous-catégorie (toutes les sociétés)', r.body.data?.niveaux?.join('|') === 'Collection|Famille|Catégorie|Sous-catégorie', r.body);
      await api('PUT', '/catalogue/parametres', o({ body: { actif: true } }));
      const noeud = async (nom, parent = null) => (await api('POST', '/catalogue', o({ body: { nom, parent } }))).body.data;
      const famS = await noeud('Silicone Samsung T');
      const famI = await noeud('Silicone iPhone T');
      const rayonSil = await noeud('SILICONE T');
      const rayonGl = await noeud('GLASS T');
      const profond = await noeud('Profond T');
      const p2 = await noeud('P2', profond._id); const p3 = await noeud('P3', p2._id); await noeud('P4', p3._id);
      const art = async (designation, quantite, coutUnitaire, prixVente) => (await api('POST', '/stock', o({ body: { designation, typeArticle: S.ta2._id, usage: 'vente', prixVente, quantite, coutUnitaire } }))).body.data;
      const a1 = await art('Coque Samsung A15 T', 10, 4, 11.9);
      const a2 = await art('Coque iPhone 13 T', 10, 5, 11.9);
      const a3 = await art('Glass Nano A15 T', 10, 2, 5.95);
      const a4 = await art('Support X2 T', 5, 6, 23.8);
      const a5 = await art('Écouteurs perte T', 4, 30, 23.8);
      await api('POST', '/catalogue/classer', o({ body: { ids: [a1._id, a4._id], noeud: famS._id } }));
      await api('POST', '/catalogue/classer', o({ body: { ids: [a2._id, a5._id], noeud: famI._id } }));
      await api('POST', '/catalogue/classer', o({ body: { ids: [a3._id], noeud: rayonGl._id } }));
      r = await api('POST', '/catalogue/rattacher', o({ body: { ids: [famS._id, famI._id, profond._id], parent: rayonSil._id } }));
      const arbre = (await api('GET', '/catalogue/arbre', o())).body.data;
      const cheminDe = (id) => arbre.find((n) => String(n._id) === String(id))?.chemin;
      check('Lot 3 : 2 familles rattachées en une fois sous la collection SILICONE ; branche de 4 niveaux refusée sans bloquer les autres',
        r.status === 200 && r.body.data.deplaces === 2 && r.body.data.refus.length === 1 && /quatre niveaux/i.test(r.body.data.refus[0].message)
        && cheminDe(famS._id) === 'SILICONE T › Silicone Samsung T' && cheminDe(famI._id) === 'SILICONE T › Silicone iPhone T', { r: r.body, s: cheminDe(famS._id) });
      const fiche = await mongoose.connection.db.collection('stocks').findOne({ _id: new mongoose.Types.ObjectId(String(a1._id)) });
      check('Lot 3 : articles, stock et coût conservés (même fiche, même classement)', String(fiche?.catalogue?._id || fiche?.catalogue) === String(famS._id) && fiche.quantite === 10, fiche && { c: fiche.catalogue, q: fiche.quantite });
      r = await api('POST', '/catalogue/rattacher', { token: tVend, boutique: A, body: { ids: [famS._id], parent: null } });
      check('Lot 3 : rattacher réservé au droit stock (403)', r.status === 403, r.status);

      // Ventes : a1 ×3 (1 retourné), a2 ×2, a3 ×4, a5 ×1 à perte ; a4 jamais vendu
      r = await api('POST', '/ventes/comptoir', o({ body: { prixSaisis: 'TTC', lignes: [{ stock: a1._id, quantite: 3, prixUnitaire: 11.9 }, { stock: a2._id, quantite: 2, prixUnitaire: 11.9 }, { stock: a3._id, quantite: 4, prixUnitaire: 5.95 }, { stock: a5._id, quantite: 1, prixUnitaire: 23.8 }], paiements: [{ mode: 'ESPECES', montant: 1000 }] } }));
      const tkA = r.body.data?.ticket;
      check('Ventes du test analyses', r.status === 201, r.body);
      r = await api('POST', '/ventes/retour', o({ body: { nature: 'retour', numero: tkA.numero, lignes: [{ stock: a1._id, quantite: 1 }], remboursement: { mode: 'ESPECES' } } }));
      check('Retour d\'une coque Samsung', [200, 201].includes(r.status), r.body);
      const ht = (st) => tkA.lignes.filter((l) => String(l.stock?._id || l.stock) === String(st._id)).reduce((t, l) => t + l.montantHT, 0);

      // ---- Lot 4 : palmarès ----
      const pal = async (p, t = T) => (await api('GET', '/analyses/palmares' + qs({ ...per, ...p }), { token: t, boutique: A })).body.data;
      const pRayon = await pal({ axe: 'niveau1', inclure: rayonSil._id });
      const lSil = pRayon.lignes.find((x) => x.noeud === String(rayonSil._id));
      check('Palmarès par rayon : SILICONE = 3 − 1 retour + 2 + 1 = 5 vendus, CA et coût nets du retour, stock actuel',
        lSil && lSil.qte === 5 && near(lSil.ca_ht, ht(a1) * 2 / 3 + ht(a2) + ht(a5)) && near(lSil.cout, 2 * 4 + 2 * 5 + 30) && lSil.stock === (10 - 2) + (10 - 2) + 5 + (4 - 1), lSil);
      const pFam = await pal({ axe: 'niveau2', inclure: rayonSil._id });
      const somme = (k) => pFam.lignes.reduce((t, x) => t + (x[k] || 0), 0);
      check('Clic sur le rayon → ses familles ; total du rayon = somme des familles', pFam.lignes.length === 2 && near(somme('ca_ht'), lSil.ca_ht) && somme('qte') === 5 && near(somme('marge'), lSil.marge), pFam.lignes);
      const pArt = await pal({ axe: 'article', inclure: rayonSil._id });
      const ida = (x) => pArt.lignes.find((l) => l.nom === x.designation);
      check('Articles d\'un rayon directement (sans passer par les familles), invendus compris avec leur stock',
        pArt.lignes.length === 4 && ida(a4)?.qte === 0 && ida(a4)?.stock === 5 && ida(a1)?.classement?.join(' › ') === 'SILICONE T › Silicone Samsung T', pArt.lignes.map((l) => [l.nom, l.qte, l.stock]));
      const pExc = await pal({ axe: 'article', exclure: [rayonSil._id, rayonGl._id].join(',') });
      check('Exclusion de 2 rayons : aucun de leurs articles', !pExc.lignes.some((l) => [a1, a2, a3, a4, a5].some((x) => x.designation === l.nom)) && pExc.lignes.length > 0, pExc.lignes.length);
      const pAsc = await pal({ axe: 'article', inclure: rayonSil._id, tri: 'qte', ordre: 'asc' });
      check('Tri croissant par quantité (moins vendus d\'abord)', pAsc.lignes[0].nom === a4.designation, pAsc.lignes.map((l) => l.nom));
      const pMarge = await pal({ axe: 'article', inclure: rayonSil._id, tri: 'marge' });
      check('Tri par marge : l\'article vendu à perte en dernier', pMarge.lignes[pMarge.lignes.length - 1].nom === a5.designation && pMarge.lignes[pMarge.lignes.length - 1].marge < 0, pMarge.lignes.map((l) => [l.nom, l.marge]));
      const pCli = await pal({ axe: 'client' }); const pVen = await pal({ axe: 'vendeur' }); const pBou = await pal({ axe: 'boutique' }); const pTout = await pal({ axe: 'article' });
      check('Palmarès clients / vendeurs / boutiques : même total que les articles', [pCli, pVen, pBou].every((p) => near(p.total.ca_ht, pTout.total.ca_ht)) && pVen.lignes.some((l) => /owner_v/.test(l.nom)), [pCli.total.ca_ht, pVen.total.ca_ht, pBou.total.ca_ht, pTout.total.ca_ht]);
      const pRech = await pal({ axe: 'article', recherche: 'iphone 13 t' });
      check('Recherche rapide', pRech.lignes.length === 1 && pRech.lignes[0].nom === a2.designation, pRech.lignes.map((l) => l.nom));
      const pMag = await pal({ axe: 'article', inclure: rayonSil._id, tri: 'marge' }, TM);
      check('Droits : sans autorisation, ni coût ni marge ni valeur du stock (tri par marge ignoré)', pMag && pMag.marges === false && pMag.tri === 'ca' && pMag.lignes.every((l) => !('marge' in l) && !('cout' in l) && !('valeur_stock' in l)) && !('marge' in pMag.total), pMag);
      r = await api('GET', '/catalogue/statistiques' + qs(per), { token: TM, boutique: A });
      check('Droits : statistiques par catalogue sans marge pour le magasinier', r.status === 200 && r.body.data.marges === false && !('marge' in r.body.data.total), r.body.data?.total);
      r = await api('GET', '/analyses/palmares' + qs(per), { token: tVend, boutique: A });
      check('Droits : un vendeur n\'a pas accès aux analyses (403)', r.status === 403, r.status);

      // Excel = données affichées
      const ExcelJS = req('node_modules/exceljs');
      const xl = async (url) => {
        const res = await fetch(BASE + url, { headers: { Authorization: `Bearer ${T}`, 'X-Boutique-Id': String(A) } });
        const wb = new ExcelJS.Workbook(); await wb.xlsx.load(Buffer.from(await res.arrayBuffer()));
        return { ct: res.headers.get('content-type'), wb };
      };
      const xp = await xl('/analyses/palmares' + qs({ ...per, axe: 'article', inclure: rayonSil._id, format: 'xlsx' }));
      const ws = xp.wb.worksheets[0];
      const caCol = ws.getRow(1).values.indexOf('CA HT');
      let caXl = 0; for (let i = 2; i < ws.rowCount; i++) caXl += Number(ws.getRow(i).getCell(caCol).value) || 0;
      check('Export Excel du palmarès : mêmes lignes et même CA que l\'écran', /spreadsheet/.test(xp.ct) && ws.rowCount === pArt.lignes.length + 2 && near(caXl, pArt.total.ca_ht) && ws.getRow(ws.rowCount).getCell(1).value === 'Total', { rows: ws.rowCount, caXl, ca: pArt.total.ca_ht });

      // ---- Lot 4 : santé des articles ----
      const sa = (await api('GET', '/analyses/sante' + qs({ ...per, inclure: [rayonSil._id, rayonGl._id].join(',') }), o())).body.data;
      const so = (x) => sa.articles.find((l) => l.nom === x.designation);
      check('Santé : support jamais vendu = stock dormant ; écouteurs vendus à perte',
        so(a4)?.observation === 'dormant' && so(a4)?.vendus === 0 && so(a5)?.a_perte === true && sa.resume.dormant >= 1 && sa.resume.a_perte >= 1, sa.articles.map((l) => [l.nom, l.observation, l.a_perte]));
      check('Santé : jours de stock = stock ÷ ventes par jour', near(so(a3).couverture_jours, Math.round((6 / (4 / sa.periode.jours)) * 10) / 10, 0.11), [so(a3), sa.periode.jours]);
      const xs = await xl('/analyses/sante' + qs({ ...per, inclure: rayonSil._id, observation: 'dormant', format: 'xlsx' }));
      check('Export Excel santé : seulement la vue choisie (dormants)', xs.wb.worksheets[0].rowCount === 1 + sa.articles.filter((a) => a.observation === 'dormant' && a.classement[0] === 'SILICONE T').length, xs.wb.worksheets[0].rowCount);

      // ---- Lot 5 : évolution et comparaison ----
      const ev = (await api('GET', '/analyses/evolution' + qs({ ...per, inclure: rayonSil._id, pas: 'jour' }), o())).body.data;
      check('Évolution : somme des points = total du palmarès', near(ev.points.reduce((t, p) => t + p.ca_ht, 0), lSil.ca_ht) && ev.points.length >= 1, ev);
      const cp = (await api('GET', '/analyses/comparaison' + qs({ from: precDebut, to: precFin, from2: debutMois, to2: jour, axe: 'niveau2', inclure: rayonSil._id, activite: 'commerce' }), o())).body.data;
      const lS = cp.lignes.find((l) => l.noeud === String(famS._id));
      check('Comparaison mois précédent / mois en cours : A = 0, B = ventes ; écart juste',
        cp && near(cp.total.b.ca_ht, lSil.ca_ht) && cp.total.a.ca_ht === 0 && lS && lS.a.qte === 0 && lS.b.qte === 2 && near(lS.ecart.ca_ht, lS.b.ca_ht), cp && { t: cp.total, lS });
      const fin2 = (await api('GET', '/statistiques/financier' + qs({ from: debutMois, to: jour }), o())).body.data;
      const iCa = cp.indicateurs?.find((x) => x.cle === 'ca');
      const iBn = cp.indicateurs?.find((x) => x.cle === 'benefice_net');
      check('Comparaison : indicateurs financiers (CA, marge, dépenses, bénéfice) = onglet Résultat',
        iCa && near(iCa.b, fin2.commerce.ca) && near(iBn.b, fin2.commerce.benefice_net) && cp.indicateurs.length === 5, cp.indicateurs);
      const ex = (x, y) => (x ? Math.round(((y - x) / Math.abs(x)) * 1000) / 10 : null);
      check('Comparaison : évolution % = (B − A) / A', cp.indicateurs.every((x) => x.evolution === ex(x.a, x.b) || (x.a === 0 && x.evolution === (x.b ? null : 0))), cp.indicateurs);
      const cpMag = (await api('GET', '/analyses/comparaison' + qs({ from: precDebut, to: precFin, from2: debutMois, to2: jour, axe: 'article' }), { token: TM, boutique: A })).body.data;
      check('Comparaison sans droits : ni indicateurs financiers ni marges', cpMag && cpMag.indicateurs === null && cpMag.lignes.every((l) => !('marge' in l.b)), cpMag && cpMag.indicateurs);
      const xc = await xl('/analyses/comparaison' + qs({ from: precDebut, to: precFin, from2: debutMois, to2: jour, axe: 'niveau2', inclure: rayonSil._id, format: 'xlsx' }));
      check('Export Excel de la comparaison (indicateurs + détail)', xc.wb.worksheets.length === 2 && xc.wb.worksheets[1].rowCount === cp.lignes.length + 1, xc.wb.worksheets.map((w) => [w.name, w.rowCount]));

      // ---- Lot 3 : archivage ----
      r = await api('PUT', `/catalogue/${rayonGl._id}`, o({ body: { isActive: false } }));
      const r2 = await api('POST', '/catalogue/classer', o({ body: { ids: [a3._id], noeud: rayonGl._id } }));
      const pGl = await pal({ axe: 'niveau1', inclure: rayonGl._id });
      check('Archiver un rayon : plus de classement dedans, mais ses ventes et ses articles restent dans les statistiques',
        r.status === 200 && r2.status === 400 && /archivé/.test(r2.body.message || '') && pGl.lignes[0]?.qte === 4 && pGl.lignes[0]?.archive === true, { r2: r2.body, l: pGl.lignes[0] });
      r = await api('POST', '/catalogue/rattacher', o({ body: { ids: [famI._id], parent: null } }));
      check('Retirer une famille de son rayon (retour au premier niveau)', r.status === 200 && r.body.data.deplaces === 1, r.body);
    }
    // ---------- Commissions lot 1 : commercial ≠ caissier (en fin de suite : ne décale pas les numéros) ----------
    {
      const User = req('src/models/User');
      const uv = await runAsSystem(async () => User.findOne({ username: 'vend_v' }).select('_id').lean().exec());
      const uc = await runAsSystem(async () => User.findOne({ username: 'caisse_v' }).select('_id').lean().exec());
      const t1 = (await api('GET', `/ventes/${tk1.ticket._id}`, o())).body.data;
      check('Commissions lot 1 : ticket payé → commercial = caissier par défaut, réglé le jour même',
        String(t1.commercial?._id) === String(uc._id) && String(t1.createdBy?._id) === String(uc._id) && !!t1.regleLe, { c: t1.commercial, r: t1.regleLe });
      let x = await api('POST', '/ventes/comptoir', c({ body: { commercial: uv._id, lignes: [{ designation: 'Conseil', quantite: 1, prixUnitaire: 5 }], paiements: [{ mode: 'ESPECES', montant: 10 }] } }));
      const tkV = x.body.data?.ticket;
      check('Commissions lot 1 : ticket enregistré par le caissier pour un autre commercial',
        x.status === 201 && String(tkV.commercial?._id) === String(uv._id) && String(tkV.createdBy?._id) === String(uc._id), x.body);
      x = await api('POST', '/ventes/comptoir', c({ body: { commercial: new mongoose.Types.ObjectId(), lignes: [{ designation: 'Conseil', quantite: 1, prixUnitaire: 5 }], paiements: [{ mode: 'ESPECES', montant: 5 }] } }));
      check('Commissions lot 1 : commercial inconnu refusé', x.status === 400, x.body);
      x = await api('PUT', `/ventes/${tk1.ticket._id}/commercial`, c({ body: { commercial: uv._id } }));
      check('Commissions lot 1 : caissier (comptoir seul) ne change pas le commercial', x.status === 403, x.status);
      x = await api('PUT', `/ventes/${tk1.ticket._id}/commercial`, o({ body: { commercial: uv._id } }));
      check('Commissions lot 1 : commercial modifiable après validation (responsable)', x.status === 200 && String(x.body.data.commercial?._id) === String(uv._id) && String(x.body.data.createdBy?._id) === String(uc._id), x.body);
      x = await api('GET', `/ventes?type=TICKET&commercial=${uv._id}`, o());
      check('Commissions lot 1 : liste filtrée par commercial', x.status === 200 && x.body.data.length >= 2 && x.body.data.some((d) => d._id === tkV._id) && x.body.data.every((d) => String(d.commercial?._id) === String(uv._id)), x.body.data?.map((d) => d.numero));
      await api('PUT', `/ventes/${tk1.ticket._id}/commercial`, o({ body: { commercial: uc._id } }));
    }
    // ---------- Commissions lot 2 : règles communes Atelier & Commerce ----------
    {
      const User = req('src/models/User');
      const uv = await runAsSystem(async () => User.findOne({ username: 'vend_v' }).select('_id').lean().exec());
      const uc = await runAsSystem(async () => User.findOne({ username: 'caisse_v' }).select('_id').lean().exec());
      const uo = await runAsSystem(async () => User.findOne({ username: 'other_v' }).select('_id').lean().exec());
      const tel = (await api('POST', '/catalogue', o({ body: { nom: 'Téléphones L2' } }))).body.data;
      const acc = (await api('POST', '/catalogue', o({ body: { nom: 'Accessoires GSM L2' } }))).body.data;
      const coques = (await api('POST', '/catalogue', o({ body: { nom: 'Coques L2', parent: acc._id } }))).body.data;
      const regle = (body) => api('POST', '/remuneration/regles', o({ body: { validFrom: '2026-01-01', ...body } }));
      let x = await regle({ nom: 'C1 Téléphones 1 %', activites: ['COMMERCE'], noeuds: [tel._id], typeCalcul: 'pourcentage', base: 'ca', baseTaxe: 'HT', taux: 1 });
      check('Commissions lot 2 : règle Commerce (1 % du CA HT des Téléphones, chaque commercial)', x.status === 201 && x.body.data.activites.join() === 'COMMERCE' && x.body.data.attribution === 'auteur' && x.body.data.baseTaxe === 'HT', x.body);
      const c1 = x.body.data;
      x = await regle({ nom: 'mauvaise base', activites: ['COMMERCE'], typeCalcul: 'pourcentage', base: 'prix_vente', taux: 1 });
      check('Commissions lot 2 : base « prix du dossier » refusée pour le Commerce', x.status === 400, x.body);
      x = await regle({ nom: 'équipe vide', activites: ['COMMERCE'], typeCalcul: 'pourcentage', base: 'marge_brute', taux: 5, attribution: 'equipe' });
      check('Commissions lot 2 : équipe sans bénéficiaire refusée', x.status === 400, x.body);
      x = await regle({ nom: 'équipe 90', activites: ['COMMERCE'], noeuds: [acc._id], typeCalcul: 'pourcentage', base: 'marge_brute', taux: 5, attribution: 'equipe', beneficiaires: [uv._id, uc._id], partsEquipe: [{ user: uv._id, pct: 60 }, { user: uc._id, pct: 30 }] });
      check('Commissions lot 2 : parts d\'équipe ≠ 100 % refusées', x.status === 400 && /100 %/.test(x.body.message), x.body);
      x = await regle({ nom: 'caissier atelier', activites: ['ATELIER'], typeCalcul: 'pourcentage', base: 'ca', taux: 1, attribution: 'caissier' });
      check('Commissions lot 2 : « caissier » refusé sans Commerce', x.status === 400, x.body);
      x = await regle({ nom: 'étranger', activites: ['COMMERCE'], typeCalcul: 'fixe_vente', montantFixe: 1, attribution: 'designes', beneficiaires: [uo._id] });
      check('Commissions lot 2 : bénéficiaire d\'une autre société refusé', x.status === 404, x.body);
      x = await regle({ nom: 'C2 coques 3 DT', activites: ['COMMERCE'], noeuds: [coques._id], typeCalcul: 'fixe_unite', montantFixe: 3, operations: 'realisees', beneficiaires: [uv._id] });
      check('Commissions lot 2 : 3 DT par coque vendue (réalisées) pour un commercial', x.status === 201 && x.body.data.operations === 'realisees' && String(x.body.data.reparateur) === String(uv._id), x.body);
      x = await regle({ nom: 'C3 accessoires 5 % marge', activites: ['COMMERCE'], noeuds: [acc._id], typeCalcul: 'pourcentage', base: 'marge_brute', taux: 5 });
      check('Commissions lot 2 : rayon parent d\'une règle existante → avertissement de concurrence (pas de refus)',
        x.status === 201 && x.body.avertissements?.some((a) => a.niveau === 'concurrence' && a.nom === 'C2 coques 3 DT'), x.body);
      // Atelier : règle classique générale + règle « % du CA » de l'atelier pour tous → double commission
      x = await regle({ nom: 'A1 pièces 10 %', typeCalcul: 'pourcentage', base: 'prix_vente', taux: 10 });
      check('Commissions lot 2 : règle Atelier classique (sans activité = Atelier)', x.status === 201 && x.body.data.activites.join() === 'ATELIER', x.body);
      x = await regle({ nom: 'A2 CA atelier 2 %', activites: ['ATELIER'], typeCalcul: 'pourcentage', base: 'ca_cloture', taux: 2 });
      check('Commissions lot 2 : double commission non prévue refusée (409, règle en conflit nommée)',
        x.status === 409 && x.body.code === 'REGLES_CHEVAUCHEMENT' && x.body.details?.some((d) => d.nom === 'A1 pièces 10 %'), x.body);
      x = await regle({ nom: 'A2 CA atelier 2 %', activites: ['ATELIER'], typeCalcul: 'pourcentage', base: 'ca_cloture', taux: 2, cumulable: true });
      check('Commissions lot 2 : même règle « cumulable » acceptée (cumul prévu signalé)', x.status === 201 && x.body.avertissements?.some((a) => a.niveau === 'cumul'), x.body);
      // Mixte : bénéfice net clôturé Atelier + Commerce pour un collaborateur désigné
      x = await regle({ nom: 'M1 mixte 10 %', activites: ['ATELIER', 'COMMERCE'], familles: [S.cat.famille], noeuds: [acc._id], typeCalcul: 'pourcentage', base: 'benefice_net', taux: 10, attribution: 'designes', beneficiaires: [uv._id], cumulable: true });
      check('Commissions lot 2 : règle mixte Atelier + Commerce (familles + rayons, un collaborateur)', x.status === 201 && x.body.data.activites.length === 2 && x.body.data.noeuds.length === 1, x.body);
      x = await api('GET', '/remuneration/regles?activite=COMMERCE', o());
      check('Commissions lot 2 : liste filtrée par activité, rayons et bénéficiaires lisibles',
        x.status === 200 && x.body.data.length === 4 && x.body.data.every((r) => r.activites.includes('COMMERCE')) && x.body.data.find((r) => r.nom === 'C1 Téléphones 1 %')?.noeuds[0]?.nom === 'Téléphones L2'
        && x.body.data.find((r) => r.nom === 'M1 mixte 10 %')?.portee === 'mensuelle', x.body.data?.map((r) => [r.nom, r.portee]));
      x = await api('GET', '/remuneration/regles/chevauchements', o());
      check('Commissions lot 2 : tableau des chevauchements', x.status === 200 && x.body.data.some((c) => [c.nomA, c.nomB].includes('C3 accessoires 5 % marge') && [c.nomA, c.nomB].includes('C2 coques 3 DT')), x.body.data);
      x = await api('PUT', `/remuneration/regles/${c1._id}`, o({ body: { taux: 1.5 } }));
      check('Commissions lot 2 : modification d\'une règle Commerce (non utilisée)', x.status === 200 && x.body.data.taux === 1.5, x.body);
      for (const r of (await api('GET', '/remuneration/regles', o())).body.data) await api('DELETE', `/remuneration/regles/${r._id}`, o());
    }
    // ---------- Commissions lot 3 : calcul mensuel des règles communes (exemples du cahier) ----------
    {
      const near = (a, b, tol = 0.002) => Math.abs((Number(a) || 0) - (Number(b) || 0)) <= tol;
      const User = req('src/models/User');
      const id = async (u) => String((await runAsSystem(async () => User.findOne({ username: u }).select('_id').lean().exec()))._id);
      const uv = await id('vend_v'); const uc = await id('caisse_v'); const uo = await id('owner_v');
      const mois = new Date().toISOString().slice(0, 7);
      const tel = (await api('POST', '/catalogue', o({ body: { nom: 'Téléphones L3' } }))).body.data;
      const acc = (await api('POST', '/catalogue', o({ body: { nom: 'Accessoires L3' } }))).body.data;
      const coq = (await api('POST', '/catalogue', o({ body: { nom: 'Coques L3', parent: acc._id } }))).body.data;
      const art = async (designation, quantite, coutUnitaire, prixVente) => (await api('POST', '/stock', o({ body: { designation, typeArticle: S.ta2._id, usage: 'vente', prixVente, quantite, coutUnitaire } }))).body.data;
      const phone = await art('Smartphone L3', 10, 500, 1190);
      const coque = await art('Coque L3', 20, 4, 11.9);
      await api('POST', '/catalogue/classer', o({ body: { ids: [phone._id], noeud: tel._id } }));
      await api('POST', '/catalogue/classer', o({ body: { ids: [coque._id], noeud: coq._id } }));
      const regle = async (body) => {
        const x = await api('POST', '/remuneration/regles', o({ body: { validFrom: '2026-01-01', activites: ['COMMERCE'], ...body } }));
        if (x.status !== 201) console.log('règle refusée', body.nom, x.body);
        return x.body.data;
      };
      const R1 = await regle({ nom: 'L3 1 % Téléphones', noeuds: [tel._id], typeCalcul: 'pourcentage', base: 'ca', baseTaxe: 'HT', taux: 1, beneficiaires: [uv] });
      const R2 = await regle({ nom: 'L3 3 DT coque', noeuds: [coq._id], typeCalcul: 'fixe_unite', montantFixe: 3, operations: 'realisees' });
      const R3 = await regle({ nom: 'L3 5 % marge accessoires', noeuds: [acc._id], typeCalcul: 'pourcentage', base: 'marge_brute', taux: 5 });
      const R4 = await regle({ nom: 'L3 2 DT par vente caissier', noeuds: [tel._id, acc._id], typeCalcul: 'fixe_vente', montantFixe: 2, operations: 'realisees', attribution: 'caissier', cumulable: true });
      const R5 = await regle({ nom: 'L3 équipe 1 % CA clôturé', noeuds: [tel._id, acc._id], typeCalcul: 'pourcentage', base: 'ca_cloture', baseTaxe: 'TTC', taux: 1, attribution: 'equipe', beneficiaires: [uv, uc], partsEquipe: [{ user: uv, pct: 60 }, { user: uc, pct: 40 }], cumulable: true });
      const R6 = await regle({ nom: 'L3 prime 100', typeCalcul: 'prime_fixe', montantFixe: 100, attribution: 'designes', beneficiaires: [uv], boutiqueCible: A, cumulable: true });
      check('Commissions lot 3 : 6 règles Commerce créées', [R1, R2, R3, R4, R5, R6].every(Boolean));

      const cc = (extra = {}) => ({ token: tCaisse, boutique: A, ...extra });
      let x = await api('POST', '/ventes/comptoir', cc({ body: { commercial: uv, prixSaisis: 'TTC', lignes: [{ stock: phone._id, quantite: 1, prixUnitaire: 1190 }, { stock: coque._id, quantite: 4, prixUnitaire: 11.9 }], paiements: [{ mode: 'CARTE', montant: 1237.6 }] } }));
      const T1 = x.body.data?.ticket;
      x = await api('POST', '/ventes/comptoir', cc({ body: { prixSaisis: 'TTC', lignes: [{ stock: coque._id, quantite: 2, prixUnitaire: 11.9 }], paiements: [{ mode: 'CARTE', montant: 23.8 }] } }));
      const T2 = x.body.data?.ticket;
      x = await api('POST', '/ventes', o({ body: { type: 'FACTURE', client: S.cli._id, prixSaisis: 'TTC', commercial: uv, lignes: [{ type: 'article', stock: phone._id, quantite: 1, prixUnitaire: 1190 }] } }));
      const F1 = (await api('POST', `/ventes/${x.body.data._id}/valider`, o())).body.data;
      check('Commissions lot 3 : ventes du test (2 tickets payés, 1 facture non payée)', T1 && T2 && F1?.numero && !F1.regleLe, { T1: !!T1, T2: !!T2, F1 });
      const htPhone = T1.lignes[0].montantHT;

      const calc = async () => (await api('POST', '/remuneration/commissions/calculate', o({ body: { mois } }))).body;
      const coms = async () => (await api('GET', `/remuneration/commissions?mois=${mois}`, o())).body.data.filter((c) => c.sourceType === 'REGLE');
      const de = (liste, R, u) => liste.filter((c) => String(c.regle) === String(R._id) && String(c.reparateur?._id || c.reparateur) === u && c.statut !== 'annulee');
      const somme = (l) => Math.round(l.reduce((t, c) => t + c.montant, 0) * 1000) / 1000;
      x = await calc();
      let L = await coms();
      check('Exemple 1 : 1 % du CA HT des Téléphones (ticket + facture réalisés) pour le commercial choisi', near(somme(de(L, R1, uv)), (2 * htPhone) / 100) && de(L, R1, uc).length === 0, { attendu: (2 * htPhone) / 100, l: de(L, R1, uv).map((c) => c.montant), msg: x.message });
      check('Exemple 3 : 3 DT par coque — 4 coques = 12 DT (commercial), 2 coques = 6 DT (caissier vendeur)', near(somme(de(L, R2, uv)), 12) && near(somme(de(L, R2, uc)), 6), L.filter((c) => String(c.regle) === String(R2._id)).map((c) => [c.reparateur?.username, c.montant]));
      check('Concurrence : les coques vont à la règle la plus précise (3 DT), pas à « 5 % marge accessoires »', de(L, R3, uv).length === 0 && de(L, R3, uc).length === 0, L.filter((c) => String(c.regle) === String(R3._id)).map((c) => c.montant));
      check('Caissier : 2 DT par vente enregistrée à son nom (cumulable)', near(somme(de(L, R4, uc)), 4) && near(somme(de(L, R4, uo)), 2), L.filter((c) => String(c.regle) === String(R4._id)).map((c) => [c.reparateur?.username, c.montant]));
      check('Équipe 60/40 sur le CA clôturé TTC : facture non payée exclue, partage au millime', near(somme(de(L, R5, uv)), 7.568) && near(somme(de(L, R5, uc)), 5.046), L.filter((c) => String(c.regle) === String(R5._id)).map((c) => [c.reparateur?.username, c.montant, c.details?.equipe]));
      check('Prime fixe mensuelle 100 DT', near(somme(de(L, R6, uv)), 100), de(L, R6, uv));
      check('Détail : base, activité et opérations conservés', de(L, R1, uv)[0]?.details?.parActivite?.COMMERCE > 0 && de(L, R1, uv)[0].details.nbOperations === 2 && de(L, R1, uv)[0].details.activites.join() === 'COMMERCE', de(L, R1, uv)[0]?.details);
      x = await calc();
      L = await coms();
      check('Recalcul sans changement : aucune commission en double', de(L, R2, uv).length === 1 && de(L, R5, uv).length === 1, x.message);

      // Validation puis retour d'une coque : régularisation dans le même mois de référence
      x = await api('POST', '/remuneration/commissions/valider', o({ body: { ids: L.map((c) => c._id) } }));
      check('Validation des commissions du mois', x.status === 200 && x.body.data.validees === L.length, x.body);
      x = await api('POST', `/ventes/${T1._id}/avoir-rapide`, o({ body: { nature: 'retour', lignes: [{ index: 1, quantite: 1 }], remboursement: { mode: 'CARTE' } } }));
      check('Retour d\'une coque du ticket', x.status === 200 || x.status === 201, x.body);
      x = await calc();
      L = await coms();
      const r2uv = de(L, R2, uv);
      check('Retour après validation : régularisation −3 DT « calculée » (la validée reste 12)',
        r2uv.length === 2 && r2uv.some((c) => c.statut === 'validee' && near(c.montant, 12)) && r2uv.some((c) => c.statut === 'calculee' && near(c.montant, -3) && /Régularisation/.test(c.motif)), r2uv.map((c) => [c.statut, c.montant, c.motif]));
      // Paiement de la facture : elle entre dans le CA clôturé (régularisation positive)
      x = await api('POST', '/reglements', o({ body: { client: S.cli._id, mode: 'ESPECES', montant: F1.netAPayer, affectations: [{ document: F1._id, montant: F1.netAPayer }] } }));
      check('Facture payée → réglée entièrement', x.status === 201, x.body);
      x = await calc();
      L = await coms();
      const pot = Math.round(((1237.6 - 11.9 + 23.8 + 1190) * 1) * 10) / 1000; // 1 % du CA clôturé TTC
      check('Facture réglée : l\'équipe touche le complément (validé + régularisation = 1 % du nouveau CA clôturé)',
        near(somme(de(L, R5, uv)) + somme(de(L, R5, uc)), pot, 0.003), { pot, uv: de(L, R5, uv).map((c) => [c.statut, c.montant]), uc: de(L, R5, uc).map((c) => [c.statut, c.montant]) });
      x = await api('GET', `/remuneration/historique?mois=${mois}&activite=COMMERCE`, o());
      check('Historique filtré Commerce : lignes « Règle … », activité, régularisation',
        x.status === 200 && x.body.data.some((l) => /Régularisation — Règle « L3 3 DT coque »/.test(l.libelle)) && x.body.data.every((l) => l.activites.includes('COMMERCE')), x.body.data?.slice(0, 3));
      for (const r of (await api('GET', '/remuneration/regles', o())).body.data) await api('DELETE', `/remuneration/regles/${r._id}`, o());
    }
    // ---------- Commissions lot 4 : bénéfice net (Commerce, mixte Atelier + Commerce) ----------
    {
      const near = (a, b, tol = 0.003) => Math.abs((Number(a) || 0) - (Number(b) || 0)) <= tol;
      const User = req('src/models/User');
      const uv = String((await runAsSystem(async () => User.findOne({ username: 'vend_v' }).select('_id').lean().exec()))._id);
      const mois = new Date().toISOString().slice(0, 7);
      const cc = (extra = {}) => ({ token: tCaisse, boutique: A, ...extra });
      const art = async (designation, quantite, coutUnitaire, prixVente) => (await api('POST', '/stock', o({ body: { designation, typeArticle: S.ta2._id, usage: 'vente', prixVente, quantite, coutUnitaire } }))).body.data;
      // Atelier : famille « Informatique L4 », une réparation sortie réparée de 2 000 DT (sans pièce)
      const Famille = req('src/models/Famille'); const Categorie = req('src/models/Categorie');
      const famI = await runAsSystem(async () => Famille.create({ organisation: S.org._id, nom: 'Informatique L4' }));
      const catI = await runAsSystem(async () => Categorie.create({ organisation: S.org._id, nom: 'PC L4', famille: famI._id }));
      await runAsSystem(async () => Reparation.create({
        organisation: S.org._id, boutique: S.A._id, client: S.cli._id, categorie: catI._id, objet: S.r1.objet, marque: S.mar._id,
        panneType: ['Carte mère'], status: S.r1.status, createdBy: S.r1.createdBy, prix: 2000, acompte: 2000, paymentType: 'paid',
        dateCloture: new Date(), dateLivraison: new Date(),
      }));
      // Commerce : rayon « PC occasion L4 », 2 PC vendus 1 190 TTC (coût 600) par le commercial
      const pcN = (await api('POST', '/catalogue', o({ body: { nom: 'PC occasion L4' } }))).body.data;
      const pc = await art('PC portable L4', 10, 600, 1190);
      await api('POST', '/catalogue/classer', o({ body: { ids: [pc._id], noeud: pcN._id } }));
      let x = await api('POST', '/ventes/comptoir', cc({ body: { commercial: uv, prixSaisis: 'TTC', lignes: [{ stock: pc._id, quantite: 2, prixUnitaire: 1190 }], paiements: [{ mode: 'CARTE', montant: 2380 }] } }));
      const tk = x.body.data?.ticket;
      const margePc = Math.round((tk.lignes[0].montantHT - 1200) * 1000) / 1000;
      x = await api('POST', '/remuneration/regles', o({ body: {
        nom: 'L4 mixte 10 %', validFrom: '2026-01-01', activites: ['ATELIER', 'COMMERCE'], familles: [famI._id], noeuds: [pcN._id],
        typeCalcul: 'pourcentage', base: 'benefice_net_periode', taux: 10, attribution: 'designes', beneficiaires: [uv], cumulable: true,
      } }));
      const RM = x.body.data;
      check('Exemple 5 : règle mixte créée', x.status === 201, x.body);
      // Exemple 4 : 25 % du bénéfice net CLÔTURÉ du rayon, charges du Commerce au prorata du CA
      const pc2N = (await api('POST', '/catalogue', o({ body: { nom: 'Tablettes L4' } }))).body.data;
      const tab = await art('Tablette L4', 10, 300, 595);
      await api('POST', '/catalogue/classer', o({ body: { ids: [tab._id], noeud: pc2N._id } }));
      x = await api('POST', '/ventes/comptoir', cc({ body: { commercial: uv, prixSaisis: 'TTC', lignes: [{ stock: tab._id, quantite: 2, prixUnitaire: 595 }], paiements: [{ mode: 'CARTE', montant: 1190 }] } }));
      const tkT = x.body.data?.ticket;
      x = await api('POST', '/ventes', o({ body: { type: 'FACTURE', client: S.cli._id, prixSaisis: 'TTC', commercial: uv, lignes: [{ type: 'article', stock: tab._id, quantite: 3, prixUnitaire: 595 }] } }));
      await api('POST', `/ventes/${x.body.data._id}/valider`, o()); // non payée : exclue du clôturé
      x = await api('POST', '/depenses', o({ body: { type: 'DIVERSE', categorieDiverse: 'Autre', montant: 50, designation: 'Pub Commerce L4', affectation: 'COMMERCE' } }));
      check('Dépense du Commerce du mois', x.status === 201 && x.body.data.affectation === 'COMMERCE', x.body);
      x = await api('POST', '/remuneration/regles', o({ body: {
        nom: 'L4 25 % net clôturé', validFrom: '2026-01-01', activites: ['COMMERCE'], noeuds: [pc2N._id], typeCalcul: 'pourcentage', base: 'benefice_net',
        taux: 25, chargesCommerce: 'prorata_ca', cumulable: true,
      } }));
      const R4 = x.body.data;
      check('Exemple 4 : règle créée (charges au prorata du CA)', x.status === 201 && R4.chargesCommerce === 'prorata_ca', x.body);

      x = await api('POST', '/remuneration/commissions/calculate', o({ body: { mois } }));
      const L = (await api('GET', `/remuneration/commissions?mois=${mois}`, o())).body.data.filter((c) => c.sourceType === 'REGLE' && c.statut !== 'annulee');
      const cm = L.find((c) => String(c.regle) === String(RM._id));
      // Atelier : bénéfice en TTC (convention des commissions de l'atelier) — prix saisis HT ici : 2 000 × 1,19
      const benA = cm?.details?.benefice?.atelier?.benefice;
      const att = (benA + margePc) * 0.1;
      check('Exemple 5 : 10 % de (bénéfice Atelier + bénéfice Commerce) — une seule commission, part de chaque activité',
        cm && [2000, 2380].some((v) => near(benA, v)) && near(cm.montant, att) && near(cm.details.parActivite.ATELIER, (cm.montant * benA) / (benA + margePc), 0.002) && near(cm.details.parActivite.ATELIER + cm.details.parActivite.COMMERCE, cm.montant)
        && near(cm.details.benefice.commerce.benefice, margePc), { attendu: att, cm: cm && { m: cm.montant, d: cm.details }, msg: x.body.message });
      check('Règle désactivée en cours de mois : la prime fixe du mois reste due (pas de régularisation)', !/régularisation/.test(x.body.message), x.body.message);
      check('Sans répartition des charges : présenté comme « marge après charges directes », pas comme bénéfice net complet',
        /pas un bénéfice net complet/.test(cm?.details?.benefice?.commerce?.libelle || ''), cm?.details?.benefice?.commerce);
      const c4 = L.find((c) => String(c.regle) === String(R4._id));
      const b4 = c4?.details?.benefice?.commerce;
      const margeT = Math.round((tkT.lignes[0].montantHT - 600) * 1000) / 1000;
      check('Exemple 4 : facture non réglée exclue ; charges du Commerce réparties ; 25 % du bénéfice net clôturé',
        c4 && near(b4.marge_ht, margeT) && b4.charges > 0 && near(c4.montant, (margeT - b4.charges) * 0.25) && /Bénéfice net du Commerce/.test(b4.libelle),
        { margeT, c4: c4 && { m: c4.montant, b4 } });
      for (const r of (await api('GET', '/remuneration/regles', o())).body.data) await api('DELETE', `/remuneration/regles/${r._id}`, o());
    }
    // ---------- Commissions lot 5 : primes typées + résultat Atelier / Commerce / Global ----------
    {
      const near = (a, b, tol = 0.003) => Math.abs((Number(a) || 0) - (Number(b) || 0)) <= tol;
      const User = req('src/models/User');
      const uv = String((await runAsSystem(async () => User.findOne({ username: 'vend_v' }).select('_id').lean().exec()))._id);
      const d = new Date();
      const jour = d.toISOString().slice(0, 10);
      const debut = `${jour.slice(0, 7)}-01`;
      // commissions mensuelles : datées du dernier jour de leur mois de référence
      const finMoisJ = new Date(Date.UTC(d.getFullYear(), d.getMonth() + 1, 0)).toISOString().slice(0, 10);
      const fin = async () => (await api('GET', `/statistiques/financier?from=${debut}&to=${finMoisJ}`, o())).body.data;
      const F0 = await fin();
      let x = await api('POST', '/remuneration/ecritures', o({ body: { reparateur: uv, type: 'prime', montant: 40, libelle: 'Objectif ventes PC', typePrime: 'objectif', activite: 'COMMERCE' } }));
      check('Prime sur objectif commercial pour le Commerce (nature, activité, motif)', x.status === 201 && x.body.data.typePrime === 'objectif' && x.body.data.activite === 'COMMERCE', x.body);
      x = await api('POST', '/remuneration/ecritures', o({ body: { reparateur: uv, type: 'prime', montant: 10, libelle: 'x', typePrime: 'bonus' } }));
      check('Nature de prime inconnue refusée', x.status === 400, x.body);
      const F1 = await fin();
      check('Prime Commerce : déduite du Commerce seulement ; global = Atelier + Commerce (comptée une fois)',
        near(F1.commerce.primes_commissions - F0.commerce.primes_commissions, 40) && near(F1.atelier.primes_commissions, F0.atelier.primes_commissions)
        && near(F1.global.primes_commissions, F1.atelier.primes_commissions + F1.commerce.primes_commissions)
        && near(F1.commerce.benefice_final, F1.commerce.benefice_net - F1.commerce.primes_commissions), { F0: [F0.atelier.primes_commissions, F0.commerce.primes_commissions], F1: [F1.atelier.primes_commissions, F1.commerce.primes_commissions, F1.global.primes_commissions] });
      // Les commissions des règles (lots 3-4) entrent dans le Commerce pour leur part Commerce
      const coms = (await api('GET', `/remuneration/commissions?from=${debut}&to=${finMoisJ}`, o())).body.data.filter((c) => c.sourceType === 'REGLE' && c.statut !== 'annulee');
      const partCo = coms.reduce((t, c) => t + (c.details?.parActivite?.COMMERCE || 0), 0);
      const det = (await api('GET', `/statistiques/financier/detail?indicateur=primes_commerce&from=${debut}&to=${finMoisJ}`, o())).body.data;
      check('Détail « primes et commissions » du Commerce = primes Commerce + part Commerce des commissions',
        partCo > 0 && near(det.total, F1.commerce.primes_commissions) && det.lignes.some((l) => /Commission « L4 mixte 10 % »/.test(l.libelle)), { partCo, total: det.total, pc: F1.commerce.primes_commissions });
      const bf = (await api("GET", `/statistiques/benefice-familles?from=${debut}&to=${finMoisJ}`, o())).body;
      const partAt = coms.reduce((t, c) => t + (c.details?.parActivite?.ATELIER || 0), 0);
      check('Bénéfice détaillé (Atelier) : part Atelier des commissions des règles identifiée', near(bf.primes.commissions_regles, partAt), { attendu: partAt, lu: bf.primes });
      x = await api('GET', `/remuneration/historique?mois=${jour.slice(0, 7)}&activite=COMMERCE`, o());
      check('Historique : prime « sur objectif commercial » classée Commerce', x.body.data.some((l) => l.nature === 'prime' && l.calcul === 'Prime sur objectif commercial' && l.activites.join() === 'COMMERCE'), x.body.data?.filter((l) => l.nature === 'prime').slice(0, 2));
    }
    // ---------- §3.2 / §3.4 : import Excel (lecture du fichier) + alerte facture en double ----------
    {
      const ExcelJS = req('node_modules/exceljs');
      const envoyer = async (nom, buf) => {
        const fd = new FormData();
        fd.append('fichier', new Blob([buf]), nom);
        const rr = await fetch(BASE + '/import/tableau', { method: 'POST', headers: { Authorization: `Bearer ${T}`, 'X-Boutique-Id': A }, body: fd });
        return { status: rr.status, body: await rr.json() };
      };
      const wb = new ExcelJS.Workbook();
      const ws = wb.addWorksheet('Bon');
      ws.addRow(['Désignation', 'Qté', 'Montant']);
      ws.addRow(['Silicone A15', 50, 150]);
      ws.addRow(['Glass A16', 100, 120]);
      ws.addRow(['Chargeur 45W', 20, { formula: '20*25', result: 500 }]);
      let x = await envoyer('bon.xlsx', Buffer.from(await wb.xlsx.writeBuffer()));
      const rows = x.body.data?.rows || [];
      check('§3.2 Import XLSX : en-tête + 3 lignes lues en texte (formule = valeur calculée)',
        x.status === 200 && rows.length === 4 && rows[0][0] === 'Désignation' && rows[3].join('|') === 'Chargeur 45W|20|500', x.body);
      x = await envoyer('bon.csv', Buffer.from('﻿Réf;Désignation;Qté;PU\r\nSIL-A15;Silicone A15;50;3,000\r\n'));
      check('§3.2 Import CSV « ; » (BOM retiré, virgule décimale gardée en texte)', x.status === 200 && x.body.data.rows[0][0] === 'Réf' && x.body.data.rows[1][3] === '3,000', x.body);
      x = await envoyer('bon.pdf', Buffer.from('%PDF'));
      check('§3.2 Import : format non pris en charge refusé', x.status === 400, x.body);

      // Format mémorisé par fournisseur
      let r = await api('POST', '/atelier/fournisseurs', o({ body: { nom: 'Grossiste Import' } }));
      const fi = r.body.data?._id;
      r = await api('PUT', `/achats/fournisseurs/${fi}/format-import`, o({ body: { roles: ['designation', 'quantite', 'montant', 'pirate'], entete: true, base: 'TTC' } }));
      check('§3.2 Format d\'import mémorisé pour le fournisseur (rôle inconnu → ignorer)',
        r.status === 200 && r.body.data.roles.join() === 'designation,quantite,montant,ignorer' && r.body.data.entete === true && r.body.data.base === 'TTC', r.body);

      // Référence fournisseur : attribuée (plus grande + 1), unique, cherchable
      r = await api('POST', '/atelier/fournisseurs', o({ body: { nom: 'Grossiste Référence Auto' } }));
      const refAuto = r.body.data?.reference;
      check('Fournisseur sans référence : référence attribuée automatiquement (nombre)', r.status === 201 && /^\d+$/.test(refAuto || ''), r.body);
      r = await api('GET', '/atelier/fournisseurs/prochaine-reference', o());
      check('Référence fournisseur proposée = plus grande + 1, même largeur',
        r.status === 200 && r.body.data.reference === String(Number(refAuto) + 1).padStart(refAuto.length, '0'), r.body);
      r = await api('POST', '/atelier/fournisseurs', o({ body: { nom: 'Grossiste Même Référence', reference: refAuto } }));
      check('Référence fournisseur déjà utilisée : refusée (409)', r.status === 409 && r.body.code === 'REFERENCE_DEJA_UTILISEE', r.body);
      r = await api('GET', `/atelier/fournisseurs?search=${encodeURIComponent(refAuto)}`, o());
      check('Recherche fournisseur par référence', r.status === 200 && r.body.data.some((x) => x.reference === refAuto), r.body);
      {
        const ClientM = require('../src/models/Client');
        const orgT = new mongoose.Types.ObjectId();
        const valide = (code) => !new ClientM({ organisation: orgT, nom: 'Test', code, phone: '' }).validateSync()?.errors?.phone;
        check('Client GOV… / STE… : téléphone facultatif ; autre client : obligatoire', valide('GOV001') && valide('STE012') && !valide('C005'), null);
      }

      // §3.4 Exemple du cahier : 770 DT, puis le même bon saisi une deuxième fois
      const arts = [];
      for (const [d, pv] of [['Silicone Import A15', 8], ['Glass Import A16', 4], ['Chargeur Import 45W', 45]]) {
        r = await api('POST', '/stock', o({ body: { designation: d, typeArticle: S.ta2._id, usage: 'vente', prixVente: pv, quantite: 0, tauxTVA: 0 } }));
        arts.push(r.body.data?._id);
      }
      const lignes = [[arts[0], 50, 3], [arts[1], 100, 1.2], [arts[2], 20, 25]].map(([stock, quantite, prixUnitaire]) => ({ stock, quantite, prixUnitaire, tauxTVA: 0 }));
      const facture = async (num) => (await api('POST', '/depenses', o({ body: { type: 'ACHAT', fournisseurRef: fi, factureNumero: num, modePaiement: 'VIREMENT', lignes } }))).body.data;
      const f1 = await facture('BL-770');
      check('§3.4 Bon fournisseur : total 770 DT', f1 && Math.abs(Number(f1.montant) - 770) < 0.001, f1);
      r = await api('POST', `/depenses/${f1._id}/validate`, o());
      check('§3.4 Première saisie validée normalement', r.status === 200, r.body);
      const f2 = await facture('BL-770');
      r = await api('POST', `/depenses/${f2._id}/validate`, o());
      check('§3.4 Même n° de facture pour le même fournisseur : alerte doublon (409), rien n\'est validé',
        r.status === 409 && r.body.code === 'FACTURE_DOUBLON' && String(r.body.details?.existante) === String(f1._id) && /déjà validée/.test(r.body.message), r.body);
      const f3 = await facture('BL-771');
      r = await api('POST', `/depenses/${f3._id}/validate`, o());
      check('§3.4 Autre n° mais même jour et même montant : alerte doublon aussi', r.status === 409 && r.body.code === 'FACTURE_DOUBLON', r.body);
      r = await api('POST', `/depenses/${f3._id}/validate`, o({ body: { confirmerDoublon: true } }));
      check('§3.4 Confirmation explicite : la facture est validée quand même', r.status === 200, r.body);
      await api('DELETE', `/depenses/${f2._id}`, o());
    }
    // ---------- §3.1 Droits sur les coûts : le magasinier (stock seul) ne reçoit jamais le coût d'achat ----------
    {
      const lm = (await api('POST', '/auth/login', { body: { username: 'mag_v', password: 'secret123' } })).body;
      const TMg = lm.accessToken || lm.token || lm.data?.accessToken;
      let r = await api('POST', '/stock', o({ body: { designation: 'Article Cout Cache', typeArticle: S.ta2._id, usage: 'vente', prixVente: 20, quantite: 2, coutUnitaire: 12, tauxTVA: 0 } }));
      const idc = r.body.data?._id;
      r = await api('GET', '/stock?search=Cout%20Cache', o());
      const adm = (r.body.data || []).find((x) => String(x._id) === String(idc));
      check('§3.1 Administrateur : coût d\'achat visible dans le stock', adm?.cmp === 12, adm && { cmp: adm.cmp });
      r = await api('GET', '/stock?search=Cout%20Cache', { token: TMg, boutique: A });
      const liste = r.body.data || [];
      check('§3.1 Sans le droit : liste du stock sans coût', r.status === 200 && liste.length >= 1 && liste.every((a) => !('cmp' in a)), liste[0]);
      r = await api('GET', `/stock/${idc}/cout`, { token: TMg, boutique: A });
      check('§3.1 Sans le droit : détail du coût refusé (403)', r.status === 403 && r.body.code === 'COUTS_INTERDITS', r.body);
      r = await api('GET', `/stock/${idc}/mouvements`, { token: TMg, boutique: A });
      check('§3.1 Sans le droit : mouvements sans coût unitaire', r.status === 200 && !JSON.stringify(r.body).includes('coutUnitaire'), r.status);
    }
  } finally {
    server.kill();
    await mongoose.disconnect();
  }
  const ko = results.filter((x) => !x.ok);
  console.log(`\n${results.length - ko.length}/${results.length} OK`);
  if (ko.length && serverErr) console.log(serverErr.slice(-3000));
  process.exit(ko.length ? 1 : 0);
}

main().catch((e) => { console.error(e); if (global.__serverErr) console.log(global.__serverErr().slice(-4000)); process.exit(1); });
