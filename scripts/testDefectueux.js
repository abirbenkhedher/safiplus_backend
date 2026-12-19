/* Test E2E — articles défectueux (retour client, échange, garantie fournisseur, pertes). Base ISOLÉE.
 * TEST_MONGODB_URI="mongodb://127.0.0.1:27999/safiteck_test_defectueux?replicaSet=rs0" node scripts/testDefectueux.js
 */
const path = require('path');
const { spawn } = require('child_process');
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
const PORT = 5993;
const BASE = `http://127.0.0.1:${PORT}/api`;
const results = [];
const check = (name, cond, info) => {
  results.push({ name, ok: !!cond });
  console.log(`${cond ? '✅' : '❌'} ${name}${cond ? '' : ' → ' + JSON.stringify(info)}`);
};
let cle = 0;
const api = async (method, url, { token, boutique, body } = {}) => {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (boutique) headers['X-Boutique-Id'] = String(boutique);
  if (method === 'POST') headers['Idempotency-Key'] = `k-${Date.now()}-${++cle}`;
  const r = await fetch(BASE + url, { method, headers, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, body: (r.headers.get('content-type') || '').includes('json') ? await r.json() : null };
};
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const near = (a, b, tol = 0.0015) => Math.abs((Number(a) || 0) - (Number(b) || 0)) <= tol;

async function initReplicaSet() {
  const c = await mongoose.createConnection(`mongodb://${RS_HOST}/admin?directConnection=true`).asPromise();
  try { await c.db.admin().command({ replSetInitiate: { _id: 'rs0', members: [{ _id: 0, host: RS_HOST }] } }); } catch (e) { if (!/already initialized/.test(e.message)) throw e; }
  for (let i = 0; i < 60; i++) {
    if ((await c.db.admin().command({ hello: 1 })).isWritablePrimary) break;
    await wait(500);
  }
  await c.close();
}

async function seed() {
  await mongoose.connect(URI);
  await mongoose.connection.dropDatabase();
  const M = (n) => req(`src/models/${n}`);
  const [Organisation, Boutique, User, TypeArticle, Client, Fournisseur] = ['Organisation', 'Boutique', 'User', 'TypeArticle', 'Client', 'Fournisseur'].map(M);
  return runAsSystem(async () => {
    const org = await Organisation.create({ nom: 'Org D' });
    const A = await Boutique.create({ organisation: org._id, nom: 'Boutique D', code: 'TDA' });
    const B = await Boutique.create({ organisation: org._id, nom: 'Boutique E', code: 'TDB' });
    const mk = (u) => User.create({ password: 'secret123', firstName: u.username, lastName: 'T', ...u });
    await mk({ username: 'owner_d', role: 'ADMIN', isOwner: true, organisation: org._id });
    await mk({ username: 'caisse_d', role: 'COMMERCIAL', organisation: org._id, boutiques: [A._id], permissions: ['comptoir'] });
    // ✅ Transferts : employé d'une seule boutique / employé des deux boutiques
    await mk({ username: 'stock_d', role: 'COMMERCIAL', organisation: org._id, boutiques: [A._id], permissions: ['stock'] });
    await mk({ username: 'stock_de', role: 'COMMERCIAL', organisation: org._id, boutiques: [A._id, B._id], permissions: ['stock'] });
    const ta = await TypeArticle.create({ organisation: org._id, nom: 'Câble' });
    const cli = await Client.create({ organisation: org._id, boutique: A._id, nom: 'Client Nommé', phone: '20000077' });
    const four = await Fournisseur.create({ organisation: org._id, nom: 'Fournisseur Garantie' });
    return { A, B, ta, cli, four };
  });
}

async function main() {
  await initReplicaSet();
  const S = await seed();
  const server = spawn(process.execPath, ['server.js'], {
    cwd: BACK, env: { ...process.env, MONGODB_URI: URI, PORT: String(PORT), NODE_ENV: 'test' }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = '';
  server.stderr.on('data', (d) => { logs += d; });
  server.stdout.on('data', (d) => { logs += d; });
  try {
    for (let i = 0; i < 60; i++) { try { await fetch(BASE + '/auth/login', { method: 'POST' }); break; } catch { await wait(500); } }
    const login = async (u) => {
      const b = (await api('POST', '/auth/login', { body: { username: u, password: 'secret123' } })).body;
      return b.accessToken || b.token || b.data?.accessToken;
    };
    const T = await login('owner_d');
    const TC = await login('caisse_d');
    const o = (extra = {}) => ({ token: T, boutique: S.A._id, ...extra });
    const oc = (extra = {}) => ({ token: TC, boutique: S.A._id, ...extra });
    const qte = async (id) => (await api('GET', `/stock?search=${encodeURIComponent(id)}`, o())).body.data?.[0]?.quantite;
    const defs = async (statut = 'en_cours') => (await api('GET', `/stock/defectueux?statut=${statut}`, o())).body.data || [];

    // ---------- Raccourcis de la fenêtre Retour / Échange (Paramètres) ----------
    let rc = (await api('GET', '/ventes/parametres', o())).body.data?.raccourcis?.retour;
    check('Raccourcis Retour / Échange par défaut (Alt+B, Alt+D, F2…)', rc?.bon === 'Alt+B' && rc?.defectueux === 'Alt+D' && rc?.valider === 'F2' && rc?.articleDonne === 'F4', rc);
    let x = await api('PUT', '/atelier/parametres', o({ body: { raccourcis: { retour: { articleDonne: 'F8', bon: 'Alt+K' } } } }));
    rc = (await api('GET', '/ventes/parametres', o())).body.data?.raccourcis?.retour;
    check('Raccourcis Retour / Échange modifiables', x.status === 200 && rc?.articleDonne === 'F8' && rc?.bon === 'Alt+K' && rc?.defectueux === 'Alt+D', [x.body, rc]);
    x = await api('PUT', '/atelier/parametres', o({ body: { raccourcis: { retour: { reglement: 'F2' } } } }));
    check('Retour / Échange : touche déjà utilisée refusée', x.status === 400, x.body);
    await api('PUT', '/atelier/parametres', o({ body: { raccourcis: {} } }));

    // ---------- Articles ----------
    const mkArt = (body) => api('POST', '/stock', o({ body: { typeArticle: S.ta._id, usage: 'vente', tauxTVA: 19, ...body } }));
    const c1 = (await mkArt({ designation: 'Câble Type-C', reference: 'C-1234', prixVente: 20, quantite: 6, coutUnitaire: 10 })).body.data;
    const c2 = (await mkArt({ designation: 'Câble Lightning', reference: 'L-5678', prixVente: 30, quantite: 5, coutUnitaire: 15 })).body.data;
    check('Articles créés', c1?._id && c2?._id, [c1, c2]);
    let r = await api('POST', '/caisse/ouvrir', o({ body: { fondInitial: 0 } }));
    check('Caisse ouverte', r.status === 201 || r.status === 200, r.body);

    // ---------- Cas 1 : retour défectueux, remboursé, pas remis en stock ----------
    r = await api('POST', '/ventes/comptoir', oc({ body: { lignes: [{ stock: c1._id, quantite: 2 }], paiements: [{ mode: 'ESPECES', montant: 40 }] } }));
    check('Vente comptoir 2 câbles Type-C', r.status === 201, r.body);
    const tk1 = r.body.data?.ticket?.numero;
    check('Stock Type-C : 6 − 2 = 4', (await qte('C-1234')) === 4);
    r = await api('POST', '/ventes/retour', oc({ body: { nature: 'retour', lignes: [{ stock: c1._id, quantite: 1, defectueux: true, panne: 'Ne charge pas' }], remboursement: { mode: 'ESPECES' } } }));
    check('Retour défectueux remboursé (sans client ni n°)', r.status === 201 && near(r.body.rembourse, 20), r.body);
    const br1 = r.body.data?.[0];
    check('Ligne du bon de retour marquée défectueuse', br1?.lignes?.[0]?.defectueux === true && br1?.lignes?.[0]?.retourStock === true, br1?.lignes);
    check('Défectueux : stock vendable inchangé (4)', (await qte('C-1234')) === 4);
    let L = await defs();
    check('Un article défectueux en attente, au coût de la vente (10)', L.length === 1 && L[0].statut === 'EN_ATTENTE' && near(L[0].coutUnitaire, 10) && L[0].origine === 'RETOUR_CLIENT' && L[0].venteOrigine === tk1 && L[0].panne === 'Ne charge pas', L);
    r = await api('GET', `/stock/${c1._id}/mouvements`, o());
    const mvs = r.body.data?.mouvements || r.body.data || [];
    check('Historique de l\'article : retour défectueux (quantité 0)', Array.isArray(mvs) && mvs.some((m) => m.type === 'RETOUR_DEFECTUEUX' && m.quantite === 0), mvs.map?.((m) => m.type));
    // Retour « bon » : remis en stock comme avant
    r = await api('POST', '/ventes/retour', oc({ body: { nature: 'retour', lignes: [{ stock: c1._id, quantite: 1 }], remboursement: { mode: 'ESPECES' } } }));
    check('Retour « bon » : remis en stock (5)', r.status === 201 && (await qte('C-1234')) === 5, r.body);

    // ---------- Cas 2 : échange contre un article plus cher (complément payé) ----------
    r = await api('POST', '/ventes/comptoir', oc({ body: { lignes: [{ stock: c1._id, quantite: 1 }], paiements: [{ mode: 'ESPECES', montant: 20 }] } }));
    check('Vente 1 Type-C (stock 4)', r.status === 201 && (await qte('C-1234')) === 4, r.body);
    r = await api('POST', '/ventes/echange', oc({ body: { apercu: true, rendus: [{ stock: c1._id, quantite: 1, defectueux: true }], lignes: [{ stock: c2._id, quantite: 1 }] } }));
    check("Aperçu de l'échange : valeur rendue 20, nouveau 30, complément 10", r.status === 200 && near(r.body.data?.valeurRendue, 20) && near(r.body.data?.nouveau, 30) && near(r.body.data?.complement, 10) && near(r.body.data?.aRendre, 0), r.body);
    check("Aperçu : rien n'a bougé", (await defs()).length === 1 && (await qte('L-5678')) === 5);
    r = await api('POST', '/ventes/echange', oc({ body: { rendus: [{ stock: c1._id, quantite: 1, defectueux: true, panne: 'Faux contact' }], lignes: [{ stock: c2._id, quantite: 1 }], paiements: [] } }));
    check('Échange plus cher sans payer le complément : refusé', r.status === 400 && r.body.code === 'PAIEMENT_INCOMPLET', r.body);
    r = await api('POST', '/ventes/echange', oc({ body: { rendus: [{ stock: c1._id, quantite: 1, defectueux: true, panne: 'Faux contact' }], lignes: [{ stock: c2._id, quantite: 1 }], paiements: [{ mode: 'ESPECES', montant: 10 }] } }));
    const e1 = r.body.data;
    check('Échange Type-C défectueux → Lightning : 20 repris, complément 10', r.status === 201 && near(e1?.utilise, 20) && near(e1?.complement, 10) && near(e1?.ticket?.netAPayer, 30), r.body);
    check('Ticket d\'échange entièrement payé', e1?.ticket?.paiement?.etat === 'paye', e1?.ticket?.paiement);
    check('Stocks après échange : Type-C 4 (défectueux hors stock), Lightning 4', (await qte('C-1234')) === 4 && (await qte('L-5678')) === 4);
    L = await defs();
    check('Deux défectueux en attente (le 2e vient d\'un échange)', L.length === 2 && L.some((x) => x.origine === 'ECHANGE'), L.map((x) => x.origine));

    // ---------- Cas 3 : échange même référence, même prix ----------
    r = await api('POST', '/ventes/comptoir', oc({ body: { lignes: [{ stock: c1._id, quantite: 1 }], paiements: [{ mode: 'CARTE', montant: 20 }] } }));
    r = await api('POST', '/ventes/echange', oc({ body: { rendus: [{ stock: c1._id, quantite: 1, defectueux: true }], lignes: [{ stock: c1._id, quantite: 1 }], paiements: [] } }));
    check('Échange même câble : rien à payer', r.status === 201 && near(r.body.data?.complement, 0) && near(r.body.data?.rembourse, 0), r.body);
    check('Type-C : 4 − 1 (vente) − 1 (échange) = 2', (await qte('C-1234')) === 2);

    // ---------- Cas 4 : échange contre moins cher → différence rendue ----------
    r = await api('POST', '/ventes/comptoir', oc({ body: { lignes: [{ stock: c2._id, quantite: 1 }], paiements: [{ mode: 'ESPECES', montant: 30 }] } }));
    check('Vente 1 Lightning (stock 3)', (await qte('L-5678')) === 3);
    r = await api('POST', '/ventes/echange', oc({ body: { rendus: [{ stock: c2._id, quantite: 1 }], lignes: [{ stock: c1._id, quantite: 1 }], paiements: [] } }));
    check('Client comptoir, différence non rendue : refusé', r.status === 400 && r.body.code === 'REMBOURSEMENT_REQUIS', r.body);
    check('Refus : rien n\'a bougé (Type-C 2, Lightning 3)', (await qte('C-1234')) === 2 && (await qte('L-5678')) === 3);
    r = await api('POST', '/ventes/echange', oc({ body: { rendus: [{ stock: c2._id, quantite: 1 }], lignes: [{ stock: c1._id, quantite: 1 }], paiements: [], remboursement: { mode: 'ESPECES' } } }));
    check('Lightning bon → Type-C : 10 rendus en espèces', r.status === 201 && near(r.body.data?.rembourse, 10) && near(r.body.data?.utilise, 20), r.body);
    check('Lightning bon remis en stock (4), Type-C 1', (await qte('L-5678')) === 4 && (await qte('C-1234')) === 1);

    // ---------- Client nommé : la différence reste en crédit ----------
    r = await api('POST', '/ventes/comptoir', oc({ body: { client: S.cli._id, lignes: [{ stock: c2._id, quantite: 1 }], paiements: [{ mode: 'ESPECES', montant: 30 }] } }));
    r = await api('POST', '/ventes/echange', oc({ body: { client: S.cli._id, rendus: [{ stock: c2._id, quantite: 1, defectueux: true }], lignes: [{ stock: c1._id, quantite: 1 }], paiements: [] } }));
    check('Client nommé : 10 gardés en crédit', r.status === 201 && near(r.body.data?.creditGarde, 10), r.body);
    r = await api('GET', `/reglements/solde/${S.cli._id}`, o());
    check('Solde du client : 10 de crédit', near(-(r.body.data?.solde ?? 0), 10), r.body);

    // ---------- Garantie fournisseur ----------
    L = await defs();
    check('4 défectueux en attente', L.length === 4, L.length);
    const [d1, d2, d3, d4] = L;
    r = await api('POST', `/stock/defectueux/${d1._id}/envoyer`, o({ body: { fournisseur: S.four._id } }));
    check('Envoyé au fournisseur', r.status === 200 && r.body.data?.statut === 'CHEZ_FOURNISSEUR' && r.body.data?.fournisseurNom === 'Fournisseur Garantie', r.body);
    const avant = await qte(d1.reference);
    r = await api('POST', `/stock/defectueux/${d1._id}/remplacer`, o({ body: {} }));
    check('Remplacé par le fournisseur : retour au stock vendable, sans perte', r.status === 200 && r.body.data?.statut === 'REMPLACE' && r.body.data?.perte === 0 && (await qte(d1.reference)) === avant + 1, r.body);
    r = await api('POST', `/stock/defectueux/${d1._id}/perte`, o({ body: {} }));
    check('Dossier déjà traité : refusé', r.status === 409, r.body);
    r = await api('POST', `/stock/defectueux/${d2._id}/perte`, o({ body: { observation: 'Refusé' } }));
    const perte2 = Number(d2.coutUnitaire);
    check('Passé en perte : perte = coût', r.status === 200 && near(r.body.data?.perte, perte2), r.body);
    const ttc = Math.round(d3.coutUnitaire * 0.5 * 1.19 * 1000) / 1000; // moitié du coût remboursée
    r = await api('POST', `/stock/defectueux/${d3._id}/rembourser`, o({ body: { montant: ttc, mode: 'ESPECES' } }));
    check('Remboursé à moitié (espèces) : perte = moitié du coût', r.status === 200 && near(r.body.data?.perte, d3.coutUnitaire / 2, 0.002) && r.body.data?.mouvementCaisse, r.body);
    r = await api('POST', `/stock/defectueux/${d4._id}/remettre`, o({ body: { observation: 'Finalement bon' } }));
    check('Remis en vente', r.status === 200 && r.body.data?.statut === 'REMIS_EN_VENTE', r.body);
    check('Plus aucun défectueux en attente', (await defs()).length === 0);

    // ---------- Retrait du stock (défaut constaté au magasin) + traitement partiel ----------
    const avantL = await qte('L-5678');
    r = await api('POST', '/stock/defectueux', o({ body: { stock: c2._id, quantite: 2, panne: 'Gaine abîmée' } }));
    check('Mis en défectueux depuis le stock : sortie du stock vendable', r.status === 201 && r.body.data?.origine === 'STOCK' && r.body.data?.quantite === 2 && (await qte('L-5678')) === avantL - 2, r.body);
    const d5 = r.body.data;
    r = await api('POST', `/stock/defectueux/${d5._id}/perte`, o({ body: { quantite: 1 } }));
    check('Perte sur 1 des 2 : dossier séparé', r.status === 200 && r.body.data?.quantite === 1 && String(r.body.data?.scindeDe) === String(d5._id), r.body);
    L = await defs();
    check('Il reste 1 en attente sur ce dossier', L.length === 1 && L[0].quantite === 1, L);
    r = await api('POST', '/stock/defectueux', o({ body: { stock: c2._id, quantite: 99 } }));
    check('Mise en défectueux supérieure au stock : refusée', r.status === 400, r.body);

    // ---------- Statistiques ----------
    const pad = (n) => String(n).padStart(2, '0');
    const now = new Date();
    const jour = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
    const perteAttendue = perte2 + d3.coutUnitaire / 2 + 15;
    r = await api('GET', `/stock/defectueux/resume?from=${jour}&to=${jour}`, o());
    check('Résumé : pertes de la période', near(r.body.data?.pertes?.montant, perteAttendue, 0.003) && r.body.data?.en_attente?.quantite === 1 && near(r.body.data?.en_attente?.valeur, 15), r.body.data);
    r = await api('GET', `/statistiques/financier?from=${jour}&to=${jour}`, o());
    check('Résultat financier Commerce : pertes sur défectueux comptées', near(r.body.data?.commerce?.pertes_defectueux, perteAttendue, 0.003), r.body.data?.commerce);
    r = await api('GET', '/stock/defectueux', oc());
    check('Caissier (comptoir seul) : pas d\'accès à la page des défectueux', r.status === 403, r.status);

    // ---------- Depuis un ticket : même fenêtre (articles + service, échange) ----------
    r = await api('POST', '/ventes/comptoir', oc({ body: { lignes: [{ stock: c2._id, quantite: 2 }, { designation: 'Pose film', quantite: 1, prixUnitaire: 10 }], paiements: [{ mode: 'ESPECES', montant: 70 }] } }));
    const tk = r.body.data?.ticket;
    check('Ticket article + service', r.status === 201 && tk?.lignes?.length === 2, r.body);
    const avantT = await qte('L-5678');
    r = await api('POST', '/ventes/retour', oc({ body: { numero: tk.numero, nature: 'retour', lignes: [{ stock: c2._id, quantite: 1, defectueux: true }], lignesArgent: [{ index: 1, quantite: 1 }], remboursement: { mode: 'ESPECES' } } }));
    check('Retour sur le ticket : article défectueux + service remboursé, 2 documents', r.status === 201 && r.body.data?.length === 2 && near(r.body.rembourse, 40), r.body);
    check('Stock inchangé (article défectueux)', (await qte('L-5678')) === avantT);
    r = await api('POST', '/ventes/echange', oc({ body: { apercu: true, numero: tk.numero, rendus: [{ stock: c2._id, quantite: 1 }], lignes: [{ stock: c1._id, quantite: 1 }] } }));
    check('Échange depuis le ticket : aperçu (30 repris, 20 donnés, 10 à rendre)', r.status === 200 && near(r.body.data?.valeurRendue, 30) && near(r.body.data?.aRendre, 10) && r.body.data?.ventes?.[0] === tk.numero, r.body);
    r = await api('POST', '/ventes/echange', oc({ body: { numero: tk.numero, rendus: [{ stock: c2._id, quantite: 1 }], lignes: [{ stock: c1._id, quantite: 1 }], paiements: [], remboursement: { mode: 'ESPECES' } } }));
    check('Échange depuis le ticket validé (10 rendus)', r.status === 201 && near(r.body.data?.rembourse, 10), r.body);
    r = await api('POST', '/ventes/comptoir', oc({ body: { lignes: [{ stock: c2._id, quantite: 1 }], paiements: [{ mode: 'ESPECES', montant: 30 }] } }));
    const tk2 = r.body.data?.ticket;
    r = await api('POST', '/ventes/echange', oc({ body: { apercu: true, numero: tk2.numero, prixSaisis: 'TTC', rendus: [{ stock: c2._id, quantite: 1, defectueux: true }], lignes: [{ stock: c1._id, quantite: 1, prixUnitaire: 25 }] } }));
    check("Échange avec prix modifié (25 TTC au lieu de 20) : complément 0, rien à rendre (30 − 25 = 5 à rendre)", r.status === 200 && near(r.body.data?.nouveau, 25) && near(r.body.data?.aRendre, 5), r.body);

    // ---------- Historique des inventaires et des transferts ----------
    r = await api('PUT', '/atelier/parametres', o({ body: { modeStock: 'detaille', confirmationModeStock: true } }));
    check("Stock détaillé (pour l'inventaire)", r.status === 200, r.body);
    const q1 = await qte('C-1234'); const q2 = await qte('L-5678');
    r = await api('POST', '/stock/inventaire', o({ body: { motif: 'Inventaire test', lignes: [{ stockId: c1._id, quantiteComptee: q1 + 2 }, { stockId: c2._id, quantiteComptee: q2 }] } }));
    check('Inventaire enregistré', r.status === 200, r.body);
    r = await api('GET', '/stock/historique/inventaires', o());
    const inv = (r.body.data || []).find((x) => x.motif === 'Inventaire test' && !x.ancien);
    check('Historique : inventaire complet (2 articles comptés, 1 écart +2, valeur 20)', inv && inv.nbArticles === 2 && inv.nbEcarts === 1 && near(inv.valeurEcarts, 20) && inv.par && inv.lignes.some((l) => l.reference === 'C-1234' && l.ecart === 2 && l.compte === q1 + 2), inv);
    r = await api('POST', '/stock/transfert', o({ body: { stockId: c1._id, boutiqueDestination: S.B._id, quantite: 1, motif: 'test' } }));
    check('Transfert vers Boutique E', r.status === 200 || r.status === 201, r.body);
    r = await api('GET', '/stock/historique/transferts', o());
    const tr = (r.body.data || [])[0];
    check('Historique des transferts : envoyé, article, quantité, boutique', tr && tr.sens === 'envoye' && tr.reference === 'C-1234' && tr.quantite === 1 && /Boutique E/.test(tr.autreBoutique), r.body.data);
    r = await api('GET', '/stock/historique/transferts', o({ boutique: S.B._id }));
    check('Boutique E : transfert reçu', (r.body.data || []).some((x) => x.sens === 'recu' && /Boutique D/.test(x.autreBoutique) && x.quantite === 1), r.body.data);

    // ---------- ✅ Bon de transfert multi-articles, « De » et « Vers » au choix ----------
    // Réassort de D (stock de test) pour avoir de quoi transférer
    await api('POST', '/stock/inventaire', o({ body: { motif: 'Réassort test', lignes: [{ stockId: c1._id, quantiteComptee: 10 }] } }));
    const k7 = (await mkArt({ designation: 'Kit transfert', reference: 'K-0007', prixVente: 9, quantite: 4, coutUnitaire: 3 })).body.data;
    const qD1 = await qte('C-1234'); const qD2 = await qte('K-0007');
    r = await api('POST', '/stock/transfert', o({ body: { boutiqueSource: S.A._id, boutiqueDestination: S.B._id, motif: 'réassort', lignes: [{ stockId: c1._id, quantite: 2 }, { stockId: k7._id, quantite: 1 }] } }));
    const bon1 = r.body.data;
    check('Bon multi-articles D → E : numéro TR-, 2 articles', r.status === 200 && /^TR-\d{4}-\d{4}$/.test(bon1?.numero) && bon1.lignes.length === 2, r.body);
    check('Stock D diminué des deux articles', (await qte('C-1234')) === qD1 - 2 && (await qte('K-0007')) === qD2 - 1);
    r = await api('GET', '/stock/historique/transferts', o());
    check('Historique : numéro du bon et boutique séparés', (r.body.data || []).filter((x) => x.bon === bon1?.numero).length === 2
      && (r.body.data || []).every((x) => x.bon !== bon1?.numero || x.autreBoutique === 'Boutique E'), r.body.data?.slice(0, 3));
    r = await api('GET', `/stock/historique/transferts?search=${bon1?.numero}`, o());
    check('Recherche par numéro de bon', r.body.data?.length === 2, r.body.data);
    // Transfert inverse : connecté à E, on RÉCUPÈRE de D vers E
    r = await api('GET', `/stock/transfert/articles?boutique=${S.A._id}`, o({ boutique: S.B._id }));
    check('Depuis E : liste des articles de D (boutique « De »)', r.status === 200 && (r.body.data || []).some((x) => x.reference === 'C-1234'), r.body);
    r = await api('POST', '/stock/transfert', o({ boutique: S.B._id, body: { boutiqueSource: S.A._id, boutiqueDestination: S.B._id, lignes: [{ stockId: c1._id, quantite: 1 }] } }));
    check('Connecté à E : transfert inverse D → E accepté', r.status === 200 && r.body.data?.de?.nom === 'Boutique D' && r.body.data?.vers?.nom === 'Boutique E', r.body);
    check('Stock D diminué par le transfert inverse', (await qte('C-1234')) === qD1 - 3);
    r = await api('POST', '/stock/transfert', o({ body: { boutiqueSource: S.A._id, boutiqueDestination: S.B._id, lignes: [{ stockId: c1._id, quantite: 99999 }] } }));
    check('Stock insuffisant dans la boutique « De » : refusé', r.status === 409, r.body);
    r = await api('POST', '/stock/transfert', o({ body: { boutiqueSource: S.B._id, boutiqueDestination: S.A._id, lignes: [{ stockId: c1._id, quantite: 1 }] } }));
    check('Article qui n\'est pas dans la boutique « De » : refusé', r.status === 400, r.body);
    const TS = await login('stock_d'); const TSE = await login('stock_de');
    r = await api('POST', '/stock/transfert', { token: TS, boutique: S.A._id, body: { boutiqueSource: S.A._id, boutiqueDestination: S.B._id, lignes: [{ stockId: c1._id, quantite: 1 }] } });
    check('Employé d\'une seule boutique : transfert vers une boutique non accessible refusé (403)', r.status === 403, r.body);
    r = await api('GET', `/stock/transfert/articles?boutique=${S.B._id}`, { token: TS, boutique: S.A._id });
    check('Employé d\'une seule boutique : pas la liste de l\'autre boutique', r.status === 403, r.body);
    r = await api('POST', '/stock/transfert', { token: TSE, boutique: S.B._id, body: { boutiqueSource: S.A._id, boutiqueDestination: S.B._id, lignes: [{ stockId: c1._id, quantite: 1 }] } });
    check('Employé des deux boutiques : transfert inverse depuis E accepté', r.status === 200, r.body);

    // ---------- Référence : plus grande de la société + 1 ; boutiques où l'article est vendu ----------
    r = await mkArt({ designation: 'Câble test réf', reference: 'CAB-0050', prixVente: 5, quantite: 1, coutUnitaire: 2 });
    check('Article avec référence manuelle CAB-0050 (boutique D)', r.status === 201, r.body);
    r = await api('GET', `/stock/reference/apercu?typeArticle=${S.ta._id}`, o({ boutique: S.B._id }));
    check('Aperçu dans une AUTRE boutique : L-5679 (plus grande référence de la société, tous types, + 1)', r.body.data?.reference === 'L-5679', r.body);
    r = await api('POST', '/stock', o({ boutique: S.B._id, body: { typeArticle: S.ta._id, usage: 'vente', designation: 'Câble auto B', prixVente: 5, quantite: 0 } }));
    check('Création sans référence (boutique E) : L-5679', r.status === 201 && r.body.data?.reference === 'L-5679', r.body.data?.reference);
    r = await api('GET', `/stock/${c2._id}/boutiques`, o());
    const eb = r.body.data?.boutiques || [];
    check("Boutiques de l'article : D (courante, vendu) et E (absent)", eb.length === 2 && eb[0].courante && eb[0].vendu && eb.some((x) => !x.courante && !x.present), eb);
    r = await api('PUT', `/stock/${c2._id}/boutiques`, o({ body: { boutiques: [String(S.A._id), String(S.B._id)] } }));
    check('Cocher E : fiche créée dans E (stock 0, même référence)', r.status === 200 && r.body.data?.crees?.length === 1, r.body);
    const dansE = async () => ((await api('GET', '/ventes/comptoir/articles?search=L-5678', o({ boutique: S.B._id }))).body.data || []).length;
    check('Vendable au comptoir de E', (await dansE()) === 1);
    r = await api('PUT', `/stock/${c2._id}/boutiques`, o({ body: { boutiques: [String(S.A._id)] } }));
    check('Décocher E : plus vendu à E (désactivé)', r.status === 200 && r.body.data?.desactives?.length === 1 && (await dansE()) === 0, r.body);
    r = await api('PUT', `/stock/${c2._id}/boutiques`, o({ body: { boutiques: [String(S.A._id), String(S.B._id)] } }));
    check('Recocher E : de nouveau vendu', r.status === 200 && r.body.data?.reactives?.length === 1 && (await dansE()) === 1, r.body);

    // ---------- Références numériques de la société (1122 → 1123) ----------
    for (const n of ['6120', '6121', '6122']) await mkArt({ designation: `Article num ${n}`, reference: n, prixVente: 5, quantite: 0 });
    r = await api('GET', `/stock/reference/apercu?typeArticle=${S.ta._id}`, o({ boutique: S.B._id }));
    check('Plus grande référence = 6122 (nombre seul) : aperçu 6123, quel que soit le type', r.body.data?.reference === '6123', r.body);
    r = await api('POST', '/stock', o({ boutique: S.B._id, body: { typeArticle: S.ta._id, usage: 'vente', designation: 'Article num auto', prixVente: 5, quantite: 0 } }));
    check('Création sans référence : 6123', r.status === 201 && r.body.data?.reference === '6123', r.body.data?.reference);
    const autreType = (await api('POST', '/typearticles', o({ body: { nom: 'Housse test' } }))).body.data;
    r = await api('GET', `/stock/reference/apercu?typeArticle=${autreType?._id}`, o());
    check("Autre type d'article : même suite, aperçu 6124", r.body.data?.reference === '6124', [autreType, r.body]);
  } catch (e) {
    console.error(e);
    check('Exception', false, e.message);
  } finally {
    server.kill();
    await mongoose.disconnect();
  }
  const ko = results.filter((x) => !x.ok);
  if (ko.length) console.log(logs.split('\n').filter((l) => /error|Error/.test(l)).slice(-20).join('\n'));
  console.log(`\n${results.length - ko.length}/${results.length} OK`);
  process.exit(ko.length ? 1 : 0);
}

main();
