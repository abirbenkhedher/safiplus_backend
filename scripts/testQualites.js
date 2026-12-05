/* Test E2E — qualités des pièces (LCD Original / OLED / TFT…). Base ISOLÉE (jamais la base configurée).
 * TEST_MONGODB_URI="mongodb://127.0.0.1:27999/safiteck_test_qualites?replicaSet=rs0" node scripts/testQualites.js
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
  return { status: r.status, body: (r.headers.get('content-type') || '').includes('json') ? await r.json() : null };
};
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

async function seed() {
  await mongoose.connect(URI);
  await mongoose.connection.dropDatabase();
  const M = (n) => req(`src/models/${n}`);
  const [Organisation, Boutique, User, Famille, Categorie, Objet, Marque, Modele, TypeArticle, Status, Client, Reparation] =
    ['Organisation', 'Boutique', 'User', 'Famille', 'Categorie', 'Objet', 'Marque', 'Modele', 'TypeArticle', 'Status', 'Client', 'Reparation'].map(M);
  return runAsSystem(async () => {
    const org = await Organisation.create({ nom: 'Org Q' });
    const A = await Boutique.create({ organisation: org._id, nom: 'Atelier A', code: 'TQA' });
    const mk = (u) => User.create({ password: 'secret123', firstName: u.username, lastName: 'T', ...u });
    const owner = await mk({ username: 'owner_q', role: 'ADMIN', isOwner: true, organisation: org._id });
    await mk({ username: 'stock_q', role: 'REPARATEUR', organisation: org._id, boutiques: [A._id], permissions: ['stock', 'reparations'] });
    const fam = await Famille.create({ organisation: org._id, nom: 'Téléphonie' });
    const cat = await Categorie.create({ organisation: org._id, nom: 'Smartphone', famille: fam._id });
    const obj = await Objet.create({ organisation: org._id, nom: 'Téléphone' });
    const mar = await Marque.create({ organisation: org._id, nom: 'Apple', objet: obj._id });
    const mod = await Modele.create({ organisation: org._id, nom: 'iPhone 11', marque: mar._id });
    const lcd = await TypeArticle.create({ organisation: org._id, nom: 'LCD' });
    const bat = await TypeArticle.create({ organisation: org._id, nom: 'Batterie' });
    const st = await Status.create({ organisation: org._id, label: 'En cours' });
    const cli = await Client.create({ organisation: org._id, boutique: A._id, nom: 'Client Q', phone: '20000009' });
    const rep = await Reparation.create({
      organisation: org._id, boutique: A._id, client: cli._id, categorie: cat._id, objet: obj._id, marque: mar._id, modele: mod._id,
      panneType: ['Ecran'], status: st._id, createdBy: owner._id, prix: 200,
    });
    return { A, cat, obj, mar, mod, lcd, bat, rep };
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
    const T = await login('owner_q');
    const TS = await login('stock_q');
    const o = (extra = {}) => ({ token: T, boutique: S.A._id, ...extra });

    // ---------- Qualités par type d'article ----------
    const mkQ = (nom, typeArticle) => api('POST', '/qualites', o({ body: { nom, typeArticle } }));
    const oled = (await mkQ('OLED', S.lcd._id)).body.data;
    const tft = (await mkQ('TFT', S.lcd._id)).body.data;
    const adapt = (await mkQ('Adaptable', S.bat._id)).body.data;
    check('Qualités créées (LCD : OLED, TFT ; Batterie : Adaptable)', oled?._id && tft?._id && adapt?._id);
    const dbl = await mkQ('oled', S.lcd._id);
    check('Même nom (casse ignorée) : qualité existante renvoyée', dbl.body.existed && String(dbl.body.data._id) === String(oled._id), dbl.body);
    const liste = await api('GET', `/qualites?typeArticle=${S.lcd._id}`, o());
    check('Liste filtrée par type : 2 qualités LCD', liste.body.data?.length === 2, liste.body);

    // ---------- Stock : même pièce, deux qualités ----------
    const base = { categorie: S.cat._id, objet: S.obj._id, typeArticle: S.lcd._id, marque: S.mar._id, modele: S.mod._id, seuilAlerte: 1 };
    const a1 = await api('POST', '/stock', o({ body: { ...base, qualite: oled._id, quantite: 3, prixIndicatif: 180 } }));
    const a2 = await api('POST', '/stock', o({ body: { ...base, qualite: tft._id, quantite: 0, prixIndicatif: 90 } }));
    check('LCD iPhone 11 OLED et TFT : deux articles distincts', a1.status === 201 && a2.status === 201, [a1.body, a2.body]);
    const a3 = await api('POST', '/stock', o({ body: { ...base, qualite: oled._id, quantite: 1 } }));
    check('Même pièce + même qualité : doublon refusé', a3.status === 400, a3.body);
    const a4 = await api('POST', '/stock', o({ body: { ...base, qualite: adapt._id, quantite: 1 } }));
    check("Qualité d'un autre type refusée", a4.status === 400, a4.body);
    const a5 = await api('POST', '/stock', o({ body: { ...base, quantite: 2 } }));
    check('Article sans qualité toujours possible', a5.status === 201, a5.body);

    const filtre = await api('GET', `/stock?qualite=${oled._id}`, o());
    check('Filtre stock par qualité', filtre.body.data?.length === 1 && filtre.body.data[0].qualite?.nom === 'OLED', filtre.body.data?.map((s) => s.qualite));
    const sans = await api('GET', '/stock?qualite=aucune', o());
    check('Filtre « sans qualité »', sans.body.data?.length === 1 && !sans.body.data[0].qualite, sans.body.data?.length);
    const recherche = await api('GET', '/stock?search=oled', o());
    check('Recherche texte trouve la qualité', recherche.body.data?.length === 1, recherche.body.data?.length);
    const refs = await api('GET', '/stock/referentiels', o());
    check('Référentiels du stock : qualités incluses', refs.body.data?.qualites?.length === 3, refs.body.data?.qualites);
    const Stock = req('src/models/Stock');
    check('Nom affiché : « LCD Apple iPhone 11 — OLED »', Stock.nomDe(filtre.body.data[0]) === 'LCD Apple iPhone 11 — OLED', Stock.nomDe(filtre.body.data[0]));

    // ---------- Modification ----------
    const idSans = a5.body.data._id;
    const orig = (await mkQ('Original', S.lcd._id)).body.data;
    let u = await api('PUT', `/stock/${idSans}`, { token: TS, boutique: S.A._id, body: { qualite: tft._id } });
    check('Qualité déjà prise par un autre article : refusée (doublon)', u.status === 400, u.body);
    u = await api('PUT', `/stock/${idSans}`, { token: TS, boutique: S.A._id, body: { qualite: orig._id } });
    check('Donner une qualité à un article qui n\'en a pas (permission stock)', u.status === 200, u.body);
    u = await api('PUT', `/stock/${idSans}`, { token: TS, boutique: S.A._id, body: { qualite: oled._id } });
    check("Changer une qualité déjà donnée : refusé sans « Modifier tous les champs »", u.status === 403, u.body);
    const del = await api('DELETE', `/qualites/${tft._id}`, o());
    check('Supprimer une qualité utilisée : refusé', del.status === 409, del.body);

    // ---------- Colonnes affichées des tableaux (réglage par utilisateur) ----------
    let col = await api('PUT', '/auth/colonnes', { token: TS, body: { tableau: 'reparations', masquees: ['Prix', 'Zone', 'Prix'] } });
    check('Colonnes : enregistrement du réglage', col.status === 200 && col.body.data.masquees.length === 2, col.body);
    await api('PUT', '/auth/colonnes', { token: TS, body: { tableau: '/stock.x$y', masquees: ['TVA'] } });
    col = await api('GET', '/auth/colonnes', { token: TS });
    check('Colonnes : relecture (clé nettoyée, sans « . » ni « $ »)', col.body.data?.reparations?.join() === 'Prix,Zone' && col.body.data?.['/stock_x_y']?.[0] === 'TVA', col.body.data);
    const autre = await api('GET', '/auth/colonnes', { token: T });
    check('Colonnes : propre à chaque utilisateur', !autre.body.data?.reparations, autre.body.data);
    await api('PUT', '/auth/colonnes', { token: TS, body: { tableau: 'reparations', masquees: [] } });
    col = await api('GET', '/auth/colonnes', { token: TS });
    check('Colonnes : « Tout afficher » efface le réglage', !col.body.data?.reparations && !!col.body.data?.['/stock_x_y'], col.body.data);

    // ---------- ✅ Nouveautés lues (message de l'assistant) : gardées sur le compte ----------
    let nv = await api('GET', '/auth/nouveautes', { token: TS });
    check('Nouveautés : rien de lu au départ', nv.status === 200 && Array.isArray(nv.body.data?.vues) && nv.body.data.vues.length === 0, nv.body);
    await api('POST', '/auth/nouveautes/vues', { token: TS, body: { ids: ['prime-benefice-cloture', 'prime-benefice-cloture', 'MAUVAIS id$'] } });
    nv = await api('GET', '/auth/nouveautes', { token: TS });
    const nvAutre = await api('GET', '/auth/nouveautes', { token: T });
    check('Nouveautés : « Compris » gardé pour cet utilisateur seulement (sans doublon ni id invalide)',
      JSON.stringify(nv.body.data?.vues) === '["prime-benefice-cloture"]' && nvAutre.body.data?.vues?.length === 0, { a: nv.body.data, b: nvAutre.body.data });
    nv = await api('POST', '/auth/nouveautes/vues', { token: TS, body: { ids: [] } });
    check('Nouveautés : liste vide refusée', nv.status === 400, nv.status);

    // ---------- Réparation : la pièce consommée garde sa qualité ----------
    const c = await api('POST', '/stock/consommer', o({ body: { reparationId: S.rep._id, stockId: a1.body.data._id, quantite: 1 } }));
    check('Consommation de la pièce OLED', c.status === 200 || c.status === 201, c.body);
    const Reparation = req('src/models/Reparation');
    const rep = await runAsSystem(async () => Reparation.findById(S.rep._id).lean().exec());
    check('Snapshot de la pièce : qualité OLED enregistrée', rep.piecesStock?.[0]?.snapshot?.qualite === 'OLED', rep.piecesStock?.[0]?.snapshot);
  } catch (e) {
    check('Exception', false, e.stack);
  } finally {
    server.kill();
    await mongoose.disconnect();
  }
  const ko = results.filter((r) => !r.ok);
  console.log(`\n${results.length - ko.length}/${results.length} OK`);
  if (ko.length) console.log(logs.slice(-3000));
  process.exit(ko.length ? 1 : 0);
}
main();
