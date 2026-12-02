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
    const fam = await Famille.create({ organisation: org._id, nom: 'Téléphonie' });
    const cat = await Categorie.create({ organisation: org._id, nom: 'Smartphone', famille: fam._id });
    const obj = await Objet.create({ organisation: org._id, nom: 'Téléphone' });
    const mar = await Marque.create({ organisation: org._id, nom: 'MarqueX', objet: obj._id });
    const ta = await TypeArticle.create({ organisation: org._id, nom: 'Coque' });
    const stSortie = await Status.create({ organisation: org._id, label: 'Sortie réparée' });
    const cli = await Client.create({ organisation: org._id, boutique: A._id, nom: 'Client Pro', phone: '20000001', matriculeFiscal: '1234567/A/M/000' });
    const cli2 = await Client.create({ organisation: org._id, boutique: A._id, nom: 'Client Deux', phone: '20000002' });
    const mkRep = (extra) => Reparation.create({
      organisation: org._id, boutique: A._id, client: cli._id, categorie: cat._id, objet: obj._id, marque: mar._id,
      panneType: ['Ecran'], status: stSortie._id, createdBy: owner._id, prix: 300, acompte: 100, ...extra,
    });
    const r1 = await mkRep({});
    const r2 = await mkRep({ client: cli2._id, prix: 80, acompte: 0 });
    const ta2 = await TypeArticle.create({ organisation: org._id, nom: 'Câble' });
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
    check('Produit sans TVA saisie → TVA de la boutique (19 %)', lp?.tauxTVA === 19, lp?.tauxTVA);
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
    r = await api('GET', '/ventes', c());
    check('Caissier (permission comptoir seule) : pas d\'accès aux factures', r.status === 403, r.status);
    r = await api('POST', '/ventes', o({ body: { type: 'TICKET', client: S.cli._id, lignes: [] } }));
    check('Ticket non créable par la route générique', r.status === 400, r.body);
    const stock0 = (await qte()).quantite;
    r = await api('POST', '/ventes/comptoir', c({ key: 'tk-1', body: { lignes: [{ stock: coque, quantite: 2 }], paiements: [{ mode: 'ESPECES', montant: 250 }] } }));
    const tk1 = r.body.data;
    check(`Ticket TK-${year}-0001 : 200 TTC sans timbre, rendu 50`, r.status === 201 && tk1.ticket.numero === `TK-${year}-0001` && tk1.ticket.netAPayer === 200 && tk1.rendu === 50, r.body);
    check('Ticket : client comptoir, payé, 1 règlement espèces de 200', tk1?.ticket?.client?.nom === 'Client comptoir' && tk1.ticket.paiement?.etat === 'paye' && tk1.reglements.length === 1 && tk1.reglements[0].montant === 200, tk1?.ticket);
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

    // ---------- Bon de commande FOURNISSEUR → facture d'achat ----------
    r = await api('POST', '/commandes-fournisseurs', o({ body: { fournisseur: 'Grossiste X', lignes: [{ stock: coque, quantite: 10, prixUnitaire: 35 }] } }));
    const bcf = r.body.data;
    check('BC fournisseur brouillon : TVA de l\'article, total HT 350', r.status === 201 && bcf.totalHT === 350 && bcf.lignes[0].tauxTVA === 19, r.body);
    const stockAvantBCF = (await qte()).quantite;
    r = await api('POST', `/commandes-fournisseurs/${bcf._id}/facturer`, o());
    check('BC fournisseur non validé : pas de facture (409)', r.status === 409, r.body);
    r = await api('POST', `/commandes-fournisseurs/${bcf._id}/valider`, o());
    check(`BCF-${year}-0001 validé : stock inchangé`, r.status === 200 && r.body.data.numero === `BCF-${year}-0001` && (await qte()).quantite === stockAvantBCF, r.body);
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

    // ---------- Rapport commercial ----------
    r = await api('GET', '/rapport-commercial', o());
    const rap = r.body.data;
    check('Rapport : 7 tickets, TVA nette = collectée − déductible', rap?.ca?.tickets?.nombre === 7 && Math.abs(rap.tva.nette - (rap.tva.collectee - rap.tva.deductible)) < 0.0005, rap?.tva);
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
      idxStock.some((i) => i.name === 'stock_combinaison_unique') && !idxStock.some((i) => i.name === 'boutique_1_categorie_1_objet_1_typeArticle_1_marque_1_modele_1'), idxStock.map((i) => i.name));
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
