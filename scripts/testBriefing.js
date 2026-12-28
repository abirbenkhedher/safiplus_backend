/* Test E2E — briefing du matin. Base ISOLÉE (jamais la base configurée).
 * npm test -- briefing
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
const PORT = 5989;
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
/** Il y a n jours, à h heures. */
const jourA = (n, h = 10) => { const d = new Date(); d.setDate(d.getDate() - n); d.setHours(h, 0, 0, 0); return d; };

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
  const [Organisation, Boutique, User, Famille, Categorie, Objet, Marque, TypeArticle, Status, Client, Reparation, Stock, DocumentVente, SessionCaisse] =
    ['Organisation', 'Boutique', 'User', 'Famille', 'Categorie', 'Objet', 'Marque', 'TypeArticle', 'Status', 'Client', 'Reparation', 'Stock', 'DocumentVente', 'SessionCaisse'].map(M);
  return runAsSystem(async () => {
    const org = await Organisation.create({ nom: 'Org B' });
    const A = await Boutique.create({ organisation: org._id, nom: 'Atelier B', code: 'TBA' });
    const mk = (u) => User.create({ password: 'secret123', lastName: 'T', ...u });
    const owner = await mk({ username: 'owner_b', firstName: 'Karim', role: 'ADMIN', isOwner: true, organisation: org._id });
    const ali = await mk({ username: 'ali_b', firstName: 'Ali', role: 'COMMERCIAL', organisation: org._id, boutiques: [A._id], permissions: ['ventes', 'reparations'] });
    const fam = await Famille.create({ organisation: org._id, nom: 'Téléphonie' });
    const cat = await Categorie.create({ organisation: org._id, nom: 'Smartphone', famille: fam._id });
    const obj = await Objet.create({ organisation: org._id, nom: 'Téléphone' });
    const mar = await Marque.create({ organisation: org._id, nom: 'Apple', objet: obj._id });
    const ta = await TypeArticle.create({ organisation: org._id, nom: 'Verre trempé' });
    const enCours = await Status.create({ organisation: org._id, label: 'En cours' });
    const repare = await Status.create({ organisation: org._id, label: 'Réparé' });
    const sortie = await Status.create({ organisation: org._id, label: 'Sortie réparé' });
    const cli = await Client.create({ organisation: org._id, boutique: A._id, nom: 'Client B', phone: '20000031' });
    const art = (designation, quantite) => Stock.create({ organisation: org._id, boutique: A._id, categorie: cat._id, typeArticle: ta._id, marque: mar._id, quantite, createdBy: owner._id, designation });
    const verre = await art('Verre trempé iPhone 13', 2);
    const coque = await art('Coque iPhone 13', 0);
    await art('Câble USB-C', 50);

    let n = 0;
    const vente = async ({ prix = 100, date = jourA(1), type = 'TICKET', lignes = null, dateEcheance = null }) => {
      n += 1;
      const d = new DocumentVente({
        organisation: org._id, boutique: A._id, type, numero: `${type}-B-${n}`, statut: 'brouillon', date, client: cli._id, createdBy: ali._id, prixSaisis: 'HT', dateEcheance,
        lignes: lignes || [{ type: 'libre', designation: 'Service', quantite: 1, prixUnitaire: prix, tauxTVA: 0 }],
      });
      d.calculer();
      d.statut = 'valide';
      await d.save();
      return d;
    };
    const ligneArt = (st, quantite, prix = 10) => ({ type: 'article', stock: st._id, designation: st.designation, quantite, prixUnitaire: prix, tauxTVA: 0, coutUnitaire: 3 });
    // Hier : 3 ventes (100 + 100 + 2 verres à 50) = 300 HT, un avoir de 50 → 250 ; il y a 8 jours : 200 → +25 %
    await vente({});
    await vente({});
    await vente({ lignes: [ligneArt(verre, 2, 50)] });
    await vente({ type: 'AVOIR', prix: 50 });
    await vente({ prix: 200, date: jourA(8) });
    // 30 derniers jours : 12 verres (stock 2 → ≈ 5 jours), coques vendues mais épuisées
    await vente({ date: jourA(10), lignes: [ligneArt(verre, 10, 0.001), ligneArt(coque, 3)] });

    // Réparations
    const rep = (x) => Reparation.create({
      organisation: org._id, boutique: A._id, client: cli._id, categorie: cat._id, objet: obj._id, marque: mar._id, panneType: ['Écran'],
      createdBy: owner._id, prix: 80, ...x,
    });
    await rep({ status: sortie._id, dateReception: jourA(5), dateFinReelle: jourA(2), dateLivraison: jourA(1) });  // rendue hier : 80 DT
    await rep({ status: sortie._id, dateReception: jourA(12), dateFinReelle: jourA(9), dateLivraison: jourA(8), prix: 40 }); // il y a 8 jours : 40 DT
    await rep({ status: enCours._id, dateReception: jourA(1) });
    await rep({ status: enCours._id, dateReception: jourA(1, 15) });
    await rep({ status: enCours._id, dateReception: jourA(4) });                                     // en retard
    await rep({ status: repare._id, dateReception: jourA(12), dateFinReelle: jourA(9) });            // à rendre depuis 9 jours

    // Gardien : manquant de caisse de 60 DT (grave)
    await SessionCaisse.create({ organisation: org._id, boutique: A._id, statut: 'fermee', ouvertureLe: jourA(2), ouvertPar: ali._id, fermeLe: jourA(2, 20), fermePar: ali._id, montantCompte: 0, ecart: -60, numero: 'C1' });

    // Deuxième société, calme, sans module Atelier
    const org2 = await Organisation.create({ nom: 'Org calme', modules: { atelier: false } });
    const B2 = await Boutique.create({ organisation: org2._id, nom: 'Boutique calme', code: 'TBC' });
    await mk({ username: 'owner_c', firstName: 'Salma', role: 'ADMIN', isOwner: true, organisation: org2._id });
    return { A, B2 };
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
    const T = await login('owner_b');
    const TA = await login('ali_b');
    const TC = await login('owner_c');

    let r = await api('GET', '/briefing', { token: T, boutique: S.A._id });
    const d = r.body?.data;
    const l = (cle) => (d?.lignes || []).find((x) => x.cle === cle);
    const tout = (d?.lignes || []).map((x) => `${x.cle}: ${x.texte}`);
    console.log(tout.join('\n'));
    check('Briefing : 200, salutation avec le prénom', r.status === 200 && /^Bonjour Karim|^Bonsoir Karim/.test(d?.salutation || ''), r.body);
    check('Ventes d\'hier : 250 DT HT nets des avoirs, 3 ventes, +25 %', /^Hier \(/.test(l('ventes')?.texte) && /250 DT HT/.test(l('ventes')?.texte) && /3 ventes/.test(l('ventes')?.texte) && /\+25 %/.test(l('ventes')?.texte) && l('ventes')?.ton === 'bon', l('ventes'));
    check('Meilleure vente : Verre trempé iPhone 13 (2)', /Verre trempé iPhone 13 \(2\)/.test(l('top')?.texte), l('top'));
    check('Atelier : 1 réparation rendue (80 DT) et 2 appareils reçus, +100 %', /1 réparation rendue \(80 DT\)/.test(l('reparations')?.texte) && /2 appareils reçus/.test(l('reparations')?.texte) && /\+100 %/.test(l('reparations')?.texte), l('reparations'));
    check('1 réparation en retard, lien vers la liste filtrée', /^1 réparation en retard/.test(l('retards')?.texte) && l('retards')?.lien === '/reparations?retard=1', l('retards'));
    check('Appareil à rendre depuis 9 jours (attention)', /1 appareil réparé attend son client \(depuis 9 jours\)/.test(l('a-rendre')?.texte) && l('a-rendre')?.ton === 'attention', l('a-rendre'));
    check('Bientôt en rupture : verre trempé ≈ 5 jours', /Verre trempé iPhone 13 \(≈ 5 jours\)/.test(l('rupture')?.texte), l('rupture'));
    check('Article vendu déjà épuisé (coque)', /^1 article vendu ces 30 derniers jours est déjà épuisé/.test(l('epuises')?.texte), l('epuises'));
    check('Article sans ventes (câble) : jamais cité', !tout.some((t) => /Câble/.test(t)), tout);
    check('Gardien : 1 alerte grave, juste après les chiffres', /1 alerte grave/.test(l('gardien')?.texte) && d.lignes.findIndex((x) => x.cle === 'gardien') <= 3, tout);
    check('Pas de « rien d\'urgent » quand il y a des choses à faire', !l('calme') && d.aFaire >= 4, d?.aFaire);

    // Société calme, sans module Atelier
    r = await api('GET', '/briefing', { token: TC, boutique: S.B2._id });
    const c = r.body?.data;
    const cles = (c?.lignes || []).map((x) => x.cle);
    check('Société calme : « aucune vente » et « rien d\'urgent »', r.status === 200 && cles.includes('ventes') && /aucune vente/.test(c.lignes[0].texte) && cles.includes('calme'), c?.lignes);
    check('Module Atelier désactivé : aucune ligne atelier', !cles.some((k) => ['reparations', 'retards', 'a-rendre'].includes(k)), cles);

    r = await api('GET', '/briefing', { token: TA, boutique: S.A._id });
    check('Employé : refusé', r.status === 403, r.status);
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
