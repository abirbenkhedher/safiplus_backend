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
    await mk({ username: 'owner_o', role: 'ADMIN', isOwner: true, organisation: org._id });
    await mk({ username: 'rep_o', role: 'REPARATEUR', organisation: org._id, boutiques: [A._id] });
    await mk({ username: 'vend_o', role: 'COMMERCIAL', organisation: org._id, boutiques: [A._id], permissions: ['ventes'] });
    await mk({ username: 'occ_o', role: 'COMMERCIAL', organisation: org._id, boutiques: [A._id], permissions: ['ventes_occasion'] });
    const fam = await Famille.create({ organisation: org._id, nom: 'GSM' });
    const catRep = await Categorie.create({ organisation: org._id, nom: 'GSM-LCD', famille: fam._id });
    const obj = await Objet.create({ organisation: org._id, nom: 'Téléphone' });
    const mar = await Marque.create({ organisation: org._id, nom: 'MarqueX', objet: obj._id });
    const cli = await Client.create({ organisation: org._id, boutique: A._id, nom: 'Client Occasion', phone: '20000009' });
    return { A, catRep, obj, mar, cli };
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

    r = await api('POST', `/ventes-occasion/${v1._id}/encaisser`, rp({ body: { montant: 300, mode: 'CARTE', marquerVendu: true } }));
    check('Dernier paiement (carte) + passage en « vendu »', r.status === 200 && r.body.data.reste === 0 && r.body.data.statut === 'vendu' && !!r.body.data.dateVente, r.body);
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

main().catch((e) => { console.error(e); process.exit(1); });
