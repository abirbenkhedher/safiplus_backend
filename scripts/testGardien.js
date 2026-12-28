/* Test E2E — gardien anti-fraude. Base ISOLÉE (jamais la base configurée).
 * npm test -- gardien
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
  const [Organisation, Boutique, User, Famille, Categorie, Objet, Marque, TypeArticle, Status, Client, Reparation, Stock, DocumentVente, SessionCaisse, MouvementStock, MouvementCaisse] =
    ['Organisation', 'Boutique', 'User', 'Famille', 'Categorie', 'Objet', 'Marque', 'TypeArticle', 'Status', 'Client', 'Reparation', 'Stock', 'DocumentVente', 'SessionCaisse', 'MouvementStock', 'MouvementCaisse'].map(M);
  return runAsSystem(async () => {
    const org = await Organisation.create({ nom: 'Org G' });
    const A = await Boutique.create({ organisation: org._id, nom: 'Atelier G', code: 'TGA' });
    const mk = (u) => User.create({ password: 'secret123', lastName: 'T', ...u });
    const owner = await mk({ username: 'owner_g', firstName: 'Patron', role: 'ADMIN', isOwner: true, organisation: org._id });
    const mona = await mk({ username: 'mona_g', firstName: 'Mona', role: 'ADMIN', organisation: org._id, boutiques: [A._id] });
    const ali = await mk({ username: 'ali_g', firstName: 'Ali', role: 'COMMERCIAL', organisation: org._id, boutiques: [A._id], permissions: ['ventes'] });
    const sami = await mk({ username: 'sami_g', firstName: 'Sami', role: 'COMMERCIAL', organisation: org._id, boutiques: [A._id], permissions: ['ventes'] });
    const fam = await Famille.create({ organisation: org._id, nom: 'Téléphonie' });
    const cat = await Categorie.create({ organisation: org._id, nom: 'Smartphone', famille: fam._id });
    const obj = await Objet.create({ organisation: org._id, nom: 'Téléphone' });
    const mar = await Marque.create({ organisation: org._id, nom: 'Apple', objet: obj._id });
    const ta = await TypeArticle.create({ organisation: org._id, nom: 'Chargeur' });
    const st = await Status.create({ organisation: org._id, label: 'En cours' });
    const cli = await Client.create({ organisation: org._id, boutique: A._id, nom: 'Client G', phone: '20000021' });
    const stock = await Stock.create({ organisation: org._id, boutique: A._id, categorie: cat._id, typeArticle: ta._id, marque: mar._id, quantite: 50, createdBy: owner._id, designation: 'Chargeur 20W' });

    let n = 0;
    const vente = async ({ par, prix = 100, remisePct = 0, cout = null, promo = false, statut = 'valide', date = ilYa(3), type = 'TICKET' }) => {
      n += 1;
      const d = new DocumentVente({
        organisation: org._id, boutique: A._id, type, numero: `${type}-T-${n}`, statut: 'brouillon', date, client: cli._id, createdBy: par._id,
        prixSaisis: 'TTC', remiseGlobaleType: 'pct', remiseGlobaleValeur: remisePct,
        lignes: [{ type: cout != null ? 'article' : 'libre', stock: cout != null ? stock._id : null, designation: 'Chargeur 20W', quantite: 1, prixUnitaire: prix, tauxTVA: 0, coutUnitaire: cout, promotion: promo ? new mongoose.Types.ObjectId() : null }],
      });
      d.calculer();
      d.statut = statut;
      if (statut === 'annule') { d.annuleLe = ilYa(2); d.annulePar = par._id; d.motifAnnulation = 'erreur'; }
      await d.save();
      return d;
    };
    // Ali : 10 ventes remisées de 25 % (habitude de l'équipe : ~4 %) + 1 vente sous le coût + 4 annulations
    for (let i = 0; i < 10; i++) await vente({ par: ali, remisePct: 25 });
    await vente({ par: ali, prix: 60, cout: 80 });
    for (let i = 0; i < 4; i++) await vente({ par: ali, statut: 'annule' });
    // Sami : 10 ventes dont une remisée de 40 % + une vente en promotion sous le coût
    for (let i = 0; i < 9; i++) await vente({ par: sami });
    await vente({ par: sami, remisePct: 40 });
    await vente({ par: sami, prix: 50, cout: 70, promo: true });
    // Mona (admin, pas propriétaire) : une vente remisée de 50 %
    await vente({ par: mona, remisePct: 50 });
    // Propriétaire : remises de 60 % → jamais signalé, et hors comparaison
    for (let i = 0; i < 3; i++) await vente({ par: owner, remisePct: 60 });
    // Hors période (40 jours) : ne compte pas dans la période
    await vente({ par: sami, remisePct: 90, date: ilYa(40) });

    // Caisse
    const session = (x) => SessionCaisse.create({ organisation: org._id, boutique: A._id, statut: 'fermee', ouvertureLe: ilYa(5), ouvertPar: x.par._id, fermeLe: x.le || ilYa(4), fermePar: x.par._id, montantCompte: 100, ecart: x.ecart, numero: x.numero, rouvertures: x.rouvertures || [] });
    await session({ par: sami, ecart: -10, numero: 'C1', le: ilYa(4) });
    await session({ par: sami, ecart: -8, numero: 'C2', le: ilYa(3) });
    await session({ par: ali, ecart: 30, numero: 'C3', rouvertures: [{ date: ilYa(2), par: sami._id, motif: 'oubli' }] });
    await session({ par: ali, ecart: -2, numero: 'C4' });               // petit écart : ignoré
    await session({ par: owner, ecart: -100, numero: 'C5' });           // propriétaire : ignoré
    const sCaisse = await session({ par: ali, ecart: 0, numero: 'C6' });
    await MouvementCaisse.create({ organisation: org._id, boutique: A._id, session: sCaisse._id, type: 'SORTIE', categorie: 'autre', montant: 150, motif: 'divers', createdBy: ali._id });
    await MouvementCaisse.create({ organisation: org._id, boutique: A._id, session: sCaisse._id, type: 'SORTIE', categorie: 'depense', montant: 300, motif: 'loyer', createdBy: ali._id }); // dépense : ignorée

    // Stock
    const mvt = (x) => MouvementStock.create({ organisation: org._id, boutique: A._id, stock: stock._id, createdBy: x.par._id, type: x.type, quantite: -x.qte, quantiteAvant: 50, quantiteApres: 50 - x.qte, coutUnitaire: x.cout, motif: x.motif || '', sourceId: x.source || null });
    await mvt({ par: ali, type: 'RETRAIT_MANUEL', qte: 2, cout: 30 });
    await mvt({ par: ali, type: 'RETRAIT_MANUEL', qte: 1, cout: 5 });   // petite sortie : ignorée
    const inv = new mongoose.Types.ObjectId();
    await mvt({ par: sami, type: 'INVENTAIRE', qte: 3, cout: 20, source: inv });
    await mvt({ par: sami, type: 'INVENTAIRE', qte: 2, cout: 20, source: inv });

    // Réparation : prix baissé de 200 à 50 par Sami ; baisse de 5 DT ignorée
    const rep = await Reparation.create({
      organisation: org._id, boutique: A._id, client: cli._id, categorie: cat._id, objet: obj._id, marque: mar._id, panneType: ['Écran'],
      status: st._id, createdBy: owner._id, prix: 50, acompte: 30,
      modifications: [
        { field: 'prix', oldValue: 200, newValue: 50, modifiedBy: sami._id, modifiedAt: ilYa(1) },
        { field: 'prix', oldValue: 55, newValue: 50, modifiedBy: ali._id, modifiedAt: ilYa(1) },
      ],
    });
    return { A, ali, sami, mona, rep };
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
    const T = await login('owner_g');
    const TM = await login('mona_g');
    const TA = await login('ali_g');
    const o = (token = T) => ({ token, boutique: S.A._id });

    let r = await api('GET', '/gardien', o());
    const d = r.body?.data;
    const al = d?.alertes || [];
    const de = (regle, qui) => al.filter((a) => a.regle === regle && (!qui || a.employe?._id === String(qui._id)));
    const resume = al.map((a) => `${a.regle}/${a.employe?.nom}/${a.gravite}`);
    check('Analyse : 200, période par défaut de 30 jours', r.status === 200 && d?.periode?.du && d?.periode?.au, r.body);
    check('Remises élevées : Ali signalé (haute), comparé à l\'équipe', de('remise_employe', S.ali).length === 1 && de('remise_employe', S.ali)[0].gravite === 'haute' && /équipe/.test(de('remise_employe', S.ali)[0].detail), de('remise_employe', S.ali));
    check('Sami (remises normales) non signalé pour ses remises', de('remise_employe', S.sami).length === 0, de('remise_employe', S.sami));
    check('Vente sous le coût : 20 DT de perte (moyenne)', de('sous_cout', S.ali).length === 1 && de('sous_cout', S.ali)[0].montant === 20 && de('sous_cout', S.ali)[0].gravite === 'moyenne', de('sous_cout', S.ali));
    check('Sous le coût en promotion : faible', de('sous_cout', S.sami)[0]?.gravite === 'faible', de('sous_cout', S.sami));
    check('Vente remisée de 40 % : signalée (faible)', de('remise_vente', S.sami).length === 1 && de('remise_vente', S.sami)[0].gravite === 'faible' && de('remise_vente', S.sami)[0].lien?.path?.startsWith('/ventes?type=TICKET&doc='), de('remise_vente', S.sami));
    check('Annulations en série : Ali (4), haute', de('annulations_employe', S.ali).length === 1 && de('annulations_employe', S.ali)[0].gravite === 'haute', de('annulations_employe', S.ali));
    check('Manquants de caisse répétés : 2 alertes hautes pour Sami', de('caisse_manquant', S.sami).length === 2 && de('caisse_manquant', S.sami).every((a) => a.gravite === 'haute'), de('caisse_manquant', S.sami));
    check('Petit écart (−2 DT) ignoré', de('caisse_manquant', S.ali).length === 0, de('caisse_manquant', S.ali));
    check('Excédent de caisse et caisse rouverte : faibles', de('caisse_excedent', S.ali).length === 1 && de('caisse_rouverte', S.sami).length === 1, [de('caisse_excedent'), de('caisse_rouverte')]);
    check("Sortie d'espèces « autre » de 150 DT signalée, dépense ignorée", de('caisse_sortie', S.ali).length === 1 && de('caisse_sortie', S.ali)[0].montant === 150, de('caisse_sortie'));
    check('Retrait manuel 2 × 30 DT signalé, petit retrait ignoré', de('stock_sortie', S.ali).length === 1 && de('stock_sortie', S.ali)[0].montant === 60, de('stock_sortie'));
    check("Inventaire : une seule alerte, 5 articles, 100 DT", de('stock_inventaire', S.sami).length === 1 && de('stock_inventaire', S.sami)[0].montant === 100 && de('stock_inventaire', S.sami)[0].gravite === 'moyenne', de('stock_inventaire'));
    check('Prix de réparation baissé 200 → 50 : haute ; baisse de 5 DT ignorée', de('prix_baisse', S.sami).length === 1 && de('prix_baisse', S.sami)[0].gravite === 'haute' && de('prix_baisse', S.ali).length === 0, de('prix_baisse'));
    check('Administratrice (pas propriétaire) visible pour le propriétaire', de('remise_vente', S.mona).length === 1 && de('remise_employe', S.mona).length === 1, de('remise_vente', S.mona));
    check('Propriétaire jamais signalé', !al.some((a) => a.employe?.nom?.startsWith('Patron')), resume);
    check('Vente hors période ignorée (15 alertes au total)', al.length === 15, resume);
    check('Tri : alertes hautes en premier', al[0]?.gravite === 'haute', al[0]);
    check('Résumé par employé : Ali ou Sami en tête', ['Ali T', 'Sami T'].includes(d?.resume?.parEmploye?.[0]?.employe?.nom), d?.resume?.parEmploye);

    // Vérifié / à revoir
    const cible = de('annulations_employe', S.ali)[0];
    r = await api('POST', '/gardien/vu', { ...o(), body: { cle: cible.cle, note: 'Erreurs de caisse expliquées' } });
    check('Marquer vérifié', r.status === 200 && r.body?.data?.vu === true, r.body);
    r = await api('GET', '/gardien', o());
    const apres = r.body.data.alertes.find((a) => a.cle === cible.cle);
    check('Alerte vérifiée : note + auteur, en fin de liste, plus comptée « à voir »', apres?.vu?.note === 'Erreurs de caisse expliquées' && /Patron/.test(apres.vu.par) && r.body.data.resume.aVoir === 14 && r.body.data.alertes.at(-1).cle === cible.cle, { vu: apres?.vu, aVoir: r.body.data.resume.aVoir });
    r = await api('GET', '/gardien/resume', o());
    check('Résumé (badge) : 14 à voir', r.status === 200 && r.body?.data?.aVoir === 14 && r.body.data.haute >= 1, r.body);
    r = await api('POST', '/gardien/vu', { ...o(), body: { cle: cible.cle, vu: false } });
    r = await api('GET', '/gardien/resume', o());
    check('« À revoir » : de nouveau 15', r.body?.data?.aVoir === 15, r.body);
    r = await api('POST', '/gardien/vu', { ...o(), body: { cle: 'n importe quoi $' } });
    check('Clé invalide refusée', r.status === 400, r.status);

    // Période
    r = await api('GET', '/gardien?du=2026-13-45&au=2026-01-01', o());
    check('Période invalide : 400', r.status === 400, r.status);
    const jour = (j) => { const x = ilYa(j); return `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, '0')}-${String(x.getDate()).padStart(2, '0')}`; };
    r = await api('GET', `/gardien?du=${jour(45)}&au=${jour(35)}`, o());
    check('Période choisie (il y a 45 à 35 jours) : seule la vente remisée de 90 % ressort', r.status === 200 && r.body.data.alertes.length === 1 && r.body.data.alertes[0].regle === 'remise_vente', r.body?.data?.alertes?.map((a) => a.regle));

    // Droits
    r = await api('GET', '/gardien', o(TM));
    const alM = r.body?.data?.alertes || [];
    check('Admin non propriétaire : ne voit ni ses alertes ni celles des admins', r.status === 200 && !alM.some((a) => a.employe?._id === String(S.mona._id)) && alM.length === 13, alM.map((a) => a.employe?.nom));
    r = await api('GET', '/gardien', o(TA));
    check('Employé : refusé', r.status === 403, r.status);
    r = await api('POST', '/gardien/vu', { ...o(TA), body: { cle: cible.cle } });
    check('Employé : ne peut pas marquer vérifié', r.status === 403, r.status);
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
