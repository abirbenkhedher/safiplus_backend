const mongoose = require('mongoose');
const MouvementStock = require('../models/MouvementStock');
const InventaireStock = require('../models/InventaireStock');
const Stock = require('../models/Stock');
const { rangeFromQuery } = require('../utils/appError');
const money = require('../utils/money');

// ============================================================
// ✅ HISTORIQUE DES INVENTAIRES ET DES TRANSFERTS (onglet Transferts / inventaire)
// Inventaires : enregistrés en entier depuis le 16/12/2026 (InventaireStock) ; les plus
// anciens sont reconstitués à partir des mouvements « INVENTAIRE » (écarts seulement),
// regroupés par personne, motif et minute.
// Transferts : mouvements TRANSFERT_SORTIE (envoyé) / TRANSFERT_ENTREE (reçu) de la boutique.
// ============================================================
const nomUser = (u) => (u ? `${u.firstName || ''} ${u.lastName || ''}`.trim() || u.username : '');
const periode = (query) => {
  if (!query.from && !query.to) return null;
  const [from, to] = rangeFromQuery(query);
  return { $gte: from, $lte: to };
};
const infosStocks = async (ids) => {
  const list = await Stock.find({ _id: { $in: [...new Set(ids.map(String))].map((x) => new mongoose.Types.ObjectId(x)) } })
    .populate('typeArticle marque modele qualite', 'nom').lean();
  return new Map(list.map((s) => [String(s._id), { designation: Stock.nomDe(s), reference: s.reference || s.code || '' }]));
};

const inventaires = async (query = {}) => {
  const dates = periode(query);
  const enregistres = await InventaireStock.find(dates ? { date: dates } : {}).sort({ date: -1 }).limit(300)
    .populate('createdBy', 'username firstName lastName').lean();
  // Anciens inventaires (avant l'enregistrement complet) : mouvements sans inventaire rattaché
  const mvs = await MouvementStock.find({ type: 'INVENTAIRE', sourceId: null, ...(dates ? { createdAt: dates } : {}) })
    .sort({ createdAt: -1 }).limit(3000).populate('createdBy', 'username firstName lastName').lean();
  const infos = await infosStocks(mvs.map((m) => m.stock));
  const groupes = new Map();
  for (const m of mvs) {
    const minute = new Date(m.createdAt); minute.setSeconds(0, 0);
    const k = `${m.createdBy?._id || ''}|${m.motif}|${minute.toISOString()}`;
    const g = groupes.get(k) || { _id: `ancien-${k}`, ancien: true, date: m.createdAt, motif: m.motif || 'Inventaire', createdBy: m.createdBy, lignes: [] };
    const i = infos.get(String(m.stock)) || {};
    g.lignes.push({
      stock: m.stock, designation: i.designation || '', reference: i.reference || '', avant: m.quantiteAvant, compte: m.quantiteApres,
      ecart: m.quantite, coutUnitaire: m.coutUnitaire || 0, valeur: money.mul(m.coutUnitaire || 0, m.quantite),
    });
    groupes.set(k, g);
  }
  const anciens = [...groupes.values()].map((g) => ({
    ...g, nbArticles: g.lignes.length, nbEcarts: g.lignes.length, valeurEcarts: money.sum(g.lignes.map((l) => l.valeur)),
  }));
  return [...enregistres, ...anciens]
    .map((x) => ({ ...x, par: nomUser(x.createdBy), createdBy: undefined }))
    .sort((a, b) => new Date(b.date) - new Date(a.date));
};

const transferts = async (query = {}) => {
  const dates = periode(query);
  const q = { type: { $in: ['TRANSFERT_SORTIE', 'TRANSFERT_ENTREE'] }, ...(dates ? { createdAt: dates } : {}) };
  if (query.sens === 'envoye') q.type = 'TRANSFERT_SORTIE';
  if (query.sens === 'recu') q.type = 'TRANSFERT_ENTREE';
  const mvs = await MouvementStock.find(q).sort({ createdAt: -1 }).limit(2000)
    .populate('createdBy', 'username firstName lastName').lean();
  const infos = await infosStocks(mvs.map((m) => m.stock));
  const s = String(query.search || '').trim().toLowerCase();
  // (la recherche trouve aussi le numéro du bon : TR-2026-0001)
  return mvs.map((m) => {
    const i = infos.get(String(m.stock)) || {};
    const envoye = m.type === 'TRANSFERT_SORTIE';
    // « Transfert vers Boutique B · TR-2026-0001 · motif » (anciens : « Transfert vers Boutique B motif »)
    const texte = String(m.motif || '').replace(/^Transfert (vers|depuis)\s+/i, '');
    const morceaux = texte.split(' · ');
    const bonTrouve = morceaux.length > 1 && /^TR-\d{4}-\d+$/.test(morceaux[1]);
    const autre = bonTrouve ? morceaux[0] : texte;
    const bon = bonTrouve ? morceaux[1] : '';
    return {
      _id: m._id, date: m.createdAt, sens: envoye ? 'envoye' : 'recu', stock: m.stock,
      designation: i.designation || '', reference: i.reference || '', quantite: Math.abs(m.quantite),
      coutUnitaire: m.coutUnitaire || 0, valeur: money.mul(m.coutUnitaire || 0, Math.abs(m.quantite)),
      avant: m.quantiteAvant, apres: m.quantiteApres, autreBoutique: autre, bon, motif: m.motif, par: nomUser(m.createdBy),
    };
  }).filter((x) => !s || `${x.designation} ${x.reference} ${x.autreBoutique} ${x.bon} ${x.par}`.toLowerCase().includes(s));
};

module.exports = { inventaires, transferts };
