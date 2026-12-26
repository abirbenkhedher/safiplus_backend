/* Test E2E limite de crédit client par employé — base ISOLÉE (jamais la base configurée). */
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
const PORT = 5993;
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
  const [Organisation, Boutique, User, Famille, Categorie, Objet, Marque, Client, Status] =
    ['Organisation', 'Boutique', 'User', 'Famille', 'Categorie', 'Objet', 'Marque', 'Client', 'Status'].map(M);
  return runAsSystem(async () => {
    const org = await Organisation.create({ nom: 'Org Crédit' });
    const A = await Boutique.create({ organisation: org._id, nom: 'Atelier A', code: 'TSCA' });
    const mk = (u) => User.create({ password: 'secret123', firstName: u.username, lastName: 'T', ...u });
    await mk({ username: 'owner_c', role: 'ADMIN', isOwner: true, organisation: org._id });
    const emp = await mk({
      username: 'ahmed_c', role: 'COMMERCIAL', organisation: org._id, boutiques: [A._id],
      permissions: ['mon_dashboard', 'reparations', 'ventes_occasion', 'clients'],
    });
    const fam = await Famille.create({ organisation: org._id, nom: 'GSM' });
    const cat = await Categorie.create({ organisation: org._id, nom: 'GSM-LCD', famille: fam._id });
    const obj = await Objet.create({ organisation: org._id, nom: 'Téléphone' });
    const mar = await Marque.create({ organisation: org._id, nom: 'MarqueX', objet: obj._id });
    const cli = await Client.create({ organisation: org._id, boutique: A._id, nom: 'Client Crédit', phone: '20000019' });
    const stCours = await Status.create({ organisation: org._id, label: 'EN COURS' });
    const stSortie = await Status.create({ organisation: org._id, label: 'SORTIE REPARE' });
    // ✅ La sortie se fait depuis « Réparé » (avec réparateur), jamais directement depuis « En cours »
    const stRepare = await Status.create({ organisation: org._id, label: 'REPARE' });
    return { A, emp, cat, obj, mar, cli, stCours, stSortie, stRepare };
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
    const T = await login('owner_c');
    const tE = await login('ahmed_c');
    check('Logins', T && tE);
    const A = String(S.A._id);
    const o = (extra = {}) => ({ token: T, boutique: A, ...extra });
    const e = (extra = {}) => ({ token: tE, boutique: A, ...extra });
    const empId = String(S.emp._id);

    // ---------- Réglage de la limite ----------
    let r = await api('GET', '/users/credits/me', e());
    check('Sans limite : plafond null', r.status === 200 && r.body.data.plafond === null && r.body.data.utilise === 0, r.body);
    r = await api('PUT', `/users/${empId}`, o({ body: { plafondCredit: 200 } }));
    check('Admin : limite 200 DT enregistrée', r.status === 200 && r.body.data.plafondCredit === 200, r.body);
    r = await api('GET', '/users/credits/me', e());
    check('Employé : plafond 200, utilisé 0, reste 200', r.body.data?.plafond === 200 && r.body.data.reste === 200, r.body);
    r = await api('GET', '/users/credits', e());
    check('Liste des limites : réservée aux administrateurs', r.status === 403, r.body);

    await api('POST', '/caisse/ouvrir', o({ body: { fondInitial: 0 } }));
    await api('POST', '/caisse/ouvrir', e({ body: { fondInitial: 0 } }));

    // ---------- Vente occasion ----------
    r = await api('GET', '/ventes-occasion/referentiel', o());
    const catOcc = (r.body.data?.categories || [])[0]?._id;
    const vo = { client: S.cli._id, categorie: catOcc, objet: S.obj._id, marque: S.mar._id, etat: 'État neuf' };
    r = await api('POST', '/ventes-occasion', e({ body: { ...vo, prix: 150, statut: 'vendu', echeances: [{ date: jour(30), montant: 150 }] } }));
    const vo1 = r.body.data;
    check('Occasion remise à crédit (150) : acceptée', r.status === 201, r.body);
    r = await api('GET', '/users/credits/me', e());
    check('Utilisé 150, reste 50', r.body.data?.utilise === 150 && r.body.data.reste === 50, r.body);
    r = await api('POST', '/ventes-occasion', e({ body: { ...vo, prix: 100, statut: 'vendu', echeances: [{ date: jour(30), montant: 100 }] } }));
    check('Occasion à crédit 100 (dépasse 200) : bloquée PLAFOND_CREDIT', r.status === 409 && r.body.code === 'PLAFOND_CREDIT' && /reste 50|il reste 50/.test(r.body.message), r.body);
    r = await api('POST', '/ventes-occasion', e({ body: { ...vo, prix: 100, statut: 'reserve', echeances: [{ date: jour(30), montant: 100 }] } }));
    check('Réservation (appareil gardé) : pas un crédit, acceptée', r.status === 201, r.body);
    const voRes = r.body.data;
    r = await api('PUT', `/ventes-occasion/${voRes._id}`, e({ body: { statut: 'vendu' } }));
    check('Passer la réservation en « Vendu » avec 100 de reste : bloqué', r.status === 409 && r.body.code === 'PLAFOND_CREDIT', r.body);

    // ---------- Réparation ----------
    const rep = { client: S.cli._id, categorie: S.cat._id, objet: S.obj._id, marque: S.mar._id, panneType: ['Ecran'], status: S.stRepare._id, reparateur: S.emp._id };
    r = await api('POST', '/reparations', e({ body: { ...rep, prix: 80, acompte: 30 } }));
    const rep1 = r.body.data;
    check('Réparation créée (reste 50)', r.status === 201, r.body);
    r = await api('PATCH', `/reparations/${rep1._id}/status`, e({ body: { status: S.stSortie._id } }));
    check('Sortie avec 50 de reste (= reste de la limite) : acceptée', r.status === 200, r.body);
    await wait(300);
    r = await api('GET', '/users/credits/me', e());
    check('Limite atteinte : utilisé 200, reste 0, atteint', r.body.data?.utilise === 200 && r.body.data.reste === 0 && r.body.data.atteint === true, r.body);
    r = await api('POST', '/reparations', e({ body: { ...rep, prix: 40, acompte: 30 } }));
    const rep2 = r.body.data;
    r = await api('PATCH', `/reparations/${rep2._id}/status`, e({ body: { status: S.stSortie._id } }));
    check('Sortie avec 10 de reste (limite atteinte) : bloquée', r.status === 409 && r.body.code === 'PLAFOND_CREDIT', r.body);
    r = await api('PUT', `/reparations/${rep2._id}`, e({ body: { status: S.stSortie._id } }));
    check('Même blocage par « Modifier »', r.status === 409 && r.body.code === 'PLAFOND_CREDIT', r.body);
    r = await api('POST', '/reparations', e({ body: { ...rep, status: S.stSortie._id, prix: 40, acompte: 0 } }));
    check('Créée directement « Sortie » avec un reste : bloquée', r.status === 409, r.body);
    r = await api('POST', '/reparations', e({ body: { ...rep, prix: 40, acompte: 40 } }));
    r = await api('PATCH', `/reparations/${r.body.data?._id}/status`, e({ body: { status: S.stSortie._id } }));
    check('Sortie tout payé : toujours possible', r.status === 200, r.body);

    // ---------- ✅ Le client paie : la limite se libère ----------
    r = await api('POST', `/ventes-occasion/${vo1._id}/encaisser`, e({ body: { montant: 100, mode: 'ESPECES' } }));
    check('Le client occasion paie 100 sur 150', r.status === 200 && r.body.data.reste === 50, r.body);
    r = await api('GET', '/users/credits/me', e());
    check('Limite libérée : encore dû 100, reste 100, plus atteinte', r.body.data?.utilise === 100 && r.body.data.reste === 100 && r.body.data.atteint === false, r.body);
    r = await api('POST', '/ventes-occasion', e({ body: { ...vo, prix: 100, statut: 'vendu', echeances: [{ date: jour(30), montant: 100 }] } }));
    check('Nouveau crédit de 100 : de nouveau accepté', r.status === 201, r.body);
    r = await api('POST', '/ventes-occasion', e({ body: { ...vo, prix: 10, statut: 'vendu', echeances: [{ date: jour(30), montant: 10 }] } }));
    check('Puis 10 de plus : bloqué (encore dû 200)', r.status === 409 && r.body.code === 'PLAFOND_CREDIT', r.body);

    // ---------- Alerte admin (une seule fois) ----------
    r = await api('GET', '/users/credits/alertes', e());
    check('Alertes : réservées aux administrateurs', r.status === 403, r.body);
    r = await api('GET', '/users/credits/alertes', o());
    const al = r.body.data || [];
    check('Admin : 1 alerte « ahmed_c a atteint sa limite »', r.status === 200 && al.length === 1 && al[0].nom.startsWith('ahmed_c') && al[0].utilise === 200, r.body);
    r = await api('POST', '/users/credits/alertes/vu', o({ body: { ids: al.map((x) => x._id) } }));
    r = await api('GET', '/users/credits/alertes', o());
    check('Alerte vue : elle ne revient plus', r.body.data?.length === 0, r.body);

    // ---------- Admin non limité ----------
    r = await api('POST', '/ventes-occasion', o({ body: { ...vo, prix: 900, statut: 'vendu', echeances: [{ date: jour(30), montant: 900 }] } }));
    check('Administrateur : jamais limité', r.status === 201, r.body);

    // ---------- Tableau de bord ----------
    r = await api('GET', '/dashboard/me', e());
    const c = r.body.data?.credit;
    check('Mon tableau de bord : marge de crédit (200 / 200, 3 crédits, accordé et encore dû)', r.status === 200 && c?.plafond === 200 && c.utilise === 200 && c.reste === 0 && c.derniers?.length === 3
      && c.derniers.some((x) => x.montant === 150 && x.du === 50), c || r.body);
    r = await api('GET', `/users/${empId}/credits`, o());
    check('Admin : détail des crédits de l\'employé', r.status === 200 && r.body.data.detail.length === 3, r.body);

    // ---------- Annulation / limite relevée ----------
    r = await api('POST', `/ventes-occasion/${vo1._id}/annuler`, e({ body: { motif: 'Client a rendu l\'appareil' } }));
    await wait(300);
    r = await api('GET', '/users/credits/me', e());
    check('Vente annulée : son crédit ne compte plus (encore dû 150)', r.body.data?.utilise === 150 && r.body.data.reste === 50, r.body);
    r = await api('PUT', `/reparations/${rep1._id}`, e({ body: { acompte: 80 } }));
    check('Le client de la réparation paie son reste (50)', r.status === 200, r.body);
    r = await api('GET', '/users/credits/me', e());
    check('Limite libérée : encore dû 100', r.body.data?.utilise === 100 && r.body.data.reste === 100, r.body);

    // ---------- ✅ L'alerte revient : limite libérée puis de nouveau atteinte ----------
    r = await api('GET', '/users/credits/alertes', o());
    check('Limite libérée : pas d\'alerte', r.body.data?.length === 0, r.body);
    r = await api('POST', '/ventes-occasion', e({ body: { ...vo, prix: 100, statut: 'vendu', echeances: [{ date: jour(30), montant: 100 }] } }));
    check('Nouveau crédit 100 : limite de nouveau atteinte', r.status === 201, r.body);
    const voAtteinte = r.body.data;
    await wait(300);
    r = await api('GET', '/users/credits/alertes', o());
    check('Nouvelle atteinte : l\'alerte revient pour l\'admin', r.body.data?.length === 1 && r.body.data[0].utilise === 200, r.body);
    await api('POST', '/users/credits/alertes/vu', o({ body: { ids: (r.body.data || []).map((x) => x._id) } }));

    // ---------- ✅ Crédit d'une année précédente encore impayé : il bloque aussi ----------
    await api('POST', `/ventes-occasion/${voAtteinte._id}/annuler`, e({ body: { motif: 'test' } }));
    await runAsSystem(() => req('src/models/CreditEmploye').create({
      organisation: S.A.organisation, user: S.emp._id, annee: new Date().getFullYear() - 1, date: new Date(Date.now() - 400 * 864e5),
      source: 'vente', ref: new mongoose.Types.ObjectId(), numero: 'TK-ANCIEN', montant: 70,
    }));
    r = await api('GET', '/users/credits/me', e());
    check('Crédit de l\'an dernier impayé (70) compté : encore dû 170', r.body.data?.utilise === 170 && r.body.data.reste === 30, r.body);
    r = await api('POST', '/ventes-occasion', e({ body: { ...vo, prix: 50, statut: 'vendu', echeances: [{ date: jour(30), montant: 50 }] } }));
    check('Crédit de 50 : bloqué à cause de l\'ancien crédit', r.status === 409 && r.body.code === 'PLAFOND_CREDIT', r.body);
    r = await api('PUT', `/users/${empId}`, o({ body: { plafondCredit: 40 } }));
    await wait(300);
    r = await api('GET', '/users/credits/alertes', o());
    check('Limite baissée sous l\'utilisé : nouvelle alerte', r.body.data?.length === 1, r.body);
    r = await api('PUT', `/users/${empId}`, o({ body: { plafondCredit: '' } }));
    r = await api('GET', '/users/credits/me', e());
    check('Limite effacée : plus de limite', r.body.data?.plafond === null, r.body);
  } catch (err) {
    console.error(err);
    check('Exception', false, err.message);
  } finally {
    server.kill();
    await mongoose.disconnect().catch(() => {});
  }
  const ko = results.filter((x) => !x.ok).length;
  if (ko) console.log(serverErr.split('\n').filter((l) => /error|Erreur/i.test(l)).slice(-15).join('\n'));
  console.log(`\n${results.length - ko}/${results.length} OK`);
  process.exit(ko ? 1 : 0);
}

main();
