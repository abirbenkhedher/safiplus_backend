/* Test E2E — option SMS + file d'attente + passerelle téléphone. Base ISOLÉE (jamais la base configurée).
 * TEST_MONGODB_URI="mongodb://127.0.0.1:27999/safiteck_test_sms?replicaSet=rs0" node scripts/testSms.js
 */
const path = require('path');
const { spawn, spawnSync } = require('child_process');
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
delete process.env.TEXTBEE_API_KEY; // jamais d'envoi réel
const RS_HOST = new URL(URI.replace('mongodb://', 'http://')).host;
const PORT = 5996;
const BASE = `http://127.0.0.1:${PORT}/api`;
const results = [];
const check = (name, cond, info) => {
  results.push({ name, ok: !!cond });
  console.log(`${cond ? '✅' : '❌'} ${name}${cond ? '' : ' → ' + JSON.stringify(info)}`);
};
const api = async (method, url, { token, boutique, body, jeton } = {}) => {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (jeton !== undefined) headers.Authorization = `Bearer ${jeton}`;
  if (boutique) headers['X-Boutique-Id'] = String(boutique);
  const r = await fetch(BASE + url, { method, headers, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, body: (r.headers.get('content-type') || '').includes('json') ? await r.json() : null };
};
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const sys = (fn) => runAsSystem(fn);

async function initReplicaSet() {
  const c = await mongoose.createConnection(`mongodb://${RS_HOST}/admin?directConnection=true`).asPromise();
  try { await c.db.admin().command({ replSetInitiate: { _id: 'rs0', members: [{ _id: 0, host: RS_HOST }] } }); } catch (e) { if (!/already initialized/.test(e.message)) throw e; }
  for (let i = 0; i < 60; i++) {
    if ((await c.db.admin().command({ hello: 1 })).isWritablePrimary) break;
    await wait(500);
  }
  await c.close();
}

const M = (n) => req(`src/models/${n}`);

async function seed() {
  await mongoose.connect(URI);
  await mongoose.connection.dropDatabase();
  const [Organisation, Boutique, User, Famille, Categorie, Objet, Marque, Status, Client, Reparation] =
    ['Organisation', 'Boutique', 'User', 'Famille', 'Categorie', 'Objet', 'Marque', 'Status', 'Client', 'Reparation'].map(M);
  return sys(async () => {
    const mk = (u) => User.create({ password: 'secret123', firstName: u.username, lastName: 'T', ...u });
    await mk({ username: 'super_sms', role: 'SUPER_ADMIN' });
    const orgDe = async (nom, sms, code) => {
      const org = await Organisation.create({ nom, sms });
      const b1 = await Boutique.create({ organisation: org._id, nom: `${nom} Centre`, code: `${code}1` });
      const b2 = await Boutique.create({ organisation: org._id, nom: `${nom} Nord`, code: `${code}2` });
      const owner = await mk({ username: `owner_${code.toLowerCase()}`, role: 'ADMIN', isOwner: true, organisation: org._id });
      const fam = await Famille.create({ organisation: org._id, nom: 'Téléphonie' });
      const cat = await Categorie.create({ organisation: org._id, nom: 'Smartphone', famille: fam._id });
      const obj = await Objet.create({ organisation: org._id, nom: 'Téléphone' });
      const mar = await Marque.create({ organisation: org._id, nom: 'Apple', objet: obj._id });
      const enCours = await Status.create({ organisation: org._id, label: 'En cours' });
      const repare = await Status.create({ organisation: org._id, label: 'Réparé' });
      const rep = async (b, phone) => {
        const cli = await Client.create({ organisation: org._id, boutique: b._id, nom: 'Ahmed', phone });
        return Reparation.create({
          organisation: org._id, boutique: b._id, client: cli._id, categorie: cat._id, objet: obj._id, marque: mar._id,
          panneType: ['Ecran'], status: enCours._id, createdBy: owner._id, prix: 100,
          prisEnChargePar: owner._id, // ✅ repris comme réparateur au passage en « Réparé »
        });
      };
      return { org, b1, b2, owner, repare, rep };
    };
    const A = await orgDe('Org SMS', { actif: true, quotaMensuel: 0 }, 'SMA');
    const B = await orgDe('Org Sans', {}, 'SMB'); // option absente → inactive
    return { A, B, repA1: await A.rep(A.b1, '22111333'), repA1b: await A.rep(A.b1, '00000000'), repB: await B.rep(B.b1, '22444555') };
  });
}

async function main() {
  await initReplicaSet();
  const S = await seed();
  const SmsMessage = M('SmsMessage');
  const SmsAppareil = M('SmsAppareil');
  const Reparation = M('Reparation');
  const Organisation = M('Organisation');
  const sms = req('src/services/smsService');

  const server = spawn(process.execPath, ['server.js'], {
    cwd: BACK, env: { ...process.env, MONGODB_URI: URI, PORT: String(PORT), NODE_ENV: 'test', TEXTBEE_API_KEY: '' }, stdio: ['ignore', 'pipe', 'pipe'],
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
    const TA = await login('owner_sma');
    const TB = await login('owner_smb');
    const TS = await login('super_sms');

    // ---------- Longueur des SMS ----------
    const L = sms.infosLongueur;
    check('Longueur : « réparé » reste en alphabet GSM (160)', !L('Votre réparation est terminée').unicode && L('x'.repeat(160)).parties === 1);
    check('Longueur : ê / arabe → Unicode (70 par SMS)', L('pu être réparé').unicode && L('مرحبا').unicode && L('ê'.repeat(71)).parties === 2);
    check('Longueur : 161 caractères GSM = 2 SMS, € compte double', L('a'.repeat(161)).parties === 2 && L('€').longueur === 2);

    // ---------- Interface : option SMS visible, détails de facturation cachés ----------
    let me = await api('GET', '/auth/me', { token: TA });
    const orgMe = me.body?.data?.organisation || me.body?.user?.organisation || me.body?.organisation;
    check('Profil : smsActif = true pour la société avec l\'option, sans facturation ni quota', orgMe?.smsActif === true && orgMe?.sms === undefined, orgMe);
    me = await api('GET', '/auth/me', { token: TB });
    const orgMeB = me.body?.data?.organisation || me.body?.user?.organisation || me.body?.organisation;
    check('Profil : smsActif = false pour une société sans l\'option', orgMeB?.smsActif === false, orgMeB);

    // ---------- Sans téléphone ni passerelle : rien n'est mis en file ----------
    let r = await api('PATCH', `/reparations/${S.repA1._id}/status`, { token: TA, boutique: S.A.b1._id, body: { status: S.A.repare._id, envoyerSMS: true } });
    check('Boutique sans téléphone SMS : SMS non tenté, motif clair', r.status === 200 && r.body.sms?.skip === true && /Aucun téléphone/.test(r.body.sms?.erreur), r.body.sms);

    // ---------- Téléphone de la boutique A1 ----------
    const { appareil: tel1, jeton: J1 } = await sys(() => SmsAppareil.creer({ organisation: S.A.org._id, boutique: S.A.b1._id, nom: 'Samsung comptoir' }));
    const { jeton: J2 } = await sys(() => SmsAppareil.creer({ organisation: S.A.org._id, boutique: S.A.b2._id }));
    const enBase = await sys(() => SmsAppareil.findById(tel1._id).select('+jetonEmpreinte').lean().exec());
    check('Jeton : seule l\'empreinte est gardée en base', /^sms_[a-f0-9]{64}$/.test(J1) && enBase.jetonEmpreinte !== J1 && enBase.jetonEmpreinte.length === 64, enBase);

    r = await api('PATCH', `/reparations/${S.repA1._id}/status`, { token: TA, boutique: S.A.b1._id, body: { status: S.A.repare._id, envoyerSMS: true } });
    check('Statut « Réparé » + SMS : mis en file (en_attente)', r.status === 200 && r.body.sms?.statutEnvoi === 'en_attente' && r.body.sms?.skip === false, r.body.sms);
    let file = await sys(() => SmsMessage.find({ organisation: S.A.org._id }).lean().exec());
    check('File : 1 SMS, numéro +216, message signé par la société, canal téléphone',
      file.length === 1 && file[0].telephone === '+21622111333' && /Ahmed/.test(file[0].message) && /Org SMS/.test(file[0].message) && file[0].canal === 'appareil' && String(file[0].boutique) === String(S.A.b1._id), file);
    let rep = await sys(() => Reparation.findById(S.repA1._id).lean().exec());
    const dernier = rep.smsEnvoyes.at(-1);
    check('Historique de la réparation : SMS en attente, relié à la file', dernier?.statutEnvoi === 'en_attente' && String(dernier?.sms) === String(file[0]._id), rep.smsEnvoyes);

    r = await api('PATCH', `/reparations/${S.repA1b._id}/status`, { token: TA, boutique: S.A.b1._id, body: { status: S.A.repare._id, envoyerSMS: true } });
    check('Numéro par défaut (00000000) : aucun SMS', r.body.sms?.skip === true, r.body.sms);

    // ---------- Société sans l'option ----------
    r = await api('PATCH', `/reparations/${S.repB._id}/status`, { token: TB, boutique: S.B.b1._id, body: { status: S.B.repare._id, envoyerSMS: true } });
    const fileB = await sys(() => SmsMessage.countDocuments({ organisation: S.B.org._id }).exec());
    check('Société sans l\'option SMS : aucun SMS, rien en file', r.body.sms?.skip === true && /non activés/.test(r.body.sms?.erreur) && fileB === 0, r.body.sms);

    // ---------- Passerelle : authentification ----------
    r = await api('POST', '/sms-passerelle/a-envoyer', {});
    check('Passerelle sans jeton : 401', r.status === 401 && r.body.code === 'JETON_INVALIDE', r.body);
    r = await api('POST', '/sms-passerelle/a-envoyer', { jeton: `sms_${'0'.repeat(64)}` });
    check('Passerelle avec un faux jeton : 401', r.status === 401, r.body);
    r = await api('POST', '/sms-passerelle/a-envoyer', { token: TA });
    check('Passerelle : un compte utilisateur ne suffit pas', r.status === 401, r.body);

    // ---------- Passerelle : prise des SMS ----------
    r = await api('POST', '/sms-passerelle/a-envoyer', { jeton: J2, body: { batterie: 80 } });
    check('Téléphone de l\'autre boutique : ne voit pas les SMS de A1', r.status === 200 && r.body.data.length === 0, r.body);
    r = await api('POST', '/sms-passerelle/a-envoyer', { jeton: J1, body: { batterie: 64.4, enCharge: true, reseau: 'Ooredoo', modele: 'SM-A135' } });
    const lot = r.body?.data || [];
    check('Téléphone A1 : reçoit le SMS (id, numéro, texte)', r.status === 200 && lot.length === 1 && lot[0].telephone === '+21622111333' && lot[0].message, r.body);
    const tel = await sys(() => SmsAppareil.findById(tel1._id).lean().exec());
    check('Signal du téléphone : connecté, batterie 64 %, réseau', SmsAppareil.estConnecte(tel) && tel.batterie === 64 && tel.enCharge === true && tel.reseau === 'Ooredoo', tel);
    r = await api('POST', '/sms-passerelle/a-envoyer', { jeton: J1 });
    check('SMS réservé : pas rendu une deuxième fois', r.body.data.length === 0, r.body);

    // ---------- Passerelle : résultats ----------
    r = await api('POST', '/sms-passerelle/resultats', { jeton: J2, body: { resultats: [{ id: lot[0].id, statut: 'envoye' }] } });
    check('Résultat envoyé par un autre téléphone : ignoré', r.body.data?.misAJour === 0, r.body);
    r = await api('POST', '/sms-passerelle/resultats', { jeton: J1, body: { resultats: [{ id: lot[0].id, statut: 'envoye' }, { id: 'nimporte', statut: 'envoye' }] } });
    let doc = await sys(() => SmsMessage.findById(lot[0].id).lean().exec());
    rep = await sys(() => Reparation.findById(S.repA1._id).lean().exec());
    check('Résultat « envoyé » : SMS envoyé, réparation à jour (succès)', r.body.data?.misAJour === 1 && doc.statut === 'envoye' && doc.envoyeLe && rep.smsEnvoyes.at(-1).statutEnvoi === 'succes', { doc, s: rep.smsEnvoyes.at(-1) });
    await api('POST', '/sms-passerelle/resultats', { jeton: J1, body: { resultats: [{ id: lot[0].id, statut: 'delivre' }] } });
    r = await api('POST', '/sms-passerelle/resultats', { jeton: J1, body: { resultats: [{ id: lot[0].id, statut: 'echec' }] } });
    doc = await sys(() => SmsMessage.findById(lot[0].id).lean().exec());
    check('Accusé de réception : délivré ; un échec tardif ne l\'écrase pas', doc.statut === 'delivre' && doc.delivreLe && r.body.data.misAJour === 0, doc);

    // ---------- Échec puis nouvel essai, 3 essais au plus ----------
    const ctxA = { organisation: S.A.org._id, boutique: S.A.b1._id };
    let q = await sms.mettreEnFile({ ...ctxA, telephone: '22999888', message: 'Test essais' });
    check('mettreEnFile : SMS manuel en attente', q.ok && q.statut === 'en_attente', q);
    for (let i = 1; i <= 3; i += 1) {
      const pris = (await api('POST', '/sms-passerelle/a-envoyer', { jeton: J1 })).body.data;
      await api('POST', '/sms-passerelle/resultats', { jeton: J1, body: { resultats: [{ id: pris[0]?.id, statut: 'echec', erreur: 'Pas de réseau' }] } });
      doc = await sys(() => SmsMessage.findById(q.sms._id).lean().exec());
      if (i < 3) check(`Échec n°${i} : remis en file`, doc.statut === 'en_attente' && doc.essais === i && doc.erreur === 'Pas de réseau', doc);
    }
    check('3e échec : abandonné (échec définitif)', doc.statut === 'echec' && doc.essais === 3, doc);

    // ---------- Téléphone sans réponse : réservation expirée ----------
    q = await sms.mettreEnFile({ ...ctxA, telephone: '22999777', message: 'Test expiration' });
    await api('POST', '/sms-passerelle/a-envoyer', { jeton: J1 });
    await sys(() => SmsMessage.updateOne({ _id: q.sms._id }, { $set: { reserveJusqua: new Date(Date.now() - 1000) } }).exec());
    r = await api('POST', '/sms-passerelle/a-envoyer', { jeton: J1 });
    check('Réservation expirée (téléphone sans réponse) : SMS rendu à nouveau', r.body.data.length === 1 && r.body.data[0].id === String(q.sms._id), r.body);
    await api('POST', '/sms-passerelle/resultats', { jeton: J1, body: { resultats: [{ id: q.sms._id, statut: 'envoye' }] } });

    // ---------- Téléphone hors ligne plus de 48 h ----------
    q = await sms.mettreEnFile({ ...ctxA, telephone: '22999666', message: 'Test vieux' });
    await mongoose.connection.collection('smsmessages').updateOne({ _id: q.sms._id }, { $set: { createdAt: new Date(Date.now() - 49 * 3600 * 1000) } });
    const abandonnes = await sms.recupererBloques();
    doc = await sys(() => SmsMessage.findById(q.sms._id).lean().exec());
    check('SMS en attente depuis plus de 48 h : abandonné', abandonnes === 1 && doc.statut === 'echec' && /48 h/.test(doc.erreur), doc);

    // ---------- Quota mensuel ----------
    const dejaCeMois = await sms.smsDuMois(S.A.org._id);
    await sys(() => Organisation.updateOne({ _id: S.A.org._id }, { $set: { 'sms.quotaMensuel': dejaCeMois + 1 } }).exec());
    q = await sms.mettreEnFile({ ...ctxA, telephone: '22999555', message: 'Dans le quota' });
    const horsQuota = await sms.mettreEnFile({ ...ctxA, telephone: '22999444', message: 'Hors quota' });
    check(`Quota mensuel (${dejaCeMois + 1}) : le SMS suivant est refusé`, q.ok && !horsQuota.ok && /Quota/.test(horsQuota.erreur) && !horsQuota.sms, horsQuota);
    await sys(() => Organisation.updateOne({ _id: S.A.org._id }, { $set: { 'sms.quotaMensuel': 0 } }).exec());

    // ---------- Backoffice ----------
    r = await api('GET', '/organisations', { token: TS });
    const ligneA = r.body.data?.find((o) => String(o._id) === String(S.A.org._id));
    check('Backoffice : utilisation SMS du mois et téléphones par société',
      ligneA?.smsUsage?.envoyes === 2 && ligneA.smsUsage.echecs === 2 && ligneA.smsUsage.telephones === 2 && ligneA.smsUsage.telephonesConnectes === 2 && ligneA.smsUsage.enAttente === 1, ligneA?.smsUsage);
    r = await api('PUT', `/organisations/${S.B.org._id}`, { token: TS, body: { smsActif: true, smsFacturation: 'payant', smsQuotaMensuel: 500 } });
    let orgB = await Organisation.findById(S.B.org._id).lean();
    check('Backoffice : activer l\'option SMS (payant, 500 / mois)', r.status === 200 && orgB.sms.actif === true && orgB.sms.facturation === 'payant' && orgB.sms.quotaMensuel === 500, orgB.sms);
    r = await api('PUT', `/organisations/${S.B.org._id}`, { token: TS, body: { smsQuotaMensuel: -3 } });
    check('Backoffice : quota négatif refusé', r.status === 400, r.body);
    r = await api('PUT', `/organisations/${S.B.org._id}`, { token: TA, body: { smsActif: true } });
    check('Une société ne peut pas activer son option SMS elle-même', r.status === 403, r.status);
    r = await api('POST', '/organisations', {
      token: TS, body: { nom: 'Nouvelle Soc', owner: { username: 'owner_new', password: 'secret123', firstName: 'N', lastName: 'S' } },
    });
    const nouvelle = await Organisation.findOne({ nom: 'Nouvelle Soc' }).lean();
    check('Nouvelle société au backoffice : option SMS inactive par défaut', r.status === 201 && nouvelle?.sms?.actif === false, nouvelle?.sms);

    // ---------- Option coupée : le téléphone s'arrête ----------
    await api('PUT', `/organisations/${S.A.org._id}`, { token: TS, body: { smsActif: false } });
    r = await api('POST', '/sms-passerelle/a-envoyer', { jeton: J1 });
    check('Option coupée : le téléphone reçoit SMS_INACTIF', r.status === 403 && r.body.code === 'SMS_INACTIF', r.body);
    q = await sms.mettreEnFile({ ...ctxA, telephone: '22999333', message: 'Coupé' });
    check('Option coupée : plus rien en file', !q.ok && !q.sms && /non activés/.test(q.erreur), q);
    await api('PUT', `/organisations/${S.A.org._id}`, { token: TS, body: { smsActif: true } });
    await sys(() => SmsAppareil.updateOne({ _id: tel1._id }, { $set: { actif: false } }).exec());
    r = await api('POST', '/sms-passerelle/a-envoyer', { jeton: J1 });
    check('Téléphone désactivé : jeton refusé', r.status === 401, r.body);

    // ==================== LOT 2 : Paramètres → SMS ====================
    const TN = await login('owner_new');
    r = await api('GET', '/sms/etat', { token: TN });
    check('Lot 2 — société sans l\'option : Paramètres → SMS refusé (SMS_INACTIF)', r.status === 403 && r.body.code === 'SMS_INACTIF', r.body);
    r = await api('GET', '/statuses', { token: TN });
    check('Lot 2 — statuts d\'une société sans l\'option : aucune info SMS', Array.isArray(r.body.data) && r.body.data.every((s) => s.smsActif === undefined), r.body.data);
    r = await api('GET', '/statuses', { token: TA, boutique: S.A.b1._id });
    const stRep = r.body.data?.find((s) => s.label === 'Réparé');
    const stEnCours = r.body.data?.find((s) => s.label === 'En cours');
    check('Lot 2 — statuts : « Réparé » envoie un SMS par défaut, « En cours » non', stRep?.smsActif === true && stEnCours?.smsActif === false, r.body.data);

    // ---------- Lier un téléphone (QR code) ----------
    r = await api('POST', '/sms/telephones', { token: TA, boutique: 'all', body: { nom: 'X' } });
    check('Lier un téléphone en vue « toutes les boutiques » : boutique demandée', r.status === 400 && r.body.code === 'BOUTIQUE_REQUIRED', r.body);
    r = await api('POST', '/sms/telephones', { token: TA, boutique: S.A.b1._id, body: { nom: 'Redmi caisse' } });
    const cfg = r.body.data?.config;
    check('Lier un téléphone : QR code + adresse de la passerelle + jeton', r.status === 201 && /^data:image\/png;base64,/.test(r.body.data.qr) && /\/api\/sms-passerelle$/.test(cfg?.url) && /^sms_/.test(cfg?.jeton), r.body);
    const J3 = cfg.jeton;
    r = await api('POST', '/sms/telephones', { token: TA, boutique: S.A.b1._id, body: { nom: 'Redmi caisse 2' } });
    const J4 = r.body.data.config.jeton;
    const ancienJ3 = await api('POST', '/sms-passerelle/signal', { jeton: J3 });
    check('Lier un nouveau téléphone remplace l\'ancien (ancien jeton refusé)', r.body.data.remplace === true && ancienJ3.status === 401, ancienJ3);
    await api('POST', '/sms-passerelle/signal', { jeton: J4, body: { batterie: 55 } });
    r = await api('GET', '/sms/etat', { token: TA, boutique: 'all' });
    const telA1 = r.body.data?.telephones?.find((t) => t.nom === 'Redmi caisse 2');
    check('État : téléphones des boutiques (connecté, batterie) + SMS du mois', r.status === 200 && r.body.data.telephones.length === 2 && telA1?.connecte && telA1.batterie === 55 && typeof r.body.data.utilises === 'number', r.body.data);

    // ---------- Modèles par statut ----------
    r = await api('GET', '/sms/modeles', { token: TA, boutique: S.A.b1._id });
    const mRep = r.body.data?.statuts?.find((s) => s.label === 'Réparé');
    check('Modèles : « Réparé » actif avec le texte par défaut ; variables listées', mRep?.actif && mRep.parDefaut && /\{client\}/.test(mRep.texte) && r.body.data.variables.length === 9 && r.body.data.variables.some((v) => v.cle === 'description'), r.body.data);
    r = await api('PUT', `/sms/modeles/${S.A.repare._id}`, { token: TA, boutique: S.A.b1._id, body: { texte: 'Salut {inconnue}' } });
    check('Modèle : variable inconnue refusée', r.status === 400 && /inconnue/.test(r.body.message), r.body);
    r = await api('PUT', `/sms/modeles/${stEnCours._id}`, { token: TA, boutique: S.A.b1._id, body: { actif: true } });
    check('Modèle : activer un statut sans message refusé', r.status === 400, r.body);
    const perso = 'Salut {client}, votre {appareil} est prêt. Reste : {reste}. {boutique}';
    r = await api('PUT', `/sms/modeles/${S.A.repare._id}`, { token: TA, boutique: S.A.b1._id, body: { texte: perso } });
    check('Modèle personnalisé enregistré', r.status === 200 && r.body.data.texte === perso && !r.body.data.parDefaut, r.body);
    r = await api('PATCH', `/reparations/${S.repA1._id}/status`, { token: TA, boutique: S.A.b1._id, body: { status: S.A.repare._id, envoyerSMS: true } });
    check('Changement de statut : le SMS suit le modèle personnalisé (variables remplies)',
      r.body.sms?.statutEnvoi === 'en_attente' && r.body.sms.message === 'Salut Ahmed, votre Apple est prêt. Reste : 100,000 DT. Org SMS', r.body.sms);
    await api('PUT', `/sms/modeles/${S.A.repare._id}`, { token: TA, boutique: S.A.b1._id, body: { actif: false } });
    r = await api('PATCH', `/reparations/${S.repA1._id}/status`, { token: TA, boutique: S.A.b1._id, body: { status: S.A.repare._id, envoyerSMS: true } });
    check('Statut avec SMS désactivé : aucun SMS', r.body.sms?.skip === true && /désactivé/.test(r.body.sms.erreur), r.body.sms);
    r = await api('GET', '/statuses', { token: TA, boutique: S.A.b1._id });
    check('Statut désactivé : smsActif = false (la case SMS disparaît)', r.body.data.find((s) => s.label === 'Réparé')?.smsActif === false, r.body.data);
    r = await api('PUT', `/sms/modeles/${S.A.repare._id}`, { token: TA, boutique: S.A.b1._id, body: { actif: null, texte: mRep.texteDefaut } });
    check('Remettre le texte par défaut : stocké « par défaut », réactivé', r.status === 200 && r.body.data.parDefaut && r.body.data.actif, r.body.data);

    // ---------- Essai ----------
    r = await api('POST', '/sms/test', { token: TA, boutique: S.A.b1._id, body: { texte: 'Test {client} - {boutique}', telephone: '22777666' } });
    check('SMS d\'essai : variables d\'exemple + vrai nom de la boutique, mis en file', r.status === 200 && r.body.data.message === 'Test Ahmed Ben Ali - Org SMS', r.body);
    r = await api('POST', '/sms/test', { token: TA, boutique: S.A.b1._id, body: { texte: 'Test', telephone: '12' } });
    check('SMS d\'essai : numéro invalide refusé', r.status === 400, r.body);

    // ---------- SMS libre depuis la réparation ----------
    r = await api('GET', `/sms/reparations/${S.repA1._id}`, { token: TA, boutique: S.A.b1._id });
    const mRepare = r.body.data?.modeles?.find((m) => m.label === 'Réparé');
    check('Réparation : modèles prêts (variables remplies), statut actuel repéré', r.status === 200 && mRepare?.actuel && /Ahmed/.test(mRepare.message) && !/\{/.test(mRepare.message), r.body.data);
    r = await api('POST', `/sms/reparations/${S.repA1._id}`, { token: TA, boutique: S.A.b1._id, body: { message: 'Bonjour {client}, merci de nous rappeler. {boutique}' } });
    rep = await sys(() => Reparation.findById(S.repA1._id).lean().exec());
    check('SMS libre : en file et ajouté à l\'historique de la réparation', r.status === 200 && rep.smsEnvoyes.at(-1).message === 'Bonjour Ahmed, merci de nous rappeler. Org SMS' && rep.smsEnvoyes.at(-1).statutEnvoi === 'en_attente', r.body);
    r = await api('POST', `/sms/reparations/${S.repA1b._id}`, { token: TA, boutique: S.A.b1._id, body: { message: 'Bonjour' } });
    check('SMS libre : client au numéro par défaut → refusé', r.status === 400 && /défaut/.test(r.body.message), r.body);

    // ---------- Historique + renvoi ----------
    r = await api('GET', '/sms/messages?statut=echec', { token: TA, boutique: 'all' });
    check('Historique filtré : échecs seulement', r.status === 200 && r.body.total >= 2 && r.body.data.every((m) => m.statut === 'echec'), r.body.total);
    const unEchec = r.body.data[0];
    r = await api('POST', `/sms/messages/${unEchec._id}/renvoyer`, { token: TA, boutique: S.A.b1._id });
    check('Renvoyer un SMS en échec : remis en file', r.status === 200 && r.body.data.statut === 'en_attente', r.body);
    r = await api('POST', `/sms/messages/${r.body.data._id}/renvoyer`, { token: TA, boutique: S.A.b1._id });
    check('Renvoyer un SMS qui n\'est pas en échec : refusé', r.status === 400, r.body);
    r = await api('GET', `/sms/messages?q=${encodeURIComponent('rappeler')}`, { token: TA, boutique: 'all' });
    check('Historique : recherche dans le texte', r.body.total === 1, r.body.total);

    // ---------- Simulateur ----------
    const sim = spawnSync(process.execPath, [path.join(__dirname, 'simulateurTelephoneSms.js'), `--jeton=${J4}`, `--url=http://127.0.0.1:${PORT}`, '--une-fois'], { encoding: 'utf8' });
    const restants = await sys(() => SmsMessage.countDocuments({ boutique: S.A.b1._id, statut: { $in: ['en_attente', 'reserve'] } }).exec());
    const delivres = await sys(() => SmsMessage.countDocuments({ boutique: S.A.b1._id, statut: 'delivre' }).exec());
    check('Simulateur : prend les SMS de la boutique, répond envoyé puis délivré', sim.status === 0 && /Simulateur connecté/.test(sim.stdout) && restants === 0 && delivres >= 4, { out: sim.stdout + sim.stderr, restants, delivres });
    const simKo = spawnSync(process.execPath, [path.join(__dirname, 'simulateurTelephoneSms.js'), `--jeton=${J3}`, `--url=http://127.0.0.1:${PORT}`, '--une-fois'], { encoding: 'utf8' });
    check('Simulateur avec un jeton remplacé : s\'arrête avec le motif', simKo.status === 1 && /scannez/.test(simKo.stderr), simKo.stderr);

    // ==================== Passerelle par société (textbee / téléphone), sans repli ====================
    r = await api('PUT', `/organisations/${S.B.org._id}`, { token: TS, body: { smsPasserelle: 'nimporte' } });
    check('Backoffice : passerelle inconnue refusée', r.status === 400, r.body);
    r = await api('PUT', `/organisations/${S.B.org._id}`, { token: TS, body: { smsPasserelle: 'textbee' } });
    orgB = await Organisation.findById(S.B.org._id).lean();
    check('Backoffice : société B passée sur la passerelle plateforme (textbee)', r.status === 200 && orgB.sms.passerelle === 'textbee', orgB.sms);
    r = await api('GET', '/sms/etat', { token: TB, boutique: S.B.b1._id });
    check('Société sur la plateforme : écran SMS sans téléphone (« plateforme »), jamais le mot textbee', r.status === 200 && r.body.data.passerelle === 'plateforme' && !JSON.stringify(r.body).includes('textbee'), r.body);
    r = await api('POST', '/sms/telephones', { token: TB, boutique: S.B.b1._id, body: { nom: 'X' } });
    check('Société sur la plateforme : lier un téléphone refusé', r.status === 400 && r.body.code === 'PASSERELLE_PLATEFORME', r.body);
    const ctxB = { organisation: S.B.org._id, boutique: S.B.b1._id };
    q = await sms.mettreEnFile({ ...ctxB, telephone: '22333444', message: 'Test plateforme' });
    check('Plateforme sans clé configurée : rien en file, message neutre', !q.ok && !q.sms && /indisponible/.test(q.erreur), q);
    process.env.TEXTBEE_API_KEY = 'cle-de-test';
    process.env.TEXTBEE_API_URL = 'http://127.0.0.1:9/injoignable'; // jamais d'appel réel
    q = await sms.mettreEnFile({ ...ctxB, telephone: '22333444', message: 'Test plateforme' });
    check('Société sur la plateforme : envoi direct par textbee (canal textbee, tenté)', q.sms?.canal === 'textbee' && q.sms.statut === 'echec', q.sms);
    await sys(() => SmsAppareil.updateMany({ boutique: S.A.b1._id }, { $set: { actif: false } }).exec());
    q = await sms.mettreEnFile({ ...ctxA, telephone: '22333555', message: 'Sans téléphone' });
    check('Société « téléphone » sans téléphone lié : JAMAIS de repli sur textbee', !q.ok && !q.sms && /Aucun téléphone/.test(q.erreur), q);
    delete process.env.TEXTBEE_API_KEY; delete process.env.TEXTBEE_API_URL;
    r = await api('POST', '/organisations', { token: TS, body: { nom: 'Soc Tel', smsActif: true, owner: { username: 'owner_tel', password: 'secret123', firstName: 'T', lastName: 'L' } } });
    const socTel = await Organisation.findOne({ nom: 'Soc Tel' }).lean();
    check('Nouvelle société avec l\'option : passerelle « téléphone » par défaut', r.status === 201 && socTel.sms.actif === true && socTel.sms.passerelle === 'telephone', socTel?.sms);

    // ---------- Migration : les sociétés existantes gardent leurs SMS ----------
    const orgsCol = mongoose.connection.collection('organisations');
    const anc = await orgsCol.insertOne({ nom: 'Ancienne Soc', isActive: true });
    const essai = await orgsCol.insertOne({ nom: 'Essai Soc', isActive: true, sms: { actif: false } });
    const simu = spawnSync(process.execPath, [path.join(__dirname, 'migrateSms.js')], { env: { ...process.env, MIGRATE_MONGODB_URI: URI }, encoding: 'utf8' });
    let ancDoc = await orgsCol.findOne({ _id: anc.insertedId });
    check('Migration (simulation) : rien d\'écrit', simu.status === 0 && !ancDoc.sms && /Simulation/.test(simu.stdout), simu.stdout + simu.stderr);
    const appl = spawnSync(process.execPath, [path.join(__dirname, 'migrateSms.js'), '--apply'], { env: { ...process.env, MIGRATE_MONGODB_URI: URI }, encoding: 'utf8' });
    ancDoc = await orgsCol.findOne({ _id: anc.insertedId });
    const essaiDoc = await orgsCol.findOne({ _id: essai.insertedId });
    check('Migration : ancienne société → SMS actif, « offert », passerelle textbee ; essai inchangé',
      appl.status === 0 && ancDoc.sms?.actif === true && ancDoc.sms?.facturation === 'offert' && ancDoc.sms?.passerelle === 'textbee' && essaiDoc.sms.actif === false && !essaiDoc.sms.facturation && !essaiDoc.sms.passerelle, { o: appl.stdout + appl.stderr, ancDoc, essaiDoc });
    const avant = (await orgsCol.findOne({ _id: S.B.org._id })).sms;
    spawnSync(process.execPath, [path.join(__dirname, 'migrateSms.js'), '--apply'], { env: { ...process.env, MIGRATE_MONGODB_URI: URI }, encoding: 'utf8' });
    const apres = (await orgsCol.findOne({ _id: S.B.org._id })).sms;
    check('Migration rejouée : une société déjà réglée (payant) n\'est pas touchée', JSON.stringify(avant) === JSON.stringify(apres) && apres.facturation === 'payant', { avant, apres });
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
