/* Test E2E sécurité + sauvegardes — base ISOLÉE (jamais la base configurée).
 * TEST_MONGODB_URI="mongodb://127.0.0.1:27999/safiteck_test_securite?replicaSet=rs0" npm run test:securite
 */
const path = require('path');
const fs = require('fs');
const os = require('os');
const { spawn, spawnSync } = require('child_process');
const BACK = path.join(__dirname, '..');
const req = (p) => require(path.join(BACK, p));
const mongoose = req('node_modules/mongoose');
const jwt = req('node_modules/jsonwebtoken');
const { runAsSystem } = req('src/config/tenantContext');

const URI = process.env.TEST_MONGODB_URI || '';
const dbName = (URI.split('/')[3] || '').split('?')[0];
if (!URI.startsWith('mongodb://') || !/test/i.test(dbName)) {
  console.error('Refus : TEST_MONGODB_URI doit pointer vers une base dont le nom contient "test".');
  process.exit(2);
}
const URI_RESTAURE = URI.replace(`/${dbName}`, `/${dbName}_restaure`);
const RS_HOST = new URL(URI.replace('mongodb://', 'http://')).host;
const PORT = 5997;
const BASE = `http://127.0.0.1:${PORT}/api`;
const SECRET = 'test-secret-acces';
const SECRET_R = 'test-secret-renouvellement';

const results = [];
const check = (name, cond, info) => {
  results.push({ name, ok: !!cond });
  console.log(`${cond ? '✅' : '❌'} ${name}${cond ? '' : ' → ' + JSON.stringify(info)}`);
};
const api = async (method, url, { token, boutique, body, raw, headers: h = {} } = {}) => {
  const headers = { 'Content-Type': 'application/json', ...h };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (boutique) headers['X-Boutique-Id'] = String(boutique);
  const r = await fetch(BASE + url, { method, headers, body: raw ?? (body ? JSON.stringify(body) : undefined) });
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
  const [Organisation, Boutique, User, Client, Status] = ['Organisation', 'Boutique', 'User', 'Client', 'Status'].map(M);
  return runAsSystem(async () => {
    const org = await Organisation.create({ nom: 'Org Sécu' });
    const A = await Boutique.create({ organisation: org._id, nom: 'Boutique S', code: 'TSTS' });
    const mk = (u) => User.create({ password: 'secret123', firstName: u.username, lastName: 'T', ...u });
    const owner = await mk({ username: 'owner_s', role: 'ADMIN', isOwner: true, organisation: org._id });
    const tech = await mk({ username: 'tech_s', role: 'REPARATEUR', organisation: org._id, boutiques: [A._id] });
    const vend = await mk({ username: 'vend_s', role: 'COMMERCIAL', organisation: org._id, boutiques: [A._id] });
    const ancien = await mk({ username: 'ancien_s', role: 'REPARATEUR', organisation: org._id, boutiques: [A._id] });
    await mk({ username: 'super_s', role: 'SUPER_ADMIN' });
    await Client.create({ organisation: org._id, boutique: A._id, nom: 'Client Existant', phone: '20111222', codeFidelite: 'FID-ABC' });
    await Status.create({ organisation: org._id, label: 'En cours' });
    return { org, A, owner, tech, vend, ancien };
  });
}

async function main() {
  await initReplicaSet();
  const S = await seed();
  const User = req('src/models/User');
  const getUser = (id) => runAsSystem(async () => User.findById(id).select('+sessions +refreshToken').lean().exec());

  const server = spawn(process.execPath, ['server.js'], {
    cwd: BACK,
    env: {
      ...process.env, MONGODB_URI: URI, PORT: String(PORT), NODE_ENV: 'test',
      JWT_SECRET: SECRET, JWT_REFRESH_SECRET: SECRET_R, JWT_EXPIRES_IN: '10s', BACKUP_AUTO: 'false',
    },
    stdio: ['ignore', 'ignore', 'pipe'], // stdout non lu : un tube plein bloque le serveur (Windows)
  });
  let serverErr = '';
  server.stderr.on('data', (d) => { serverErr += d; });
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'safiteck-backup-'));
  try {
    for (let i = 0; i < 60; i++) { try { await fetch(BASE + '/auth/me'); break; } catch { await wait(500); } }
    const A = String(S.A._id);
    const login = async (username, password = 'secret123', agent = 'test') =>
      api('POST', '/auth/login', { body: { username, password }, headers: { 'User-Agent': agent } });

    // ---------- Index uniques (règles métier garanties par la base) ----------
    const nomsIndex = async (c) => (await mongoose.connection.db.collection(c).indexes().catch(() => [])).map((i) => i.name);
    // le serveur crée les index au démarrage : on attend qu'ils soient là (jusqu'à 20 s) au lieu d'un délai fixe
    for (let i = 0; i < 40; i++) {
      if ((await nomsIndex('sessioncaisses')).includes('caisse_ouverte_unique')
        && (await nomsIndex('parametresateliers')).includes('parametres_boutique_unique')) break;
      await wait(500);
    }
    check('Index unique « une seule caisse ouverte par boutique » créé', (await nomsIndex('sessioncaisses')).includes('caisse_ouverte_unique'), await nomsIndex('sessioncaisses'));
    check('Index unique « un jeu de paramètres par boutique » créé', (await nomsIndex('parametresateliers')).includes('parametres_boutique_unique'), await nomsIndex('parametresateliers'));

    // ---------- S5 : en-têtes ----------
    let r = await api('GET', '/auth/me');
    check('En-têtes de sécurité (helmet) présents', r.headers.get('x-content-type-options') === 'nosniff' && !!r.headers.get('strict-transport-security'), Object.fromEntries(r.headers));
    check('En-tête X-Powered-By masqué', !r.headers.get('x-powered-by'));

    // ---------- S3 : taille des requêtes ----------
    r = await api('POST', '/auth/login', { raw: JSON.stringify({ username: 'x', password: 'y'.repeat(3 * 1024 * 1024) }) });
    check('Requête JSON de 3 Mo refusée (413)', r.status === 413, r.status);

    // ---------- S1 : force brute ----------
    for (let i = 0; i < 5; i++) await login('tech_s', 'mauvais');
    r = await login('tech_s');
    check('6e tentative sur le même compte bloquée (429), même avec le bon mot de passe', r.status === 429 && r.body?.code === 'TROP_DE_TENTATIVES', r);
    r = await login('owner_s');
    check('Un autre compte de la même adresse peut toujours se connecter', r.status === 200, r.status);
    const ownerTok = r.body.data.accessToken;
    for (let i = 0; i < 3; i++) await login('owner_s');
    r = await login('owner_s');
    check('Connexions réussies non comptées dans la limite', r.status === 200, r.status);

    // ---------- S2 : sessions par appareil ----------
    const pc = (await login('vend_s', 'secret123', 'PC')).body.data;
    const tel = (await login('vend_s', 'secret123', 'Téléphone')).body.data;
    let u = await getUser(S.vend._id);
    check('Deux appareils = deux sessions (empreintes, jamais le jeton)', u.sessions?.length === 2 && !u.sessions.some((s) => s.hash === pc.refreshToken) && u.sessions.map((s) => s.appareil).sort().join() === 'PC,Téléphone', u.sessions);
    check('Jeton d\'accès court (expiration configurée)', jwt.decode(pc.accessToken).exp - jwt.decode(pc.accessToken).iat === 10);

    await wait(11000);
    r = await api('GET', '/auth/me', { token: pc.accessToken });
    check('Jeton expiré → 401 TOKEN_EXPIRED (le frontend renouvelle)', r.status === 401 && r.body?.code === 'TOKEN_EXPIRED', r);
    const [r1, r2] = await Promise.all([
      api('POST', '/auth/refresh', { body: { refreshToken: pc.refreshToken } }),
      api('POST', '/auth/refresh', { body: { refreshToken: pc.refreshToken } }),
    ]);
    check('Deux renouvellements simultanés (2 onglets) acceptés', r1.status === 200 && r2.status === 200, [r1.status, r2.status]);
    r = await api('GET', '/auth/me', { token: r1.body.data.accessToken, boutique: A });
    check('Nouveau jeton d\'accès utilisable', r.status === 200, r.status);
    r = await api('POST', '/auth/refresh', { body: { refreshToken: tel.refreshToken } });
    check('Téléphone toujours connecté après le renouvellement du PC', r.status === 200, r.status);
    const telAcces = r.body.data.accessToken;

    r = await api('POST', '/auth/logout', { token: telAcces, boutique: A, body: { refreshToken: tel.refreshToken } });
    r = await api('POST', '/auth/refresh', { body: { refreshToken: tel.refreshToken } });
    check('Déconnexion du téléphone : sa session est fermée', r.status === 401 && r.body?.code === 'SESSION_INVALIDE', r);
    r = await api('POST', '/auth/refresh', { body: { refreshToken: pc.refreshToken } });
    check('…le PC reste connecté', r.status === 200, r.status);

    // Inactivité (COMMERCIAL) : le renouvellement ne contourne pas la déconnexion automatique
    await runAsSystem(async () => User.updateOne({ _id: S.vend._id }, { $set: { lastActivity: new Date(Date.now() - 20 * 60 * 1000) } }).exec());
    r = await api('POST', '/auth/refresh', { body: { refreshToken: pc.refreshToken } });
    u = await getUser(S.vend._id);
    check('Vendeur inactif 20 min : renouvellement refusé (INACTIVITY_TIMEOUT), sessions fermées', r.status === 401 && r.body?.code === 'INACTIVITY_TIMEOUT' && (u.sessions || []).length === 0, r);

    // Ancien jeton unique (connexion faite avant la mise à jour) : migré au premier renouvellement
    const ancienJeton = jwt.sign({ id: S.ancien._id }, SECRET_R, { expiresIn: '30d' });
    await runAsSystem(async () => User.updateOne({ _id: S.ancien._id }, { $set: { refreshToken: ancienJeton } }).exec());
    r = await api('POST', '/auth/refresh', { body: { refreshToken: ancienJeton } });
    u = await getUser(S.ancien._id);
    check('Ancienne session migrée sans reconnexion', r.status === 200 && !u.refreshToken && u.sessions?.length === 1, { s: r.status, u });
    r = await api('POST', '/auth/refresh', { body: { refreshToken: ancienJeton } });
    check('…et toujours valide ensuite', r.status === 200, r.status);

    // Mot de passe changé par l'admin → tous les appareils déconnectés
    const ownerFrais = (await login('owner_s')).body.data.accessToken;
    r = await api('PUT', `/users/${S.ancien._id}`, { token: ownerFrais, boutique: A, body: { password: 'nouveau123' } });
    const apres = await api('POST', '/auth/refresh', { body: { refreshToken: ancienJeton } });
    check('Mot de passe changé : sessions de l\'utilisateur fermées', r.status === 200 && apres.status === 401, { put: r.status, b: r.body?.message, refresh: apres.status });

    r = await api('POST', '/auth/refresh', { body: { refreshToken: 'nimporte.quoi.ici' } });
    check('Jeton de renouvellement falsifié refusé', r.status === 401, r.status);

    // ---------- Administrateur : déconnecté après 3 jours SANS ouvrir l'application ----------
    {
      const JOUR = 24 * 3600 * 1000;
      const adm = (await login('owner_s', 'secret123', 'PC admin')).body.data;
      const ren = jwt.decode(adm.refreshToken);
      check('Admin : renouvellement sans fin fixe (1 an)', ren.exp - ren.iat >= 364 * 24 * 3600, ren);
      const posActivite = (ms) => runAsSystem(async () => User.updateOne({ _id: S.owner._id }, { $set: { lastActivity: new Date(Date.now() - ms) } }).exec());
      await posActivite(2.9 * JOUR);
      r = await api('GET', '/auth/me', { token: adm.accessToken });
      check('Admin : rouvre après 2,9 jours → toujours connecté', r.status === 200, r);
      u = await getUser(S.owner._id);
      check('Admin : l\'ouverture remet le compteur à zéro', Date.now() - new Date(u.lastActivity).getTime() < 60 * 1000, u.lastActivity);
      await posActivite(2.9 * JOUR);
      r = await api('POST', '/auth/refresh', { body: { refreshToken: adm.refreshToken } });
      check('Admin : renouvellement après 2,9 jours accepté', r.status === 200, r);
      await posActivite(3.1 * JOUR);
      r = await api('GET', '/auth/me', { token: adm.accessToken });
      u = await getUser(S.owner._id);
      check('Admin : 3,1 jours sans ouvrir → déconnecté (INACTIVITY_TIMEOUT), sessions fermées', r.status === 401 && r.body?.code === 'INACTIVITY_TIMEOUT' && (u.sessions || []).length === 0, r);
      r = await api('POST', '/auth/refresh', { body: { refreshToken: adm.refreshToken } });
      check('Admin : après déconnexion, renouvellement refusé', r.status === 401, r.status);
      await posActivite(3.1 * JOUR);
      const adm2 = (await login('owner_s', 'secret123', 'PC admin')).body.data;
      r = await api('GET', '/auth/me', { token: adm2?.accessToken });
      check('Admin : reconnexion possible ensuite', r.status === 200, r.status);
      const tSuper = (await login('super_s')).body.data;
      await runAsSystem(async () => User.updateOne({ username: 'super_s' }, { $set: { lastActivity: new Date(Date.now() - 10 * JOUR) } }).exec());
      r = await api('GET', '/auth/me', { token: tSuper?.accessToken });
      check('Super administrateur : non concerné', r.status === 200, r.status);
    }

    // ---------- S4 : recherches ----------
    const T = (await login('owner_s')).body.data.accessToken;
    const o = { token: T, boutique: A };
    r = await api('GET', `/history?search=${encodeURIComponent('(a+)+$[')}`, o);
    check('Historique : recherche avec caractères spéciaux sans erreur', r.status === 200, r);
    r = await api('GET', `/typearticles?search=${encodeURIComponent('.*(')}`, o);
    check('Types d\'articles : recherche avec caractères spéciaux sans erreur', r.status === 200, r.status);
    r = await api('GET', `/export/reparations?search=${encodeURIComponent('[(')}&zone=${encodeURIComponent('.*')}`, o);
    check('Export réparations : recherche / zone avec caractères spéciaux sans erreur', r.status !== 500, r.status);
    r = await api('POST', '/statuses', { ...o, body: { label: 'En.cours' } });
    check('Statut « En.cours » : le point n\'est plus un joker (pas de faux doublon)', r.status === 201 || r.status === 200, r);
    r = await api('POST', '/statuses', { ...o, body: { label: 'en cours' } });
    check('Statut « en cours » : doublon toujours détecté (casse ignorée)', r.status === 400 || r.status === 409, r.status);

    // ---------- S6 : import clients (exceljs) ----------
    const ExcelJS = req('node_modules/exceljs');
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('Clients');
    ws.addRow(['Nom', 'Téléphone', 'Email']);
    ws.addRow(['Nouveau Client', 22333444, 'n@x.tn']);
    ws.addRow(['Doublon', '20111222', '']);
    const envoi = async (nom, contenu, type) => {
      const fd = new FormData();
      fd.append('file', new Blob([contenu], { type }), nom);
      const res = await fetch(`${BASE}/clients/import/preview`, { method: 'POST', headers: { Authorization: `Bearer ${T}`, 'X-Boutique-Id': A }, body: fd });
      return { status: res.status, body: await res.json().catch(() => null) };
    };
    r = await envoi('clients.xlsx', Buffer.from(await wb.xlsx.writeBuffer()), 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    const resume = JSON.stringify(r.body);
    check('Import .xlsx : aperçu lu (1 à créer, 1 déjà existant)', r.status === 200 && /Nouveau Client/.test(resume) && /20111222/.test(resume), r);
    r = await envoi('clients.csv', Buffer.from('Nom;Téléphone\nClient CSV;23444555\n', 'utf8'), 'text/csv');
    check('Import .csv : aperçu lu', r.status === 200 && /Client CSV/.test(JSON.stringify(r.body)), r);
    r = await envoi('vieux.xls', Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]), 'application/vnd.ms-excel');
    check('Import .xls : message clair (enregistrer en .xlsx)', r.status >= 400 && /\.xlsx/.test(r.body?.message || JSON.stringify(r.body)), r);

    // ---------- Abonnement par organisation ----------
    const SA =(await login('super_s')).body.data?.accessToken;
    const jourRel = (n) => { const d = new Date(); d.setDate(d.getDate() + n); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
    const majAbo = (abonnement, extra = {}) => api('PUT', `/organisations/${S.org._id}`, { token: SA, body: { abonnement, ...extra } });
    const etat = async () => (await api('GET', '/auth/me', o)).body.data?.organisation?.abonnement;
    check('Organisation existante : abonnement sans échéance (illimité)', (await etat())?.statut === 'illimite');
    r = await majAbo({ offre: 'atelier', dateFin: jourRel(3) });
    check('Super admin : offre et date de fin enregistrées, changement historisé', r.status === 200 && r.body.data.abonnement.historique.length === 1, r.body);
    let e = await etat();
    check('Fin dans 3 jours : statut « bientot » (bandeau d\'avertissement)', e?.statut === 'bientot' && e.joursRestants >= 3 && e.joursRestants <= 4 && e.offreLibelle === 'Atelier', e);
    // ✅ Abonnement payant terminé : lecture seule dès le lendemain (pas de délai de grâce par défaut)
    await majAbo({ dateFin: jourRel(-1) });
    e = await etat();
    r = await api('POST', '/statuses', { ...o, body: { label: 'Après la fin' } });
    const lecture = await api('GET', '/statuses', o);
    check('Abonnement payant terminé : lecture seule (écriture refusée 402 ABONNEMENT_EXPIRE, consultation OK)',
      e?.statut === 'suspendu' && r.status === 402 && r.body.code === 'ABONNEMENT_EXPIRE' && lecture.status === 200, { e, s: r.status, b: r.body });
    // ✅ Essai gratuit terminé : tout bloqué (même la consultation), la session reste ouverte (/auth/me)
    await majAbo({ offre: 'essai', dateFin: jourRel(-1) });
    e = await etat();
    const lectureEssai = await api('GET', '/statuses', o);
    const ecritureEssai = await api('POST', '/statuses', { ...o, body: { label: 'Essai fini' } });
    check('Essai terminé : statut « essai_termine », consultation ET écriture refusées (402 ESSAI_TERMINE)',
      e?.statut === 'essai_termine' && lectureEssai.status === 402 && lectureEssai.body.code === 'ESSAI_TERMINE' && ecritureEssai.status === 402,
      { e, l: lectureEssai.status, b: lectureEssai.body });
    check('Essai terminé : la session reste ouverte (profil lisible pour afficher « Passer à un abonnement »)', !!e);
    await majAbo({ offre: 'essai', dateFin: jourRel(5) });
    check('Essai en cours : tout fonctionne', (await api('GET', '/statuses', o)).status === 200 && (await etat())?.statut === 'bientot');
    await majAbo({ offre: 'atelier', dateFin: jourRel(-1) });
    r = await api('POST', '/statuses', { token: SA, boutique: A, body: { label: 'Par le super admin' } });
    check('Abonnement expiré : le super admin peut toujours intervenir dans la boutique', r.status === 201 || r.status === 200, r.status);
    r = await majAbo({ offre: 'inconnue' });
    check('Offre inconnue refusée', r.status === 400, r.status);
    r = await majAbo({ offre: 'atelier_commerce', dateFin: null }, { maxUtilisateurs: 4 });
    check('Renouvellement (sans échéance) : écriture de nouveau possible',
      (await api('POST', '/statuses', { ...o, body: { label: 'Après renouvellement' } })).status < 300 && (await etat())?.statut === 'illimite');
    r = await api('POST', '/users', { ...o, body: { username: 'cinquieme', password: 'secret123', firstName: 'C', lastName: 'Q', role: 'REPARATEUR', boutiques: [A] } });
    check('Limite de 4 utilisateurs actifs atteinte : création refusée (LIMITE_ABONNEMENT)', r.status === 403 && r.body.code === 'LIMITE_ABONNEMENT', r.body);
    r = await api('GET', '/organisations', { token: SA });
    check('Liste des organisations : état de l\'abonnement fourni', r.body.data?.find((x) => String(x._id) === String(S.org._id))?.etatAbonnement?.statut === 'illimite', r.body.data?.[0]?.etatAbonnement);
    await majAbo({}, { maxUtilisateurs: 0 });

    // ---------- Ticket de réparation : identité propre à chaque boutique ----------
    const oT = { token: (await login('owner_s')).body.data.accessToken, boutique: A }; // jeton neuf (expiration 3 s)
    const LOGO = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
    r = await api('PUT', '/atelier/parametres', { ...oT, body: { commerce: { raisonSociale: 'Répar <b>Sami</b>', adresse: 'Rue du Test', telephone: '71 000 000' }, logo: LOGO } });
    check('Paramètres : en-tête + logo de la boutique enregistrés', r.status === 200, r);
    r = await api('PUT', '/atelier/parametres', { ...oT, body: { logo: 'javascript:alert(1)' } });
    check('Logo qui n\'est pas une image refusé (400)', r.status === 400, r.status);
    r = await api('PUT', '/atelier/parametres', { ...oT, body: { logo: `data:image/png;base64,${'A'.repeat(200 * 1024)}` } });
    check('Logo de plus de 150 Ko refusé (400)', r.status === 400, r.status);
    r = await api('GET', '/atelier/parametres', oT);
    check('Paramètres : logo renvoyé à l\'écran des paramètres', r.body?.data?.logo === LOGO, r.body?.data?.logo?.slice(0, 40));
    {
      const { identiteBoutique } = req('src/services/identiteBoutique');
      const { generateTicketHTML } = req('src/services/pdfService');
      const [Organisation, Boutique] = ['Organisation', 'Boutique'].map((n) => req(`src/models/${n}`));
      const idA = await runAsSystem(() => identiteBoutique({ boutique: S.A._id }, { avecLogo: true }));
      check('Identité boutique A = son en-tête (nom, adresse, téléphone, logo)', idA.nom === 'Répar <b>Sami</b>' && idA.adresse === 'Rue du Test' && idA.telephone === '71 000 000' && idA.logo === LOGO, idA);
      const idB = await runAsSystem(async () => {
        const orgB = await Organisation.create({ nom: 'Autre Société' });
        const B = await Boutique.create({ organisation: orgB._id, nom: 'Agence B', code: 'TSTB', telephone: '98 111 222' });
        return identiteBoutique({ boutique: B._id }, { avecLogo: true });
      });
      check('Autre société sans en-tête : son propre nom et téléphone, aucun logo', idB.nom === 'Autre Société' && idB.telephone === '98 111 222' && idB.logo === '', idB);
      const html = await generateTicketHTML(
        { numero: 'TSTB-R1', createdAt: new Date(), client: { nom: '<script>alert(1)</script>', phone: '20000000' }, observation: '<img src=x onerror=alert(1)>', prix: 10, acompte: 0 },
        { boutiqueName: idB.nom, boutiquePhone: idB.telephone, logo: idB.logo }
      );
      check('Ticket d\'une autre société : rien de la boutique A ni de la plateforme', html.includes('Autre Société') && html.includes('98 111 222') && !/Sami|Haouaria|20 417 056|alt="Logo"/.test(html), html.slice(-600));
      check('Ticket : données saisies échappées (pas de script exécuté à l\'impression)', !html.includes('<script>alert') && !html.includes('<img src=x') && html.includes('&lt;script&gt;'));
      const htmlA = await generateTicketHTML({ numero: 'TSTS-R1', createdAt: new Date(), client: { nom: 'X' } }, { boutiqueName: idA.nom, logo: idA.logo });
      check('Ticket boutique A : son logo et son nom échappé', htmlA.includes(`<img src="${LOGO}"`) && htmlA.includes('Répar &lt;b&gt;Sami&lt;/b&gt;'));
    }

    // ---------- Pannes : création rapide depuis le dossier de réparation (bouton +) ----------
    {
      const [Famille, Categorie] = ['Famille', 'Categorie'].map((n) => req(`src/models/${n}`));
      const cat = await runAsSystem(async () => {
        const fam = await Famille.create({ organisation: S.org._id, nom: 'GSM' });
        return Categorie.create({ organisation: S.org._id, famille: fam._id, nom: 'Téléphone' });
      });
      await runAsSystem(async () => {
        await User.create({ username: 'rep_perso', password: 'secret123', firstName: 'R', lastName: 'P', role: 'REPARATEUR', organisation: S.org._id, boutiques: [S.A._id], permissions: ['reparations'] });
        await User.create({ username: 'sans_rep', password: 'secret123', firstName: 'S', lastName: 'R', role: 'COMMERCIAL', organisation: S.org._id, boutiques: [S.A._id], permissions: ['clients'] });
      });
      const tRep = { token: (await login('rep_perso')).body.data?.accessToken, boutique: A };
      r = await api('POST', '/pannes', { ...tRep, body: { nom: 'Écran cassé', categorie: String(cat._id) } });
      check('Panne créée depuis une réparation (permission « réparations » seule)', r.status === 201 && r.body?.data?.nom === 'Écran cassé', r.body);
      r = await api('POST', '/pannes', { ...tRep, body: { nom: 'écran CASSÉ', categorie: String(cat._id) } });
      check('Panne déjà existante (casse différente) refusée sans doublon (400)', r.status === 400, r.body);
      const tSans = { token: (await login('sans_rep')).body.data?.accessToken, boutique: A };
      r = await api('POST', '/pannes', { ...tSans, body: { nom: 'Batterie', categorie: String(cat._id) } });
      check('Création de panne refusée sans « réparations » ni « pannes » (403)', r.status === 403, r.status);
    }

    // ---------- Sauvegarde / restauration ----------
    const { sauvegarder, restaurer, listerSauvegardes } = req('src/services/backupService');
    const avant = {};
    for (const c of await mongoose.connection.db.listCollections().toArray()) avant[c.name] = await mongoose.connection.db.collection(c.name).countDocuments();
    const s1 = await sauvegarder({ dir: tmp, garder: 2, avecFichiers: false });
    check('Sauvegarde créée avec manifest', fs.existsSync(path.join(s1.chemin, 'manifest.json')) && s1.manifest.collections.length > 3, s1.manifest);
    await wait(1100); await sauvegarder({ dir: tmp, garder: 2, avecFichiers: false });
    await wait(1100); const s3 = await sauvegarder({ dir: tmp, garder: 2, avecFichiers: false });
    check('Rotation : 2 sauvegardes gardées, la plus ancienne supprimée', listerSauvegardes(tmp).length === 2 && !fs.existsSync(s1.chemin), listerSauvegardes(tmp));

    // Restauration dans une autre base, puis comparaison
    const userAvant = await mongoose.connection.db.collection('users').findOne({ username: 'owner_s' });
    await mongoose.disconnect();
    await mongoose.connect(URI_RESTAURE);
    await mongoose.connection.dropDatabase();
    await restaurer(s3.chemin);
    const apresR = {};
    for (const c of await mongoose.connection.db.listCollections().toArray()) apresR[c.name] = await mongoose.connection.db.collection(c.name).countDocuments();
    const memes = Object.keys(avant).every((k) => avant[k] === apresR[k]);
    check('Restauration : mêmes collections et mêmes nombres de documents', memes && Object.keys(apresR).length === Object.keys(avant).length, { avant, apresR });
    const userApres = await mongoose.connection.db.collection('users').findOne({ username: 'owner_s' });
    const { EJSON } = mongoose.mongo.BSON;
    check('Restauration : document identique (types conservés : ObjectId, dates)', EJSON.stringify(userAvant, { relaxed: false }) === EJSON.stringify(userApres, { relaxed: false }) && userApres.createdAt instanceof Date);
    const idx = await mongoose.connection.db.collection('clients').indexes();
    check('Restauration : index recréés (dont index texte et index uniques partiels)', idx.some((i) => i.key._fts) && idx.some((i) => i.unique && i.partialFilterExpression), idx.map((i) => i.name));
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();

    // Scripts en ligne de commande
    const cli = (script, args, env = {}) => spawnSync(process.execPath, [path.join(BACK, 'scripts', script), ...args], { cwd: BACK, env: { ...process.env, ...env }, encoding: 'utf8' });
    let x = cli('backup.js', ['--dir', tmp, '--garder', '5', '--sans-fichiers'], { BACKUP_MONGODB_URI: URI });
    check('npm run backup : sauvegarde en ligne de commande', x.status === 0 && /Sauvegarde terminée/.test(x.stdout), x.stderr || x.stdout);
    x = cli('restore.js', [s3.chemin, '--uri', URI_RESTAURE]);
    check('npm run restore : refusé sans --confirmer <nom de la base>', x.status === 1 && /--confirmer/.test(x.stderr), x.stderr);
  } finally {
    server.kill();
    fs.rmSync(tmp, { recursive: true, force: true });
    if (mongoose.connection.readyState === 1) await mongoose.disconnect();
  }
  const ko = results.filter((x) => !x.ok);
  console.log(`\n${results.length - ko.length}/${results.length} OK`);
  if (ko.length && serverErr) console.log('--- stderr serveur ---\n' + serverErr.slice(-3000));
  process.exit(ko.length ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
