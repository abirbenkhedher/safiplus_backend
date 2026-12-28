const mongoose = require('mongoose');
const DocumentVente = require('../models/DocumentVente');
const SessionCaisse = require('../models/SessionCaisse');
const MouvementCaisse = require('../models/MouvementCaisse');
const MouvementStock = require('../models/MouvementStock');
const Reparation = require('../models/Reparation');
const Stock = require('../models/Stock');
const User = require('../models/User');
const Boutique = require('../models/Boutique');
const GardienVu = require('../models/GardienVu');
const { getTenant } = require('../config/tenantContext');
const { AppError, jourBounds } = require('../utils/appError');

// ============================================================
// ✅ GARDIEN ANTI-FRAUDE
// ------------------------------------------------------------
// Repère ce qui sort de l'habitude, sans IA externe (gratuit, illimité, rien ne sort) :
//   - ventes sous le prix d'achat ;
//   - remises : une vente très remisée, ou un employé qui remise beaucoup plus
//     que d'habitude ou que le reste de l'équipe ;
//   - annulations et avoirs en série (même comparaison) ;
//   - écarts de caisse (manquants, répétés), excédents, caisses rouvertes, grosses sorties d'espèces ;
//   - sorties de stock sans vente ni réparation (retrait manuel, ajustement, manquant d'inventaire) ;
//   - prix d'une réparation baissé après coup.
// Les actions du propriétaire ne sont jamais signalées (c'est lui que le gardien protège).
// Un administrateur qui n'est pas propriétaire ne voit pas les alertes des administrateurs.
// Rien n'est stocké : les alertes sont recalculées ; seule la mention « vérifié » est gardée (GardienVu).
// ============================================================
const SEUILS = {
  joursDefaut: 30,
  joursHabitude: 90,        // période de comparaison : les 90 jours avant la période
  facteur: 2,               // « anormal » = au moins 2 fois l'habitude ou l'équipe
  perteSousCout: 1,         // DT de perte minimum sur une vente sous le coût
  remiseVentePct: 30,       // une vente remisée d'au moins 30 %…
  remiseVenteMin: 20,       // …et d'au moins 20 DT
  remiseEmployeMin: 50,     // DT de remises sur la période avant de comparer un employé
  remiseEmployeTaux: 3,     // % minimum pour signaler un employé
  annulationsMin: 3,
  avoirsMin: 3,
  ecartManquant: 5,         // DT
  ecartExcedent: 20,        // DT
  sortieCaisse: 100,        // DT : sortie d'espèces « autre »
  sortieStockValeur: 20,    // DT
  sortieStockQte: 3,
  baissePrixPct: 20,
  baissePrixMin: 10,        // DT
};
const GRAVITES = { haute: 3, moyenne: 2, faible: 1 };
const TYPES_VENTE = ['FACTURE', 'TICKET'];
const TYPES_ANNULABLES = ['FACTURE', 'TICKET', 'BL', 'AVOIR', 'FACTURE_TICKETS'];
const SORTIES_STOCK = ['RETRAIT_MANUEL', 'AJUSTEMENT', 'INVENTAIRE'];

const r3 = (n) => Math.round((Number(n) || 0) * 1000) / 1000;
const pct = (a, b) => (b > 0 ? (a / b) * 100 : 0);
const fmt = (n) => `${r3(n).toLocaleString('fr-FR', { maximumFractionDigits: 3 })} DT`;
const fmtPct = (n) => `${(Math.round(n * 10) / 10).toLocaleString('fr-FR')} %`;
const idStr = (v) => (v && typeof v === 'object' && v._id ? String(v._id) : v ? String(v) : '');
const jourISO = (d) => {
  const x = new Date(d);
  return `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, '0')}-${String(x.getDate()).padStart(2, '0')}`;
};

/** Période demandée (du / au : AAAA-MM-JJ) ; par défaut les 30 derniers jours. */
const lirePeriode = ({ du, au } = {}) => {
  const fin = au ? jourBounds(au)[1] : jourBounds(jourISO(new Date()))[1];
  let debut;
  if (du) debut = jourBounds(du)[0];
  else { debut = new Date(fin); debut.setDate(debut.getDate() - (SEUILS.joursDefaut - 1)); debut.setHours(0, 0, 0, 0); }
  if (isNaN(debut) || isNaN(fin) || debut > fin) throw new AppError('Période invalide');
  if ((fin - debut) / 86400000 > 370) throw new AppError('Période trop longue (un an au plus)');
  const habDebut = new Date(debut);
  habDebut.setDate(habDebut.getDate() - SEUILS.joursHabitude);
  return { debut, fin, habDebut, habFin: new Date(debut.getTime() - 1) };
};

/** Remise d'une vente : prix catalogue saisis − net (remises de ligne + remise globale), base du document. */
const remiseDe = (d) => {
  const brut = (d.lignes || []).reduce((s, l) => s + (Number(l.prixUnitaire) || 0) * (Number(l.quantite) || 0), 0);
  const net = (Number(d.totalAvantRemise) || 0) - (Number(d.remiseGlobaleMontant) || 0);
  return { brut: r3(brut), remise: r3(Math.max(0, brut - net)) };
};

/** Statistiques par employé (ventes, remises, annulations, avoirs) sur une période. */
const statsEmployes = async (debut, fin) => {
  const [ventes, annules, avoirs] = await Promise.all([
    DocumentVente.find({ type: { $in: TYPES_VENTE }, statut: 'valide', isDeleted: false, date: { $gte: debut, $lte: fin } })
      .select('createdBy lignes.prixUnitaire lignes.quantite totalAvantRemise remiseGlobaleMontant').lean(),
    DocumentVente.find({ type: { $in: TYPES_ANNULABLES }, statut: 'annule', isDeleted: false, annuleLe: { $gte: debut, $lte: fin } })
      .select('annulePar').lean(),
    DocumentVente.find({ type: 'AVOIR', statut: 'valide', isDeleted: false, date: { $gte: debut, $lte: fin } })
      .select('createdBy').lean(),
  ]);
  const par = new Map();
  const de = (u) => {
    const k = idStr(u);
    if (!par.has(k)) par.set(k, { ventes: 0, brut: 0, remise: 0, annulations: 0, avoirs: 0 });
    return par.get(k);
  };
  for (const v of ventes) { const s = de(v.createdBy); const r = remiseDe(v); s.ventes += 1; s.brut += r.brut; s.remise += r.remise; }
  for (const a of annules) if (a.annulePar) de(a.annulePar).annulations += 1;
  for (const a of avoirs) de(a.createdBy).avoirs += 1;
  return par;
};

/** Le reste de l'équipe (tous sauf cet employé et le propriétaire), additionné. */
const equipeSans = (par, uid, exclus) => {
  const t = { ventes: 0, brut: 0, remise: 0, annulations: 0, avoirs: 0, nb: 0 };
  for (const [k, s] of par) {
    if (k === uid || !s.ventes || exclus.has(k)) continue;
    t.ventes += s.ventes; t.brut += s.brut; t.remise += s.remise; t.annulations += s.annulations; t.avoirs += s.avoirs; t.nb += 1;
  }
  return t;
};

/**
 * Comparaison d'un taux à ses références (équipe, habitude de l'employé).
 * @returns {null | { refs: string[], facteurMax: number }} null = rien d'anormal
 */
const comparer = (taux, refEquipe, refHabitude) => {
  const refs = [];
  let facteurMax = 0;
  for (const [nom, ref] of [['équipe', refEquipe], ['habitude', refHabitude]]) {
    if (ref == null) continue;
    const f = ref > 0 ? taux / ref : Infinity;
    if (f >= SEUILS.facteur) { refs.push(nom); facteurMax = Math.max(facteurMax, f); }
  }
  return refs.length ? { refs, facteurMax } : null;
};

// ------------------------------------------------------------
// Règles
// ------------------------------------------------------------
const regleVentes = async (P, ajouter) => {
  const ventes = await DocumentVente.find({ type: { $in: TYPES_VENTE }, statut: 'valide', isDeleted: false, date: { $gte: P.debut, $lte: P.fin } })
    .select('type numero date boutique createdBy clientSnapshot.nom prixSaisis lignes totalAvantRemise remiseGlobaleMontant totalTTC')
    .lean();
  for (const v of ventes) {
    const lien = { type: 'vente', id: String(v._id), numero: v.numero || '', path: `/ventes?type=${v.type}&doc=${v._id}` };
    // Sous le prix d'achat (coût HT figé à la sortie)
    const pertes = [];
    for (const l of v.lignes || []) {
      const q = Number(l.quantite) || 0;
      const cout = Number(l.coutUnitaire) || 0;
      if (l.type !== 'article' || q <= 0 || cout <= 0) continue;
      const pu = (Number(l.montantHT) || 0) / q;
      const perte = r3((cout - pu) * q);
      if (perte >= SEUILS.perteSousCout) pertes.push({ l, pu, cout, perte });
    }
    if (pertes.length) {
      const total = r3(pertes.reduce((s, p) => s + p.perte, 0));
      const decision = pertes.every((p) => p.l.promotion || p.l.tarifGros);
      ajouter({
        cle: `sous-cout:${v._id}`, regle: 'sous_cout',
        gravite: decision ? 'faible' : total >= 50 ? 'haute' : 'moyenne',
        titre: `Vendu sous le prix d'achat : ${fmt(total)} de perte`,
        detail: pertes.slice(0, 3).map((p) => `${p.l.designation} : vendu ${fmt(p.pu)} HT, coût ${fmt(p.cout)} HT${p.l.promotion ? ' (promotion)' : p.l.tarifGros ? ' (prix de gros)' : ''}`).join(' · ')
          + (pertes.length > 3 ? ` · +${pertes.length - 3} autre(s)` : ''),
        employe: v.createdBy, date: v.date, montant: total, boutique: v.boutique, lien,
      });
    }
    // Une vente très remisée
    const { brut, remise } = remiseDe(v);
    const taux = pct(remise, brut);
    if (remise >= SEUILS.remiseVenteMin && taux >= SEUILS.remiseVentePct) {
      ajouter({
        cle: `remise-vente:${v._id}`, regle: 'remise_vente', gravite: taux >= 50 ? 'moyenne' : 'faible',
        titre: `Remise de ${fmtPct(taux)} sur une vente (${fmt(remise)})`,
        detail: `${v.numero || 'Vente'}${v.clientSnapshot?.nom ? ` — ${v.clientSnapshot.nom}` : ''} : ${fmt(brut)} au prix saisi, ${fmt(brut - remise)} encaissés.`,
        employe: v.createdBy, date: v.date, montant: remise, boutique: v.boutique, lien,
      });
    }
  }
};

const regleEmployes = async (P, ajouter) => {
  const [periode, habitude] = await Promise.all([statsEmployes(P.debut, P.fin), statsEmployes(P.habDebut, P.habFin)]);
  const mois = jourISO(P.fin).slice(0, 7);
  for (const [uid, s] of periode) {
    if (!uid || P.exclus.has(uid)) continue;
    const eq = equipeSans(periode, uid, P.exclus);
    const hab = habitude.get(uid);
    // Remises
    const taux = pct(s.remise, s.brut);
    if (s.remise >= SEUILS.remiseEmployeMin && taux >= SEUILS.remiseEmployeTaux) {
      const tEq = eq.brut > 0 ? pct(eq.remise, eq.brut) : null;
      const tHab = hab?.brut > 0 ? pct(hab.remise, hab.brut) : null;
      const c = comparer(taux, tEq, tHab);
      if (c) {
        ajouter({
          cle: `remise-employe:${uid}:${mois}`, regle: 'remise_employe',
          gravite: c.facteurMax >= 3 && s.remise >= 200 ? 'haute' : 'moyenne',
          titre: `Remises élevées : ${fmtPct(taux)} de ses ventes (${fmt(s.remise)})`,
          detail: [
            `${s.ventes} vente(s), ${fmt(s.remise)} de remises`,
            tEq != null ? `reste de l'équipe : ${fmtPct(tEq)}` : null,
            tHab != null ? `son habitude (90 jours avant) : ${fmtPct(tHab)}` : null,
          ].filter(Boolean).join(' · '),
          employe: uid, date: P.fin, montant: r3(s.remise), lien: { type: 'ventes', path: '/ventes' },
        });
      }
    }
    // Annulations et avoirs : nombre pour 100 ventes
    for (const [cleR, champ, min, titre] of [
      ['annulations_employe', 'annulations', SEUILS.annulationsMin, 'Annulations en série'],
      ['avoirs_employe', 'avoirs', SEUILS.avoirsMin, 'Avoirs / retours en série'],
    ]) {
      const n = s[champ];
      if (n < min) continue;
      const base = Math.max(1, s.ventes);
      const t = (n / base) * 100;
      const tEq = eq.ventes > 0 ? (eq[champ] / eq.ventes) * 100 : null;
      const tHab = hab?.ventes > 0 ? (hab[champ] / hab.ventes) * 100 : null;
      const c = tEq == null && tHab == null ? (n >= min * 2 ? { facteurMax: 2 } : null) : comparer(t, tEq, tHab);
      if (!c) continue;
      ajouter({
        cle: `${cleR}:${uid}:${mois}`, regle: cleR, gravite: c.facteurMax >= 3 || n >= min * 3 ? 'haute' : 'moyenne',
        titre: `${titre} : ${n} pour ${s.ventes} vente(s)`,
        detail: [
          `${Math.round(t)} pour 100 ventes`,
          tEq != null ? `reste de l'équipe : ${Math.round(tEq)} pour 100` : null,
          tHab != null ? `son habitude : ${Math.round(tHab)} pour 100` : null,
        ].filter(Boolean).join(' · '),
        employe: uid, date: P.fin, montant: null, lien: { type: 'ventes', path: champ === 'avoirs' ? '/ventes?type=AVOIR' : '/ventes' },
      });
    }
  }
};

const regleCaisse = async (P, ajouter) => {
  const [sessions, rouvertes, sorties] = await Promise.all([
    SessionCaisse.find({ statut: 'fermee', fermeLe: { $gte: P.debut, $lte: P.fin }, ecart: { $ne: null } })
      .select('numero boutique fermeLe fermePar ouvertPar ecart observationFermeture').lean(),
    SessionCaisse.find({ 'rouvertures.date': { $gte: P.debut, $lte: P.fin } }).select('numero boutique rouvertures ouvertureLe').lean(),
    MouvementCaisse.find({ type: 'SORTIE', statut: 'valide', categorie: 'autre', montant: { $gte: SEUILS.sortieCaisse }, createdAt: { $gte: P.debut, $lte: P.fin } })
      .select('montant motif createdBy createdAt boutique').lean(),
  ]);
  const manquantsPar = new Map();
  for (const s of sessions) {
    if (s.ecart <= -SEUILS.ecartManquant) {
      const k = idStr(s.fermePar || s.ouvertPar);
      manquantsPar.set(k, (manquantsPar.get(k) || 0) + 1);
    }
  }
  for (const s of sessions) {
    const qui = s.fermePar || s.ouvertPar;
    const lien = { type: 'caisse', id: String(s._id), numero: s.numero || '', path: '/fin-de-journee' };
    if (s.ecart <= -SEUILS.ecartManquant) {
      const repete = (manquantsPar.get(idStr(qui)) || 0) >= 2;
      ajouter({
        cle: `caisse-manquant:${s._id}`, regle: 'caisse_manquant',
        gravite: repete || -s.ecart >= 50 ? 'haute' : 'moyenne',
        titre: `Manquant de caisse : ${fmt(-s.ecart)}`,
        detail: `Caisse ${s.numero || ''} fermée le ${new Date(s.fermeLe).toLocaleDateString('fr-FR')}`
          + (repete ? ` · ${manquantsPar.get(idStr(qui))} manquants sur la période pour la même personne` : '')
          + (s.observationFermeture ? ` · « ${s.observationFermeture} »` : ''),
        employe: qui, date: s.fermeLe, montant: r3(-s.ecart), boutique: s.boutique, lien,
      });
    } else if (s.ecart >= SEUILS.ecartExcedent) {
      ajouter({
        cle: `caisse-excedent:${s._id}`, regle: 'caisse_excedent', gravite: 'faible',
        titre: `Excédent de caisse : ${fmt(s.ecart)}`,
        detail: 'Plus d\'espèces que prévu : une vente ou un acompte peut-être non enregistré.',
        employe: qui, date: s.fermeLe, montant: r3(s.ecart), boutique: s.boutique, lien,
      });
    }
  }
  for (const s of rouvertes) {
    for (const r of s.rouvertures || []) {
      if (!(r.date >= P.debut && r.date <= P.fin)) continue;
      ajouter({
        cle: `caisse-rouverte:${s._id}:${new Date(r.date).getTime()}`, regle: 'caisse_rouverte', gravite: 'faible',
        titre: 'Caisse rouverte après fermeture',
        detail: `Caisse ${s.numero || ''}${r.motif ? ` · motif : « ${r.motif} »` : ' · sans motif'}`,
        employe: r.par, date: r.date, montant: null, boutique: s.boutique, lien: { type: 'caisse', path: '/fin-de-journee' },
      });
    }
  }
  for (const m of sorties) {
    ajouter({
      cle: `caisse-sortie:${m._id}`, regle: 'caisse_sortie', gravite: 'faible',
      titre: `Sortie d'espèces : ${fmt(m.montant)}`,
      detail: `Motif : « ${m.motif} » (ni dépense ni remise en banque)`,
      employe: m.createdBy, date: m.createdAt, montant: r3(m.montant), boutique: m.boutique, lien: { type: 'caisse', path: '/fin-de-journee' },
    });
  }
};

const regleStock = async (P, ajouter) => {
  const mvts = await MouvementStock.find({ type: { $in: SORTIES_STOCK }, createdAt: { $gte: P.debut, $lte: P.fin }, $expr: { $lt: ['$quantiteApres', '$quantiteAvant'] } })
    .select('stock type quantiteAvant quantiteApres coutUnitaire motif createdBy createdAt sourceId boutique')
    .populate({ path: 'stock', select: 'designation code cmp typeArticle marque modele qualite', populate: [{ path: 'typeArticle', select: 'nom' }, { path: 'marque', select: 'nom' }, { path: 'modele', select: 'nom' }, { path: 'qualite', select: 'nom' }] })
    .lean();
  const ligne = (m) => {
    const qte = m.quantiteAvant - m.quantiteApres;
    const cout = Number(m.coutUnitaire) || Number(m.stock?.cmp) || 0;
    return { qte, valeur: r3(qte * cout), nom: m.stock ? Stock.nomDe(m.stock) : 'Article supprimé' };
  };
  // Inventaire : une alerte par inventaire (manquants additionnés)
  const inventaires = new Map();
  for (const m of mvts) {
    const l = ligne(m);
    if (m.type === 'INVENTAIRE') {
      const k = idStr(m.sourceId) || `${idStr(m.createdBy)}:${jourISO(m.createdAt)}`;
      if (!inventaires.has(k)) inventaires.set(k, { m, lignes: [] });
      inventaires.get(k).lignes.push(l);
      continue;
    }
    if (l.valeur < SEUILS.sortieStockValeur && l.qte < SEUILS.sortieStockQte) continue;
    ajouter({
      cle: `stock-sortie:${m._id}`, regle: 'stock_sortie', gravite: l.valeur >= 100 ? 'moyenne' : 'faible',
      titre: `Sortie de stock sans vente ni réparation : ${l.qte} × ${l.nom}`,
      detail: `${m.type === 'AJUSTEMENT' ? 'Ajustement' : 'Retrait manuel'}${l.valeur ? ` · valeur ${fmt(l.valeur)}` : ''}${m.motif ? ` · motif : « ${m.motif} »` : ' · sans motif'}`,
      employe: m.createdBy, date: m.createdAt, montant: l.valeur || null, boutique: m.boutique, lien: { type: 'stock', path: '/stock' },
    });
  }
  for (const [k, { m, lignes }] of inventaires) {
    const valeur = r3(lignes.reduce((s, l) => s + l.valeur, 0));
    const qte = lignes.reduce((s, l) => s + l.qte, 0);
    if (valeur < SEUILS.sortieStockValeur && qte < SEUILS.sortieStockQte) continue;
    const top = [...lignes].sort((a, b) => b.valeur - a.valeur).slice(0, 3);
    ajouter({
      cle: `stock-inventaire:${k}`, regle: 'stock_inventaire', gravite: valeur >= 100 ? 'moyenne' : 'faible',
      titre: `Manquants à l'inventaire : ${qte} article(s)${valeur ? `, ${fmt(valeur)}` : ''}`,
      detail: top.map((l) => `${l.qte} × ${l.nom}`).join(' · ') + (lignes.length > 3 ? ` · +${lignes.length - 3} autre(s)` : ''),
      employe: m.createdBy, date: m.createdAt, montant: valeur || null, boutique: m.boutique, lien: { type: 'stock', path: '/stock' },
    });
  }
};

const regleReparations = async (P, ajouter) => {
  const reps = await Reparation.find({
    isDeleted: { $ne: true },
    modifications: { $elemMatch: { field: 'prix', modifiedAt: { $gte: P.debut, $lte: P.fin } } },
  }).select('numero boutique modifications acompte').lean();
  for (const r of reps) {
    for (const m of r.modifications || []) {
      if (m.field !== 'prix' || !(m.modifiedAt >= P.debut && m.modifiedAt <= P.fin)) continue;
      const avant = Number(m.oldValue) || 0;
      const apres = Number(m.newValue) || 0;
      const baisse = avant - apres;
      if (avant <= 0 || baisse < SEUILS.baissePrixMin || pct(baisse, avant) < SEUILS.baissePrixPct) continue;
      ajouter({
        cle: `prix-baisse:${r._id}:${m._id || new Date(m.modifiedAt).getTime()}`, regle: 'prix_baisse',
        gravite: apres === 0 || pct(baisse, avant) >= 50 ? 'haute' : 'moyenne',
        titre: `Prix d'une réparation baissé : ${fmt(avant)} → ${fmt(apres)}`,
        detail: `Dossier ${r.numero || ''} · −${fmtPct(pct(baisse, avant))}${Number(r.acompte) > 0 ? ` · acompte versé : ${fmt(r.acompte)}` : ''}`,
        employe: m.modifiedBy, date: m.modifiedAt, montant: r3(baisse), boutique: r.boutique,
        lien: { type: 'reparation', id: String(r._id), numero: r.numero || '', path: `/reparations/${r._id}` },
      });
    }
  }
};

// ------------------------------------------------------------
// Analyse complète
// ------------------------------------------------------------
const LIBELLES_REGLES = {
  sous_cout: "Ventes sous le prix d'achat",
  remise_vente: 'Ventes très remisées',
  remise_employe: 'Remises élevées (employé)',
  annulations_employe: 'Annulations en série',
  avoirs_employe: 'Avoirs / retours en série',
  caisse_manquant: 'Manquants de caisse',
  caisse_excedent: 'Excédents de caisse',
  caisse_rouverte: 'Caisses rouvertes',
  caisse_sortie: "Sorties d'espèces",
  stock_sortie: 'Sorties de stock manuelles',
  stock_inventaire: "Manquants d'inventaire",
  prix_baisse: 'Prix de réparation baissés',
};

/**
 * @param {{ du?, au?, inclureVues?: boolean }} q
 * @param {{ _id|id, role, isOwner }} viewer administrateur qui consulte
 */
const analyser = async (q = {}, viewer = {}) => {
  const ctx = getTenant() || {};
  const P = lirePeriode(q);
  const users = await User.find({ organisation: ctx.organisation }).select('firstName lastName username role isOwner').lean();
  const parUser = new Map(users.map((u) => [String(u._id), u]));
  const proprio = viewer.isOwner === true || viewer.role === 'SUPER_ADMIN';
  // Remises du propriétaire = décisions, pas une habitude d'équipe : hors comparaisons
  P.exclus = new Set(users.filter((u) => u.isOwner).map((u) => String(u._id)));
  const moi = String(viewer._id || viewer.id || '');

  const brutes = [];
  const ajouter = (a) => brutes.push(a);
  await Promise.all([regleVentes(P, ajouter), regleEmployes(P, ajouter), regleCaisse(P, ajouter), regleStock(P, ajouter), regleReparations(P, ajouter)]);

  const boutiques = new Map((await Boutique.find({ organisation: ctx.organisation }).select('nom').lean()).map((b) => [String(b._id), b.nom]));
  const alertes = brutes.filter((a) => {
    const u = parUser.get(idStr(a.employe));
    if (u?.isOwner) return false;                                         // le propriétaire n'est jamais signalé
    if (!proprio && (u?.role === 'ADMIN' || idStr(a.employe) === moi)) return false; // un admin ne voit ni les admins ni lui-même
    return true;
  });
  const vus = alertes.length
    ? await GardienVu.find({ cle: { $in: alertes.map((a) => a.cle) } }).populate('vuPar', 'firstName lastName username').lean()
    : [];
  const vuPar = new Map(vus.map((v) => [v.cle, v]));
  const nomU = (u) => (u ? `${u.firstName || ''} ${u.lastName || ''}`.trim() || u.username || '' : '');

  const liste = alertes.map((a) => {
    const u = parUser.get(idStr(a.employe));
    const v = vuPar.get(a.cle);
    return {
      ...a,
      regleLibelle: LIBELLES_REGLES[a.regle] || a.regle,
      employe: a.employe ? { _id: idStr(a.employe), nom: nomU(u) || 'Utilisateur supprimé' } : null,
      boutique: a.boutique ? { _id: idStr(a.boutique), nom: boutiques.get(idStr(a.boutique)) || '' } : null,
      vu: v ? { par: nomU(v.vuPar), le: v.vuLe, note: v.note } : null,
    };
  }).sort((a, b) => (!!a.vu - !!b.vu) || (GRAVITES[b.gravite] - GRAVITES[a.gravite]) || (new Date(b.date) - new Date(a.date)));

  const aVoir = liste.filter((a) => !a.vu);
  const parEmploye = new Map();
  for (const a of aVoir) {
    if (!a.employe) continue;
    const e = parEmploye.get(a.employe._id) || { employe: a.employe, nb: 0, haute: 0, score: 0 };
    e.nb += 1; if (a.gravite === 'haute') e.haute += 1; e.score += GRAVITES[a.gravite];
    parEmploye.set(a.employe._id, e);
  }
  return {
    periode: { du: jourISO(P.debut), au: jourISO(P.fin) },
    resume: {
      total: liste.length,
      aVoir: aVoir.length,
      haute: aVoir.filter((a) => a.gravite === 'haute').length,
      moyenne: aVoir.filter((a) => a.gravite === 'moyenne').length,
      faible: aVoir.filter((a) => a.gravite === 'faible').length,
      parEmploye: [...parEmploye.values()].sort((a, b) => b.score - a.score),
    },
    alertes: q.inclureVues === false ? aVoir : liste,
    seuils: SEUILS,
  };
};

/** Marque une alerte « vérifiée » (avec une note facultative), ou la remet à voir. */
const marquerVu = async ({ cle, vu = true, note = '' }, userId) => {
  const c = String(cle || '').trim();
  if (!c || c.length > 200 || !/^[a-z_-]+:[\w:.-]+$/i.test(c)) throw new AppError('Alerte invalide');
  if (!vu) { await GardienVu.deleteOne({ cle: c }); return { cle: c, vu: false }; }
  await GardienVu.findOneAndUpdate(
    { cle: c },
    { $set: { vuPar: new mongoose.Types.ObjectId(String(userId)), vuLe: new Date(), note: String(note || '').trim().slice(0, 500) } },
    { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true },
  );
  return { cle: c, vu: true };
};

module.exports = { analyser, marquerVu, SEUILS, LIBELLES_REGLES, remiseDe };
