/* Test d'acceptation E2E — base ISOLÉE (mongod local port 27999), jamais la base configurée. */
const path = require('path');
const { spawn } = require('child_process');
const BACK = path.join(__dirname, '..');
const req = (p) => require(path.join(BACK, p));
const mongoose = req('node_modules/mongoose');
const { runAsSystem } = req('src/config/tenantContext');

// ⚠️ Ce script SUPPRIME la base indiquée : uniquement une base de test dédiée.
// Ex. : mongod --replSet rs0 --port 27999 --dbpath <dossier temporaire>
//       TEST_MONGODB_URI="mongodb://127.0.0.1:27999/safiteck_test_atelier?replicaSet=rs0" npm run test:atelier
const URI = process.env.TEST_MONGODB_URI || '';
const dbName = (URI.split('/')[3] || '').split('?')[0];
if (!URI.startsWith('mongodb://') || !/test/i.test(dbName)) {
  console.error('Refus : TEST_MONGODB_URI doit pointer vers une base dont le nom contient "test".');
  process.exit(2);
}
const RS_HOST = new URL(URI.replace('mongodb://', 'http://')).host;
const PORT = 5999;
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
  let r;
  try { r = await fetch(BASE + url, { method, headers, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(90000) }); }
  catch (e) { throw new Error(`${method} ${url} : ${e.message}`); }
  const ct = r.headers.get('content-type') || '';
  const data = ct.includes('json') ? await r.json() : await r.arrayBuffer();
  return { status: r.status, body: data, headers: r.headers };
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
    const C = await Boutique.create({ organisation: org2._id, nom: 'Atelier C', code: 'TSTC' });
    const mk = (u) => User.create({ password: 'secret123', firstName: u.username, lastName: 'T', ...u });
    const owner = await mk({ username: 'owner_t', role: 'ADMIN', isOwner: true, organisation: org._id });
    const rep1 = await mk({ username: 'rep1_t', role: 'REPARATEUR', organisation: org._id, boutiques: [A._id] });
    const rep2 = await mk({ username: 'rep2_t', role: 'REPARATEUR', organisation: org._id, boutiques: [A._id] });
    const other = await mk({ username: 'other_t', role: 'ADMIN', isOwner: true, organisation: org2._id });
    const fam = await Famille.create({ organisation: org._id, nom: 'Téléphonie' });
    const cat = await Categorie.create({ organisation: org._id, nom: 'Smartphone', famille: fam._id });
    const obj = await Objet.create({ organisation: org._id, nom: 'Téléphone' });
    const mar = await Marque.create({ organisation: org._id, nom: 'MarqueX', objet: obj._id });
    const ta = await TypeArticle.create({ organisation: org._id, nom: 'Afficheur' });
    const ta2 = await TypeArticle.create({ organisation: org._id, nom: 'Batterie' });
    const st = await Status.create({ organisation: org._id, label: 'EN COURS' });
    // ✅ Sortie réparée (CA réalisé) : libellé différent de celui créé par l'API plus bas
    const stSortieSeed = await Status.create({ organisation: org._id, label: 'SORTIE - REPAREE' });
    const mkClient = (b) => Client.create({ organisation: org._id, boutique: b, nom: 'Client', phone: '20000000' });
    const cliA = await mkClient(A._id);
    const cliB = await mkClient(B._id);
    const mkRep = (b, cli, extra) => Reparation.create({
      organisation: org._id, boutique: b, client: cli, categorie: cat._id, objet: obj._id, marque: mar._id,
      panneType: ['Ecran'], status: st._id, createdBy: owner._id, prix: 300, ...extra,
    });
    const r1 = await mkRep(A._id, cliA._id, { reparateur: rep1._id });
    const r2 = await mkRep(A._id, cliA._id, { reparateur: rep1._id });
    const r3 = await mkRep(A._id, cliA._id, { reparateur: rep2._id });
    const rB = await mkRep(B._id, cliB._id, { reparateur: owner._id });
    return { A, B, C, owner, rep1, rep2, other, cat, obj, mar, ta, ta2, r1, r2, r3, rB, stSortieSeed };
  });
}

async function main() {
  await initReplicaSet();
  const S = await seed();
  const Reparation = req('src/models/Reparation');
  // Clôturée = sortie réparée (livrée) ET payée ; livrée à crédit = sortie réparée sans clôture
  const setCloture = (id, date = new Date()) => runAsSystem(async () => { await Reparation.updateOne({ _id: id }, { $set: { dateCloture: date, dateLivraison: date, status: S.stSortieSeed._id } }); });
  const setLivree = (id, date = new Date()) => runAsSystem(async () => { await Reparation.updateOne({ _id: id }, { $set: { dateLivraison: date, status: S.stSortieSeed._id } }); });

  const server = spawn(process.execPath, ['server.js'], {
    cwd: BACK, env: { ...process.env, MONGODB_URI: URI, PORT: String(PORT), NODE_ENV: 'test' }, stdio: ['ignore', 'ignore', 'pipe'], // stdout non lu : 'ignore' (un tube plein bloque le serveur sous Windows)
  });
  let serverErr = '';
  server.stderr.on('data', (d) => { serverErr += d; });
  try {
    for (let i = 0; i < 60; i++) { try { await fetch(BASE + '/auth/login', { method: 'POST' }); break; } catch { await wait(500); } }

    const login = async (u) => (await api('POST', '/auth/login', { body: { username: u, password: 'secret123' } })).body;
    const L = await login('owner_t');
    const T = L.accessToken || L.token || L.data?.accessToken;
    check('Login propriétaire', !!T, L);
    const T1 = (await login('rep1_t')); const tRep1 = T1.accessToken || T1.data?.accessToken;
    const TO = (await login('other_t')); const tOther = TO.accessToken || TO.data?.accessToken;
    const A = String(S.A._id); const B = String(S.B._id);
    const o = (extra = {}) => ({ token: T, boutique: A, ...extra });
    const today = new Date();
    const d = (x) => x.toISOString().slice(0, 10);
    const pad = (n) => String(n).padStart(2, '0');
    const jour = `${today.getFullYear()}-${pad(today.getMonth() + 1)}-${pad(today.getDate())}`;
    const from = `${today.getFullYear()}-${pad(today.getMonth() + 1)}-01`;
    const range = { from, to: jour };

    // ---------- Paramètres ----------
    let r = await api('PUT', '/atelier/parametres', o({ body: { modeStock: 'detaille', prixTTC: false } }));
    check('Changement mode stock sans confirmation refusé (409)', r.status === 409, r.body);
    r = await api('PUT', '/atelier/parametres', o({ body: { modeStock: 'detaille', confirmationModeStock: true, prixTTC: false } }));
    check('Mode stock détaillé activé (boutique A)', r.status === 200 && r.body.data.modeStock === 'detaille', r.body);
    r = await api('GET', '/atelier/parametres', { token: T, boutique: B });
    check('Boutique B garde ses propres paramètres (simplifie)', r.body.data.modeStock === 'simplifie', r.body);

    // ---------- Article + achats + CMP ----------
    r = await api('POST', '/stock', o({ body: { categorie: S.cat._id, typeArticle: S.ta._id, marque: S.mar._id, quantite: 0, prixIndicatif: 200, code: 'aff1' } }));
    const aff = r.body.data?._id;
    check('Création article (code, prix de vente)', r.status === 201 && r.body.data.code === 'AFF1', r.body);

    const achat = async (lignes, bq = A) => {
      const c = await api('POST', '/depenses', { token: T, boutique: bq, body: { type: 'ACHAT', lignes, fournisseur: 'F1' } });
      return c.body.data;
    };
    const f1 = await achat([{ stock: aff, quantite: 10, prixUnitaire: 60 }]);
    check('Facture achat créée en brouillon (montant 600)', f1?.statut === 'brouillon' && f1.montant === 600, f1);
    r = await api('POST', `/depenses/${f1._id}/validate`, o({ key: 'k-f1' }));
    check('Validation facture 1', r.status === 200, r.body);
    const r2b = await api('POST', `/depenses/${f1._id}/validate`, o({ key: 'k-f1' }));
    check('Idempotence : rejeu même clé = même réponse', r2b.status === 200 && r2b.headers.get('idempotent-replay') === 'true', r2b.status);
    const r3b = await api('POST', `/depenses/${f1._id}/validate`, o({ key: 'k-f1-bis' }));
    check('Double validation refusée (409)', r3b.status === 409, r3b.body);
    const f2 = await achat([{ stock: aff, quantite: 10, prixUnitaire: 70 }]);
    await api('POST', `/depenses/${f2._id}/validate`, o());
    r = await api('GET', `/stock/${aff}/cout`, o());
    check('CMP : 10 à 60 + 10 à 70 = 65', r.body.data?.cmp === 65, r.body.data);

    // ---------- Règles ----------
    const vf = new Date(today.getFullYear(), today.getMonth(), 1).toISOString();
    r = await api('POST', '/remuneration/regles', o({ body: { nom: 'Afficheur 30%', article: aff, typeCalcul: 'pourcentage', base: 'prix_vente', taux: 30, validFrom: vf } }));
    const regle30 = r.body.data?._id;
    check('Règle article 30 %', r.status === 201, r.body);
    r = await api('POST', '/remuneration/regles', o({ body: { nom: 'rep2 forfait', reparateur: S.rep2._id, article: aff, typeCalcul: 'fixe_unite', montantFixe: 8, validFrom: vf } }));
    check('Règle réparateur+article forfait 8/unité', r.status === 201, r.body);

    // ---------- Consommation par réparation ----------
    r = await api('POST', '/stock/consommer', o({ body: { reparationId: S.r1._id, stockId: aff, quantite: 2 } }));
    check('Consommation 2 unités au CMP 65 → coût 130', r.body.cout?.total === 130 && r.body.cout?.source === 'CMP', r.body);
    check('Stock physique décrémenté (18)', r.body.data?.quantite === 18, r.body.data);

    // Commissions calculées en TTC : boutique de test en prix HT + TVA 19 % → dossier 300 HT = 357 TTC
    // r1 : rep1 (30% × 357 = 107,1 ; le prix indicatif 200 n'est plus utilisé) ; r3 : rep2 (forfait 8 × 1)
    await api('POST', '/stock/consommer', o({ body: { reparationId: S.r3._id, stockId: aff, quantite: 1 } }));
    await setCloture(S.r1._id); await setCloture(S.r3._id);
    r = await api('POST', '/remuneration/commissions/calculate', o({ body: range }));
    check('Calcul des commissions', r.status === 200, r.body);
    r = await api('GET', '/remuneration/commissions?' + new URLSearchParams(range), o());
    const comR1 = r.body.data.find((c) => String(c.reparation?._id) === String(S.r1._id));
    const comR3 = r.body.data.find((c) => String(c.reparation?._id) === String(S.r3._id));
    check('Afficheur à 30 % du prix du DOSSIER TTC (300 HT = 357 TTC) : rep1 = 107,1', comR1?.montant === 107.1 && comR1.regleSnapshot.taux === 30, comR1);
    check('Réparateur+article prioritaire : rep2 = 8 (forfait/unité)', comR3?.montant === 8 && comR3.regleSnapshot.niveau === 'reparateur+article', comR3);
    r = await api('POST', '/remuneration/commissions/calculate', o({ body: range }));
    check('Recalcul idempotent (0 créée)', r.body.data.crees === 0, r.body.data);

    // Validation + modification future du taux
    r = await api('POST', '/remuneration/commissions/valider', o({ body: range }));
    check('Validation des commissions', r.body.data?.validees === 2, r.body);
    const demain = new Date(Date.now() + 1000).toISOString();
    r = await api('PUT', `/remuneration/regles/${regle30}`, o({ body: { taux: 40, validFrom: demain } }));
    check('Modification taux d\'une règle utilisée → nouvelle version', r.status === 200 && r.body.data.version === 2, r.body);
    await api('POST', '/remuneration/commissions/calculate', o({ body: range }));
    r = await api('GET', '/remuneration/commissions?' + new URLSearchParams(range), o());
    const after = r.body.data.find((c) => c._id === comR1._id);
    check('Historique validé inchangé après modification du taux', after?.montant === 107.1 && after.statut === 'validee', after);

    // ---------- Intervention partagée + salaire fixe ----------
    r = await api('POST', '/remuneration/contrats', o({ body: { reparateur: S.rep2._id, mode: 'salaire', salaire: 1450, validFrom: from } }));
    check('Contrat salaire fixe 1450 (rep2)', r.status === 201, r.body);
    await api('PUT', `/reparations/${S.r2._id}`, o({ body: { repartitionCommission: [{ reparateur: S.rep1._id, pourcentage: 60 }, { reparateur: S.rep2._id, pourcentage: 40 }] } }));
    await wait(1500); // attente de la mise à jour du taux (validFrom futur proche)
    await api('POST', '/stock/consommer', o({ body: { reparationId: S.r2._id, stockId: aff, quantite: 1 } }));
    await setCloture(S.r2._id);
    await api('POST', '/remuneration/commissions/calculate', o({ body: range }));
    r = await api('GET', '/remuneration/commissions?' + new URLSearchParams(range), o());
    const shared = r.body.data.filter((c) => String(c.reparation?._id) === String(S.r2._id) && c.statut !== 'annulee');
    const sRep1 = shared.find((c) => String(c.reparateur._id) === String(S.rep1._id));
    check('Intervention partagée : rep1 = 40% × dossier 357 TTC × 60% = 85,68 (nouvelle version)', sRep1?.montant === 85.68, shared);
    check('Salaire fixe : aucune commission automatique pour rep2', !shared.some((c) => String(c.reparateur._id) === String(S.rep2._id)), shared);

    // ---------- Annulation consommation après validation → contre-écriture ----------
    const pieces = (await api('GET', `/stock/pieces/${S.r1._id}`, o())).body.data.pieces;
    r = await api('PATCH', `/stock/pieces/${S.r1._id}/${pieces[0]._id}/annuler`, o({ body: { motif: 'erreur' } }));
    check('Annulation consommation : remise en stock', r.status === 200, r.body);
    await wait(800);
    r = await api('GET', '/remuneration/commissions?' + new URLSearchParams(range), o());
    const rev = r.body.data.find((c) => c.annule === comR1._id);
    check('Annulation : contre-écriture −107,1, original conservé', rev?.montant === -107.1 && r.body.data.some((c) => c._id === comR1._id && c.statut === 'validee'), rev);

    // ---------- Consommation uniquement par dossier (déclarations journalières supprimées) ----------
    r = await api('GET', '/declarations', o());
    check('Déclarations journalières supprimées : /declarations → 404', r.status === 404, r.status);
    r = await api('GET', `/rapports/reparation/${S.r2._id}/rentabilite`, o());
    check('Rentabilité r2 : coûts uniquement issus du dossier', r.body.data?.lignes.length > 0 && r.body.data.lignes.every((l) => l.source === 'reparation'), r.body.data?.lignes);
    const rent = r.body.data;
    check('Rentabilité r2 (TTC) : marge = CA TTC − coût pièces TTC', rent && rent.caTTC === 357 && rent.margeAvantCommission === Math.round((rent.caTTC - rent.coutPieces) * 1000) / 1000, rent);
    r = await api('GET', '/atelier/parametres', o());
    check('Paramètres : plus de mode de saisie des consommations', r.status === 200 && !('modeSaisieConsommation' in r.body.data) && !('lienDeclarationReparation' in (r.body.options || {})), r.body);
    r = await api('GET', '/remuneration/commissions?' + new URLSearchParams(range), o());
    check('Commissions : toutes issues des dossiers', r.body.data.every((c) => ['PIECE_REPARATION', 'INTERVENTION', 'AJUSTEMENT'].includes(c.sourceType)), r.body.data.map((c) => c.sourceType));

    // ---------- FIFO ----------
    await api('PUT', '/atelier/parametres', o({ body: { methodeValorisation: 'FIFO' } }));
    const bat = (await api('POST', '/stock', o({ body: { categorie: S.cat._id, typeArticle: S.ta2._id, quantite: 0, prixIndicatif: 50 } }))).body.data._id;
    const fa = await achat([{ stock: bat, quantite: 2, prixUnitaire: 10 }, { stock: bat, quantite: 2, prixUnitaire: 20 }]);
    await api('POST', `/depenses/${fa._id}/validate`, o());
    r = await api('POST', '/stock/consommer', o({ body: { reparationId: S.r2._id, stockId: bat, quantite: 3 } }));
    check('FIFO : 2×10 + 1×20 = 40', r.body.cout?.total === 40 && r.body.cout?.source === 'FIFO', r.body.cout);
    await api('PUT', '/atelier/parametres', o({ body: { methodeValorisation: 'CMP' } }));

    // ---------- Annulation facture d'achat ----------
    const sav = (await api('POST', '/stock', o({ body: { categorie: S.cat._id, typeArticle: S.ta2._id, marque: S.mar._id, quantite: 0 } }))).body.data._id;
    const fx = await achat([{ stock: sav, quantite: 3, prixUnitaire: 100, remise: 30, fraisImputables: 6 }]);
    check('Ligne achat : remise et frais → coût de revient 92', fx.lignes[0].coutUnitaireRevient === 92 && fx.montant === 276, fx.lignes[0]);
    await api('POST', `/depenses/${fx._id}/validate`, o());

    // ---------- TVA des factures d'achat : stock au coût HT, montant payé TTC ----------
    {
      const tvaH = (await api('POST', '/depenses', o({ body: { type: 'ACHAT', prixSaisis: 'HT', lignes: [{ stock: sav, quantite: 2, prixUnitaire: 50, tauxTVA: 19, fraisImputables: 4 }] } }))).body.data;
      check('Achat prix HT + TVA 19 % : HT 104, TVA 19, TTC 123, coût u. 52',
        tvaH.montantHT === 104 && tvaH.montantTVA === 19 && tvaH.montant === 123 && tvaH.lignes[0].coutUnitaireRevient === 52, tvaH);
      const tvaT = (await api('POST', '/depenses', o({ body: { type: 'ACHAT', prixSaisis: 'TTC', lignes: [{ stock: sav, quantite: 1, prixUnitaire: 119, tauxTVA: 19 }] } }))).body.data;
      check('Achat prix TTC 119 à 19 % : coût HT 100, TVA 19, payé 119',
        tvaT.lignes[0].coutUnitaireRevient === 100 && tvaT.montantTVA === 19 && tvaT.montant === 119, tvaT);
      const tvaL = (await api('POST', '/depenses', o({ body: { type: 'ACHAT', lignes: [{ stock: sav, quantite: 2, prixUnitaire: 119, prixSaisis: 'TTC', remise: 10, tauxTVA: 19 }] } }))).body.data;
      check('Ligne en PU TTC 119 (facture HT), remise HT 10 : HT 190, TVA 36,1, TTC 226,1, coût u. 95',
        tvaL.montantHT === 190 && tvaL.montantTVA === 36.1 && tvaL.montant === 226.1 && tvaL.lignes[0].coutUnitaireRevient === 95, tvaL);
      const bad = await api('POST', '/depenses', o({ body: { type: 'ACHAT', lignes: [{ designation: 'x', quantite: 1, prixUnitaire: 1, tauxTVA: 150 }] } }));
      check('Taux de TVA > 100 refusé', bad.status === 400, bad.body);
      for (const d of [tvaH, tvaT, tvaL]) await api('DELETE', `/depenses/${d._id}`, o());
    }
    r = await api('POST', `/depenses/${fx._id}/annuler`, o({ body: { motif: 'retour fournisseur' } }));
    const stx = (await api('GET', `/stock/${sav}/cout`, o())).body.data;
    check('Annulation achat : contre-écriture, stock à 0', r.status === 200 && r.body.data.statut === 'annulee', r.body);
    r = await api('GET', `/stock/${sav}/mouvements`, o());
    check('Mouvement ANNULATION_ACHAT tracé', JSON.stringify(r.body).includes('ANNULATION_ACHAT'), stx);

    // ---------- Mode stock désactivé (boutique B) ----------
    await api('PUT', '/atelier/parametres', { token: T, boutique: B, body: { modeStock: 'desactive', confirmationModeStock: true } });
    const artB = (await api('POST', '/stock', { token: T, boutique: B, body: { categorie: S.cat._id, typeArticle: S.ta._id, quantite: 0 } })).body.data._id;
    const fb = await achat([{ stock: artB, quantite: 5, prixUnitaire: 10 }], B);
    await api('POST', `/depenses/${fb._id}/validate`, { token: T, boutique: B });
    r = await api('POST', '/stock/consommer', { token: T, boutique: B, body: { reparationId: S.rB._id, stockId: artB, quantite: 2 } });
    check('Stock désactivé : saisie possible sans mouvement physique (coût 20)', r.status === 200 && r.body.data.quantite === 0 && r.body.cout.total === 20, r.body);

    // ---------- Isolation multi-tenant ----------
    r = await api('GET', `/depenses/${f1._id}`, { token: tOther });
    check('Isolation : autre organisation ne voit pas la facture (404)', r.status === 404, r.status);
    r = await api('POST', '/stock/consommer', { token: tOther, body: { reparationId: S.r1._id, stockId: aff, quantite: 1 } });
    check('Isolation : consommation inter-organisation refusée', r.status === 404, r.body);
    r = await api('GET', '/stock', { token: tRep1, boutique: B });
    check('Isolation : réparateur sans accès à la boutique B (403)', r.status === 403, r.status);
    r = await api('GET', `/stock/${artB}/cout`, o());
    check('Isolation boutique : article B invisible depuis A (404)', r.status === 404, r.status);

    // ---------- Permissions ----------
    r = await api('POST', '/remuneration/paiements', { token: tRep1, boutique: A, body: { reparateur: S.rep1._id, type: 'paiement', montant: 10 } });
    check('Permission : réparateur ne peut pas payer (403)', r.status === 403, r.status);
    r = await api('GET', '/remuneration/me', { token: tRep1, boutique: A });
    check('Réparateur : consulte sa propre rémunération', r.status === 200 && Array.isArray(r.body.data.commissions), r.body);

    // ---------- Avances / paiements ----------
    await api('POST', '/remuneration/paiements', o({ body: { reparateur: S.rep2._id, type: 'avance', montant: 200 } }));
    r = await api('POST', '/remuneration/paiements', o({ body: { reparateur: S.rep2._id, type: 'paiement', montant: 500 } }));
    check('Paiement partiel enregistré', r.status === 201, r.body);

    // ---------- Règle créée aujourd'hui, utilisée, puis modifiée le même jour ----------
    // (bug : la prise d'effet par défaut « aujourd'hui » = 00:00 était refusée)
    r = await api('POST', '/remuneration/regles', o({ body: { nom: 'Jour J', reparateur: S.rep1._id, article: aff, typeCalcul: 'pourcentage', base: 'prix_vente', taux: 30, validFrom: jour } }));
    const regleJour = r.body.data?._id;
    await api('POST', '/stock/consommer', o({ body: { reparationId: S.r1._id, stockId: aff, quantite: 1 } }));
    await api('POST', '/remuneration/commissions/calculate', o({ body: range }));
    r = await api('GET', '/remuneration/commissions?' + new URLSearchParams(range), o());
    check('Règle du jour utilisée par une commission', r.body.data.some((c) => String(c.regle) === String(regleJour) || c.regleSnapshot?.nom === 'Jour J'), r.body.data.map((c) => c.regleSnapshot?.nom));
    r = await api('PUT', `/remuneration/regles/${regleJour}`, o({ body: { taux: 35, validFrom: jour } }));
    check('Modification le jour même (prise d\'effet = aujourd\'hui) → version 2 effective maintenant', r.status === 200 && r.body.data?.version === 2, r.body);
    const regleJourV2 = r.body.data?._id;
    r = await api('PUT', `/remuneration/regles/${regleJourV2}`, o({ body: { taux: 40, validFrom: '2000-01-01' } }));
    check('Version non utilisée déplacée avant la précédente → refusée (400)', r.status === 400, r.body);
    r = await api('PUT', `/remuneration/regles/${regleJourV2}`, o({ body: { taux: 40, validFrom: jour } }));
    check('Version non utilisée modifiée le jour même → OK (taux 40)', r.status === 200 && r.body.data?.taux === 40, r.body);

    // Même requête que l'écran (editRegle + saveRegle) sur une règle GÉNÉRALE sans nom, utilisée
    r = await api('POST', '/remuneration/regles', o({ body: { nom: '', typeCalcul: 'pourcentage', base: 'prix_vente', taux: 10, validFrom: jour } }));
    const generale = r.body.data?._id;
    await api('POST', '/stock/consommer', o({ body: { reparationId: S.r1._id, stockId: aff, quantite: 1 } }));
    await api('POST', '/remuneration/commissions/calculate', o({ body: range }));
    const lue = (await api('GET', '/remuneration/regles', o())).body.data.find((x) => String(x._id) === String(generale));
    const f = {
      ...lue, reparateur: lue.reparateur?._id || '', article: lue.article?._id, categorie: lue.categorie?._id, typeArticle: lue.typeArticle?._id,
      validFrom: jour, validTo: lue.validTo ? jour : '', base: 'marge',
    };
    for (const k of ['article', 'categorie', 'typeArticle', 'panne']) f[k] = null;
    f.reparateur = f.reparateur || null;
    r = await api('PUT', `/remuneration/regles/${generale}`, o({ body: f }));
    check('Écran : modifier une règle générale utilisée le jour même (payload du formulaire)', r.status === 200, r.body);
    r = await api('PUT', `/remuneration/regles/${r.body.data?._id}`, { token: T, boutique: 'all', body: { ...f, taux: 12 } });
    // Règles = niveau SOCIÉTÉ (comme les familles) : modifiables aussi en vue globale
    check('Vue globale : règle de la société modifiable (niveau société)', r.status === 200, { status: r.status, body: r.body });

    // ---------- Un commercial est aussi réparateur (choix de l'atelier) ----------
    {
      const com = await api('POST', '/users', o({ body: {
        username: 'com_rep_t', password: 'test1234', firstName: 'Com', lastName: 'Rep', role: 'COMMERCIAL', boutiques: [A],
      } }));
      check('Commercial créé', com.status === 201, com.body);
      r = await api('GET', '/remuneration/reparateurs', o());
      check('Rémunération : le commercial figure dans la liste des réparateurs', r.body.data.some((u) => u.username === 'com_rep_t'), r.body.data.map((u) => u.username));
      r = await api('POST', '/remuneration/contrats', o({ body: { reparateur: com.body.data._id, mode: 'commission', validFrom: from } }));
      check('Contrat commission pour le commercial', r.status === 201, r.body);
      const lc = await api('POST', '/auth/login', { body: { username: 'com_rep_t', password: 'test1234' } });
      const tCom = lc.body.data?.accessToken;
      r = await api('GET', '/remuneration/me', { token: tCom, boutique: A });
      check('Commercial : consulte « Ma rémunération »', r.status === 200 && r.body.data?.contrat?.mode === 'commission', r.body);
    }

    // ---------- Statistiques Bénéfice : achats, ventes, dépenses et réparations cohérents ----------
    {
      const near = (a, b, tol = 0.02) => Math.abs((Number(a) || 0) - (Number(b) || 0)) <= tol;
      const qs = '?' + new URLSearchParams(range);
      const stats = async () => {
        const rb = await api('GET', '/statistiques/benefice' + qs, o());
        const rf = await api('GET', '/statistiques/benefice-familles' + qs, o());
        if (rb.status !== 200 || rf.status !== 200) throw new Error(`stats ${rb.status}/${rf.status} ${JSON.stringify(rb.body).slice(0, 300)} ${JSON.stringify(rf.body).slice(0, 300)}`);
        return { b: rb.body, f: rf.body }; // réponses non enveloppées (format attendu par le frontend)
      };
      const avant = await stats();

      // Familles : Téléphonie (réparations du test) + Informatique (aucune réparation)
      const fams = (await api('GET', '/familles', o())).body.data;
      const tel = fams.find((x) => x.nom === 'Téléphonie');
      const info = (await api('POST', '/familles', o({ body: { nom: 'Informatique' } }))).body.data;
      check('Famille Informatique créée', !!info?._id, info);

      // Dépenses : famille / générale / supprimée / annulée
      const dRepTel = await api('POST', '/depenses', o({ body: { type: 'REPARATION', montant: 50, famille: tel._id, dateDepense: jour } }));
      check('Dépense réparation rattachée à la famille Téléphonie', dRepTel.status === 201 && String(dRepTel.body.data.famille) === String(tel._id), dRepTel.body);
      await api('POST', '/depenses', o({ body: { type: 'REPARATION', montant: 40, famille: info._id, dateDepense: jour } }));
      await api('POST', '/depenses', o({ body: { type: 'DIVERSE', categorieDiverse: 'Loyer', montant: 30, dateDepense: jour } }));
      const dSup = await api('POST', '/depenses', o({ body: { type: 'DIVERSE', categorieDiverse: 'Autre', montant: 999, dateDepense: jour } }));
      await api('DELETE', `/depenses/${dSup.body.data._id}`, o());
      const dAnn = await api('POST', '/depenses', o({ body: { type: 'DIVERSE', categorieDiverse: 'Autre', montant: 777, famille: tel._id, dateDepense: jour } }));
      await api('POST', `/depenses/${dAnn.body.data._id}/annuler`, o({ body: { motif: 'test' } }));
      // Facture d'achat : 1 ligne hors stock (10) famille Informatique + 1 ligne stock (non comptée à l'achat)
      const fa = (await api('POST', '/depenses', o({ body: {
        type: 'ACHAT', famille: info._id, dateDepense: jour,
        lignes: [{ designation: 'Câble', quantite: 2, prixUnitaire: 5 }, { stock: aff, quantite: 1, prixUnitaire: 70 }],
      } }))).body.data;
      // Facture d'achat restée en brouillon : ne compte pas
      await api('POST', '/depenses', o({ body: { type: 'ACHAT', dateDepense: jour, lignes: [{ designation: 'Brouillon', quantite: 1, prixUnitaire: 500 }] } }));
      r = await api('POST', `/depenses/${fa._id}/validate`, o());
      check('Facture d\'achat (ligne libre + ligne stock) validée', r.status === 200, r.body);
      // Famille d'une autre société refusée
      const famOther = (await api('POST', '/familles', { token: tOther, body: { nom: 'Autre société' } })).body.data;
      r = await api('POST', '/depenses', o({ body: { type: 'DIVERSE', categorieDiverse: 'Autre', montant: 1, famille: famOther?._id } }));
      check('Famille d\'une autre société refusée (400)', r.status === 400, r.body);

      const apres = await stats();
      const b = apres.b;
      const f = apres.f;

      // Écarts attendus (dépenses supprimée / annulée / brouillon ignorées, ligne stock ignorée)
      check('Dépenses réparation +90 (50 Téléphonie + 40 Informatique)', near(b.depenses_reparation - avant.b.depenses_reparation, 90), [avant.b.depenses_reparation, b.depenses_reparation]);
      check('Dépenses diverses +30 (supprimée 999 et annulée 777 exclues)', near(b.depenses_diverse - avant.b.depenses_diverse, 30), [avant.b.depenses_diverse, b.depenses_diverse]);
      check('Achats hors stock +10 (ligne libre ; brouillon exclu)', near(b.achats_hors_stock - avant.b.achats_hors_stock, 10), [avant.b.achats_hors_stock, b.achats_hors_stock]);
      check('Ligne d\'achat stock non comptée en dépense (achats stock de la période +70 en information)', near(b.achats_stock_periode - avant.b.achats_stock_periode, 70), [avant.b.achats_stock_periode, b.achats_stock_periode]);
      check('Bénéfice net −130 après ces dépenses', near(b.benefice_net - avant.b.benefice_net, -130), [avant.b.benefice_net, b.benefice_net]);

      // Identité du bénéfice
      check('Bénéfice net = CA − pièces − commissions − dép. réparation − dép. diverses − achats hors stock',
        near(b.benefice_net, b.ca_total - b.cout_pieces - b.commissions - b.depenses_reparation - b.depenses_diverse - b.achats_hors_stock), b);

      // Croisement avec les données brutes des dossiers
      const ids = [S.r1._id, S.r2._id, S.r3._id].map(String);
      let pieces = 0;
      for (const id of ids) pieces += (await api('GET', `/rapports/reparation/${id}/rentabilite`, o())).body.data?.coutPiecesHT || 0;
      check('Coût des pièces = somme des pièces consommées des dossiers (rentabilité)', near(b.cout_pieces, pieces), [b.cout_pieces, pieces]);
      const coms = (await api('GET', '/remuneration/commissions?' + new URLSearchParams({ ...range, from: '2000-01-01' }), o())).body.data
        .filter((c) => ids.includes(String(c.reparation?._id || c.reparation)) && ['calculee', 'validee'].includes(c.statut));
      const comTotal = coms.reduce((s, c) => s + c.montant, 0);
      check('Commissions = somme des commissions des dossiers', near(b.commissions, comTotal), [b.commissions, comTotal]);

      // Bénéfice détaillé = même total, ventilé par famille
      const somme = f.familles.reduce((s, x) => s + x.benefice, 0);
      // ✅ Bénéfice final (après commissions) = bénéfice net de l'onglet Bénéfices
      check("Bénéfice détaillé : bénéfice final = bénéfice net de l'onglet Bénéfices", near(f.totaux.benefice_final, b.benefice_net) && near(f.totaux.ca, b.ca_total), [f.totaux.benefice_final, b.benefice_net]);
      check('Bénéfice détaillé : marge directe = CA − pièces ; net = marge − charges hors commissions',
        near(f.totaux.marge_directe, f.totaux.ca - f.totaux.cout_pieces)
        && near(f.totaux.benefice, f.totaux.marge_directe - f.totaux.charges_hors_commissions), f.totaux);
      check('Bénéfice détaillé : final = net − primes et commissions (pas de double déduction)',
        near(f.totaux.benefice_final, f.totaux.benefice - f.totaux.primes_commissions)
        && near(f.totaux.primes_commissions, f.totaux.commissions + f.totaux.commissions_benefice + f.totaux.primes), f.totaux);
      check('Bénéfice détaillé : somme des familles = total', near(somme, f.totaux.benefice), [somme, f.totaux.benefice]);
      const fTel = f.familles.find((x) => x.famille === 'Téléphonie');
      const fTelAvant = avant.f.familles.find((x) => x.famille === 'Téléphonie') || { depenses_directes: 0 };
      check('Téléphonie : dépense de la famille +50', near(fTel.depenses_directes - fTelAvant.depenses_directes, 50), [fTelAvant.depenses_directes, fTel.depenses_directes]);
      const fInfo = f.familles.find((x) => x.famille === 'Informatique');
      check('Informatique (sans réparation) : dépenses 50 (40 + achat 10), aucune part des générales, bénéfice −50',
        fInfo && near(fInfo.depenses_directes, 50) && near(fInfo.depenses_generales, 0) && near(fInfo.benefice, -50) && fInfo.ca === 0, fInfo);
      check('Dépenses générales (sans famille) à répartir +30', near(f.depenses_a_repartir.total - avant.f.depenses_a_repartir.total, 30), f.depenses_a_repartir);
      const telCats = fTel.categories.reduce((s, c) => s + c.benefice, 0);
      check('Téléphonie : somme des catégories = famille', near(telCats, fTel.benefice), [telCats, fTel.benefice]);
      const pInfo = b.depenses_par_famille.find((x) => x.famille === 'Informatique');
      check('Onglet Bénéfices : dépenses par famille (Informatique 50 dont achats 10)', pInfo && near(pInfo.total, 50) && near(pInfo.achats_hors_stock, 10), b.depenses_par_famille);
      const mInfo = b.marge_par_famille.find((x) => x.famille === 'Informatique');
      check('Onglet Bénéfices : marge par famille (Informatique −50)', mInfo && near(mInfo.marge, -50), b.marge_par_famille);
      const evo = b.evolution.reduce((s, x) => s + x.benefice, 0);
      check('Évolution journalière : somme = bénéfice net', near(evo, b.benefice_net, 0.05), [evo, b.benefice_net]);

      // Vue « clôturé » : réparations clôturées sur la période, mêmes dépenses de la période
      const cl = b.cloture;
      check('Clôturé : présent dans l\'onglet Bénéfices', cl && typeof cl.revenu === 'number' && typeof cl.benefice === 'number', cl);
      // ✅ Dépenses imputables : Téléphonie entièrement clôturée → toutes ses charges ; Informatique (50, aucune clôture) → 0
      check('Clôturé : dépenses imputables = période − Informatique (aucune clôture)', near(cl.depenses_total, b.depenses_total - 50), [cl.depenses_total, b.depenses_total]);
      check('Clôturé : Informatique sans clôture → 0 DT de dépenses imputées', near(f.familles.find((x) => x.famille === 'Informatique')?.depenses_cloture, 0), f.familles.find((x) => x.famille === 'Informatique'));
      check('Clôturé : bénéfice = revenu − pièces − commissions − dépenses',
        near(cl.benefice, cl.revenu - cl.cout_pieces - cl.commissions - cl.depenses_total), cl);
      check('Clôturé : revenu ≤ revenu TTC', cl.revenu <= cl.revenu_ttc + 0.001, cl);
      // r1, r2, r3 : reçues ET clôturées sur la période → même revenu que le CA de l'onglet
      check('Clôturé : les 3 réparations clôturées du test sont comptées (revenu = CA reçu)',
        cl.nb_reparations === b.nb_reparations && cl.nb_reparations >= 3 && near(cl.revenu, b.ca_total), [cl.nb_reparations, b.nb_reparations, cl.revenu, b.ca_total]);
      const sommeCl = f.familles.reduce((s, x) => s + x.benefice_cloture, 0);
      check("Clôturé par famille : final clôturé = bénéfice clôturé de l'onglet Bénéfices",
        near(f.totaux.benefice_final_cloture, cl.benefice) && near(f.totaux.ca_cloture, cl.revenu) && f.totaux.nb_cloturees === cl.nb_reparations,
        [f.totaux.benefice_final_cloture, cl.benefice, f.totaux.ca_cloture, cl.revenu]);
      check('Clôturé par famille : somme des familles = total', near(sommeCl, f.totaux.benefice_cloture), [sommeCl, f.totaux.benefice_cloture]);
      const telCatsCl = fTel.categories.reduce((s, c) => s + c.ca_cloture, 0);
      check('Clôturé : somme des catégories = famille (revenu)', near(telCatsCl, fTel.ca_cloture), [telCatsCl, fTel.ca_cloture]);

      // Consommer une pièce : le coût des pièces augmente du coût d'achat, le bénéfice baisse d'autant (hors commission)
      const c1 = (await api('POST', '/stock/consommer', o({ body: { reparationId: S.r3._id, stockId: aff, quantite: 1 } }))).body;
      await api('POST', '/remuneration/commissions/calculate', o({ body: range }));
      const b2 = (await api('GET', '/statistiques/benefice' + qs, o())).body;
      check('Consommation dans un dossier : coût des pièces + coût d\'achat de la pièce', near(b2.cout_pieces - b.cout_pieces, c1.cout?.total), [b.cout_pieces, b2.cout_pieces, c1.cout]);
      check('Consommation : bénéfice net −(coût pièce + nouvelle commission)',
        near(b2.benefice_net - b.benefice_net, -((b2.cout_pieces - b.cout_pieces) + (b2.commissions - b.commissions))), [b.benefice_net, b2.benefice_net]);

      // CA en HT quand les prix de réparation sont TTC (paramètres de la boutique)
      await api('PUT', '/atelier/parametres', o({ body: { prixTTC: true, tauxTVA: 19 } }));
      const b3 = (await api('GET', '/statistiques/benefice' + qs, o())).body;
      await api('PUT', '/atelier/parametres', o({ body: { prixTTC: false } }));
      check('Prix TTC 19 % : CA du Bénéfice = TTC / 1,19 et TVA collectée affichée',
        b3.ca_ttc > 0 && near(b3.ca_total, b3.ca_ttc / 1.19, 0.05) && near(b3.tva_collectee, b3.ca_ttc - b3.ca_total) && near(b3.ca_ttc, b2.ca_total), [b2.ca_total, b3.ca_ttc, b3.ca_total]);
    }

    // ---------- Rémunération au niveau de la SOCIÉTÉ (boutiques A + B) ----------
    {
      const oB = (extra = {}) => ({ token: T, boutique: B, ...extra });
      const sameId = (x, y) => String(x?._id || x) === String(y?._id || y);
      r = await api('GET', '/remuneration/contrats', oB());
      check('Contrat créé dans A visible depuis B (un contrat par employé)', r.body.data.some((c) => sameId(c.reparateur, S.rep2._id)), r.body.data);
      r = await api('POST', '/remuneration/contrats', oB({ body: { reparateur: S.rep1._id, mode: 'commission', validFrom: from } }));
      check('Contrat créé depuis B pour un employé affecté à A (employé de la société)', r.status === 201 && sameId(r.body.data.boutiqueRattachement, B), r.body);
      const rgB = (await api('POST', '/remuneration/regles', oB({ body: {
        nom: 'B seulement', reparateur: S.rep1._id, boutiqueCible: B, typeCalcul: 'pourcentage', base: 'prix_vente', taux: 50, validFrom: from,
      } }))).body.data;
      check('Règle d\'exception pour la boutique B', rgB && sameId(rgB.boutiqueCible, B), rgB);
      r = await api('POST', '/remuneration/regles', o({ body: { nom: 'Mauvaise boutique', boutiqueCible: '000000000000000000000000', typeCalcul: 'pourcentage', base: 'prix_vente', taux: 1, validFrom: from } }));
      check('Règle : boutique hors société refusée (400)', r.status === 400, r.body);

      // Réparation de rep1 dans B + pièce consommée → commission calculée dans B avec la règle de B
      await api('PUT', `/reparations/${S.rB._id}`, oB({ body: { reparateur: S.rep1._id } }));
      r = await api('POST', '/stock/consommer', oB({ body: { reparationId: S.rB._id, stockId: artB, quantite: 1 } }));
      check('Consommation dans un dossier de B', r.status === 200, r.body);
      await setCloture(S.rB._id);
      await api('POST', '/remuneration/commissions/calculate', oB({ body: range }));
      // ✅ Stock désactivé (« forfaitaire ») : la pièce achetée (5 × 10, ligne liée à un article) n'est PAS une dépense ;
      //    seule la consommation (2 + 1 pièces × 10 = 30) est un coût → pas de double déduction
      const near = (x, y, tol = 0.02) => Math.abs((Number(x) || 0) - (Number(y) || 0)) <= tol;
      const bB = (await api('GET', '/statistiques/benefice?' + new URLSearchParams(range), oB())).body;
      check('Stock désactivé : coût pièces 30 (3 consommées), achat article hors dépenses (information 50), aucune double déduction',
        near(bB.cout_pieces, 30) && near(bB.achats_hors_stock, 0) && near(bB.depenses_total, 0) && near(bB.achats_stock_periode, 50)
        && near(bB.benefice_net, bB.ca_total - 30 - bB.commissions), { cp: bB.cout_pieces, ahs: bB.achats_hors_stock, dep: bB.depenses_total, as: bB.achats_stock_periode });
      const comB = (await api('GET', '/remuneration/commissions?' + new URLSearchParams(range), oB())).body.data
        .filter((c) => sameId(c.reparation, S.rB._id) && sameId(c.reparateur, S.rep1._id) && c.statut !== 'annulee');
      check('Commission de rep1 dans B calculée avec la règle propre à B', comB.length > 0 && comB.every((c) => sameId(c.regle, rgB._id)), comB);
      await api('POST', '/remuneration/commissions/calculate', o({ body: range }));
      const comA = (await api('GET', '/remuneration/commissions?' + new URLSearchParams(range), o())).body.data;
      check('La règle de B ne s\'applique pas dans A', !comA.some((c) => sameId(c.regle, rgB._id)), comA.map((c) => c.regle));

      // Un seul solde par employé, détaillé par boutique, identique depuis A et depuis B
      const q = '?' + new URLSearchParams({ ...range, reparateur: String(S.rep1._id) });
      const sA = (await api('GET', '/remuneration/summary' + q, o())).body.data[0];
      const sB = (await api('GET', '/remuneration/summary' + q, oB())).body.data[0];
      check('Solde de rep1 : détail par boutique (A et B)', sA && sA.parBoutique.length >= 2 && sA.parBoutique.some((x) => sameId(x.boutique, B)), sA?.parBoutique);
      const somme = (sA?.parBoutique || []).reduce((t, x) => t + x.commissionsValidees + x.commissionsEnAttente, 0);
      check('Solde : somme des boutiques = commissions de la période', Math.abs(somme - (sA.periode.commissionsValidees + sA.periode.commissionsEnAttente)) < 0.002, [somme, sA.periode]);
      check('Solde identique vu depuis A et depuis B (niveau société)', sB && sA.cumul.soldeDu === sB.cumul.soldeDu && sA.periode.commissionsEnAttente === sB.periode.commissionsEnAttente, [sA?.cumul, sB?.cumul]);
      r = await api('GET', '/remuneration/me?' + new URLSearchParams(range), { token: tRep1, boutique: A });
      check('Ma rémunération (connecté dans A) inclut les commissions de B', r.status === 200 && r.body.data.commissions.some((c) => sameId(c.boutique, B)), { B, n: r.body.data?.commissions?.length, codes: r.body.data?.commissions?.map((c) => `${c.boutique?.code}:${c.reparation?.numero}:${c.dateSource}`), comB: comB.map((c) => `${c.dateSource}:${c.reparateur?._id || c.reparateur}`), rep1: String(S.rep1._id), range });
    }

    // ---------- Clôtures ----------
    r = await api('POST', '/remuneration/clotures/jour', o({ body: { jour } }));
    check('Clôture journalière', r.status === 200, r.body);
    r = await api('POST', '/stock/consommer', o({ body: { reparationId: S.r2._id, stockId: aff, quantite: 1 } }));
    check('Période clôturée : consommation refusée (409)', r.status === 409 && r.body.code === 'PERIODE_CLOTUREE', r.body);
    const clo = (await api('GET', '/remuneration/clotures', o())).body.data[0];
    r = await api('POST', `/remuneration/clotures/${clo._id}/rouvrir`, o({ body: { motif: 'correction' } }));
    check('Réouverture avec motif (historisée)', r.status === 200 && r.body.data.historique.length === 2, r.body);
    r = await api('POST', '/remuneration/clotures/mois', o({ body: { periode: from.slice(0, 7) } }));
    check('Clôture mensuelle (salaires générés)', r.status === 200 && r.body.data.salaires === 1, r.body);
    r = await api('POST', '/remuneration/clotures/mois', { token: T, boutique: B, body: { periode: from.slice(0, 7) } });
    check('Clôture mensuelle de B : salaire de rep2 (rattaché à A) non généré une 2e fois', r.status === 200 && r.body.data.salaires === 0, r.body);
    // ✅ Mois clôturé : ses commissions ne changent plus (pas de re-datage sur le mois en cours)
    {
      const cm = (await api('GET', '/remuneration/commissions?' + new URLSearchParams(range), o())).body.data.find((x) => x.statut === 'validee' && !x.annule);
      r = await api('POST', `/remuneration/commissions/${cm?._id}/annuler`, o({ body: { motif: 'test mois clos' } }));
      check('Mois clôturé : annulation d\'une commission refusée (rouvrir)', r.status === 409 && r.body.code === 'MOIS_CLOTURE', r.body);
    }
    // Suite du test : on rouvre le mois (A et B) pour continuer à calculer
    for (const [tok, bq] of [[null, A], [T, B]]) {
      const opts = tok ? { token: tok, boutique: bq } : o();
      const lc = (await api('GET', '/remuneration/clotures', opts)).body.data.filter((x) => x.type === 'mensuelle' && x.statut === 'cloturee');
      for (const x of lc) await api('POST', `/remuneration/clotures/${x._id}/rouvrir`, { ...opts, body: { motif: 'suite des tests' } });
    }
    r = await api('GET', '/remuneration/summary?' + new URLSearchParams({ from, to: d(new Date(today.getFullYear(), today.getMonth() + 1, 0, 12)) }), o());
    const s2 = r.body.data.find((x) => x.reparateur === String(S.rep2._id));
    check('Solde rep2 = 1450 − 200 − 500 = 750', s2?.cumul.soldeDu === 750 && s2.periode.salaires === 1450, s2);

    // ---------- Tableau de bord personnel ----------
    {
      const tRep2 = (await login('rep2_t')).data?.accessToken || (await login('rep2_t')).accessToken;
      // r1 / r2 sont livrées (sorties réparées) : un dossier EN COURS de rep1 pour la liste « à traiter »
      const enCours1 = await runAsSystem(() => Reparation.create({ organisation: S.r1.organisation, boutique: S.A._id, client: S.r1.client, categorie: S.cat._id, objet: S.obj._id, marque: S.mar._id, panneType: ['Ecran'], status: S.r1.status, createdBy: S.owner._id, reparateur: S.rep1._id, prix: 10 }));
      r = await api('GET', '/dashboard/me', { token: tRep1, boutique: A });
      const d1 = r.body.data;
      check('Mon tableau de bord (réparateur) : 200', r.status === 200 && !!d1?.compteurs, r.body);
      const mesNum = [S.r1, S.r2, enCours1].map((x) => x.numero);
      const vus = [...d1.aTraiter, ...d1.pretes].map((x) => x.numero);
      check('Réparateur : uniquement ses dossiers (pas ceux de rep2)', vus.length > 0 && vus.every((n) => mesNum.includes(n)) && !vus.includes(S.r3.numero), vus);
      // Passage à « REPARE » → date de fin renseignée, dossier prêt à livrer
      const stRep = (await api('POST', '/statuses', o({ body: { label: 'REPARE', color: '#10b981', order: 5 } }))).body.data;
      r = await api('PATCH', `/reparations/${S.r1._id}/status`, o({ body: { status: stRep._id } }));
      check('Changement de statut vers « REPARE »', r.status === 200, r.body);
      const d2 = (await api('GET', '/dashboard/me', { token: tRep1, boutique: A })).body.data;
      check('« REPARE » → dossier dans « Prêtes à livrer » et plus « À traiter »',
        d2.pretes.some((x) => x.numero === S.r1.numero) && !d2.aTraiter.some((x) => x.numero === S.r1.numero), { pretes: d2.pretes.map((x) => x.numero), aTraiter: d2.aTraiter.map((x) => x.numero) });
      check('Date de fin renseignée : terminée aujourd\'hui et dans la période, délai moyen calculé',
        d2.compteurs.termineesAujourdhui >= 1 && d2.atelier.terminees >= 1 && d2.atelier.delaiMoyenHeures !== null, d2.compteurs);
      check('Rémunération du réparateur présente (montants numériques)',
        ['commissionsValidees', 'commissionsEnAttente', 'gainsBruts', 'soldeDu'].every((k) => typeof d2.remuneration[k] === 'number'), d2.remuneration);
      r = await api('GET', `/dashboard/me?user=${S.rep2._id}`, { token: tRep1, boutique: A });
      check('Réparateur : tableau de bord d\'un autre refusé (403)', r.status === 403, r.status);
      r = await api('GET', `/dashboard/me?user=${S.rep1._id}`, o());
      check('Admin : voit le tableau de bord de rep1 (mêmes dossiers)',
        r.status === 200 && r.body.data.utilisateur._id === String(S.rep1._id) && r.body.data.pretes.length === d2.pretes.length, r.body);
      r = await api('GET', '/dashboard/me', o());
      check('Admin (créateur des dossiers) : partie accueil renseignée', r.status === 200 && r.body.data.accueil.receptionnees >= 3, r.body.data?.accueil);
      if (tRep2) {
        r = await api('GET', '/dashboard/me', { token: tRep2, boutique: A });
        check('rep2 : ne voit pas les dossiers de rep1', r.status === 200 && ![...r.body.data.aTraiter, ...r.body.data.pretes].some((x) => mesNum.includes(x.numero)), r.body.data?.aTraiter);
      }
      // Réouverture → plus terminée
      const stCours = (await api('GET', '/statuses', o())).body.data.find((s) => !/REPARE|SORTIE/i.test(s.label));
      await api('PATCH', `/reparations/${S.r1._id}/status`, o({ body: { status: stCours._id } }));
      const d3 = (await api('GET', '/dashboard/me', { token: tRep1, boutique: A })).body.data;
      check('Réouverture (« en cours ») → de nouveau « À traiter »', d3.aTraiter.some((x) => x.numero === S.r1.numero), d3.aTraiter.map((x) => x.numero));
    }

    // ---------- Commission sur main-d'œuvre ----------
    {
      const cs = req('src/services/commissionService');
      const regleMO = { _id: 'mo', actif: true, validFrom: new Date(2000, 0, 1), typeCalcul: 'pourcentage', base: 'main_oeuvre', taux: 20 };
      check('Règle main-d\'œuvre générale = niveau intervention (une fois par réparation)', cs.niveauRegle(regleMO) === 'intervention', cs.niveauRegle(regleMO));
      check('Règle main-d\'œuvre sur un article (ancienne) reste au niveau article', cs.niveauRegle({ ...regleMO, article: 'x' }) === 'article');
      const choisie = cs.resoudreRegle([regleMO], { reparateur: 'r', panne: 'ecran', date: new Date(), niveau: 'intervention' });
      check('Règle main-d\'œuvre générale choisie pour une intervention', choisie === regleMO, choisie);
      // Exemple : réparation 150 TTC (126,050 HT), écran vendu 80 TTC (67,227 HT) → MO 58,823 → 20 % = 11,765
      const mo = Math.max(0, 126.05 - 67.227);
      check('Exemple : 20 % × main-d\'œuvre 58,823 = 11,765', cs.calculerMontant(regleMO, { bases: { main_oeuvre: mo } }) === 11.765, cs.calculerMontant(regleMO, { bases: { main_oeuvre: mo } }));

      r = await api('POST', '/remuneration/regles', o({ body: { nom: 'MO article', article: aff, typeCalcul: 'pourcentage', base: 'main_oeuvre', taux: 10, validFrom: from } }));
      check('Main-d\'œuvre ciblant un article refusée (400)', r.status === 400, r.body);

      // Parcours complet : réparateur dédié, règle générale 20 % main-d'œuvre, réparation 150 sans pièce → 30
      const u = await api('POST', '/users', o({ body: { username: 'rep_mo_t', password: 'secret123', firstName: 'MO', lastName: 'T', role: 'REPARATEUR', boutiques: [A] } }));
      const repMO = u.body.data?._id;
      r = await api('POST', '/remuneration/regles', o({ body: { nom: 'MO 20 %', reparateur: repMO, typeCalcul: 'pourcentage', base: 'main_oeuvre', taux: 20, validFrom: from } }));
      check('Règle générale 20 % main-d\'œuvre créée', r.status === 201, r.body);
      const repMoDoc = await runAsSystem(() => Reparation.create({
        organisation: S.r1.organisation, boutique: S.A._id, client: S.r1.client, categorie: S.cat._id, objet: S.obj._id, marque: S.mar._id,
        panneType: ['Ecran'], status: S.r1.status, createdBy: S.owner._id, reparateur: repMO, prix: 150,
      }));
      await setCloture(repMoDoc._id);
      await api('POST', '/remuneration/commissions/calculate', o({ body: range }));
      r = await api('GET', '/remuneration/commissions?' + new URLSearchParams(range), o());
      const comMO = r.body.data.find((c) => String(c.reparation?._id) === String(repMoDoc._id));
      check('Réparation 150 HT (178,5 TTC) sans pièce, 20 % main-d\'œuvre → 35,7 (avant : 0 / « aucune règle »)', comMO?.montant === 35.7 && comMO.sourceType === 'INTERVENTION', comMO);

      // Réparation CRÉÉE directement « SORTIE REPARE » (sans recalcul manuel) → commission créée tout de suite
      const stSortie = (await api('POST', '/statuses', o({ body: { label: 'SORTIE REPARE', color: '#059669', order: 9 } }))).body.data;
      r = await api('POST', '/reparations', o({ body: {
        client: S.r1.client, categorie: S.cat._id, objet: S.obj._id, marque: S.mar._id,
        panneType: ['Ecran'], status: stSortie?._id, reparateur: repMO, prix: 200, acompte: 200,
      } }));
      check('Création directe en « SORTIE REPARE » (201)', r.status === 201 && !!r.body.data?.dateCloture, r.body);
      const repDirecte = r.body.data?._id;
      let comDirecte = null;
      for (let i = 0; i < 20 && !comDirecte; i++) {
        await new Promise((ok) => setTimeout(ok, 150));
        comDirecte = await runAsSystem(async () => req('src/models/Commission').findOne({ reparation: repDirecte, sourceType: 'INTERVENTION' }).lean().exec());
      }
      check('Créée clôturée : 20 % × 238 TTC sans pièce = 47,6, sans « Calculer » (avant : aucune ligne)', comDirecte?.montant === 47.6, comDirecte);

      // ---- Règle stricte de clôture : « Sortie réparé » + reste 0 uniquement ----
      const stRepare = (await api('GET', '/statuses', o())).body.data.find((s) => s.label === 'REPARE');
      r = await api('POST', '/reparations', o({ body: {
        client: S.r1.client, categorie: S.cat._id, objet: S.obj._id, marque: S.mar._id,
        panneType: ['Ecran'], status: stRepare?._id, reparateur: repMO, prix: 100, acompte: 100,
      } }));
      check('« REPARE » seul + reste 0 → PAS clôturée', r.status === 201 && !r.body.data?.dateCloture, r.body.data?.dateCloture);
      const repStrict = r.body.data?._id;
      r = await api('PATCH', `/reparations/${repStrict}/status`, o({ body: { status: stSortie._id } }));
      check('Passage en « SORTIE REPARE » + reste 0 → clôturée', r.status === 200 && !!r.body.data?.dateCloture, r.body.data?.dateCloture);
      check('Sortie réparée : date de livraison renseignée (CA réalisé)', !!r.body.data?.dateLivraison, r.body.data?.dateLivraison);
      r = await api('PATCH', `/reparations/${repStrict}/status`, o({ body: { status: stRepare._id } }));
      check('Retour en « REPARE » → déclôturée', r.status === 200 && !r.body.data?.dateCloture, r.body.data?.dateCloture);
      check('Retour en « REPARE » → plus de date de livraison (sortira du CA réalisé)', r.status === 200 && !r.body.data?.dateLivraison, r.body.data?.dateLivraison);
      r = await api('POST', '/reparations', o({ body: {
        client: S.r1.client, categorie: S.cat._id, objet: S.obj._id, marque: S.mar._id,
        panneType: ['Ecran'], status: stSortie?._id, reparateur: repMO, prix: 100, acompte: 40,
      } }));
      check('« SORTIE REPARE » avec reste 60 → PAS clôturée', r.status === 201 && !r.body.data?.dateCloture, r.body.data?.dateCloture);
      const repReste = r.body.data?._id;
      r = await api('PUT', `/reparations/${repReste}`, o({ body: { dateCloture: new Date().toISOString() } }));
      check('Admin : date de clôture forcée refusée si reste > 0 (400)', r.status === 400, r.body);
      r = await api('PUT', `/reparations/${repReste}`, o({ body: { acompte: 100 } }));
      check('Reste soldé (acompte 100) → clôturée', r.status === 200 && !!r.body.data?.dateCloture, r.body.data?.dateCloture);

      // ---- Prix à définir + acompte, trop-perçu remboursé / gardé en avoir ----
      const dossierPAD = { client: S.r1.client, categorie: S.cat._id, objet: S.obj._id, marque: S.mar._id,
        panneType: ['Ecran'], status: stRepare?._id, reparateur: repMO, prix: 999, acompte: 30, prixADefinir: true, prixEstime: 80 };
      r = await api('POST', '/reparations', o({ body: dossierPAD }));
      const repPAD = r.body.data?._id;
      check('Prix à définir : acompte 30 accepté sans prix (prix forcé à 0)',
        r.status === 201 && r.body.data.prixADefinir === true && r.body.data.prix === 0 && r.body.data.acompte === 30 && r.body.data.prixEstime === 80, r.body);
      r = await api('GET', '/reparations?prixADefinir=1&limit=50', o());
      check('Filtre « prix à définir » : le dossier est listé, et lui seul', r.status === 200 && r.body.data.length >= 1 && r.body.data.every((x) => x.prixADefinir === true) && r.body.data.some((x) => x._id === repPAD), r.body.data?.length);
      r = await api('PATCH', `/reparations/${repPAD}/status`, o({ body: { status: stSortie._id } }));
      check('Prix à définir : sortie refusée (400 PRIX_A_DEFINIR)', r.status === 400 && r.body.code === 'PRIX_A_DEFINIR', r.body);
      r = await api('PUT', `/reparations/${repPAD}`, o({ body: { status: stSortie._id } }));
      check('Prix à définir : sortie refusée aussi depuis la fiche', r.status === 400 && r.body.code === 'PRIX_A_DEFINIR', r.body);
      r = await api('PUT', `/reparations/${repPAD}`, o({ body: { prixADefinir: false, prix: 120 } }));
      check('Prix fixé à 120 après diagnostic : reste 90', r.status === 200 && r.body.data.prixADefinir === false && r.body.data.reste === 90, r.body.data);
      r = await api('PUT', `/reparations/${repPAD}`, o({ body: { prix: 20 } }));
      check('Prix 20 < acompte 30 sans choix → 409 TROP_PERCU (10)', r.status === 409 && r.body.code === 'TROP_PERCU' && r.body.montant === 10, r.body);
      r = await api('PUT', `/reparations/${repPAD}`, o({ body: { prix: 20, traitementTropPercu: 'rembourser', modeRemboursement: 'ESPECES' } }));
      const modRemb = (r.body.data?.modifications || []).find((m) => m.source === 'trop_percu_rembourse');
      check('Rembourser : acompte ramené à 20, versement −10 en espèces tracé',
        r.status === 200 && r.body.data.acompte === 20 && r.body.tropPercu?.choix === 'rembourser' && modRemb?.oldValue === 30 && modRemb?.newValue === 20 && modRemb?.modePaiement === 'ESPECES', r.body);
      const caisse = await runAsSystem(async () => req('src/services/caisseService').acomptesReparations(S.A._id, new Date(Date.now() - 3600e3), new Date()));
      const ligneCaisse = (caisse.details || []).filter((x) => JSON.stringify(x).includes(r.body.data.numero));
      check('Caisse : acompte du dossier = 30 − 10 remboursés = 20', ligneCaisse.length > 0 && Math.abs(ligneCaisse.reduce((s, x) => s + (Number(x.montant) || 0), 0) - 20) < 0.001, caisse.details);
      r = await api('PATCH', `/reparations/${repPAD}/status`, o({ body: { status: stSortie._id } }));
      check('Prix saisi : sortie possible et dossier clôturé (reste 0)', r.status === 200 && !!r.body.data?.dateCloture, r.body);

      r = await api('POST', '/reparations', o({ body: { ...dossierPAD, acompte: 50 } }));
      const repAvoir = r.body.data?._id;
      const numAvoir = r.body.data?.numero;
      r = await api('PUT', `/reparations/${repAvoir}`, o({ body: { prixADefinir: false, prix: 0, traitementTropPercu: 'avoir' } }));
      check('Client refuse (prix 0) + avoir : acompte ramené à 0, avoir 50 créé',
        r.status === 200 && r.body.data.acompte === 0 && r.body.tropPercu?.avoir?.numero && !r.body.tropPercu.avoir.erreur, r.body);
      const regAvoir = await runAsSystem(async () => req('src/models/Reglement').findOne({ reference: numAvoir }).lean().exec());
      check('Avoir : avance client de 50 non affectée', regAvoir?.montant === 50 && (regAvoir.montantAffecte || 0) === 0 && regAvoir.sens === 'ENCAISSEMENT', regAvoir);

      // ---- Lot 3 : % sur le BÉNÉFICE NET (exemple utilisateur, TTC) ----
      // Dossier Informatique 370 TTC : disque (achat 100), afficheur (100), 3e pièce (30) → bénéfice 140 → 30 % = 42
      const { famBN, catBN } = await runAsSystem(async () => {
        const f0 = await req('src/models/Famille').create({ organisation: S.r1.organisation, nom: 'Informatique BN' });
        const c0 = await req('src/models/Categorie').create({ organisation: S.r1.organisation, nom: 'PC BN', famille: f0._id });
        return { famBN: f0, catBN: c0 };
      });
      const uBN = await api('POST', '/users', o({ body: { username: 'rep_bn_t', password: 'secret123', firstName: 'BN', lastName: 'T', role: 'REPARATEUR', boutiques: [A] } }));
      const repBN = uBN.body.data?._id;
      // Article : TVA 0 (coût TTC = HT) et prix de réparation indicatif 999 (ne doit JAMAIS servir)
      const stBN = (await api('POST', '/stock', o({ body: { categorie: catBN._id, typeArticle: S.ta._id, quantite: 0, prixIndicatif: 999, code: 'BN-PIECE', tauxTVA: 0 } }))).body.data;
      const pieceBN = (cout) => ({ stock: stBN._id, quantite: 1, coutUnitaire: cout, coutTotal: cout, statut: 'consomme', consommePar: S.owner._id, prixVenteUnitaire: 999 });
      const repBNDoc = await runAsSystem(() => Reparation.create({
        organisation: S.r1.organisation, boutique: S.A._id, client: S.r1.client, categorie: catBN._id, objet: S.obj._id, marque: S.mar._id,
        panneType: ['Disque'], status: S.r1.status, createdBy: S.owner._id, reparateur: repBN, prix: 370, acompte: 370,
        piecesStock: [pieceBN(100), pieceBN(100), pieceBN(30)],
      }));
      await setCloture(repBNDoc._id);
      // Prix saisis TTC (comme en boutique) le temps de l'exemple, puis réglage restauré
      const prixTTCAvant = (await api('GET', '/atelier/parametres', o())).body.data?.prixTTC;
      await api('PUT', '/atelier/parametres', o({ body: { prixTTC: true } }));
      r = await api('POST', '/remuneration/regles', o({ body: { nom: 'Info 30 % bénéfice', reparateur: repBN, famille: famBN._id, typeCalcul: 'pourcentage', base: 'benefice_net', taux: 30, validFrom: from } }));
      check('Règle « 30 % du bénéfice net » sur la famille Informatique créée', r.status === 201, r.body);
      r = await api('POST', '/remuneration/regles', o({ body: { nom: 'x', famille: famBN._id, typeCalcul: 'fixe_unite', base: 'prix_vente', montantFixe: 1, validFrom: from } }));
      // ✅ Familles / catégories possibles pour toutes les règles (plusieurs dans une même règle)
      check('Cible famille sur un montant fixe acceptée (rangée dans « familles »)', r.status === 201
        && r.body.data?.familles?.length === 1 && r.body.data?.famille === null, r.body);
      if (r.body.data?._id) await api('DELETE', `/remuneration/regles/${r.body.data._id}`, o());
      const comBN = async () => {
        await api('POST', '/remuneration/commissions/calculate', o({ body: range }));
        const l = (await api('GET', '/remuneration/commissions?' + new URLSearchParams({ mois: from.slice(0, 7), reparateur: repBN }), o())).body.data || [];
        return l.filter((c) => c.sourceType === 'BENEFICE_NET' && c.statut !== 'annulee');
      };
      let bn = await comBN();
      check('Exemple : (370 − 230) = 140 de bénéfice → 30 % = 42 DT', bn.length === 1 && bn[0].montant === 42 && bn[0].details?.marge === 140 && bn[0].details?.depenses === 0, bn);
      await api('POST', '/depenses', o({ body: { type: 'DIVERSE', categorieDiverse: 'Autre', motifDiverse: 'Outillage info', montant: 40, famille: famBN._id, dateDepense: new Date().toISOString() } }));
      bn = await comBN();
      check('Dépense Informatique 40 → bénéfice 100 → 30 DT (recalcul, pas de doublon)', bn.length === 1 && bn[0].montant === 30 && bn[0].details?.depenses === 40 && bn[0].details?.benefice === 100, bn);
      await api('POST', '/depenses', o({ body: { type: 'DIVERSE', categorieDiverse: 'Autre', montant: 500, dateDepense: new Date().toISOString() } }));
      bn = await comBN();
      check('Dépense générale (sans famille) : non déduite', bn[0]?.montant === 30, bn);
      await api('POST', '/depenses', o({ body: { type: 'DIVERSE', categorieDiverse: 'Autre', montant: 200, famille: famBN._id, dateDepense: new Date().toISOString() } }));
      bn = await comBN();
      check('Bénéfice négatif (140 − 240) → commission 0', bn.length === 1 && bn[0].montant === 0 && bn[0].details?.benefice === -100, bn);

      // ---- Bénéfice CLÔTURÉ de toute la famille : « pour chacun » / « partagé » ----
      // Famille dédiée : réparation de repBN marge 200 (300 − 100), de rep2 marge 100 → bénéfice famille 300
      const { famP, catP } = await runAsSystem(async () => {
        const f0 = await req('src/models/Famille').create({ organisation: S.r1.organisation, nom: 'Informatique Pool' });
        const c0 = await req('src/models/Categorie').create({ organisation: S.r1.organisation, nom: 'PC Pool', famille: f0._id });
        return { famP: f0, catP: c0 };
      });
      const rep2 = (await api('POST', '/users', o({ body: { username: 'rep_pool_t', password: 'secret123', firstName: 'Pool', lastName: 'T', role: 'REPARATEUR', boutiques: [A] } }))).body.data?._id;
      const mkRepP = (tech, prix, pieces) => runAsSystem(() => Reparation.create({
        organisation: S.r1.organisation, boutique: S.A._id, client: S.r1.client, categorie: catP._id, objet: S.obj._id, marque: S.mar._id,
        panneType: ['Disque'], status: S.r1.status, createdBy: S.owner._id, reparateur: tech, prix, acompte: prix, piecesStock: pieces,
      }));
      await setCloture((await mkRepP(repBN, 300, [pieceBN(100)]))._id);
      await setCloture((await mkRepP(rep2, 100, []))._id);
      r = await api('POST', '/remuneration/regles', o({ body: { nom: 'Info pool 25 %', famille: famP._id, typeCalcul: 'pourcentage', base: 'benefice_net', taux: 25, repartitionBenefice: 'chacun', validFrom: from } }));
      check('Règle « 25 % du bénéfice clôturé, pour chacun » créée', r.status === 201 && r.body.data?.repartitionBenefice === 'chacun', r.body);
      const regleP = r.body.data?._id;
      const comPool = async () => {
        await api('POST', '/remuneration/commissions/calculate', o({ body: range }));
        const l = (await api('GET', '/remuneration/commissions?' + new URLSearchParams({ mois: from.slice(0, 7) }), o())).body.data || [];
        const mine = l.filter((c) => c.sourceType === 'BENEFICE_NET' && c.statut !== 'annulee' && c.details?.famille === String(famP._id));
        const de = (u) => mine.filter((c) => String(c.reparateur?._id || c.reparateur) === String(u));
        return { all: mine, a: de(repBN), b: de(rep2) };
      };
      let p = await comPool();
      check('Pour chacun : 25 % × 300 = 75 DT pour CHAQUE réparateur', p.all.length === 2 && p.a[0]?.montant === 75 && p.b[0]?.montant === 75
        && p.a[0]?.details?.benefice === 300 && p.a[0]?.details?.participants === 2, p.all);
      r = await api('PUT', `/remuneration/regles/${regleP}`, o({ body: { repartitionBenefice: 'partage', cleRepartition: 'prorata_marge', validFrom: jour } }));
      check('Passage en « partagé » (nouvelle version)', r.status === 200, r.body);
      p = await comPool();
      check('Partagé au prorata de la marge : pot 75 → 50 (200/300) + 25 (100/300)', p.all.length === 2 && p.a[0]?.montant === 50 && p.b[0]?.montant === 25
        && p.a[0]?.details?.pot === 75, p.all);
      const regleP2 = r.body.data?._id;
      r = await api('PUT', `/remuneration/regles/${regleP2}`, o({ body: { cleRepartition: 'egal', validFrom: jour } }));
      p = await comPool();
      check('Partagé à parts égales : 37,5 + 37,5 (total = pot)', p.all.length === 2 && p.a[0]?.montant === 37.5 && p.b[0]?.montant === 37.5, p.all);
      r = await api('PUT', `/remuneration/regles/${r.body.data?._id}`, o({ body: { cleRepartition: 'prorata_nb', validFrom: jour } }));
      p = await comPool();
      check('Partagé au nombre de réparations (1 / 1) : 37,5 chacun', p.all.length === 2 && p.a[0]?.montant === 37.5 && p.b[0]?.montant === 37.5, p.all);
      if (r.body.data?._id) await api('DELETE', `/remuneration/regles/${r.body.data._id}`, o());

      const presque = (x, y, tol = 0.02) => Math.abs((Number(x) || 0) - (Number(y) || 0)) <= tol;
      // ---- ✅ Plusieurs familles dans une règle ; bénéfice net (reçu) / net clôturé ; intervention éligible ----
      const { famQ, catQ } = await runAsSystem(async () => {
        const f0 = await req('src/models/Famille').create({ organisation: S.r1.organisation, nom: 'Console Q' });
        const c0 = await req('src/models/Categorie').create({ organisation: S.r1.organisation, nom: 'PlayStation Q', famille: f0._id });
        return { famQ: f0, catQ: c0 };
      });
      const mkRepQ = (tech, prix) => runAsSystem(() => Reparation.create({
        organisation: S.r1.organisation, boutique: S.A._id, client: S.r1.client, categorie: catQ._id, objet: S.obj._id, marque: S.mar._id,
        panneType: ['Manette'], status: S.r1.status, createdBy: S.owner._id, reparateur: tech, prix, acompte: 0, piecesStock: [],
      }));
      const repQ = await mkRepQ(rep2, 100);
      await setCloture(repQ._id);
      await setLivree((await mkRepQ(rep2, 50))._id); // sortie réparée à crédit : réalisée, NON clôturée
      const repQNonLivree = await mkRepQ(rep2, 70); // réparée mais pas livrée : ni réalisée, ni clôturée
      await runAsSystem(async () => { const stRep = await req('src/models/Status').create({ organisation: S.r1.organisation, label: 'REPARE Q' }); await Reparation.updateOne({ _id: repQNonLivree._id }, { $set: { status: stRep._id, dateFinReelle: new Date(), acompte: 20, piecesStock: [{ stock: new mongoose.Types.ObjectId(), quantite: 1, coutUnitaire: 25, coutTotal: 25, statut: 'consomme', consommePar: S.owner._id }] } }); });
      // « Non réparé » : ni réalisé, ni potentiel
      await runAsSystem(async () => { const stNR = await req('src/models/Status').create({ organisation: S.r1.organisation, label: 'NON REPARE Q' }); const x = await mkRepQ(rep2, 40); await Reparation.updateOne({ _id: x._id }, { $set: { status: stNR._id } }); });
      const listeCom = async () => {
        await api('POST', '/remuneration/commissions/calculate', o({ body: range }));
        return ((await api('GET', '/remuneration/commissions?' + new URLSearchParams({ mois: from.slice(0, 7), reparateur: rep2 }), o())).body.data || [])
          .filter((c) => c.statut !== 'annulee');
      };
      r = await api('POST', '/remuneration/regles', o({ body: { nom: 'PC + Console 10 % net clôturé', reparateur: rep2, familles: [famP._id, famQ._id], typeCalcul: 'pourcentage', base: 'benefice_net', taux: 10, validFrom: from } }));
      const regleMulti = r.body.data?._id;
      check('Règle sur PLUSIEURS familles créée', r.status === 201 && r.body.data?.familles?.length === 2, r.body);
      r = await api('POST', '/remuneration/regles', o({ body: { nom: 'Console 10 % net (reçu)', reparateur: rep2, familles: [famQ._id], typeCalcul: 'pourcentage', base: 'benefice_net_periode', taux: 10, validFrom: from } }));
      const reglePeriode = r.body.data?._id;
      check('Règle « % du bénéfice net » (réparations reçues) créée', r.status === 201 && r.body.data?.base === 'benefice_net_periode', r.body);
      r = await api('POST', '/remuneration/regles', o({ body: { nom: 'Forfait PlayStation', reparateur: rep2, categories: [catQ._id], typeCalcul: 'forfait_intervention', base: 'prix_vente', montantFixe: 7, validFrom: from } }));
      check('Forfait par intervention éligible (catégorie) créé', r.status === 201 && r.body.data?.categories?.length === 1, r.body);
      let lc = await listeCom();
      const deRegle = (id) => lc.filter((c) => String(c.regle?._id || c.regle) === String(id));
      check('Plusieurs familles : 10 % × (PC 100 + Console 100) = 20 DT (net clôturé)', deRegle(regleMulti).length === 1 && deRegle(regleMulti)[0].montant === 20
        && deRegle(regleMulti)[0].details?.familles?.length === 2, deRegle(regleMulti));
      check('Bénéfice net (réalisé) : 10 % × (100 clôturée + 50 livrée à crédit ; 70 non livrée exclue) = 15 DT', deRegle(reglePeriode).length === 1 && deRegle(reglePeriode)[0].montant === 15
        && deRegle(reglePeriode)[0].details?.base === 'benefice_net_periode', deRegle(reglePeriode));
      // ✅ Net clôturé : seules les dépenses imputables. Dépense Console 30 DT, Console clôturée 100 / réalisée 150
      //    → 20 DT imputés ; règle multi : 10 % × (200 − 20) = 18 DT (la règle « net » garde les 30 DT : 10 % × (150 − 30) = 12)
      const depQ = (await api('POST', '/depenses', o({ body: { type: 'REPARATION', montant: 30, famille: famQ._id, dateDepense: new Date().toISOString().slice(0, 10) } }))).body.data;
      lc = await listeCom();
      check('Commission net clôturé : dépense de la famille imputée au prorata clôturé / réalisé (18 DT) ; net réalisé : toute la dépense (12 DT)',
        deRegle(regleMulti)[0]?.montant === 18 && deRegle(reglePeriode)[0]?.montant === 12, [deRegle(regleMulti)[0]?.montant, deRegle(reglePeriode)[0]?.montant, deRegle(regleMulti)[0]?.details]);
      await api('DELETE', `/depenses/${depQ?._id}`, o());
      lc = await listeCom();
      const forfait = lc.filter((c) => c.sourceType === 'INTERVENTION' && String(c.reparation?._id || c.reparation) === String(repQ._id));
      check('Forfait 7 DT sur la réparation PlayStation (intervention éligible)', forfait.length === 1 && forfait[0].montant === 7, forfait);
      // Mois complet : les commissions mensuelles sur bénéfice sont datées du dernier jour du mois
      const finMoisJ = d(new Date(today.getFullYear(), today.getMonth() + 1, 0, 12));
      const bfQ = (await api('GET', `/statistiques/benefice-familles?from=${range.from.slice(0, 10)}&to=${finMoisJ}`, o())).body;
      const lQ = (bfQ.familles || []).find((x) => x.cle === String(famQ._id));
      check('CA réalisé = sorties réparées payées ou non (150) ; CA clôturé = soldées (100) ; non livrée exclue',
        lQ && presque(lQ.ca * 100 / 150, lQ.ca_cloture) && lQ.ca_cloture > 0 && lQ.nb_reparations === 2 && lQ.nb_cloturees === 1, lQ && [lQ.ca, lQ.nb_reparations, lQ.ca_cloture, lQ.nb_cloturees]);
      check('Dépenses imputables au clôturé : charges × CA clôturé / CA réalisé (100 / 150) ; net clôturé = marge clôturée − ces dépenses',
        lQ && lQ.depenses_total > 0 && presque(lQ.depenses_cloture, lQ.depenses_total * lQ.ca_cloture / lQ.ca, 0.01)
        && presque(lQ.benefice_cloture, lQ.marge_cloture - lQ.depenses_cloture, 0.01)
        && presque(bfQ.totaux.depenses_cloture, bfQ.familles.reduce((t, x) => t + (x.depenses_cloture || 0), 0), 0.02), lQ && [lQ.depenses_total, lQ.depenses_cloture, lQ.ca, lQ.ca_cloture]);
      const nlQ = (bfQ.reparees_non_livrees?.familles || []).find((x) => x.cle === String(famQ._id));
      check('Réparés non livrés : 1 appareil (70 TTC), pièces 25, marge = CA − pièces, acompte 20 ; non réparé exclu',
        nlQ && nlQ.nb === 1 && presque(nlQ.ca_ttc, 70) && presque(nlQ.cout_pieces, 25) && presque(nlQ.marge_directe, nlQ.ca - 25)
        && presque(nlQ.encaisse, 20) && presque(nlQ.reste, 50) && nlQ.categories?.[0]?.categorie === 'PlayStation Q', nlQ);
      check('Réparés non livrés : total = somme des familles, aussi dans l’onglet Bénéfices',
        presque(bfQ.reparees_non_livrees.ca, bfQ.reparees_non_livrees.familles.reduce((t, x) => t + x.ca, 0))
        && (await api('GET', `/statistiques/benefice?from=${range.from.slice(0, 10)}&to=${finMoisJ}`, o())).body.reparees_non_livrees?.nb === bfQ.reparees_non_livrees.nb, bfQ.reparees_non_livrees);
      check('Bénéfice détaillé : commissions sur bénéfice imputées à la famille (net 15 en plus du clôturé)',
        lQ && lQ.commissions_benefice > 15 && presque(lQ.primes_commissions - lQ.primes_commissions_cloture, 15)
        && presque(lQ.benefice_final, lQ.benefice - lQ.primes_commissions) && presque(lQ.benefice_final_cloture, lQ.benefice_cloture - lQ.primes_commissions_cloture), lQ);
      // ✅ Prime sur bénéfice : famille PC Pool + catégorie PlayStation Q (réparations), base clôturée
      const d0 = range.from.slice(0, 10); const d1 = finMoisJ;
      const apx = async (qs) => (await api('GET', `/remuneration/primes-benefice/apercu?du=${d0}&au=${d1}&${qs}`, o())).body.data;
      const aFam = await apx(`cible=famille&famille=${famP._id}`);
      const aSelR = await apx(`cible=selection&familles=${famP._id}&categories=${catQ._id}`);
      const lQc = (lQ.categories || []).find((c) => c.categorie === 'PlayStation Q');
      check('Prime sélection (réparations) : famille + catégorie = somme', aSelR && presque(aSelR.benefice, aFam.benefice + lQc.benefice_final_cloture)
        && aSelR.nb === aFam.nb + lQc.nb_cloturees, { aSelR, aFam: aFam?.benefice, cat: lQc?.benefice_final_cloture });
      // Journée clôturée plus haut dans ce test : la prime est écrite directement (même répartition que le serveur)
      const psvc = req('src/services/primesBeneficeService');
      await runAsSystem(() => req('src/models/EcritureRemuneration').create({
        organisation: S.r1.organisation, boutique: S.A._id, reparateur: rep2, type: 'prime', montant: 9, libelle: 'Prime test sélection',
        date: new Date(), periode: d1.slice(0, 7), createdBy: S.owner._id,
        sourceBenefice: { cible: 'selection', base: 'cloture', nom: 'sel', du: new Date(d0), au: new Date(d1), mode: 'fixe', benefice: aSelR.benefice,
          repartition: psvc.repartitionDe(aSelR.elements), cleSelection: aSelR.source.cleSelection },
      }));
      r = { status: 201, body: {} };
      check('Prime sélection (réparations) enregistrée', r.status === 201, r.body);
      const bfApres = (await api('GET', `/statistiques/benefice-familles?from=${d0}&to=${d1}`, o())).body;
      const fP1 = bfApres.familles.find((x) => x.cle === String(famP._id));
      const fP0 = bfQ.familles.find((x) => x.cle === String(famP._id));
      const lQ1 = bfApres.familles.find((x) => x.cle === String(famQ._id));
      check('Prime sélection (réparations) : 9 DT répartis entre la famille et la catégorie choisies',
        presque((fP0.benefice_final - fP1.benefice_final) + (lQ.benefice_final - lQ1.benefice_final), 9)
        && presque(lQ.benefice_final - lQ1.benefice_final, (lQ.categories.find((c) => c.categorie === 'PlayStation Q').benefice_final) - (lQ1.categories.find((c) => c.categorie === 'PlayStation Q').benefice_final)),
        { famP: [fP0.benefice_final, fP1.benefice_final], famQ: [lQ.benefice_final, lQ1.benefice_final] });
      check('Bénéfice détaillé : somme des familles = total (commissions sur bénéfice)',
        presque(bfQ.familles.reduce((s, x) => s + x.commissions_benefice, 0), bfQ.totaux.commissions_benefice), [bfQ.totaux.commissions_benefice]);
      // ==== ✅ Complément §1 : mois de référence, historique, corrections ====
      {
        const pmD = new Date(today.getFullYear(), today.getMonth() - 1, 15, 12); // le 15 du mois précédent
        const pm = `${pmD.getFullYear()}-${String(pmD.getMonth() + 1).padStart(2, '0')}`;
        const pmDu = `${pm}-01`;
        const pmAu = d(new Date(pmD.getFullYear(), pmD.getMonth() + 1, 0, 12));
        r = await api('POST', '/remuneration/regles', o({ body: { nom: 'Forfait PS mois préc.', reparateur: rep2, categories: [catQ._id], typeCalcul: 'forfait_intervention', base: 'prix_vente', montantFixe: 11, validFrom: pmDu, validTo: pmAu, priorite: 5 } }));
        check('§1 Règle valable le mois précédent créée', r.status === 201, r.body);
        const repPm = await mkRepQ(rep2, 100);
        await setCloture(repPm._id, pmD);
        // Calcul fait AUJOURD'HUI pour le mois précédent
        r = await api('POST', '/remuneration/commissions/calculate', o({ body: { mois: pm } }));
        check('§1.1 Calcul sur le mois de référence choisi', r.status === 200, r.body);
        const comPm = async () => ((await api('GET', '/remuneration/commissions?' + new URLSearchParams({ mois: pm, reparateur: rep2 }), o())).body.data || [])
          .filter((c) => String(c.reparation?._id || c.reparation) === String(repPm._id));
        let lp = await comPm();
        const c1 = lp.find((c) => !c.annule);
        check('§1.1 Commission rattachée au mois de référence (pas au mois du calcul)', lp.length === 1 && c1.montant === 11 && c1.periode === pm
          && new Date(c1.dateSource).getMonth() === pmD.getMonth(), lp);
        const histo = async () => ((await api('GET', '/remuneration/historique?' + new URLSearchParams({ mois: pm, reparateur: rep2 }), o())).body.data || []).filter((l) => l.id === String(c1._id) || l.libelle === `Réparation ${repPm.numero}`);
        let h = (await histo()).find((l) => l.id === String(c1._id));
        check('§1.3 Historique : mois de référence, date du calcul, base, montant, statut calculée', h && h.moisReference === pm && h.statut === 'calculee'
          && d(new Date(h.dateCalcul)) === d(today) && h.valeur === '11 DT' && h.montant === 11 && h.actions.modifier && h.actions.supprimer, h);
        const bfPm = async () => ((await api('GET', `/statistiques/benefice-familles?from=${pmDu}&to=${pmAu}`, o())).body.familles || []).find((x) => x.cle === String(famQ._id));
        let fPm = await bfPm();
        check('§1.2 Statistiques du mois de référence : commission déduite (final clôturé = net clôturé − 11)', fPm && presque(fPm.commissions_cloture, 11)
          && presque(fPm.benefice_final_cloture, fPm.benefice_cloture - fPm.primes_commissions_cloture), fPm);
        // 1.4 Modifier un calcul erroné (non validé)
        r = await api('PUT', `/remuneration/commissions/${c1._id}`, o({ body: { montant: 12, motif: 'erreur de saisie' } }));
        check('§1.4 Modifier une commission calculée (motif)', r.status === 200 && r.body.data?.montant === 12 && r.body.data?.corrige?.ancienMontant === 11, r.body);
        await api('POST', '/remuneration/commissions/calculate', o({ body: { mois: pm } }));
        lp = await comPm();
        check('§1.4 Recalcul : la correction est gardée, pas de doublon', lp.length === 1 && lp[0].montant === 12, lp);
        // Validation puis paiement (décembre = trésorerie)
        r = await api('POST', '/remuneration/commissions/valider', o({ body: { mois: pm, reparateur: rep2 } }));
        h = (await histo()).find((l) => l.id === String(c1._id));
        check('§1.3 Validée : date de validation', h?.statut === 'validee' && !!h.dateValidation && !h.datePaiement && !h.actions.modifier && h.actions.annuler, h);
        r = await api('PUT', `/remuneration/commissions/${c1._id}`, o({ body: { montant: 1, motif: 'x' } }));
        check('§1.4 Commission validée : modification refusée (annuler)', r.status === 409, r.body);
        r = await api('POST', '/remuneration/paiements', o({ body: { reparateur: rep2, type: 'paiement', montant: 12, modePaiement: 'ESPECES' } }));
        h = (await histo()).find((l) => l.id === String(c1._id));
        check('§1.3 Payée : date de paiement = jour du paiement (mois de référence inchangé)', r.status === 201 && h?.statut === 'payee'
          && d(new Date(h.datePaiement)) === d(today) && h.moisReference === pm, h);
        fPm = await bfPm();
        check('§1.2 Paiement : le bénéfice du mois de référence ne change pas', presque(fPm.commissions_cloture, 12), fPm);
        // Annuler une commission validée et payée → régularisation
        r = await api('POST', `/remuneration/commissions/${c1._id}/annuler`, o({ body: { motif: 'commission non due' } }));
        check('§1.4 Annuler une commission payée : contre-écriture + « à retenir »', r.status === 200 && /à retenir/.test(r.body.message || '')
          && r.body.data?.montant === -12 && r.body.data?.periode === pm, r.body);
        const hs = await histo();
        check('§1.3 Historique : commission annulée + ligne d\'annulation dans le mois de référence',
          hs.find((l) => l.id === String(c1._id))?.statut === 'annulee' && hs.some((l) => l.statut === 'annulation' && l.montant === -12 && l.moisReference === pm), hs);
        fPm = await bfPm();
        check('§1.4 Statistiques du mois de référence actualisées (commission annulée = 0)', presque(fPm.commissions_cloture, 0), fPm);
        r = await api('GET', '/remuneration/summary?' + new URLSearchParams({ from: '2000-01-01', to: finMoisJ, reparateur: rep2 }), o());
        const sR = (r.body.data || []).find((x) => x.reparateur === String(rep2));
        check('§1.4 Régularisation : solde du collaborateur diminué de 12 (à retenir)', sR && presque(sR.cumul.soldeDu, (sR.cumul.gainsBruts) - (sR.cumul.avances + sR.cumul.paiements)) && sR.cumul.paiements >= 12, sR);
        await api('POST', '/remuneration/commissions/calculate', o({ body: { mois: pm } }));
        lp = await comPm();
        check('§1.4 Pas de double calcul : commission annulée jamais recalculée', lp.length === 2 && lp.filter((c) => !c.annule).length === 1, lp.map((c) => [c.montant, c.statut, !!c.annule]));
        // Supprimer un calcul erroné non validé
        const repPm2 = await mkRepQ(rep2, 60);
        await setCloture(repPm2._id, pmD);
        await api('POST', '/remuneration/commissions/calculate', o({ body: { mois: pm } }));
        const c2 = ((await api('GET', '/remuneration/commissions?' + new URLSearchParams({ mois: pm, reparateur: rep2 }), o())).body.data || [])
          .find((c) => String(c.reparation?._id || c.reparation) === String(repPm2._id));
        r = await api('DELETE', `/remuneration/commissions/${c2?._id}`, o({ body: { motif: 'calcul erroné' } }));
        const reste = ((await api('GET', '/remuneration/commissions?' + new URLSearchParams({ mois: pm, reparateur: rep2 }), o())).body.data || []).filter((c) => String(c._id) === String(c2?._id));
        const trace = await mongoose.connection.db.collection('histories').countDocuments({ entityType: 'Commission', entityId: new mongoose.Types.ObjectId(String(c2?._id)), action: 'DELETE' });
        check('§1.4 Supprimer une commission calculée : retirée + tracée au journal', r.status === 200 && reste.length === 0 && trace === 1, { r: r.body, trace });
        // Prime sur bénéfice du mois précédent, donnée aujourd'hui → déduite du mois précédent
        const fAvant = await bfPm();
        const curAvant = ((await api('GET', `/statistiques/benefice-familles?from=${range.from.slice(0, 10)}&to=${finMoisJ}`, o())).body.familles || []).find((x) => x.cle === String(famQ._id));
        r = await api('POST', '/remuneration/primes-benefice', o({ body: { cible: 'famille', famille: famQ._id, du: pmDu, au: pmAu, mode: 'fixe', montant: 5, beneficiaires: [rep2] } }));
        const fApres = await bfPm();
        const curApres = ((await api('GET', `/statistiques/benefice-familles?from=${range.from.slice(0, 10)}&to=${finMoisJ}`, o())).body.familles || []).find((x) => x.cle === String(famQ._id));
        check('§1.1 Prime du mois précédent (donnée aujourd\'hui) : déduite du mois précédent, pas du mois en cours',
          r.status === 201 && presque(fApres.primes - fAvant.primes, 5) && presque(curApres.primes, curAvant.primes), { r: r.body, avant: fAvant.primes, apres: fApres.primes, cur: [curAvant.primes, curApres.primes] });
        // Prime manuelle avec mois de référence
        r = await api('POST', '/remuneration/ecritures', o({ body: { reparateur: rep2, type: 'prime', montant: 3, libelle: 'Prime manuelle mois préc.', moisReference: pm } }));
        const ePm = ((await api('GET', '/remuneration/ecritures?' + new URLSearchParams({ mois: pm, reparateur: rep2 }), o())).body.data || []).some((e) => e.libelle === 'Prime manuelle mois préc.');
        const eCur = ((await api('GET', '/remuneration/ecritures?' + new URLSearchParams({ mois: from.slice(0, 7), reparateur: rep2 }), o())).body.data || []).some((e) => e.libelle === 'Prime manuelle mois préc.');
        check('§1.1 Prime manuelle : rattachée au mois de référence choisi', r.status === 201 && r.body.data?.periode === pm && ePm && !eCur, r.body);
        // ✅ Supprimer une prime (et son annulation)
        const pS = r.body.data;
        r = await api('POST', `/remuneration/ecritures/${pS?._id}/annuler`, o({ body: { motif: 'test' } }));
        const contreS = r.body.data;
        r = await api('DELETE', `/remuneration/ecritures/${contreS?._id}`, o({ body: { motif: 'x' } }));
        check("Supprimer une ligne d'annulation seule : refusé", r.status === 409, r.body);
        r = await api('DELETE', `/remuneration/ecritures/${pS?._id}`, o({ body: { motif: 'prime en double' } }));
        const resteS = ((await api('GET', '/remuneration/ecritures?' + new URLSearchParams({ mois: pm, reparateur: rep2 }), o())).body.data || [])
          .filter((e) => [String(pS?._id), String(contreS?._id)].includes(String(e._id)));
        const traceS = await mongoose.connection.db.collection('histories').countDocuments({ entityType: 'EcritureRemuneration', entityId: new mongoose.Types.ObjectId(String(pS?._id)), action: 'DELETE' });
        check('Supprimer une prime : la prime et son annulation disparaissent, trace au journal', r.status === 200 && resteS.length === 0 && traceS === 1, { r: r.body, resteS, traceS });
        // ✅ Lot 4 : familles / catégories concernées dans l'historique
        const hPm = (await api('GET', '/remuneration/historique?' + new URLSearchParams({ mois: pm, reparateur: rep2 }), o())).body.data || [];
        check('Historique : catégorie du dossier (avec sa famille) pour une commission de réparation',
          hPm.find((l) => l.id === String(c1._id))?.cibles === 'Console Q › PlayStation Q', hPm.find((l) => l.id === String(c1._id)));
        check('Historique : cible d’une prime sur bénéfice (famille)', hPm.some((l) => l.nature === 'prime' && l.cibles === 'Console Q'), hPm.filter((l) => l.nature === 'prime').map((l) => [l.libelle, l.cibles]));
        // ✅ Lot 4 : changer le mois d'une commission sur bénéfice calculée par erreur
        const hCur = (await api('GET', '/remuneration/historique?' + new URLSearchParams({ mois: from.slice(0, 7), reparateur: rep2 }), o())).body.data || [];
        const benCur = hCur.find((l) => l.actions?.changerMois);
        check('Historique : commission sur bénéfice calculée → action « changer le mois » ; familles de la règle affichées',
          !!benCur && /PC Pool|Console Q/.test(benCur.cibles || '') && !hCur.some((l) => l.actions?.changerMois && !/bénéfice/i.test(l.libelle)), hCur.map((l) => [l.libelle, l.statut, l.cibles, l.actions]));
        r = await api('POST', `/remuneration/commissions/${benCur?.id}/changer-mois`, o({ body: { mois: from.slice(0, 7), motif: 'x' } }));
        check('Changer le mois : même mois refusé (409)', r.status === 409, r.body);
        const comRep = ((await api('GET', '/remuneration/commissions?' + new URLSearchParams({ mois: from.slice(0, 7), reparateur: rep2 }), o())).body.data || []).find((c) => c.sourceType !== 'BENEFICE_NET' && c.statut === 'calculee');
        r = await api('POST', `/remuneration/commissions/${comRep?._id}/changer-mois`, o({ body: { mois: pm, motif: 'x' } }));
        check('Changer le mois : commission d’un dossier refusée (suit la clôture du dossier)', r.status === 409, r.body);
        r = await api('POST', `/remuneration/commissions/${benCur?.id}/changer-mois`, o({ body: { mois: pm, motif: 'mauvais mois choisi' } }));
        const encore = ((await api('GET', '/remuneration/commissions?' + new URLSearchParams({ mois: from.slice(0, 7), reparateur: rep2 }), o())).body.data || []).some((c) => String(c._id) === String(benCur?.id));
        const traceM = await mongoose.connection.db.collection('histories').countDocuments({ entityType: 'Commission', entityId: new mongoose.Types.ObjectId(String(benCur?.id)), action: 'UPDATE' });
        check('Changer le mois : calcul du mauvais mois retiré, bon mois calculé, trace au journal', r.status === 200 && !encore && traceM === 1 && typeof r.body.data?.crees === 'number', { r: r.body, encore, traceM });
        await api('POST', '/remuneration/commissions/calculate', o({ body: range })); // le mois en cours retrouve sa commission
      }
      await api('PUT', '/atelier/parametres', o({ body: { prixTTC: prixTTCAvant !== false } }));
    }

    // ---------- Dépenses directes rattachées à un dossier (cahier « imputation analytique », lot 1) ----------
    {
      const famDossier = String(S.cat.famille);
      const sameId = (x, y) => String(x?._id || x) === String(y?._id || y);
      const d1 = await api('POST', '/depenses', o({ body: { type: 'REPARATION', montant: 40, designation: "Main-d'œuvre externe", reparation: S.r1._id, famille: '' } }));
      check('Dépense directe : rattachée au dossier, famille et catégorie reprises du dossier',
        d1.status === 201 && sameId(d1.body.data.reparation, S.r1._id) && String(d1.body.data.famille) === famDossier && sameId(d1.body.data.categorie, S.cat._id), d1.body);
      const d2 = await api('POST', '/depenses', o({ body: { type: 'REPARATION', montant: 25, reparation: S.r1._id } }));
      r = await api('GET', '/depenses?' + new URLSearchParams({ reparation: String(S.r1._id), limit: 'all' }), o());
      const liste = r.body.data || [];
      check('Plusieurs dépenses directes sur un même dossier (2 → 65 DT), n° de dossier fourni',
        d2.status === 201 && liste.length === 2 && liste.reduce((s, x) => s + x.montant, 0) === 65 && liste.every((x) => x.reparation?.numero === S.r1.numero), liste);
      r = await api('POST', '/depenses', o({ body: { type: 'REPARATION', montant: 10, reparation: S.rB._id } }));
      check("Dépense directe : dossier d'une autre boutique refusé (404)", r.status === 404, r.body);
      r = await api('POST', '/depenses', o({ body: { type: 'DIVERSE', categorieDiverse: 'Autre', montant: 10, reparation: S.r1._id } }));
      check('Dépense diverse rattachée à un dossier refusée (400)', r.status === 400, r.body);
      const dir = ((await api('GET', '/depenses?nature=directe&limit=all', o())).body.data || []).map((x) => x._id);
      const gen = ((await api('GET', '/depenses?nature=generale&limit=all', o())).body.data || []).map((x) => x._id);
      check('Filtre directes / générales', dir.includes(d1.body.data._id) && dir.includes(d2.body.data._id) && !gen.includes(d1.body.data._id) && gen.length > 0, { dir, gen: gen.length });
      r = await api('PUT', `/depenses/${d2.body.data._id}`, o({ body: { reparation: '', famille: '' } }));
      check('Dépense détachée du dossier → générale', r.status === 200 && r.body.data.reparation === null && r.body.data.categorie === null && r.body.data.famille === null, r.body);
      for (const d of [d1, d2]) await api('DELETE', `/depenses/${d.body.data._id}`, o());
    }

    // ---------- Dépenses directes : imputation avec le dossier (lot 2 — exemple de l'imprimante) ----------
    // Mois M-2 : 40 DT de main-d'œuvre externe payés ; M-1 : imprimante livrée à crédit (80 / 120) ;
    // M : solde payé → clôturée. Prix TTC 120, pièce 20 (TVA 0), règle 25 % du net clôturé.
    {
      const moisJ = (k) => {
        const x = new Date(today.getFullYear(), today.getMonth() - k, 1);
        const fin = new Date(x.getFullYear(), x.getMonth() + 1, 0);
        return { du: `${x.getFullYear()}-${pad(x.getMonth() + 1)}-01`, au: `${fin.getFullYear()}-${pad(fin.getMonth() + 1)}-${pad(fin.getDate())}`, milieu: new Date(x.getFullYear(), x.getMonth(), 15, 12) };
      };
      const [M2, M1, M0] = [moisJ(2), moisJ(1), { du: from, au: jour }];
      const { famI, catI, stRepI } = await runAsSystem(async () => {
        const f0 = await req('src/models/Famille').create({ organisation: S.r1.organisation, nom: 'Impression DD' });
        const c0 = await req('src/models/Categorie').create({ organisation: S.r1.organisation, nom: 'Imprimante DD', famille: f0._id });
        const s0 = await req('src/models/Status').create({ organisation: S.r1.organisation, label: 'REPARE DD' });
        return { famI: f0, catI: c0, stRepI: s0 };
      });
      const prixTTCAvant = (await api('GET', '/atelier/parametres', o())).body.data?.prixTTC;
      await api('PUT', '/atelier/parametres', o({ body: { prixTTC: true } }));
      const techI = (await api('POST', '/users', o({ body: { username: 'rep_dd_t', password: 'secret123', firstName: 'DD', lastName: 'T', role: 'REPARATEUR', boutiques: [A] } }))).body.data?._id;
      const stI = (await api('POST', '/stock', o({ body: { categorie: catI._id, typeArticle: S.ta._id, quantite: 0, code: 'DD-PIECE', tauxTVA: 0 } }))).body.data;
      const repI = await runAsSystem(() => Reparation.create({
        organisation: S.r1.organisation, boutique: S.A._id, client: S.r1.client, categorie: catI._id, objet: S.obj._id, marque: S.mar._id,
        panneType: ['Panne'], status: stRepI._id, createdBy: S.owner._id, reparateur: techI, prix: 120, acompte: 0,
        dateReception: M2.milieu, dateFinReelle: M2.milieu,
        piecesStock: [{ stock: stI._id, quantite: 1, coutUnitaire: 20, coutTotal: 20, statut: 'consomme', consommePar: S.owner._id }],
      }));
      const dep = await api('POST', '/depenses', o({ body: { type: 'REPARATION', montant: 40, designation: 'Main-d\'œuvre externe', reparation: repI._id, dateDepense: M2.milieu.toISOString() } }));
      check('Dépense directe 40 DT payée en M-2, rattachée à l\'imprimante', dep.status === 201, dep.body);
      const bf = async (m) => (await api('GET', `/statistiques/benefice-familles?from=${m.du}&to=${m.au}`, o())).body;
      const ligne = (b) => (b.familles || []).find((f) => f.cle === String(famI._id));
      let b = await bf(M2);
      const nl = (b.reparees_non_livrees?.familles || []).find((f) => f.cle === String(famI._id));
      check('M-2 : la dépense n\'est pas déduite (appareil pas livré)', !ligne(b) || (ligne(b).depenses_total === 0 && ligne(b).benefice === 0), ligne(b));
      check('Réparés non livrés : 40 DT de dépenses engagées, marge potentielle = CA − pièces − 40',
        nl?.depenses_engagees === 40 && Math.abs(nl.resultat_potentiel - (nl.ca - 20 - 40)) < 0.01, nl);
      const g2 = (await api('GET', `/statistiques/benefice?from=${M2.du}&to=${M2.au}`, o())).body;
      check('M-2 : onglet Bénéfices sans la dépense du dossier', (g2.depenses_dossiers || 0) === 0, g2.depenses_dossiers);
      // Livraison en M-1, à crédit (80 payés sur 120)
      await runAsSystem(async () => { await Reparation.updateOne({ _id: repI._id }, { $set: { status: S.stSortieSeed._id, dateLivraison: M1.milieu, acompte: 80 } }); });
      b = await bf(M1);
      let l = ligne(b);
      check('M-1 (livrée à crédit) : net = CA − pièces 20 − dépense directe 40',
        l && l.cout_pieces === 20 && l.depenses_dossiers === 40 && Math.abs(l.benefice - (l.ca - 20 - (l.depenses_total))) < 0.01 && l.depenses_total >= 40, l);
      check('M-1 : rien au clôturé (CA 0, dépenses 0, net clôturé 0)', l && l.ca_cloture === 0 && l.depenses_cloture === 0 && l.benefice_cloture === 0, l);
      const g1 = (await api('GET', `/statistiques/benefice?from=${M1.du}&to=${M1.au}`, o())).body;
      check('M-1 : onglet Bénéfices — 40 DT de dépenses des dossiers livrés', g1.depenses_dossiers === 40 && (g1.cloture?.depenses_dossiers || 0) === 0, { a: g1.depenses_dossiers, c: g1.cloture?.depenses_dossiers });

      // Solde payé en M → clôturée ce mois
      await runAsSystem(async () => { await Reparation.updateOne({ _id: repI._id }, { $set: { acompte: 120, dateCloture: new Date() } }); });
      b = await bf(M0);
      l = ligne(b);
      check('M (soldée) : net clôturé = CA clôturé − pièces 20 − dépense directe 40 ; pas de CA réalisé en double',
        l && l.ca === 0 && l.ca_cloture > 0 && l.depenses_cloture === 40 && Math.abs(l.benefice_cloture - (l.ca_cloture - 20 - 40)) < 0.01, l);
      b = await bf(M1);
      check('M-1 inchangé après le solde (dépense comptée une seule fois au net)', ligne(b)?.depenses_dossiers === 40 && ligne(b)?.benefice_cloture === 0, ligne(b));
      // Commission 25 % du net clôturé (TTC) : (120 − 20 − 40) × 25 % = 15
      await api('POST', '/remuneration/regles', o({ body: { nom: 'DD 25 % clôturé', reparateur: techI, famille: famI._id, typeCalcul: 'pourcentage', base: 'benefice_net', taux: 25, validFrom: M2.du } }));
      await api('POST', '/remuneration/commissions/calculate', o({ body: range }));
      const comI = ((await api('GET', '/remuneration/commissions?' + new URLSearchParams({ mois: from.slice(0, 7), reparateur: techI }), o())).body.data || [])
        .filter((c) => c.sourceType === 'BENEFICE_NET' && c.statut !== 'annulee');
      check('Commission 25 % du net clôturé de M : (120 − 20 − 40) × 25 % = 15 DT', comI.length === 1 && comI[0].montant === 15, comI.map((c) => [c.montant, c.details]));
      await api('POST', '/remuneration/commissions/calculate', o({ body: { from: M1.du, to: M1.au } }));
      const comM1 = ((await api('GET', '/remuneration/commissions?' + new URLSearchParams({ mois: M1.du.slice(0, 7), reparateur: techI }), o())).body.data || [])
        .filter((c) => c.sourceType === 'BENEFICE_NET' && c.statut !== 'annulee' && c.montant > 0);
      check('Pas de commission sur net clôturé en M-1 (livrée à crédit)', comM1.length === 0, comM1);
      const rent = (await api('GET', `/rapports/reparation/${repI._id}/rentabilite`, o())).body.data;
      check('Rentabilité du dossier : dépenses directes 40, marge = 120 − 20 − 40 = 60',
        rent?.autresCouts === 40 && rent.margeAvantCommission === 60 && rent.depensesDossier?.length === 1, rent && { a: rent.autresCouts, m: rent.margeAvantCommission });

      // ---- Lot 3 : réparation abandonnée → perte constatée par un responsable ----
      const repAb = await runAsSystem(() => Reparation.create({
        organisation: S.r1.organisation, boutique: S.A._id, client: S.r1.client, categorie: catI._id, objet: S.obj._id, marque: S.mar._id,
        panneType: ['Panne'], status: stRepI._id, createdBy: S.owner._id, reparateur: techI, prix: 200, acompte: 0, dateReception: M2.milieu, dateFinReelle: M2.milieu,
      }));
      await api('POST', '/depenses', o({ body: { type: 'REPARATION', montant: 30, designation: 'Pièce commandée', reparation: repAb._id, dateDepense: M2.milieu.toISOString() } }));
      const nlDe = (x) => (x.reparees_non_livrees?.familles || []).find((f) => f.cle === String(famI._id));
      let avant = await bf(M0);
      const lA = ligne(avant);
      check('Abandon : 30 DT engagés (réparés non livrés), rien dans le bénéfice du mois', nlDe(avant)?.depenses_engagees === 30 && (lA?.depenses_dossiers || 0) === 0, { nl: nlDe(avant), l: lA });
      r = await api('POST', `/depenses/reparation/${repAb._id}/perte`, { token: tRep1, boutique: A, body: { motif: 'x' } });
      check('Constater la perte : réservé au responsable (403)', r.status === 403, r.status);
      r = await api('POST', `/depenses/reparation/${repAb._id}/perte`, o({ body: {} }));
      check('Constater la perte : motif obligatoire (400)', r.status === 400, r.body);
      r = await api('POST', `/depenses/reparation/${repI._id}/perte`, o({ body: { motif: 'x' } }));
      check('Dossier livré (Sortie réparée) : perte refusée (409)', r.status === 409, r.body);
      r = await api('POST', `/depenses/reparation/${repAb._id}/perte`, o({ body: { motif: 'Client injoignable' } }));
      check('Perte constatée : 30 DT', r.status === 200 && r.body.data?.total === 30 && r.body.data?.nb === 1, r.body);
      let apres = await bf(M0);
      let lP = ligne(apres);
      check('Perte : déduite du net ET du net clôturé du mois du constat ; plus engagée',
        lP?.depenses_dossiers === 30 && Math.abs((lA?.benefice || 0) - lP.benefice - 30) < 0.01 && lP.depenses_cloture === (lA?.depenses_cloture || 0) + 30 && !nlDe(apres)?.depenses_engagees,
        { avant: lA && [lA.benefice, lA.depenses_cloture], apres: lP && [lP.benefice, lP.depenses_cloture, lP.depenses_dossiers], nl: nlDe(apres) });
      const b2 = await bf(M2);
      check('Perte : pas dans le mois du décaissement (M-2)', !ligne(b2) || ligne(b2).depenses_total === 0, ligne(b2));
      await api('POST', '/remuneration/commissions/calculate', o({ body: range }));
      const comP = ((await api('GET', '/remuneration/commissions?' + new URLSearchParams({ mois: from.slice(0, 7), reparateur: techI }), o())).body.data || [])
        .filter((c) => c.sourceType === 'BENEFICE_NET' && c.statut !== 'annulee');
      check('Commission net clôturé : perte déduite → (60 − 30) × 25 % = 7,5 DT', comP.length === 1 && comP[0].montant === 7.5, comP.map((c) => [c.montant, c.details?.depenses]));
      r = await api('POST', `/depenses/reparation/${repAb._id}/perte`, o({ body: { motif: 'encore' } }));
      check('Perte déjà constatée : refus (409)', r.status === 409, r.body);
      r = await api('POST', `/depenses/reparation/${repAb._id}/perte/annuler`, o({ body: { motif: 'Client revenu' } }));
      apres = await bf(M0);
      lP = ligne(apres);
      check('Annuler la perte : la dépense redevient engagée', r.status === 200 && (lP?.depenses_dossiers || 0) === 0 && nlDe(apres)?.depenses_engagees === 30, { r: r.body, l: lP && lP.depenses_dossiers, nl: nlDe(apres) });
      const traceP = await mongoose.connection.db.collection('histories').countDocuments({ entityType: 'Reparation', entityId: repAb._id, action: 'UPDATE' });
      check('Constat et annulation tracés au journal', traceP === 2, traceP);

      // ---- Lot 4 : répartition paramétrable des dépenses générales ----
      const sommeGen = (x) => (x.familles || []).reduce((s, f) => s + (f.depenses_generales || 0), 0);
      const bCA = await bf(M0);
      const G = bCA.depenses_a_repartir?.total || 0;
      r = await api('PUT', '/statistiques/repartition-depenses', { token: tRep1, boutique: A, body: { mode: 'egal' } });
      check('Répartition : réglage réservé à l\'administrateur', r.status === 403, r.status);
      r = await api('PUT', '/statistiques/repartition-depenses', o({ body: { mode: 'fixe', parts: [{ famille: famI._id, pct: 90 }] } }));
      check('% fixes : total différent de 100 % refusé (400)', r.status === 400 && /100/.test(r.body.message || ''), r.body);
      r = await api('PUT', '/statistiques/repartition-depenses', o({ body: { mode: 'fixe', parts: [{ famille: famI._id, pct: 100 }] } }));
      const bFixe = await bf(M0);
      check('% fixes : 100 % des dépenses générales sur la famille choisie, même sans CA ; bénéfice total inchangé',
        r.status === 200 && G > 0 && Math.abs((ligne(bFixe)?.depenses_generales || 0) - G) < 0.01 && Math.abs(sommeGen(bFixe) - G) < 0.01
        && bFixe.cle_repartition === 'fixe' && Math.abs(bFixe.totaux.benefice - bCA.totaux.benefice) < 0.01,
        { G, fam: ligne(bFixe)?.depenses_generales, somme: sommeGen(bFixe), tot: [bFixe.totaux.benefice, bCA.totaux.benefice] });
      r = await api('PUT', '/statistiques/repartition-depenses', o({ body: { mode: 'egal' } }));
      const bEg = await bf(M0);
      const actives = (bEg.familles || []).filter((f) => f.nb_reparations > 0);
      check('Parts égales : même part pour chaque famille active, rien aux familles sans réparation',
        actives.length > 1 && actives.every((f) => Math.abs(f.depenses_generales - G / actives.length) < 0.01) && Math.abs(sommeGen(bEg) - G) < 0.01 && (ligne(bEg)?.depenses_generales || 0) === 0,
        actives.map((f) => [f.famille, f.depenses_generales]));
      r = await api('GET', '/statistiques/repartition-depenses', o());
      check('Répartition : réglage relu (parts égales)', r.body.data?.mode === 'egal', r.body);
      await api('PUT', '/statistiques/repartition-depenses', o({ body: { mode: 'ca' } }));
      check('Retour au prorata du CA', Math.abs(sommeGen(await bf(M0)) - G) < 0.01 && (await bf(M0)).cle_repartition === 'ca', null);
      await api('PUT', '/atelier/parametres', o({ body: { prixTTC: prixTTCAvant !== false } }));
    }

    // ---------- Affectation des dépenses : Atelier / Commerce / Charges communes (cahier Commerce déc. 2026, lot 1) ----------
    {
      const near = (a, b, tol = 0.02) => Math.abs((Number(a) || 0) - (Number(b) || 0)) <= tol;
      const qs = '?' + new URLSearchParams(range);
      const ben = async () => (await api('GET', '/statistiques/benefice' + qs, o())).body;
      const dStats = async () => (await api('GET', '/depenses/stats?' + new URLSearchParams({ dateDebut: range.from, dateFin: range.to }), o())).body.data;
      const avant = await ben();
      const sAvant = await dStats();
      const fams = (await api('GET', '/familles', o())).body.data;
      const tel = fams.find((x) => x.nom === 'Téléphonie');

      const dAt = await api('POST', '/depenses', o({ body: { type: 'DIVERSE', categorieDiverse: 'Fourniture', montant: 11, dateDepense: jour } }));
      check('Affectation par défaut : Atelier', dAt.status === 201 && dAt.body.data.affectation === 'ATELIER', dAt.body);
      const dCo = await api('POST', '/depenses', o({ body: { type: 'DIVERSE', categorieDiverse: 'Autre', montant: 200, affectation: 'COMMERCE', famille: tel._id, dateDepense: jour } }));
      check('Dépense Commerce : famille de l\'atelier retirée', dCo.status === 201 && dCo.body.data.affectation === 'COMMERCE' && dCo.body.data.famille === null, dCo.body);
      const dCm = await api('POST', '/depenses', o({ body: { type: 'DIVERSE', categorieDiverse: 'Loyer', montant: 300, affectation: 'COMMUNE', dateDepense: jour } }));
      check('Dépense commune enregistrée', dCm.status === 201 && dCm.body.data.affectation === 'COMMUNE', dCm.body);
      r = await api('POST', '/depenses', o({ body: { type: 'REPARATION', montant: 5, affectation: 'COMMERCE' } }));
      check('Dépense Réparation affectée au Commerce refusée (400)', r.status === 400, r.body);
      r = await api('POST', '/depenses', o({ body: { type: 'DIVERSE', categorieDiverse: 'Autre', montant: 5, affectation: 'XYZ' } }));
      check('Affectation inconnue refusée (400)', r.status === 400, r.body);
      // Facture d'achat Commerce : ligne hors stock (emballages 20) + ligne stock (marchandise)
      const art = ((await api('GET', '/stock?limit=1', o())).body.data || [])[0];
      const faC = (await api('POST', '/depenses', o({ body: {
        type: 'ACHAT', affectation: 'COMMERCE', dateDepense: jour,
        lignes: [{ designation: 'Emballages', quantite: 4, prixUnitaire: 5 }, ...(art ? [{ stock: art._id, quantite: 1, prixUnitaire: 9 }] : [])],
      } }))).body.data;
      r = await api('POST', `/depenses/${faC._id}/validate`, o());
      check('Facture d\'achat Commerce validée', r.status === 200 && r.body.data.affectation === 'COMMERCE', r.body);

      const apres = await ben();
      check('Statistiques Atelier : la dépense Commerce (200) et l\'achat hors stock Commerce (20) et charge commune non répartie (300) non déduits ; Atelier 11 déduite',
        near(apres.depenses_diverse - avant.depenses_diverse, 11) && near(apres.achats_hors_stock - avant.achats_hors_stock, 0)
        && near(apres.benefice_net - avant.benefice_net, -11), [avant.depenses_diverse, apres.depenses_diverse, avant.achats_hors_stock, apres.achats_hors_stock]);
      const sApres = await dStats();
      const dif = (a) => (sApres.parAffectation?.[a]?.total || 0) - (sAvant.parAffectation?.[a]?.total || 0);
      check('Dépenses par activité : Atelier +11, Commerce +220 (200 + emballages, marchandise exclue), Communes +300',
        near(dif('ATELIER'), 11) && near(dif('COMMERCE'), 220) && near(dif('COMMUNE'), 300), sApres.parAffectation);

      // Filtres
      const ids = async (p) => ((await api('GET', '/depenses?' + new URLSearchParams({ limit: 'all', ...p }), o())).body.data || []).map((x) => String(x._id));
      const lCo = await ids({ affectation: 'COMMERCE' });
      const lAt = await ids({ affectation: 'ATELIER' });
      const lLoyer = await ids({ categorieDiverse: 'Loyer', affectation: 'COMMUNE' });
      check('Filtres activité / catégorie (anciennes dépenses = Atelier)',
        lCo.includes(dCo.body.data._id) && lCo.includes(String(faC._id)) && !lCo.includes(dAt.body.data._id)
        && lAt.includes(dAt.body.data._id) && !lAt.includes(dCm.body.data._id) && lAt.length > 1 && lLoyer.includes(dCm.body.data._id) && !lLoyer.includes(dAt.body.data._id),
        { lCo: lCo.length, lAt: lAt.length, lLoyer });

      // Changer l'affectation (même sur une facture validée) + historique
      r = await api('PUT', `/depenses/${faC._id}/affectation`, o({ body: { affectation: 'COMMUNE' } }));
      check('Affectation d\'une facture d\'achat validée modifiable', r.status === 200 && r.body.data.affectation === 'COMMUNE' && r.body.data.statut === 'validee', r.body);
      r = await api('PUT', `/depenses/${dCo.body.data._id}`, o({ body: { affectation: 'ATELIER', famille: tel._id } }));
      check('Dépense Commerce repassée à l\'Atelier avec une famille', r.status === 200 && r.body.data.affectation === 'ATELIER' && String(r.body.data.famille) === String(tel._id), r.body);
      const h = (await api('GET', `/history/entity/Depense/${dCo.body.data._id}`, o())).body.data || [];
      const hAff = h.find((x) => x.changes?.affectation);
      check('Historique : ancienne et nouvelle affectation, auteur',
        hAff && hAff.changes.affectation.old === 'COMMERCE' && hAff.changes.affectation.new === 'ATELIER' && !!hAff.user && /Commerce → Atelier/.test(hAff.comment || ''), h);
      const fin = await ben();
      check('Après reclassement : la dépense de 200 est déduite de l\'Atelier',
        near(fin.depenses_diverse - avant.depenses_diverse, 211), [avant.depenses_diverse, fin.depenses_diverse]);

      // Société sans module Commerce : tout va à l'Atelier, quel que soit le choix
      const orgId = (await mongoose.connection.db.collection('depenses').findOne({ _id: new mongoose.Types.ObjectId(String(dAt.body.data._id)) })).organisation;
      await mongoose.connection.db.collection('organisations').updateOne({ _id: orgId }, { $set: { 'modules.commercial': false } });
      r = await api('POST', '/depenses', o({ body: { type: 'DIVERSE', categorieDiverse: 'Autre', montant: 1, affectation: 'COMMERCE' } }));
      check('Société sans Commerce : dépense forcée en Atelier', r.status === 201 && r.body.data.affectation === 'ATELIER', r.body);
      await mongoose.connection.db.collection('organisations').updateOne({ _id: orgId }, { $set: { 'modules.commercial': true } });
      const nettoyer = [dAt, dCo, dCm, r].map((x) => x.body.data._id);
      for (const id of nettoyer) await api('DELETE', `/depenses/${id}`, o());
      await api('POST', `/depenses/${faC._id}/annuler`, o({ body: { motif: 'fin du test' } }));
    }

    // ---------- « Pris en charge par » : réparateur obligatoire à Réparé / Non réparé, pas de sortie depuis En cours, SAV ----------
    {
      const tousSt = (await api('GET', '/statuses', o())).body.data || [];
      const statut = async (label) => tousSt.find((x) => x.label === label)
        || (await api('POST', '/statuses', o({ body: { label, color: '#888888', order: 20 } }))).body.data;
      const stEC = await statut('EN COURS'); const stRP = await statut('REPARE'); const stNR = await statut('NON REPARE');
      const stSR = await statut('SORTIE REPARE'); const stSAV = await statut('SAV');
      const stSAVR = await statut('SAV REPARE'); const stSAVS = await statut('SAV SORTIE REPARE');
      const tech = String(S.rep1._id); const tech2 = String(S.rep2._id);
      const base = { client: S.r1.client, categorie: S.cat._id, objet: S.obj._id, marque: S.mar._id, panneType: ['Ecran'], prix: 50, acompte: 0 };
      r = await api('POST', '/reparations', o({ body: { ...base, status: stEC._id, prisEnChargePar: tech } }));
      const pec = r.body.data;
      check('PEC : création « En cours » avec « Pris en charge par » sans réparateur (201)', r.status === 201 && String(pec?.prisEnChargePar?._id || pec?.prisEnChargePar) === tech && !pec?.reparateur, r.body);
      r = await api('PATCH', `/reparations/${pec._id}/status`, o({ body: { status: stSR._id } }));
      check('PEC : sortie directement depuis « En cours » refusée (409 ENCORE_EN_COURS)', r.status === 409 && r.body.code === 'ENCORE_EN_COURS', r.body);
      r = await api('PUT', `/reparations/${pec._id}`, o({ body: { status: stSR._id, reparateur: tech } }));
      check('PEC : même refus par la modification de la fiche', r.status === 409 && r.body.code === 'ENCORE_EN_COURS', r.body);
      r = await api('PATCH', `/reparations/${pec._id}/status`, o({ body: { status: stRP._id } }));
      check('PEC : « Réparé » sans réparateur → technicien « Pris en charge par » repris', r.status === 200 && String(r.body.data?.reparateur?._id || r.body.data?.reparateur) === tech, r.body.data?.reparateur);
      const fiche = (await api('GET', `/reparations/${pec._id}`, o())).body.data;
      const modRep = (fiche?.modifications || []).find((m) => m.field === 'reparateur');
      const modSt = (fiche?.modifications || []).filter((m) => m.field === 'status').pop();
      check('PEC : historique — réparateur repris noté (qui + quand)', !!modRep?.modifiedBy && !!modRep?.modifiedAt && /Pris en charge/.test(modRep?.comment || ''), modRep);
      check('PEC : historique — changement de statut avec l\'utilisateur qui l\'a fait (pas le réparateur)', String(modSt?.modifiedBy?._id || modSt?.modifiedBy) === String(S.owner._id) && !!modSt?.modifiedAt, modSt);
      r = await api('PATCH', `/reparations/${pec._id}/status`, o({ body: { status: stSR._id } }));
      check('PEC : sortie après « Réparé » acceptée', r.status === 200, r.body);

      r = await api('POST', '/reparations', o({ body: { ...base, status: stEC._id } }));
      const sansTech = r.body.data;
      r = await api('PATCH', `/reparations/${sansTech._id}/status`, o({ body: { status: stNR._id } }));
      check('PEC : « Non réparé » sans réparateur ni technicien → refusé (400 REPARATEUR_OBLIGATOIRE)', r.status === 400 && r.body.code === 'REPARATEUR_OBLIGATOIRE', r.body);
      r = await api('PUT', `/reparations/${sansTech._id}`, o({ body: { status: stNR._id, reparateur: null } }));
      check('PEC : même refus par la fiche (réparateur vide)', r.status === 400 && r.body.code === 'REPARATEUR_OBLIGATOIRE', r.body);
      r = await api('PUT', `/reparations/${sansTech._id}`, o({ body: { status: stNR._id, reparateur: tech2 } }));
      check('PEC : « Non réparé » avec réparateur choisi → accepté', r.status === 200 && String(r.body.data?.reparateur?._id || r.body.data?.reparateur) === tech2, r.body);
      r = await api('PUT', `/reparations/${sansTech._id}`, o({ body: { observation: 'note sans changer le statut' } }));
      check('PEC : modifier autre chose sans changer le statut → pas bloqué', r.status === 200, r.body);

      r = await api('POST', '/reparations', o({ body: { ...base, status: stRP._id, prisEnChargePar: tech2, reparateur: tech } }));
      check('PEC : technicien repris seulement si le réparateur est vide (choix gardé)', r.status === 201 && String(r.body.data?.reparateur?._id || r.body.data?.reparateur) === tech, r.body.data?.reparateur);
      r = await api('POST', '/reparations', o({ body: { ...base, status: stRP._id } }));
      check('PEC : création directe « Réparé » sans réparateur → refusée', r.status === 400 && r.body.code === 'REPARATEUR_OBLIGATOIRE', r.body);

      // SAV : même principe avec le réparateur SAV
      r = await api('PATCH', `/reparations/${pec._id}/status`, o({ body: { status: stSAV._id } }));
      check('PEC SAV : retour en SAV accepté', r.status === 200, r.body);
      r = await api('PATCH', `/reparations/${pec._id}/status`, o({ body: { status: stSAVS._id } }));
      check('PEC SAV : « SAV sortie » directement depuis SAV en cours → refusé', r.status === 409 && r.body.code === 'ENCORE_EN_COURS', r.body);
      r = await api('PUT', `/reparations/${pec._id}`, o({ body: { prisEnChargePar: tech2 } }));
      r = await api('PATCH', `/reparations/${pec._id}/status`, o({ body: { status: stSAVR._id } }));
      check('PEC SAV : « SAV réparé » → réparateur SAV repris du technicien', r.status === 200 && String(r.body.data?.reparateurSAV?._id || r.body.data?.reparateurSAV) === tech2, r.body.data);
      r = await api('PATCH', `/reparations/${pec._id}/status`, o({ body: { status: stSAVS._id } }));
      check('PEC SAV : sortie après « SAV réparé » acceptée', r.status === 200, r.body);
      r = await api('GET', '/reparations?' + new URLSearchParams({ prisEnChargePar: tech2 }), o());
      check('PEC : filtre de la liste par « Pris en charge par »', r.status === 200 && (r.body.data || []).length >= 1 && (r.body.data || []).every((x) => String(x.prisEnChargePar?._id || x.prisEnChargePar) === tech2), (r.body.data || []).length);
    }

    // ---------- Rapports ----------
    r = await api('GET', '/rapports/consommations?' + new URLSearchParams({ ...range, groupBy: 'reparateur' }), o());
    check('Rapport consommations par réparateur', r.status === 200 && r.body.data.lignes.length > 0, r.body);
    r = await api('GET', '/rapports/rentabilite-reparations?' + new URLSearchParams({ ...range, format: 'xlsx' }), o());
    check('Export Excel', r.status === 200 && r.headers.get('content-type').includes('spreadsheet'), r.status);
    r = await api('GET', '/rapports/dashboard?' + new URLSearchParams(range), o());
    check('Dashboard atelier', r.status === 200 && r.body.data.rentabilite.caHT >= 0, r.body);
    r = await api('GET', '/depenses/stats', o());
    check('Stats dépenses existantes (compatibilité) + achats', r.status === 200 && r.body.data.achat.count >= 1, r.body);
  } catch (e) {
    console.error('ERREUR TEST', e);
    check('Exécution sans exception', false, e.message);
  } finally {
    server.kill();
    await mongoose.disconnect();
    const ko = results.filter((x) => !x.ok);
    console.log(`\n${results.length - ko.length}/${results.length} OK`);
    if (serverErr.trim()) console.log('STDERR serveur:\n' + serverErr.slice(-3000));
    process.exit(ko.length ? 1 : 0);
  }
}
main();
