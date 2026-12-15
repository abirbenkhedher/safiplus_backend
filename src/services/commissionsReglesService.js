const Boutique = require('../models/Boutique');
const Commission = require('../models/Commission');
const RegleCommission = require('../models/RegleCommission');
const DocumentVente = require('../models/DocumentVente');
const Reparation = require('../models/Reparation');
const Stock = require('../models/Stock');
const Categorie = require('../models/Categorie');
const NoeudCatalogue = require('../models/NoeudCatalogue');
const ContratReparateur = require('../models/ContratReparateur');
const Depense = require('../models/Depense');
const money = require('../utils/money');
const { periodeKey } = require('../utils/appError');
const { getParametres, isMoisCloture } = require('./atelierService');
const { coutReference } = require('./valorisationService');
const { filtreRealise } = require('./reparationsRealisees');
const cs = require('./commissionService');

// ============================================================
// ✅ RÈGLES DE COMMISSION COMMUNES ATELIER & COMMERCE — calcul mensuel
// (cahier « primes et commissions », lots 3-4). Le moteur historique (commissionService)
// garde les règles Atelier « classiques » ; celui-ci calcule toutes les autres :
// activité Commerce ou mixte, bénéficiaires désignés / équipe / caissiers, CA ou marge brute
// (réalisés ou clôturés, HT / TTC), montants fixes (article, vente, intervention ; opérations
// réalisées ou réglées), prime fixe mensuelle, bénéfice net (lot 4).
//
// Une commission par (boutique, mois, règle, bénéficiaire) : cleBase G:<boutique>:<AAAA-MM>:<règle>:<user>.
// Réconciliation par DIFFÉRENCE : cible du mois − commissions déjà validées = ligne « calculée ».
// Une vente modifiée (retour, avoir, règlement annulé) après validation donne donc une
// régularisation dans le mois de référence, jamais un double calcul.
// ============================================================
const sid = (v) => (v ? String(v._id || v) : null);
const norm = (s) => String(s || '').trim().toLowerCase();
const { debutMois, finMois } = cs;

const CLOTURE = new Set(['ca_cloture', 'marge_brute_cloture', 'benefice_net']);
/** La règle compte-t-elle les opérations clôturées (réglées) ou réalisées ? */
const surCloture = (r) => {
  if (['fixe_unite', 'fixe_vente', 'forfait_intervention'].includes(r.typeCalcul)) return (r.operations || 'reglees') === 'reglees';
  return CLOTURE.has(r.base);
};
const activitesDe = (r) => (r.activites && r.activites.length ? r.activites : ['ATELIER']);
const debutJour = (d) => {
  const x = new Date(d);
  if (!x.getUTCHours() && !x.getUTCMinutes() && !x.getUTCSeconds() && !x.getUTCMilliseconds()) x.setHours(0, 0, 0, 0);
  return x;
};
// Désactiver une règle ferme sa période (validTo) : ses mois passés restent calculables
const valideLe = (r, date) => debutJour(r.validFrom) <= date && (!r.validTo || new Date(r.validTo) >= date);
// Règle en vigueur à un moment du mois (prime fixe, bénéfice mensuel)
const valideMois = (r, from, to) => debutJour(r.validFrom) <= to && (!r.validTo || new Date(r.validTo) >= from);
const granularite = (r) => (r.typeCalcul === 'fixe_vente' ? 'doc' : 'ligne');

// ------------------------------------------------------------
// Opérations du mois (lignes) : ventes du Commerce, réparations de l'Atelier
// ------------------------------------------------------------
const lignesCommerce = async (boutique, from, to, cloture, refs) => {
  const champ = cloture ? 'regleLe' : 'date';
  const docs = await DocumentVente.find({
    boutique, type: { $in: ['FACTURE', 'TICKET', 'AVOIR'] }, statut: 'valide', isDeleted: false, [champ]: { $gte: from, $lte: to },
  }).select('type numero date regleLe commercial createdBy lignes factureOrigine netAPayer').lean();
  // Vente entièrement annulée par avoirs : l'avoir qui la solde retire « une vente »
  const origines = [...new Set(docs.filter((d) => d.type === 'AVOIR' && d.factureOrigine).map((d) => sid(d.factureOrigine)))];
  const facs = origines.length ? await DocumentVente.find({ _id: { $in: origines } }).select('netAPayer montantAvoirs').lean() : [];
  const annulees = new Set(facs.filter((f) => money.toM(f.montantAvoirs) >= money.toM(f.netAPayer)).map((f) => sid(f._id)));
  const dernierAvoir = new Map();
  if (annulees.size) {
    const avs = await DocumentVente.find({ factureOrigine: { $in: [...annulees] }, type: 'AVOIR', statut: 'valide' }).select('factureOrigine date').sort({ date: -1 }).lean();
    for (const a of avs) if (!dernierAvoir.has(sid(a.factureOrigine))) dernierAvoir.set(sid(a.factureOrigine), sid(a._id));
  }
  const out = [];
  for (const d of docs) {
    const s = d.type === 'AVOIR' ? -1 : 1;
    const commercial = sid(d.commercial || d.createdBy);
    const caissier = sid(d.createdBy);
    // « une vente » par document (la règle par vente ne le compte qu'une fois)
    const ventes = d.type === 'AVOIR' ? (dernierAvoir.get(sid(d.factureOrigine)) === sid(d._id) ? -1 : 0) : 1;
    for (const l of d.lignes || []) {
      if (l.type === 'reparation') continue; // les réparations facturées sont comptées par l'Atelier
      const stock = l.stock ? await refs.stock(l.stock) : null;
      const cout = l.type === 'article' && !(d.type === 'AVOIR' && !l.retourStock) && l.coutUnitaire !== null && l.coutUnitaire !== undefined
        ? Math.round(money.toM(l.coutUnitaire) * Number(l.quantite)) : 0;
      out.push({
        activite: 'COMMERCE', op: sid(d._id), ligne: `${sid(d._id)}:${sid(l._id)}`, numero: d.numero, date: d[champ],
        article: sid(l.stock), chaine: stock?.catalogue ? refs.chaine(stock.catalogue) : new Set(),
        htM: s * money.toM(l.montantHT), ttcM: s * money.toM(l.montantTTC), coutM: s * cout,
        quantite: s * (Number(l.quantite) || 0), ventes, interventions: 0,
        personnes: { auteur: [{ u: commercial, part: 100 }], caissier: [{ u: caissier, part: 100 }] },
      });
    }
  }
  return out;
};

const lignesAtelier = async (boutique, from, to, cloture, refs, params) => {
  const filtre = cloture ? { dateCloture: { $gte: from, $lte: to } } : await filtreRealise(from, to);
  const reps = await Reparation.find({ boutique, isDeleted: { $ne: true }, ...filtre })
    .select('numero categorie prix diagnosticImprevus piecesStock repartitionCommission reparateur reparateurSAV isSAV panneType dateCloture dateLivraison dateFinReelle dateReception createdAt')
    .lean();
  const depDossierM = new Map();
  if (reps.length) {
    const dd = await Depense.find({ reparation: { $in: reps.map((r) => r._id) }, statut: { $ne: 'annulee' }, isDeleted: { $ne: true }, 'perte.date': null })
      .select('reparation montant').lean();
    for (const d of dd) depDossierM.set(sid(d.reparation), (depDossierM.get(sid(d.reparation)) || 0) + money.toM(d.montant));
  }
  const out = [];
  for (const rep of reps) {
    if (rep.isSAV && !params.commissionSurSAV) continue;
    const ttcM = money.toM(cs.ttcDe(params, cs.prixTotalReparation(rep)));
    const htM = money.toM(params.prixTTC !== false ? money.ht(money.fromM(ttcM), params.tauxTVA) : cs.prixTotalReparation(rep));
    let coutM = 0; let pieces = 0;
    for (const p of (rep.piecesStock || []).filter((x) => x.statut === 'consomme')) {
      const st = await refs.stock(p.stock);
      coutM += money.toM(p.coutTotal ?? money.mul(st ? coutReference(st).cout : 0, p.quantite));
      pieces += Number(p.quantite) || 0;
    }
    const date = cloture ? rep.dateCloture : (rep.dateLivraison || rep.dateCloture || rep.dateFinReelle || rep.dateReception || rep.createdAt);
    out.push({
      activite: 'ATELIER', op: sid(rep._id), ligne: sid(rep._id), numero: rep.numero, date: new Date(date),
      categorie: sid(rep.categorie), famille: refs.familleDe(rep.categorie), pannes: (rep.panneType || []).map(norm),
      htM, ttcM, coutM, depDossierM: depDossierM.get(sid(rep._id)) || 0,
      quantite: pieces, ventes: 0, interventions: 1,
      personnes: { auteur: cs.repartition(rep).map((x) => ({ u: x.reparateur, part: x.part })), caissier: [] },
    });
  }
  return out;
};

// ------------------------------------------------------------
// Périmètre et précision
// ------------------------------------------------------------
/** Précision de la règle pour cette ligne ; -1 = hors périmètre. */
const precision = (r, l, refs) => {
  if (!activitesDe(r).includes(l.activite)) return -1;
  let t;
  if (l.activite === 'COMMERCE') {
    const arts = new Set((r.articles || []).map(sid));
    const noeuds = (r.noeuds || []).map(sid);
    if (!arts.size && !noeuds.length) t = 0;
    else if (l.article && arts.has(l.article)) t = 4;
    else {
      const touches = noeuds.filter((n) => l.chaine.has(n));
      if (!touches.length) return -1;
      t = 1 + Math.max(...touches.map((n) => refs.niveau(n))) / 4; // plus le nœud est profond, plus c'est précis
    }
  } else {
    if (r.panne && !l.pannes.includes(norm(r.panne))) return -1;
    if (!cs.visePar(r, l.categorie, l.famille)) return -1;
    const c = cs.ciblesDe(r);
    t = r.panne || c.cats.size ? 2 : c.fams.size ? 1.5 : 0;
  }
  return t + (cs.beneficiairesDe(r).size ? 1 : 0) + (r.boutiqueCible ? 0.5 : 0);
};

/** Bénéficiaires d'une ligne pour une règle : [{ u, part }] ; « EQUIPE » = pot partagé ensuite. */
const personnesDe = (r, l, ctx) => {
  const attr = r.attribution || 'auteur';
  if (attr === 'designes') return (r.beneficiaires || []).map((u) => ({ u: sid(u), part: 100 }));
  if (attr === 'equipe') return [{ u: 'EQUIPE', part: 100 }];
  const liste = (l.personnes[attr] || []).filter((p) => p.u);
  const choisis = cs.beneficiairesDe(r);
  return liste.filter((p) => (!choisis.size || choisis.has(p.u))
    // salaire fixe : pas de commission sur ses propres interventions (comme le moteur historique)
    && !(l.activite === 'ATELIER' && cs.modeContrat(ctx, p.u, l.date) === 'salaire'));
};

// ------------------------------------------------------------
// Calcul d'un mois pour une boutique
// ------------------------------------------------------------
const snapshot = (r) => ({
  typeCalcul: r.typeCalcul, base: r.base, taux: r.taux, montantFixe: r.montantFixe, paliers: [],
  version: r.version || 1, niveau: 'regle',
});

/** Répartit potM (millimes) selon des poids, au millime près (plus forts restes). */
const repartirM = (potM, poids) => {
  const tot = poids.reduce((s, p) => s + p, 0) || 1;
  const exacts = poids.map((p) => (potM * p) / tot);
  const parts = exacts.map((x) => Math.trunc(x));
  let reste = potM - parts.reduce((s, x) => s + x, 0);
  const sens = Math.sign(reste);
  exacts.map((x, i) => [Math.abs(x - Math.trunc(x)), i]).sort((a, b) => b[0] - a[0])
    .forEach(([, i]) => { if (reste !== 0) { parts[i] += sens; reste -= sens; } });
  return parts;
};

// ------------------------------------------------------------
// ✅ Bénéfice net avant commissions (lot 4) : Atelier (familles / catégories, dépenses imputées à
//    la famille — mêmes calculs que les règles « bénéfice » de l'atelier, en TTC) + Commerce
//    (marge brute HT du périmètre − charges affectées selon la règle). Clôturé : opérations
//    entièrement réglées ; leurs charges au prorata CA clôturé ÷ CA réalisé du périmètre.
//    Base = max(0, Atelier + Commerce). Charges communes comptées une seule fois : seule la
//    part « Commerce » de la répartition des charges communes entre dans le Commerce.
// ------------------------------------------------------------
const chargesCommerceM = async (boutique, from, to, caBoutiqueM) => {
  const ra = require('./resultatActivitesService');
  const dep = await ra.depensesAffectation('COMMERCE', from, to, boutique);
  let m = dep.reduce((t, x) => t + money.toM(x.total), 0);
  const [qp, co] = await Promise.all([ra.quotePart(from, to), ra.ventesCommerce(from, to)]);
  const caOrgM = money.toM(co.ca);
  if (qp.commerce && caOrgM > 0 && caBoutiqueM > 0) m += Math.round(money.toM(qp.commerce) * Math.min(1, caBoutiqueM / caOrgM));
  return m;
};

const groupesBenefice = async ({ boutique, from, to, actives, refs, ctx, lignesDe }) => {
  const regles = actives.filter((r) => RegleCommission.BASES_BENEFICE.includes(r.base) && r.typeCalcul === 'pourcentage' && valideMois(r, from, to));
  if (!regles.length) return [];
  const out = [];
  let chargesM = null;
  const fA = cs.buildCtxFactory();
  const donneesA = new Map();
  for (const r of regles) {
    const clo = r.base === 'benefice_net';
    const acts = activitesDe(r);
    const attr = r.attribution || 'auteur';
    const choisis = cs.beneficiairesDe(r);
    const cle = (u) => (attr === 'equipe' ? 'EQUIPE' : u);
    const parPers = new Map(); // u → { atelier: Map(famille → marge), commerce: { margeM, caM }, ops }
    const pers = (u) => { if (!parPers.has(u)) parPers.set(u, { fam: new Map(), margeM: 0, caM: 0, ops: new Set() }); return parPers.get(u); };
    const tous = attr === 'designes' ? (r.beneficiaires || []).map(sid) : null;
    const viseLigne = (u) => (attr === 'designes' || attr === 'equipe' || !choisis.size || choisis.has(u));
    const detail = { atelier: null, commerce: null };

    // --- Atelier
    let dA = null;
    if (acts.includes('ATELIER')) {
      const k = String(clo);
      if (!donneesA.has(k)) {
        const ctxA = await fA.getCtx(boutique);
        donneesA.set(k, { d: await cs.donneesBeneficeAtelier(fA, ctxA, boutique, from, to, r.base), ctxA });
      }
      const { d, ctxA } = donneesA.get(k);
      dA = d;
      for (const l of d.lignes) {
        if (!cs.visePar(r, l.rep.categorie, l.famille)) continue;
        const parts = attr === 'auteur'
          ? l.parts.filter((x) => viseLigne(sid(x.reparateur)) && cs.modeContrat(ctxA, x.reparateur, to) !== 'salaire').map((x) => ({ u: sid(x.reparateur), part: x.part }))
          : attr === 'caissier' ? [] : [{ u: null, part: 100 }];
        for (const x of parts) {
          for (const u of x.u ? [x.u] : (tous || ['EQUIPE'])) {
            const g = pers(cle(u));
            g.fam.set(l.famille, (g.fam.get(l.famille) || 0) + Math.round((l.margeM * x.part) / 100));
            g.ops.add(l.rep.numero || sid(l.rep._id));
          }
        }
      }
    }

    // --- Commerce
    let chargesScopeM = 0; let caScopeM = 0;
    if (acts.includes('COMMERCE')) {
      const rea = await lignesDe('COMMERCE', false);
      const lignes = clo ? await lignesDe('COMMERCE', true) : rea;
      const dansScope = (l) => precision(r, l, refs) >= 0;
      const caReaScope = rea.filter(dansScope).reduce((t, l) => t + l.htM, 0);
      caScopeM = lignes.filter(dansScope).reduce((t, l) => t + l.htM, 0);
      const methode = r.chargesCommerce || 'aucune';
      if (methode !== 'aucune') {
        const totCa = rea.reduce((t, l) => t + l.htM, 0);
        if (chargesM === null) chargesM = await chargesCommerceM(boutique, from, to, totCa);
        const totMarge = rea.reduce((t, l) => t + l.htM - l.coutM, 0);
        const margeReaScope = rea.filter(dansScope).reduce((t, l) => t + l.htM - l.coutM, 0);
        const part = methode === 'prorata_ca' ? (totCa > 0 ? Math.max(0, caReaScope) / totCa : 0)
          : (totMarge > 0 ? Math.max(0, margeReaScope) / totMarge : 0);
        chargesScopeM = Math.round(chargesM * Math.min(1, part));
        if (clo) chargesScopeM = Math.round(chargesScopeM * (caReaScope > 0 ? Math.min(1, Math.max(0, caScopeM) / caReaScope) : caScopeM > 0 ? 1 : 0));
      }
      for (const l of lignes) {
        if (!dansScope(l) || !valideLe(r, l.date)) continue;
        const qui = attr === 'auteur' ? l.personnes.auteur.map((x) => x.u) : attr === 'caissier' ? l.personnes.caissier.map((x) => x.u) : (tous || ['EQUIPE']);
        for (const u of qui.filter(Boolean).filter((x) => attr === 'designes' || attr === 'equipe' || viseLigne(x))) {
          const g = pers(cle(u));
          g.margeM += l.htM - l.coutM; g.caM += l.htM; g.ops.add(l.numero || l.op);
        }
      }
      detail.commerce = { methode, charges_perimetre: money.fromM(chargesScopeM), ca_perimetre: money.fromM(caScopeM),
        libelle: methode === 'aucune' ? 'Marge après charges directes (charges du Commerce non réparties : ce n\'est pas un bénéfice net complet)' : 'Bénéfice net du Commerce (charges réparties)' };
    }

    for (const [u, g] of parPers) {
      const a = dA ? cs.margeEtDepensesAtelier(dA, g.fam) : { margeM: 0, depM: 0 };
      // Charges du Commerce : au prorata du CA de la personne dans le périmètre (tout pour designes / équipe)
      const partCharges = attr === 'auteur' || attr === 'caissier' ? (caScopeM > 0 ? Math.max(0, g.caM) / caScopeM : 0) : 1;
      const chM = Math.round(chargesScopeM * Math.min(1, partCharges));
      const atelierB = a.margeM - a.depM;
      const commerceB = g.margeM - chM;
      const baseM = Math.max(0, atelierB + commerceB);
      out.push({
        r, u, baseM, qte: 0, ventes: 0, interventions: 0, ops: g.ops,
        parAct: { ATELIER: Math.max(0, atelierB), COMMERCE: Math.max(0, commerceB) },
        benefice: {
          clo, base: money.fromM(baseM),
          atelier: dA ? { marge_ttc: money.fromM(a.margeM), depenses: money.fromM(a.depM), benefice: money.fromM(atelierB) } : null,
          commerce: detail.commerce ? { ...detail.commerce, marge_ht: money.fromM(g.margeM), charges: money.fromM(chM), benefice: money.fromM(commerceB) } : null,
        },
      });
    }
  }
  return out;
};

const moisBoutique = async ({ boutique, mois, regles, refs, userId, alertes }) => {
  const from = debutMois(mois); const to = finMois(mois);
  const periode = periodeKey(from);
  const ctx = { contrats: refs.contrats };
  const params = await getParametres(boutique);
  const actives = regles.filter((r) => (!r.boutiqueCible || sid(r.boutiqueCible) === sid(boutique))
    && debutJour(r.validFrom) <= to && (!r.validTo || new Date(r.validTo) >= from));

  // Lignes (chargées une fois par nature : commerce / atelier × réalisé / clôturé)
  const cache = new Map();
  const lignesDe = async (act, clo) => {
    const k = `${act}:${clo}`;
    if (!cache.has(k)) {
      cache.set(k, act === 'COMMERCE' ? await lignesCommerce(boutique, from, to, clo, refs) : await lignesAtelier(boutique, from, to, clo, refs, params));
    }
    return cache.get(k);
  };

  // 1) Candidats (règle, ligne, personne)
  const cands = [];
  for (const r of actives) {
    if (r.typeCalcul === 'prime_fixe') continue;
    if (RegleCommission.BASES_BENEFICE.includes(r.base)) continue; // bénéfice net : calcul dédié (beneficeRegles)
    for (const act of activitesDe(r)) {
      for (const l of await lignesDe(act, surCloture(r))) {
        if (!valideLe(r, l.date)) continue;
        const p = precision(r, l, refs);
        if (p < 0) continue;
        for (const pers of personnesDe(r, l, ctx)) cands.push({ r, l, pers, p });
      }
    }
  }
  // 2) Concurrence (règles non cumulables) : par opération et par personne, la plus précise gagne
  const meilleur = new Map();
  const ordre = (a, b) => b.p - a.p || (b.r.priorite || 0) - (a.r.priorite || 0) || new Date(b.r.validFrom) - new Date(a.r.validFrom);
  for (const c of cands) {
    if (c.r.cumulable || c.pers.u === 'EQUIPE') continue;
    const k = `${granularite(c.r)}|${granularite(c.r) === 'doc' ? c.l.op : c.l.ligne}|${c.pers.u}`;
    const m = meilleur.get(k);
    if (!m || ordre(c, m) < 0) meilleur.set(k, c);
  }
  const retenus = cands.filter((c) => c.r.cumulable || c.pers.u === 'EQUIPE'
    || meilleur.get(`${granularite(c.r)}|${granularite(c.r) === 'doc' ? c.l.op : c.l.ligne}|${c.pers.u}`) === c);

  // 3) Agrégats par (règle, personne)
  const groupes = new Map();
  const vuDoc = new Set();
  for (const { r, l, pers } of retenus) {
    const k = `${sid(r._id)}|${pers.u}`;
    if (!groupes.has(k)) groupes.set(k, { r, u: pers.u, baseM: 0, qte: 0, ventes: 0, interventions: 0, parAct: { ATELIER: 0, COMMERCE: 0 }, ops: new Set() });
    const g = groupes.get(k);
    const f = pers.part / 100;
    let v = 0;
    if (r.typeCalcul === 'pourcentage') {
      const ca = (r.baseTaxe || 'TTC') === 'HT' ? l.htM : l.ttcM;
      v = ['ca', 'ca_cloture'].includes(r.base) ? ca : l.htM - l.coutM; // marge brute (HT)
      v = Math.round(v * f);
      g.baseM += v;
    } else if (r.typeCalcul === 'fixe_unite') {
      v = l.quantite * f; g.qte += v;
    } else if (r.typeCalcul === 'fixe_vente') {
      const kd = `${k}|${l.op}`;
      if (vuDoc.has(kd)) continue;
      vuDoc.add(kd);
      v = l.activite === 'COMMERCE' ? l.ventes * f : 0;
      g.ventes += v;
    } else if (r.typeCalcul === 'forfait_intervention') {
      v = l.interventions * f; g.interventions += v;
    }
    g.parAct[l.activite] += v;
    g.ops.add(l.numero || l.op);
  }
  // Prime fixe mensuelle : chaque bénéficiaire (ou l'équipe) — portée par la boutique de la règle
  for (const r of actives.filter((x) => x.typeCalcul === 'prime_fixe' && valideMois(x, from, to))) {
    if (sid(refs.boutiquePrime(r)) !== sid(boutique)) continue;
    const pers = r.attribution === 'equipe' ? ['EQUIPE'] : (r.beneficiaires || []).map(sid);
    for (const u of pers) groupes.set(`${sid(r._id)}|${u}`, { r, u, baseM: 0, qte: 0, ventes: 0, interventions: 0, parAct: { ATELIER: 0, COMMERCE: 0 }, ops: new Set(), prime: true });
  }

  // 4) Montants (millimes) ; équipe : pot partagé
  const souhaits = [];
  const montantM = (g) => {
    const r = g.r;
    if (r.typeCalcul === 'pourcentage') return Math.round((g.baseM * (Number(r.taux) || 0)) / 100);
    const n = r.typeCalcul === 'fixe_unite' ? g.qte : r.typeCalcul === 'fixe_vente' ? g.ventes : r.typeCalcul === 'forfait_intervention' ? g.interventions : 1;
    return Math.round(money.toM(r.montantFixe) * n);
  };
  const ajouter = (g, u, mM, extra = {}) => {
    const totAct = Math.abs(g.parAct.ATELIER) + Math.abs(g.parAct.COMMERCE);
    const partAtelier = totAct ? Math.abs(g.parAct.ATELIER) / totAct : (activitesDe(g.r).includes('ATELIER') && !activitesDe(g.r).includes('COMMERCE') ? 1 : activitesDe(g.r).includes('ATELIER') ? 0.5 : 0);
    const atelierM = Math.round(mM * partAtelier);
    souhaits.push({
      cleBase: `G:${sid(boutique)}:${periode}:${sid(g.r._id)}:${u}`, reparateur: u, rule: g.r, montantM: mM,
      baseMontant: money.fromM(g.baseM), quantite: g.qte || g.ventes || g.interventions || 1,
      details: {
        periode, base: g.r.base, typeCalcul: g.r.typeCalcul, baseTaxe: g.r.baseTaxe, operations: g.r.operations,
        attribution: g.r.attribution || 'auteur', activites: activitesDe(g.r), regle: g.r.nom || '',
        baseActivite: { ATELIER: g.r.typeCalcul === 'pourcentage' ? money.fromM(g.parAct.ATELIER) : g.parAct.ATELIER, COMMERCE: g.r.typeCalcul === 'pourcentage' ? money.fromM(g.parAct.COMMERCE) : g.parAct.COMMERCE },
        // ✅ Part de la commission par activité (statistiques : comptée une seule fois, répartie)
        parActivite: { ATELIER: money.fromM(atelierM), COMMERCE: money.fromM(mM - atelierM) },
        quantite: g.qte, ventes: g.ventes, interventions: g.interventions,
        nbOperations: g.ops.size, operationsListe: [...g.ops].slice(0, 50), ...extra,
      },
    });
  };
  // 4b) Bénéfice net (Atelier, Commerce ou les deux) : base par personne ou pour tout le périmètre
  for (const b of await groupesBenefice({ boutique, from, to, actives, refs, ctx, lignesDe })) groupes.set(`${sid(b.r._id)}|${b.u}`, b);

  for (const g of groupes.values()) {
    const mM = montantM(g);
    if (g.u !== 'EQUIPE') { ajouter(g, g.u, mM, g.benefice ? { benefice: g.benefice } : {}); continue; }
    const membres = (g.r.beneficiaires || []).map(sid);
    if (!membres.length) continue;
    const parts = (g.r.partsEquipe || []).length ? membres.map((u) => Number(g.r.partsEquipe.find((x) => sid(x.user) === u)?.pct) || 0) : membres.map(() => 1);
    const repartis = repartirM(mM, parts);
    membres.forEach((u, i) => ajouter(g, u, repartis[i], { ...(g.benefice ? { benefice: g.benefice } : {}), equipe: { pot: money.fromM(mM), membres: membres.length, part: Math.round((parts[i] / (parts.reduce((s, x) => s + x, 0) || 1)) * 10000) / 100 } }));
  }
  return reconcilierDiff({ boutique, periode, dateSource: to, souhaits, userId, alertes });
};

// ------------------------------------------------------------
// Réconciliation par différence (régularisation)
// ------------------------------------------------------------
/** Détails d'une ligne de montant mM (régularisation = différence) : parts Atelier / Commerce au même prorata que la cible. */
const detailsLigne = (details, cibleM, mM, regularisation) => {
  const d = { ...(details || {}), regularisation };
  const p = details?.parActivite;
  if (p) {
    const tot = money.toM(p.ATELIER) + money.toM(p.COMMERCE);
    const acts = details.activites || ['ATELIER'];
    const ratio = tot ? money.toM(p.ATELIER) / tot : (acts.includes('ATELIER') ? (acts.includes('COMMERCE') ? 0.5 : 1) : 0);
    const aM = Math.round(mM * ratio);
    d.parActivite = { ATELIER: money.fromM(aM), COMMERCE: money.fromM(mM - aM) };
    if (regularisation) d.montantCible = money.fromM(cibleM);
  }
  return d;
};

const reconcilierDiff = async ({ boutique, periode, dateSource, souhaits, userId, alertes }) => {
  const stats = { crees: 0, recalculees: 0, annulees: 0, regularisations: 0 };
  const existants = await Commission.find({ boutique, sourceType: 'REGLE', periode });
  const groupes = new Map();
  for (const e of existants) { if (!groupes.has(e.cleBase)) groupes.set(e.cleBase, []); groupes.get(e.cleBase).push(e); }
  const voulus = new Map(souhaits.map((s) => [s.cleBase, s]));
  const cles = new Set([...groupes.keys(), ...voulus.keys()]);
  const moisClos = await isMoisCloture(boutique, dateSource);
  for (const cleBase of cles) {
    const liste = groupes.get(cleBase) || [];
    if (liste.some((e) => e.exclue)) continue; // annulée à la main : plus recalculée
    const s = voulus.get(cleBase);
    const valideM = liste.filter((e) => e.statut === 'validee').reduce((t, e) => t + money.toM(e.montant), 0);
    const calc = liste.find((e) => e.statut === 'calculee');
    const cibleM = s ? s.montantM : 0;
    const deltaM = cibleM - valideM;
    if (calc && calc.corrige) continue; // corrigée à la main : gardée
    if (moisClos && (calc ? money.toM(calc.montant) !== deltaM : deltaM !== 0)) {
      alertes.push({ type: 'MOIS_CLOTURE', cleBase, message: `Mois ${periode} clôturé : rouvrez-le pour recalculer cette commission` });
      continue;
    }
    try {
      if (calc) {
        if (deltaM === 0) {
          calc.statut = 'annulee'; calc.motif = valideM ? 'Plus de différence avec la commission validée' : 'Plus aucune opération éligible';
          await calc.save(); stats.annulees++;
        } else if (money.toM(calc.montant) !== deltaM || (s && JSON.stringify(calc.details) !== JSON.stringify(detailsLigne(s.details, cibleM, deltaM, valideM !== 0)))) {
          calc.set({
            montant: money.fromM(deltaM), baseMontant: s ? s.baseMontant : 0, quantite: s ? s.quantite : 0,
            ...(s ? { regle: s.rule._id, regleSnapshot: snapshot(s.rule), details: detailsLigne(s.details, cibleM, deltaM, valideM !== 0) }
              : { details: detailsLigne(calc.details, 0, deltaM, true) }),
          });
          await calc.save(); stats.recalculees++;
        }
      } else if (deltaM !== 0) {
        const n = liste.length + 1;
        const base = s || { rule: { _id: liste[0]?.regle }, details: liste[0]?.details, baseMontant: 0, quantite: 0, reparateur: sid(liste[0]?.reparateur) };
        await Commission.create({
          boutique, reparateur: s ? s.reparateur : liste[0].reparateur, sourceType: 'REGLE',
          cleBase, cleSource: `${cleBase}#${n}`, dateSource, periode, quantite: base.quantite || 0,
          regle: base.rule._id, regleSnapshot: s ? snapshot(s.rule) : liste[0].regleSnapshot,
          baseMontant: base.baseMontant || 0, montant: money.fromM(deltaM),
          details: detailsLigne(base.details, cibleM, deltaM, valideM !== 0),
          motif: valideM !== 0 ? 'Régularisation : opérations modifiées après validation (retour, avoir, règlement)' : '',
          statut: 'calculee', createdBy: userId || null,
        });
        if (valideM !== 0) stats.regularisations++; else stats.crees++;
      }
    } catch (err) {
      if (err.code === 11000) continue;
      throw err;
    }
  }
  return stats;
};

// ------------------------------------------------------------
// API
// ------------------------------------------------------------
/**
 * ✅ Boutiques de L'ORGANISATION courante seulement (le modèle Boutique n'a pas le filtre
 * automatique par organisation : sans ce filtre, on lirait les boutiques des autres sociétés).
 */
const boutiquesDeLaSociete = (select) => {
  const { getTenant } = require('../config/tenantContext');
  const ctx = getTenant() || {};
  if (ctx.system) return Boutique.find().select(select).sort({ createdAt: 1 }).lean();
  if (!ctx.organisation) return Promise.resolve([]);
  return Boutique.find({ organisation: ctx.organisation }).select(select).sort({ createdAt: 1 }).lean();
};

const chargerRefs = async () => {
  const [cats, noeuds, contrats, boutiques] = await Promise.all([
    Categorie.find().select('famille').lean(),
    NoeudCatalogue.find().select('ancetres niveau').lean(),
    ContratReparateur.find().lean(),
    boutiquesDeLaSociete('_id createdAt'),
  ]);
  const familles = new Map(cats.map((c) => [sid(c._id), sid(c.famille)]));
  const chaines = new Map(noeuds.map((n) => [sid(n._id), new Set([sid(n._id), ...(n.ancetres || []).map(sid)])]));
  const niveaux = new Map(noeuds.map((n) => [sid(n._id), n.niveau || 1]));
  const stocks = new Map();
  return {
    contrats,
    familleDe: (c) => familles.get(sid(c)) || null,
    chaine: (n) => chaines.get(sid(n)) || new Set(),
    niveau: (n) => niveaux.get(sid(n)) || 1,
    stock: async (id) => {
      const k = sid(id);
      if (!k) return null;
      if (!stocks.has(k)) stocks.set(k, await Stock.findById(k).select('catalogue coutMoyen prixAchat quantite cmup typeArticle categorie').lean());
      return stocks.get(k);
    },
    // Prime fixe : boutique de la règle, sinon la première boutique de la société
    boutiquePrime: (r) => r.boutiqueCible || boutiques[0]?._id,
  };
};

/** Calcule (idempotent) les commissions des règles communes pour chaque mois de [from, to]. */
const calculer = async ({ from, to, userId }) => {
  const total = { crees: 0, recalculees: 0, annulees: 0, regularisations: 0 };
  const alertes = [];
  const regles = (await RegleCommission.find({ $or: [{ actif: true }, { validTo: { $gte: debutMois(new Date(from)) } }] }).lean())
    .filter((r) => !RegleCommission.estClassique(r));
  const dejaCalcule = await Commission.distinct('boutique', { sourceType: 'REGLE', dateSource: { $gte: debutMois(new Date(from)), $lte: finMois(new Date(to)) } });
  if (!regles.length && !dejaCalcule.length) return { ...total, alertes };
  const refs = await chargerRefs();
  const boutiques = await boutiquesDeLaSociete('_id');
  for (let m = debutMois(new Date(from)); m <= new Date(to); m = new Date(m.getFullYear(), m.getMonth() + 1, 1)) {
    for (const b of boutiques) {
      const st = await moisBoutique({ boutique: b._id, mois: m, regles, refs, userId, alertes });
      for (const k of Object.keys(total)) total[k] += st[k] || 0;
    }
  }
  return { ...total, alertes };
};

module.exports = { calculer, surCloture, precision, repartirM };
