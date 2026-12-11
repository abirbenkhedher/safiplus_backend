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
};
const CALCULS = { pourcentage: 'Pourcentage', fixe_unite: 'Montant fixe / unité', forfait_intervention: 'Forfait par intervention', palier: 'Barème' };
const MODES_PRIME = {
  pct_chacun: '% chacun', pct_partage: '% partagé', fixe: 'Montant fixe', unite_chacun: 'Par unité, chacun', unite_partage: 'Par unité, partagé',
};

/** Commissions de la société (toutes boutiques), comme les soldes. */
const commissionsSociete = (match) => {
  const org = getTenant()?.organisation;
  return org
    ? runAsSystem(() => Commission.find({ organisation: new mongoose.Types.ObjectId(String(org)), ...match }).populate('reparation', 'numero').lean())
    : Commission.find(match).populate('reparation', 'numero').lean();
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
const historique = async ({ from, to, reparateur = null, statut = null }) => {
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
      libelle: c.sourceType === 'BENEFICE_NET' ? 'Commission sur bénéfice' : c.reparation?.numero ? `Réparation ${c.reparation.numero}` : 'Commission',
      base: BASES[snap.base] || snap.base || '', calcul: CALCULS[snap.typeCalcul] || snap.typeCalcul || '',
      valeur: snap.typeCalcul === 'pourcentage' ? `${snap.taux} %` : snap.montantFixe ? `${snap.montantFixe} DT` : '',
      baseMontant: c.baseMontant, montant: c.montant,
      dateValidation: c.valideeLe || null, datePaiement: st === 'payee' ? paye : null, statut: st,
      motif: c.motif || c.corrige?.motif || '', corrige: c.corrige || null,
      actions: { modifier: st === 'calculee', supprimer: st === 'calculee', annuler: st === 'validee' || st === 'payee' },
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
      moisReference: e.periode || periodeKey(dateImputation(e)), dateReference: dateImputation(e), dateCalcul: e.createdAt || e.date,
      libelle: e.libelle,
      base: s ? `${s.base === 'net' ? 'Bénéfice net' : 'Bénéfice net clôturé'} — ${s.nom || ''}` : '',
      calcul: s ? MODES_PRIME[s.mode] || s.mode : e.type === 'prime' ? 'Prime' : 'Ajustement',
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
    .sort((a, b) => b.moisReference.localeCompare(a.moisReference) || new Date(b.dateCalcul) - new Date(a.dateCalcul));
  const somme = (st) => out.filter((l) => l.statut === st).reduce((t, l) => t + toM(l.montant), 0) / 1000;
  return {
    lignes: out,
    totaux: { calculee: somme('calculee'), validee: somme('validee'), payee: somme('payee'), annulee: somme('annulee') },
  };
};

module.exports = { historique, allouerPaiements };
