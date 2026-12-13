const mongoose = require('mongoose');
const Commission = require('../models/Commission');
const EcritureRemuneration = require('../models/EcritureRemuneration');
const PaiementReparateur = require('../models/PaiementReparateur');
const User = require('../models/User');
const { getTenant, runAsSystem } = require('../config/tenantContext');
const { dateImputation } = require('./primesBeneficeService');
const { periodeKey } = require('../utils/appError');

// ============================================================
// ✅ HISTORIQUE DES PRIMES ET COMMISSIONS (complément cahier des charges §1.3)
// Par ligne : collaborateur, mois de référence, date du calcul, base, taux / montant,
// montant, date de validation, date de paiement, statut (calculée, validée, payée, annulée).
//
// « Payée » : les avances / paiements (montants globaux par collaborateur, datés du jour
// du paiement = trésorerie) couvrent ce qui lui est dû, du mois de référence le plus ancien
// au plus récent (commissions validées, salaires, primes, ajustements). Une ligne est payée
// quand le cumul des paiements atteint le cumul dû jusqu'à elle ; date = ce paiement.
// ============================================================
const toM = (v) => Math.round((Number(v) || 0) * 1000);
const sid = (v) => (v ? String(v._id || v) : null);

const BASES = {
  prix_vente: 'Prix du dossier', main_oeuvre: "Main-d'œuvre", marge: 'Marge', cout_achat: "Coût d'achat",
  benefice_net: 'Bénéfice net clôturé', benefice_net_periode: 'Bénéfice net',
  ca: "Chiffre d'affaires réalisé", ca_cloture: "Chiffre d'affaires clôturé", marge_brute: 'Marge brute', marge_brute_cloture: 'Marge brute clôturée',
};
const CALCULS = {
  pourcentage: 'Pourcentage', fixe_unite: 'Montant fixe / article', forfait_intervention: 'Montant fixe / intervention', palier: 'Barème',
  fixe_vente: 'Montant fixe / vente', prime_fixe: 'Prime fixe mensuelle',
};
const NOMS_ACTIVITES = { ATELIER: 'Atelier', COMMERCE: 'Commerce' };
const TYPES_PRIME = { exceptionnelle: 'Prime exceptionnelle', rendement: 'Prime de rendement', mensuelle: 'Prime mensuelle', objectif: 'Prime sur objectif commercial', autre: 'Autre prime' };
const MODES_PRIME = {
  pct_chacun: '% chacun', pct_partage: '% partagé', fixe: 'Montant fixe', unite_chacun: 'Par unité, chacun', unite_partage: 'Par unité, partagé',
};

/** Commissions de la société (toutes boutiques), comme les soldes. */
const commissionsSociete = (match) => {
  const org = getTenant()?.organisation;
  return org
    ? runAsSystem(() => Commission.find({ organisation: new mongoose.Types.ObjectId(String(org)), ...match }).populate('reparation', 'numero categorie').lean())
    : Commission.find(match).populate('reparation', 'numero categorie').lean();
};

/**
 * ✅ Familles et catégories concernées (cahier complémentaire §2.5), en clair :
 * commission sur bénéfice → familles / catégories de la règle ; commission d'un dossier →
 * catégorie du dossier (et sa famille) ; prime sur bénéfice → sa cible.
 */
const ciblesLisibles = async (coms, ecrs) => {
  const Famille = require('../models/Famille');
  const Categorie = require('../models/Categorie');
  const ok = (v) => v && mongoose.isValidObjectId(String(v));
  const idsF = new Set(); const idsC = new Set();
  const brut = new Map();
  for (const c of coms) {
    const d = c.details || {};
    const fams = [...(d.familles || []), d.famille].filter(ok).map(String);
    const cats = [...(d.categories || []), d.categorie].filter(ok).map(String);
    if (!fams.length && !cats.length && ok(c.reparation?.categorie)) cats.push(String(c.reparation.categorie));
    brut.set(sid(c._id), { fams: [...new Set(fams)], cats: [...new Set(cats)], occasion: false, total: false });
  }
  for (const e of ecrs) {
    const sb = e.sourceBenefice;
    if (!sb) continue;
    const fams = [...(sb.familles || []), sb.famille].filter(ok).map(String);
    const cats = [...(sb.categories || []), sb.categorie].filter(ok).map(String);
    brut.set(sid(e._id), {
      fams: [...new Set(fams)], cats: [...new Set(cats)], total: sb.cible === 'total',
      occasion: (sb.cible === 'occasion' && !sb.categorie) || (sb.familles || []).includes('VENTE_OCCASION'),
    });
  }
  for (const x of brut.values()) { x.fams.forEach((v) => idsF.add(v)); x.cats.forEach((v) => idsC.add(v)); }
  const cats = idsC.size ? await Categorie.find({ _id: { $in: [...idsC] } }).select('nom famille').lean() : [];
  cats.forEach((c) => c.famille && idsF.add(String(c.famille)));
  const fams = idsF.size ? await Famille.find({ _id: { $in: [...idsF] } }).select('nom').lean() : [];
  const nomF = new Map(fams.map((f) => [sid(f._id), f.nom]));
  const cat = new Map(cats.map((c) => [sid(c._id), c]));
  const out = new Map();
  for (const [id, x] of brut) {
    const parts = [
      ...(x.total ? ['Bénéfice total'] : []),
      ...x.fams.map((f) => nomF.get(f) || 'Famille supprimée'),
      ...(x.occasion ? ['Vente occasion'] : []),
      ...x.cats.map((c) => { const k = cat.get(c); if (!k) return 'Catégorie supprimée'; const f = nomF.get(sid(k.famille)); return f && !x.fams.includes(sid(k.famille)) ? `${f} › ${k.nom}` : k.nom; }),
    ];
    out.set(id, parts.join(', '));
  }
  return out;
};

/** Dates de paiement (FIFO) des lignes dues d'un collaborateur : Map(id → date). */
const allouerPaiements = (dus, paiements) => {
  const payees = new Map();
  const pays = [...paiements].sort((a, b) => new Date(a.date) - new Date(b.date));
  let i = 0; let cumulPaye = 0; let cumulDu = 0;
  for (const d of [...dus].sort((a, b) => a.ref - b.ref || a.cree - b.cree)) {
    cumulDu += d.m;
    if (d.m <= 0) continue;
    while (cumulPaye < cumulDu && i < pays.length) { cumulPaye += toM(pays[i].montant); i += 1; }
    if (cumulPaye >= cumulDu && i > 0) payees.set(d.id, pays[i - 1].date);
  }
  return payees;
};

/**
 * Historique : lignes dont le MOIS DE RÉFÉRENCE est dans [from, to]
 * (filtres : collaborateur, statut).
 */
const historique = async ({ from, to, reparateur = null, statut = null, activite = null }) => {
  const repF = reparateur ? { reparateur: new mongoose.Types.ObjectId(String(reparateur)) } : {};
  // Tout l'historique des collaborateurs concernés (pour savoir ce qui est payé)
  const [coms, ecrs, pays] = await Promise.all([
    commissionsSociete({ ...repF }),
    EcritureRemuneration.find({ ...repF }).lean(),
    PaiementReparateur.find({ ...repF, statut: 'validee' }).lean(),
  ]);

  // Lignes annulées (contre-écriture existante)
  const contreDe = new Map();
  for (const c of coms) if (c.annule) contreDe.set(sid(c.annule), c);
  for (const e of ecrs) if (e.annule) contreDe.set(sid(e.annule), e);

  // Dû par collaborateur : commissions validées + écritures validées (contre-écritures comprises)
  const parRep = new Map();
  const rep = (r) => { const k = sid(r); if (!parRep.has(k)) parRep.set(k, { dus: [], pays: [] }); return parRep.get(k); };
  for (const c of coms) if (c.statut === 'validee') rep(c.reparateur).dus.push({ id: sid(c._id), m: toM(c.montant), ref: new Date(c.dateSource).getTime(), cree: new Date(c.createdAt).getTime() });
  for (const e of ecrs) if (e.statut === 'validee') rep(e.reparateur).dus.push({ id: sid(e._id), m: toM(e.montant), ref: new Date(dateImputation(e)).getTime(), cree: new Date(e.createdAt).getTime() });
  for (const p of pays) rep(p.reparateur).pays.push(p);
  const datePaiement = new Map();
  for (const x of parRep.values()) for (const [id, d] of allouerPaiements(x.dus, x.pays)) datePaiement.set(id, d);

  const dans = (d) => { const t = new Date(d); return t >= from && t <= to; };
  const cibles = await ciblesLisibles(coms.filter((c) => dans(c.dateSource)), ecrs.filter((e) => e.type !== 'salaire' && dans(dateImputation(e))));
  const lignes = [];
  for (const c of coms) {
    if (!dans(c.dateSource)) continue;
    const contre = !!c.annule;
    const annulee = c.statut === 'annulee' || c.exclue || contreDe.has(sid(c._id));
    const paye = datePaiement.get(sid(c._id)) || null;
    const st = contre ? 'annulation' : annulee ? 'annulee' : c.statut === 'calculee' ? 'calculee' : paye ? 'payee' : 'validee';
    const snap = c.regleSnapshot || {};
    lignes.push({
      id: sid(c._id), nature: 'commission', reparateur: sid(c.reparateur),
      moisReference: c.periode || periodeKey(c.dateSource), dateReference: c.dateSource, dateCalcul: c.createdAt,
      libelle: c.sourceType === 'REGLE' ? `${c.details?.regularisation ? 'Régularisation — ' : ''}Règle « ${c.details?.regle || 'sans nom'} »${c.details?.equipe ? ' (équipe)' : ''}`
        : c.sourceType === 'BENEFICE_NET' ? 'Commission sur bénéfice' : c.reparation?.numero ? `Réparation ${c.reparation.numero}` : 'Commission',
      // ✅ Activité(s) : règles communes = celles de la règle ; autres commissions = Atelier
      activites: c.sourceType === 'REGLE' ? (c.details?.activites || ['ATELIER']) : ['ATELIER'],
      parActivite: c.sourceType === 'REGLE' ? c.details?.parActivite || null : null,
      detailCalcul: c.sourceType === 'REGLE' ? c.details || null : null,
      cibles: cibles.get(sid(c._id)) || '',
      base: BASES[snap.base] || snap.base || '', calcul: CALCULS[snap.typeCalcul] || snap.typeCalcul || '',
      valeur: snap.typeCalcul === 'pourcentage' ? `${snap.taux} %${c.details?.baseTaxe && ['ca', 'ca_cloture'].includes(snap.base) ? ` ${c.details.baseTaxe}` : ''}` : snap.montantFixe ? `${snap.montantFixe} DT` : '',
      baseMontant: c.baseMontant, montant: c.montant,
      dateValidation: c.valideeLe || null, datePaiement: st === 'payee' ? paye : null, statut: st,
      motif: c.motif || c.corrige?.motif || '', corrige: c.corrige || null,
      actions: { modifier: st === 'calculee', supprimer: st === 'calculee', annuler: st === 'validee' || st === 'payee', changerMois: st === 'calculee' && c.sourceType === 'BENEFICE_NET' },
    });
  }
  for (const e of ecrs) {
    if (e.type === 'salaire' || !dans(dateImputation(e))) continue;
    const contre = !!e.annule;
    const annulee = e.statut === 'annulee' || contreDe.has(sid(e._id));
    const paye = datePaiement.get(sid(e._id)) || null;
    const st = contre ? 'annulation' : annulee ? 'annulee' : paye ? 'payee' : 'validee';
    const s = e.sourceBenefice;
    lignes.push({
      id: sid(e._id), nature: e.type, reparateur: sid(e.reparateur),
      activites: e.activite ? [e.activite] : e.sourceBenefice?.cible === 'commerce' ? ['COMMERCE'] : ['ATELIER'],
      moisReference: e.periode || periodeKey(dateImputation(e)), dateReference: dateImputation(e), dateCalcul: e.createdAt || e.date,
      libelle: e.libelle,
      cibles: cibles.get(sid(e._id)) || '',
      base: s ? `${s.base === 'net' ? 'Bénéfice net' : 'Bénéfice net clôturé'} — ${s.nom || ''}` : '',
      calcul: s ? MODES_PRIME[s.mode] || s.mode : e.type === 'prime' ? (TYPES_PRIME[e.typePrime] || 'Prime') : 'Ajustement',
      valeur: s ? (s.taux ? `${s.taux} %` : s.montantUnite ? `${s.montantUnite} DT × ${s.unites}` : '') : '',
      baseMontant: s?.benefice ?? null, montant: e.montant,
      dateValidation: e.statut === 'validee' ? (e.createdAt || e.date) : null, datePaiement: st === 'payee' ? paye : null, statut: st,
      motif: '', corrige: null,
      actions: { modifier: false, supprimer: e.type === 'prime' && !contre, annuler: (st === 'validee' || st === 'payee') && !contre, ecriture: true },
    });
  }
  const users = await User.find({ _id: { $in: [...new Set(lignes.map((l) => l.reparateur))] } }).select('firstName lastName username').lean();
  const noms = new Map(users.map((u) => [sid(u._id), `${u.firstName || ''} ${u.lastName || ''}`.trim() || u.username]));
  const out = lignes
    .map((l) => ({ ...l, collaborateur: noms.get(l.reparateur) || '—' }))
    .filter((l) => !statut || l.statut === statut)
    .filter((l) => !activite || (l.activites || []).includes(activite))
    .map((l) => ({ ...l, activitesLibelle: (l.activites || []).map((a) => NOMS_ACTIVITES[a] || a).join(' + ') }))
    .sort((a, b) => b.moisReference.localeCompare(a.moisReference) || new Date(b.dateCalcul) - new Date(a.dateCalcul));
  const somme = (st) => out.filter((l) => l.statut === st).reduce((t, l) => t + toM(l.montant), 0) / 1000;
  return {
    lignes: out,
    totaux: { calculee: somme('calculee'), validee: somme('validee'), payee: somme('payee'), annulee: somme('annulee') },
  };
};

module.exports = { historique, allouerPaiements };
