/* Test — recherche qui tolère les fautes (articles et clients). Base ISOLÉE (jamais la base configurée).
 * npm test -- recherche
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
const PORT = 5991;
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
const ilYa = (n) => { const d = new Date(); d.setDate(d.getDate() - n); d.setHours(11, 0, 0, 0); return d; };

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
  const [Organisation, Boutique, User, Stock, Client, Famille, Categorie, TypeArticle] = ['Organisation', 'Boutique', 'User', 'Stock', 'Client', 'Famille', 'Categorie', 'TypeArticle'].map(M);
  return runAsSystem(async () => {
    const org = await Organisation.create({ nom: 'Org Recherche' });
    const A = await Boutique.create({ organisation: org._id, nom: 'Centre', code: 'CEN' });
    const B = await Boutique.create({ organisation: org._id, nom: 'Nord', code: 'NRD' });
    const owner = await User.create({ username: 'owner_q', password: 'secret123', firstName: 'Patron', lastName: 'Q', role: 'ADMIN', isOwner: true, organisation: org._id });
    const fam = await Famille.create({ organisation: org._id, nom: 'Divers' });
    const cat = await Categorie.create({ organisation: org._id, nom: 'Divers', famille: fam._id });
    const typ = await TypeArticle.create({ organisation: org._id, nom: 'Divers' });
    const art = (boutique, designation, code, reference) => Stock.create({ organisation: org._id, boutique, categorie: cat._id, typeArticle: typ._id, designation, code, reference, usage: 'vente', quantite: 5, prixVente: 50, createdBy: owner._id });
    await art(A._id, 'Écran iPhone 11 OLED', '6190000000011', 'EC-011');
    await art(A._id, 'Écran iPhone 12', '6190000000012', 'EC-012');
    await art(A._id, 'Batterie Samsung A52', '6190000000052', 'BA-052');
    await art(A._id, 'Chargeur 45W Samsung', '6190000000045', 'CH-045');
    await art(A._id, 'Kitman Bluetooth', '6190000000099', 'KI-099');
    await art(A._id, 'Afficheur Huawei Y9', '6190000000009', 'AF-009');
    await art(B._id, 'Écran iPhone 11 OLED', '6190000000011', 'EC-011');
    const cli = (nom, phone) => Client.create({ organisation: org._id, boutique: A._id, nom, phone });
    await cli('Mohamed Ben Ali', '20111111');
    await cli('Youssef Trabelsi', '20222222');
    await cli('Leila Gharbi', '20333333');
    return { A, B };
  });
}

async function main() {
  // 1. Correcteur seul (sans serveur)
  const { rechercheTolerante, distance } = req('src/utils/rechercheTolerante');
  const { filtrerArticles } = req('src/utils/rechercheArticle');
  const L = ['Écran iPhone 11 OLED', 'Écran iPhone 12', 'Batterie Samsung A52', 'Kitman Bluetooth', 'Coque iPhone 11 silicone', 'Afficheur Huawei Y9', 'Xiaomi Redmi Note 10'].map((d) => ({ d }));
  const ch = (a) => ({ texte: a.d });
  const t = (q) => rechercheTolerante(L, q, ch, (a) => a.d);
  const noms = (q) => t(q).resultats.map((a) => a.d);
  check('Distance : transposition = 1 faute', distance('samsnug', 'samsung') === 1 && distance('ecran', 'ecran') === 0, distance('samsnug', 'samsung'));
  check('« ecran ayfoun 11 » → Écran iPhone 11 (derja)', JSON.stringify(noms('ecran ayfoun 11')) === '["Écran iPhone 11 OLED"]' && t('ecran ayfoun 11').correction === 'ecran iPhone 11', t('ecran ayfoun 11'));
  check('« chacha iphone 12 » → Écran iPhone 12', JSON.stringify(noms('chacha iphone 12')) === '["Écran iPhone 12"]', noms('chacha iphone 12'));
  check('« samsong batri » → Batterie Samsung', JSON.stringify(noms('samsong batri')) === '["Batterie Samsung A52"]', noms('samsong batri'));
  check('Synonyme : « ecouteur » → Kitman, « ecran huawei » → Afficheur', noms('ecouteur')[0] === 'Kitman Bluetooth' && noms('ecran huawei')[0] === 'Afficheur Huawei Y9', [noms('ecouteur'), noms('ecran huawei')]);
  check('Faute de frappe : « koke ifone » → Coque iPhone, « chaomi » → Xiaomi', noms('koke ifone')[0] === 'Coque iPhone 11 silicone' && noms('chaomi')[0] === 'Xiaomi Redmi Note 10', [noms('koke ifone'), noms('chaomi')]);
  check('Les nombres ne sont jamais corrigés : « iphone 13 » ne donne rien', noms('iphone 13').length === 0, noms('iphone 13'));
  check('Mot inconnu ignoré et signalé', t('ecran iphone 11 xyzw').ignores[0] === 'xyzw' && noms('ecran iphone 11 xyzw').length === 1, t('ecran iphone 11 xyzw'));
  check('Rien de proche : rien (« zzzz », « 11 » seul)', !noms('zzzz').length && !noms('11').length, [noms('zzzz'), noms('11')]);
  const info = {};
  const exact = filtrerArticles(L, 'ecran iphone', ch, (a) => a.d, info);
  check('Recherche normale inchangée quand elle trouve (pas de correction)', exact.length === 2 && !info.correction, { exact, info });
  filtrerArticles(L, 'ecran ayfoun', ch, (a) => a.d, info);
  check('filtrerArticles : secours automatique + correction rendue', info.correction === 'ecran iPhone', info);

  // 2. Par l'API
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
    const b = (await api('POST', '/auth/login', { body: { username: 'owner_q', password: 'secret123' } })).body;
    const T = b.accessToken || b.token || b.data?.accessToken;
    const o = { token: T, boutique: S.A._id };
    const q = encodeURIComponent;

    let r = await api('GET', `/ventes/comptoir/articles?search=${q('ecran ayfoun 11')}`, o);
    check('Comptoir : « ecran ayfoun 11 » → Écran iPhone 11 + correction', r.status === 200 && r.body?.data?.length === 1 && r.body.data[0].designation === 'Écran iPhone 11 OLED' && r.body.correction === 'ecran iPhone 11', r.body);
    r = await api('GET', `/ventes/comptoir/articles?search=${q('chargeur samsung')}`, o);
    check('Comptoir : recherche juste → pas de correction', r.body?.data?.length === 1 && !r.body.correction, r.body);
    r = await api('GET', `/ventes/comptoir/articles?search=${q('6190000000077')}`, o);
    check('Comptoir : code-barres inconnu → rien (jamais un article « proche »)', r.body?.data?.length === 0, r.body);
    r = await api('GET', `/stock?search=${q('batri samsong')}`, o);
    check('Liste du stock : « batri samsong » → Batterie Samsung A52', r.status === 200 && r.body?.data?.length === 1 && /Batterie Samsung/.test(r.body.data[0].designation) && r.body.correction, r.body);
    r = await api('GET', `/stock/boutiques/disponibilite?search=${q('chacha ayfon 11')}`, o);
    const g = r.body?.data?.articles?.[0];
    check('Stock des boutiques : « chacha ayfon 11 » → Écran iPhone 11 dans les 2 boutiques', r.status === 200 && r.body.data.articles.length === 1 && Object.keys(g?.parBoutique || {}).length === 2 && r.body.data.correction, r.body?.data);
    r = await api('GET', `/clients?search=${q('mouhamed')}`, o);
    check('Clients : « mouhamed » → Mohamed Ben Ali + correction', r.status === 200 && r.body?.data?.length === 1 && r.body.data[0].nom === 'Mohamed Ben Ali' && r.body.correction, r.body);
    r = await api('GET', `/clients?search=${q('yousef trablsi')}&avecCompte=1`, o);
    check('Clients (avec compte) : « yousef trablsi » → Youssef Trabelsi', r.body?.data?.length === 1 && r.body.data[0].nom === 'Youssef Trabelsi' && r.body.correction, r.body);
    r = await api('GET', `/clients?search=${q('leila')}`, o);
    check('Clients : recherche juste → pas de correction', r.body?.data?.length === 1 && !r.body.correction, r.body);
    r = await api('GET', `/clients?search=${q('20999999')}`, o);
    check('Clients : numéro inconnu → rien', r.body?.data?.length === 0, r.body);
  } catch (e) {
    check('Exception', false, e.stack);
  } finally {
    server.kill();
    await mongoose.disconnect();
  }
  const ko = results.filter((x) => !x.ok);
  console.log(`\n${results.length - ko.length}/${results.length} OK`);
  if (ko.length) console.log(logs.slice(-3000));
  process.exit(ko.length ? 1 : 0);
}
main();
