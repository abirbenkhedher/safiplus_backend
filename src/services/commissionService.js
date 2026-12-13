const Reparation = require('../models/Reparation');
const Commission = require('../models/Commission');
const RegleCommission = require('../models/RegleCommission');
const ContratReparateur = require('../models/ContratReparateur');
const Boutique = require('../models/Boutique');
const Stock = require('../models/Stock');
const Categorie = require('../models/Categorie');
const Depense = require('../models/Depense');
const money = require('../utils/money');
const logger = require('../config/logger');
const { getParametres, isMoisCloture } = require('./atelierService');
const { coutReference } = require('./valorisationService');
const { periodeKey } = require('../utils/appError');

// ============================================================
// ✅ MOTEUR DE COMMISSIONS (§3, §8, §12)
// ------------------------------------------------------------
// 1. Chaque source (pièce consommée, intervention, ligne de
//    déclaration) produit un "souhait" identifié par cleBase.
// 2. La réconciliation compare souhaits / commissions existantes :
//    - nouvelle source          → commission "calculee" (cleBase#n)
//    - source modifiée, non validée → recalcul
//    - commission validée       → JAMAIS recalculée (figée)
//    - source disparue          → annulation (calculee) ou
//                                 contre-écriture (validee)
// 3. Index unique (boutique, cleSource) : aucune double commission.
// ============================================================

const sid = (v) => (v ? String(v._id || v) : null);
const norm = (s) => String(s || '').trim().toLowerCase();

const NIVEAUX = {
  5: 'reparateur+article', 4: 'article', 3: 'reparateur+categorie',
  2: 'categorie', 1: 'reparateur', 0: 'generale',
};

// ✅ Une règle « main-d'œuvre » porte sur la réparation (une fois par dossier), même
//    sans panne choisie : appliquée aux pièces, sa base vaudrait toujours 0.
//    (une ancienne règle main-d'œuvre ciblant un article reste au niveau article)
const BASES_BENEFICE = ['benefice_net', 'benefice_net_periode'];
// ✅ Cibles d'une règle : familles / catégories (listes + anciens champs uniques)
const ciblesDe = (r) => ({
  cats: new Set([r.categorie, ...(r.categories || [])].filter(Boolean).map(sid)),
  fams: new Set([r.famille, ...(r.familles || [])].filter(Boolean).map(sid)),
});
/** Cible unique (détail des commissions) : la famille / catégorie si la règle n'en vise qu'une. */
const uneCible = (r) => {
  const c = ciblesDe(r);
  return { famille: c.fams.size === 1 ? [...c.fams][0] : null, categorie: c.cats.size === 1 ? [...c.cats][0] : null };
};
const aListe = (r) => { const c = ciblesDe(r); return c.cats.size > 0 || c.fams.size > 0; };
/** La règle vise-t-elle cette catégorie (ou sa famille) ? Sans liste : oui. */
const visePar = (r, categorie, famille) => {
  const c = ciblesDe(r);
  if (!c.cats.size && !c.fams.size) return true;
  return (categorie && c.cats.has(sid(categorie))) || (famille && c.fams.has(sid(famille)));
};

// ✅ Bénéficiaires de la règle (anciennes règles : champ « reparateur ») ; vide = tous
const beneficiairesDe = (r) => new Set([r.reparateur, ...(r.beneficiaires || [])].filter(Boolean).map(sid));
const viseBeneficiaire = (r, user) => { const b = beneficiairesDe(r); return !b.size || b.has(sid(user)); };

const niveauRegle = (r) => {
  if (BASES_BENEFICE.includes(r.base)) return 'benefice'; // calcul mensuel, hors réparation
  if (r.typeCalcul === 'forfait_intervention' || r.panne) return 'intervention';
  if (r.base === 'main_oeuvre' && ['pourcentage', 'palier'].includes(r.typeCalcul)
    && !r.article && !r.typeArticle && !r.categorie) return 'intervention';
  return 'article';
};

const specificite = (r) => {
  let t = 0;
  const c = ciblesDe(r);
  if (r.article) t = 4;
  else if (c.cats.size || r.typeArticle || r.panne) t = 2;
  else if (c.fams.size) t = 1.5; // famille : plus large qu'une catégorie
  return t + (beneficiairesDe(r).size ? 1 : 0) + (r.boutiqueCible ? 0.5 : 0); // ✅ exception boutique prioritaire
};

// Date « jour seul » saisie sans heure (stockée à 00:00 UTC) → début du jour en heure locale.
// Une date précise (nouvelle version de règle en cours de journée) est conservée telle quelle.
const debutJour = (d) => {
  const x = new Date(d);
  if (!x.getUTCHours() && !x.getUTCMinutes() && !x.getUTCSeconds() && !x.getUTCMilliseconds()) x.setHours(0, 0, 0, 0);
  return x;
};
const estValide = (r, date) =>
  r.actif !== false && debutJour(r.validFrom) <= date && (!r.validTo || new Date(r.validTo) >= date);

/** Règle la plus spécifique applicable (ou null). */
// familleDe(idCatégorie) → id de famille ; repCategorie : catégorie de la réparation (interventions)
const reglesApplicables = (rules, { reparateur, stock, panne, date, niveau, boutique, familleDe = () => null, repCategorie = null }) => rules.filter((r) => {
    if (!estValide(r, date) || niveauRegle(r) !== niveau) return false;
    if (r.boutiqueCible && boutique && sid(r.boutiqueCible) !== sid(boutique)) return false;
    if (!viseBeneficiaire(r, reparateur)) return false;
    if (niveau === 'article') {
      if (r.article) return sid(r.article) === sid(stock?._id);
      if (r.typeArticle) return sid(r.typeArticle) === sid(stock?.typeArticle);
      return visePar(r, stock?.categorie, familleDe(stock?.categorie));
    }
    if (r.panne && norm(r.panne) !== norm(panne)) return false;
    return visePar(r, repCategorie, familleDe(repCategorie)); // ✅ intervention éligible (famille / catégorie)
  });
const resoudreRegle = (rules, opts) => {
  // ✅ Les règles cumulables ne sont pas en concurrence : elles s'ajoutent (reglesCumulables)
  const cands = reglesApplicables(rules, opts).filter((r) => !r.cumulable);
  cands.sort((a, b) =>
    specificite(b) - specificite(a)
    || (b.priorite || 0) - (a.priorite || 0)
    || new Date(b.validFrom) - new Date(a.validFrom));
  return cands[0] || null;
};
/** Règles cumulables applicables (chacune produit sa propre commission). */
const reglesCumulables = (rules, opts) => reglesApplicables(rules, opts).filter((r) => r.cumulable);

/** Montant d'une commission selon la règle. */
const calculerMontant = (rule, { bases, quantite = 1, rangDebut = 0 }) => {
  const base = bases[rule.base] ?? 0;
  switch (rule.typeCalcul) {
    case 'pourcentage': return money.pct(base, rule.taux);
    case 'fixe_unite': return money.mul(rule.montantFixe, quantite);
    case 'forfait_intervention': return money.round3(rule.montantFixe);
    case 'palier': {
      const unitM = quantite > 0 ? money.toM(base) / quantite : 0;
      let totalM = 0;
      for (let i = 1; i <= quantite; i++) {
        const rang = rangDebut + i;
        const p = (rule.paliers || []).find((x) => rang >= x.de && (x.a === null || x.a === undefined || rang <= x.a));
        if (!p) continue;
        if (p.montant !== null && p.montant !== undefined) totalM += money.toM(p.montant);
        else if (p.taux !== null && p.taux !== undefined) totalM += Math.round((unitM * p.taux) / 100);
      }
      return money.fromM(totalM);
    }
    default: return 0;
  }
};

const prixTotalReparation = (rep) => {
  const imprevus = (rep.diagnosticImprevus?.imprevus || [])
    .filter((i) => i.accepte === true)
    .reduce((s, i) => s + money.toM(i.prixSupplementaire), 0);
  return money.fromM(money.toM(rep.prix) + imprevus);
};

const toHT = (params, ttc) => (params.prixTTC ? money.ht(ttc, params.tauxTVA) : money.round3(ttc));

// ✅ Les commissions sont calculées en TTC (prix du dossier TTC, coût des pièces TTC)
/** Montant TTC d'un prix de réparation (déjà TTC si les prix sont saisis TTC). */
const ttcDe = (params, montant, taux) => (params.prixTTC !== false ? money.round3(montant)
  : money.round3(Number(montant) * (1 + (Number(taux ?? params.tauxTVA) || 0) / 100)));
/** Coût TTC (en millimes) d'une pièce : coût d'achat HT × (1 + TVA de l'article). */
const coutTTCM = (coutHT, stock, params) => {
  const t = stock?.tauxTVA ?? params.tauxTVA ?? 0;
  return Math.round(money.toM(coutHT) * (1 + (Number(t) || 0) / 100));
};

/** Réparateurs et parts (%) d'une réparation (intervention partagée). */
const repartition = (rep) => {
  if ((rep.repartitionCommission || []).length > 0) {
    return rep.repartitionCommission.map((r) => ({ reparateur: sid(r.reparateur), part: Number(r.pourcentage) }));
  }
  const tech = rep.isSAV ? (rep.reparateurSAV || rep.reparateur) : rep.reparateur;
  return tech ? [{ reparateur: sid(tech), part: 100 }] : [];
};

// ------------------------------------------------------------
// Contexte de calcul (par boutique, mis en cache pour un lot)
// ------------------------------------------------------------
const buildCtxFactory = () => {
  const cache = new Map();
  const stocks = new Map();
  const alertes = [];
  const getCtx = async (boutiqueId) => {
    const key = sid(boutiqueId);
    if (!cache.has(key)) {
      // ✅ Règles et contrats : communs à la SOCIÉTÉ de la boutique
      const shop = await Boutique.findById(boutiqueId).select('organisation').lean();
      const org = shop?.organisation;
      const [params, rules, contrats] = await Promise.all([
        getParametres(boutiqueId),
        RegleCommission.find({ organisation: org, actif: true, $or: [{ boutiqueCible: null }, { boutiqueCible: boutiqueId }] }).lean(),
        ContratReparateur.find({ organisation: org }).lean(),
      ]);
      // ✅ Moteur historique : règles Atelier « auteur » ; les autres (Commerce, mixtes, équipes…)
      //    sont calculées par commissionsReglesService
      cache.set(key, { params, rules: rules.filter(RegleCommission.estClassique), contrats, boutique: boutiqueId });
    }
    return cache.get(key);
  };
  const getStock = async (id) => {
    const k = sid(id);
    if (!k) return null;
    if (!stocks.has(k)) stocks.set(k, await Stock.findById(k).lean());
    return stocks.get(k);
  };
  // ✅ Famille de chaque catégorie (règles ciblant des familles)
  let famillesCat = null;
  const chargerFamilles = async () => {
    if (!famillesCat) famillesCat = new Map((await Categorie.find().select('famille').lean()).map((c) => [sid(c._id), sid(c.famille)]));
    return (id) => famillesCat.get(sid(id)) || null;
  };
  return { getCtx, getStock, alertes, chargerFamilles };
};

const modeContrat = (ctx, reparateur, date) => {
  const c = ctx.contrats
    .filter((x) => sid(x.reparateur) === sid(reparateur)
      && debutJour(x.validFrom) <= date && (!x.validTo || new Date(x.validTo) >= date))
    .sort((a, b) => new Date(b.validFrom) - new Date(a.validFrom))[0];
  return c ? c.mode : null;
};

// ------------------------------------------------------------
// Souhaits (sources) d'une ligne consommée
// ------------------------------------------------------------
const souhaitLigne = async (f, ctx, { cleBase, sourceType, reparation, ligne, reparateur, part, date }) => {
  const stock = await f.getStock(ligne.stock);
  if (!stock || stock.commissionActive === false) return null;
  const opts = { boutique: ctx.boutique, reparateur, stock, date, niveau: 'article', familleDe: await f.chargerFamilles() };
  const rule = resoudreRegle(ctx.rules, opts);
  const cumuls = reglesCumulables(ctx.rules, opts);
  if (!rule && !cumuls.length) {
    f.alertes.push({ type: 'AUCUNE_REGLE', cleBase, reparateur, article: sid(stock._id), message: `Aucune règle applicable (article ${stock.code || sid(stock._id)})` });
    return [];
  }
  const q = Number(ligne.quantite) || 0;
  // ✅ Le prix de réparation de l'article est INDICATIF : la valeur de vente d'une pièce
  //    est sa part du PRIX DU DOSSIER (au prorata du coût des pièces), calculée par l'appelant.
  const pv = ligne.valeurDossierTTC ?? 0;
  const cout = ligne.coutTTC ?? money.fromM(coutTTCM(ligne.coutTotal ?? money.mul(coutReference(stock).cout, q), stock, ctx.params));
  const bases = { prix_vente: pv, cout_achat: cout, marge: money.sub(pv, cout), main_oeuvre: 0 };
  // ✅ Règle principale + règles cumulables (clé propre à chacune : jamais de double calcul)
  return [rule, ...cumuls].filter(Boolean).map((r) => ({
    cleBase: r === rule ? cleBase : `${cleBase}:C${sid(r._id)}`, sourceType, reparation, sourceLigneId: ligne._id,
    article: stock._id, panne: null, reparateur, dateSource: date, quantite: q, part, rule: r, bases,
  }));
};

const souhaitsReparation = async (f, rep) => {
  if (!rep || rep.isDeleted || !rep.dateCloture) return [];
  const ctx = await f.getCtx(rep.boutique);
  if (rep.isSAV && !ctx.params.commissionSurSAV) return [];
  const date = new Date(rep.dateCloture);
  const parts = repartition(rep);
  if (parts.length === 0) {
    f.alertes.push({ type: 'SANS_REPARATEUR', reparation: sid(rep._id), message: `Réparation ${rep.numero} sans réparateur` });
    return [];
  }
  const piecesBrutes = (rep.piecesStock || []).filter((p) => p.statut === 'consomme');
  const prixTTC = ttcDe(ctx.params, prixTotalReparation(rep));
  // ✅ Seul le PRIX DU DOSSIER compte (le prix de réparation des articles est indicatif) :
  //    chaque pièce reçoit une part du prix du dossier au prorata de son coût (à défaut : quantité).
  const couts = [];
  for (const p of piecesBrutes) {
    const st = await f.getStock(p.stock);
    couts.push(coutTTCM(p.coutTotal ?? money.mul(st ? coutReference(st).cout : 0, p.quantite), st, ctx.params));
  }
  const coutPiecesM = couts.reduce((s, c) => s + c, 0);
  const qteTotale = piecesBrutes.reduce((s, p) => s + (Number(p.quantite) || 0), 0);
  const prixTTCM = money.toM(prixTTC);
  const pieces = piecesBrutes.map((p, i) => {
    const poids = coutPiecesM > 0 ? couts[i] / coutPiecesM : (qteTotale > 0 ? (Number(p.quantite) || 0) / qteTotale : 0);
    return { ...p, valeurDossierTTC: money.fromM(Math.round(prixTTCM * poids)), coutTTC: money.fromM(couts[i]) };
  });
  const coutPieces = money.fromM(coutPiecesM);
  const basesInterv = {
    prix_vente: prixTTC,
    cout_achat: coutPieces,
    marge: money.sub(prixTTC, coutPieces),
    // Main-d'œuvre = prix du dossier TTC − coût d'achat TTC des pièces
    main_oeuvre: Math.max(0, money.sub(prixTTC, coutPieces)),
  };

  const out = [];
  for (const { reparateur, part } of parts) {
    if (modeContrat(ctx, reparateur, date) === 'salaire') continue; // salaire fixe : aucune commission
    const avant = out.length;
    for (const p of pieces) {
      out.push(...await souhaitLigne(f, ctx, {
        cleBase: `P:${sid(rep._id)}:${sid(p._id)}:${reparateur}`, sourceType: 'PIECE_REPARATION',
        reparation: rep._id, ligne: p, reparateur, part, date,
      }));
    }
    // Interventions : forfait par panne ; autres règles une seule fois par réparation
    const pannes = [...new Set((rep.panneType || []).map(norm).filter(Boolean))];
    let unique = null;
    const cumulsVus = new Set();
    for (const panne of pannes.length ? pannes : ['']) {
      const optsI = {
        boutique: ctx.boutique, reparateur, panne, date, niveau: 'intervention',
        familleDe: await f.chargerFamilles(), repCategorie: rep.categorie,
      };
      // ✅ Règles cumulables : une commission de plus chacune (forfait : par panne ; sinon par réparation)
      for (const c of reglesCumulables(ctx.rules, optsI)) {
        const forfait = c.typeCalcul === 'forfait_intervention';
        const cle = `I:${sid(rep._id)}:${forfait ? panne || '*' : '*'}:${reparateur}:C${sid(c._id)}`;
        if (cumulsVus.has(cle)) continue;
        cumulsVus.add(cle);
        out.push({
          cleBase: cle, sourceType: 'INTERVENTION', reparation: rep._id, sourceLigneId: null, article: null,
          panne: forfait ? panne || null : c.panne || null, reparateur, dateSource: date, quantite: 1, part, rule: c, bases: basesInterv,
        });
      }
      const rule = resoudreRegle(ctx.rules, optsI);
      if (!rule) continue;
      if (rule.typeCalcul === 'forfait_intervention') {
        out.push({
          cleBase: `I:${sid(rep._id)}:${panne || '*'}:${reparateur}`, sourceType: 'INTERVENTION',
          reparation: rep._id, sourceLigneId: null, article: null, panne: panne || null,
          reparateur, dateSource: date, quantite: 1, part, rule, bases: basesInterv,
        });
      } else if (!unique || specificite(rule) > specificite(unique)) {
        unique = rule;
      }
    }
    if (unique) {
      out.push({
        cleBase: `I:${sid(rep._id)}:*:${reparateur}:${unique.typeCalcul}`, sourceType: 'INTERVENTION',
        reparation: rep._id, sourceLigneId: null, article: null, panne: unique.panne || null,
        reparateur, dateSource: date, quantite: 1, part, rule: unique, bases: basesInterv,
      });
    }
    if (out.length === avant && !pieces.length) {
      f.alertes.push({ type: 'AUCUNE_REGLE', reparation: sid(rep._id), reparateur, message: `Réparation ${rep.numero} : aucune règle de commission applicable` });
    }
  }
  return out;
};

// ------------------------------------------------------------
// Réconciliation
// ------------------------------------------------------------
const rangAvant = async (reparateur, periode, regleId, before) => {
  const list = await Commission.find({
    reparateur, periode, regle: regleId, annule: null, statut: { $ne: 'annulee' },
    ...(before ? { createdAt: { $lt: before } } : {}),
  }).select('_id quantite').lean();
  if (list.length === 0) return 0;
  const reversed = await Commission.find({ annule: { $in: list.map((x) => x._id) } }).select('annule').lean();
  const rev = new Set(reversed.map((x) => sid(x.annule)));
  return list.filter((x) => !rev.has(sid(x._id))).reduce((s, x) => s + (x.quantite || 0), 0);
};

const snapshotRegle = (rule) => ({
  typeCalcul: rule.typeCalcul, base: rule.base, taux: rule.taux, montantFixe: rule.montantFixe,
  paliers: rule.paliers || [], version: rule.version || 1, niveau: NIVEAUX[specificite(rule)],
});

const montantSouhait = async (s, existingCreatedAt = null) => {
  // ✅ Bénéfice partagé : la part de chacun est déjà calculée (répartition au millime près)
  if (s.montantImpose !== undefined) return { montant: s.montantImpose, baseMontant: s.bases[s.rule.base] ?? 0 };
  const periode = periodeKey(s.dateSource);
  const rangDebut = s.rule.typeCalcul === 'palier'
    ? await rangAvant(s.reparateur, periode, s.rule._id, existingCreatedAt)
    : 0;
  const brut = calculerMontant(s.rule, { bases: s.bases, quantite: s.quantite, rangDebut });
  const montant = s.part === 100 ? brut : money.pct(brut, s.part);
  return { montant, baseMontant: s.bases[s.rule.base] ?? 0 };
};

const reconcilier = async (f, souhaits, scopeFilter, userId) => {
  const stats = { crees: 0, recalculees: 0, annulees: 0, contrePassations: 0 };
  const existing = await Commission.find({ ...scopeFilter, sourceType: { $ne: 'AJUSTEMENT' } });
  const groups = new Map();
  for (const e of existing) {
    if (!groups.has(e.cleBase)) groups.set(e.cleBase, []);
    groups.get(e.cleBase).push(e);
  }
  const wanted = new Map(souhaits.map((s) => [s.cleBase, s]));
  const keys = new Set([...groups.keys(), ...wanted.keys()]);

  for (const cleBase of keys) {
    const list = groups.get(cleBase) || [];
    const reversed = new Set(list.filter((e) => e.annule).map((e) => sid(e.annule)));
    const active = list.find((e) => !e.annule && e.statut !== 'annulee' && !reversed.has(sid(e._id)));
    const s = wanted.get(cleBase);
    // ✅ Commission annulée à la main (validée) : sa source n'est plus recalculée
    if (list.some((e) => e.exclue)) continue;

    try {
      if (s) {
        if (!active) {
          const ctx = await f.getCtx(s.boutique || (await Reparation.findById(s.reparation).select('boutique').lean())?.boutique);
          // ✅ La commission appartient à son mois de RÉFÉRENCE (clôture de la réparation, mois du
          //    bénéfice), même calculée plus tard. Mois de rémunération clôturé : rien n'est créé.
          const dateSource = s.dateSource;
          if (await isMoisCloture(ctx.boutique, dateSource)) {
            f.alertes.push({ type: 'MOIS_CLOTURE', cleBase, reparateur: s.reparateur, message: `Mois ${periodeKey(dateSource)} clôturé : rouvrez-le pour calculer cette commission` });
            continue;
          }
          const { montant, baseMontant } = await montantSouhait({ ...s, dateSource });
          const n = list.filter((e) => !e.annule).length + 1;
          await Commission.create({
            boutique: ctx.boutique, reparateur: s.reparateur, sourceType: s.sourceType,
            reparation: s.reparation, sourceLigneId: s.sourceLigneId,
            article: s.article, panne: s.panne, cleBase, cleSource: `${cleBase}#${n}`,
            dateSource, periode: periodeKey(dateSource), quantite: s.quantite, partPourcentage: s.part,
            regle: s.rule._id, regleSnapshot: snapshotRegle(s.rule), baseMontant, montant,
            details: s.details || null, statut: 'calculee', createdBy: userId || null,
          });
          stats.crees++;
        } else if (active.statut === 'calculee' && !active.corrige) { // corrigée à la main : gardée
          const { montant, baseMontant } = await montantSouhait({ ...s, dateSource: active.dateSource }, active.createdAt);
          const detailsChanges = s.details && JSON.stringify(s.details) !== JSON.stringify(active.details || null);
          if (montant !== active.montant || sid(active.regle) !== sid(s.rule._id) || active.quantite !== s.quantite || detailsChanges) {
            active.set({
              montant, baseMontant, regle: s.rule._id, regleSnapshot: snapshotRegle(s.rule),
              quantite: s.quantite, partPourcentage: s.part, ...(s.details ? { details: s.details } : {}),
            });
            await active.save();
            stats.recalculees++;
          }
        }
        // validée : figée, jamais recalculée silencieusement
      } else if (active) {
        if (active.statut === 'calculee') {
          active.statut = 'annulee';
          active.motif = 'Source annulée ou devenue non éligible';
          await active.save();
          stats.annulees++;
        } else {
          // ✅ Contre-écriture dans le MOIS DE RÉFÉRENCE de la commission (statistiques de ce mois)
          if (await isMoisCloture(active.boutique, active.dateSource)) {
            f.alertes.push({ type: 'MOIS_CLOTURE', cleBase, reparateur: active.reparateur, message: `Mois ${active.periode} clôturé : rouvrez-le pour annuler cette commission` });
            continue;
          }
          const now = new Date();
          await Commission.create({
            boutique: active.boutique, reparateur: active.reparateur, sourceType: active.sourceType,
            reparation: active.reparation, sourceLigneId: active.sourceLigneId,
            article: active.article, panne: active.panne, cleBase, cleSource: `${active.cleSource}:annul`,
            dateSource: active.dateSource, periode: active.periode, quantite: -active.quantite,
            partPourcentage: active.partPourcentage, regle: active.regle, regleSnapshot: active.regleSnapshot,
            baseMontant: -active.baseMontant, montant: -active.montant, statut: 'validee',
            annule: active._id, motif: 'Contre-écriture : source annulée après validation',
            valideeLe: now, valideePar: userId || null, createdBy: userId || null,
          });
          stats.contrePassations++;
        }
      }
    } catch (err) {
      if (err.code === 11000) continue; // déjà traité en parallèle
      throw err;
    }
  }
  return stats;
};

const addStats = (a, b) => {
  for (const k of Object.keys(b)) a[k] = (a[k] || 0) + b[k];
  return a;
};

// ------------------------------------------------------------
// API publique
// ------------------------------------------------------------

/** Recalcule les commissions d'une réparation (appel non bloquant possible). */
const syncReparation = async (reparationId, userId) => {
  const f = buildCtxFactory();
  const rep = await Reparation.findById(reparationId).lean();
  if (!rep) return { alertes: [] };
  const souhaits = (await souhaitsReparation(f, rep)).map((s) => ({ ...s, boutique: rep.boutique }));
  const stats = await reconcilier(f, souhaits, {
    reparation: rep._id, sourceType: { $in: ['PIECE_REPARATION', 'INTERVENTION'] },
  }, userId);
  return { ...stats, alertes: f.alertes };
};

/** Variante "fire and forget" : n'interrompt jamais l'action principale. */
const syncReparationSafe = (reparationId, userId) =>
  syncReparation(reparationId, userId).catch((err) =>
    logger.error(`Commission sync réparation ${reparationId}:`, err));

// ------------------------------------------------------------
// ✅ BÉNÉFICE NET MENSUEL (base « benefice_net »), en TTC
//   Pour chaque mois, boutique et réparateur :
//   marge = Σ (prix du dossier TTC − coût TTC des pièces) × part du réparateur
//           sur ses réparations clôturées du mois (famille / catégorie de la règle)
//   dépenses = dépenses du mois imputées à la famille (hors factures d'achat de stock,
//              déjà comptées via le coût des pièces) × (marge du réparateur / marge de
//              toute la famille ce mois)
//   commission = taux × max(0, marge − dépenses)
// ------------------------------------------------------------
const debutMois = (d) => new Date(d.getFullYear(), d.getMonth(), 1);
const finMois = (d) => new Date(d.getFullYear(), d.getMonth() + 1, 0, 23, 59, 59, 999);

// ------------------------------------------------------------
// ✅ Données du bénéfice Atelier d'un mois (partagées avec les règles communes Atelier & Commerce)
//   lignes : [{ rep, famille, margeM, parts }] (marge TTC = prix − pièces − dépenses du dossier)
//   margeFamilleM / depFamilleM : clé de répartition et dépenses imputées par famille
// ------------------------------------------------------------
const donneesBeneficeAtelier = async (f, ctx, boutique, from, to, base) => {
  const filtreReps = base === 'benefice_net'
    ? { dateCloture: { $gte: from, $lte: to } }
    : await require('./reparationsRealisees').filtreRealise(from, to);
  const reps = await Reparation.find({ boutique, isDeleted: { $ne: true }, ...filtreReps })
    .select('numero boutique categorie prix diagnosticImprevus piecesStock repartitionCommission reparateur reparateurSAV isSAV').lean();
  const catIds = [...new Set(reps.map((r) => sid(r.categorie)).filter(Boolean))];
  const cats = await Categorie.find({ _id: { $in: catIds } }).select('famille nom').lean();
  const familleDe = new Map(cats.map((c) => [sid(c._id), sid(c.famille)]));

  // ✅ Dépenses directes des dossiers (main-d'œuvre externe…) : coût du dossier, comme ses
  //    pièces — elles suivent le dossier (réalisé / clôturé), pas leur date de paiement
  const depDossierM = new Map();
  if (reps.length) {
    const dd = await Depense.find({ reparation: { $in: reps.map((r) => r._id) }, statut: { $ne: 'annulee' }, isDeleted: { $ne: true }, 'perte.date': null })
      .select('reparation montant').lean();
    for (const d of dd) depDossierM.set(sid(d.reparation), (depDossierM.get(sid(d.reparation)) || 0) + money.toM(d.montant));
  }

  // Marge TTC de chaque réparation (prix − pièces − dépenses directes du dossier)
  const lignes = [];
  for (const rep of reps) {
    if (rep.isSAV && !ctx.params.commissionSurSAV) continue;
    let coutTTCMRep = 0;
    for (const p of (rep.piecesStock || []).filter((x) => x.statut === 'consomme')) {
      const st = await f.getStock(p.stock);
      coutTTCMRep += coutTTCM(p.coutTotal ?? money.mul(st ? coutReference(st).cout : 0, p.quantite), st, ctx.params);
    }
    const prixTTCM = money.toM(ttcDe(ctx.params, prixTotalReparation(rep)));
    const depDosM = depDossierM.get(sid(rep._id)) || 0;
    lignes.push({ rep, famille: familleDe.get(sid(rep.categorie)) || null, margeM: prixTTCM - coutTTCMRep - depDosM, parts: repartition(rep) });
  }

  // Marge totale par famille (tous réparateurs) : clé de répartition des dépenses
  const margeFamilleM = new Map();
  for (const l of lignes) margeFamilleM.set(l.famille, (margeFamilleM.get(l.famille) || 0) + l.margeM);
  const deps = await Depense.find({
    boutique, type: { $ne: 'ACHAT' }, statut: { $ne: 'annulee' }, isDeleted: { $ne: true },
    famille: { $ne: null }, dateDepense: { $gte: from, $lte: to },
    reparation: null, // les dépenses d'un dossier sont dans la marge du dossier (ci-dessus)
  }).select('famille montant').lean();
  const depFamilleM = new Map();
  for (const d of deps) depFamilleM.set(sid(d.famille), (depFamilleM.get(sid(d.famille)) || 0) + money.toM(d.montant));
  // ✅ Net CLÔTURÉ : seules les dépenses imputables (même règle que les statistiques) :
  //    dépenses de la famille × CA clôturé / CA réalisé du mois (plafonné à 1)
  if (base === 'benefice_net') {
    const realisees = await Reparation.find({ boutique, isDeleted: { $ne: true }, ...(await require('./reparationsRealisees').filtreRealise(from, to)) })
      .select('categorie prix diagnosticImprevus').lean();
    const catsR = await Categorie.find({ _id: { $in: [...new Set(realisees.map((r) => sid(r.categorie)).filter(Boolean))] } }).select('famille').lean();
    const famR = new Map(catsR.map((c) => [sid(c._id), sid(c.famille)]));
    const caFam = (liste, fam) => liste.reduce((s, r) => s + (fam(r) ? prixTotalReparation(r) : 0), 0);
    for (const [fam, m] of depFamilleM) {
      const caClo = caFam(reps, (r) => familleDe.get(sid(r.categorie)) === fam);
      const caRea = caFam(realisees, (r) => famR.get(sid(r.categorie)) === fam);
      const ratio = caRea > 0 ? Math.min(1, caClo / caRea) : caClo > 0 ? 1 : 0;
      depFamilleM.set(fam, Math.round(m * ratio));
    }
  }

  // ✅ Pertes constatées dans le mois (réparations abandonnées) : charge entière de la famille
  const pertes = await Depense.find({
    boutique, statut: { $ne: 'annulee' }, isDeleted: { $ne: true }, reparation: { $ne: null }, 'perte.date': { $gte: from, $lte: to },
  }).select('famille montant').lean();
  for (const d of pertes) if (d.famille) depFamilleM.set(sid(d.famille), (depFamilleM.get(sid(d.famille)) || 0) + money.toM(d.montant));

  return { lignes, margeFamilleM, depFamilleM, familleDe };
};
/** Marge et dépenses (au prorata de la marge dans chaque famille) d'un ensemble famille → marge. */
const margeEtDepensesAtelier = ({ margeFamilleM, depFamilleM }, parFamille) => {
  let margeM = 0; let depM = 0;
  for (const [fam, m] of parFamille) {
    margeM += m;
    const totalFam = margeFamilleM.get(fam) || 0;
    const depFam = fam ? (depFamilleM.get(fam) || 0) : 0;
    if (depFam && totalFam > 0) depM += Math.round((depFam * m) / totalFam);
    else if (depFam && totalFam <= 0) depM += depFam; // marge nulle : toute la dépense pèse
  }
  return { margeM, depM };
};

const beneficeMois = async (f, boutique, mois, userId) => {
  const from = debutMois(mois); const to = finMois(mois);
  const periode = periodeKey(from);
  const ctx = await f.getCtx(boutique);
  const toutes = ctx.rules.filter((r) => niveauRegle(r) === 'benefice' && estValide(r, to));

  const souhaits = [];
  // ✅ Deux bases : bénéfice net CLÔTURÉ (réparations clôturées dans le mois : réalisées,
  //    livrées, payées) et bénéfice net (réparations RÉALISÉES dans le mois : sorties réparées,
  //    payées ou non — même règle que le CA réalisé des statistiques)
  for (const base of BASES_BENEFICE) {
    const regles = toutes.filter((r) => r.base === base);
    if (!regles.length) continue;
    const donnees = await donneesBeneficeAtelier(f, ctx, boutique, from, to, base);
    const { lignes } = donnees;

    // Regroupement : (réparateur, règle la plus précise) → marge par famille
    const groupes = new Map();
    for (const l of lignes) {
      for (const { reparateur, part } of l.parts) {
        if (modeContrat(ctx, reparateur, to) === 'salaire') continue;
        const toutes = regles.filter((r) => {
          if (r.boutiqueCible && sid(r.boutiqueCible) !== sid(boutique)) return false;
          if (!viseBeneficiaire(r, reparateur)) return false;
          return visePar(r, l.rep.categorie, l.famille);
        });
        const cands = toutes.filter((r) => !r.cumulable).sort((a, b) => specificite(b) - specificite(a) || (b.priorite || 0) - (a.priorite || 0)
          || new Date(b.validFrom) - new Date(a.validFrom));
        // ✅ Règle la plus précise + règles cumulables (chacune son groupe, donc sa commission)
        for (const rule of [cands[0], ...toutes.filter((r) => r.cumulable)].filter(Boolean)) {
          const k = `${reparateur}|${sid(rule._id)}`;
          if (!groupes.has(k)) groupes.set(k, { reparateur, rule, parFamille: new Map(), reparations: new Set(), nbPondere: 0 });
          const g = groupes.get(k);
          g.parFamille.set(l.famille, (g.parFamille.get(l.famille) || 0) + Math.round((l.margeM * part) / 100));
          g.reparations.add(l.rep.numero || sid(l.rep._id));
          g.nbPondere += part / 100;
        }
      }
    }

    const margeEtDepenses = (parFamille) => margeEtDepensesAtelier(donnees, parFamille);

    // ✅ Règles « bénéfice clôturé de toute la cible » (chacun / partagé) : regroupées par règle
    const pools = new Map();
    for (const g of groupes.values()) {
      const mode = g.rule.repartitionBenefice || 'propre';
      if (mode === 'propre') continue;
      const k = sid(g.rule._id);
      if (!pools.has(k)) pools.set(k, { rule: g.rule, membres: [] });
      pools.get(k).membres.push(g);
    }
    const dansCible = (r, l) => visePar(r, l.rep.categorie, l.famille);

    for (const { rule, membres } of pools.values()) {
      // Bénéfice de TOUTE la cible : toutes les réparations clôturées du mois (tous réparateurs)
      const scope = lignes.filter((l) => dansCible(rule, l));
      const parFamille = new Map();
      for (const l of scope) parFamille.set(l.famille, (parFamille.get(l.famille) || 0) + l.margeM);
      const { margeM, depM } = margeEtDepenses(parFamille);
      const beneficeM = margeM - depM;
      const benefPosM = Math.max(0, beneficeM);
      const partage = rule.repartitionBenefice === 'partage';
      const cle = rule.cleRepartition || 'prorata_marge';

      // Parts (partagé) : égal / marge apportée / nb de réparations ; à défaut de poids → égal
      let poids = membres.map((g) => {
        if (cle === 'egal') return 1;
        if (cle === 'prorata_nb') return g.nbPondere;
        return Math.max(0, [...g.parFamille.values()].reduce((s, m) => s + m, 0));
      });
      if (poids.reduce((s, p) => s + p, 0) <= 0) poids = membres.map(() => 1);
      const totalPoids = poids.reduce((s, p) => s + p, 0);
      const potM = Math.round((benefPosM * (Number(rule.taux) || 0)) / 100);
      // Répartition au millime près (plus forts restes) : la somme des parts = le pot
      const exacts = poids.map((p) => (potM * p) / totalPoids);
      const parts = exacts.map(Math.floor);
      let reste = potM - parts.reduce((s, x) => s + x, 0);
      exacts.map((x, i) => [x - Math.floor(x), i]).sort((a, b) => b[0] - a[0])
        .forEach(([, i]) => { if (reste > 0) { parts[i]++; reste--; } });

      const numeros = scope.map((l) => l.rep.numero || sid(l.rep._id));
      membres.forEach((g, i) => {
        const partPct = partage ? Math.round((poids[i] / totalPoids) * 10000) / 100 : 100;
        souhaits.push({
          cleBase: `B:${sid(boutique)}:${periode}:${g.reparateur}:${sid(rule._id)}`, sourceType: 'BENEFICE_NET',
          boutique, reparation: null, sourceLigneId: null, article: null, panne: null,
          reparateur: g.reparateur, dateSource: to, quantite: 1, part: partPct, rule,
          bases: { benefice_net: money.fromM(benefPosM), benefice_net_periode: money.fromM(benefPosM) },
          ...(partage ? { montantImpose: money.fromM(parts[i]) } : {}),
          details: {
            periode, mode: rule.repartitionBenefice, cle: partage ? cle : null,
            marge: money.fromM(margeM), depenses: money.fromM(depM), benefice: money.fromM(beneficeM),
            nbReparations: scope.length, reparations: numeros.slice(0, 50),
            participants: membres.length, pot: partage ? money.fromM(potM) : null,
            margePropre: money.fromM([...g.parFamille.values()].reduce((s, m) => s + m, 0)),
            nbReparationsPropres: g.reparations.size,
            famille: uneCible(rule).famille, categorie: uneCible(rule).categorie, ttc: true, base,
            familles: [...ciblesDe(rule).fams], categories: [...ciblesDe(rule).cats],
          },
        });
      });
    }

    for (const g of groupes.values()) {
      if ((g.rule.repartitionBenefice || 'propre') !== 'propre') continue;
      const { margeM, depM } = margeEtDepenses(g.parFamille);
      const beneficeM = margeM - depM;
      souhaits.push({
        cleBase: `B:${sid(boutique)}:${periode}:${g.reparateur}:${sid(g.rule._id)}`, sourceType: 'BENEFICE_NET',
        boutique, reparation: null, sourceLigneId: null, article: null, panne: null,
        reparateur: g.reparateur, dateSource: to, quantite: 1, part: 100, rule: g.rule,
        bases: { benefice_net: money.fromM(Math.max(0, beneficeM)), benefice_net_periode: money.fromM(Math.max(0, beneficeM)) },
        details: {
          periode, marge: money.fromM(margeM), depenses: money.fromM(depM), benefice: money.fromM(beneficeM),
          nbReparations: g.reparations.size, reparations: [...g.reparations].slice(0, 50),
          famille: uneCible(g.rule).famille, categorie: uneCible(g.rule).categorie, ttc: true, base,
          familles: [...ciblesDe(g.rule).fams], categories: [...ciblesDe(g.rule).cats],
        },
      });
    }
  } // for base
  return reconcilier(f, souhaits, {
    sourceType: 'BENEFICE_NET', boutique, cleBase: { $regex: `^B:${sid(boutique)}:${periode}:` },
  }, userId);
};

/** Bénéfice net : recalcul de chaque mois couvert par [from, to], pour les boutiques concernées. */
const calculerBeneficeNet = async ({ from, to, userId }) => {
  const f = buildCtxFactory();
  const total = { crees: 0, recalculees: 0, annulees: 0, contrePassations: 0 };
  const boutiques = new Set([
    ...(await Reparation.distinct('boutique', { dateCloture: { $gte: debutMois(new Date(from)), $lte: finMois(new Date(to)) } })).map(String),
    // ✅ base « bénéfice net » (réparations réalisées dans le mois)
    ...(await Reparation.distinct('boutique',
      await require('./reparationsRealisees').filtreRealise(debutMois(new Date(from)), finMois(new Date(to))))).map(String),
    ...(await Commission.distinct('boutique', { sourceType: 'BENEFICE_NET', dateSource: { $gte: debutMois(new Date(from)), $lte: finMois(new Date(to)) } })).map(String),
  ]);
  for (let m = debutMois(new Date(from)); m <= new Date(to); m = new Date(m.getFullYear(), m.getMonth() + 1, 1)) {
    for (const b of boutiques) addStats(total, await beneficeMois(f, b, m, userId));
  }
  return { ...total, alertes: f.alertes };
};

/** Calcul (idempotent) de toutes les commissions d'une période. */
const calculerPeriode = async ({ from, to, reparateur = null, userId }) => {
  const total = { crees: 0, recalculees: 0, annulees: 0, contrePassations: 0, alertes: [] };
  const repFilter = { $or: [{ dateCloture: { $gte: from, $lte: to } }] };
  const fromCommissions = await Commission.distinct('reparation', {
    dateSource: { $gte: from, $lte: to }, reparation: { $ne: null },
  });
  if (fromCommissions.length) repFilter.$or.push({ _id: { $in: fromCommissions } });
  const repIds = await Reparation.distinct('_id', repFilter);

  for (const id of repIds) {
    const r = await syncReparation(id, userId);
    addStats(total, { crees: r.crees || 0, recalculees: r.recalculees || 0, annulees: r.annulees || 0, contrePassations: r.contrePassations || 0 });
    total.alertes.push(...(r.alertes || []));
  }
  // ✅ Commissions mensuelles « bénéfice net »
  const bn = await calculerBeneficeNet({ from, to, userId });
  addStats(total, { crees: bn.crees || 0, recalculees: bn.recalculees || 0, annulees: bn.annulees || 0, contrePassations: bn.contrePassations || 0 });
  // ✅ Règles communes Atelier & Commerce (mensuelles, par bénéficiaire)
  const g = await require('./commissionsReglesService').calculer({ from, to, userId });
  addStats(total, { crees: g.crees || 0, recalculees: g.recalculees || 0, annulees: g.annulees || 0, regularisations: g.regularisations || 0 });
  total.alertes.push(...(g.alertes || []));

  if (reparateur) total.alertes = total.alertes.filter((a) => !a.reparateur || sid(a.reparateur) === sid(reparateur));
  return total;
};

/** Valide les commissions "calculee" correspondant au filtre (hors périodes clôturées). */
const valider = async (filter, userId) => {
  const r = await Commission.updateMany(
    { ...filter, statut: 'calculee' },
    { $set: { statut: 'validee', valideeLe: new Date(), valideePar: userId } }
  );
  return r.modifiedCount;
};

module.exports = {
  resoudreRegle, reglesCumulables, calculerMontant, specificite, niveauRegle, NIVEAUX, repartition, ciblesDe, aListe,
  beneficiairesDe, viseBeneficiaire, visePar, estValide, donneesBeneficeAtelier, margeEtDepensesAtelier, buildCtxFactory, reconcilier, modeContrat, debutMois, finMois,
  prixTotalReparation, toHT, ttcDe, coutTTCM,
  syncReparation, syncReparationSafe, calculerPeriode, calculerBeneficeNet, valider,
};
