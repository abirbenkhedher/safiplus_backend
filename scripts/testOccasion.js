/* Test E2E vente occasion — base ISOLÉE (jamais la base configurée). */
const path = require('path');
const { spawn } = require('child_process');
const BACK = path.join(__dirname, '..');
const req = (p) => require(path.join(BACK, p));
const mongoose = req('node_modules/mongoose');
const { runAsSystem } = req('src/config/tenantContext');

// ⚠️ Ce script SUPPRIME la base indiquée : uniquement une base de test dédiée.
const URI = process.env.TEST_MONGODB_URI || '';
const dbName = (URI.split('/')[3] || '').split('?')[0];
if (!URI.startsWith('mongodb://') || !/test/i.test(dbName)) {
  console.error('Refus : TEST_MONGODB_URI doit pointer vers une base dont le nom contient "test".');
  process.exit(2);
}
const RS_HOST = new URL(URI.replace('mongodb://', 'http://')).host;
const PORT = 5997;
const BASE = `http://127.0.0.1:${PORT}/api`;

const results = [];
const check = (name, cond, info) => {
  results.push({ name, ok: !!cond });
  console.log(`${cond ? '✅' : '❌'} ${name}${cond ? '' : ' → ' + JSON.stringify(info)}`);
};
const api = async (method, url, { token, boutique, body } = {}) => {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (boutique) headers['X-Boutique-Id'] = String(boutique);
  const r = await fetch(BASE + url, { method, headers, body: body ? JSON.stringify(body) : undefined });
  const ct = r.headers.get('content-type') || '';
  return { status: r.status, body: ct.includes('json') ? await r.json() : null };
};
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const jour = (n) => new Date(Date.now() + n * 24 * 3600 * 1000).toISOString().slice(0, 10);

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
  const [Organisation, Boutique, User, Famille, Categorie, Objet, Marque, Client] =
    ['Organisation', 'Boutique', 'User', 'Famille', 'Categorie', 'Objet', 'Marque', 'Client'].map(M);
  return runAsSystem(async () => {
    const org = await Organisation.create({ nom: 'Org Test' });
    const A = await Boutique.create({ organisation: org._id, nom: 'Atelier A', code: 'TSTA' });
    const mk = (u) => User.create({ password: 'secret123', firstName: u.username, lastName: 'T', ...u });
    const owner = await mk({ username: 'owner_o', role: 'ADMIN', isOwner: true, organisation: org._id });
    await mk({ username: 'rep_o', role: 'REPARATEUR', organisation: org._id, boutiques: [A._id] });
    await mk({ username: 'vend_o', role: 'COMMERCIAL', organisation: org._id, boutiques: [A._id], permissions: ['ventes'] });
    await mk({ username: 'occ_o', role: 'COMMERCIAL', organisation: org._id, boutiques: [A._id], permissions: ['ventes_occasion'] });
    const fam = await Famille.create({ organisation: org._id, nom: 'GSM' });
    const catRep = await Categorie.create({ organisation: org._id, nom: 'GSM-LCD', famille: fam._id });
    const obj = await Objet.create({ organisation: org._id, nom: 'Téléphone' });
    const mar = await Marque.create({ organisation: org._id, nom: 'MarqueX', objet: obj._id });
    const cli = await Client.create({ organisation: org._id, boutique: A._id, nom: 'Client Occasion', phone: '20000009' });
    // Pièce de réparation en stock (frais sur un appareil d'occasion) : coût 10, quantité 5
    const TypeArticle = M('TypeArticle'); const Stock = M('Stock');
    const tPiece = await TypeArticle.create({ organisation: org._id, nom: 'Écran' });
    const piece = await Stock.create({ organisation: org._id, boutique: A._id, categorie: catRep._id, typeArticle: tPiece._id, designation: 'Écran test', quantite: 5, cmp: 10, usage: 'reparation', createdBy: owner._id });
    return { A, catRep, obj, mar, cli, piece };
  });
}

async function main() {
  await initReplicaSet();
  const S = await seed();
  const server = spawn(process.execPath, ['server.js'], {
    cwd: BACK, env: { ...process.env, MONGODB_URI: URI, PORT: String(PORT), NODE_ENV: 'test' }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let serverErr = '';
  server.stderr.on('data', (d) => { serverErr += d; });
  server.stdout.on('data', (d) => { serverErr += d; });
  try {
    for (let i = 0; i < 60; i++) { try { await fetch(BASE + '/auth/login', { method: 'POST' }); break; } catch { await wait(500); } }
    const login = async (u) => {
      const b = (await api('POST', '/auth/login', { body: { username: u, password: 'secret123' } })).body;
      return b.accessToken || b.token || b.data?.accessToken;
    };
    const T = await login('owner_o');
    const tRep = await login('rep_o');
    const tVend = await login('vend_o');
    const tOcc = await login('occ_o');
    check('Logins', T && tRep && tVend && tOcc);
    const A = String(S.A._id);
    const o = (extra = {}) => ({ token: T, boutique: A, ...extra });
    const rp = (extra = {}) => ({ token: tRep, boutique: A, ...extra });
    const year = new Date().getFullYear();

    // ---------- Accès ----------
    let r = await api('GET', '/ventes-occasion', { token: tVend, boutique: A });
    check('Sans permission « réparations » ni « vente occasion » : 403', r.status === 403, r.body);
    r = await api('GET', '/ventes-occasion', { token: tOcc, boutique: A });
    check('Permission « ventes_occasion » seule : accès', r.status === 200, r.body);

    // ---------- Référentiel : créé automatiquement ----------
    r = await api('GET', '/ventes-occasion/referentiel', o());
    const cats = r.body.data?.categories || [];
    check('Référentiel : GSM occasion + Informatique occasion créées', r.status === 200 && cats.length === 2
      && cats.some((c) => c.nom === 'GSM OCCASION') && cats.some((c) => c.nom === 'INFORMATIQUE OCCASION'), r.body);
    check('Référentiel : états (État neuf…)', cats[0]?.etats?.includes('État neuf') && cats[0].etats.length === 6, cats[0]);
    r = await api('GET', '/ventes-occasion/referentiel', o());
    check('Référentiel : pas de doublon au 2e appel', r.body.data?.categories?.length === 2, r.body);
    const catGsm = cats.find((c) => c.nom === 'GSM OCCASION')._id;

    // ---------- Ajouter un état ----------
    r = await api('POST', '/ventes-occasion/etats', { token: tOcc, boutique: A, body: { categorie: catGsm, nom: '  Écran   rayé ' } });
    check('Ajouter un état (permission vente occasion suffit)', r.status === 201 && r.body.nom === 'Écran rayé'
      && r.body.data.categories.find((c) => String(c._id) === String(catGsm)).etats.at(-1) === 'Écran rayé', r.body);
    r = await api('POST', '/ventes-occasion/etats', rp({ body: { categorie: catGsm, nom: 'ecran raye' } }));
    check('État déjà présent (casse / accents) : pas de doublon', r.status === 201
      && r.body.data.categories.find((c) => String(c._id) === String(catGsm)).etats.length === 7, r.body);
    r = await api('POST', '/ventes-occasion/etats', rp({ body: { categorie: S.catRep._id, nom: 'Bon' } }));
    check('État sur une catégorie de réparation : refusé', r.status === 400, r.body);
    r = await api('POST', '/ventes-occasion/etats', rp({ body: { categorie: catGsm, nom: 'x' } }));
    check('État trop court : refusé', r.status === 400, r.body);

    r = await api('POST', '/caisse/ouvrir', o({ body: { fondInitial: 0 } }));
    check('Caisse ouverte', r.status === 201, r.body);

    // ---------- Création ----------
    const base = { client: S.cli._id, categorie: catGsm, objet: S.obj._id, marque: S.mar._id, etat: 'État neuf', numeroSerie: '356789012345678', prix: 1000, acompte: 200, modePaiement: 'ESPECES', statut: 'reserve' };
    r = await api('POST', '/ventes-occasion', rp({ body: base }));
    check('Réservé avec reste sans tranche : refusé', r.status === 400, r.body);
    r = await api('POST', '/ventes-occasion', rp({ body: { ...base, echeances: [{ date: jour(-1), montant: 400 }, { date: jour(10), montant: 300 }] } }));
    check('Tranches ≠ reste (700 ≠ 800) : refusé', r.status === 400, r.body);
    r = await api('POST', '/ventes-occasion', rp({ body: { ...base, categorie: S.catRep._id, echeances: [{ date: jour(5), montant: 800 }] } }));
    check('Catégorie de réparation (non occasion) : refusée', r.status === 400, r.body);
    r = await api('POST', '/ventes-occasion', rp({ body: { ...base, etat: '', echeances: [{ date: jour(5), montant: 800 }] } }));
    check('État obligatoire', r.status === 400, r.body);
    r = await api('POST', '/ventes-occasion', rp({ body: { ...base, echeances: [{ date: jour(-1), montant: 400 }, { date: jour(10), montant: 400 }] } }));
    const v1 = r.body.data;
    check('Vente réservée créée (acompte 200, 2 tranches)', r.status === 201 && v1?.statut === 'reserve' && v1.paye === 200 && v1.reste === 800 && v1.echeances.length === 2, r.body);
    check(`Numéro VO-${year}-0001`, v1?.numero === `VO-${year}-0001`, v1?.numero);

    // ---------- Popup d'échéance : une fois par personne ----------
    r = await api('GET', '/ventes-occasion/alertes', o());
    const al = r.body.data || [];
    check('Alerte : 1 échéance arrivée (hier, 400 DT dus)', r.status === 200 && al.length === 1 && al[0].du === 400 && al[0].numero === v1.numero, r.body);
    r = await api('POST', '/ventes-occasion/alertes/vu', o({ body: { items: al.map((x) => ({ vente: x.vente, echeance: x.echeance })) } }));
    check('Marquer vu', r.status === 200 && r.body.data === 1, r.body);
    r = await api('GET', '/ventes-occasion/alertes', o());
    check('Admin : la popup ne revient plus', r.body.data?.length === 0, r.body);
    r = await api('GET', '/ventes-occasion/alertes', rp());
    check('Réparateur : la voit encore (une fois par personne)', r.body.data?.length === 1, r.body);

    // ---------- Encaissements ----------
    r = await api('POST', `/ventes-occasion/${v1._id}/encaisser`, rp({ body: { montant: 900 } }));
    check('Encaissement > reste : refusé', r.status === 400, r.body);
    r = await api('POST', `/ventes-occasion/${v1._id}/encaisser`, rp({ body: { montant: 500, mode: 'ESPECES' } }));
    const e1 = r.body.data;
    check('Encaissement 500 : 1re tranche soldée, 100 sur la 2e, reste 300', r.status === 200 && e1.reste === 300
      && e1.echeances[0].montantPaye === 400 && !!e1.echeances[0].payeeLe && e1.echeances[1].montantPaye === 100, r.body);
    r = await api('GET', '/ventes-occasion/alertes', rp());
    check('Tranche payée : plus d\'alerte', r.body.data?.length === 0, r.body);
    r = await api('GET', '/ventes-occasion?enRetard=1', o());
    check('Filtre « en retard » : aucune vente', r.body.data?.length === 0, r.body);

    // ---------- Modification des tranches ----------
    const [ech1, ech2] = e1.echeances;
    r = await api('PUT', `/ventes-occasion/${v1._id}`, o({ body: { echeances: [{ _id: ech2._id, date: jour(10), montant: 400 }] } }));
    check('Supprimer une tranche payée : refusé', r.status === 400, r.body);
    r = await api('PUT', `/ventes-occasion/${v1._id}`, o({ body: { echeances: [{ _id: ech1._id, date: ech1.date, montant: 400 }, { _id: ech2._id, date: jour(10), montant: 50 }] } }));
    check('Tranche sous le montant déjà payé : refusé', r.status === 400, r.body);
    r = await api('PUT', `/ventes-occasion/${v1._id}`, o({ body: { echeances: [
      { _id: ech1._id, date: ech1.date, montant: 400 }, { _id: ech2._id, date: jour(10), montant: 200 }, { date: jour(20), montant: 200 },
    ] } }));
    check('Découpage en 3 tranches (reste 300 = 100 + 200)', r.status === 200 && r.body.data.echeances.length === 3 && r.body.data.reste === 300, r.body);
    r = await api('PUT', `/ventes-occasion/${v1._id}`, o({ body: { prix: 100 } }));
    check('Prix inférieur au déjà payé : refusé', r.status === 400, r.body);

    // ---------- Caisse ----------
    r = await api('GET', '/caisse/courante', o());
    let c = r.body.data?.calcul;
    check('Caisse : 700 DT espèces de ventes occasion (acompte 200 + 500)', c?.ventesOccasion === 700 && c.theorique === 700 && c.occasionDetails?.length === 2, c);

    // ✅ Encaisser une tranche précise (bouton à côté de la tranche dans la modification)
    r = await api('GET', `/ventes-occasion/${v1._id}`, o());
    const t3 = (r.body.data?.echeances || [])[2];
    r = await api('POST', `/ventes-occasion/${v1._id}/encaisser`, rp({ body: { montant: 50, mode: 'CARTE', echeance: t3?._id } }));
    check('Encaisser la 3e tranche : payée en premier (50), la 2e reste à 100', r.status === 200 && r.body.data.echeances[2].montantPaye === 50
      && r.body.data.echeances[1].montantPaye === 100 && r.body.data.reste === 250, r.body);
    { const t = r.body.data?.echeances?.[2]; const auj = new Date().toISOString().slice(0, 10);
      check('Payé avant l\'échéance : date exacte de l\'encaissement gardée (encaisseLe = aujourd\'hui)', !!t?.encaisseLe
        && String(t.encaisseLe).slice(0, 10) === auj && new Date(t.date) > new Date(t.encaisseLe), t); }
    r = await api('POST', `/ventes-occasion/${v1._id}/encaisser`, rp({ body: { montant: 10, echeance: '64b000000000000000000000' } }));
    check('Encaisser une tranche inconnue : refusé', r.status === 404, r.body);
    r = await api('POST', `/ventes-occasion/${v1._id}/encaisser`, rp({ body: { montant: 250, mode: 'CARTE', marquerVendu: true } }));
    check('Dernier paiement (carte) + passage en « vendu »', r.status === 200 && r.body.data.reste === 0 && r.body.data.statut === 'vendu' && !!r.body.data.dateVente, r.body);
    r = await api('PUT', `/ventes-occasion/${v1._id}`, o({ body: { etat: 'Très bon état', echeances: [] } }));
    check('Modifier une vente soldée : accepté, tranches payées gardées', r.status === 200 && r.body.data.reste === 0
      && r.body.data.echeances.length === 3 && r.body.data.echeances.every((e) => e.montantPaye === e.montant), r.body);
    r = await api('GET', '/caisse/courante', o());
    c = r.body.data?.calcul;
    check('Caisse : carte hors espèces (autres modes)', c?.ventesOccasion === 700 && c.autresModes?.CARTE === 300, c);

    // ---------- Annulation avec remboursement ----------
    r = await api('POST', '/ventes-occasion', rp({ body: { ...base, prix: 500, acompte: 100, echeances: [{ date: jour(30), montant: 400 }] } }));
    const v2 = r.body.data;
    check(`2e vente : VO-${year}-0002`, r.status === 201 && v2.numero === `VO-${year}-0002`, r.body);
    r = await api('POST', `/ventes-occasion/${v2._id}/annuler`, rp({ body: { motif: '' } }));
    check('Annulation sans motif : refusée', r.status === 400, r.body);
    r = await api('POST', `/ventes-occasion/${v2._id}/annuler`, rp({ body: { motif: 'Client a changé d\'avis', rembourse: 150 } }));
    check('Remboursement > payé : refusé', r.status === 400, r.body);
    r = await api('POST', `/ventes-occasion/${v2._id}/annuler`, rp({ body: { motif: 'Client a changé d\'avis', rembourse: 100, mode: 'ESPECES' } }));
    check('Annulée, acompte rendu', r.status === 200 && r.body.data.statut === 'annule' && r.body.data.paye === 0 && r.body.data.reste === 0, r.body);
    r = await api('GET', '/caisse/courante', o());
    check('Caisse : acompte rendu déduit (700 + 100 − 100)', r.body.data?.calcul?.ventesOccasion === 700, r.body.data?.calcul);
    r = await api('PUT', `/ventes-occasion/${v2._id}`, o({ body: { note: 'x' } }));
    check('Vente annulée : non modifiable', r.status === 409, r.body);

    // ---------- Suppression ----------
    r = await api('DELETE', `/ventes-occasion/${v1._id}`, o());
    check('Suppression d\'une vente avec paiements : refusée', r.status === 409, r.body);
    r = await api('POST', '/ventes-occasion', rp({ body: { ...base, prix: 300, acompte: 0, statut: 'vendu', echeances: [{ date: jour(3), montant: 300 }] } }));
    const v3 = r.body.data;
    check('Vendu à crédit (0 payé, 1 tranche)', r.status === 201 && v3.statut === 'vendu' && v3.reste === 300, r.body);
    r = await api('DELETE', `/ventes-occasion/${v3._id}`, rp());
    check('Suppression par un réparateur : refusée', r.status === 403, r.body);
    r = await api('DELETE', `/ventes-occasion/${v3._id}`, o());
    check('Suppression admin (sans paiement)', r.status === 200, r.body);

    // ---------- Liste / recherche ----------
    r = await api('GET', '/ventes-occasion?q=client occ', o());
    check('Recherche par nom de client', r.status === 200 && r.body.data.length === 2, r.body.data?.length);
    r = await api('GET', '/ventes-occasion?q=356789', o());
    check('Recherche par IMEI', r.body.data?.length === 2, r.body.data?.length);
    r = await api('GET', '/ventes-occasion?statut=annule', o());
    check('Filtre statut annulé', r.body.data?.length === 1 && r.body.data[0].numero === v2.numero, r.body.data?.length);

    // ---------- Identité imprimée : deux téléphones, sans « Tél » ----------
    r = await api('GET', '/atelier/parametres', o());
    const commerce = r.body.data?.commerce || {};
    r = await api('PUT', '/atelier/parametres', o({ body: { commerce: { ...commerce, raisonSociale: 'GSM Test', telephone: '22 123 456', telephone2: '98 765 432' } } }));
    check('Paramètres : 2e téléphone enregistré', r.status === 200 && r.body.data?.commerce?.telephone2 === '98 765 432', r.body);
    r = await api('GET', '/ventes-occasion/identite', rp());
    check('Identité imprimée : 2e numéro SOUS le premier (une ligne chacun)', r.status === 200 && r.body.data?.telephone === '22 123 456\n98 765 432', r.body);
    await api('PUT', '/atelier/parametres', o({ body: { commerce: { ...commerce, raisonSociale: 'GSM Test', telephone: '22 123 456', telephone2: '' } } }));
    r = await api('GET', '/ventes-occasion/identite', rp());
    check('Un seul numéro : une seule ligne', r.body.data?.telephone === '22 123 456', r.body);

    // ---------- Statistiques ----------
    // Période large (hier → demain) : vue globale en jours locaux, statistiques en jours UTC (test lancé vers minuit)
    const per = `from=${jour(-1)}&to=${jour(1)}`;
    r = await api('GET', `/statistiques/ventes-occasion?${per}`, o());
    let st = r.body;
    check('Stats : 1 vente (hors annulée et supprimée), CA 1000', r.status === 200 && st.nb_ventes === 1 && st.ca === 1000, st);
    check('Stats : encaissé net 1000 (200 + 500 + 300 + 100 − 100 rendus)', st.encaisse === 1000, st.encaisse);
    check('Stats : 1 vendue, 1 annulée (100 rendus)', st.nb_vendus === 1 && st.annulees?.nb === 1 && st.annulees.rembourse === 100, st);
    check('Stats : par mode espèces 700 / carte 300', st.par_mode?.find((x) => x.mode === 'ESPECES')?.montant === 700
      && st.par_mode?.find((x) => x.mode === 'CARTE')?.montant === 300, st.par_mode);
    check('Stats : par catégorie GSM OCCASION', st.par_categorie?.[0]?.nom === 'GSM OCCASION' && st.par_categorie[0].nb === 1, st.par_categorie);
    check('Stats : rien en attente', st.actuel?.reserves === 0 && st.actuel.reste_a_encaisser === 0 && st.actuel.echeances_depassees === 0, st.actuel);
    r = await api('POST', '/ventes-occasion', rp({ body: { ...base, prix: 600, acompte: 100, echeances: [{ date: jour(-3), montant: 250 }, { date: jour(20), montant: 250 }] } }));
    check('4e vente réservée avec une échéance dépassée', r.status === 201, r.body);
    st = (await api('GET', `/statistiques/ventes-occasion?${per}`, o())).body;
    check('Stats : 1 réservée, reste 500, 1 échéance dépassée de 250', st.actuel?.reserves === 1 && st.actuel.reste_a_encaisser === 500
      && st.actuel.echeances_depassees === 1 && st.actuel.montant_echu === 250 && st.echeances_depassees?.[0]?.jours >= 2, st.actuel);
    check('Stats : CA 1600, encaissé 1100', st.ca === 1600 && st.encaisse === 1100, st);
    r = await api('GET', `/statistiques/overview?${per}`, o());
    check('Vue d\'ensemble : bloc vente occasion', r.status === 200 && r.body.occasion?.ca === 1600 && r.body.occasion.encaisse === 1100, r.body.occasion);
    r = await api('GET', `/rapport-commercial/global?${per}`, o());
    const g = r.body.data;
    check('Vue globale : colonne occasion incluse dans le total', r.status === 200 && g?.totaux?.occasion?.ca === 1600
      && g.totaux.occasion.encaisse === 1100 && g.totaux.total.ca === g.totaux.reparations.ca + g.totaux.commerce.ca + 1600, g?.totaux);
    r = await api('GET', `/statistiques/ventes-occasion?${per}`, rp());
    check('Stats : réparateur sans permission « statistiques » refusé', r.status === 403, r.body);

    // ---------- Export Excel (sélection / liste) ----------
    const ExcelJS = require('exceljs');
    const liste = (await api('GET', '/ventes-occasion', o())).body.data || [];
    // Vente d'une AUTRE société (écrite directement) : ne doit jamais sortir dans l'export
    const etrangere = new mongoose.Types.ObjectId();
    await mongoose.connection.collection('venteoccasions').insertOne({
      _id: etrangere, organisation: new mongoose.Types.ObjectId(), boutique: new mongoose.Types.ObjectId(),
      numero: 'VO-ETRANGERE', prix: 999, statut: 'vendu', paiements: [], echeances: [], isDeleted: false, createdAt: new Date(),
    });
    const exporter = async (ids) => {
      const res = await fetch(`${BASE}/ventes-occasion/export`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tOcc}`, 'X-Boutique-Id': A },
        body: JSON.stringify({ ids, filtres: 'Statut : Vendu' }),
      });
      if (!res.ok || !(res.headers.get('content-type') || '').includes('spreadsheet')) return { status: res.status };
      const wb = new ExcelJS.Workbook();
      await wb.xlsx.load(Buffer.from(await res.arrayBuffer()));
      const ws = wb.getWorksheet('Ventes occasion');
      const numeros = [];
      ws.eachRow((row) => { const v = String(row.getCell(1).value || ''); if (/^VO-/.test(v)) numeros.push(v); });
      return { status: res.status, numeros };
    };
    let ex = await exporter([liste[0]._id, liste[1]._id]);
    check('Export : sélection de 2 ventes → fichier Excel avec 2 lignes', ex.status === 200 && ex.numeros?.length === 2
      && ex.numeros.includes(liste[0].numero) && ex.numeros.includes(liste[1].numero), ex);
    ex = await exporter([...liste.map((v) => v._id), String(etrangere)]);
    check('Export : toute la liste, vente d\'une autre société exclue', ex.status === 200 && ex.numeros?.length === liste.length
      && !ex.numeros.includes('VO-ETRANGERE'), ex);
    ex = await exporter([]);
    check('Export : rien à exporter → 400', ex.status === 400, ex);
    r = await api('POST', '/ventes-occasion/export', { token: tVend, boutique: A, body: { ids: [liste[0]._id] } });
    check('Export : vendeur sans permission occasion refusé', r.status === 403, r.status);

    // ---------- Fiche client : historique des ventes occasion + dette ----------
    const cliId = String(liste[0].client?._id || liste[0].client);
    const siennes = liste.filter((v) => String(v.client?._id || v.client) === cliId);
    const m3 = (x) => Math.round(x * 1000);
    const resteAttendu = siennes.reduce((t, v) => t + m3(v.reste || 0), 0) / 1000;
    const payeAttendu = siennes.reduce((t, v) => t + m3(v.paye || 0), 0) / 1000;
    r = await api('GET', `/clients/${cliId}`, o());
    const fc = r.body.data || r.body;
    check('Fiche client : ventes occasion listées (n°, appareil, reste)', r.status === 200 && fc.ventesOccasion?.length === siennes.length
      && fc.ventesOccasion.every((v) => v.numero && v.appareil !== undefined && typeof v.reste === 'number'), fc.ventesOccasion?.length);
    check('Fiche client : dette et payé occasion', m3(fc.stats?.occasionRestant) === m3(resteAttendu) && m3(fc.stats?.occasionPaye) === m3(payeAttendu)
      && fc.stats?.totalOccasion === siennes.length, { stats: fc.stats, resteAttendu, payeAttendu });
    // Anciens dossiers transférés (masqués) : la vente reprise apparaît, pas le dossier
    await mongoose.connection.collection('venteoccasions').updateOne({ _id: new mongoose.Types.ObjectId(String(siennes[0]._id)) }, { $set: { 'origine.numero': 'R-ANCIEN-1' } });
    r = await api('GET', `/clients/${cliId}`, o());
    check('Fiche client : ancien n° de dossier affiché', (r.body.data || r.body).ventesOccasion?.some((v) => v.ancienNumero === 'R-ANCIEN-1'), null);
    r = await api('GET', `/clients?search=${encodeURIComponent(S.cli.nom)}`, o());
    const lc = (r.body.data || []).find((c) => String(c._id) === cliId);
    check('Liste clients : reste occasion compté dans le restant', lc && m3(lc.occasionRestant) === m3(resteAttendu)
      && m3(lc.totalRestant) >= m3(resteAttendu), lc && { totalRestant: lc.totalRestant, occasionRestant: lc.occasionRestant });
    if (resteAttendu > 0) {
      r = await api('GET', '/clients?paymentStatus=partial', o());
      check('Liste clients : filtre « partiellement payé » trouve le client occasion', (r.body.data || []).some((c) => String(c._id) === cliId), r.body.data?.length);
      // ✅ 2026-12-28 : plusieurs choix = l'un OU l'autre
      const nbPartiel = r.body.pagination?.total;
      r = await api('GET', '/clients?paymentStatus=unpaid', o());
      const nbAucun = r.body.pagination?.total || 0;
      r = await api('GET', '/clients?paymentStatus=partial,unpaid', o());
      check('Liste clients : « partiel » + « aucun paiement » ensemble = les deux listes réunies', (r.body.data || []).some((c) => String(c._id) === cliId) && r.body.pagination?.total === nbPartiel + nbAucun, { total: r.body.pagination?.total, nbPartiel, nbAucun });
      r = await api('GET', '/clients?paymentStatus=paid', o());
      check('Liste clients : « entièrement payés » seul n\'inclut pas ce client', !(r.body.data || []).some((c) => String(c._id) === cliId), null);
      r = await api('GET', '/clients?avecCompte=1&compte=avance,credit', o());
      check('Liste clients : compte « avance » + « crédit libre » accepté', r.status === 200, r.body);
    }

    // ---------- Appareils d'occasion en stock : achat → frais → vente au coût exact ----------
    const db = mongoose.connection;
    const stockDe = (id) => db.collection('stocks').findOne({ _id: new mongoose.Types.ObjectId(String(id)) });
    r = await api('POST', '/stock/occasion', o({ body: {
      categorie: catGsm, objet: S.obj._id, marque: S.mar._id, numeroSerie: 'IMEI-STOCK-1', etat: 'Très bon état',
      prixAchat: 300, modePaiement: 'ESPECES', prixVente: 500, vendeur: { nom: 'Vendeur X', telephone: '22000000' },
    } }));
    const app = r.body.data;
    check('Achat appareil : entré en stock (quantité 1, coût 300)', r.status === 201 && app?.enStock && app.cout === 300, r.body);
    let sk = await stockDe(app?._id);
    check('Achat appareil : ligne de stock usage occasion, CMP 300', sk?.quantite === 1 && sk.cmp === 300 && sk.usage === 'occasion', sk && { q: sk.quantite, cmp: sk.cmp });
    const depAchat = await db.collection('depenses').findOne({ 'occasion.stock': sk?._id, 'occasion.categorie': 'ACHAT_APPAREIL' });
    check('Achat appareil : dépense OCCASION 300 espèces (caisse)', depAchat?.type === 'OCCASION' && depAchat.montant === 300 && depAchat.modePaiement === 'ESPECES' && depAchat.statut === 'validee', depAchat);
    // ✅ Pièces & stock, onglet « Appareils d'occasion » : uniquement les appareils (et pas dans les autres onglets)
    r = await api('GET', '/stock?usage=occasion', o());
    check('Stock, onglet occasion : seulement les appareils d’occasion', r.status === 200 && r.body.data?.length > 0
      && r.body.data.every((x) => x.usage === 'occasion') && r.body.data.some((x) => String(x._id) === String(app._id)), r.body.data?.map((x) => x.usage));
    const usagesAutres = [];
    for (const u of ['reparation', 'vente']) usagesAutres.push(...((await api('GET', `/stock?usage=${u}`, o())).body.data || []).map((x) => x.usage));
    check('Stock, onglets pièces / produits : aucun appareil d’occasion', usagesAutres.length > 0 && !usagesAutres.includes('occasion'), usagesAutres);
    r = await api('GET', '/ventes-occasion/appareils', o());
    check('Appareils en stock : listé', (r.body.data || []).some((a) => a._id === app._id), r.body.data?.length);
    const comptoir = await api('GET', '/ventes/comptoir/articles?search=IMEI-STOCK', o());
    check('Comptoir : l\'appareil occasion n\'est pas vendable en ticket', !(comptoir.body.data || []).some((a) => String(a._id) === app._id), comptoir.status);

    r = await api('PATCH', `/stock/${app._id}/quantite`, o({ body: { quantite: 5, motif: 'test' } }));
    const rDel = await api('DELETE', `/stock/${app._id}`, o());
    check('Page Stock : quantité / suppression d’un appareil occasion bloquées', r.status === 409 && rDel.status === 409 && r.body?.code === 'APPAREIL_OCCASION', { q: r.status, d: rDel.status });
    r = await api('POST', `/stock/occasion/${app._id}/frais`, o({ body: { libelle: 'Batterie', montant: 50, modePaiement: 'ESPECES' } }));
    check('Frais payé sur l\'appareil : coût 350', r.status === 201 && r.body.data?.cout === 350, r.body);
    r = await api('POST', `/stock/occasion/${app._id}/frais`, o({ body: { piece: String(S.piece._id), quantite: 1 } }));
    check('Pièce du stock sur l\'appareil : coût 360, pièce −1', r.status === 201 && r.body.data?.cout === 360 && (await stockDe(S.piece._id)).quantite === 4, r.body);
    sk = await stockDe(app._id);
    const lot = await db.collection('lotstocks').findOne({ stock: sk._id, quantiteRestante: { $gt: 0 } });
    check('Coût de revient : CMP et lot de l\'appareil = 360', sk.cmp === 360 && lot?.coutUnitaire === 360, { cmp: sk.cmp, lot: lot?.coutUnitaire });
    const fPiece = r.body.data.frais.find((f) => f.piece);
    r = await api('DELETE', `/stock/occasion/${app._id}/frais/${fPiece._id}`, o());
    check('Pièce retirée : coût 350, pièce remise en stock', r.status === 200 && r.body.data?.cout === 350 && (await stockDe(S.piece._id)).quantite === 5, r.body);
    r = await api('POST', `/depenses/${depAchat._id}/annuler`, o({ body: { motif: 'test' } }));
    check('Dépenses : achat d\'appareil non annulable depuis Dépenses', r.status === 409, r.body);

    r = await api('POST', '/ventes-occasion', o({ body: { stock: app._id, client: S.cli._id, prix: 500, acompte: 500, modePaiement: 'ESPECES', statut: 'vendu' } }));
    const vs = r.body.data;
    check('Vente depuis le stock : coût figé 350 (300 + 50), marge 150', r.status === 201 && vs?.cout?.source === 'STOCK' && vs.cout.total === 350
      && vs.cout.prixAchat === 300 && vs.cout.fraisAppareil === 50 && vs.marge === 150 && vs.numeroSerie === 'IMEI-STOCK-1', r.body);
    sk = await stockDe(app._id);
    check('Vente : l\'appareil sort du stock', sk.quantite === 0 && String(sk.occasion.vente) === String(vs?._id), { q: sk.quantite });
    r = await api('POST', '/ventes-occasion', o({ body: { stock: app._id, client: S.cli._id, prix: 500, acompte: 0, statut: 'reserve', echeances: [{ date: jour(5), montant: 500 }] } }));
    check('Même appareil vendu deux fois : refusé', r.status === 409, r.body);
    r = await api('POST', `/ventes-occasion/${vs._id}/frais`, o({ body: { libelle: 'Garantie', montant: 20, modePaiement: 'ESPECES' } }));
    check('Frais après la vente : marge 130', r.status === 201 && r.body.data?.marge === 130, r.body.data?.marge);
    r = await api('POST', '/depenses', o({ body: { type: 'OCCASION', montant: 30, designation: 'Publicité Facebook', modePaiement: 'ESPECES' } }));
    check('Dépense occasion sans catégorie (GSM / PC) : refusée', r.status === 400, r.body);
    r = await api('POST', '/depenses', o({ body: { type: 'OCCASION', montant: 30, designation: 'Publicité Facebook', modePaiement: 'ESPECES', categorieVente: catGsm } }));
    check('Dépense générale occasion (Dépenses)', r.status === 201 && r.body.data?.occasion?.categorie === 'GENERALE'
      && String(r.body.data?.occasion?.categorieVente) === String(catGsm), r.body);
    r = await api('GET', '/depenses/categories-occasion', o());
    check('Dépenses : catégories occasion (GSM + PC)', r.status === 200 && r.body.data?.length === 2, r.body);
    const sb = (await api('GET', `/statistiques/ventes-occasion?${per}`, o())).body;
    const bv = sb.benefice?.ventes?.find((x) => x.numero === vs.numero);
    check('Statistiques : marge de la vente 130, dépenses générales 30, net = brut − 30', bv?.marge === 130 && sb.benefice.depenses_generales === 30
      && Math.round((sb.benefice.marge_brute - 30) * 1000) === Math.round(sb.benefice.benefice_net * 1000), sb.benefice && { ...sb.benefice, ventes: undefined });
    r = await api('GET', `/statistiques/benefice?${per}`, o());
    check('Bénéfice réparations : dépenses occasion non comptées', r.status === 200 && !JSON.stringify(r.body).includes('Publicité Facebook'), null);
    // ✅ Bénéfice occasion repris partout (même règle)
    const mil = (n) => Math.round((Number(n) || 0) * 1000);
    const bn = r.body;
    check('Onglet Bénéfices : bénéfice occasion = onglet Vente occasion, total = réparations + occasion',
      mil(bn.occasion?.benefice) === mil(sb.benefice.benefice_net)
      && mil(bn.benefice_total_avec_occasion) === mil(bn.benefice_net) + mil(bn.occasion?.benefice), { occ: bn.occasion?.benefice, tot: bn.benefice_total_avec_occasion, rep: bn.benefice_net });
    r = await api('GET', `/statistiques/benefice-familles?${per}`, o());
    const fo = r.body.famille_occasion;
    check('Bénéfice détaillé : famille VENTE OCCASION, bénéfice = onglet Vente occasion',
      r.status === 200 && fo?.famille === 'VENTE OCCASION' && mil(fo.benefice) === mil(sb.benefice.benefice_net)
      && mil(fo.depenses_directes) === mil(sb.benefice.depenses_generales), fo && { ...fo, categories: undefined });
    check('Bénéfice détaillé : somme des catégories occasion = famille',
      fo && fo.categories.reduce((t, c) => t + mil(c.benefice), 0) === mil(fo.benefice), fo?.categories);
    check('Bénéfice détaillé : total réparations inchangé, total atelier + occasion = somme',
      mil(r.body.totaux?.benefice) === mil(bn.benefice_net)
      && mil(r.body.totaux_avec_occasion?.benefice) === mil(r.body.totaux?.benefice) + mil(fo?.benefice), { rep: r.body.totaux?.benefice, all: r.body.totaux_avec_occasion?.benefice });
    r = await api('GET', `/statistiques/overview?${per}`, o());
    check('Vue d’ensemble : bénéfice occasion', mil(r.body.occasion?.benefice) === mil(sb.benefice.benefice_net), r.body.occasion);
    const catVo = (sb.par_categorie || []).find((c) => c.vendus > 0);
    check('Onglet Vente occasion : marge par catégorie (vendus, coût, marge, taux)',
      catVo && catVo.marge !== undefined && catVo.taux_marge !== undefined && (sb.par_marque || []).some((m) => m.vendus > 0), sb.par_categorie);

    r = await api('POST', `/ventes-occasion/${vs._id}/annuler`, o({ body: { motif: 'Client renonce', rembourse: 500, mode: 'ESPECES' } }));
    sk = await stockDe(app._id);
    check('Vente annulée : l\'appareil revient en stock au coût 350', r.status === 200 && sk.quantite === 1 && sk.cmp === 350 && !sk.occasion.vente, { q: sk.quantite, cmp: sk.cmp });
    r = await api('POST', `/stock/occasion/${app._id}/annuler`, o({ body: { motif: 'erreur' } }));
    check('Annuler l\'achat avec des frais : refusé', r.status === 409, r.body);
    const fLibre = (await api('GET', `/stock/occasion/${app._id}`, o())).body.data.frais[0];
    await api('DELETE', `/stock/occasion/${app._id}/frais/${fLibre._id}`, o());
    r = await api('POST', `/stock/occasion/${app._id}/annuler`, o({ body: { motif: 'erreur de saisie' } }));
    sk = await stockDe(app._id);
    const depA = await db.collection('depenses').findOne({ _id: depAchat._id });
    check('Achat annulé : stock 0, dépense annulée', r.status === 200 && sk.quantite === 0 && depA.statut === 'annulee', { q: sk.quantite, dep: depA?.statut });

    // Prix d'achat saisi (vente hors stock) : administrateur seulement
    const horsStock = liste.find((v) => v.statut !== 'annule');
    r = await api('PUT', `/ventes-occasion/${horsStock._id}/prix-achat`, rp({ body: { prixAchat: 100 } }));
    check('Prix d\'achat saisi : réservé à l\'administrateur', r.status === 403, r.status);
    r = await api('PUT', `/ventes-occasion/${horsStock._id}/prix-achat`, o({ body: { prixAchat: 100 } }));
    check('Prix d\'achat saisi : coût MANUEL, marge = prix − 100', r.status === 200 && r.body.data?.cout?.source === 'MANUEL'
      && r.body.data.marge === r.body.data.prix - 100, r.body.data?.cout);

    // L'achat ne se fait plus dans « Vente occasion » (Pièces & stock seulement)
    r = await api('POST', '/ventes-occasion/appareils', o({ body: { categorie: catGsm, objet: S.obj._id, marque: S.mar._id, etat: 'Bon état', prixAchat: 100 } }));
    check('Achat : plus possible depuis /ventes-occasion (Pièces & stock)', r.status === 404 || r.status === 405, r.status);
    r = await api('GET', '/ventes-occasion/appareils', o());
    check('Vente occasion : liste des appareils en stock toujours lisible (choix à la vente)', r.status === 200 && Array.isArray(r.body.data), r.status);

    // Stock détaillé : une vente doit prendre un appareil du stock
    await db.collection('parametresateliers').updateOne({ boutique: S.A._id }, { $set: { modeStock: 'detaille' } }, { upsert: true });
    r = await api('POST', '/ventes-occasion', o({ body: { ...base, echeances: [{ date: jour(5), montant: Number(base.prix) - Number(base.acompte || 0) }] } }));
    check('Stock détaillé : vente sans appareil du stock refusée', r.status === 409 && r.body?.code === 'APPAREIL_STOCK_REQUIS', r.body);
    r = await api('POST', '/stock/occasion', o({ body: { categorie: catGsm, objet: S.obj._id, marque: S.mar._id, etat: 'Bon état', prixAchat: 200, modePaiement: 'VIREMENT' } }));
    const appDet = r.body.data;
    check('Stock détaillé : achat depuis Pièces & stock', r.status === 201 && appDet?.enStock, r.body);
    r = await api('POST', '/ventes-occasion', o({ body: { stock: appDet?._id, client: S.cli._id, prix: 350, acompte: 350, modePaiement: 'VIREMENT', statut: 'vendu' } }));
    check('Stock détaillé : vente d’un appareil du stock acceptée (coût 200)', r.status === 201 && r.body.data?.cout?.total === 200, r.body);
    await db.collection('parametresateliers').updateOne({ boutique: S.A._id }, { $set: { modeStock: 'simplifie' } });

    // ✅ Modifier : rattacher un appareil du stock à une vente qui n'en a pas
    r = await api('POST', '/ventes-occasion', o({ body: { client: S.cli._id, categorie: catGsm, objet: S.obj._id, marque: S.mar._id, etat: 'Bon état', prix: 400, acompte: 400, modePaiement: 'ESPECES', statut: 'vendu', prixAchat: 120 } }));
    const vSans = r.body.data;
    check('Vente sans appareil du stock (prix d\'achat saisi 120)', r.status === 201 && !vSans?.stock && vSans?.cout?.source === 'MANUEL', r.body);
    r = await api('POST', '/stock/occasion', o({ body: { categorie: catGsm, objet: S.obj._id, marque: S.mar._id, etat: 'Très bon état', numeroSerie: 'IMEI-RATTACHE-1', prixAchat: 250, modePaiement: 'VIREMENT' } }));
    const appR = r.body.data;
    r = await api('PUT', `/ventes-occasion/${vSans?._id}`, o({ body: { stock: appR?._id, prix: 400 } }));
    const skR = await stockDe(appR?._id);
    check('Modifier : appareil du stock rattaché (sort du stock, coût exact 250 remplace 120, IMEI repris)', r.status === 200
      && String(r.body.data?.stock?._id || r.body.data?.stock) === String(appR?._id) && r.body.data?.cout?.source === 'STOCK' && r.body.data?.cout?.total === 250
      && r.body.data?.marge === 150 && r.body.data?.numeroSerie === 'IMEI-RATTACHE-1' && skR?.quantite === 0 && String(skR?.occasion?.vente) === String(vSans?._id), { vente: r.body.data && { stock: r.body.data.stock, cout: r.body.data.cout, marge: r.body.data.marge }, stock: skR && { q: skR.quantite, v: skR.occasion?.vente } });
    r = await api('PUT', `/ventes-occasion/${vSans?._id}`, o({ body: { stock: appDet?._id } }));
    check('Modifier : un 2e appareil refusé (déjà rattaché)', r.status === 409, r.body);

    // Stock désactivé : pas de stock d'appareils (prix d'achat sur la vente)
    await db.collection('parametresateliers').updateOne({ boutique: S.A._id }, { $set: { modeStock: 'desactive' } }, { upsert: true });
    r = await api('POST', '/stock/occasion', o({ body: { categorie: catGsm, objet: S.obj._id, marque: S.mar._id, etat: 'Bon état', prixAchat: 100 } }));
    check('Stock désactivé : achat d\'appareil en stock refusé', r.status === 409 && r.body?.code === 'STOCK_DESACTIVE', r.body);
    await db.collection('parametresateliers').updateOne({ boutique: S.A._id }, { $set: { modeStock: 'simplifie' } });

    // ---------- ✅ Primes sur bénéfice (Rémunération) ----------
    const du = jour(-1); const au = jour(1);
    const repId = String((await db.collection('users').findOne({ username: 'rep_o' }))._id);
    const ownerId = String((await db.collection('users').findOne({ username: 'owner_o' }))._id);
    const bf = async () => (await api('GET', `/statistiques/benefice-familles?from=${du}&to=${au}`, o())).body;
    const ap = async (q) => (await api('GET', `/remuneration/primes-benefice/apercu?du=${du}&au=${au}&${q}`, o()));
    const f0 = await bf();
    r = await ap('cible=occasion');
    const B0 = r.body.data?.benefice;
    check('Prime : aperçu = bénéfice net occasion réel (> 0)', r.status === 200 && B0 > 0 && mil(B0) === mil(f0.famille_occasion?.benefice_final), { ap: r.body, fo: f0.famille_occasion?.benefice_final });
    r = await ap('cible=total');
    check('Prime : aperçu total = bénéfice net CLÔTURÉ (atelier + occasion)', r.status === 200 && r.body.data?.base === 'cloture'
      && mil(r.body.data?.benefice) === mil((f0.totaux_avec_occasion || f0.totaux)?.benefice_final_cloture), { ap: r.body.data, t: f0.totaux_avec_occasion });
    r = await api('GET', `/remuneration/primes-benefice/apercu?cible=occasion&du=${du}&au=${au}`, rp());
    check('Prime : aperçu réservé à la validation des commissions', r.status === 403, r.status);
    r = await api('POST', '/remuneration/primes-benefice', o({ body: { cible: 'occasion', du, au, mode: 'pct_chacun', taux: 10, beneficiaires: [ownerId, repId] } }));
    const p1 = mil(B0) / 10;
    const ec = r.body.data?.ecritures || [];
    check('Prime 10 % chacun : 2 écritures validées, 10 % du bénéfice chacune', r.status === 201 && ec.length === 2
      && ec.every((e) => mil(e.montant) === Math.round(p1) && e.type === 'prime' && e.sourceBenefice?.cible === 'occasion')
      && /^Prime 10 % bénéfice Vente occasion du /.test(ec[0]?.libelle || ''), r.body);
    let f1 = await bf();
    check('Prime : déduite du bénéfice occasion, réparations inchangées',
      mil(f1.famille_occasion?.benefice_final) === mil(B0) - 2 * Math.round(p1) && mil(f1.famille_occasion?.primes) === 2 * Math.round(p1)
      && mil(f1.totaux?.benefice_final) === mil(f0.totaux?.benefice_final)
      && mil(f1.totaux_avec_occasion?.benefice_final) === mil(f1.totaux?.benefice_final) + mil(f1.famille_occasion?.benefice_final), { fo: f1.famille_occasion, t: f1.totaux_avec_occasion });
    check('Prime : catégories occasion = famille (primes réparties)',
      f1.famille_occasion.categories.reduce((t, c) => t + mil(c.benefice_final), 0) === mil(f1.famille_occasion.benefice_final), f1.famille_occasion.categories);
    r = await api('GET', `/statistiques/benefice?from=${du}&to=${au}`, o());
    check('Onglet Bénéfices : occasion et total après prime',
      mil(r.body.occasion?.benefice) === mil(f1.famille_occasion.benefice_final) && mil(r.body.primes) === 2 * Math.round(p1)
      && mil(r.body.benefice_total_avec_occasion) === mil(r.body.benefice_net) + mil(r.body.occasion?.benefice), r.body.occasion);
    r = await ap('cible=occasion');
    check('Aperçu suivant : bénéfice après primes + « du » conseillé = lendemain', mil(r.body.data?.benefice) === mil(f1.famille_occasion.benefice_final)
      && r.body.data?.du_conseille === jour(2), r.body.data);
    const B1 = r.body.data.benefice;
    r = await ap('cible=total');
    const at = r.body.data || {};
    check('Aperçu total : détail cohérent (marge − dépenses − primes déjà données = bénéfice)',
      mil(at.primes_deja) >= 2 * Math.round(p1) && mil(at.benefice) === mil(at.marge_directe) - mil(at.depenses) - mil(at.primes_deja), at);
    r = await api('POST', '/remuneration/primes-benefice', o({ body: { cible: 'occasion', du, au, mode: 'pct_partage', taux: 10, beneficiaires: [ownerId, repId] } }));
    const tot2 = (r.body.data?.ecritures || []).reduce((t, e) => t + mil(e.montant), 0);
    check('Prime 10 % partagé : total = 10 % du bénéfice', r.status === 201 && tot2 === Math.round(mil(B1) / 10), { tot2, B1 });
    r = await api('POST', '/remuneration/primes-benefice', o({ body: { cible: 'famille', famille: String(S.catRep.famille), du, au, mode: 'fixe', montant: 5, beneficiaires: [repId] } }));
    check('Prime sur une famille sans bénéfice : refusée', r.status === 409, r.body);
    const f2 = await bf();
    r = await api('POST', '/remuneration/primes-benefice', o({ body: { cible: 'total', du, au, mode: 'fixe', montant: 5, beneficiaires: [repId] } }));
    const pTot = r.body.data?.ecritures?.[0];
    check('Prime fixe sur le bénéfice total', r.status === 201 && pTot?.montant === 5, r.body);
    let f3 = await bf();
    check('Prime sur total : déduite du total général seulement', mil(f3.totaux_avec_occasion?.benefice_final) === mil(f2.totaux_avec_occasion?.benefice_final) - 5000
      && mil(f3.famille_occasion?.benefice_final) === mil(f2.famille_occasion?.benefice_final) && mil(f3.primes?.total) === 5000, f3.primes);
    r = await api('POST', '/remuneration/ecritures', o({ body: { reparateur: repId, type: 'prime', montant: 7, libelle: 'Prime ordinaire' } }));
    await api('POST', '/remuneration/ecritures', o({ body: { reparateur: repId, type: 'ajustement', montant: 11, libelle: 'Ajustement' } }));
    f3 = await bf();
    check('Prime ordinaire déduite du total, ajustement non', r.status === 201 && mil(f3.totaux_avec_occasion?.benefice_final) === mil(f2.totaux_avec_occasion?.benefice_final) - 12000, f3.totaux_avec_occasion);
    r = await api('POST', `/remuneration/ecritures/${pTot?._id}/annuler`, o({ body: { motif: 'Erreur' } }));
    const f4 = await bf();
    check('Prime annulée : bénéfice rétabli', r.status === 200 && mil(f4.totaux_avec_occasion?.benefice_final) === mil(f2.totaux_avec_occasion?.benefice_final) - 7000, f4.totaux_avec_occasion);
    r = await api('POST', '/remuneration/primes-benefice', o({ body: { cible: 'occasion', du, au, mode: 'pct_chacun', taux: 150, beneficiaires: [repId] } }));
    check('Prime : pourcentage > 100 refusé', r.status === 400, r.body);

    // ---------- ✅ Bénéfice par catégorie : vente GSM occasion / vente PC occasion ----------
    const catPc = cats.find((c) => c.nom === 'INFORMATIQUE OCCASION')._id;
    const ligneCat = (x, id) => (x.famille_occasion?.categories || []).find((c) => c.cle === String(id));
    let g0 = await bf();
    r = await api('POST', '/depenses', o({ body: { type: 'OCCASION', montant: 40, designation: 'Transport PC', modePaiement: 'VIREMENT', categorieVente: catPc } }));
    let g1 = await bf();
    check('Dépense PC occasion : déduite de PC seulement (GSM inchangé)', r.status === 201
      && mil(ligneCat(g1, catGsm)?.benefice_final) === mil(ligneCat(g0, catGsm)?.benefice_final)
      && mil(ligneCat(g1, catPc)?.depenses_directes) === 40000
      && mil(g1.famille_occasion?.benefice_final) === mil(g0.famille_occasion?.benefice_final) - 40000, { g0: g0.famille_occasion?.categories, g1: g1.famille_occasion?.categories });
    r = await api('GET', `/remuneration/primes-benefice/apercu?cible=occasion&categorie=${catGsm}&du=${du}&au=${au}`, o());
    const bGsm = r.body.data?.benefice;
    check('Prime : aperçu vente GSM occasion = bénéfice de la catégorie', r.status === 200 && mil(bGsm) === mil(ligneCat(g1, catGsm)?.benefice_final_cloture)
      && r.body.data?.source?.nom === 'GSM OCCASION', r.body);
    r = await api('POST', '/remuneration/primes-benefice', o({ body: { cible: 'occasion', categorie: catGsm, du, au, mode: 'fixe', montant: 10, beneficiaires: [ownerId] } }));
    let g2 = await bf();
    check('Prime GSM occasion : déduite de GSM seulement', r.status === 201 && String(r.body.data?.ecritures?.[0]?.sourceBenefice?.categorie) === String(catGsm)
      && mil(ligneCat(g2, catGsm)?.benefice_final) === mil(ligneCat(g1, catGsm)?.benefice_final) - 10000
      && mil(ligneCat(g2, catPc)?.benefice_final) === mil(ligneCat(g1, catPc)?.benefice_final), { g1: g1.famille_occasion?.categories, g2: g2.famille_occasion?.categories });
    r = await api('GET', `/remuneration/primes-benefice/apercu?cible=occasion&du=${du}&au=${au}`, o());
    check('Prime : « Vente occasion » (toute) reste disponible', r.status === 200 && r.body.data?.source?.nom === 'Vente occasion'
      && mil(r.body.data?.benefice) === mil(g2.famille_occasion?.benefice_final_cloture), r.body.data);
    // ---------- ✅ Annulation d'une vente déjà comptée dans une prime : alerte (cahier complémentaire §3.6) ----------
    {
      const primeGsm = await db.collection('ecritureremunerations').findOne({ type: 'prime', 'sourceBenefice.categorie': { $ne: null } });
      const vente = async (categorie, extra = {}) => (await api('POST', '/ventes-occasion', o({ body: { client: S.cli._id, categorie, objet: S.obj._id, marque: S.mar._id, etat: 'Bon état', prix: 300, acompte: 300, modePaiement: 'VIREMENT', statut: 'vendu', prixAchat: 100, ...extra } }))).body.data;
      const vG = await vente(catGsm);
      r = await api('POST', `/ventes-occasion/${vG?._id}/annuler`, o({ body: { motif: 'retour client' } }));
      const aG = r.body.alertePrimes || [];
      check('Annulation : alerte sur les primes qui comptaient la vente (GSM + vente occasion), prime annulée exclue',
        r.status === 200 && r.body.data?.statut === 'annule' && aG.some((x) => x.id === String(primeGsm?._id)) && aG.some((x) => /Vente occasion/.test(x.libelle))
        && !aG.some((x) => x.id === String(pTot?._id)) && (r.body.message || '').includes('prime(s) sur bénéfice'), { g: String(primeGsm?._id), ids: aG.map((x) => [x.id, x.montant]), tot: String(pTot?._id), m: (r.body.message || '').slice(0, 60) });
      const vP = await vente(catPc);
      r = await api('POST', `/ventes-occasion/${vP?._id}/annuler`, o({ body: { motif: 'retour client' } }));
      check('Annulation PC : la prime GSM n’est pas concernée', r.status === 200 && !(r.body.alertePrimes || []).some((x) => x.id === String(primeGsm?._id)), r.body.alertePrimes);
      const vR = await vente(catGsm, { statut: 'reserve', acompte: 50, echeances: [{ date: jour(5), montant: 250 }] });
      r = await api('POST', `/ventes-occasion/${vR?._id}/annuler`, o({ body: { motif: 'client renonce' } }));
      check('Annulation d’une réservation (jamais comptée) : aucune alerte', r.status === 200 && (r.body.alertePrimes || []).length === 0 && r.body.message === 'Vente annulée', r.body);
    }
    const sansAchat = (await api('GET', `/statistiques/ventes-occasion?from=${du}&to=${au}`, o())).body.benefice;
    check("Vente sans prix d'achat : comptée avec un coût 0", sansAchat?.nb_sans_cout >= 1 && sansAchat.nb_avec_cout === sansAchat.nb_vendues, sansAchat && { ...sansAchat, ventes: undefined });

    // ---------- ✅ Catégorie ajoutée à la main dans la famille VENTE OCCASION (comme les autres familles) ----------
    const famOcc = await db.collection('familles').findOne({ nom: 'VENTE OCCASION' });
    r = await api('POST', '/categories', o({ body: { nom: 'PLAYSTATION', famille: famOcc?._id } }));
    const catPs = r.body.data?._id;
    check('Catalogue : catégorie PLAYSTATION ajoutée à la famille VENTE OCCASION', r.status === 201 && !!catPs, r.body);
    r = await api('GET', '/ventes-occasion/referentiel', o());
    check('Vente occasion : PLAYSTATION proposée (famille VENTE OCCASION, sans « occasion » dans le nom)',
      (r.body.data?.categories || []).some((c) => String(c._id) === String(catPs)), r.body.data?.categories?.map((c) => c.nom));
    r = await api('GET', '/depenses/categories-occasion', o());
    check('Dépenses occasion : PLAYSTATION proposée', (r.body.data || []).some((c) => String(c._id) === String(catPs)), r.body.data);
    r = await api('POST', '/ventes-occasion', o({ body: { client: S.cli._id, categorie: catPs, objet: S.obj._id, marque: S.mar._id, etat: 'Bon état', prix: 300, acompte: 300, modePaiement: 'ESPECES', statut: 'vendu', prixAchat: 200 } }));
    check('Vente PLAYSTATION acceptée', r.status === 201, r.body);
    const gPs = await bf();
    const lPs = (gPs.famille_occasion?.categories || []).find((c) => c.cle === String(catPs));
    check('Bénéfice détaillé : PLAYSTATION = catégorie de la famille VENTE OCCASION (marge 100)', lPs && lPs.marge_directe === 100, gPs.famille_occasion?.categories);

    // ---------- ✅ Prime sur bénéfice : plusieurs familles / catégories, base net / clôturé, par unité ----------
    const apP = async (qs) => (await api('GET', `/remuneration/primes-benefice/apercu?du=${du}&au=${au}&${qs}`, o())).body;
    let a1 = await apP('cible=occasion');
    let aSel = await apP('cible=selection&familles=VENTE_OCCASION');
    check('Prime sélection : famille VENTE OCCASION = source « Vente occasion »', aSel.success && mil(aSel.data?.benefice) === mil(a1.data?.benefice)
      && aSel.data?.nb === a1.data?.nb, { sel: aSel.data, occ: a1.data });
    const aG = await apP(`cible=occasion&categorie=${catGsm}`);
    const aP = await apP(`cible=occasion&categorie=${catPs}`);
    aSel = await apP(`cible=selection&categories=${catGsm},${catPs}`);
    check('Prime sélection : GSM + PLAYSTATION = somme des deux catégories', mil(aSel.data?.benefice) === mil(aG.data?.benefice) + mil(aP.data?.benefice)
      && aSel.data?.nb === aG.data.nb + aP.data.nb && aSel.data?.source?.nom?.includes('+'), aSel.data);
    const aNet = await apP('cible=total&base=net');
    const gNet = await bf();
    check('Prime : base « bénéfice net » = bénéfice final (non clôturé) du total', aNet.data?.base === 'net'
      && mil(aNet.data?.benefice) === mil((gNet.totaux_avec_occasion || gNet.totaux)?.benefice_final), aNet.data);
    r = await api('GET', `/remuneration/primes-benefice/apercu?du=${du}&au=${au}&cible=selection`, o());
    check('Prime sélection vide : refusée', r.status === 400, r.body);
    const unitesSel = aSel.data.nb;
    const g3 = await bf();
    r = await api('POST', '/remuneration/primes-benefice', o({ body: { cible: 'selection', categories: [catGsm, catPs], du, au, mode: 'unite_partage', montant: 2, beneficiaires: [ownerId, repId] } }));
    const ecU = r.body.data?.ecritures || [];
    check('Prime par unité partagée : 2 DT × unités, partagé entre 2', r.status === 201 && ecU.length === 2
      && mil(r.body.data?.total) === 2000 * unitesSel && ecU[0]?.sourceBenefice?.mode === 'unite_partage' && ecU[0]?.sourceBenefice?.unites === unitesSel
      && (ecU[0]?.sourceBenefice?.repartition || []).length === 2, r.body);
    const g4 = await bf();
    const cat = (g, id) => (g.famille_occasion?.categories || []).find((c) => c.cle === String(id));
    check('Prime sélection : déduite des catégories choisies seulement (total = prime)',
      mil(g4.famille_occasion?.benefice_final) === mil(g3.famille_occasion?.benefice_final) - 2000 * unitesSel
      && (mil(cat(g3, catGsm)?.benefice_final) - mil(cat(g4, catGsm)?.benefice_final)) + (mil(cat(g3, catPs)?.benefice_final) - mil(cat(g4, catPs)?.benefice_final)) === 2000 * unitesSel
      && mil(cat(g4, catPc)?.benefice_final) === mil(cat(g3, catPc)?.benefice_final), { avant: g3.famille_occasion?.categories, apres: g4.famille_occasion?.categories });
    const aSuivant = await apP(`cible=selection&categories=${catPs},${catGsm}`);
    check('Prime sélection : même sélection (ordre indifférent) → « du » conseillé = lendemain', !!aSuivant.data?.du_conseille && aSuivant.data?.derniere_fin === au, aSuivant.data);

    // ---------- ✅ Occasion : net clôturé = vendu ET soldé (reste 0) ----------
    const h0 = cat(await bf(), catPs);
    r = await api('POST', '/ventes-occasion', o({ body: { client: S.cli._id, categorie: catPs, objet: S.obj._id, marque: S.mar._id, etat: 'Bon état', prix: 200, acompte: 50, modePaiement: 'ESPECES', statut: 'vendu', prixAchat: 100, echeances: [{ date: jour(5), montant: 150 }] } }));
    const vReste = r.body.data;
    const h1 = cat(await bf(), catPs);
    check('Vendu avec reste à payer : compté dans le net, PAS dans le net clôturé', r.status === 201
      && h1.nb_reparations === h0.nb_reparations + 1 && h1.nb_cloturees === h0.nb_cloturees && mil(h1.ca_cloture) === mil(h0.ca_cloture), { h0, h1 });
    r = await api('POST', `/ventes-occasion/${vReste?._id}/encaisser`, o({ body: { montant: 150, mode: 'ESPECES' } }));
    const h2 = cat(await bf(), catPs);
    check('Soldé : la vente entre dans le net clôturé (marge 100)', r.status === 200
      && h2.nb_cloturees === h0.nb_cloturees + 1 && mil(h2.marge_cloture) === mil(h0.marge_cloture) + 100000, { h0, h2 });

    // ---------- ✅ Annuler un encaissement fait par erreur ----------
    r = await api('POST', '/ventes-occasion', o({ body: { client: S.cli._id, categorie: catPs, objet: S.obj._id, marque: S.mar._id, etat: 'Bon état', prix: 300, acompte: 50, modePaiement: 'ESPECES', echeances: [{ date: jour(5), montant: 100 }, { date: jour(35), montant: 150 }] } }));
    let vx = r.body.data;
    r = await api('POST', `/ventes-occasion/${vx._id}/encaisser`, o({ body: { montant: 150, mode: 'ESPECES', echeance: vx.echeances[1]._id } }));
    vx = r.body.data;
    const tr = vx.paiements.find((x) => x.type === 'tranche');
    check('Encaissement : répartition mémorisée (tranche 2 visée)', r.status === 200 && tr?.repartition?.length === 1 && String(tr.repartition[0].echeance) === String(vx.echeances[1]._id), tr);
    r = await api('POST', `/ventes-occasion/${vx._id}/paiements/${tr._id}/annuler`, o({ body: {} }));
    check('Annulation encaissement sans motif : refusée', r.status === 400, r.body);
    r = await api('POST', `/ventes-occasion/${vx._id}/paiements/${tr._id}/annuler`, o({ body: { motif: 'mauvais client' } }));
    vx = r.body.data;
    const t2 = vx?.echeances?.[1];
    check('Annulation : reste 250, tranche 2 redevient due, paiement barré + ligne -150',
      r.status === 200 && mil(vx.reste) === 250000 && mil(t2?.montantPaye) === 0 && !t2?.payeeLe
      && !!vx.paiements.find((x) => String(x._id) === String(tr._id))?.annuleLe
      && vx.paiements.some((x) => x.type === 'annulation' && mil(x.montant) === -150000), vx);
    r = await api('POST', `/ventes-occasion/${vx._id}/paiements/${tr._id}/annuler`, o({ body: { motif: 'bis' } }));
    check('Annulation en double : refusée (409)', r.status === 409, r.body);
    const ac = vx.paiements.find((x) => x.type === 'acompte');
    r = await api('POST', `/ventes-occasion/${vx._id}/paiements/${ac._id}/annuler`, o({ body: { motif: 'acompte jamais reçu' } }));
    vx = r.body.data;
    check('Annulation acompte : reste 300, nouvelle tranche de 50 due aujourd\'hui',
      r.status === 200 && mil(vx.reste) === 300000 && vx.echeances.length === 3 && vx.echeances.some((e) => mil(e.montant) === 50000 && mil(e.montantPaye) === 0), vx);
    const annul = vx.paiements.find((x) => x.type === 'annulation');
    r = await api('POST', `/ventes-occasion/${vx._id}/paiements/${annul._id}/annuler`, o({ body: { motif: 'x' } }));
    check('Une ligne « annulation » ne s\'annule pas', r.status === 400, r.body);
    r = await api('PUT', `/ventes-occasion/${vx._id}`, o({ body: { echeances: vx.echeances.map((e) => ({ _id: e._id, date: e.date, montant: e.montant })) } }));
    check('Après annulations : la vente se modifie toujours (échéancier cohérent)', r.status === 200, r.body);
  } finally {
    server.kill();
    await mongoose.disconnect();
  }
  const ko = results.filter((x) => !x.ok);
  console.log(`\n${results.length - ko.length}/${results.length} OK`);
  if (ko.length && serverErr) console.log(serverErr.slice(-3000));
  process.exit(ko.length ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
