/* Test — Cahier V1.9 §4–5 : compte client (crédit libre, titres, créance totale). Base ISOLÉE.
 * npm run test:compte
 */
const path = require('path');
const BACK = path.join(__dirname, '..');
const req = (p) => require(path.join(BACK, p));
const mongoose = req('node_modules/mongoose');
const { runWithTenant } = req('src/config/tenantContext');

const URI = process.env.TEST_MONGODB_URI || '';
const dbName = (URI.split('/')[3] || '').split('?')[0];
if (!URI.startsWith('mongodb://') || !/test/i.test(dbName)) {
  console.error('Refus : TEST_MONGODB_URI doit pointer vers une base dont le nom contient "test".');
  process.exit(2);
}
const results = [];
const check = (name, cond, info) => {
  results.push({ name, ok: !!cond });
  console.log(`${cond ? '✅' : '❌'} ${name}${cond ? '' : ' → ' + JSON.stringify(info)}`);
};
const RS_HOST = new URL(URI.replace('mongodb://', 'http://')).host;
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

(async () => {
  await initReplicaSet();
  await mongoose.connect(URI);
  await mongoose.connection.dropDatabase();
  const cc = req('src/services/compteClientService');
  const oid = () => new mongoose.Types.ObjectId();
  const db = mongoose.connection.db;
  const org = oid(); const A = oid(); const user = oid();
  const ahmed = oid(); const abc = oid(); const sami = oid(); const rien = oid();
  await db.collection('boutiques').insertOne({ _id: A, organisation: org, nom: 'Centre-ville' });
  await db.collection('users').insertOne({ _id: user, username: 'ali', firstName: 'Ali', lastName: 'T', organisation: org });
  await db.collection('clients').insertMany([ahmed, abc, sami, rien].map((_id, i) => ({ _id, organisation: org, nom: ['Ahmed', 'ABC', 'Sami', 'Rien'][i], code: `C-00${i + 1}` })));
  const base = { organisation: org, boutique: A, statut: 'valide', isDeleted: false, createdBy: user, montantAvoirs: 0, reparations: [] };
  const d = (s) => new Date(s);
  const bl1 = oid(); const bl2 = oid(); const fAbc = oid(); const fRep = oid(); const rep1 = oid(); const rep2 = oid();
  // Ahmed (exemple §5) : 100 dont 50 espèces + traite 50 ; 60 dont 40 espèces → crédit libre 20, créance 70
  await db.collection('documentventes').insertMany([
    { ...base, _id: bl1, type: 'TICKET', numero: 'TK-001', client: ahmed, date: d('2026-11-05'), netAPayer: 100, montantRegleDirect: 100, commercial: user, lignes: [{ designation: 'Chargeur Samsung', quantite: 1, prixUnitaire: 60, montantTTC: 60 }] },
    { ...base, _id: bl2, type: 'TICKET', numero: 'TK-002', client: ahmed, date: d('2026-11-15'), netAPayer: 60, montantRegleDirect: 40, lignes: [] },
    // ABC (§6) : 5000, 1000 espèces + 2 traites de 1500 → crédit libre 1000, créance 4000, échéance 15/01/2027
    { ...base, _id: fAbc, type: 'FACTURE', numero: 'FA-001', client: abc, date: d('2026-12-01'), dateEcheance: d('2026-12-10'), netAPayer: 5000, montantRegleDirect: 4000, lignes: [] },
    // Sami : facture d'une réparation (prix 500, acompte 350 sur la réparation) → 150 une seule fois
    { ...base, _id: fRep, type: 'FACTURE', numero: 'FA-002', client: sami, date: d('2026-12-02'), netAPayer: 500, montantRegleDirect: 0, reparations: [rep1], lignes: [] },
  ]);
  const reg = (x) => ({ organisation: org, boutique: A, statut: 'valide', sens: 'ENCAISSEMENT', createdBy: user, montantAffecte: x.montant, ...x });
  await db.collection('reglements').insertMany([
    reg({ _id: oid(), client: ahmed, mode: 'ESPECES', montant: 50, date: d('2026-11-05'), affectations: [{ document: bl1, montant: 50 }] }),
    reg({ _id: oid(), client: ahmed, mode: 'TRAITE', montant: 50, date: d('2026-11-20'), etatCheque: 'en_portefeuille', dateEcheance: d('2027-12-20'), affectations: [{ document: bl1, montant: 50 }] }),
    reg({ _id: oid(), client: ahmed, mode: 'ESPECES', montant: 40, date: d('2026-11-15'), affectations: [{ document: bl2, montant: 40 }] }),
    reg({ _id: oid(), client: abc, mode: 'ESPECES', montant: 1000, date: d('2026-12-01'), affectations: [{ document: fAbc, montant: 1000 }] }),
    reg({ _id: oid(), client: abc, mode: 'TRAITE', montant: 1500, date: d('2026-12-01'), etatCheque: 'en_portefeuille', dateEcheance: d('2027-01-15'), affectations: [{ document: fAbc, montant: 1500 }] }),
    reg({ _id: oid(), client: abc, mode: 'TRAITE', montant: 1500, date: d('2026-12-01'), etatCheque: 'en_portefeuille', dateEcheance: d('2027-02-15'), affectations: [{ document: fAbc, montant: 1500 }] }),
    // Chèque déjà encaissé : définitif, plus un titre en attente
    reg({ _id: oid(), client: sami, mode: 'CHEQUE', montant: 30, date: d('2026-12-03'), etatCheque: 'encaisse', montantAffecte: 0, affectations: [] }),
  ]);
  await db.collection('reparations').insertMany([
    { _id: rep1, organisation: org, boutique: A, client: sami, numero: 'R-1', prix: 500, acompte: 350, isDeleted: false, createdAt: d('2026-11-30') },
    { _id: rep2, organisation: org, boutique: A, client: sami, numero: 'R-2', prix: 80, acompte: 20, isDeleted: false, createdAt: d('2026-12-04') }, // non facturée : 60
  ]);
  await db.collection('venteoccasions').insertOne({
    _id: oid(), organisation: org, boutique: A, client: sami, numero: 'VO-1', statut: 'vendu', prix: 300, isDeleted: false,
    paiements: [{ montant: 100, date: d('2026-12-05') }], echeances: [{ date: d('2026-12-10'), montant: 100, montantPaye: 0 }, { date: d('2027-03-10'), montant: 100, montantPaye: 0 }],
  });

  const ctx = { organisation: org, boutiques: [A], boutique: A, allowed: [A] };
  const comptes = await runWithTenant(ctx, () => cc.calculer());
  const c = (id) => (comptes.get(String(id)) ? cc.formater(comptes.get(String(id))) : cc.COMPTE_VIDE);

  const a = c(ahmed);
  check('Ahmed : reste à payer (crédit libre) 20, la traite reçue est déduite', a.creditLibre === 20, a);
  check('Ahmed : traites 50, créance totale 70, encaissé 90, achats 160', a.traites === 50 && a.creanceTotale === 70 && a.encaisse === 90 && a.achats === 160, a);
  const b = c(abc);
  check('ABC : crédit libre 1000, créance totale 4000, prochaine échéance 15/01/2027', b.creditLibre === 1000 && b.creanceTotale === 4000 && new Date(b.prochaineEcheance).toISOString().startsWith('2027-01-15'), b);
  check('ABC : facture échue (10/12) → montant échu 1000, état retard', b.echu === 1000 && b.etat === 'retard', b);
  const s = c(sami);
  check('Sami : réparation facturée une fois (150) − paiement non affecté 30 + non facturée 60 + occasion 200 = 380', s.creditLibre === 380, s);
  check('Sami : chèque encaissé = définitif (pas un titre), échéance occasion échue 100', s.cheques === 0 && s.echu === 100, s);
  check('Sami : 3 documents avec crédit libre', s.nbDocumentsCredit === 3, s);
  check('Client sans opération : tout à 0, soldé', c(rien).creditLibre === 0 && c(rien).etat === 'solde');

  // Filtres de la liste
  const tous = [ahmed, abc, sami, rien].map((id) => ({ id, compte: c(id), brut: comptes.get(String(id)) }));
  const f = (q) => tous.filter((x) => cc.garder(x.compte, x.brut, q)).map((x) => String(x.id));
  check('Filtre traite : Ahmed et ABC', JSON.stringify(f({ compte: 'traite' }).sort()) === JSON.stringify([ahmed, abc].map(String).sort()));
  check('Filtre retard : ABC et Sami', f({ compte: 'retard' }).length === 2 && f({ compte: 'retard' }).includes(String(abc)) && f({ compte: 'retard' }).includes(String(sami)));
  check('Filtre soldé : Rien seulement', JSON.stringify(f({ compte: 'solde' })) === JSON.stringify([String(rien)]));
  check('Filtre montant ≥ 100 : ABC et Sami', f({ montantMin: 100 }).length === 2);
  check('Filtre vendeur (Ali) : Ahmed ? non (sa vente due TK-002 sans vendeur)', !f({ vendeur: String(user) }).includes(String(ahmed)));

  // §5 Détail
  const det = await runWithTenant(ctx, () => cc.detail(String(ahmed)));
  const tk1 = det.documents.find((x) => x.numero === 'TK-001');
  const tk2 = det.documents.find((x) => x.numero === 'TK-002');
  check('Détail TK-001 : 100 = encaissé 50 + traite 50, libre 0, couvert par titre', tk1.encaisse === 50 && tk1.traites === 50 && tk1.creditLibre === 0 && tk1.statut === 'Couvert par titre', tk1);
  check('Détail TK-002 : encaissé 40, libre 20', tk2.encaisse === 40 && tk2.creditLibre === 20 && tk2.statut === 'Crédit libre', tk2);
  check('Détail : en-tête identique à la liste (créance 70)', det.compte.creanceTotale === 70 && det.compte.creditLibre === 20, det.compte);
  const detS = await runWithTenant(ctx, () => cc.detail(String(sami)));
  check('Détail Sami : facture FA-002, réparation R-2 et occasion VO-1, pas R-1 en double', ['FA-002', 'R-2', 'VO-1'].every((n) => detS.documents.some((x) => x.numero === n)) && !detS.documents.some((x) => x.numero === 'R-1'), detS.documents.map((x) => x.numero));

  // Liste des clients (contrôleur) : tri, page, total du crédit libre de TOUS les filtrés
  const ctrl = req('src/controllers/clientController');
  const liste = (query) => runWithTenant(ctx, () => new Promise((resolve, reject) => {
    const res = { status() { return this; }, json: resolve };
    Promise.resolve(ctrl.getAll({ query, user: { _id: user } }, res)).catch(reject);
  }));
  const l1 = await liste({ avecCompte: '1', tri: 'reste_desc', limit: '2', page: '1' });
  check('Liste triée par reste à payer : ABC (1000) puis Sami (380)', l1.data.map((x) => x.nom).join(',') === 'ABC,Sami', l1.data.map((x) => x.nom));
  check('Liste : total crédit libre 1400 sur les 4 clients (pas seulement la page), titres 3050', l1.totaux.creditLibre === 1400 && l1.totaux.titres === 3050 && l1.pagination.total === 4, l1.totaux);
  const l2 = await liste({ avecCompte: '1', compte: 'traite', search: 'ahm' });
  check('Liste : filtre traite + recherche « ahm » → Ahmed, reste à payer 20', l2.data.length === 1 && l2.data[0].compte.creditLibre === 20 && l2.totaux.creditLibre === 20, l2.data);

  // ============================================================
  // ✅ §6 / §7 / §18 : cycle des titres avec les vrais services (création, banque, rejet, remplacement)
  // ============================================================
  const vs = req('src/services/venteService');
  const ts = req('src/services/titresClientService');
  const karim = oid(); const tkK = oid();
  await db.collection('clients').insertOne({ _id: karim, organisation: org, nom: 'Karim', code: 'C-009' });
  await db.collection('documentventes').insertOne({ ...base, _id: tkK, type: 'TICKET', numero: 'TK-100', client: karim, date: d('2026-12-01'), netAPayer: 200, montantRegleDirect: 0, lignes: [] });
  const sur = (fn) => runWithTenant(ctx, fn);
  const compteK = async () => cc.formater((await sur(() => cc.calculer([karim]))).get(String(karim)));
  const t1 = await sur(() => vs.creerReglement({ client: karim, mode: 'TRAITE', montant: 60, reference: 'T-001', banque: 'BIAT', dateEmission: '2026-12-01', dateEcheance: '2027-01-20', affectations: [{ document: tkK, montant: 60 }], auto: false }, user));
  let k = await compteK();
  check('Traite reçue : crédit libre 140 (déduite tout de suite), traites 60, créance 200', k.creditLibre === 140 && k.traites === 60 && k.creanceTotale === 200, k);
  check('Traite : date d\'émission et suivi « reçu » enregistrés', t1.dateEmission && t1.suiviTitre?.[0]?.etat === 'recu', t1);
  const rem = await sur(() => ts.remettre(t1._id, { compteBancaire: 'BIAT 0123' }, user));
  k = await compteK();
  check('Remise à la banque : statut remis, compte de destination, toujours en attente (créance 200)', rem.etatCheque === 'remis_banque' && rem.compteBancaire === 'BIAT 0123' && k.traites === 60 && k.creditLibre === 140, { rem: rem.etatCheque, k });
  const enc = await sur(() => ts.encaisser(t1._id, { date: '2026-12-20' }, user));
  k = await compteK();
  check('Encaissement : date réelle, plus en attente, crédit libre inchangé (140)', enc.etatCheque === 'encaisse' && enc.dateEncaissement && k.traites === 0 && k.creditLibre === 140, k);
  let deux = null;
  try { await sur(() => ts.encaisser(t1._id, {}, user)); } catch (e) { deux = e; }
  check('Encaissement une seule fois (2e refus 409)', deux?.statusCode === 409, deux?.message);

  const c1 = await sur(() => vs.creerReglement({ client: karim, mode: 'CHEQUE', montant: 50, reference: 'CH-77', affectations: [{ document: tkK, montant: 50 }], auto: false }, user));
  k = await compteK();
  check('Chèque reçu : crédit libre 90, chèques 50', k.creditLibre === 90 && k.cheques === 50, k);
  const rej = await sur(() => ts.rejeter(c1._id, { motif: 'Provision insuffisante' }, user));
  k = await compteK();
  check('Rejet : règlement annulé, état impayé, le crédit libre remonte (140), chèques 0', rej.statut === 'annule' && rej.etatCheque === 'impaye' && rej.motifRejet === 'Provision insuffisante' && k.creditLibre === 140 && k.cheques === 0, { rej: [rej.statut, rej.etatCheque], k });

  const t2 = await sur(() => vs.creerReglement({ client: karim, mode: 'TRAITE', montant: 30, reference: 'T-002', dateEcheance: '2027-02-01', affectations: [{ document: tkK, montant: 30 }], auto: false }, user));
  const remp = await sur(() => ts.remplacer(t2._id, { mode: 'CHEQUE', reference: 'CH-88', banque: 'STB', motif: 'Client préfère un chèque' }, user));
  k = await compteK();
  check('Remplacement : ancien « remplacé » et lié, nouveau chèque actif du même montant', remp.ancien.etatCheque === 'remplace' && remp.ancien.statut === 'annule' && String(remp.ancien.remplacePar) === String(remp.nouveau._id) && remp.nouveau.montant === 30 && remp.nouveau.mode === 'CHEQUE', remp.ancien);
  check('Remplacement : seul le titre actif compte (libre 110, chèques 30, traites 0)', k.creditLibre === 110 && k.cheques === 30 && k.traites === 0, k);

  const lst = await sur(() => ts.lister({ client: String(karim) }));
  const st = (ref) => lst.lignes.find((x) => x.reference === ref)?.statutTitre;
  check('Portefeuille : T-001 encaissé, CH-77 rejeté, T-002 remplacé, CH-88 en portefeuille', st('T-001') === 'encaisse' && st('CH-77') === 'rejete' && st('T-002') === 'remplace' && st('CH-88') === 'en_portefeuille', lst.lignes.map((x) => [x.reference, x.statutTitre]));
  check('Portefeuille : total en attente 30', lst.totaux.attente === 30, lst.totaux);
  check('Statut calculé : échéance passée non encaissée → échu ; aujourd\'hui → à échéance', ts.statutTitre({ statut: 'valide', etatCheque: 'en_portefeuille', dateEcheance: new Date(Date.now() - 2 * 864e5) }) === 'echu' && ts.statutTitre({ statut: 'valide', etatCheque: 'remis_banque', dateEcheance: new Date() }) === 'a_echeance');

  const detK = await sur(() => cc.detail(String(karim)));
  const fin = detK.releve[detK.releve.length - 1];
  check('Relevé : dernière ligne = compte (libre 110, titres 30, créance 140)', fin.libre === 110 && fin.titres === 30 && fin.creance === 140, detK.releve.map((x) => [x.operation, x.libre, x.titres]));
  check('Relevé : traite reçue, encaissement confirmé, chèque rejeté, traite remplacée', ['Traite reçue n° T-001', 'Encaissement confirmé', 'rejeté (impayé)', 'remplacée par CH-88'].every((t) => detK.releve.some((x) => x.operation.includes(t))), detK.releve.map((x) => x.operation));
  check('Onglets : 4 règlements avec statuts, échéance du chèque actif listée', detK.reglements.length === 4 && detK.echeances.some((e) => e.numero === 'CH-88'), detK.reglements.map((x) => x.libelleStatut));

  // ============================================================
  // ✅ §8 : par boutique / global ; §9 : relevé sur période + Excel ; §10 : échéances clients
  // ============================================================
  const B = oid();
  await db.collection('boutiques').insertOne({ _id: B, organisation: org, nom: 'Lycée', code: 'LYC' });
  await db.collection('documentventes').insertOne({ ...base, boutique: B, _id: oid(), type: 'TICKET', numero: 'TK-B1', client: ahmed, date: d('2026-12-08'), netAPayer: 80, montantRegleDirect: 0, lignes: [] });
  const ctx2 = { ...ctx, allowed: [A, B] };
  const sur2 = (fn) => runWithTenant(ctx2, fn);
  const dA = await sur2(() => cc.detail(String(ahmed)));
  check('Portée par défaut = boutique connectée : Ahmed 20 (TK-B1 de Lycée non compté)', dA.compte.creditLibre === 20, dA.compte);
  const pb = dA.parBoutique;
  const lb = (nom) => pb?.lignes.find((x) => x.nom === nom);
  check('Par boutique : Centre-ville 20 / 50 / 70, Lycée 80 / 0 / 80, total 100 / 50 / 150', lb('Centre-ville')?.creditLibre === 20 && lb('Centre-ville')?.traites === 50 && lb('Centre-ville')?.creanceTotale === 70 && lb('Lycée')?.creditLibre === 80 && lb('Lycée')?.creanceTotale === 80 && pb.total.creditLibre === 100 && pb.total.creanceTotale === 150, pb);
  const dT = await sur2(() => cc.detail(String(ahmed), { boutique: 'toutes' }));
  check('Portée « toutes » : crédit libre 100, relevé avec la boutique de la vente', dT.compte.creditLibre === 100 && dT.releve.some((e) => e.document === 'TK-B1' && e.boutique === 'Lycée'), dT.releve.map((e) => [e.operation, e.boutique]));
  const dB = await sur2(() => cc.detail(String(ahmed), { boutique: String(B) }));
  check('Portée Lycée seule : 80, aucun règlement de Centre-ville', dB.compte.creditLibre === 80 && dB.reglements.length === 0, dB.compte);
  let interdit = null;
  try { await sur2(() => cc.detail(String(ahmed), { boutique: String(oid()) })); } catch (e) { interdit = e; }
  check('Boutique non autorisée → 403', interdit?.statusCode === 403, interdit?.message);
  check('Une seule boutique autorisée : pas de tableau par boutique', (await sur(() => cc.detail(String(ahmed)))).parBoutique === null);
  const pr = cc.periodeReleve(dT.releve, '2026-11-16', '2026-11-30');
  check('Relevé du 16 au 30/11 : solde antérieur 70 (après TK-002), 1 opération (traite), final 20 / 50', pr.anterieur.creance === 70 && pr.lignes.length === 1 && pr.final.libre === 20 && pr.final.titres === 50 && pr.actuel.libre === 100, { ant: pr.anterieur, l: pr.lignes.map((e) => e.operation), fin: pr.final });
  const buf = await cc.excelReleve(dT, { nom: 'Ahmed', code: 'C-001' }, { du: '2026-11-16' }).xlsx.writeBuffer();
  check('Relevé Excel généré', buf.byteLength > 1000);

  const es = req('src/services/echeancesClientsService');
  const nadia = oid(); const tkN1 = oid(); const tkN2 = oid();
  const dans = (n) => { const x = new Date(); x.setHours(12, 0, 0, 0); x.setDate(x.getDate() + n); return x; };
  await db.collection('clients').insertOne({ _id: nadia, organisation: org, nom: 'Nadia', code: 'C-010', phone: '22000000' });
  await db.collection('documentventes').insertMany([
    { ...base, _id: tkN1, type: 'TICKET', numero: 'TK-N1', client: nadia, date: d('2026-12-01'), netAPayer: 500, montantRegleDirect: 300, lignes: [] },
    { ...base, _id: tkN2, type: 'TICKET', numero: 'TK-N2', client: nadia, date: d('2026-12-02'), dateEcheance: dans(20), netAPayer: 50, montantRegleDirect: 0, commercial: user, lignes: [] },
  ]);
  await db.collection('reglements').insertMany([
    reg({ _id: oid(), client: nadia, mode: 'TRAITE', montant: 100, date: d('2026-12-01'), etatCheque: 'en_portefeuille', dateEcheance: dans(0), affectations: [{ document: tkN1, montant: 100 }] }),
    reg({ _id: oid(), client: nadia, mode: 'CHEQUE', montant: 100, date: d('2026-12-01'), banque: 'BIAT', etatCheque: 'remis_banque', dateEcheance: dans(5), affectations: [{ document: tkN1, montant: 100 }] }),
    reg({ _id: oid(), client: nadia, mode: 'TRAITE', montant: 100, date: d('2026-12-01'), etatCheque: 'en_portefeuille', dateEcheance: dans(60), affectations: [{ document: tkN1, montant: 100 }] }),
  ]);
  const ec = await sur(() => es.lister({ client: String(nadia) }));
  check('Échéances Nadia : crédit libre 250, traites 200, chèques 100, créance 550, sans échéance 200, échu 0', ec.kpis.creditLibre === 250 && ec.kpis.traites === 200 && ec.kpis.cheques === 100 && ec.kpis.creanceTotale === 550 && ec.kpis.sansEcheance === 200 && ec.kpis.echu === 0, ec.kpis);
  check('Prévisions : aujourd\'hui 100, 7 jours 200, 30 jours 250, par mois = 350 daté (sans échéance à part)', ec.previsions.aujourdhui === 100 && ec.previsions.j7 === 200 && ec.previsions.j30 === 250 && ec.previsions.parMois.reduce((s, m) => s + m.montant, 0) === 350, ec.previsions);
  check('Lignes triées par échéance, sans échéance en dernier', ec.lignes.length === 5 && !ec.lignes[4].date && ec.lignes[0].statut === 'aujourdhui', ec.lignes.map((l) => [l.type, l.statut, l.montant]));
  const n = async (q) => (await sur(() => es.lister({ client: String(nadia), ...q }))).lignes.length;
  check('Filtres : banque BIAT 1, type crédit 2, sans échéance 1, vendeur Ali 1, échéance dans 30 j 3', (await n({ banque: 'biat' })) === 1 && (await n({ type: 'CREDIT' })) === 2 && (await n({ statut: 'sans_echeance' })) === 1 && (await n({ vendeur: String(user) })) === 1 && (await n({ du: dans(0).toISOString().slice(0, 10), au: dans(30).toISOString().slice(0, 10) })) === 3);
  const tout = await sur2(() => es.lister({ boutique: 'toutes' }));
  check('Toutes les boutiques : la vente de Lycée (TK-B1) apparaît avec sa boutique', tout.lignes.some((l) => l.numero === 'TK-B1' && l.boutiqueNom === 'Lycée'));
  check('Échéances Excel généré', (await es.excel(ec).xlsx.writeBuffer()).byteLength > 1000);

  await mongoose.disconnect();
  const ko = results.filter((r) => !r.ok).length;
  console.log(`\n${results.length - ko}/${results.length} OK`);
  process.exit(ko ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
