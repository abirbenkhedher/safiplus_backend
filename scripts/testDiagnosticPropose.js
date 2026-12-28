/* Test E2E — diagnostic et prix proposés à la réception. Base ISOLÉE (jamais la base configurée).
 * npm test -- diagnostic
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
const api = async (method, url, { token, boutique, body } = {}) => {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (boutique) headers['X-Boutique-Id'] = String(boutique);
  const r = await fetch(BASE + url, { method, headers, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, body: (r.headers.get('content-type') || '').includes('json') ? await r.json() : null };
};
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const ilYa = (jours) => new Date(Date.now() - jours * 86400000);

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
  const [Organisation, Boutique, User, Famille, Categorie, Objet, Marque, Modele, TypeArticle, Qualite, Status, Client, Reparation, Stock] =
    ['Organisation', 'Boutique', 'User', 'Famille', 'Categorie', 'Objet', 'Marque', 'Modele', 'TypeArticle', 'Qualite', 'Status', 'Client', 'Reparation', 'Stock'].map(M);
  return runAsSystem(async () => {
    const org = await Organisation.create({ nom: 'Org D' });
    const A = await Boutique.create({ organisation: org._id, nom: 'Atelier A', code: 'TDA' });
    const B = await Boutique.create({ organisation: org._id, nom: 'Atelier B', code: 'TDB' });
    const mk = (u) => User.create({ password: 'secret123', firstName: u.username, lastName: 'T', ...u });
    const owner = await mk({ username: 'owner_d', role: 'ADMIN', isOwner: true, organisation: org._id });
    await mk({ username: 'rep_d', role: 'REPARATEUR', organisation: org._id, boutiques: [A._id], permissions: ['reparations'] });
    await mk({ username: 'caisse_d', role: 'REPARATEUR', organisation: org._id, boutiques: [A._id], permissions: ['stock'] });
    const fam = await Famille.create({ organisation: org._id, nom: 'Téléphonie' });
    const cat = await Categorie.create({ organisation: org._id, nom: 'Smartphone', famille: fam._id });
    const tel = await Objet.create({ organisation: org._id, nom: 'Téléphone' });
    const apple = await Marque.create({ organisation: org._id, nom: 'Apple', objet: tel._id });
    const sams = await Marque.create({ organisation: org._id, nom: 'Samsung', objet: tel._id });
    const ip11 = await Modele.create({ organisation: org._id, nom: 'iPhone 11', marque: apple._id });
    const ip12 = await Modele.create({ organisation: org._id, nom: 'iPhone 12', marque: apple._id });
    const a12 = await Modele.create({ organisation: org._id, nom: 'A12', marque: sams._id });
    const lcd = await TypeArticle.create({ organisation: org._id, nom: 'LCD' });
    const oled = await Qualite.create({ organisation: org._id, nom: 'OLED', typeArticle: lcd._id });
    const sortie = await Status.create({ organisation: org._id, label: 'Sortie réparé' });
    const nonRep = await Status.create({ organisation: org._id, label: 'Non réparé' });
    const enCours = await Status.create({ organisation: org._id, label: 'En cours' });
    const cliA = await Client.create({ organisation: org._id, boutique: A._id, nom: 'Client A', phone: '20000011' });
    const cliB = await Client.create({ organisation: org._id, boutique: B._id, nom: 'Client B', phone: '20000012' });
    const lcdA = await Stock.create({ organisation: org._id, boutique: A._id, categorie: cat._id, objet: tel._id, typeArticle: lcd._id, marque: apple._id, modele: ip11._id, qualite: oled._id, quantite: 3, createdBy: owner._id });
    const lcdB = await Stock.create({ organisation: org._id, boutique: B._id, categorie: cat._id, objet: tel._id, typeArticle: lcd._id, marque: sams._id, modele: a12._id, quantite: 0, createdBy: owner._id });

    const piece = (stock) => [{ stock: stock._id, quantite: 1, consommePar: owner._id, statut: 'consomme', snapshot: { typeArticle: 'LCD', qualite: stock.qualite ? 'OLED' : '', modele: '' } }];
    const rep = ({ boutique = A, client = cliA, marque = apple, modele = ip11, pannes = ['Écran cassé'], prix, jours = 1, status = sortie, pieces = [], extra = {} }) => Reparation.create({
      organisation: org._id, boutique: boutique._id, client: client._id, categorie: cat._id, objet: tel._id, marque: marque._id, modele: modele._id,
      panneType: pannes, status: status._id, createdBy: owner._id, prix,
      dateReception: ilYa(30), dateFinReelle: status === enCours ? null : new Date(ilYa(30).getTime() + jours * 86400000), piecesStock: pieces, ...extra,
    });
    const r1 = await rep({ prix: 150, jours: 1, pieces: piece(lcdA) });
    await rep({ prix: 160, jours: 1, pieces: piece(lcdA), extra: { diagnosticImprevus: { imprevus: [{ description: 'Nappe', prixSupplementaire: 20, accepte: true }, { description: 'Vitre', prixSupplementaire: 50, accepte: false }] } } });
    await rep({ prix: 170, jours: 2, pieces: piece(lcdA) });
    await rep({ prix: 200, jours: 3, pieces: piece(lcdA) });
    await rep({ prix: 0, status: nonRep, extra: { isReparable: false } });
    // Ignorés : SAV, supprimé, en cours
    await rep({ prix: 999, extra: { isSAV: true } });
    await rep({ prix: 999, extra: { isDeleted: true } });
    await rep({ prix: 999, status: enCours });
    // Autres pannes
    await rep({ prix: 60, pannes: ['Batterie'] });
    await rep({ prix: 60, pannes: ['Batterie'] });
    await rep({ prix: 220, pannes: ['Batterie', 'Écran cassé'] });
    // Boutique B : Samsung A12
    for (let i = 0; i < 4; i++) await rep({ boutique: B, client: cliB, marque: sams, modele: a12, prix: 90, jours: 2, pieces: piece(lcdB) });
    return { A, B, tel, apple, sams, ip11, ip12, a12, r1 };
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
    const TR = await login('rep_d');
    const TC = await login('caisse_d');
    const q = (p) => '/reparations/diagnostic-propose?' + new URLSearchParams(Object.fromEntries(Object.entries(p).filter(([, v]) => v != null).map(([k, v]) => [k, String(v)])));
    const get = (p, token = T, boutique = S.A._id) => api('GET', q(p), { token, boutique });

    // ---------- Même modèle + même panne ----------
    let r = await get({ objet: S.tel._id, marque: S.apple._id, modele: S.ip11._id, pannes: 'Écran cassé' });
    let d = r.body?.data;
    check('iPhone 11 écran : niveau modèle, boutique, 5 cas (SAV/supprimé/en cours ignorés)', r.status === 200 && d?.niveau === 'modele' && d.portee === 'boutique' && d.nbCas === 5 && d.fiable, d);
    check('Prix habituel = médiane des réparés, imprévu accepté compris (175 DT, 165–185)', d?.prix?.habituel === 175 && d.prix.min === 165 && d.prix.max === 185 && d.prix.nb === 4, d?.prix);
    check('Taux de réussite 80 % (1 non réparé)', d?.tauxReussite === 80 && d.nbRepares === 4, d);
    check('Délai médian 1,5 jour', d?.delaiJours === 1.5, d?.delaiJours);
    check('Pièce habituelle : LCD OLED 100 %, 3 en stock', d?.pieces?.length === 1 && d.pieces[0].typeArticle === 'LCD' && d.pieces[0].qualite === 'OLED' && d.pieces[0].pourcentage === 100 && d.pieces[0].enStock === 3, d?.pieces);
    check('Libellé : Apple iPhone 11', d?.libelle === 'Apple iPhone 11', d?.libelle);

    r = await get({ objet: S.tel._id, marque: S.apple._id, modele: S.ip11._id, pannes: 'ECRAN CASSE' });
    check('Panne sans accents ni casse : même résultat', r.body?.data?.nbCas === 5, r.body);

    r = await get({ objet: S.tel._id, marque: S.apple._id, modele: S.ip11._id, pannes: 'Écran cassé', exclure: S.r1._id });
    check('Le dossier en cours de modification est exclu', r.body?.data?.nbCas === 4, r.body?.data?.nbCas);

    // ---------- Modèle sans historique → marque ----------
    r = await get({ objet: S.tel._id, marque: S.apple._id, modele: S.ip12._id, pannes: 'Écran cassé' });
    d = r.body?.data;
    check('iPhone 12 sans historique : niveau marque (Téléphone Apple)', d?.niveau === 'marque' && d.nbCas === 5 && d.libelle === 'Téléphone Apple', d);
    check('Niveau marque : stock compté pour le modèle demandé (0 pour iPhone 12)', d?.pieces?.[0]?.enStock === 0, d?.pieces);

    // ---------- Pas de cas dans la boutique → autres boutiques ----------
    r = await get({ objet: S.tel._id, marque: S.sams._id, modele: S.a12._id, pannes: 'Écran cassé' });
    d = r.body?.data;
    check('Samsung A12 : cas pris dans les autres boutiques (organisation), 90 DT', d?.portee === 'organisation' && d.niveau === 'modele' && d.nbCas === 4 && d.prix?.habituel === 90, d);
    check('Stock affiché = boutique courante (0)', d?.pieces?.[0]?.enStock === 0, d?.pieces);

    r = await get({ objet: S.tel._id, marque: S.sams._id, modele: S.a12._id, pannes: 'Écran cassé' }, TR);
    d = r.body?.data;
    check('Employé limité à la boutique A : jamais les dossiers de B', r.status === 200 && d?.portee === 'boutique' && d.niveau === 'objet', d);

    // ---------- Plusieurs pannes ----------
    r = await get({ objet: S.tel._id, marque: S.apple._id, modele: S.ip11._id, pannes: 'Batterie|Écran cassé' });
    d = r.body?.data;
    check('Écran + batterie : 1 seul cas, marqué peu fiable, 220 DT', d?.nbCas === 1 && d.fiable === false && d.prix?.habituel === 220, d);
    r = await get({ objet: S.tel._id, marque: S.apple._id, modele: S.ip11._id, pannes: 'Batterie' });
    check('Batterie seule : 2 cas exacts (le dossier écran + batterie compté à part)', r.body?.data?.nbCas === 2 && r.body.data.fiable === false && r.body.data.prix?.habituel === 60, r.body?.data);

    // ---------- Cas limites ----------
    r = await get({ objet: S.tel._id, marque: S.apple._id, modele: S.ip11._id, pannes: 'Micro' });
    check('Panne jamais vue : aucune proposition (null)', r.status === 200 && r.body?.data === null, r.body);
    r = await get({ marque: S.apple._id, pannes: 'Écran cassé' });
    check('Sans objet : null', r.status === 200 && r.body?.data === null, r.body);
    r = await get({ objet: S.tel._id, pannes: '' });
    check('Sans panne : null', r.status === 200 && r.body?.data === null, r.body);
    r = await get({ objet: 'pas-un-id', marque: 'x', modele: 'y', pannes: 'Écran cassé' });
    check('Identifiants invalides : null, pas d\'erreur', r.status === 200 && r.body?.data === null, r.body);
    r = await get({ objet: S.tel._id, pannes: 'Écran cassé' }, TC);
    check('Sans la permission réparations : refusé', r.status === 403, r.status);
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
