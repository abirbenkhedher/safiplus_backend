const mongoose = require('mongoose');
const DocumentVente = require('../models/DocumentVente');
const Reglement = require('../models/Reglement');
const Reparation = require('../models/Reparation');
const VenteOccasion = require('../models/VenteOccasion');
const { prixTotalReparation } = require('../utils/statutReparation');
const { toM, fromM } = require('../utils/money');
const { AppError } = require('../utils/appError');
require('../models/User');
const { getTenant, runWithTenant } = require('../config/tenantContext');

// ============================================================
// ✅ Cahier V1.9 §4–5 — Compte client : « Reste à payer » = CRÉDIT LIBRE
//   Ce que le client doit encore et qui n'est couvert par rien :
//   ventes (factures + tickets, avoirs déduits) + réparations non facturées + ventes occasion,
//   moins les règlements, avances et avoirs imputés, ET moins les traites / chèques reçus
//   (déduits dès leur réception, même non encaissés).
//   Créance totale = crédit libre + traites et chèques encore à encaisser (en portefeuille).
//   Même règle que le relevé client : une réparation facturée n'est comptée qu'une fois (sa facture).
//   Données de la boutique connectée (ou de toutes en vue globale), comme le reste des ventes.
// ============================================================
const PAYABLES = ['FACTURE', 'TICKET'];
const TITRES = ['CHEQUE', 'TRAITE'];
const debutJour = () => { const d = new Date(); d.setHours(0, 0, 0, 0); return d; };
const maxDate = (...l) => l.filter(Boolean).map((d) => new Date(d)).sort((a, b) => b - a)[0] || null;
const minDate = (...l) => l.filter(Boolean).map((d) => new Date(d)).sort((a, b) => a - b)[0] || null;

/** Titre (chèque / traite) reçu, pas encore encaissé : couvre le crédit sans être de l'argent en banque. */
const estTitreEnAttente = (r) => TITRES.includes(r.mode) && r.sens !== 'REMBOURSEMENT' && r.statut === 'valide' && ['en_portefeuille', 'remis_banque'].includes(r.etatCheque);

/** Lecture brute des données de paiement des clients (ids absent = tous). */
const lireDonnees = async (ids = null) => {
  const { infosPaiementMany } = require('./venteService');
  const parClient = ids ? { client: { $in: ids } } : {};
  const [docs, regs, reps, occs] = await Promise.all([
    DocumentVente.find({ type: { $in: [...PAYABLES, 'AVOIR', 'BL'] }, statut: 'valide', isDeleted: false, ...parClient })
      .select('type numero date dateEcheance client netAPayer montantAvoirs montantRegleDirect reparations commercial createdBy boutique').lean(),
    Reglement.find({ statut: 'valide', ...parClient }).select('numero date client sens mode montant montantAffecte affectations etatCheque dateEcheance statut').lean(),
    Reparation.find({ isDeleted: { $ne: true }, ...(ids ? { client: { $in: ids } } : { client: { $ne: null } }) })
      .select('client numero prix acompte diagnosticImprevus dateReception createdAt').lean(),
    VenteOccasion.find({ isDeleted: { $ne: true }, statut: { $ne: 'annule' }, ...(ids ? { client: { $in: ids } } : { client: { $ne: null } }) })
      .select('client numero prix paiements echeances createdAt dateVente').lean(),
  ]);
  const factures = docs.filter((d) => PAYABLES.includes(d.type));
  const infos = await infosPaiementMany(factures);
  // ✅ V1.9 §14 : anciennes créances sans document
  const anciens = [...(await require('./ancienSoldeService').parTiers('client', ids)).values()].flat();
  return { docs, factures, infos, regs, reps, occs, anciens };
};

const vide = (id) => ({
  client: String(id), achatsM: 0, avoirsM: 0, soldeVentesM: 0, repResteM: 0, occResteM: 0, ancienM: 0, anciensM: 0,
  traitesM: 0, chequesM: 0, echuM: 0, prochaineEcheance: null, nbDocumentsCredit: 0,
  dernierAchat: null, dernierReglement: null, vendeurs: new Set(), caissiers: new Set(),
});

/** Map clientId → compte (montants en millimes, convertis par formater). */
const calculer = async (ids = null) => {
  const d = await lireDonnees(ids);
  const m = new Map();
  const get = (id) => { const k = String(id); if (!m.has(k)) m.set(k, vide(k)); return m.get(k); };
  const aujourdhui = debutJour();
  const facturees = new Set();

  for (const f of d.factures) {
    (f.reparations || []).forEach((r) => facturees.add(String(r)));
    const i = d.infos.get(String(f._id));
    const x = get(f.client);
    x.achatsM += toM(f.netAPayer);
    x.avoirsM += toM(f.montantAvoirs);
    x.soldeVentesM += toM(i.du) - toM(i.regle);
    x.dernierAchat = maxDate(x.dernierAchat, f.date);
    if (i.reste > 0) {
      x.nbDocumentsCredit += 1;
      if (f.commercial) x.vendeurs.add(String(f.commercial));
      if (f.createdBy) x.caissiers.add(String(f.createdBy));
      if (f.dateEcheance && new Date(f.dateEcheance) < aujourdhui) x.echuM += toM(i.reste);
      else if (f.dateEcheance) x.prochaineEcheance = minDate(x.prochaineEcheance, f.dateEcheance);
    }
  }
  d.docs.filter((x) => x.type === 'BL').forEach((b) => { const x = get(b.client); x.dernierAchat = maxDate(x.dernierAchat, b.date); });

  for (const r of d.regs) {
    const x = get(r.client);
    // Avances non affectées (et remboursements) : comme le solde des ventes existant
    if (r.sens === 'REMBOURSEMENT') x.soldeVentesM += toM(r.montant);
    else x.soldeVentesM -= toM(r.montant) - toM(r.montantAffecte);
    if (r.mode !== 'AVOIR') x.dernierReglement = maxDate(x.dernierReglement, r.date);
    if (estTitreEnAttente(r)) {
      if (r.mode === 'TRAITE') x.traitesM += toM(r.montant); else x.chequesM += toM(r.montant);
      if (r.dateEcheance && new Date(r.dateEcheance) >= aujourdhui) x.prochaineEcheance = minDate(x.prochaineEcheance, r.dateEcheance);
    }
  }

  for (const rep of d.reps) {
    if (facturees.has(String(rep._id))) continue;
    const x = get(rep.client);
    const prixM = toM(prixTotalReparation(rep));
    const resteM = Math.max(0, prixM - toM(rep.acompte));
    x.achatsM += prixM;
    x.repResteM += resteM;
    if (resteM > 0) x.nbDocumentsCredit += 1;
    x.dernierAchat = maxDate(x.dernierAchat, rep.dateReception || rep.createdAt);
  }

  for (const o of d.occs) {
    const x = get(o.client);
    const payeM = (o.paiements || []).reduce((s, p) => s + toM(p.montant), 0);
    const resteM = Math.max(0, toM(o.prix) - payeM);
    x.achatsM += toM(o.prix);
    x.occResteM += resteM;
    if (resteM > 0) x.nbDocumentsCredit += 1;
    x.dernierAchat = maxDate(x.dernierAchat, o.dateVente || o.createdAt);
    (o.paiements || []).forEach((p) => { x.dernierReglement = maxDate(x.dernierReglement, p.date); });
    for (const e of o.echeances || []) {
      const reste = toM(e.montant) - toM(e.montantPaye);
      if (reste <= 0) continue;
      if (new Date(e.date) < aujourdhui) x.echuM += reste;
      else x.prochaineEcheance = minDate(x.prochaineEcheance, e.date);
    }
  }

  // ✅ V1.9 §14 : anciens soldes (reprise, crédit sans facture, régularisation)
  const { resteM: resteAncienM } = require('./ancienSoldeService');
  for (const a of d.anciens || []) {
    const x = get(a.client);
    const resteM = resteAncienM(a);
    x.ancienM += resteM;
    x.anciensM += a.sens === 'DIMINUE' ? -toM(a.montant) : toM(a.montant);
    if (resteM > 0) {
      x.nbDocumentsCredit += 1;
      if (a.dateEcheance && new Date(a.dateEcheance) < aujourdhui) x.echuM += resteM;
      else if (a.dateEcheance) x.prochaineEcheance = minDate(x.prochaineEcheance, a.dateEcheance);
    }
  }
  return m;
};

/** Compte lisible (dinars) : crédit libre, titres, créance totale, avance, état. */
const formater = (x) => {
  // Anciens soldes (§14) comptés avec les ventes : une avance les couvre, une régularisation en trop devient une avance
  const baseM = x.soldeVentesM + (x.ancienM || 0);
  const libreVentesM = Math.max(0, baseM);
  const avanceM = Math.max(0, -baseM);
  const creditLibreM = libreVentesM + x.repResteM + x.occResteM;
  const titresM = x.traitesM + x.chequesM;
  const etat = creditLibreM > 0 ? (x.echuM > 0 ? 'retard' : 'credit')
    : titresM > 0 ? 'titres' : avanceM > 0 ? 'avance' : 'solde';
  return {
    achats: fromM(x.achatsM),
    avoirs: fromM(x.avoirsM),
    // Encaissements définitifs = ce qui a été acheté et n'est plus dû ni couvert par un titre
    encaisse: fromM(x.achatsM + (x.anciensM || 0) - x.avoirsM - creditLibreM - titresM + avanceM),
    anciensSoldes: fromM(x.anciensM || 0), // ✅ §14 : repris sans document (net des régularisations)
    traites: fromM(x.traitesM),
    cheques: fromM(x.chequesM),
    creditLibre: fromM(creditLibreM),
    creanceTotale: fromM(creditLibreM + titresM),
    avance: fromM(avanceM),
    echu: fromM(x.echuM),
    prochaineEcheance: x.prochaineEcheance,
    nbDocumentsCredit: x.nbDocumentsCredit,
    dernierAchat: x.dernierAchat,
    dernierReglement: x.dernierReglement,
    etat,
  };
};
const COMPTE_VIDE = formater(vide('x'));

/**
 * Filtres de la liste (?compte) : credit (crédit libre > 0), nul (crédit libre = 0), solde (tout
 * soldé : ni crédit ni titre), traite, cheque, retard, avance ; ?montantMin / ?montantMax sur le
 * crédit libre ; ?vendeur / ?caissier : une vente encore due faite / encaissée par cette personne.
 */
// ✅ 2026-12-28 : compte=credit,retard → l'un OU l'autre (plusieurs choix dans le filtre)
const ETAT_COMPTE = {
  credit: (c) => c.creditLibre > 0,
  nul: (c) => c.creditLibre === 0,
  solde: (c) => c.creditLibre === 0 && c.traites === 0 && c.cheques === 0,
  traite: (c) => c.traites > 0,
  cheque: (c) => c.cheques > 0,
  retard: (c) => c.echu > 0,
  avance: (c) => c.avance > 0,
};
const garder = (c, brut, q) => {
  const choix = String(q.compte || '').split(',').map((x) => x.trim()).filter((x) => ETAT_COMPTE[x]);
  if (choix.length && !choix.some((x) => ETAT_COMPTE[x](c))) return false;
  if (q.montantMin !== undefined && q.montantMin !== '' && c.creditLibre < Number(q.montantMin)) return false;
  if (q.montantMax !== undefined && q.montantMax !== '' && c.creditLibre > Number(q.montantMax)) return false;
  if (q.vendeur && !brut?.vendeurs.has(String(q.vendeur))) return false;
  if (q.caissier && !brut?.caissiers.has(String(q.caissier))) return false;
  return true;
};
const filtreActif = (q) => !!(q.compte || q.vendeur || q.caissier || (q.montantMin ?? '') !== '' || (q.montantMax ?? '') !== '');

// ------------------------------------------------------------
// §5 — Historique détaillé du client (documents, part de chaque titre)
// ------------------------------------------------------------
const nomUser = (u) => (u ? `${u.firstName || ''} ${u.lastName || ''}`.trim() || u.username || '' : '');

const detailPortee = async (clientId) => {
  if (!mongoose.isValidObjectId(clientId)) throw new AppError('Client invalide');
  const id = new mongoose.Types.ObjectId(String(clientId));
  const brut = (await calculer([id])).get(String(id)) || vide(id);
  const compte = formater(brut);
  const { infosPaiementMany } = require('./venteService');
  const Boutique = require('../models/Boutique');

  const [docs, regs, reps, occs] = await Promise.all([
    DocumentVente.find({ client: id, type: { $in: [...PAYABLES, 'AVOIR', 'BL'] }, statut: { $in: ['valide', 'annule'] }, isDeleted: false })
      .select('type nature numero statut date dateEcheance netAPayer montantAvoirs montantRegleDirect reparations commercial createdBy boutique lignes prixSaisis factureOrigine origines createdAt')
      .populate('commercial createdBy', 'username firstName lastName').sort({ date: -1, createdAt: -1 }).lean(),
    // Tous les règlements (annulés compris : onglet Règlements, titres rejetés / remplacés, relevé)
    Reglement.find({ client: id }).populate('createdBy', 'username firstName lastName').populate('affectations.document', 'numero type boutique')
      .populate('remplacePar remplaceTitre', 'numero reference mode').populate('ancienSolde', 'numero').lean(),
    Reparation.find({ client: id, isDeleted: { $ne: true } }).select('numero prix acompte diagnosticImprevus dateReception createdAt boutique').lean(),
    VenteOccasion.find({ client: id, isDeleted: { $ne: true } }).select('numero prix paiements echeances statut createdAt dateVente boutique marque modele').populate('marque modele', 'nom').lean(),
  ]);
  const infos = await infosPaiementMany(docs.filter((x) => PAYABLES.includes(x.type)));
  const AS = require('./ancienSoldeService');
  const anciens = await AS.historique('client', id);
  const bouts = new Map((await Boutique.find({ _id: { $in: [...docs, ...reps, ...occs, ...regs, ...anciens].map((x) => x.boutique).filter(Boolean) } }).select('nom').lean()).map((b) => [String(b._id), b.nom]));

  // Part des traites / chèques en attente affectée à chaque document
  const titresParDoc = new Map();
  regs.filter(estTitreEnAttente).forEach((r) => (r.affectations || []).forEach((a) => {
    const t = titresParDoc.get(String(a.document?._id || a.document)) || { traitesM: 0, chequesM: 0, echeance: null };
    if (r.mode === 'TRAITE') t.traitesM += toM(a.montant); else t.chequesM += toM(a.montant);
    t.echeance = minDate(t.echeance, r.dateEcheance);
    titresParDoc.set(String(a.document?._id || a.document), t);
  }));
  regs.filter((r) => estTitreEnAttente(r) && r.ancienSolde).forEach((r) => {
    const k = String(r.ancienSolde?._id || r.ancienSolde);
    const t = titresParDoc.get(k) || { traitesM: 0, chequesM: 0, echeance: null };
    if (r.mode === 'TRAITE') t.traitesM += toM(r.montant); else t.chequesM += toM(r.montant);
    t.echeance = minDate(t.echeance, r.dateEcheance);
    titresParDoc.set(k, t);
  });
  // BL facturé : n° de la facture
  const factureDuBL = new Map();
  docs.filter((x) => x.type === 'FACTURE').forEach((f) => (f.origines || []).forEach((o) => factureDuBL.set(String(o), f.numero)));
  const facturees = new Set(docs.filter((x) => PAYABLES.includes(x.type) && x.statut === 'valide').flatMap((f) => (f.reparations || []).map(String)));
  const lignesDe = (l) => (l || []).map((x) => ({ reference: x.code || '', designation: x.designation, quantite: x.quantite, prixUnitaire: x.prixUnitaire, remise: x.remiseType === 'montant' ? x.remiseMontant : (x.remisePct ? `${x.remisePct} %` : 0), total: x.montantTTC ?? x.montantHT }));

  const documents = docs.map((x) => {
    const i = infos.get(String(x._id));
    const t = titresParDoc.get(String(x._id)) || { traitesM: 0, chequesM: 0, echeance: null };
    const payable = PAYABLES.includes(x.type) && x.statut === 'valide';
    const regleM = payable ? toM(i.regle) : 0;
    const libreM = payable ? toM(i.reste) : 0;
    let statut = x.statut === 'annule' ? 'Annulé' : '';
    if (!statut && x.type === 'BL') statut = factureDuBL.has(String(x._id)) ? `Facturé ${factureDuBL.get(String(x._id))}` : 'À facturer';
    if (!statut && x.type === 'AVOIR') statut = x.nature === 'retour' ? 'Retour' : 'Avoir';
    if (!statut) statut = libreM > 0 ? (x.dateEcheance && new Date(x.dateEcheance) < debutJour() ? 'En retard' : 'Crédit libre') : (t.traitesM + t.chequesM > 0 ? 'Couvert par titre' : 'Soldé');
    return {
      _id: x._id, source: 'DocumentVente', date: x.date || x.createdAt, type: x.type === 'AVOIR' && x.nature === 'retour' ? 'RETOUR' : x.type,
      numero: x.numero || '', boutique: bouts.get(String(x.boutique)) || '',
      vendeur: nomUser(x.commercial), caissier: nomUser(x.createdBy),
      total: x.netAPayer || 0,
      encaisse: fromM(Math.max(0, regleM - t.traitesM - t.chequesM)),
      traites: fromM(t.traitesM), cheques: fromM(t.chequesM), avoirs: x.montantAvoirs || 0,
      creditLibre: fromM(libreM), echeance: t.echeance || x.dateEcheance || null, statut,
      lignes: lignesDe(x.lignes),
    };
  });
  for (const r of reps) {
    if (facturees.has(String(r._id))) continue;
    const prix = prixTotalReparation(r);
    const resteM = Math.max(0, toM(prix) - toM(r.acompte));
    documents.push({
      _id: r._id, source: 'Reparation', date: r.dateReception || r.createdAt, type: 'REPARATION', numero: r.numero || '',
      boutique: bouts.get(String(r.boutique)) || '', vendeur: '', caissier: '', total: prix, encaisse: r.acompte || 0,
      traites: 0, cheques: 0, avoirs: 0, creditLibre: fromM(resteM), echeance: null,
      statut: resteM > 0 ? 'Crédit libre' : 'Soldé', lignes: [],
    });
  }
  for (const o of occs) {
    const payeM = (o.paiements || []).reduce((s, p) => s + toM(p.montant), 0);
    const annule = o.statut === 'annule';
    const resteM = annule ? 0 : Math.max(0, toM(o.prix) - payeM);
    const prochaine = (o.echeances || []).find((e) => toM(e.montantPaye) < toM(e.montant));
    documents.push({
      _id: o._id, source: 'VenteOccasion', date: o.dateVente || o.createdAt, type: 'OCCASION', numero: o.numero || '',
      boutique: bouts.get(String(o.boutique)) || '', vendeur: '', caissier: '', total: o.prix || 0, encaisse: fromM(payeM),
      traites: 0, cheques: 0, avoirs: 0, creditLibre: fromM(resteM), echeance: prochaine?.date || null,
      statut: annule ? 'Annulé' : resteM > 0 ? 'Crédit libre' : 'Soldé',
      lignes: [{ reference: '', designation: [o.marque?.nom, o.modele?.nom].filter(Boolean).join(' ') || 'Appareil d\'occasion', quantite: 1, prixUnitaire: o.prix || 0, remise: 0, total: o.prix || 0 }],
    });
  }
  // ✅ V1.9 §14 : anciennes créances sans document
  for (const a of anciens) {
    const t = titresParDoc.get(String(a._id)) || { traitesM: 0, chequesM: 0, echeance: null };
    const resteM = Math.max(0, AS.resteM(a));
    const diminue = a.sens === 'DIMINUE';
    documents.push({
      _id: a._id, source: 'AncienSolde', date: a.dateOrigine, type: 'ANCIEN_SOLDE', libelleType: AS.LIBELLES[a.type], numero: a.numero,
      referenceExterne: a.referenceExterne || '', boutique: bouts.get(String(a.boutique)) || '', vendeur: '', caissier: nomUser(a.createdBy),
      total: diminue ? -a.montant : a.montant, encaisse: diminue ? 0 : fromM(Math.max(0, toM(a.montantRegle) - t.traitesM - t.chequesM)),
      traites: fromM(t.traitesM), cheques: fromM(t.chequesM), avoirs: 0, creditLibre: fromM(resteM),
      echeance: t.echeance || a.dateEcheance || null, motif: a.motif, observation: a.observation || '', sens: a.sens, statutAncien: a.statut,
      statut: a.statut === 'annule' ? 'Annulé' : diminue ? 'Régularisation (diminution)' : resteM > 0 ? (a.dateEcheance && new Date(a.dateEcheance) < debutJour() ? 'En retard' : 'Crédit libre') : (t.traitesM + t.chequesM > 0 ? 'Couvert par titre' : 'Soldé'),
      lignes: [],
    });
  }
  documents.sort((a, b) => new Date(b.date) - new Date(a.date));

  // ---------- Onglets complémentaires (§6) ----------
  const { statutTitre, STATUTS } = require('./titresClientService');
  const nomsDocs = (r) => [...(r.affectations || []).map((a) => a.document?.numero), r.ancienSolde?.numero].filter(Boolean);
  const reglements = regs.filter((r) => r.mode !== 'AVOIR').map((r) => {
    const titre = TITRES.includes(r.mode) && r.sens !== 'REMBOURSEMENT';
    const st = titre ? statutTitre(r) : (r.statut === 'annule' ? 'annule' : 'valide');
    return {
      _id: r._id, numero: r.numero, date: r.date, sens: r.sens, mode: r.mode, montant: r.montant, reference: r.reference || '',
      banque: r.banque || '', dateEmission: r.dateEmission || null, dateEcheance: r.dateEcheance || null,
      dateRemise: r.dateRemise || null, compteBancaire: r.compteBancaire || '', dateEncaissement: r.dateEncaissement || null,
      motifRejet: r.motifRejet || '', motifAnnulation: r.motifAnnulation || '', titre, statut: r.statut, statutTitre: st,
      libelleStatut: titre ? STATUTS[st] : (r.statut === 'annule' ? 'Annulé' : 'Valide'),
      documents: nomsDocs(r), avance: r.sens === 'ENCAISSEMENT' && r.statut === 'valide' ? fromM(toM(r.montant) - toM(r.montantAffecte)) : 0,
      par: nomUser(r.createdBy), observation: r.observation || '', boutique: bouts.get(String(r.boutique)) || '',
      boutiquesVente: [...new Set((r.affectations || []).map((a) => bouts.get(String(a.document?.boutique))).filter(Boolean))],
      remplacePar: r.remplacePar ? (r.remplacePar.reference || r.remplacePar.numero) : '', remplace: r.remplaceTitre ? (r.remplaceTitre.reference || r.remplaceTitre.numero) : '',
      suivi: (r.suiviTitre || []).map((s) => ({ date: s.date, etat: s.etat, note: s.note })),
    };
  }).sort((a, b) => new Date(b.date) - new Date(a.date));

  // Articles achetés (une facture issue d'un BL ne compte pas ses lignes une 2e fois ; retours en négatif)
  const articles = new Map();
  docs.filter((x) => x.statut === 'valide' && ['TICKET', 'BL', 'FACTURE', 'AVOIR'].includes(x.type)).forEach((x) => (x.lignes || []).forEach((l) => {
    if (x.type === 'FACTURE' && l.origineDocument) return;
    const signe = x.type === 'AVOIR' ? -1 : 1;
    const k = `${l.code || ''}|${l.designation}`;
    const a = articles.get(k) || { reference: l.code || '', designation: l.designation, quantite: 0, totalM: 0, dernier: null, documents: 0 };
    a.quantite += signe * (Number(l.quantite) || 0);
    a.totalM += signe * toM(l.montantTTC ?? l.montantHT);
    a.dernier = maxDate(a.dernier, x.date);
    a.documents += 1;
    articles.set(k, a);
  }));

  // Échéances : titres à encaisser, factures datées non réglées, tranches occasion
  const echeances = [];
  regs.filter(estTitreEnAttente).forEach((r) => echeances.push({ date: r.dateEcheance, type: r.mode === 'TRAITE' ? 'Traite' : 'Chèque', numero: r.reference || r.numero, montant: r.montant, documents: nomsDocs(r), statut: STATUTS[statutTitre(r)], boutique: bouts.get(String(r.boutique)) || '', banque: r.banque || '' }));
  documents.filter((x) => x.source === 'AncienSolde' && x.creditLibre > 0).forEach((x) => echeances.push({ date: x.echeance, type: 'Ancien solde', numero: x.numero, montant: x.creditLibre, documents: [x.numero], statut: x.statut, boutique: x.boutique }));
  documents.filter((x) => x.source === 'DocumentVente' && x.creditLibre > 0).forEach((x) => echeances.push({ date: x.echeance, type: 'Crédit libre', numero: x.numero, montant: x.creditLibre, documents: [x.numero], statut: x.statut, boutique: x.boutique }));
  occs.filter((o) => o.statut !== 'annule').forEach((o) => (o.echeances || []).forEach((e) => {
    const resteM = toM(e.montant) - toM(e.montantPaye);
    if (resteM > 0) echeances.push({ date: e.date, type: 'Tranche occasion', numero: o.numero, montant: fromM(resteM), documents: [o.numero], statut: new Date(e.date) < debutJour() ? 'En retard' : 'À venir', boutique: bouts.get(String(o.boutique)) || '' });
  }));
  echeances.sort((a, b) => (a.date ? new Date(a.date) : 8.64e15) - (b.date ? new Date(b.date) : 8.64e15));

  // ---------- §7 Relevé chronologique : crédit libre, titres en attente, créance ----------
  const ev = [];
  const push = (date, operation, libreM, titresM, extra = {}) => ev.push({ date, operation, libreM, titresM, ...extra });
  const regAcompte = new Map(); // acomptes de réparation passés par un règlement
  regs.filter((r) => r.statut === 'valide').forEach((r) => (r.affectations || []).forEach((a) => (a.reparations || []).forEach((y) => {
    regAcompte.set(String(y.reparation), (regAcompte.get(String(y.reparation)) || 0) + toM(y.montant));
  })));
  const acompteRep = new Map(reps.map((r) => [String(r._id), toM(r.acompte)]));
  for (const x of docs.filter((y) => y.statut === 'valide')) {
    if (PAYABLES.includes(x.type)) {
      const bx = bouts.get(String(x.boutique)) || '';
      push(x.date, `Achat ${x.numero} de ${fromM(toM(x.netAPayer))}`, toM(x.netAPayer), 0, { document: x.numero, boutique: bx });
      const horsM = (x.reparations || []).reduce((s, rid) => s + (acompteRep.get(String(rid)) || 0) - (regAcompte.get(String(rid)) || 0), 0);
      if (horsM) push(x.date, `Acomptes reçus sur réparations (${x.numero}), ${fromM(horsM)}`, -horsM, 0, { document: x.numero, boutique: bx });
    } else if (x.type === 'AVOIR') push(x.date, `${x.nature === 'retour' ? 'Retour' : 'Avoir'} ${x.numero}, ${fromM(toM(x.netAPayer))}`, -toM(x.netAPayer), 0, { document: x.numero, boutique: bouts.get(String(x.boutique)) || '' });
  }
  for (const r of reps.filter((y) => !facturees.has(String(y._id)))) {
    const prixM = toM(prixTotalReparation(r));
    push(r.dateReception || r.createdAt, `Réparation ${r.numero || ''} de ${fromM(prixM)}`, prixM, 0, { document: r.numero, boutique: bouts.get(String(r.boutique)) || '' });
    if (toM(r.acompte)) push(r.dateReception || r.createdAt, `Acompte réparation ${r.numero || ''}, ${fromM(toM(r.acompte))}`, -toM(r.acompte), 0, { document: r.numero, boutique: bouts.get(String(r.boutique)) || '' });
  }
  for (const o of occs.filter((y) => y.statut !== 'annule')) {
    push(o.dateVente || o.createdAt, `Vente occasion ${o.numero || ''} de ${fromM(toM(o.prix))}`, toM(o.prix), 0, { document: o.numero, boutique: bouts.get(String(o.boutique)) || '' });
    (o.paiements || []).forEach((p) => push(p.date, `Paiement occasion ${o.numero || ''}, ${fromM(toM(p.montant))}`, -toM(p.montant), 0, { document: o.numero, boutique: bouts.get(String(o.boutique)) || '' }));
  }
  for (const a of anciens) {
    const m = a.sens === 'DIMINUE' ? -toM(a.montant) : toM(a.montant);
    const base = { document: a.numero, boutique: bouts.get(String(a.boutique)) || '', par: nomUser(a.createdBy) };
    push(a.dateOrigine, `${AS.libelle(a)}${a.sens === 'DIMINUE' ? ' (diminution)' : ''} : ${a.motif}, ${fromM(Math.abs(m))}`, m, 0, base);
    if (a.statut === 'annule') push(a.annuleLe || a.dateOrigine, `Annulation ${a.numero}${a.motifAnnulation ? ` : ${a.motifAnnulation}` : ''}`, -m, 0, base);
  }
  const MODES_TXT = { ESPECES: 'Espèces reçues', CHEQUE: 'Chèque reçu', TRAITE: 'Traite reçue', VIREMENT: 'Virement reçu', CARTE: 'Carte bancaire', AUTRE: 'Paiement reçu' };
  for (const r of regs.filter((y) => y.mode !== 'AVOIR')) {
    const m = toM(r.montant);
    const base = { numero: r.numero, mode: r.mode, boutique: bouts.get(String(r.boutique)) || '', par: nomUser(r.createdBy) };
    if (r.sens === 'REMBOURSEMENT') {
      push(r.date, `Remboursement ${r.numero}, ${fromM(m)}`, m, 0, base);
      if (r.statut === 'annule') push(r.annuleLe || r.date, `Annulation du remboursement ${r.numero}`, -m, 0, base);
      continue;
    }
    const titre = TITRES.includes(r.mode);
    const nom = `${titre ? `${r.mode === 'TRAITE' ? 'Traite' : 'Chèque'} n° ${r.reference || r.numero}` : r.numero}`;
    push(r.date, `${MODES_TXT[r.mode] || 'Paiement reçu'}${titre ? ` n° ${r.reference || r.numero}` : ''}, ${fromM(m)}`, -m, titre ? m : 0, base);
    if (!titre) {
      if (r.statut === 'annule') push(r.annuleLe || r.date, `Annulation du règlement ${r.numero}`, m, 0, base);
      continue;
    }
    if (r.etatCheque === 'encaisse' && r.statut === 'valide') push(r.dateEncaissement || r.date, `Encaissement confirmé, ${nom}`, 0, -m, base);
    else if (r.statut === 'annule') {
      const quand = r.dateRejet || r.annuleLe || r.date;
      if (r.etatCheque === 'impaye') push(quand, `${nom} ${r.mode === 'TRAITE' ? 'rejetée' : 'rejeté'} (impayé)${r.motifRejet ? ` : ${r.motifRejet}` : ''}`, m, -m, base);
      else if (r.etatCheque === 'remplace') push(quand, `${nom} ${r.mode === 'TRAITE' ? 'remplacée' : 'remplacé'}${r.remplacePar ? ` par ${r.remplacePar.reference || r.remplacePar.numero}` : ''}`, m, -m, base);
      else if (r.dateEncaissement) push(quand, `Annulation du règlement ${r.numero}`, m, 0, base);
      else push(quand, `Annulation ${nom}`, m, -m, base);
    }
  }
  ev.sort((a, b) => new Date(a.date) - new Date(b.date));
  let libreM = 0; let titresM = 0;
  const releve = ev.map((e) => {
    libreM += e.libreM; titresM += e.titresM;
    return { date: e.date, operation: e.operation, mouvementLibre: fromM(e.libreM), mouvementTitres: fromM(e.titresM), libre: fromM(libreM), titres: fromM(titresM), creance: fromM(libreM + titresM), document: e.document || '', numero: e.numero || '', mode: e.mode || '', boutique: e.boutique || '', par: e.par || '' };
  });

  return {
    compte, documents, reglements, echeances, releve,
    anciensSoldes: anciens.map((a) => AS.formater(a, nomUser)),
    articles: [...articles.values()].map((a) => ({ ...a, total: fromM(a.totalM), totalM: undefined })).sort((a, b) => new Date(b.dernier) - new Date(a.dernier)),
  };
};

// ------------------------------------------------------------
// §8 — Portée : boutique connectée (''), une boutique autorisée (id) ou toutes ('toutes')
// ------------------------------------------------------------
const OID = (x) => new mongoose.Types.ObjectId(String(x));
const autorisees = () => { const ctx = getTenant() || {}; return (ctx.allowed || ctx.boutiques || []).map(String); };
const dansPortee = async (boutique, fn) => {
  const ctx = getTenant() || {};
  const b = String(boutique || '');
  if (!b) return fn();
  const allowed = autorisees();
  if (b === 'toutes') return runWithTenant({ ...ctx, boutiques: allowed.map(OID), globalView: false }, async () => await fn());
  if (!mongoose.isValidObjectId(b) || !allowed.includes(b)) throw new AppError("Vous n'avez pas accès à cette boutique", 403);
  return runWithTenant({ ...ctx, boutiques: [OID(b)], globalView: false }, async () => await fn());
};

const resume = async (id) => {
  const c = formater((await calculer([id])).get(String(id)) || vide(id));
  return { creditLibre: c.creditLibre, traites: c.traites, cheques: c.cheques, creanceTotale: c.creanceTotale, avance: c.avance, echu: c.echu };
};

/** Crédit libre / titres / créance de chaque boutique autorisée (boutique de la vente) + total global. */
const parBoutique = async (id) => {
  const allowed = autorisees();
  if (allowed.length < 2) return null;
  const Boutique = require('../models/Boutique');
  const list = await Boutique.find({ _id: { $in: allowed.map(OID) } }).select('nom').sort({ nom: 1 }).lean();
  const lignes = [];
  for (const b of list) lignes.push({ boutique: String(b._id), nom: b.nom, ...(await dansPortee(String(b._id), () => resume(id))) });
  return { lignes, total: await dansPortee('toutes', () => resume(id)) };
};

const detail = async (clientId, q = {}) => {
  if (!mongoose.isValidObjectId(clientId)) throw new AppError('Client invalide');
  const data = await dansPortee(q.boutique, () => detailPortee(clientId));
  const ctx = getTenant() || {};
  data.parBoutique = await parBoutique(OID(clientId));
  data.portee = { boutique: String(q.boutique || ''), courante: ctx.globalView ? 'toutes' : String(ctx.boutique || '') };
  return data;
};

// ------------------------------------------------------------
// §7 / §9 — Relevé sur une période : solde antérieur, final, actuel
// ------------------------------------------------------------
const periodeReleve = (releve, du, au) => {
  const debut = du ? new Date(`${String(du).slice(0, 10)}T00:00:00`) : null;
  const fin = au ? new Date(`${String(au).slice(0, 10)}T23:59:59.999`) : null;
  const zero = { libre: 0, titres: 0, creance: 0 };
  const avant = debut ? releve.filter((e) => new Date(e.date) < debut) : [];
  const lignes = releve.filter((e) => (!debut || new Date(e.date) >= debut) && (!fin || new Date(e.date) <= fin));
  const anterieur = avant[avant.length - 1] || zero;
  return { lignes, anterieur, final: lignes[lignes.length - 1] || anterieur, actuel: releve[releve.length - 1] || zero };
};

/** Classeur Excel du relevé client (ses seules opérations). */
const excelReleve = (data, client, q = {}) => {
  const ExcelJS = require('exceljs');
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Relevé');
  const p = periodeReleve(data.releve || [], q.du, q.au);
  const fmt = '#,##0.000';
  ws.addRow([`Relevé de compte : ${client?.nom || ''}${client?.code ? ` (${client.code})` : ''}`]).font = { bold: true, size: 14 };
  ws.addRow([`Période : ${q.du || 'début'} → ${q.au || "aujourd'hui"} · édité le ${new Date().toLocaleDateString('fr-FR')}`]);
  ws.addRow([]);
  const solde = (l, s) => { const r = ws.addRow([l, '', '', '', s.libre, s.titres, s.creance]); r.font = { bold: true }; [5, 6, 7].forEach((i) => { r.getCell(i).numFmt = fmt; }); };
  if (q.du) solde('Solde antérieur', p.anterieur);
  const h = ws.addRow(['Date', 'Opération', 'Boutique', 'Par', 'Crédit libre', 'Titres en attente', 'Créance totale']);
  h.font = { bold: true };
  h.eachCell((c) => { c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFEFEFEF' } }; });
  p.lignes.forEach((e) => {
    const r = ws.addRow([new Date(e.date), e.operation, e.boutique, e.par, e.libre, e.titres, e.creance]);
    r.getCell(1).numFmt = 'dd/mm/yyyy hh:mm';
    [5, 6, 7].forEach((i) => { r.getCell(i).numFmt = fmt; });
  });
  solde(q.du || q.au ? 'Solde final de la période' : 'Solde final', p.final);
  if (q.du || q.au) solde('Solde actuel', p.actuel);
  ws.columns = [{ width: 17 }, { width: 60 }, { width: 18 }, { width: 18 }, { width: 15 }, { width: 17 }, { width: 15 }];

  const we = wb.addWorksheet('Échéances');
  const he = we.addRow(['Échéance', 'Type', 'N°', 'Documents', 'Boutique', 'Montant', 'Statut']);
  he.font = { bold: true };
  (data.echeances || []).forEach((e) => {
    const r = we.addRow([e.date ? new Date(e.date) : 'Sans échéance', e.type, e.numero, (e.documents || []).join(', '), e.boutique || '', e.montant, e.statut]);
    if (e.date) r.getCell(1).numFmt = 'dd/mm/yyyy';
    r.getCell(6).numFmt = fmt;
  });
  we.columns = [{ width: 14 }, { width: 18 }, { width: 18 }, { width: 30 }, { width: 18 }, { width: 14 }, { width: 18 }];
  const c = data.compte || {};
  const wr = wb.addWorksheet('Résumé');
  [['Reste à payer (crédit libre)', c.creditLibre], ['Traites à encaisser', c.traites], ['Chèques à encaisser', c.cheques], ['Créance totale', c.creanceTotale], ['Montant échu', c.echu], ['Avances disponibles', c.avance], ['Achats', c.achats], ['Encaissements définitifs', c.encaisse]]
    .forEach(([l, v]) => { const r = wr.addRow([l, v]); r.getCell(2).numFmt = fmt; });
  wr.columns = [{ width: 32 }, { width: 16 }];
  return wb;
};

module.exports = { calculer, formater, garder, filtreActif, detail, COMPTE_VIDE, estTitreEnAttente, dansPortee, periodeReleve, excelReleve, PAYABLES, TITRES };
