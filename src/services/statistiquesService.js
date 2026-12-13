const Reparation = require("../models/Reparation");
const Status = require("../models/Status");
const Depense = require("../models/Depense");

// ============================================================
// ✅ HELPER : Calcul du prix total (prix + imprévus acceptés)
// ============================================================
const getPrixTotalExpr = () => {
  return {
    $add: [
      { $ifNull: ["$prix", 0] },
      {
        $sum: {
          $map: {
            input: {
              $filter: {
                input: { $ifNull: ["$diagnosticImprevus.imprevus", []] },
                as: "imp",
                cond: { $eq: ["$$imp.accepte", true] }
              }
            },
            as: "imp",
            in: { $ifNull: ["$$imp.prixSupplementaire", 0] }
          }
        }
      }
    ]
  };
};

// ============================================================
// ✅ HELPER : Calculer la période précédente
// ============================================================
const getPreviousPeriod = (from, to) => {
  const startDate = new Date(from);
  const endDate = new Date(to);
  const diffTime = endDate - startDate;
  const diffDays = Math.round(diffTime / (1000 * 60 * 60 * 24));

  const prevTo = new Date(startDate);
  prevTo.setDate(prevTo.getDate() - 1);

  const prevFrom = new Date(prevTo);
  prevFrom.setDate(prevFrom.getDate() - diffDays);

  return {
    from: prevFrom.toISOString().slice(0, 10),
    to: prevTo.toISOString().slice(0, 10),
  };
};

// ============================================================
// ✅ HELPER : Calculer la variation en %
// ============================================================
const calcVariation = (currentVal, prevVal) => {
  if (prevVal === 0 && currentVal === 0) return 0;
  if (prevVal === 0) return 100;
  return Math.round(((currentVal - prevVal) / prevVal) * 1000) / 10;
};

// ============================================================
// ✅ HELPER : Construire la clause match Mongo
// ============================================================
const buildMatch = (from, to) => {
  const start = new Date(from);
  const end = new Date(to + "T23:59:59.999Z");
  return {
    isDeleted: false,
    $or: [
      { dateReception: { $gte: start, $lte: end } },
      { dateReception: null, createdAt: { $gte: start, $lte: end } }
    ]
  };
};

// ✅ PERFORMANCE : pré-regroupe les réparations par identifiants AVANT les jointures
//    ($lookup sur quelques dizaines de lignes au lieu d'une par réparation).
//    Fournit _n (nombre), _ca (CA) et _enc (encaissé) à sommer ensuite.
const compact = (keys) => [
  {
    $group: {
      _id: Object.fromEntries(keys.map((k) => [k, "$" + k])),
      _n: { $sum: 1 },
      _ca: { $sum: getPrixTotalExpr() },
      _enc: { $sum: { $ifNull: ["$acompte", 0] } },
    },
  },
  { $replaceRoot: { newRoot: { $mergeObjects: ["$_id", { _n: "$_n", _ca: "$_ca", _enc: "$_enc" }] } } },
];

// ============================================================
// 1. OVERVIEW (Vue d'ensemble)
// ============================================================
exports.getOverview = async (from, to) => {
  const match = buildMatch(from, to);
  const prixTotalExpr = getPrixTotalExpr();

  // --- KPI Période Actuelle ---
  const currentKpis = await Reparation.aggregate([
    { $match: match },
    {
      $group: {
        _id: null,
        ca_total: { $sum: prixTotalExpr },
        encaissements: { $sum: { $ifNull: ["$acompte", 0] } },
        nb_reparations: { $sum: 1 }
      }
    },
    {
      $project: {
        _id: 0,
        ca_total: 1,
        encaissements: 1,
        creances: { $subtract: ["$ca_total", "$encaissements"] },
        nb_reparations: 1
      }
    }
  ]);

  const current = currentKpis[0] || { ca_total: 0, encaissements: 0, creances: 0, nb_reparations: 0 };

  // --- KPI Période Précédente ---
  const prevDates = getPreviousPeriod(from, to);
  const prevMatch = buildMatch(prevDates.from, prevDates.to);

  const prevKpis = await Reparation.aggregate([
    { $match: prevMatch },
    {
      $group: {
        _id: null,
        ca_total: { $sum: prixTotalExpr },
        encaissements: { $sum: { $ifNull: ["$acompte", 0] } },
        nb_reparations: { $sum: 1 }
      }
    },
    {
      $project: {
        _id: 0,
        ca_total: 1,
        encaissements: 1,
        creances: { $subtract: ["$ca_total", "$encaissements"] },
        nb_reparations: 1
      }
    }
  ]);

  const prev = prevKpis[0] || { ca_total: 0, encaissements: 0, creances: 0, nb_reparations: 0 };

  const variations = {
    ca_total: calcVariation(current.ca_total, prev.ca_total),
    encaissements: calcVariation(current.encaissements, prev.encaissements),
    creances: calcVariation(current.creances, prev.creances),
    nb_reparations: calcVariation(current.nb_reparations, prev.nb_reparations),
  };

  // --- Évolution ---
  const evolution = await Reparation.aggregate([
    { $match: match },
    {
      $group: {
        _id: { $dateToString: { format: "%Y-%m-%d", date: { $ifNull: ["$dateReception", "$createdAt"] } } },
        ca: { $sum: prixTotalExpr },
        encaissements: { $sum: { $ifNull: ["$acompte", 0] } }
      }
    },
    { $sort: { _id: 1 } },
    { $project: { _id: 0, date: "$_id", ca: 1, encaissements: 1 } }
  ]);

  // --- CA par Famille ---
  const caParFamille = await Reparation.aggregate([
    { $match: match },
    ...compact(["categorie"]),
    { $lookup: { from: "categories", localField: "categorie", foreignField: "_id", as: "categorieData" } },
    { $unwind: "$categorieData" },
    { $lookup: { from: "familles", localField: "categorieData.famille", foreignField: "_id", as: "familleData" } },
    { $unwind: "$familleData" },
    {
      $group: {
        _id: "$familleData._id",
        nom: { $first: "$familleData.nom" },
        ca: { $sum: "$_ca" }
      }
    },
    { $sort: { ca: -1 } },
    { $project: { _id: 0, famille_id: "$_id", nom: 1, ca: 1 } }
  ]);

  // --- Top 5 Pannes ---
  const topPannes = await Reparation.aggregate([
    { $match: match },
    { $unwind: "$panneType" },
    { $group: { _id: "$panneType", ca: { $sum: prixTotalExpr } } },
    { $sort: { ca: -1 } },
    { $limit: 5 },
    { $project: { _id: 0, nom: "$_id", ca: 1 } }
  ]);

  // --- Vente occasion (module à part : hors CA des réparations) ---
  const statsOcc = require("./statsOccasionService");
  const [occasion, occBenef] = await Promise.all([statsOcc.resume(from, to), statsOcc.beneficeResume(from, to)]);
  // ✅ Bénéfice occasion (appareils remis au client dans la période, prix d'achat connu)
  occasion.benefice = occBenef.benefice;
  occasion.marge = occBenef.marge;
  occasion.nb_remis_avec_cout = occBenef.nb;
  occasion.nb_sans_cout = occBenef.nb_sans_cout;

  return {
    ...current,
    variations,
    evolution,
    ca_par_famille: caParFamille,
    top_reparations: topPannes,
    occasion,
  };
};

// ============================================================
// 2. FAMILLES
// ============================================================
exports.getFamilles = async (from, to) => {
  const match = buildMatch(from, to);
  const prixTotalExpr = getPrixTotalExpr();

  const table = await Reparation.aggregate([
    { $match: match },
    ...compact(["categorie"]),
    { $lookup: { from: "categories", localField: "categorie", foreignField: "_id", as: "catData" } },
    { $unwind: "$catData" },
    { $lookup: { from: "familles", localField: "catData.famille", foreignField: "_id", as: "famData" } },
    { $unwind: "$famData" },
    {
      $group: {
        _id: "$famData._id",
        nom: { $first: "$famData.nom" },
        ca: { $sum: "$_ca" },
        encaisse: { $sum: "$_enc" },
        nb_reparations: { $sum: "$_n" }
      }
    },
    {
      $project: {
        _id: 0,
        famille_id: "$_id",
        nom: 1,
        ca: 1,
        encaisse: 1,
        reste: { $subtract: ["$ca", "$encaisse"] },
        nb_reparations: 1
      }
    },
    { $sort: { ca: -1 } }
  ]);

  const treemap = table.map((f) => ({
    famille_id: f.famille_id,
    nom: f.nom,
    ca: f.ca,
  }));

  return { treemap, table };
};

// ============================================================
// 3. CATÉGORIES
// ============================================================
exports.getCategories = async (from, to) => {
  const match = buildMatch(from, to);
  const prixTotalExpr = getPrixTotalExpr();

  const table = await Reparation.aggregate([
    { $match: match },
    ...compact(["categorie"]),
    { $lookup: { from: "categories", localField: "categorie", foreignField: "_id", as: "catData" } },
    { $unwind: "$catData" },
    { $lookup: { from: "familles", localField: "catData.famille", foreignField: "_id", as: "famData" } },
    { $unwind: "$famData" },
    {
      $group: {
        _id: "$catData._id",
        nom: { $first: "$catData.nom" },
        famille: { $first: "$famData.nom" },
        ca: { $sum: "$_ca" },
        encaisse: { $sum: "$_enc" },
        nb_reparations: { $sum: "$_n" }
      }
    },
    {
      $project: {
        _id: 0,
        categorie_id: "$_id",
        nom: 1,
        famille: 1,
        ca: 1,
        encaisse: 1,
        reste: { $subtract: ["$ca", "$encaisse"] },
        nb_reparations: 1
      }
    },
    { $sort: { ca: -1 } }
  ]);

  const bar = table.map((c) => ({
    categorie_id: c.categorie_id,
    nom: c.nom,
    famille: c.famille,
    ca: c.ca,
  }));

  return { bar, table };
};

// ============================================================
// 4. RÉPARATIONS
// ============================================================
exports.getReparations = async (from, to) => {
  const match = buildMatch(from, to);

  // ============================================================
  // 1. KPI Nombre de réparations
  // ============================================================
  const kpis = await Reparation.aggregate([
    { $match: match },
    { $group: { _id: null, nb_reparations: { $sum: 1 } } }
  ]);
  const current = kpis[0] || { nb_reparations: 0 };

  // ============================================================
  // 2. Calcul du délai moyen (premier changement de statut)
  // ============================================================
  const delais = await Reparation.aggregate([
    { $match: match },
    {
      $project: {
        dateReception: { $ifNull: ["$dateReception", "$createdAt"] },
        firstStatusChange: {
          $first: {
            $filter: {
              input: { $ifNull: ["$modifications", []] },
              as: "mod",
              cond: { $eq: ["$$mod.field", "status"] }
            }
          }
        }
      }
    },
    {
      $project: {
        dateReception: 1,
        dateFin: "$firstStatusChange.modifiedAt"
      }
    },
    { $match: { dateFin: { $ne: null } } },
    {
      $project: {
        delaiEnJours: {
          $divide: [
            { $subtract: ["$dateFin", "$dateReception"] },
            1000 * 60 * 60 * 24
          ]
        }
      }
    },
    { $group: { _id: null, delai_moyen: { $avg: "$delaiEnJours" } } }
  ]);

  const delaiMoyen = delais[0]?.delai_moyen || 0;

  // ============================================================
  // 3. Taux de réussite / échec (✅ CORRIGÉ — aligné avec getStatuts)
  // ============================================================
  // Logique :
  //   - "réussie" : contient "repare"/"réparé" SANS "non"
  //     → repare, sortie repare, sav repare, sav sortie repare
  //   - "échouée" : contient "non repare"/"non reparé"/"non réparé"
  //     → non repare, sortie non repare, sav non repare, sav sortie non repare
  //   - "ignorée" : statuts sans verdict (en cours, sav en cours)
  const allStatuses = await Status.find({}).select('_id label').lean();

  const reussiteStatusIds = allStatuses
    .filter((s) => {
      const l = (s.label || '').toLowerCase().trim();
      return (l.includes('repare') || l.includes('réparé')) && !l.includes('non');
    })
    .map((s) => s._id);

  const echecStatusIds = allStatuses
    .filter((s) => {
      const l = (s.label || '').toLowerCase().trim();
      return (
        l.includes('non repare') ||
        l.includes('non reparé') ||
        l.includes('non réparé')
      );
    })
    .map((s) => s._id);

  const reussiteCount = await Reparation.countDocuments({
    ...match,
    status: { $in: reussiteStatusIds },
  });

  const echecCount = await Reparation.countDocuments({
    ...match,
    status: { $in: echecStatusIds },
  });

  const termineCount = reussiteCount + echecCount;

  const taux_reussite = termineCount > 0
    ? (reussiteCount / termineCount) * 100
    : 0;

  const taux_echec = termineCount > 0
    ? (echecCount / termineCount) * 100
    : 0;

  // ============================================================
  // 4. Période précédente pour les variations
  // ============================================================
  const prevDates = getPreviousPeriod(from, to);
  const prevMatch = buildMatch(prevDates.from, prevDates.to);

  const prevKpis = await Reparation.aggregate([
    { $match: prevMatch },
    { $group: { _id: null, nb_reparations: { $sum: 1 } } }
  ]);
  const prev = prevKpis[0] || { nb_reparations: 0 };

  // Délai moyen période précédente
  const prevDelais = await Reparation.aggregate([
    { $match: prevMatch },
    {
      $project: {
        dateReception: { $ifNull: ["$dateReception", "$createdAt"] },
        firstStatusChange: {
          $first: {
            $filter: {
              input: { $ifNull: ["$modifications", []] },
              as: "mod",
              cond: { $eq: ["$$mod.field", "status"] }
            }
          }
        }
      }
    },
    {
      $project: {
        dateReception: 1,
        dateFin: "$firstStatusChange.modifiedAt"
      }
    },
    { $match: { dateFin: { $ne: null } } },
    {
      $project: {
        delaiEnJours: {
          $divide: [
            { $subtract: ["$dateFin", "$dateReception"] },
            1000 * 60 * 60 * 24
          ]
        }
      }
    },
    { $group: { _id: null, delai_moyen: { $avg: "$delaiEnJours" } } }
  ]);
  const prevDelaiMoyen = prevDelais[0]?.delai_moyen || 0;

  // ✅ Taux de réussite période précédente (même logique corrigée)
  const prevReussiteCount = await Reparation.countDocuments({
    ...prevMatch,
    status: { $in: reussiteStatusIds },
  });

  const prevEchecCount = await Reparation.countDocuments({
    ...prevMatch,
    status: { $in: echecStatusIds },
  });

  const prevTermineCount = prevReussiteCount + prevEchecCount;

  const prevTauxReussite = prevTermineCount > 0
    ? (prevReussiteCount / prevTermineCount) * 100
    : 0;

  const variations = {
    nb_reparations: calcVariation(current.nb_reparations, prev.nb_reparations),
    delai_moyen: calcVariation(delaiMoyen, prevDelaiMoyen),
    taux_reussite: calcVariation(taux_reussite, prevTauxReussite),
  };

  // ============================================================
  // 5. Top Catégories
  // ============================================================
  const topCategories = await Reparation.aggregate([
    { $match: match },
    ...compact(["categorie"]),
    { $lookup: { from: "categories", localField: "categorie", foreignField: "_id", as: "catData" } },
    { $unwind: "$catData" },
    { $group: { _id: "$catData.nom", count: { $sum: "$_n" } } },
    { $sort: { count: -1 } },
    { $limit: 5 },
    { $project: { _id: 0, nom: "$_id", count: 1 } }
  ]);

  // ============================================================
  // 6. Top Objets
  // ============================================================
  const topObjets = await Reparation.aggregate([
    { $match: match },
    ...compact(["objet"]),
    { $lookup: { from: "objets", localField: "objet", foreignField: "_id", as: "objData" } },
    { $unwind: "$objData" },
    { $group: { _id: "$objData.nom", count: { $sum: "$_n" } } },
    { $sort: { count: -1 } },
    { $limit: 5 },
    { $project: { _id: 0, nom: "$_id", count: 1 } }
  ]);

  // ============================================================
  // 7. Top Marques
  // ============================================================
  const topMarques = await Reparation.aggregate([
    { $match: match },
    ...compact(["marque"]),
    { $lookup: { from: "marques", localField: "marque", foreignField: "_id", as: "marqueData" } },
    { $unwind: "$marqueData" },
    { $group: { _id: "$marqueData.nom", count: { $sum: "$_n" } } },
    { $sort: { count: -1 } },
    { $limit: 5 },
    { $project: { _id: 0, nom: "$_id", count: 1 } }
  ]);

  // ============================================================
  // 8. Top Modèles
  // ============================================================
  const topModeles = await Reparation.aggregate([
    { $match: match },
    ...compact(["modele"]),
    { $lookup: { from: "modeles", localField: "modele", foreignField: "_id", as: "modeleData" } },
    { $unwind: "$modeleData" },
    { $group: { _id: "$modeleData.nom", count: { $sum: "$_n" } } },
    { $sort: { count: -1 } },
    { $limit: 5 },
    { $project: { _id: 0, nom: "$_id", count: 1 } }
  ]);

  // ============================================================
  // 9. Par Type d'appareil (camembert)
  // ============================================================
  const parType = await Reparation.aggregate([
    { $match: match },
    ...compact(["categorie"]),
    { $lookup: { from: "categories", localField: "categorie", foreignField: "_id", as: "catData" } },
    { $unwind: "$catData" },
    { $lookup: { from: "familles", localField: "catData.famille", foreignField: "_id", as: "famData" } },
    { $unwind: "$famData" },
    { $group: { _id: "$famData.nom", count: { $sum: "$_n" } } },
    { $project: { _id: 0, type: "$_id", count: 1 } }
  ]);

  // ============================================================
  // 10. Par Jour de la semaine
  // ============================================================
  const parJourRaw = await Reparation.aggregate([
    { $match: match },
    { $group: { _id: { $dayOfWeek: { $ifNull: ["$dateReception", "$createdAt"] } }, count: { $sum: 1 } } },
    { $sort: { _id: 1 } }
  ]);
  const joursMap = { 1: "Dim", 2: "Lun", 3: "Mar", 4: "Mer", 5: "Jeu", 6: "Ven", 7: "Sam" };
  const parJour = parJourRaw.map(j => ({ jour: joursMap[j._id], count: j.count }));

  // ============================================================
  // ✅ RETOUR
  // ============================================================
  return {
    // ---- KPI ----
    nb_reparations: current.nb_reparations,
    delai_moyen: Math.round(delaiMoyen * 10) / 10,

    // ---- Taux (✅ corrigés) ----
    taux_reussite: Math.round(taux_reussite * 10) / 10,
    taux_echec: Math.round(taux_echec * 10) / 10,   // ✅ NOUVEAU

    // ---- Compteurs debug (✅ NOUVEAU) ----
    nb_reussite: reussiteCount,
    nb_echec: echecCount,
    nb_termine: termineCount,

    // ---- Variations ----
    variations,

    // ---- Tops ----
    top_categories: topCategories,
    top_objets: topObjets,
    top_marques: topMarques,
    top_modeles: topModeles,

    // ---- Graphiques ----
    par_type: parType,
    par_jour: parJour,
  };
};

// ============================================================
// 5. APPAREILS (Marques, Modèles, Objets)
// ============================================================
exports.getAppareils = async (from, to) => {
  const match = buildMatch(from, to);
  const prixTotalExpr = getPrixTotalExpr();

  // 1. Top Marques
  const topMarques = await Reparation.aggregate([
    { $match: match },
    ...compact(["marque"]),
    { $lookup: { from: "marques", localField: "marque", foreignField: "_id", as: "marqueData" } },
    { $unwind: { path: "$marqueData", preserveNullAndEmptyArrays: true } },
    { $group: { _id: "$marqueData.nom", count: { $sum: "$_n" } } },
    { $match: { _id: { $ne: null } } },
    { $sort: { count: -1 } },
    { $limit: 5 },
    { $project: { _id: 0, nom: "$_id", count: 1 } }
  ]);

  // 2. Top Modèles
  const topModeles = await Reparation.aggregate([
    { $match: match },
    ...compact(["modele"]),
    { $lookup: { from: "modeles", localField: "modele", foreignField: "_id", as: "modeleData" } },
    { $unwind: { path: "$modeleData", preserveNullAndEmptyArrays: true } },
    { $group: { _id: "$modeleData.nom", count: { $sum: "$_n" } } },
    { $match: { _id: { $ne: null } } },
    { $sort: { count: -1 } },
    { $limit: 5 },
    { $project: { _id: 0, nom: "$_id", count: 1 } }
  ]);

  // 3. Tableau détaillé (Marque + Modèle + Objet + Catégorie)
  const table = await Reparation.aggregate([
    { $match: match },
    ...compact(["marque","modele","objet","categorie"]),
    { $lookup: { from: "marques", localField: "marque", foreignField: "_id", as: "marqueData" } },
    { $unwind: { path: "$marqueData", preserveNullAndEmptyArrays: true } },
    { $lookup: { from: "modeles", localField: "modele", foreignField: "_id", as: "modeleData" } },
    { $unwind: { path: "$modeleData", preserveNullAndEmptyArrays: true } },
    { $lookup: { from: "objets", localField: "objet", foreignField: "_id", as: "objetData" } },
    { $unwind: { path: "$objetData", preserveNullAndEmptyArrays: true } },
    { $lookup: { from: "categories", localField: "categorie", foreignField: "_id", as: "catData" } },
    { $unwind: { path: "$catData", preserveNullAndEmptyArrays: true } },
    { $lookup: { from: "familles", localField: "catData.famille", foreignField: "_id", as: "famData" } },
    { $unwind: { path: "$famData", preserveNullAndEmptyArrays: true } },
    {
      $group: {
        _id: {
          marque: "$marqueData.nom",
          modele: "$modeleData.nom",
          objet: "$objetData.nom",
          categorie: "$catData.nom",
          famille: "$famData.nom"
        },
        nb_reparations: { $sum: "$_n" },
        ca: { $sum: "$_ca" },
        encaisse: { $sum: "$_enc" }
      }
    },
    {
      $project: {
        _id: 0,
        marque: { $ifNull: ["$_id.marque", "Non renseigné"] },
        modele: { $ifNull: ["$_id.modele", "Non renseigné"] },
        objet: { $ifNull: ["$_id.objet", "Non renseigné"] },
        categorie: { $ifNull: ["$_id.categorie", "Non renseigné"] },
        famille: { $ifNull: ["$_id.famille", "Non renseigné"] },
        nb_reparations: 1,
        ca: 1,
        encaisse: 1,
        reste: { $subtract: ["$ca", "$encaisse"] }
      }
    },
    { $sort: { nb_reparations: -1 } }
  ]);

  return { topMarques, topModeles, table };
};


// ============================================================
// 5. RÉPARATEURS (Performance & Retours SAV)
// ============================================================
exports.getReparateurs = async (from, to) => {
  const match = buildMatch(from, to);
  const prixTotalExpr = getPrixTotalExpr();

  // ✅ ÉTAPE 1 : Trouver tous les statuts contenant "SAV"
  const Status = require("../models/Status");
  const savStatuses = await Status.find({ 
    label: { $regex: /SAV/i } 
  }).select('_id');
  
  const savStatusIds = savStatuses.map(s => s._id);
  
  console.log("🔍 [getReparateurs] Statuts SAV trouvés:", savStatuses.map(s => s.label));
  console.log("🔍 [getReparateurs] IDs SAV:", savStatusIds);

  // ✅ ÉTAPE 2 : Agrégation avec détection directe
  const reparateurs = await Reparation.aggregate([
    { $match: match },
    { $match: { reparateur: { $ne: null } } },
    
    {
      $addFields: {
        // ✅ Détection du SAV en 3 critères
        isSavDetected: {
          $or: [
            // Priorité 1 : isSAV flag
            { $eq: ["$isSAV", true] },
            
            // Priorité 2 : Le statut est dans la liste des statuts SAV
            { $in: ["$status", savStatusIds] },
            
            // Priorité 3 : reparateurSAV est renseigné
            { $ne: [{ $ifNull: ["$reparateurSAV", null] }, null] },
          ]
        }
      }
    },
    
    {
      $group: {
        _id: "$reparateur",
        total_reparations: { $sum: 1 },
        total_sav: { $sum: { $cond: ["$isSavDetected", 1, 0] } },
        ca_total: { $sum: prixTotalExpr },
        encaisse: { $sum: { $ifNull: ["$acompte", 0] } },
      }
    },
    
    {
      $lookup: {
        from: "users",
        localField: "_id",
        foreignField: "_id",
        as: "userData"
      }
    },
    { $unwind: { path: "$userData", preserveNullAndEmptyArrays: true } },
    
    {
      $project: {
        _id: 0,
        reparateur_id: "$_id",
        nom: {
          $let: {
            vars: {
              fullName: {
                $concat: [
                  { $ifNull: ["$userData.firstName", ""] },
                  " ",
                  { $ifNull: ["$userData.lastName", ""] }
                ]
              }
            },
            in: {
              $cond: [
                { $eq: [{ $trim: { input: "$$fullName" } }, ""] },
                "Utilisateur supprimé",
                { $trim: { input: "$$fullName" } }
              ]
            }
          }
        },
        role: { $ifNull: ["$userData.role", "—"] },
        total_reparations: 1,
        total_sav: 1,
        ca_total: 1,
        encaisse: 1,
        reste: { $subtract: ["$ca_total", "$encaisse"] },
        taux_sav: {
          $cond: [
            { $gt: ["$total_reparations", 0] },
            {
              $round: [
                { $multiply: [{ $divide: ["$total_sav", "$total_reparations"] }, 100] },
                1
              ]
            },
            0
          ]
        }
      }
    },
    { $sort: { total_sav: -1, taux_sav: -1 } }
  ]);

  console.log("🔍 [getReparateurs] Réparateurs calculés:", 
    reparateurs.map(r => ({ nom: r.nom, total_sav: r.total_sav }))
  );

  const topRetours = reparateurs.slice(0, 10).map((r) => ({
    nom: r.nom || "Non assigné",
    total_sav: r.total_sav,
    taux_sav: r.taux_sav,
  }));

  const totalReparationsGlobal = reparateurs.reduce((s, r) => s + r.total_reparations, 0);
  const totalSAVGlobal = reparateurs.reduce((s, r) => s + r.total_sav, 0);
  const tauxSAVGlobal = totalReparationsGlobal > 0
    ? Math.round((totalSAVGlobal / totalReparationsGlobal) * 1000) / 10
    : 0;

  const pireReparateur =
    reparateurs.length > 0 && reparateurs[0].total_sav > 0
      ? reparateurs[0]
      : null;

  return {
    reparateurs: reparateurs.map((r) => ({
      ...r,
      nom: r.nom || "Non assigné",
    })),
    top_retours: topRetours,
    total_reparateurs: reparateurs.length,
    taux_sav_global: tauxSAVGlobal,
    pire_reparateur: pireReparateur
      ? {
          nom: pireReparateur.nom,
          total_sav: pireReparateur.total_sav,
          taux_sav: pireReparateur.taux_sav,
        }
      : null,
  };
};  


// ============================================================
// 6. STATUTS (Statistiques par statut)
// ============================================================
exports.getStatuts = async (from, to) => {
  const match = buildMatch(from, to);
  const prixTotalExpr = getPrixTotalExpr();

  // 1. Récupérer tous les statuts
  const allStatuses = await Status.find({}).select('_id label color').lean();

  // 2. Agréger les réparations par statut
  const agg = await Reparation.aggregate([
    { $match: match },
    {
      $group: {
        _id: '$status',
        nb_reparations: { $sum: 1 },
        ca: { $sum: prixTotalExpr },
        encaisse: { $sum: { $ifNull: ['$acompte', 0] } },
      },
    },
  ]);

  // 3. Construire la table par statut
  let totalReparations = 0;
  let totalCA = 0;
  let totalEncaisse = 0;

  const table = allStatuses.map((s) => {
    const found = agg.find((a) => a._id?.toString() === s._id.toString());
    const nb = found?.nb_reparations || 0;
    const ca = found?.ca || 0;
    const encaisse = found?.encaisse || 0;

    totalReparations += nb;
    totalCA += ca;
    totalEncaisse += encaisse;

    return {
      statusId: s._id.toString(),
      label: s.label,
      color: s.color || '#6C757D',
      nb_reparations: nb,
      ca,
      encaisse,
      reste: ca - encaisse,
      percentage: 0, // rempli après
    };
  });

  // 4. Calculer les pourcentages
  table.forEach((row) => {
    row.percentage = totalReparations > 0
      ? Math.round((row.nb_reparations / totalReparations) * 1000) / 10
      : 0;
  });

  // 5. Regrouper en catégories métier
  const categorize = (label) => {
    const l = (label || '').toLowerCase().trim();
    if (l.startsWith('sav')) return 'sav';
    if (l.includes('en cours')) return 'en_cours';
    if (l.includes('sortie') && l.includes('non')) return 'sortie_non_repare';
    if (l.includes('sortie') && (l.includes('repare') || l.includes('réparé'))) return 'sortie_repare';
    if (l.includes('non repare') || l.includes('non reparé') || l.includes('non réparé')) return 'non_repare';
    if (l.includes('repare') || l.includes('réparé')) return 'repare';
    return 'autre';
  };

  const groupDefs = {
    en_cours: { label: '🔧 En cours', color: '#0D6EFD' },
    repare: { label: '✅ Réparé', color: '#198754' },
    non_repare: { label: '❌ Non réparé', color: '#DC3545' },
    sortie_repare: { label: '📤 Sortie réparé', color: '#20C997' },
    sortie_non_repare: { label: '📤 Sortie non réparé', color: '#6C757D' },
    sav: { label: '🔄 SAV', color: '#8B5CF6' },
    autre: { label: '❓ Autre', color: '#9CA3AF' },
  };

  const groups = {};
  Object.keys(groupDefs).forEach((k) => {
    groups[k] = { key: k, ...groupDefs[k], count: 0, ca: 0 };
  });

  table.forEach((row) => {
    const g = categorize(row.label);
    groups[g].count += row.nb_reparations;
    groups[g].ca += row.ca;
  });

  const grouped = Object.values(groups)
    .filter((g) => g.count > 0)
    .map((g) => ({
      ...g,
      percentage: totalReparations > 0
        ? Math.round((g.count / totalReparations) * 1000) / 10
        : 0,
    }))
    .sort((a, b) => b.count - a.count);

  // 6. Détail SAV
  const savTable = table.filter((r) => r.label.toLowerCase().trim().startsWith('sav'));
  const savTotal = savTable.reduce((s, r) => s + r.nb_reparations, 0);

  const sav_breakdown = savTable.map((r) => ({
    ...r,
    percentage: savTotal > 0
      ? Math.round((r.nb_reparations / savTotal) * 1000) / 10
      : 0,
  }));

  // ============================================================
  // 7. Taux de réussite / échec (✅ CORRIGÉ)
  // ============================================================
  // ✅ Logique métier :
  //    - "réussie" : contient "repare" ou "réparé" SANS "non"
  //      → inclut : repare, sortie repare, sav repare, sav sortie repare
  //    - "échouée" : contient "non repare" / "non reparé" / "non réparé"
  //      → inclut : non repare, sortie non repare, sav non repare, sav sortie non repare
  //    - "ignorée" : statuts sans verdict (en cours, sav en cours)
  // ============================================================
  const reussiteCount = table
    .filter((r) => {
      const l = r.label.toLowerCase().trim();
      const isRepare = l.includes('repare') || l.includes('réparé');
      const isNonRepare = l.includes('non');
      return isRepare && !isNonRepare;
    })
    .reduce((s, r) => s + r.nb_reparations, 0);

  const echecCount = table
    .filter((r) => {
      const l = r.label.toLowerCase().trim();
      return (
        l.includes('non repare') ||
        l.includes('non reparé') ||
        l.includes('non réparé')
      );
    })
    .reduce((s, r) => s + r.nb_reparations, 0);

  const termineCount = reussiteCount + echecCount;

  const taux_reussite = termineCount > 0
    ? Math.round((reussiteCount / termineCount) * 1000) / 10
    : 0;

  const taux_echec = termineCount > 0
    ? Math.round((echecCount / termineCount) * 1000) / 10
    : 0;

  // ============================================================
  // 8. Nombre de sorties (livraisons au client)
  // ============================================================
  // ✅ Renommé nb_termine → nb_sorties pour plus de clarté
  //    Compte tous les statuts contenant "sortie" (réparé ou non, SAV inclus)
  const nb_sorties = table
    .filter((r) => r.label.toLowerCase().includes('sortie'))
    .reduce((s, r) => s + r.nb_reparations, 0);

  // ============================================================
  // 9. Taux SAV global
  // ============================================================
  const taux_sav = totalReparations > 0
    ? Math.round((savTotal / totalReparations) * 1000) / 10
    : 0;

  // ============================================================
  // ✅ RETOUR
  // ============================================================
  return {
    // ---- KPI globaux ----
    total_reparations: totalReparations,
    total_ca: totalCA,
    total_encaisse: totalEncaisse,
    total_reste: totalCA - totalEncaisse,

    // ---- Taux ----
    taux_reussite,
    taux_echec,
    taux_sav,

    // ---- Compteurs ----
    nb_reussite: reussiteCount,   // ✅ NOUVEAU : utile pour debug
    nb_echec: echecCount,         // ✅ NOUVEAU
    nb_termine: termineCount,     // ✅ NOUVEAU : réussites + échecs
    nb_sorties,                   // ✅ renommé (au lieu de nb_termine)

    // ---- Détails ----
    table,
    grouped,
    sav_breakdown,
  };
};

// ============================================================
// 7. BÉNÉFICE (Rentabilité : CA - Dépenses)
// ============================================================

// ============================================================
// ✅ BASE COMMUNE DU BÉNÉFICE (onglets « Bénéfices » et « Bénéfice détaillé »)
// ------------------------------------------------------------
// Bénéfice net = CA HT (prix TTC des réparations ramenés en HT selon les paramètres de la boutique)
//              − coût des pièces consommées dans les dossiers (à leur coût d'achat)
//              − commissions des réparateurs (calculées + validées)
//              − dépenses réparation − dépenses diverses
//              − achats HORS stock (lignes libres des factures d'achat validées, coût HT)
// - Les pièces sont au coût HT de la facture d'achat (TVA récupérable).
// - Une pièce achetée POUR LE STOCK compte quand elle est consommée dans un
//   dossier, jamais à l'achat (sinon elle serait comptée deux fois).
// - Une dépense rattachée à une famille est imputée à cette famille ;
//   sans famille elle est « générale » (répartie au prorata du CA).
// ============================================================
const r3 = (n) => Math.round((Number(n) || 0) * 1000) / 1000;
const pct = (num, den) => (den > 0 ? Math.round((num / den) * 1000) / 10 : 0);
const SANS_FAMILLE = "__sans_famille__";
/**
 * ✅ Part des dépenses de la période imputable au CLÔTURÉ = CA clôturé / CA réalisé (plafonnée à 1).
 * Sans CA réalisé mais avec des clôtures (livrées avant, soldées maintenant) : 1 ; sans clôture : 0.
 * Ex. 2 000 DT de dépenses, 8 000 DT clôturés sur 10 000 DT réalisés → 1 600 DT imputés.
 */
const ratioCloture = (caClo, caRea) => (caRea > 0 ? Math.min(1, Math.max(0, caClo) / caRea) : caClo > 0 ? 1 : 0);
const dayExpr = (field) => ({ $dateToString: { format: "%Y-%m-%d", date: field } });

// mode "realise" (défaut) : réparations RÉALISÉES sur la période = « Sortie réparée », payées ou
//                           non (crédit, paiement partiel inclus), date de livraison → CA réalisé
// mode "cloture"          : réparations CLÔTURÉES sur la période (sorties réparées et payées,
//                           date de clôture) → revenu / bénéfice « clôturés »
// mode "potentiel"        : réparations RÉPARÉES ENCORE À L'ATELIER (situation actuelle, sans période)
//                           → CA potentiel, jamais ajouté au CA réalisé
// Coûts des pièces et commissions : ceux des réparations retenues ; dépenses : celles de la période
// (identiques dans les deux modes).
const baseBenefice = async (from, to, mode = "realise", opts = {}) => {
  const Commission = require("../models/Commission");
  const { filtreRealise, filtreReparesNonLivres, DATE_REALISATION } = require("./reparationsRealisees");
  const start = new Date(from);
  const end = new Date(to + "T23:59:59.999Z");
  const parCloture = mode === "cloture";
  const match = parCloture
    ? { isDeleted: false, dateCloture: { $gte: start, $lte: end } }
    : mode === "potentiel"
      ? { isDeleted: false, ...(await filtreReparesNonLivres()) }
      : { isDeleted: false, ...(await filtreRealise(start, end)) };

  // 1. Réparations de la période (une ligne par réparation)
  // ✅ PERFORMANCE : catégories / familles (petits référentiels) lues une fois et
  //    associées en mémoire, au lieu de 2 jointures par réparation
  const Categorie = require("../models/Categorie");
  const FamilleModel = require("../models/Famille");
  const [cats, fams] = await Promise.all([
    Categorie.find().select("nom famille").lean(),
    FamilleModel.find().select("nom").lean(),
  ]);
  const catMap = new Map(cats.map((c) => [String(c._id), c]));
  const famMap = new Map(fams.map((x) => [String(x._id), x]));

  const reps = await Reparation.aggregate([
    { $match: match },
    {
      $project: {
        boutique: 1,
        categorieId: "$categorie",
        jour: dayExpr(parCloture ? "$dateCloture" : DATE_REALISATION),
        ca: getPrixTotalExpr(),
        encaisse: { $ifNull: ["$acompte", 0] },
        pieces: {
          $filter: { input: { $ifNull: ["$piecesStock", []] }, as: "p", cond: { $eq: ["$$p.statut", "consomme"] } },
        },
      },
    },
    {
      $project: {
        boutique: 1, categorieId: 1, jour: 1, ca: 1, encaisse: 1,
        coutPieces: { $sum: { $map: { input: "$pieces", as: "p", in: { $ifNull: ["$$p.coutTotal", 0] } } } },
        piecesSansCout: {
          $size: { $filter: { input: "$pieces", as: "p", cond: { $eq: [{ $ifNull: ["$$p.coutTotal", null] }, null] } } },
        },
      },
    },
  ]);

  for (const r of reps) {
    const cat = r.categorieId ? catMap.get(String(r.categorieId)) : null;
    const fam = cat?.famille ? famMap.get(String(cat.famille)) : null;
    r.familleId = fam?._id;
    r.famille = fam?.nom || "Non classé";
    r.categorie = cat?.nom || "Sans catégorie";
    delete r.categorieId;
  }

  // 1b. CA HT : chaque boutique dit si ses prix sont TTC et à quel taux de TVA
  const { getParametres } = require("./atelierService");
  const { toHT } = require("./commissionService");
  const paramsBoutique = new Map();
  for (const b of new Set(reps.map((r) => String(r.boutique)))) paramsBoutique.set(b, await getParametres(b));
  for (const r of reps) {
    r.caTTC = r.ca;
    r.ca = toHT(paramsBoutique.get(String(r.boutique)), r.ca);
  }

  // 2. Commissions rattachées à ces réparations (contre-écritures négatives incluses → nettes)
  const ids = reps.map((r) => r._id);
  const comAgg = ids.length
    ? await Commission.aggregate([
        { $match: { reparation: { $in: ids }, statut: { $in: ["calculee", "validee"] } } },
        { $group: { _id: "$reparation", c: { $sum: "$montant" } } },
      ])
    : [];
  const comMap = new Map(comAgg.map((d) => [String(d._id), d.c]));
  // 2b. ✅ Dépenses DIRECTES rattachées à ces dossiers (main-d'œuvre externe…) : quelle que soit
  //     leur date de paiement, elles suivent le dossier (livraison → net ; soldé → net clôturé)
  const depDosAgg = ids.length
    ? await Depense.aggregate([
        { $match: { reparation: { $in: ids }, isDeleted: false, statut: { $ne: "annulee" }, "perte.date": null } },
        { $group: { _id: "$reparation", t: { $sum: "$montant" }, n: { $sum: 1 } } },
      ])
    : [];
  const depDosMap = new Map(depDosAgg.map((d) => [String(d._id), d]));
  for (const r of reps) {
    r.cle = r.familleId ? String(r.familleId) : SANS_FAMILLE;
    r.commissions = comMap.get(String(r._id)) || 0;
    r.depDossier = depDosMap.get(String(r._id))?.t || 0;
    r.nbDepDossier = depDosMap.get(String(r._id))?.n || 0;
  }

  // 3. Dépenses réparation / diverses (par famille, type et jour)
  const depAgg = await Depense.aggregate([
    {
      $match: {
        isDeleted: false, statut: { $ne: "annulee" },
        type: { $in: ["REPARATION", "DIVERSE"] }, dateDepense: { $gte: start, $lte: end },
        // ✅ Commerce : jamais sur l'Atelier ; charges communes : seulement leur quote-part (ci-dessous)
        affectation: { $nin: ["COMMERCE", "COMMUNE"] },
        reparation: null, // ✅ les dépenses d'un dossier suivent le dossier (2b), pas leur date
      },
    },
    { $group: { _id: { famille: "$famille", type: "$type", jour: dayExpr("$dateDepense") }, total: { $sum: "$montant" }, count: { $sum: 1 } } },
  ]);

  // 4. Factures d'achat validées : lignes hors stock = dépense ; lignes stock = information
  const achAgg = await Depense.aggregate([
    { $match: { isDeleted: false, type: "ACHAT", statut: "validee", dateDepense: { $gte: start, $lte: end } } },
    { $unwind: "$lignes" },
    {
      $group: {
        _id: {
          famille: "$famille", jour: dayExpr("$dateDepense"), stock: { $ne: [{ $ifNull: ["$lignes.stock", null] }, null] },
          horsAtelier: { $in: ["$affectation", ["COMMERCE", "COMMUNE"]] },
        },
        // coût HT (anciennes factures sans TVA : montant de la ligne)
        total: { $sum: { $ifNull: ["$lignes.coutHT", { $ifNull: ["$lignes.montant", 0] }] } },
        count: { $sum: 1 },
      },
    },
  ]);

  // 3b. ✅ Pertes constatées (réparations abandonnées) : au mois du constat, net ET net clôturé
  const perteAgg = await Depense.aggregate([
    { $match: { isDeleted: false, statut: { $ne: "annulee" }, reparation: { $ne: null }, "perte.date": { $gte: start, $lte: end } } },
    { $group: { _id: { famille: "$famille", categorie: "$categorie", jour: dayExpr("$perte.date") }, total: { $sum: "$montant" }, count: { $sum: 1 } } },
  ]);

  const depenses = [
    ...perteAgg.map((d) => ({
      cle: d._id.famille ? String(d._id.famille) : SANS_FAMILLE, type: "REPARATION", jour: d._id.jour, total: d.total, count: d.count,
      perte: true, categorie: catMap.get(String(d._id.categorie))?.nom || "Sans catégorie",
    })),
    ...depAgg.map((d) => ({ cle: d._id.famille ? String(d._id.famille) : null, type: d._id.type, jour: d._id.jour, total: d.total, count: d.count })),
    ...achAgg.filter((a) => !a._id.stock && !a._id.horsAtelier)
      .map((a) => ({ cle: a._id.famille ? String(a._id.famille) : null, type: "ACHAT_HORS_STOCK", jour: a._id.jour, total: a.total, count: a.count })),
  ];
  // ✅ Charges communes : quote-part de l'Atelier selon la règle de la société (rien si « aucune »)
  //    → dépenses générales (réparties entre familles comme les autres)
  let communes = null;
  if (!opts.sansCommunes) {
    communes = await require("./resultatActivitesService").quotePart(from, to);
    for (const l of communes.lignesAtelier) depenses.push({ cle: null, type: l.type, jour: l.jour, total: l.total, count: l.count, commune: true });
  }
  const achatsStock = achAgg.filter((a) => a._id.stock).reduce((s, a) => s + a.total, 0);

  // Noms des familles citées par des dépenses (même sans réparation sur la période)
  const Famille = require("../models/Famille");
  const nomsFamilles = new Map(reps.filter((r) => r.familleId).map((r) => [r.cle, r.famille]));
  // ✅ Règle de répartition des dépenses générales (société) ; familles à % fixe toujours nommées
  const repartition = await require("./repartitionDepensesService").lire();
  const manquantes = [...new Set([...depenses.map((d) => d.cle), ...(repartition.mode === "fixe" ? repartition.parts.map((x) => x.famille) : [])]
    .filter((c) => c && c !== SANS_FAMILLE && !nomsFamilles.has(c)))];
  if (manquantes.length) {
    const fams = await Famille.find({ _id: { $in: manquantes } }).select("nom").lean();
    fams.forEach((f) => nomsFamilles.set(String(f._id), f.nom));
  }

  return { reps, depenses, achatsStock, nomsFamilles, repartition, communes };
};
exports._baseBenefice = baseBenefice;

/** Totaux d'une base (période complète). */
const totauxBenefice = ({ reps, depenses }) => {
  const sum = (arr, f) => arr.reduce((s, x) => s + (f(x) || 0), 0);
  const dep = (t) => sum(depenses.filter((d) => d.type === t), (d) => d.total);
  const t = {
    ca: sum(reps, (r) => r.ca),
    caTTC: sum(reps, (r) => r.caTTC),
    encaisse: sum(reps, (r) => r.encaisse),
    nb: reps.length,
    coutPieces: sum(reps, (r) => r.coutPieces),
    commissions: sum(reps, (r) => r.commissions),
    // ✅ dépenses directes des dossiers (livrés / clôturés) + pertes constatées : suivent leur opération
    depDossiers: sum(reps, (r) => r.depDossier) + sum(depenses.filter((d) => d.perte), (d) => d.total),
    depReparation: dep("REPARATION") + sum(reps, (r) => r.depDossier),
    depDiverse: dep("DIVERSE"),
    achatsHorsStock: dep("ACHAT_HORS_STOCK"),
    nbDepReparation: sum(depenses.filter((d) => d.type === "REPARATION"), (d) => d.count) + sum(reps, (r) => r.nbDepDossier),
    nbDepDiverse: sum(depenses.filter((d) => d.type === "DIVERSE"), (d) => d.count),
  };
  t.coutsDirects = t.coutPieces + t.commissions + t.depReparation + t.achatsHorsStock;
  t.margeBrute = t.ca - t.coutsDirects;
  t.beneficeNet = t.margeBrute - t.depDiverse;
  t.depensesTotal = t.depReparation + t.depDiverse + t.achatsHorsStock;
  return t;
};

/**
 * ✅ Totaux « clôturé » avec les seules dépenses imputables : par famille, charges de la période
 * (directes + part des générales, calculées sur le réalisé) × ratioCloture(CA clôturé, CA réalisé).
 */
const imputerDepensesCloture = (tc, baseRea, baseClo) => {
  const R = calculFamilles(baseRea);
  const cCa = new Map(calculFamilles(baseClo).familles.map((f) => [f.cle, f.ca || 0]));
  // Charges de la période (hors dépenses des dossiers) × part clôturée ; les dépenses des
  // dossiers clôturés s'ajoutent telles quelles (elles suivent leur dossier)
  const gen = R.familles.reduce((s, f) => s + ((f.depenses_total || 0) - (f.depenses_dossiers || 0)) * ratioCloture(cCa.get(f.cle) || 0, f.ca || 0), 0);
  const doss = tc.depDossiers || 0;
  const baseGen = tc.depensesTotal - doss;
  // Ventilation par type (réparation / diverses / achats) au même prorata
  const k = baseGen > 0 ? gen / baseGen : 0;
  tc.depReparation = (tc.depReparation - doss) * k + doss; tc.depDiverse *= k; tc.achatsHorsStock *= k;
  tc.depensesTotal = gen + doss;
  tc.coutsDirects = tc.coutPieces + tc.commissions + tc.depReparation + tc.achatsHorsStock;
  tc.margeBrute = tc.ca - tc.coutsDirects;
  tc.beneficeNet = tc.margeBrute - tc.depDiverse;
  return tc;
};

/** ✅ Primes sur bénéfice des familles de réparation : déduites du bénéfice net. */
const deduirePrimesFamilles = (t, p) => {
  const primesSvc = require("./primesBeneficeService");
  t.primes = primesSvc.fromM(primesSvc.sommeFamillesM(p));
  t.beneficeNet -= t.primes;
  return t;
};

exports.getBenefice = async (from, to) => {
  const primesSvc = require("./primesBeneficeService");
  const base = await baseBenefice(from, to);
  const t = totauxBenefice(base);
  const pCur = await primesSvc.primesParSource(from, to);
  deduirePrimesFamilles(t, pCur);
  const { reps, depenses, nomsFamilles } = base;
  const nomFamille = (cle) => (cle && cle !== SANS_FAMILLE ? nomsFamilles.get(cle) || "Famille supprimée" : cle === SANS_FAMILLE ? "Non classé" : "Générale (toutes familles)");

  // Période précédente (même calcul) pour les variations
  const prevDates = getPreviousPeriod(from, to);
  const [prevBase, cloBase, prevCloBase] = await Promise.all([
    baseBenefice(prevDates.from, prevDates.to),
    // ✅ Vue « clôturé » : réparations clôturées sur la période (même calcul)
    baseBenefice(from, to, "cloture"),
    baseBenefice(prevDates.from, prevDates.to, "cloture"),
  ]);
  const prev = totauxBenefice(prevBase);
  // ✅ Clôturé : seules les dépenses IMPUTABLES (même règle que le Bénéfice détaillé)
  const tc = imputerDepensesCloture(totauxBenefice(cloBase), base, cloBase);
  const prevC = imputerDepensesCloture(totauxBenefice(prevCloBase), prevBase, prevCloBase);
  const pPrev = await primesSvc.primesParSource(prevDates.from, prevDates.to);
  deduirePrimesFamilles(prev, pPrev);
  deduirePrimesFamilles(tc, pCur);
  deduirePrimesFamilles(prevC, pPrev);
  const primesTotal = primesSvc.fromM(pCur.totalM);
  const variations = {
    ca_total: calcVariation(t.ca, prev.ca),
    depenses_total: calcVariation(t.coutsDirects + t.depDiverse, prev.coutsDirects + prev.depDiverse),
    benefice_net: calcVariation(t.beneficeNet, prev.beneficeNet),
  };

  // Évolution journalière : « dépenses » = tous les coûts (pièces, commissions, dépenses, achats hors stock)
  const evoMap = {};
  const jourRow = (j) => (evoMap[j] = evoMap[j] || { date: j, ca: 0, couts: 0 });
  for (const r of reps) {
    const row = jourRow(r.jour);
    row.ca += r.ca;
    row.couts += r.coutPieces + r.commissions + r.depDossier;
  }
  for (const d of depenses) jourRow(d.jour).couts += d.total;
  const evolution = Object.values(evoMap)
    .sort((a, b) => a.date.localeCompare(b.date))
    .map((d) => ({
      date: d.date,
      ca: Math.round(d.ca * 100) / 100,
      depenses: Math.round(d.couts * 100) / 100,
      benefice: Math.round((d.ca - d.couts) * 100) / 100,
    }));

  // Marge par famille (coûts directs de la famille ; les dépenses générales ne sont pas réparties ici)
  const famMap = new Map();
  const famRow = (cle, nom) => {
    if (!famMap.has(cle)) famMap.set(cle, { famille: nom, ca: 0, nb_reparations: 0, cout_pieces: 0, commissions: 0, depenses_directes: 0 });
    return famMap.get(cle);
  };
  for (const r of reps) {
    const f = famRow(r.cle, r.famille);
    f.ca += r.ca; f.nb_reparations += 1; f.cout_pieces += r.coutPieces; f.commissions += r.commissions;
    f.depenses_directes += r.depDossier;
  }
  for (const d of depenses.filter((x) => x.cle)) famRow(d.cle, nomFamille(d.cle)).depenses_directes += d.total;
  const margeFamille = [...famMap.values()]
    .map((f) => ({ ...f, ca: r3(f.ca), cout_pieces: r3(f.cout_pieces), commissions: r3(f.commissions), depenses_directes: r3(f.depenses_directes), marge: r3(f.ca - f.cout_pieces - f.commissions - f.depenses_directes) }))
    .sort((a, b) => b.ca - a.ca);

  // Dépenses par famille (réparation + diverses + achats hors stock)
  const parFam = new Map();
  for (const d of depenses) {
    const cle = d.cle || "";
    if (!parFam.has(cle)) parFam.set(cle, { famille: nomFamille(d.cle), generale: !d.cle, reparation: 0, diverse: 0, achats_hors_stock: 0, total: 0 });
    const row = parFam.get(cle);
    if (d.type === "REPARATION") row.reparation += d.total;
    else if (d.type === "DIVERSE") row.diverse += d.total;
    else row.achats_hors_stock += d.total;
    row.total += d.total;
  }
  // ✅ Dépenses des dossiers réalisés : dans la famille du dossier (colonne réparation)
  for (const r of reps.filter((x) => x.depDossier)) {
    if (!parFam.has(r.cle)) parFam.set(r.cle, { famille: r.famille, generale: false, reparation: 0, diverse: 0, achats_hors_stock: 0, total: 0 });
    const row = parFam.get(r.cle);
    row.reparation += r.depDossier; row.total += r.depDossier;
  }
  const depensesParFamille = [...parFam.values()]
    .map((x) => ({ ...x, reparation: r3(x.reparation), diverse: r3(x.diverse), achats_hors_stock: r3(x.achats_hors_stock), total: r3(x.total) }))
    .sort((a, b) => b.total - a.total);

  // Top 5 réparations (prix)
  const topRentables = await Reparation.aggregate([
    { $match: buildMatch(from, to) },
    { $sort: { prix: -1, numero: 1 } },
    { $limit: 5 }, // ✅ jointures sur 5 lignes seulement (tri départagé par numéro)
    { $lookup: { from: "categories", localField: "categorie", foreignField: "_id", as: "cat" } },
    { $unwind: { path: "$cat", preserveNullAndEmptyArrays: true } },
    { $lookup: { from: "marques", localField: "marque", foreignField: "_id", as: "marque" } },
    { $unwind: { path: "$marque", preserveNullAndEmptyArrays: true } },
    {
      $project: {
        _id: 0, numero: 1, prix: { $ifNull: ["$prix", 0] },
        categorie: { $ifNull: ["$cat.nom", "—"] }, marque: { $ifNull: ["$marque.nom", "—"] },
        date: { $ifNull: ["$dateReception", "$createdAt"] },
      },
    },
    { $sort: { prix: -1 } },
    { $limit: 5 },
  ]);

  // Top 5 dépenses (réparation + diverses), avec la famille
  const start = new Date(from);
  const end = new Date(to + "T23:59:59.999Z");
  const topDepenses = await Depense.aggregate([
    { $match: { isDeleted: false, statut: { $ne: "annulee" }, type: { $in: ["REPARATION", "DIVERSE"] }, affectation: { $ne: "COMMERCE" }, dateDepense: { $gte: start, $lte: end } } },
    { $lookup: { from: "familles", localField: "famille", foreignField: "_id", as: "fam" } },
    { $unwind: { path: "$fam", preserveNullAndEmptyArrays: true } },
    {
      $project: {
        _id: 0, numero: 1, montant: 1, type: 1, dateDepense: 1,
        famille: { $ifNull: ["$fam.nom", ""] },
        fournisseur: { $ifNull: ["$fournisseur", "—"] },
        categorieDiverse: { $ifNull: ["$categorieDiverse", "—"] },
        motifDiverse: { $ifNull: ["$motifDiverse", ""] },
        factureNumero: { $ifNull: ["$factureNumero", ""] },
      },
    },
    { $sort: { montant: -1 } },
    { $limit: 5 },
  ]);

  const m2 = (n) => Math.round((n || 0) * 100) / 100;
  // ✅ Vente occasion : bénéfice à part (même règle que l'onglet Vente occasion), ajouté au total
  const occ = await require("./statsOccasionService").beneficeResume(from, to);
  return {
    occasion: occ,
    benefice_total_avec_occasion: m2(t.beneficeNet + occ.benefice - primesTotal),
    // ✅ Primes sur bénéfice déduites (familles de réparation / vente occasion / total)
    primes_familles: m2(t.primes),
    primes_occasion: m2(occ.primes),
    primes_total: m2(primesTotal),
    primes: m2(t.primes + (occ.primes || 0) + primesTotal),
    ca_total_avec_occasion: m2(t.ca + occ.ca),
    // ---- KPI principaux ----
    ca_total: m2(t.ca), // HT
    ca_ttc: m2(t.caTTC),
    tva_collectee: m2(t.caTTC - t.ca),
    cout_pieces: m2(t.coutPieces),
    commissions: m2(t.commissions),
    depenses_reparation: m2(t.depReparation),
    depenses_dossiers: m2(t.depDossiers), // ✅ dont dépenses directes des dossiers livrés
    depenses_diverse: m2(t.depDiverse),
    achats_hors_stock: m2(t.achatsHorsStock),
    achats_stock_periode: m2(base.achatsStock), // information : comptés via les pièces consommées
    depenses_total: m2(t.depensesTotal),
    couts_directs: m2(t.coutsDirects),
    nb_dep_reparation: t.nbDepReparation,
    nb_dep_diverse: t.nbDepDiverse,

    marge_brute: m2(t.margeBrute),
    benefice_net: m2(t.beneficeNet),
    taux_marge_brute: t.ca > 0 ? Math.round((t.margeBrute / t.ca) * 1000) / 10 : 0,
    taux_marge_nette: t.ca > 0 ? Math.round((t.beneficeNet / t.ca) * 1000) / 10 : 0,

    panier_moyen: t.nb > 0 ? m2(t.ca / t.nb) : 0,
    cout_moyen_reparation: t.nb > 0 ? m2(t.coutsDirects / t.nb) : 0,
    nb_reparations: t.nb,
    encaissements: m2(t.encaisse),

    variations,
    // ---- Réparations CLÔTURÉES sur la période (sorties réparées et payées) ----
    //      bénéfice = revenu − pièces − commissions de ces réparations − dépenses de la période
    cloture: {
      nb_reparations: tc.nb,
      revenu: m2(tc.ca), // HT
      revenu_ttc: m2(tc.caTTC),
      encaisse: m2(tc.encaisse),
      cout_pieces: m2(tc.coutPieces),
      commissions: m2(tc.commissions),
      depenses_total: m2(tc.depensesTotal),
      depenses_dossiers: m2(tc.depDossiers),
      marge_brute: m2(tc.margeBrute),
      benefice: m2(tc.beneficeNet),
      taux_marge_nette: tc.ca > 0 ? Math.round((tc.beneficeNet / tc.ca) * 1000) / 10 : 0,
      variations: {
        revenu: calcVariation(tc.ca, prevC.ca),
        benefice: calcVariation(tc.beneficeNet, prevC.beneficeNet),
      },
    },
    evolution,
    marge_par_famille: margeFamille,
    depenses_par_famille: depensesParFamille,
    top_rentables: topRentables,
    top_depenses: topDepenses,
    // ✅ Indicateur indépendant (§1.6) : hors CA réalisé
    reparees_non_livrees: await reparesNonLivres(from, to),
  };
};

// ============================================================
// 8. ✅ BÉNÉFICE DÉTAILLÉ PAR FAMILLE (et par catégorie)
// ------------------------------------------------------------
// ✅ BÉNÉFICE DÉTAILLÉ (cahier des charges « Statistiques et calcul des commissions »)
// Par famille et catégorie :
//   marge directe          = CA − coût des pièces
//   charges hors comm.     = dépenses de la famille + quote-part des dépenses générales
//   bénéfice net           = marge directe − charges hors commissions
//   bénéfice net clôturé   = même calcul sur les réparations CLÔTURÉES de la période
//                            (sorties réparées, livrées et entièrement payées)
//   primes et commissions  = commissions des réparations (pièces / interventions)
//                            + commissions mensuelles sur bénéfice + primes sur bénéfice
//   bénéfice final         = bénéfice net − primes et commissions
//   bénéfice final clôturé = bénéfice net clôturé − commissions imputables aux
//                            réparations clôturées (leurs commissions, commissions sur
//                            bénéfice clôturé, primes sur bénéfice clôturé)
// Charges et commissions restent distinctes : aucune double déduction.
// Vente occasion : famille à part (ses catégories), primes = ses seules « commissions ».
// ------------------------------------------------------------
exports.getBeneficeFamilles = async (from, to) => {
  const [rec, clo] = await Promise.all([baseBenefice(from, to), baseBenefice(from, to, "cloture")]);
  // Familles / catégories qui n'ont que des clôtures sur la période : lignes à zéro côté réalisé
  const enPlus = new Map();
  for (const r of clo.reps) {
    if (!enPlus.has(r.cle)) enPlus.set(r.cle, { nom: r.famille, categories: new Set() });
    enPlus.get(r.cle).categories.add(r.categorie);
  }
  const R = calculFamilles(rec, enPlus);
  const C = calculFamilles(clo);

  // ✅ Dépenses IMPUTABLES au clôturé (cahier complémentaire §1.3 / §1.5) : les charges de la
  //    famille sur la période (directes + part des générales) × part de son CA réalisé qui est
  //    clôturée. Les catégories reçoivent cette charge au prorata de leur CA clôturé.
  const resume = (x, dep = 0) => {
    const marge = x?.marge_directe || 0;
    const benef = r3(marge - dep);
    return {
      nb_cloturees: x?.nb_reparations || 0,
      ca_cloture: x?.ca || 0,
      marge_cloture: marge,
      depenses_cloture: r3(dep),
      benefice_cloture: benef, // bénéfice NET clôturé (hors commissions)
      taux_benefice_cloture: pct(benef, x?.ca || 0),
      commissions_cloture: x?.commissions || 0, // commissions des réparations clôturées
    };
  };
  const cParCle = new Map(C.familles.map((f) => [f.cle, f]));
  let familles = R.familles.map((f) => {
    const c = cParCle.get(f.cle);
    const cats = new Map((c?.categories || []).map((x) => [x.categorie, x]));
    // charges générales / de la famille × part clôturée + dépenses des dossiers clôturés (exactes)
    const genC = ((f.depenses_total || 0) - (f.depenses_dossiers || 0)) * ratioCloture(c?.ca || 0, f.ca || 0);
    const depC = genC + (c?.depenses_dossiers || 0);
    const depCat = (x) => (x ? ((c?.ca || 0) > 0 ? (genC * (x.ca || 0)) / c.ca : 0) + (x.depenses_dossiers || 0) : 0);
    return {
      ...f,
      ...resume(c, depC),
      categories: f.categories.map((cat) => { const x = cats.get(cat.categorie); return { ...cat, ...resume(x, depCat(x)) }; }),
    };
  });

  // Primes sur bénéfice (Rémunération) et familles qui n'ont qu'une prime sur la période
  const primesSvc = require("./primesBeneficeService");
  const pr = await primesSvc.primesParSource(from, to);
  const zeroLigne = () => Object.fromEntries(Object.entries({ ...R.totaux, ...resume(null) }).map(([k, v]) => [k, typeof v === "number" ? 0 : v]));

  // ✅ Commissions mensuelles sur bénéfice (règles « % du bénéfice net / net clôturé »),
  //    datées dans la période, imputées aux familles / catégories de leur règle
  const Commission = require("../models/Commission");
  const CategorieModel = require("../models/Categorie");
  const comBen = await Commission.find({
    sourceType: "BENEFICE_NET", statut: { $in: ["calculee", "validee"] },
    dateSource: { $gte: new Date(from), $lte: new Date(`${to}T23:59:59.999Z`) },
  }).select("montant details regleSnapshot").lean();
  const idsCat = new Set();
  const idsFam = new Set();
  for (const c of comBen) {
    const d = c.details || {};
    for (const x of [d.categorie, ...(d.categories || [])]) if (x) idsCat.add(String(x));
    for (const x of [d.famille, ...(d.familles || [])]) if (x) idsFam.add(String(x));
  }
  const catInfo = new Map((await CategorieModel.find({ _id: { $in: [...idsCat] } }).select("nom famille").lean())
    .map((c) => [String(c._id), { nom: c.nom, famille: c.famille ? String(c.famille) : SANS_FAMILLE }]));
  const manquantes = new Set([...pr.familles.keys()]);
  for (const id of idsFam) manquantes.add(id);
  for (const c of catInfo.values()) manquantes.add(c.famille);
  // Primes « sélection » sur une catégorie : sa famille et sa ligne restent visibles
  const catsPrimes = [...(pr.categoriesRep || new Map()).values()]
    .filter((x) => x.famille && x.famille !== "null").map((x) => ({ nom: x.nom, famille: x.famille }));
  for (const c of catsPrimes) manquantes.add(c.famille);
  const absentes = [...manquantes].filter((cle) => cle !== SANS_FAMILLE && !familles.some((f) => f.cle === cle));
  if (absentes.length) {
    const FamilleModel = require("../models/Famille");
    const noms = new Map((await FamilleModel.find({ _id: { $in: absentes } }).select("nom").lean()).map((x) => [String(x._id), x.nom]));
    for (const cle of absentes) familles.push({ cle, famille: noms.get(cle) || "Famille supprimée", ...zeroLigne(), part_ca: 0, categories: [] });
  }
  for (const c of [...catInfo.values(), ...catsPrimes]) {
    const f = familles.find((x) => x.cle === c.famille);
    if (f && !f.categories.some((x) => x.categorie === c.nom)) f.categories.push({ categorie: c.nom, ...zeroLigne() });
  }

  // Répartition d'un montant (millimes) entre des lignes : au prorata du bénéfice clôturé
  // positif, sinon du CA (clôturé puis reçu), sinon à parts égales ; reste d'arrondi sur la 1re
  const repartir = (lignes, m) => {
    if (!lignes.length || !m) return lignes.map(() => 0);
    const poidsDe = [(l) => Math.max(0, l.benefice_cloture || 0), (l) => l.ca_cloture || 0, (l) => l.ca || 0, () => 1];
    let poids = [];
    for (const p of poidsDe) { poids = lignes.map(p); if (poids.some((x) => x > 0)) break; }
    const tot = poids.reduce((s, x) => s + x, 0);
    const parts = poids.map((x) => Math.trunc((m * x) / tot));
    parts[0] += m - parts.reduce((s, x) => s + x, 0);
    return parts;
  };
  const comFam = new Map(); // cle famille → { tout, clo } (millimes)
  const comCat = new Map(); // `${cle}|${nom}` → { tout, clo }
  const ajouter = (map, k, m, clo) => {
    const x = map.get(k) || { tout: 0, clo: 0 };
    x.tout += m; if (clo) x.clo += m;
    map.set(k, x);
  };
  // Une famille reçoit m : ses catégories au même prorata
  const versFamille = (f, m, clo) => {
    ajouter(comFam, f.cle, m, clo);
    const cats = f.categories;
    repartir(cats, m).forEach((p, i) => ajouter(comCat, `${f.cle}|${cats[i].categorie}`, p, clo));
  };
  const toMm = (v) => Math.round((Number(v) || 0) * 1000);
  let comBenTotalM = 0;
  let comBenCloM = 0;
  for (const c of comBen) {
    const m = toMm(c.montant);
    const d = c.details || {};
    // base « benefice_net » = bénéfice net CLÔTURÉ (règles existantes) ; « benefice_net_periode » = réparations réalisées (sorties réparées)
    const clo = c.regleSnapshot?.base !== "benefice_net_periode";
    comBenTotalM += m; if (clo) comBenCloM += m;
    const cats = [...new Set([d.categorie, ...(d.categories || [])].filter(Boolean).map(String))]
      .map((id) => catInfo.get(id)).filter(Boolean);
    const fams = [...new Set([d.famille, ...(d.familles || [])].filter(Boolean).map(String))];
    if (cats.length) {
      const lignes = cats.map((ci) => {
        const f = familles.find((x) => x.cle === ci.famille);
        return { f, cat: f?.categories.find((x) => x.categorie === ci.nom) };
      }).filter((x) => x.f && x.cat);
      repartir(lignes.map((x) => x.cat), m).forEach((p, i) => {
        ajouter(comFam, lignes[i].f.cle, p, clo);
        ajouter(comCat, `${lignes[i].f.cle}|${lignes[i].cat.categorie}`, p, clo);
      });
    } else {
      const cibles = fams.length ? familles.filter((f) => fams.includes(f.cle)) : familles;
      repartir(cibles, m).forEach((p, i) => versFamille(cibles[i], p, clo));
    }
  }

  // Ligne finale : primes et commissions, bénéfice final (et clôturé)
  const finale = (row, comM, primes) => {
    const comTout = r3((row.commissions || 0) + (comM?.tout || 0) / 1000 + primes);
    const comClo = r3((row.commissions_cloture || 0) + (comM?.clo || 0) / 1000 + primes);
    const fin = r3((row.benefice || 0) - comTout);
    const finC = r3((row.benefice_cloture || 0) - comClo);
    return {
      ...row,
      charges_hors_commissions: row.depenses_total || 0,
      commissions_benefice: r3((comM?.tout || 0) / 1000),
      primes: r3(primes),
      primes_commissions: comTout,
      primes_commissions_cloture: comClo,
      benefice_final: fin,
      taux_benefice_final: pct(fin, row.ca),
      benefice_final_cloture: finC,
      taux_benefice_final_cloture: pct(finC, row.ca_cloture),
    };
  };
  // Primes « sélection » sur une catégorie précise : imputées à cette catégorie (et à sa famille)
  const primesCat = new Map(); // `${cle}|${nom}` → M
  for (const x of (pr.categoriesRep || new Map()).values()) {
    const k = `${x.famille && x.famille !== "null" ? x.famille : SANS_FAMILLE}|${x.nom}`;
    primesCat.set(k, (primesCat.get(k) || 0) + x.m);
  }
  familles = familles.map((f) => {
    const pFamM = pr.familles.get(f.cle) || 0; // prime sur toute la famille : catégories au prorata
    const pCats = repartir(f.categories, pFamM);
    const directM = (c) => primesCat.get(`${f.cle}|${c.categorie}`) || 0;
    const p = (pFamM + f.categories.reduce((t, c) => t + directM(c), 0)) / 1000;
    return {
      ...finale(f, comFam.get(f.cle), p),
      categories: f.categories
        .map((c, i) => finale(c, comCat.get(`${f.cle}|${c.categorie}`), (pCats[i] + directM(c)) / 1000))
        .sort((a, b) => b.benefice_final - a.benefice_final),
    };
  }).sort((a, b) => b.benefice_final - a.benefice_final);
  const primesFamilles = primesSvc.fromM(primesSvc.sommeFamillesM(pr));
  const primesTotal = primesSvc.fromM(pr.totalM);

  // ✅ Vente occasion : famille à part (ses catégories). Ses primes sont ses seules « commissions ».
  //    Bénéfice net : appareils REMIS au client dans la période ;
  //    net clôturé : ventes remises ET soldées (reste 0) dans la période.
  const statsOcc = require("./statsOccasionService");
  const [occ, occC] = await Promise.all([
    statsOcc.beneficeParCategorie(from, to),
    statsOcc.beneficeParCategorie(from, to, {}, { mode: "cloture" }),
  ]);
  const cloDe = new Map(occC.categories.map((c) => [c.cle, c]));
  const VIDE = { nb: 0, ca: 0, marge: 0, depenses: 0, benefice: 0, primes: 0 };
  // Catégories qui n'ont que des ventes clôturées (remises avant la période, soldées pendant)
  for (const c of occC.categories) {
    if (!occ.categories.some((x) => x.cle === c.cle)) {
      occ.categories.push({ ...c, nb: 0, ca: 0, encaisse: 0, reste: 0, cout_appareils: 0, frais_apres_vente: 0, marge: 0, taux_marge: 0, benefice: -(c.depenses || 0) - (c.primes || 0), nb_sans_cout: 0, ca_sans_cout: 0 });
    }
  }
  const ligneOcc = (x, cl = VIDE) => {
    const net = r3(x.benefice + (x.primes || 0)); // bénéfice net = avant primes
    const netC = r3((cl.benefice || 0) + (cl.primes || 0));
    return finale({
      nb_reparations: x.nb, ca: x.ca, encaisse: x.encaisse, reste: x.reste, part_ca: null,
      cout_pieces: r3(x.cout_appareils + x.frais_apres_vente), commissions: 0,
      marge_directe: x.marge, taux_marge_directe: x.taux_marge,
      depenses_directes: x.depenses, depenses_generales: 0,
      depenses_reparation: 0, depenses_diverse: 0, achats_hors_stock: 0, depenses_total: x.depenses,
      benefice: net, taux_benefice: pct(net, x.ca),
      panier_moyen: x.nb > 0 ? r3(x.ca / x.nb) : 0, benefice_moyen: x.nb > 0 ? r3(net / x.nb) : 0,
      pieces_sans_cout: 0, nb_sans_cout: x.nb_sans_cout, ca_sans_cout: x.ca_sans_cout,
      nb_cloturees: cl.nb || 0, ca_cloture: cl.ca || 0, marge_cloture: cl.marge || 0, depenses_cloture: cl.depenses || 0,
      benefice_cloture: netC, taux_benefice_cloture: pct(netC, cl.ca || 0), commissions_cloture: 0,
    }, null, x.primes || 0);
  };
  const avecOccasion = occ.totaux.nb > 0 || occ.totaux.nb_sans_cout > 0 || occ.totaux.depenses !== 0 || occ.totaux.primes !== 0 || occC.totaux.nb > 0;
  const familleOccasion = avecOccasion ? {
    cle: "VENTE_OCCASION", famille: "VENTE OCCASION", occasion: true,
    ...ligneOcc(occ.totaux, occC.totaux),
    categories: occ.categories.map((c) => ({ cle: c.cle, categorie: c.categorie, ...ligneOcc(c, cloDe.get(c.cle)) }))
      .sort((a, b) => b.benefice_final - a.benefice_final),
  } : null;

  const totC = C.totaux;
  const depClotureTotal = familles.reduce((s, f) => s + (f.depenses_cloture || 0), 0);
  const totaux = finale({ ...R.totaux, ...resume(totC, depClotureTotal) }, { tout: comBenTotalM, clo: comBenCloM }, primesFamilles);
  const somme = (k) => r3((totaux[k] || 0) + (familleOccasion?.[k] || 0));
  let totauxAvecOccasion = null;
  if (familleOccasion || primesTotal) {
    const ca = somme("ca");
    const caC = somme("ca_cloture");
    const benef = somme("benefice");
    const benefC = somme("benefice_cloture");
    const comTout = r3(somme("primes_commissions") + primesTotal);
    const comClo = r3(somme("primes_commissions_cloture") + primesTotal);
    totauxAvecOccasion = {
      nb_reparations: totaux.nb_reparations + (familleOccasion?.nb_reparations || 0),
      ca, encaisse: somme("encaisse"), reste: somme("reste"), part_ca: null,
      cout_pieces: somme("cout_pieces"), commissions: somme("commissions"), marge_directe: somme("marge_directe"),
      taux_marge_directe: pct(somme("marge_directe"), ca),
      depenses_directes: somme("depenses_directes"), depenses_generales: somme("depenses_generales"),
      depenses_total: somme("depenses_total"), charges_hors_commissions: somme("charges_hors_commissions"),
      benefice: benef, taux_benefice: pct(benef, ca),
      nb_cloturees: totaux.nb_cloturees + (familleOccasion?.nb_cloturees || 0), ca_cloture: caC,
      marge_cloture: somme("marge_cloture"), depenses_cloture: somme("depenses_cloture"),
      benefice_cloture: benefC, taux_benefice_cloture: pct(benefC, caC),
      commissions_benefice: somme("commissions_benefice"),
      primes: r3(somme("primes") + primesTotal), primes_total: primesTotal,
      primes_commissions: comTout, primes_commissions_cloture: comClo,
      benefice_final: r3(benef - comTout), taux_benefice_final: pct(benef - comTout, ca),
      benefice_final_cloture: r3(benefC - comClo), taux_benefice_final_cloture: pct(benefC - comClo, caC),
    };
  }
  return {
    periode: { from, to }, ...R, totaux, familles,
    // ✅ Charges communes Atelier / Commerce : quote-part comprise dans les dépenses générales
    charges_communes: rec.communes ? { total: rec.communes.total, atelier: rec.communes.atelier, commerce: rec.communes.commerce, non_reparti: rec.communes.non_reparti, mois: rec.communes.mois } : null,
    famille_occasion: familleOccasion,
    totaux_avec_occasion: totauxAvecOccasion,
    primes: { familles: primesFamilles, occasion: familleOccasion?.primes || 0, total: primesTotal, nb: pr.nb,
      // ✅ dont commissions des règles communes (part Atelier) ; part Commerce : onglet Résultat
      commissions_regles: primesSvc.fromM(pr.reglesAtelierM || 0) },
    commissions_benefice: { total: r3(comBenTotalM / 1000), cloture: r3(comBenCloM / 1000), nb: comBen.length },
    // ✅ Indicateur indépendant (§1.6) : réparés non livrés, hors CA réalisé
    reparees_non_livrees: await reparesNonLivres(from, to),
  };
};

/**
 * ✅ RÉPARÉS NON LIVRÉS (cahier complémentaire §1.6) — indicateur indépendant, situation actuelle :
 * nombre d'appareils réparés encore à l'atelier, CA potentiel, coût des pièces engagées,
 * marge directe potentielle, par famille et catégorie. Jamais inclus dans le CA réalisé.
 */
const reparesNonLivres = async (from, to) => {
  const { reps } = await baseBenefice(from, to, "potentiel");
  const maintenant = Date.now();
  const vide = () => ({ nb: 0, ca: 0, ca_ttc: 0, cout_pieces: 0, encaisse: 0, plus_30j: 0, engagees: 0 });
  const add = (a, r) => {
    a.nb += 1; a.ca += r.ca; a.ca_ttc += r.caTTC; a.cout_pieces += r.coutPieces; a.encaisse += r.encaisse;
    a.engagees += r.depDossier || 0; // ✅ dépenses directes déjà payées, en attente de la livraison
    if (r.jour && maintenant - new Date(r.jour).getTime() > 30 * 86400000) a.plus_30j += 1;
  };
  const fin = (a) => {
    const marge = a.ca - a.cout_pieces;
    return {
      nb: a.nb, ca: r3(a.ca), ca_ttc: r3(a.ca_ttc), cout_pieces: r3(a.cout_pieces),
      marge_directe: r3(marge), taux_marge_directe: pct(marge, a.ca),
      depenses_engagees: r3(a.engagees), resultat_potentiel: r3(marge - a.engagees),
      encaisse: r3(a.encaisse), reste: r3(Math.max(0, a.ca_ttc - a.encaisse)), plus_30j: a.plus_30j,
    };
  };
  const tot = vide();
  const fams = new Map();
  for (const r of reps) {
    add(tot, r);
    if (!fams.has(r.cle)) fams.set(r.cle, { nom: r.famille, acc: vide(), cats: new Map() });
    const f = fams.get(r.cle);
    add(f.acc, r);
    if (!f.cats.has(r.categorie)) f.cats.set(r.categorie, vide());
    add(f.cats.get(r.categorie), r);
  }
  return {
    ...fin(tot),
    familles: [...fams.entries()].map(([cle, f]) => ({
      cle, famille: f.nom, ...fin(f.acc),
      categories: [...f.cats.entries()].map(([categorie, a]) => ({ categorie, ...fin(a) })).sort((x, y) => y.ca - x.ca),
    })).sort((x, y) => y.ca - x.ca),
  };
};
exports.reparesNonLivres = reparesNonLivres;

/** Bénéfice par famille / catégorie d'une base (enPlus : familles à afficher même sans réparation). */
const calculFamilles = (base, enPlus = new Map()) => {
  const { reps, depenses, nomsFamilles } = base;
  const repartition = base.repartition || { mode: "ca", parts: [] };

  const vide = () => ({ nb: 0, ca: 0, caTTC: 0, encaisse: 0, cout_pieces: 0, commissions: 0, pieces_sans_cout: 0, dep_dossier: 0 });
  const add = (acc, r) => {
    acc.nb += 1; acc.ca += r.ca; acc.caTTC += r.caTTC; acc.encaisse += r.encaisse;
    acc.cout_pieces += r.coutPieces; acc.commissions += r.commissions; acc.pieces_sans_cout += r.piecesSansCout;
    acc.dep_dossier += r.depDossier || 0;
  };
  const videDep = () => ({ reparation: 0, diverse: 0, achats: 0 });
  const addDep = (acc, d) => {
    if (d.type === "REPARATION") acc.reparation += d.total;
    else if (d.type === "DIVERSE") acc.diverse += d.total;
    else acc.achats += d.total;
  };

  const familles = new Map();
  const famille = (cle, nom) => {
    if (!familles.has(cle)) familles.set(cle, { nom, ...vide(), dep: videDep(), categories: new Map() });
    return familles.get(cle);
  };
  const total = vide();
  for (const r of reps) {
    const f = famille(r.cle, r.famille);
    if (!f.categories.has(r.categorie)) f.categories.set(r.categorie, vide());
    add(f, r); add(f.categories.get(r.categorie), r); add(total, r);
  }
  for (const [cle, x] of enPlus) {
    const f = famille(cle, x.nom);
    for (const cat of x.categories) if (!f.categories.has(cat)) f.categories.set(cat, vide());
  }
  // Dépenses rattachées à une famille (même si elle n'a aucune réparation sur la période)
  const generales = videDep();
  const directesTotal = videDep();
  for (const d of depenses) {
    // ✅ Perte constatée : coût exact de sa famille et de sa catégorie (comme une dépense de dossier)
    if (d.perte) {
      const f = famille(d.cle, nomsFamilles.get(d.cle) || "Non classé");
      if (!f.categories.has(d.categorie)) f.categories.set(d.categorie, vide());
      f.dep_dossier += d.total; f.categories.get(d.categorie).dep_dossier += d.total; total.dep_dossier += d.total;
      continue;
    }
    if (!d.cle) { addDep(generales, d); continue; }
    addDep(famille(d.cle, nomsFamilles.get(d.cle) || "Famille supprimée").dep, d);
    addDep(directesTotal, d);
  }

  // Clé de répartition des dépenses générales : CA (ou nombre de réparations si CA = 0)
  const parCA = total.ca > 0;
  const part = (x, ref = total) => (ref.ca > 0 ? x.ca / ref.ca : ref.nb > 0 ? x.nb / ref.nb : 0);
  // ✅ Règle de la société : prorata du CA, parts égales (familles actives) ou % fixes
  if (repartition.mode === "fixe") for (const x of repartition.parts) famille(x.famille, nomsFamilles.get(x.famille) || "Famille supprimée");
  const actives = [...familles.values()].filter((f) => f.nb > 0).length;
  const pctFixe = new Map((repartition.parts || []).map((x) => [x.famille, x.pct / 100]));
  const partGen = (cle, f) => {
    if (repartition.mode === "fixe") return pctFixe.get(cle) || 0;
    if (repartition.mode === "egal" && actives > 0) return f.nb > 0 ? 1 / actives : 0;
    return part(f);
  };
  const modeEffectif = repartition.mode === "egal" && !actives ? "ca" : repartition.mode;

  const finaliser = (x, p, dir, pGen = p) => {
    const gen = { reparation: generales.reparation * pGen, diverse: generales.diverse * pGen, achats: generales.achats * pGen };
    // ✅ dépenses directes = celles de la famille + celles des dossiers (exactes, par catégorie)
    const depDirectes = dir.reparation + dir.diverse + dir.achats + (x.dep_dossier || 0);
    const depGenerales = gen.reparation + gen.diverse + gen.achats;
    // ✅ Marge directe = CA − pièces ; les commissions sont une colonne à part (bénéfice final)
    const margeDirecte = x.ca - x.cout_pieces;
    const benefice = margeDirecte - depDirectes - depGenerales;
    return {
      nb_reparations: x.nb,
      ca: r3(x.ca),
      encaisse: r3(x.encaisse),
      reste: r3(Math.max(0, x.caTTC - x.encaisse)), // encaissements TTC
      part_ca: Math.round(p * 1000) / 10,
      part_generales: Math.round(pGen * 1000) / 10, // part des dépenses générales reçue
      cout_pieces: r3(x.cout_pieces),
      commissions: r3(x.commissions),
      marge_directe: r3(margeDirecte),
      taux_marge_directe: pct(margeDirecte, x.ca),
      depenses_directes: r3(depDirectes),
      depenses_generales: r3(depGenerales),
      depenses_dossiers: r3(x.dep_dossier || 0),
      depenses_reparation: r3(dir.reparation + gen.reparation + (x.dep_dossier || 0)),
      depenses_diverse: r3(dir.diverse + gen.diverse),
      achats_hors_stock: r3(dir.achats + gen.achats),
      depenses_total: r3(depDirectes + depGenerales),
      benefice: r3(benefice),
      taux_benefice: pct(benefice, x.ca),
      panier_moyen: x.nb > 0 ? r3(x.ca / x.nb) : 0,
      benefice_moyen: x.nb > 0 ? r3(benefice / x.nb) : 0,
      pieces_sans_cout: x.pieces_sans_cout,
    };
  };
  const scale = (dep, k) => ({ reparation: dep.reparation * k, diverse: dep.diverse * k, achats: dep.achats * k });

  const lignes = [...familles.entries()]
    .map(([cle, f]) => {
      const p = part(f);
      const pg = partGen(cle, f);
      return {
        cle,
        famille: f.nom,
        ...finaliser(f, p, f.dep, pg),
        categories: [...f.categories.entries()]
          .map(([cat, c]) => {
            const k = part(c, f); // part de la catégorie dans sa famille (CA)
            return { categorie: cat, ...finaliser(c, p * k, scale(f.dep, k), pg * k) };
          })
          .sort((a, b) => b.benefice - a.benefice),
      };
    })
    .sort((a, b) => b.benefice - a.benefice);

  return {
    cle_repartition: modeEffectif === "ca" ? (parCA ? "ca" : "nb_reparations") : modeEffectif,
    repartition_depenses: repartition,
    depenses_a_repartir: {
      reparation: r3(generales.reparation),
      diverse: r3(generales.diverse),
      achats_hors_stock: r3(generales.achats),
      total: r3(generales.reparation + generales.diverse + generales.achats),
    },
    depenses_directes: r3(directesTotal.reparation + directesTotal.diverse + directesTotal.achats + total.dep_dossier),
    totaux: finaliser(total, 1, directesTotal), // = bénéfice net de l'onglet Bénéfices
    familles: lignes,
  };
};
