const mongoose = require('mongoose');
const Stock = require('../models/Stock');
const Depense = require('../models/Depense');
const DocumentVente = require('../models/DocumentVente');
const CommandeFournisseur = require('../models/CommandeFournisseur');
const Fournisseur = require('../models/Fournisseur');
const { mesurerPeriode } = require('./statsCatalogueService');
const { restesCommande } = require('./achatService');
const { requireBoutiqueId } = require('./atelierService');
const { AppError } = require('../utils/appError');

// ============================================================
// ✅ PROPOSITION D'ACHAT (§2.3 lot 3)
//   Besoin = consommation par jour × jours à couvrir − stock − déjà commandé (non reçu)
//   consommation = ventes nettes (même règle que les statistiques) + pièces atelier
//   Cases : commander | suffisant | surstock (> N jours de stock) | dormant (aucune vente depuis N jours)
//   C'est une PROPOSITION : l'utilisateur coche, corrige, puis crée les bons de commande
//   (un par fournisseur, en brouillon).
// ============================================================
const JOUR = 86400000;
const borne = (v, def, min, max) => Math.min(max, Math.max(min, Math.round(Number(v) || def)));

/** Fournisseur habituel et dernier prix HT : dernière facture d'achat validée, sinon dernier bon de commande. */
const fournisseursHabituels = async (ids) => {
  const out = new Map();
  const deps = await Depense.find({ type: 'ACHAT', statut: 'validee', isDeleted: false, 'lignes.stock': { $in: ids } })
    .select('fournisseurRef fournisseur dateDepense lignes.stock').sort({ dateDepense: -1 }).limit(2000).lean();
  for (const d of deps) {
    for (const l of d.lignes) {
      const k = String(l.stock);
      if (l.stock && !out.has(k) && d.fournisseurRef) out.set(k, { fournisseurRef: d.fournisseurRef, fournisseur: d.fournisseur });
    }
  }
  const cmds = await CommandeFournisseur.find({ statut: { $in: ['valide', 'recue'] }, isDeleted: false, 'lignes.stock': { $in: ids } })
    .select('fournisseurRef fournisseur date lignes.stock').sort({ date: -1 }).limit(1000).lean();
  for (const c of cmds) {
    for (const l of c.lignes) {
      const k = String(l.stock);
      if (l.stock && !out.has(k) && c.fournisseurRef) out.set(k, { fournisseurRef: c.fournisseurRef, fournisseur: c.fournisseur });
    }
  }
  return out;
};

/** Quantités commandées au fournisseur et pas encore reçues (bons de commande envoyés). */
const dejaCommande = async () => {
  const out = new Map();
  const cmds = await CommandeFournisseur.find({ statut: 'valide', isDeleted: false, depense: null }).lean();
  for (const c of cmds) {
    const { restes } = await restesCommande(c);
    for (const l of c.lignes) {
      if (!l.stock) continue;
      const k = String(l.stock);
      out.set(k, (out.get(k) || 0) + (restes.get(String(l._id)) || 0) / 1000);
    }
  }
  return out;
};

/** Date de la dernière vente (facture / ticket) de chaque article sur la fenêtre « dormant ». */
const dernieresVentes = async (depuis) => {
  const agg = await DocumentVente.aggregate([
    { $match: { type: { $in: ['FACTURE', 'TICKET'] }, statut: 'valide', isDeleted: false, date: { $gte: depuis } } },
    { $unwind: '$lignes' },
    { $match: { 'lignes.type': 'article', 'lignes.stock': { $ne: null } } },
    { $group: { _id: '$lignes.stock', derniere: { $max: '$date' } } },
  ]);
  return new Map(agg.map((x) => [String(x._id), x.derniere]));
};

const propositions = async (q = {}) => {
  requireBoutiqueId(); // une proposition se fait boutique par boutique
  const periode = borne(q.periode, 30, 7, 365);       // jours d'historique analysés
  const couvrir = borne(q.couvrir, 30, 1, 365);       // jours de stock voulus après la commande
  const surstockJours = borne(q.surstock, 90, 15, 730);
  const dormantJours = borne(q.dormant, 90, 15, 730);
  const maintenant = new Date();
  const from = new Date(maintenant.getTime() - periode * JOUR);

  const [mesures, stocks, commande, ventes] = await Promise.all([
    mesurerPeriode({ from, to: maintenant }),
    Stock.find({ isActive: { $ne: false } })
      .select('designation reference code quantite seuilAlerte dernierCoutAchat cmp tauxTVA catalogue typeArticle marque modele qualite unite')
      .populate('typeArticle marque modele qualite', 'nom').populate('catalogue', 'chemin').lean(),
    dejaCommande(),
    dernieresVentes(new Date(maintenant.getTime() - dormantJours * JOUR)),
  ]);
  const habituels = await fournisseursHabituels(stocks.map((s) => s._id));
  const noms = new Map((await Fournisseur.find({ _id: { $in: [...new Set([...habituels.values()].map((h) => String(h.fournisseurRef)))] } }).select('nom').lean())
    .map((f) => [String(f._id), f.nom]));

  const lignes = [];
  for (const st of stocks) {
    const k = String(st._id);
    const m = mesures.get(k);
    const conso = Math.max(0, ((m?.vendusM || 0) + (m?.atelierM || 0)) / 1000);
    const stock = Number(st.quantite) || 0;
    const enCommande = commande.get(k) || 0;
    if (conso === 0 && stock <= 0 && enCommande === 0) continue; // ni activité ni stock : hors sujet
    const parJour = conso / periode;
    // Cible : couvrir la période voulue ; le stock minimum de la fiche compte si l'article se vend
    const cible = Math.max(parJour * couvrir, conso > 0 ? Number(st.seuilAlerte) || 0 : 0);
    const besoin = Math.max(0, Math.ceil(cible - stock - enCommande - 1e-9));
    const couverture = parJour > 0 ? Math.round(((stock + enCommande) / parJour) * 10) / 10 : null;
    const derniere = ventes.get(k) || null;
    let decision;
    if (besoin > 0) decision = 'commander';
    else if (stock > 0 && !derniere && (m?.atelierM || 0) <= 0) decision = 'dormant';
    else if (couverture !== null && couverture > surstockJours) decision = 'surstock';
    else decision = 'suffisant';
    const h = habituels.get(k);
    lignes.push({
      _id: st._id, nom: Stock.nomDe(st), reference: st.reference || '', code: st.code || '', unite: st.unite || '',
      catalogue: st.catalogue?.chemin || '', vendus: (m?.vendusM || 0) / 1000, atelier: (m?.atelierM || 0) / 1000,
      parJour: Math.round(parJour * 100) / 100, stock, enCommande, couverture, besoin, decision, derniereVente: derniere,
      prixAchatHT: st.dernierCoutAchat ?? st.cmp ?? null, tauxTVA: st.tauxTVA ?? null,
      fournisseurRef: h?.fournisseurRef || null, fournisseur: h ? noms.get(String(h.fournisseurRef)) || h.fournisseur || '' : '',
    });
  }
  const ordre = { commander: 0, dormant: 1, surstock: 2, suffisant: 3 };
  lignes.sort((a, b) => ordre[a.decision] - ordre[b.decision] || (a.couverture ?? 1e9) - (b.couverture ?? 1e9) || b.besoin - a.besoin);
  const compte = (d) => lignes.filter((x) => x.decision === d).length;
  return {
    reglages: { periode, couvrir, surstock: surstockJours, dormant: dormantJours },
    resume: {
      commander: compte('commander'), suffisant: compte('suffisant'), surstock: compte('surstock'), dormant: compte('dormant'),
      montantEstime: Math.round(lignes.filter((x) => x.decision === 'commander').reduce((s, x) => s + x.besoin * (Number(x.prixAchatHT) || 0), 0) * 1000) / 1000,
    },
    lignes,
  };
};

/**
 * Bons de commande fournisseur BROUILLON depuis la proposition : un par fournisseur.
 * lignes = [{ stock, quantite, fournisseurRef?, prixUnitaire? }] ; sans fournisseur → un bon « à compléter ».
 */
const creerCommandes = async ({ lignes }, userId) => {
  const boutique = requireBoutiqueId();
  const liste = (Array.isArray(lignes) ? lignes : []).filter((l) => mongoose.isValidObjectId(l.stock) && Number(l.quantite) > 0);
  if (!liste.length) throw new AppError('Choisissez au moins un article avec une quantité');
  const stocks = new Map((await Stock.find({ _id: { $in: liste.map((l) => l.stock) } })
    .select('designation dernierCoutAchat cmp tauxTVA typeArticle marque modele qualite code').populate('typeArticle marque modele qualite', 'nom').lean())
    .map((s) => [String(s._id), s]));
  const groupes = new Map();
  for (const l of liste) {
    const st = stocks.get(String(l.stock));
    if (!st) throw new AppError('Article introuvable dans cette boutique');
    const f = l.fournisseurRef && mongoose.isValidObjectId(l.fournisseurRef) ? String(l.fournisseurRef) : '';
    if (!groupes.has(f)) groupes.set(f, []);
    const pu = l.prixUnitaire !== undefined && l.prixUnitaire !== null && l.prixUnitaire !== '' ? Number(l.prixUnitaire) : (st.dernierCoutAchat ?? st.cmp ?? 0);
    groupes.get(f).push({ stock: st._id, designation: Stock.nomDe(st), quantite: Number(l.quantite), prixUnitaire: Math.max(0, Number(pu) || 0), tauxTVA: st.tauxTVA ?? 19 });
  }
  const noms = new Map((await Fournisseur.find({ _id: { $in: [...groupes.keys()].filter(Boolean) } }).select('nom').lean()).map((f) => [String(f._id), f.nom]));
  const crees = [];
  for (const [f, ls] of groupes) {
    if (f && !noms.has(f)) throw new AppError('Fournisseur introuvable');
    const c = await CommandeFournisseur.create({
      boutique, createdBy: userId, fournisseurRef: f || null, fournisseur: f ? noms.get(f) : '',
      observation: 'Créé depuis la proposition d\'achat', lignes: ls,
    });
    crees.push(c);
  }
  return crees;
};

module.exports = { propositions, creerCommandes };
