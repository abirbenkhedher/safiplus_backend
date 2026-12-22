const mongoose = require('mongoose');
const Depense = require('../models/Depense');
const ReglementFournisseur = require('../models/ReglementFournisseur');
const AvoirFournisseur = require('../models/AvoirFournisseur');
const Fournisseur = require('../models/Fournisseur');
const Boutique = require('../models/Boutique');
const { toM, fromM } = require('../utils/money');
const { AppError } = require('../utils/appError');
const { getTenant } = require('../config/tenantContext');
const { dansPortee } = require('./compteClientService');
const { statutTitre, estTitreEnAttente, STATUTS, TITRES } = require('./titresFournisseurService');
require('../models/User');
require('../models/Stock');

// ============================================================
// ✅ Cahier V1.9 §11–13, §15–17 — Compte fournisseur
//   « Reste à payer » = CRÉDIT LIBRE : ce que je dois encore et qui n'est couvert par rien.
//   Factures d'achat validées (dû = montant − avoirs ; payées comptant = réglées),
//   moins les règlements, avoirs et avances. Une traite / un chèque REMIS au fournisseur
//   couvre aussitôt la dette (déduit du crédit libre) et reste « à débiter » jusqu'au débit
//   confirmé ; un titre seulement émis (pas encore remis) ne couvre encore rien.
//   Engagement total = crédit libre + traites et chèques non débités.
//   Les bons de livraison pas encore facturés restent à part (« reçu non facturé »).
// ============================================================
const debutJour = () => { const d = new Date(); d.setHours(0, 0, 0, 0); return d; };
const maxDate = (...l) => l.filter(Boolean).map((d) => new Date(d)).sort((a, b) => b - a)[0] || null;
const minDate = (...l) => l.filter(Boolean).map((d) => new Date(d)).sort((a, b) => a - b)[0] || null;
const nomUser = (u) => (u ? `${u.firstName || ''} ${u.lastName || ''}`.trim() || u.username || '' : '');
const OID = (x) => new mongoose.Types.ObjectId(String(x));

/** Dû / réglé / reste d'une facture d'achat (même règle qu'achatService.infosFacture). */
const resteFactureM = (d) => (toM(d.montant) - toM(d.montantAvoirs)) - (d.paiementDiffere ? toM(d.montantRegle) : toM(d.montant));
/** Part d'un titre émis (pas encore remis) affectée à chaque facture : elle ne couvre pas encore la dette. */
const estEmis = (r) => TITRES.includes(r.mode) && r.sens !== 'REMBOURSEMENT' && r.statut === 'valide' && r.etatTitre === 'emis';
const nonAffecteM = (r) => toM(r.montant) - (r.affectations || []).reduce((t, a) => t + toM(a.montant), 0);

const vide = (id) => ({
  fournisseur: String(id), achatsM: 0, avoirsM: 0, soldeM: 0, emisM: 0, traitesM: 0, chequesM: 0, echuM: 0,
  prochaineEcheance: null, nbDocumentsCredit: 0, dernierAchat: null, dernierReglement: null, nonFactureM: 0, anciensM: 0,
});

/** Map fournisseurId → compte (millimes). ids absent = tous. */
const calculer = async (ids = null) => {
  const par = ids ? { fournisseurRef: { $in: ids } } : { fournisseurRef: { $ne: null } };
  const [facts, regs] = await Promise.all([
    Depense.find({ type: 'ACHAT', statut: 'validee', isDeleted: false, ...par }).select('fournisseurRef montant montantAvoirs montantRegle paiementDiffere dateDepense dateEcheance').lean(),
    ReglementFournisseur.find({ statut: 'valide', ...par }).select('fournisseurRef sens mode montant affectations etatTitre statut dateEcheance date avance reception ancienSolde').lean(),
  ]);
  const AS = require('./ancienSoldeService');
  const anciens = [...(await AS.parTiers('fournisseur', ids)).values()].flat();
  const m = new Map();
  const get = (id) => { const k = String(id); if (!m.has(k)) m.set(k, vide(k)); return m.get(k); };
  const auj = debutJour();
  const emisParFacture = new Map();
  regs.filter(estEmis).forEach((r) => (r.affectations || []).forEach((a) => emisParFacture.set(String(a.depense), (emisParFacture.get(String(a.depense)) || 0) + toM(a.montant))));

  for (const f of facts) {
    const x = get(f.fournisseurRef);
    const resteM = resteFactureM(f);
    x.achatsM += toM(f.montant);
    x.avoirsM += toM(f.montantAvoirs);
    x.soldeM += resteM;
    x.dernierAchat = maxDate(x.dernierAchat, f.dateDepense);
    const libreM = resteM + (emisParFacture.get(String(f._id)) || 0);
    if (libreM > 0) {
      x.nbDocumentsCredit += 1;
      if (f.dateEcheance && new Date(f.dateEcheance) < auj) x.echuM += libreM;
      else if (f.dateEcheance) x.prochaineEcheance = minDate(x.prochaineEcheance, f.dateEcheance);
    }
  }
  for (const r of regs) {
    const x = get(r.fournisseurRef);
    if (r.sens === 'REMBOURSEMENT') x.soldeM += toM(r.montant);
    else if (r.avance && !r.reception) x.soldeM -= nonAffecteM(r);
    x.dernierReglement = maxDate(x.dernierReglement, r.date);
    // Titre émis pas encore remis : ne couvre rien (rajouté au crédit libre)
    if (estEmis(r)) x.emisM += r.avance || r.ancienSolde ? toM(r.montant) : (r.affectations || []).reduce((t, a) => t + toM(a.montant), 0);
    if (estTitreEnAttente(r)) {
      if (r.mode === 'TRAITE') x.traitesM += toM(r.montant); else x.chequesM += toM(r.montant);
      if (r.dateEcheance && new Date(r.dateEcheance) >= auj) x.prochaineEcheance = minDate(x.prochaineEcheance, r.dateEcheance);
    }
  }
  // ✅ V1.9 §14 : anciennes dettes sans document
  for (const a of anciens) {
    const x = get(a.fournisseurRef);
    const resteM = AS.resteM(a);
    x.soldeM += resteM;
    x.anciensM += a.sens === 'DIMINUE' ? -toM(a.montant) : toM(a.montant);
    if (resteM > 0) {
      x.nbDocumentsCredit += 1;
      if (a.dateEcheance && new Date(a.dateEcheance) < auj) x.echuM += resteM;
      else if (a.dateEcheance) x.prochaineEcheance = minDate(x.prochaineEcheance, a.dateEcheance);
    }
  }
  // Reçu, pas encore facturé (information à part)
  const { nonFactureParFournisseur } = require('./achatService');
  const nf = await nonFactureParFournisseur();
  for (const [k, v] of nf) {
    if (ids && !ids.some((i) => String(i) === k)) continue;
    get(k).nonFactureM = (v.montantM || 0) - (v.avancesM || 0);
  }
  return m;
};

const formater = (x) => {
  const baseM = x.soldeM + x.emisM;
  const creditLibreM = Math.max(0, baseM);
  const avanceM = Math.max(0, -baseM);
  const titresM = x.traitesM + x.chequesM;
  const etat = creditLibreM > 0 ? (x.echuM > 0 ? 'retard' : 'credit') : titresM > 0 ? 'titres' : avanceM > 0 ? 'avance' : 'solde';
  return {
    achats: fromM(x.achatsM),
    avoirs: fromM(x.avoirsM),
    // Règlements définitifs = acheté, moins avoirs, moins ce qui reste dû ou couvert par un titre
    regle: fromM(x.achatsM + (x.anciensM || 0) - x.avoirsM - creditLibreM - titresM + avanceM),
    anciensSoldes: fromM(x.anciensM || 0), // ✅ §14 : repris sans document (net des régularisations)
    traites: fromM(x.traitesM),
    cheques: fromM(x.chequesM),
    creditLibre: fromM(creditLibreM),
    engagementTotal: fromM(creditLibreM + titresM),
    avance: fromM(avanceM),
    echu: fromM(x.echuM),
    prochaineEcheance: x.prochaineEcheance,
    nbDocumentsCredit: x.nbDocumentsCredit,
    dernierAchat: x.dernierAchat,
    dernierReglement: x.dernierReglement,
    nonFacture: fromM(Math.max(0, x.nonFactureM)),
    etat,
  };
};
const COMPTE_VIDE = formater(vide('x'));

/** Filtres de la liste (?compte=credit|nul|solde|traite|cheque|retard|avance, ?montantMin/Max, ?echeanceAu). */
const garder = (c, q) => {
  const f = String(q.compte || '');
  if (f === 'credit' && !(c.creditLibre > 0)) return false;
  if (f === 'nul' && c.creditLibre !== 0) return false;
  if (f === 'solde' && (c.creditLibre !== 0 || c.traites !== 0 || c.cheques !== 0)) return false;
  if (f === 'traite' && !(c.traites > 0)) return false;
  if (f === 'cheque' && !(c.cheques > 0)) return false;
  if (f === 'retard' && !(c.echu > 0)) return false;
  if (f === 'avance' && !(c.avance > 0)) return false;
  if ((q.montantMin ?? '') !== '' && c.creditLibre < Number(q.montantMin)) return false;
  if ((q.montantMax ?? '') !== '' && c.creditLibre > Number(q.montantMax)) return false;
  if (q.echeanceAu && !(c.prochaineEcheance && new Date(c.prochaineEcheance) <= new Date(`${String(q.echeanceAu).slice(0, 10)}T23:59:59`)) && !(c.echu > 0)) return false;
  return true;
};

/** Comptes de tous les fournisseurs (liste) dans la portée demandée + totaux des fournisseurs filtrés. */
const comptes = async (q = {}) => dansPortee(q.boutique, async () => {
  const m = await calculer();
  const out = {};
  const tot = { achats: 0, regle: 0, traites: 0, cheques: 0, creditLibre: 0, engagementTotal: 0, avance: 0, nb: 0, nbAvecCredit: 0 };
  for (const [k, x] of m) {
    const c = formater(x);
    out[k] = c;
    if (!garder(c, q)) continue;
    tot.nb += 1;
    if (c.creditLibre > 0) tot.nbAvecCredit += 1;
    ['achats', 'regle', 'traites', 'cheques', 'creditLibre', 'engagementTotal', 'avance'].forEach((key) => { tot[key] += toM(c[key]); });
  }
  ['achats', 'regle', 'traites', 'cheques', 'creditLibre', 'engagementTotal', 'avance'].forEach((key) => { tot[key] = fromM(tot[key]); });
  return { comptes: out, totaux: tot };
});

// ------------------------------------------------------------
// §12 — Historique détaillé du fournisseur
// ------------------------------------------------------------
const detailPortee = async (id) => {
  const brut = (await calculer([id])).get(String(id)) || vide(id);
  const compte = formater(brut);
  const [facts, regs, avoirs] = await Promise.all([
    Depense.find({ type: 'ACHAT', fournisseurRef: id, statut: { $in: ['validee', 'annulee'] }, isDeleted: false })
      .select('numero factureNumero statut dateDepense valideeLe dateEcheance montant montantAvoirs montantRegle paiementDiffere modePaiement boutique lignes createdBy')
      .populate('lignes.stock', 'reference code').populate('createdBy', 'username firstName lastName').sort({ dateDepense: -1 }).lean(),
    ReglementFournisseur.find({ fournisseurRef: id }).populate('createdBy', 'username firstName lastName')
      .populate('affectations.depense', 'numero factureNumero boutique').populate('reception', 'numero')
      .populate('remplacePar remplaceTitre', 'numero reference mode').populate('ancienSolde', 'numero').sort({ date: 1, createdAt: 1 }).lean(),
    AvoirFournisseur.find({ fournisseurRef: id }).populate('facture', 'numero factureNumero').sort({ date: -1 }).lean(),
  ]);
  const AS = require('./ancienSoldeService');
  const anciens = await AS.historique('fournisseur', id);
  const bouts = new Map((await Boutique.find({ _id: { $in: [...facts, ...regs, ...avoirs, ...anciens].map((x) => x.boutique).filter(Boolean) } }).select('nom').lean()).map((b) => [String(b._id), b.nom]));
  const bn = (x) => bouts.get(String(x)) || '';

  // Part des titres (remis non débités / émis) sur chaque facture
  const parFacture = new Map();
  regs.forEach((r) => {
    const attente = estTitreEnAttente(r); const emis = estEmis(r);
    if (!attente && !emis) return;
    (r.affectations || []).forEach((a) => {
      const k = String(a.depense?._id || a.depense);
      const t = parFacture.get(k) || { traitesM: 0, chequesM: 0, emisM: 0, echeance: null };
      if (emis) t.emisM += toM(a.montant);
      else if (r.mode === 'TRAITE') t.traitesM += toM(a.montant); else t.chequesM += toM(a.montant);
      t.echeance = minDate(t.echeance, r.dateEcheance);
      parFacture.set(k, t);
    });
    if (r.ancienSolde) {
      const k = String(r.ancienSolde?._id || r.ancienSolde);
      const t = parFacture.get(k) || { traitesM: 0, chequesM: 0, emisM: 0, echeance: null };
      if (emis) t.emisM += toM(r.montant);
      else if (r.mode === 'TRAITE') t.traitesM += toM(r.montant); else t.chequesM += toM(r.montant);
      t.echeance = minDate(t.echeance, r.dateEcheance);
      parFacture.set(k, t);
    }
  });

  const documents = facts.map((f) => {
    const valide = f.statut === 'validee';
    const t = parFacture.get(String(f._id)) || { traitesM: 0, chequesM: 0, emisM: 0, echeance: null };
    const resteM = valide ? resteFactureM(f) : 0;
    const libreM = valide ? resteM + t.emisM : 0;
    const definitifM = valide ? (f.paiementDiffere ? toM(f.montantRegle) : toM(f.montant)) - t.traitesM - t.chequesM - t.emisM : 0;
    let statut = valide ? '' : 'Annulée';
    if (!statut) statut = !f.paiementDiffere ? 'Payée comptant' : libreM > 0 ? (f.dateEcheance && new Date(f.dateEcheance) < debutJour() ? 'En retard' : 'Crédit libre') : (t.traitesM + t.chequesM > 0 ? 'Couverte par titre' : 'Soldée');
    if (valide && resteM < 0) statut = 'Crédit chez le fournisseur';
    return {
      _id: f._id, date: f.dateDepense, numero: f.numero, factureNumero: f.factureNumero || '', boutique: bn(f.boutique),
      total: f.montant || 0, avoirs: f.montantAvoirs || 0, regle: fromM(Math.max(0, definitifM)),
      traites: fromM(t.traitesM), cheques: fromM(t.chequesM), creditLibre: fromM(Math.max(0, libreM)),
      echeance: t.echeance || f.dateEcheance || null, echeanceFacture: f.dateEcheance || null, statut, par: nomUser(f.createdBy),
      lignes: (f.lignes || []).map((l) => ({
        reference: l.stock?.reference || l.stock?.code || '', designation: l.designation, quantite: l.quantite, prixUnitaire: l.prixUnitaire,
        remise: l.remiseType === 'pct' && l.remisePct ? `${l.remisePct} %` : (l.remise || 0), total: l.montant,
      })),
    };
  });

  // ✅ V1.9 §14 : anciennes dettes sans document
  for (const a of anciens) {
    const t = parFacture.get(String(a._id)) || { traitesM: 0, chequesM: 0, emisM: 0, echeance: null };
    const diminue = a.sens === 'DIMINUE';
    const resteM = Math.max(0, AS.resteM(a));
    const libreM = a.statut === 'valide' && !diminue ? resteM + t.emisM : 0;
    documents.push({
      _id: a._id, source: 'AncienSolde', type: 'ANCIEN_SOLDE', libelleType: AS.LIBELLES[a.type], date: a.dateOrigine, numero: a.numero,
      factureNumero: a.referenceExterne || '', boutique: bn(a.boutique), total: diminue ? -a.montant : a.montant, avoirs: 0,
      regle: diminue ? 0 : fromM(Math.max(0, toM(a.montantRegle) - t.traitesM - t.chequesM - t.emisM)),
      traites: fromM(t.traitesM), cheques: fromM(t.chequesM), creditLibre: fromM(libreM),
      echeance: t.echeance || a.dateEcheance || null, echeanceFacture: a.dateEcheance || null, motif: a.motif, observation: a.observation || '', sens: a.sens, statutAncien: a.statut,
      statut: a.statut === 'annule' ? 'Annulé' : diminue ? 'Régularisation (diminution)' : libreM > 0 ? (a.dateEcheance && new Date(a.dateEcheance) < debutJour() ? 'En retard' : 'Crédit libre') : (t.traitesM + t.chequesM > 0 ? 'Couverte par titre' : 'Soldée'),
      par: nomUser(a.createdBy), lignes: [],
    });
  }
  documents.sort((a, b) => new Date(b.date) - new Date(a.date));

  const nomsDocs = (r) => [...(r.affectations || []).map((a) => a.depense?.numero), r.ancienSolde?.numero].filter(Boolean);
  const reglements = regs.map((r) => {
    const titre = TITRES.includes(r.mode) && r.sens !== 'REMBOURSEMENT' && !!r.etatTitre;
    const st = titre ? statutTitre(r) : (r.statut === 'annule' ? 'annule' : 'valide');
    return {
      _id: r._id, numero: r.numero, date: r.date, sens: r.sens, mode: r.mode, montant: r.montant, reference: r.reference || '',
      banque: r.banque || '', compteBancaire: r.compteBancaire || '', dateEmission: r.dateEmission || null, dateRemise: r.dateRemise || null,
      dateEcheance: r.dateEcheance || null, dateDebit: r.dateDebit || null, motifRejet: r.motifRejet || '', motifAnnulation: r.motifAnnulation || '',
      titre, statut: r.statut, statutTitre: st, etatTitre: r.etatTitre || null,
      libelleStatut: titre ? STATUTS[st] : (r.statut === 'annule' ? 'Annulé' : 'Valide'),
      documents: nomsDocs(r), reception: r.reception?.numero || '',
      avance: r.sens === 'PAIEMENT' && r.statut === 'valide' && (r.avance || r.reception) ? fromM(nonAffecteM(r)) : 0,
      boutique: bn(r.boutique), par: nomUser(r.createdBy), observation: r.observation || '',
      remplacePar: r.remplacePar ? (r.remplacePar.reference || r.remplacePar.numero) : '', remplace: r.remplaceTitre ? (r.remplaceTitre.reference || r.remplaceTitre.numero) : '',
    };
  }).sort((a, b) => new Date(b.date) - new Date(a.date));

  // Articles achetés (retours d'articles déduits)
  const articles = new Map();
  facts.filter((f) => f.statut === 'validee').forEach((f) => (f.lignes || []).forEach((l) => {
    const ref = l.stock?.reference || l.stock?.code || '';
    const k = `${ref}|${l.designation}`;
    const a = articles.get(k) || { reference: ref, designation: l.designation, quantite: 0, totalM: 0, dernier: null, documents: 0 };
    a.quantite += Number(l.quantite) || 0; a.totalM += toM(l.montant); a.dernier = maxDate(a.dernier, f.dateDepense); a.documents += 1;
    articles.set(k, a);
  }));
  avoirs.filter((v) => v.nature === 'retour').forEach((v) => (v.lignes || []).forEach((l) => {
    const k = [...articles.keys()].find((x) => x.endsWith(`|${l.designation}`));
    if (!k) return;
    const a = articles.get(k); a.quantite -= Number(l.quantite) || 0; a.totalM -= toM(l.montant);
  }));

  // Échéances : titres à débiter / émis, factures dues
  const echeances = [];
  regs.filter((r) => estTitreEnAttente(r) || estEmis(r)).forEach((r) => echeances.push({ date: r.dateEcheance, type: r.mode === 'TRAITE' ? 'Traite' : 'Chèque', numero: r.reference || r.numero, montant: r.montant, documents: nomsDocs(r), statut: STATUTS[statutTitre(r)], boutique: bn(r.boutique), banque: r.banque || '' }));
  documents.filter((d) => d.creditLibre > 0).forEach((d) => echeances.push({ date: d.echeanceFacture, type: d.source === 'AncienSolde' ? 'Ancien solde' : 'Crédit libre', numero: d.numero, montant: d.creditLibre, documents: [d.numero], statut: d.statut, boutique: d.boutique }));
  echeances.sort((a, b) => (a.date ? new Date(a.date) : 8.64e15) - (b.date ? new Date(b.date) : 8.64e15));

  // §15 Relevé chronologique : crédit libre, titres non débités, total dû
  const ev = [];
  const push = (date, operation, libreM, titresM, extra = {}) => ev.push({ date, operation, libreM, titresM, ...extra });
  for (const f of facts.filter((x) => x.statut === 'validee')) {
    const base = { document: f.numero, boutique: bn(f.boutique) };
    push(f.dateDepense, `Achat ${f.numero}${f.factureNumero ? ` (facture ${f.factureNumero})` : ''} de ${fromM(toM(f.montant))}`, toM(f.montant), 0, base);
    if (!f.paiementDiffere) push(f.dateDepense, `Payé comptant, ${fromM(toM(f.montant))}`, -toM(f.montant), 0, base);
  }
  for (const a of anciens) {
    const m = a.sens === 'DIMINUE' ? -toM(a.montant) : toM(a.montant);
    const base = { document: a.numero, boutique: bn(a.boutique), par: nomUser(a.createdBy) };
    push(a.dateOrigine, `${AS.libelle(a)}${a.sens === 'DIMINUE' ? ' (diminution)' : ''} : ${a.motif}, ${fromM(Math.abs(m))}`, m, 0, base);
    if (a.statut === 'annule') push(a.annuleLe || a.dateOrigine, `Annulation ${a.numero}${a.motifAnnulation ? ` : ${a.motifAnnulation}` : ''}`, -m, 0, base);
  }
  for (const v of avoirs) push(v.date, `${v.nature === 'retour' ? 'Retour' : 'Avoir'} ${v.numero}${v.facture?.numero ? ` (${v.facture.numero})` : ''}, ${fromM(toM(v.montant))}`, -toM(v.montant), 0, { document: v.numero, boutique: bn(v.boutique) });
  const MODES_TXT = { ESPECES: 'Espèces versées', VIREMENT: 'Virement', CARTE: 'Carte bancaire', CHEQUE: 'Chèque', TRAITE: 'Traite' };
  for (const r of regs) {
    const m = toM(r.montant);
    const base = { numero: r.numero, mode: r.mode, boutique: bn(r.boutique), par: nomUser(r.createdBy) };
    if (r.sens === 'REMBOURSEMENT') {
      push(r.date, `Argent rendu par le fournisseur ${r.numero}, ${fromM(m)}`, m, 0, base);
      if (r.statut === 'annule') push(r.annuleLe || r.date, `Annulation ${r.numero}`, -m, 0, base);
      continue;
    }
    // Avance sur un bon de livraison pas encore facturé : hors compte tant que la facture n'existe pas
    if (r.reception && !(r.affectations || []).length) { push(r.date, `Avance ${r.numero} sur le bon de livraison ${r.reception.numero || ''}, ${fromM(m)} (reprise à la facture)`, 0, 0, base); continue; }
    const titre = TITRES.includes(r.mode) && !!r.etatTitre;
    const nom = `${r.mode === 'TRAITE' ? 'Traite' : 'Chèque'} n° ${r.reference || r.numero}`;
    const quoi = r.avance ? ' (avance)' : '';
    if (!titre) {
      push(r.date, `${MODES_TXT[r.mode] || 'Paiement'}${r.reference ? ` n° ${r.reference}` : ''}${quoi}, ${fromM(m)}`, -m, 0, base);
      if (r.statut === 'annule') push(r.annuleLe || r.date, `Annulation du règlement ${r.numero}`, m, 0, base);
      continue;
    }
    if (!r.dateRemise) push(r.date, `${nom} émis${quoi}, ${fromM(m)} (pas encore remis)`, 0, 0, base);
    else {
      if (new Date(r.dateRemise) - new Date(r.date) > 60000) push(r.date, `${nom} émis${quoi}, ${fromM(m)} (pas encore remis)`, 0, 0, base);
      push(r.dateRemise, `${nom} remis au fournisseur${quoi}, ${fromM(m)}`, -m, m, base);
    }
    const debite = r.etatTitre === 'debite' || !!r.dateDebit;
    if (debite) push(r.dateDebit || r.date, `Débit confirmé, ${nom}, ${fromM(m)}`, 0, -m, base);
    if (r.statut === 'annule') {
      const quand = r.dateRejet || r.annuleLe || r.date;
      const txt = r.etatTitre === 'rejete' ? `${nom} ${r.mode === 'TRAITE' ? 'rejetée' : 'rejeté'}${r.motifRejet ? ` : ${r.motifRejet}` : ''}`
        : r.etatTitre === 'remplace' ? `${nom} ${r.mode === 'TRAITE' ? 'remplacée' : 'remplacé'}${r.remplacePar ? ` par ${r.remplacePar.reference || r.remplacePar.numero}` : ''}`
          : `Annulation ${nom}`;
      if (!r.dateRemise) push(quand, `${txt} (pas encore remis)`, 0, 0, base);
      else push(quand, txt, m, debite ? 0 : -m, base);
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
    avoirs: avoirs.map((v) => ({ _id: v._id, date: v.date, numero: v.numero, nature: v.nature, facture: v.facture?.numero || '', factureNumero: v.facture?.factureNumero || '', motif: v.motif, montant: v.montant, boutique: bn(v.boutique) })),
    articles: [...articles.values()].map((a) => ({ ...a, total: fromM(a.totalM), totalM: undefined })).sort((a, b) => new Date(b.dernier) - new Date(a.dernier)),
  };
};

const autorisees = () => { const ctx = getTenant() || {}; return (ctx.allowed || ctx.boutiques || []).map(String); };
const resume = async (id) => {
  const c = formater((await calculer([id])).get(String(id)) || vide(id));
  return { creditLibre: c.creditLibre, traites: c.traites, cheques: c.cheques, engagementTotal: c.engagementTotal, avance: c.avance, echu: c.echu };
};
const parBoutique = async (id) => {
  const allowed = autorisees();
  if (allowed.length < 2) return null;
  const list = await Boutique.find({ _id: { $in: allowed.map(OID) } }).select('nom').sort({ nom: 1 }).lean();
  const lignes = [];
  for (const b of list) lignes.push({ boutique: String(b._id), nom: b.nom, ...(await dansPortee(String(b._id), () => resume(id))) });
  return { lignes, total: await dansPortee('toutes', () => resume(id)) };
};

const detail = async (fournisseurId, q = {}) => {
  if (!mongoose.isValidObjectId(fournisseurId)) throw new AppError('Fournisseur invalide');
  const id = OID(fournisseurId);
  const fournisseur = await Fournisseur.findById(id).select('reference nom telephone email adresse matriculeFiscal').lean();
  if (!fournisseur) throw new AppError('Fournisseur introuvable', 404);
  const data = await dansPortee(q.boutique, () => detailPortee(id));
  const ctx = getTenant() || {};
  data.fournisseur = fournisseur;
  data.parBoutique = await parBoutique(id);
  data.portee = { boutique: String(q.boutique || ''), courante: ctx.globalView ? 'toutes' : String(ctx.boutique || '') };
  return data;
};

/** Relevé Excel (même présentation que le relevé client). */
const excelReleve = (data, q = {}) => {
  const { periodeReleve } = require('./compteClientService');
  const ExcelJS = require('exceljs');
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Relevé');
  const p = periodeReleve(data.releve || [], q.du, q.au);
  const fmt = '#,##0.000';
  const f = data.fournisseur || {};
  ws.addRow([`Relevé fournisseur : ${f.nom || ''}${f.reference ? ` (${f.reference})` : ''}`]).font = { bold: true, size: 14 };
  ws.addRow([`Période : ${q.du || 'début'} → ${q.au || "aujourd'hui"} · édité le ${new Date().toLocaleDateString('fr-FR')}`]);
  ws.addRow([]);
  const solde = (l, s) => { const r = ws.addRow([l, '', '', '', s.libre, s.titres, s.creance]); r.font = { bold: true }; [5, 6, 7].forEach((i) => { r.getCell(i).numFmt = fmt; }); };
  if (q.du) solde('Solde antérieur', p.anterieur);
  const h = ws.addRow(['Date', 'Opération', 'Boutique', 'Par', 'Crédit libre', 'Titres non débités', 'Total dû']);
  h.font = { bold: true };
  p.lignes.forEach((e) => {
    const r = ws.addRow([new Date(e.date), e.operation, e.boutique, e.par, e.libre, e.titres, e.creance]);
    r.getCell(1).numFmt = 'dd/mm/yyyy hh:mm';
    [5, 6, 7].forEach((i) => { r.getCell(i).numFmt = fmt; });
  });
  solde(q.du || q.au ? 'Solde final de la période' : 'Solde final', p.final);
  if (q.du || q.au) solde('Solde actuel', p.actuel);
  ws.columns = [{ width: 17 }, { width: 62 }, { width: 18 }, { width: 18 }, { width: 15 }, { width: 18 }, { width: 15 }];
  const we = wb.addWorksheet('Échéances');
  we.addRow(['Échéance', 'Type', 'N°', 'Documents', 'Boutique', 'Banque', 'Montant', 'Statut']).font = { bold: true };
  (data.echeances || []).forEach((e) => {
    const r = we.addRow([e.date ? new Date(e.date) : 'Sans échéance', e.type, e.numero, (e.documents || []).join(', '), e.boutique || '', e.banque || '', e.montant, e.statut]);
    if (e.date) r.getCell(1).numFmt = 'dd/mm/yyyy';
    r.getCell(7).numFmt = fmt;
  });
  we.columns = [14, 14, 18, 30, 18, 16, 14, 22].map((width) => ({ width }));
  return wb;
};

// ------------------------------------------------------------
// §16 — Tableau des dettes et échéances fournisseurs
// ------------------------------------------------------------
const STATUTS_ECH = { echu: 'Échu', aujourdhui: "Aujourd'hui", a_venir: 'À venir', sans_echeance: 'Sans échéance' };
const TYPES_ECH = { TRAITE: 'Traite', CHEQUE: 'Chèque', CREDIT: 'Crédit libre', ANCIEN: 'Ancien solde' };
const jour = (d) => { const x = new Date(d); x.setHours(0, 0, 0, 0); return x; };
const statutDate = (date, auj) => { if (!date) return 'sans_echeance'; const d = jour(date); if (d < auj) return 'echu'; return d.getTime() === auj.getTime() ? 'aujourdhui' : 'a_venir'; };

const echeances = async (q = {}) => dansPortee(q.boutique, async () => {
  const idF = q.fournisseur && mongoose.isValidObjectId(q.fournisseur) ? OID(q.fournisseur) : null;
  const par = idF ? { fournisseurRef: idF } : { fournisseurRef: { $ne: null } };
  const [facts, regs] = await Promise.all([
    Depense.find({ type: 'ACHAT', statut: 'validee', isDeleted: false, paiementDiffere: true, ...par }).select('numero factureNumero fournisseurRef montant montantAvoirs montantRegle paiementDiffere dateDepense dateEcheance boutique').lean(),
    ReglementFournisseur.find({ statut: 'valide', sens: 'PAIEMENT', mode: { $in: TITRES }, etatTitre: { $in: ['emis', 'remis'] }, ...par })
      .select('numero reference fournisseurRef mode montant banque compteBancaire dateEcheance etatTitre statut boutique affectations date avance ancienSolde').populate('affectations.depense', 'numero').populate('ancienSolde', 'numero').lean(),
  ]);
  const AS = require('./ancienSoldeService');
  const anciens = [...(await AS.parTiers('fournisseur', idF ? [idF] : null)).values()].flat();
  const auj = jour(new Date());
  const emis = new Map();
  regs.filter(estEmis).forEach((r) => (r.affectations || []).forEach((a) => emis.set(String(a.depense?._id || a.depense), (emis.get(String(a.depense?._id || a.depense)) || 0) + toM(a.montant))));
  let lignes = [];
  regs.forEach((r) => {
    const st = statutTitre(r);
    lignes.push({ _id: r._id, type: r.mode, date: r.dateEcheance || null, montantM: toM(r.montant), fournisseur: String(r.fournisseurRef), numero: r.reference || r.numero, documents: [...(r.affectations || []).map((a) => a.depense?.numero), r.ancienSolde?.numero].filter(Boolean), boutique: String(r.boutique || ''), banque: r.banque || '', compteBancaire: r.compteBancaire || '', etatTitre: st, libelleEtat: STATUTS[st], statut: statutDate(r.dateEcheance, auj) });
  });
  facts.forEach((f) => {
    const libreM = resteFactureM(f); // un titre émis (pas encore remis) est listé à part, à sa date
    if (libreM <= 0) return;
    lignes.push({ _id: f._id, type: 'CREDIT', date: f.dateEcheance || null, montantM: libreM, fournisseur: String(f.fournisseurRef), numero: f.numero, documents: [f.factureNumero].filter(Boolean), boutique: String(f.boutique || ''), banque: '', compteBancaire: '', statut: statutDate(f.dateEcheance, auj), dateDocument: f.dateDepense });
  });
  anciens.forEach((a) => {
    const resteM = AS.resteM(a);
    if (resteM <= 0) return;
    lignes.push({ _id: a._id, type: 'ANCIEN', date: a.dateEcheance || null, montantM: resteM, fournisseur: String(a.fournisseurRef), numero: a.numero, documents: [a.referenceExterne].filter(Boolean), boutique: String(a.boutique || ''), banque: '', compteBancaire: '', statut: statutDate(a.dateEcheance, auj), dateDocument: a.dateOrigine });
  });
  lignes = lignes.filter((l) => {
    if (q.banque && !l.banque.toLowerCase().includes(String(q.banque).toLowerCase())) return false;
    if (q.compteBancaire && !l.compteBancaire.toLowerCase().includes(String(q.compteBancaire).toLowerCase())) return false;
    if (q.type && !String(q.type).split(',').includes(l.type)) return false;
    if (q.statut) { const s = String(q.statut).split(','); if (!s.includes(l.statut) && !s.includes(l.etatTitre)) return false; }
    if (q.du || q.au) { if (!l.date) return false; const d = jour(l.date); if (q.du && d < jour(q.du)) return false; if (q.au && d > jour(q.au)) return false; }
    return true;
  }).sort((a, b) => (a.date ? new Date(a.date) : 8.64e15) - (b.date ? new Date(b.date) : 8.64e15) || b.montantM - a.montantM);

  let avanceM = 0;
  for (const x of (await calculer(idF ? [idF] : null)).values()) avanceM += toM(formater(x).avance);
  const somme = (f) => lignes.filter(f).reduce((s, l) => s + l.montantM, 0);
  const avenir = (n) => somme((l) => l.date && l.statut !== 'echu' && jour(l.date) < new Date(auj.getTime() + (n + 1) * 864e5));
  const parMois = new Map();
  lignes.filter((l) => l.date && l.statut !== 'echu').forEach((l) => {
    const d = new Date(l.date); const k = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
    const m = parMois.get(k) || { mois: k, traitesM: 0, chequesM: 0, creditM: 0, nb: 0 };
    if (l.type === 'TRAITE') m.traitesM += l.montantM; else if (l.type === 'CHEQUE') m.chequesM += l.montantM; else m.creditM += l.montantM;
    m.nb += 1; parMois.set(k, m);
  });
  const fours = new Map((await Fournisseur.find({ _id: { $in: [...new Set(lignes.map((l) => l.fournisseur))] } }).select('reference nom telephone').lean()).map((f) => [String(f._id), f]));
  const bouts = new Map((await Boutique.find({ _id: { $in: [...new Set(lignes.map((l) => l.boutique).filter(Boolean))] } }).select('nom').lean()).map((b) => [String(b._id), b.nom]));
  return {
    kpis: {
      creditLibre: fromM(somme((l) => l.type === 'CREDIT' || l.type === 'ANCIEN')), traites: fromM(somme((l) => l.type === 'TRAITE')), cheques: fromM(somme((l) => l.type === 'CHEQUE')),
      engagementTotal: fromM(somme(() => true)), avance: fromM(avanceM), echu: fromM(somme((l) => l.statut === 'echu')), sansEcheance: fromM(somme((l) => !l.date)),
      nbFournisseurs: new Set(lignes.map((l) => l.fournisseur)).size, nbLignes: lignes.length,
    },
    previsions: {
      aujourdhui: fromM(somme((l) => l.statut === 'aujourdhui')), j7: fromM(avenir(7)), j30: fromM(avenir(30)),
      parMois: [...parMois.values()].sort((a, b) => a.mois.localeCompare(b.mois)).map((m) => ({ mois: m.mois, nb: m.nb, traites: fromM(m.traitesM), cheques: fromM(m.chequesM), credit: fromM(m.creditM), montant: fromM(m.traitesM + m.chequesM + m.creditM) })),
    },
    lignes: lignes.slice(0, 5000).map((l) => ({
      _id: l._id, type: l.type, libelleType: TYPES_ECH[l.type], date: l.date, montant: fromM(l.montantM), numero: l.numero, documents: l.documents,
      fournisseur: l.fournisseur, fournisseurNom: fours.get(l.fournisseur)?.nom || '', fournisseurRefInterne: fours.get(l.fournisseur)?.reference || '', fournisseurTel: fours.get(l.fournisseur)?.telephone || '',
      boutique: l.boutique, boutiqueNom: bouts.get(l.boutique) || '', banque: l.banque, compteBancaire: l.compteBancaire,
      statut: l.statut, libelleStatut: STATUTS_ECH[l.statut], etatTitre: l.etatTitre || '', libelleEtat: l.libelleEtat || '', statutTitre: l.etatTitre || '', mode: l.type, reference: l.numero,
    })),
    tronque: lignes.length > 5000,
  };
});

const excelEcheances = (r) => {
  const ExcelJS = require('exceljs');
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Échéances fournisseurs');
  const fmt = '#,##0.000';
  ws.addRow(['Échéance', 'Type', 'N°', 'Documents', 'Fournisseur', 'Réf.', 'Boutique', 'Banque', 'Compte', 'Montant', 'Statut']).font = { bold: true };
  r.lignes.forEach((l) => {
    const x = ws.addRow([l.date ? new Date(l.date) : 'Sans échéance', l.libelleType, l.numero, (l.documents || []).join(', '), l.fournisseurNom, l.fournisseurRefInterne, l.boutiqueNom, l.banque, l.compteBancaire, l.montant, l.libelleEtat ? `${l.libelleStatut} · ${l.libelleEtat}` : l.libelleStatut]);
    if (l.date) x.getCell(1).numFmt = 'dd/mm/yyyy';
    x.getCell(10).numFmt = fmt;
  });
  ws.columns = [14, 14, 16, 24, 26, 10, 16, 16, 16, 14, 26].map((width) => ({ width }));
  const wp = wb.addWorksheet('Prévisions');
  [['Échu', r.kpis.echu], ["Aujourd'hui", r.previsions.aujourdhui], ['7 prochains jours', r.previsions.j7], ['30 prochains jours', r.previsions.j30], ['Sans échéance', r.kpis.sansEcheance], ['Avances', r.kpis.avance]]
    .forEach(([l, v]) => { const x = wp.addRow([l, v]); x.getCell(2).numFmt = fmt; });
  wp.addRow([]);
  wp.addRow(['Mois', 'Traites', 'Chèques', 'Crédits datés', 'Prévision']).font = { bold: true };
  r.previsions.parMois.forEach((m) => { const x = wp.addRow([m.mois, m.traites, m.cheques, m.credit, m.montant]); [2, 3, 4, 5].forEach((i) => { x.getCell(i).numFmt = fmt; }); });
  wp.columns = [{ width: 22 }, { width: 14 }, { width: 14 }, { width: 14 }, { width: 14 }];
  return wb;
};

module.exports = { calculer, formater, garder, comptes, detail, excelReleve, echeances, excelEcheances, COMPTE_VIDE };
