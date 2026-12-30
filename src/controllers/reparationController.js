const Reparation = require('../models/Reparation');
const Client = require('../models/Client');
const Status = require('../models/Status');
const Marque = require('../models/Marque');
const Modele = require('../models/Modele');
const Panne = require('../models/Panne');
const Categorie = require('../models/Categorie');
const Stock = require('../models/Stock');
const MouvementStock = require('../models/MouvementStock');
const logger = require('../config/logger');
const valorisation = require('../services/valorisationService');
const commissionService = require('../services/commissionService');
const { getParametres } = require('../services/atelierService');
const pdfService = require('../services/pdfService');
const smsService = require('../services/smsService');
const { identiteBoutique } = require('../services/identiteBoutique');
const venteService = require('../services/venteService');
const accordClient = require('../services/accordClientService');

// ✅ Statuts : libellés normalisés (accents, tirets, réparé/réparée...)
const { isStatutNonRepare, doitEtreCloturee } = require('../utils/statutReparation');

const OBJECTID_FIELDS_TO_CLEAN = [
  'marque', 'modele', 'reparateur', 'reparateurSAV', 'prisEnChargePar',
  'representant', 'categorie', 'objet', 'client', 'status',
];

// ============================================================
// ✅ HELPERS
// ============================================================
function escapeRegex(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// ✅ Code secret du lien de suivi : créé à la demande pour les dossiers antérieurs
async function assurerSuiviToken(rep) {
  if (!rep || rep.suiviToken) return;
  const token = require('crypto').randomBytes(12).toString('base64url');
  await Reparation.updateOne({ _id: rep._id, suiviToken: { $exists: false } }, { $set: { suiviToken: token } });
  const r = await Reparation.findById(rep._id).select('suiviToken').lean();
  rep.suiviToken = r?.suiviToken;
}

// ✅ Mode de paiement d'un acompte (espèces par défaut)
const MODES_ACOMPTE = ['ESPECES', 'CHEQUE', 'TRAITE', 'VIREMENT', 'CARTE', 'AUTRE'];
const modeAcompteValide = (m) => (MODES_ACOMPTE.includes(m) ? m : 'ESPECES');

// ✅ Prix « à définir » (après diagnostic) : la sortie (réparé ou non) attend le prix
const { etapeReparation, normLabel } = require('../utils/etapeReparation');
const MSG_PRIX_A_DEFINIR = 'Prix à définir : saisissez le prix de la réparation avant la sortie (0 si rien n\'est facturé).';
const sortieInterdite = (rep, statusLabel) => Boolean(rep?.prixADefinir) && etapeReparation(statusLabel) === 'livree';
// ✅ Limite de crédit client par employé : sortir un appareil avec un reste à payer = accorder un crédit
const creditEmploye = require('../services/creditEmployeService');
const resteReparation = (rep) => Math.max(0, Math.round((computePrixTotal(rep) - (Number(rep.acompte) || 0)) * 1000) / 1000);
const userIdDe = (req) => req.user?._id || req.user?.id;
/** Passage en sortie avec un reste : refus 409 si la limite de l'employé est dépassée (true = réponse envoyée). */
const refusCreditSortie = async (req, res, rep, ancienLabel, nouveauLabel) => {
  if (etapeReparation(nouveauLabel) !== 'livree' || (ancienLabel && etapeReparation(ancienLabel) === 'livree')) return false;
  try {
    await creditEmploye.verifier({ userId: userIdDe(req), montant: resteReparation(rep), ref: rep._id });
    return false;
  } catch (e) {
    if (e.code !== 'PLAFOND_CREDIT') throw e;
    res.status(409).json({ success: false, code: e.code, message: e.message });
    return true;
  }
};
// ============================================================
// ✅ Réparateur obligatoire et livraison (« Pris en charge par ») :
//    - « Réparé » / « Non réparé » (et SAV) : réparateur obligatoire, repris du technicien
//      « Pris en charge par » s'il n'est pas choisi (noté dans l'historique) ;
//    - pas de sortie (livraison) directement depuis « En cours » : passer d'abord par Réparé / Non réparé ;
//    - SAV : même règle avec le réparateur SAV.
//    Seulement quand le statut CHANGE (les anciennes fiches ne sont pas bloquées pour autre chose).
// ============================================================
const champReparateurDe = (label) => (/SAV/.test(normLabel(label)) ? 'reparateurSAV' : 'reparateur');
const MSG_ENCORE_EN_COURS = "Ce téléphone est encore « En cours » : indiquez d'abord s'il est réparé ou non réparé, et par qui, avant de le rendre au client.";
/** Refus { status, body } ou null. dejaSuivi(champ) : le champ est déjà noté par l'historique de la modification. */
const regleReparateur = (rep, ancienLabel, nouveauLabel, userId, dejaSuivi = () => false) => {
  if (ancienLabel && normLabel(ancienLabel) === normLabel(nouveauLabel)) return null;
  const apres = etapeReparation(nouveauLabel);
  if (apres === 'en_cours') return null;
  if (apres === 'livree' && ancienLabel && etapeReparation(ancienLabel) === 'en_cours') {
    return { status: 409, body: { success: false, code: 'ENCORE_EN_COURS', message: MSG_ENCORE_EN_COURS } };
  }
  const champ = champReparateurDe(nouveauLabel);
  if (!rep[champ] && rep.prisEnChargePar) {
    rep[champ] = rep.prisEnChargePar;
    if (!dejaSuivi(champ)) {
      rep.modifications = [...(rep.modifications || []), {
        field: champ, oldValue: null, newValue: rep.prisEnChargePar, modifiedBy: userId, modifiedAt: new Date(),
        comment: 'Repris du technicien « Pris en charge par »',
      }];
    }
  }
  if (!rep[champ]) {
    const qui = champ === 'reparateurSAV' ? 'Le réparateur SAV' : 'Le réparateur';
    return { status: 400, body: { success: false, code: 'REPARATEUR_OBLIGATOIRE', champ, message: `${qui} est obligatoire pour le statut « ${nouveauLabel} » : choisissez qui a réparé (ou examiné) le téléphone.` } };
  }
  return null;
};

/** Après l'enregistrement : note le crédit à la sortie, le retire si la sortie est annulée (hors SAV). */
const suivreCreditSortie = (req, rep, ancienLabel, nouveauLabel) => {
  const avant = ancienLabel ? etapeReparation(ancienLabel) === 'livree' : false;
  const apres = etapeReparation(nouveauLabel) === 'livree';
  if (apres && !avant) {
    creditEmploye.noterSafe({
      userId: userIdDe(req), source: 'reparation', ref: rep._id, numero: rep.numero,
      client: rep.client?._id || rep.client, montant: resteReparation(rep), boutique: rep.boutique,
    });
  } else if (avant && !apres && !/SAV/i.test(nouveauLabel || '')) {
    creditEmploye.retirerSafe('reparation', rep._id);
  }
};

const lirePrixEstime = (v) => {
  if (v === undefined || v === null || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : null;
};

function parseMultiValue(val) {
  if (val === undefined || val === null) return [];
  const str = String(val).trim();
  if (!str) return [];
  return str.split(',').map((s) => s.trim()).filter(Boolean);
}

function buildInClause(val) {
  const arr = parseMultiValue(val);
  if (arr.length === 0) return null;
  if (arr.length === 1) return arr[0];
  return { $in: arr };
}

async function cleanEmptyObjectIds() {
  try {
    for (const field of OBJECTID_FIELDS_TO_CLEAN) {
      const result = await Reparation.collection.updateMany(
        { [field]: '' },
        { $set: { [field]: null } }
      );
      if (result.modifiedCount > 0) {
        logger.info(`🔧 Nettoyage ${field}: ${result.modifiedCount} doc(s)`);
      }
    }
  } catch (err) {
    logger.error('Erreur cleanEmptyObjectIds:', err);
  }
}

function computePrixTotal(r) {
  const imprevusAcceptes = (r.diagnosticImprevus?.imprevus || [])
    .filter((i) => i.accepte === true)
    .reduce((sum, i) => sum + (Number(i.prixSupplementaire) || 0), 0);
  return (Number(r.prix) || 0) + imprevusAcceptes;
}

function enrichReparation(r) {
  if (!r) return null;
  const prixTotal = computePrixTotal(r);
  const acompte = Number(r.acompte) || 0;
  return {
    ...r,
    prixTotal,
    reste: Math.max(0, prixTotal - acompte),
    resteTotal: Math.max(0, prixTotal - acompte),
    imprevusEnAttente: (r.diagnosticImprevus?.imprevus || []).filter(
      (i) => i.accepte === null || i.accepte === undefined
    ).length,
  };
}

// ============================================================
// ✅ NOUVEAU : détermine si une réparation est clôturée
//    (statut "sortie réparée" ET reste à payer = 0)
// ============================================================
function isReparationCloturee(reparation, statusLabel) {
  // statut « réparé / sortie réparé(e) » ET reste à payer = 0 (prix 0 inclus)
  return doitEtreCloturee(reparation, statusLabel);
}

async function syncPannesWithCategories(panneNoms, categorieId) {
  try {
    if (!categorieId || !Array.isArray(panneNoms)) return;

    for (const nom of panneNoms) {
      const trimmed = String(nom).trim();
      if (!trimmed) continue;

      const existing = await Panne.findOne({
        nom: { $regex: `^${escapeRegex(trimmed)}$`, $options: 'i' },
        categorie: categorieId,
      });

      if (!existing) {
        const lastPanne = await Panne.findOne({ categorie: categorieId })
          .sort({ ordre: -1 })
          .select('ordre')
          .lean();

        const lastOrdre = lastPanne?.ordre ?? 0;
        const nextOrdre = lastOrdre >= 999 ? lastOrdre + 1 : 999;

        await Panne.create({
          nom: trimmed,
          categorie: categorieId,
          ordre: nextOrdre,
          isActive: true,
        });

        logger.info(`✨ Panne créée: "${trimmed}"`);
      }
    }
  } catch (error) {
    logger.error('Erreur syncPannesWithCategories:', error);
  }
}

async function trySendSMS(reparationId, statusIdOrDoc, userId) {
  try {
    const repWithClient = await Reparation.findById(reparationId).populate(
      'client',
      'nom phone phone2 email code codeFidelite'
    );

    if (!repWithClient) {
      return { statutEnvoi: 'echec', erreur: 'Réparation introuvable', skip: true };
    }

    let statusDoc = null;
    if (statusIdOrDoc && typeof statusIdOrDoc === 'object' && statusIdOrDoc.label) {
      statusDoc = statusIdOrDoc;
    } else {
      const statusId = statusIdOrDoc || repWithClient.status;
      statusDoc = await Status.findById(statusId);
    }

    if (!statusDoc) {
      return { statutEnvoi: 'echec', erreur: 'Statut introuvable', skip: true };
    }

    const smsInfo = await smsService.sendStatusSMS(
      repWithClient,
      statusDoc, // ✅ document : modèle SMS du statut (Paramètres → SMS)
      userId
    );

    if (smsInfo && !smsInfo.skip) {
      repWithClient.smsEnvoyes = [...(repWithClient.smsEnvoyes || []), smsInfo];
      await repWithClient.save();
    }

    return smsInfo;
  } catch (error) {
    logger.error('Erreur trySendSMS:', error);
    return { statutEnvoi: 'echec', erreur: error.message, skip: false };
  }
}

function getFullPopulate(query) {
  return query
    .populate('boutique', 'nom code')
    .populate('client', 'nom phone phone2 email code codeFidelite adresse zone')
    .populate('status', 'label color parDefault')
    .populate({
      path: 'categorie',
      select: 'nom famille reparateurs',
      populate: {
        path: 'reparateurs',
        select: 'firstName lastName username role',
      },
    })
    .populate('objet', 'nom')
    .populate('marque', 'nom')
    .populate('modele', 'nom')
    .populate('createdBy', 'username firstName lastName')
    .populate('representant', 'username firstName lastName')
    .populate('reparateur', 'username firstName lastName')
    .populate('reparateurSAV', 'username firstName lastName')
    .populate('prisEnChargePar', 'username firstName lastName')
    .populate('modifications.modifiedBy', 'username firstName lastName')
    .populate('diagnosticImprevus.imprevus.decisionPar', 'username firstName lastName')
    .populate('diagnosticImprevus.decisionClient.enregistrePar', 'username firstName lastName')
    .populate('smsEnvoyes.envoyePar', 'username firstName lastName')
    .populate({
      path: 'piecesStock.stock',
      populate: [
        { path: 'categorie', select: 'nom' },
        { path: 'objet', select: 'nom' },
        { path: 'typeArticle', select: 'nom' },
        { path: 'marque', select: 'nom' },
        { path: 'modele', select: 'nom' },
        { path: 'qualite', select: 'nom' },
      ],
    })
    .populate('piecesStock.consommePar', 'username firstName lastName')
    .populate('piecesStock.restaurePar', 'username firstName lastName')
    .populate('piecesStock.annulePar', 'username firstName lastName');
}

async function restaurerStockPourReparation(reparation, userId, motif) {
  try {
    const pieces = reparation.piecesStock || [];
    const aRestaurer = pieces.filter((p) => p.statut === 'consomme');

    if (aRestaurer.length === 0) {
      return { restaurees: 0, details: [] };
    }

    const details = [];
    const params = await getParametres(reparation.boutique);

    for (const piece of aRestaurer) {
      try {
        // ✅ Retour valorisé au coût d'origine (CMP / lots) ; pas de retour
        //    physique si la pièce avait été consommée en mode stock désactivé
        const out = await valorisation.retour({
          stockId: piece.stock, quantite: piece.quantite, coutUnitaire: piece.coutUnitaire,
          stockPhysique: piece.stockPhysique !== false, params, userId,
          type: 'RESTAURATION_REPARATION', motif: motif || `Restauration (${reparation.numero})`,
          reparationId: reparation._id, sourceType: 'Reparation', sourceId: reparation._id,
        });

        piece.statut = 'restaure';
        piece.dateRestauration = new Date();
        piece.restaurePar = userId;
        piece.motifRestauration = motif || '';
        piece.mouvementRestaurationId = out.mouvementId;

        details.push({
          stock: piece.stock,
          quantite: piece.quantite,
          nouveauStock: out.quantiteApres,
        });

        logger.info(`♻️ Stock restauré: +${piece.quantite} × ${piece.stock}`);
      } catch (err) {
        logger.error(`❌ Erreur restauration pièce ${piece._id}:`, err);
      }
    }

    return { restaurees: details.length, details };
  } catch (error) {
    logger.error('Erreur restaurerStockPourReparation:', error);
    return { restaurees: 0, details: [], error: error.message };
  }
}

// ============================================================
// ✅ GET /reparations/en-retard — alerte du header
// Réparations au statut « en cours » reçues depuis plus de N heures (défaut 48).
// Liste légère (quelques champs) : l'ancien chargement complet des réparations
// en cours pesait des dizaines de Mo avec beaucoup de dossiers.
// ============================================================
// ✅ Définition UNIQUE d'une réparation « en retard » : services/retardService.js
//    (partagée avec les notifications push)
const { heuresRetard, critereRetard, rappelPour, sansObservationApresRetard, RETARD_HEURES_DEFAUT } = require('../services/retardService');

// ✅ GET /reparations/rappel-config — réglage du rappel des retards pour l'utilisateur connecté
//    (Paramètres → Atelier : employés choisis et délai, par boutique)
exports.getRappelConfig = async (req, res) => {
  const { getTenant } = require('../config/tenantContext');
  try {
    const boutiques = getTenant()?.boutiques || [];
    const r = await rappelPour(req.user, boutiques);
    res.json({ success: true, data: { concerne: r.concerne, intervalleMinutes: r.intervalleMinutes } });
  } catch (error) {
    logger.error('Erreur getRappelConfig:', error);
    res.status(500).json({ success: false, message: 'Erreur lors de la lecture du rappel des retards' });
  }
};

exports.getEnRetard = async (req, res) => {
  try {
    const heures = heuresRetard(req.query.heures);
    const critere = await critereRetard(heures);
    if (!critere) return res.json({ success: true, data: [], total: 0, heures });

    // ✅ sansObservation=1 (popup de rappel) : sans les retards déjà justifiés par une observation
    const query = {
      isDeleted: false, ...critere,
      ...(String(req.query.sansObservation) === '1' ? sansObservationApresRetard(heures) : {}),
    };
    const [data, total] = await Promise.all([
      Reparation.find(query)
        .select('numero client marque modele status dateReception createdAt')
        .populate('client', 'nom')
        .populate('marque', 'nom')
        .populate('modele', 'nom')
        .populate('status', 'label')
        .sort({ dateReception: 1, createdAt: 1 })
        .limit(500)
        .lean(),
      Reparation.countDocuments(query),
    ]);
    res.json({ success: true, data, total, heures });
  } catch (error) {
    logger.error('Erreur getEnRetard:', error);
    res.status(500).json({ success: false, message: 'Erreur lors de la recherche des retards' });
  }
};

// ============================================================
// GET - Liste paginée OPTIMISÉE
// ============================================================
exports.getAll = async (req, res) => {
  try {
    const startTime = Date.now();

    await cleanEmptyObjectIds();

    const {
      search, status, categorie, client, reparateur, createdBy, commercial, prisEnChargePar,
      famille, dateDebut, dateFin, zone,
      dateModifDebut, dateModifFin,
      dateClotureDebut, dateClotureFin, // ✅ NOUVEAU
      limit = 20, page = 1, sort = '-createdAt',
    } = req.query;

    // limit=all → toutes les lignes (option « Tous » de la pagination)
    const showAll = String(limit) === 'all';
    const limitNum = showAll ? 0 : Math.min(parseInt(limit) || 20, 200);
    const pageNum = showAll ? 1 : Math.max(parseInt(page) || 1, 1);

    const query = { isDeleted: false };

    const statusClause = buildInClause(status);
    if (statusClause) query.status = statusClause;

    const clientClause = buildInClause(client);
    if (clientClause) query.client = clientClause;

    const reparateurClause = buildInClause(reparateur);
    if (reparateurClause) query.reparateur = reparateurClause;

    const prisEnChargeClause = buildInClause(prisEnChargePar); // ✅ « Pris en charge par »
    if (prisEnChargeClause) query.prisEnChargePar = prisEnChargeClause;

    const createdByClause = buildInClause(createdBy) || buildInClause(commercial);
    if (createdByClause) query.createdBy = createdByClause;

    const familleIds = parseMultiValue(famille);
    const categorieIds = parseMultiValue(categorie);

    if (familleIds.length > 0) {
      const categoriesDeLaFamille = await Categorie.find({
        famille: { $in: familleIds },
      }).select('_id').lean();

      const categorieIdsDeLaFamille = categoriesDeLaFamille.map((c) => String(c._id));

      if (categorieIds.length > 0) {
        const intersection = categorieIds.filter((id) =>
          categorieIdsDeLaFamille.includes(String(id))
        );

        if (intersection.length > 0) {
          query.categorie = intersection.length === 1 ? intersection[0] : { $in: intersection };
        } else {
          return res.json({
            success: true, data: [],
            pagination: { total: 0, page: 1, pages: 0, limit: limitNum },
          });
        }
      } else {
        if (categorieIdsDeLaFamille.length > 0) {
          query.categorie = { $in: categorieIdsDeLaFamille };
        } else {
          return res.json({
            success: true, data: [],
            pagination: { total: 0, page: 1, pages: 0, limit: limitNum },
          });
        }
      }
    } else if (categorieIds.length > 0) {
      query.categorie = categorieIds.length === 1 ? categorieIds[0] : { $in: categorieIds };
    }

    const zoneValues = parseMultiValue(zone);
    if (zoneValues.length > 0) {
      const zoneRegex = zoneValues.map((z) => ({
        zone: { $regex: `^${escapeRegex(z)}$`, $options: 'i' },
      }));

      const clientsWithZone = await Client.find({ $or: zoneRegex }).select('_id').lean();
      const clientIdsZone = clientsWithZone.map((c) => c._id);

      if (clientIdsZone.length > 0) {
        if (query.client && typeof query.client === 'object' && query.client.$in) {
          query.client = {
            $in: query.client.$in.filter((id) =>
              clientIdsZone.some((cid) => String(cid) === String(id))
            ),
          };
          if (query.client.$in.length === 0) {
            return res.json({
              success: true, data: [],
              pagination: { total: 0, page: 1, pages: 0, limit: limitNum },
            });
          }
        } else if (query.client) {
          const belongs = clientIdsZone.some((cid) => String(cid) === String(query.client));
          if (!belongs) {
            return res.json({
              success: true, data: [],
              pagination: { total: 0, page: 1, pages: 0, limit: limitNum },
            });
          }
        } else {
          query.client = clientIdsZone.length === 1 ? clientIdsZone[0] : { $in: clientIdsZone };
        }
      } else {
        return res.json({
          success: true, data: [],
          pagination: { total: 0, page: 1, pages: 0, limit: limitNum },
        });
      }
    }

    if (search && String(search).trim()) {
      const textSearch = String(search).trim();
      const rx = escapeRegex(textSearch);

      const [matchingClients, matchingMarques, matchingModeles] = await Promise.all([
        Client.find({
          $or: [
            { nom: { $regex: rx, $options: 'i' } },
            { phone: { $regex: rx, $options: 'i' } },
            { phone2: { $regex: rx, $options: 'i' } },
            { code: { $regex: rx, $options: 'i' } },
            { codeFidelite: { $regex: rx, $options: 'i' } },
          ],
        }).select('_id').limit(1000).lean(),
        Marque.find({ nom: { $regex: rx, $options: 'i' } }).select('_id').limit(200).lean(),
        Modele.find({ nom: { $regex: rx, $options: 'i' } }).select('_id').limit(200).lean(),
      ]);

      const clientIds = matchingClients.map((c) => c._id);
      const marqueIds = matchingMarques.map((m) => m._id);
      const modeleIds = matchingModeles.map((m) => m._id);

      const searchConditions = [
        { numero: { $regex: rx, $options: 'i' } },
        { problemeDeclare: { $regex: rx, $options: 'i' } },
        { note: { $regex: rx, $options: 'i' } },
        { panneType: { $regex: rx, $options: 'i' } },
        ...(clientIds.length > 0 ? [{ client: { $in: clientIds } }] : []),
        ...(marqueIds.length > 0 ? [{ marque: { $in: marqueIds } }] : []),
        ...(modeleIds.length > 0 ? [{ modele: { $in: modeleIds } }] : []),
      ];

      if (query.$or) {
        query.$and = [
          ...(query.$and || []),
          { $or: query.$or },
          { $or: searchConditions },
        ];
        delete query.$or;
      } else {
        query.$or = searchConditions;
      }
    }

    if (dateDebut || dateFin) {
      query.createdAt = {};
      if (dateDebut) query.createdAt.$gte = new Date(dateDebut);
      if (dateFin) {
        const endDate = new Date(dateFin);
        endDate.setHours(23, 59, 59, 999);
        query.createdAt.$lte = endDate;
      }
    }

    if (dateModifDebut || dateModifFin) {
      query.updatedAt = {};
      if (dateModifDebut) query.updatedAt.$gte = new Date(dateModifDebut);
      if (dateModifFin) {
        const endDate = new Date(dateModifFin);
        endDate.setHours(23, 59, 59, 999);
        query.updatedAt.$lte = endDate;
      }
    }

    // ✅ NOUVEAU : filtre date de clôture
    if (dateClotureDebut || dateClotureFin) {
      query.dateCloture = { $ne: null };
      if (dateClotureDebut) {
        query.dateCloture.$gte = new Date(dateClotureDebut);
      }
      if (dateClotureFin) {
        const endDate = new Date(dateClotureFin);
        endDate.setHours(23, 59, 59, 999);
        query.dateCloture.$lte = endDate;
      }
    }

    // ✅ Mode « Réparations en retard » : filtré ici, sur TOUTES les réparations (et pas seulement
    //    sur la page affichée), avec la même règle que la cloche → mêmes résultats, pagination juste.
    if (String(req.query.retard) === '1') {
      const critere = await critereRetard(heuresRetard(req.query.heures));
      query.$and = [...(query.$and || []), critere || { _id: null }];
    }

    // ✅ Dossiers dont le prix reste à définir (client à rappeler)
    if (String(req.query.prixADefinir) === '1') query.prixADefinir = true;

    const allowedSortFields = ['createdAt', 'updatedAt', 'dateCloture', 'numero', 'prix', 'acompte'];
    let safeSort = '-createdAt';
    if (sort && typeof sort === 'string' && sort.trim()) {
      const field = sort.replace(/^-/, '').trim();
      if (allowedSortFields.includes(field)) {
        safeSort = sort;
      }
    }

    const skip = (pageNum - 1) * limitNum;

    const [reparations, total] = await Promise.all([
      getFullPopulate(Reparation.find(query))
        .sort(safeSort)
        .skip(skip)
        .limit(limitNum)
        .lean(),
      Reparation.countDocuments(query),
    ]);

    const reparationsWithReste = reparations.map(enrichReparation).filter(Boolean);

    const duration = Date.now() - startTime;
    logger.info(`📋 getAll: ${total} réparations, ${reparations.length} retournées en ${duration}ms`);

    res.json({
      success: true,
      data: reparationsWithReste,
      pagination: {
        total,
        page: pageNum,
        pages: showAll ? (total ? 1 : 0) : Math.ceil(total / limitNum),
        limit: limitNum,
      },
    });
  } catch (error) {
    logger.error('Erreur getAll reparations:', error);
    console.error('❌ [getAll] FULL ERROR:', { message: error.message, stack: error.stack });
    res.status(500).json({
      success: false,
      message: 'Erreur lors de la récupération des réparations',
      ...(process.env.NODE_ENV !== 'production' && { debug: error.message }),
    });
  }
};

// ============================================================
// GET - Une réparation par ID
// ============================================================
exports.getOne = async (req, res) => {
  try {
    const requete = Reparation.findById(req.params.id);
    // ✅ Adresse internet des réponses du client : administrateurs seulement
    if (['ADMIN', 'SUPER_ADMIN'].includes(String(req.user?.role || '').toUpperCase())) requete.select('+reponsesClient.ip');
    const reparation = await getFullPopulate(requete);

    if (!reparation || reparation.isDeleted) {
      return res.status(404).json({ success: false, message: 'Réparation non trouvée' });
    }
    await assurerSuiviToken(reparation); // ✅ anciens dossiers : code de suivi créé à la demande

    res.json({
      success: true,
      data: enrichReparation(reparation.toObject()),
    });
  } catch (error) {
    logger.error('Erreur getOne reparation:', error);
    res.status(500).json({
      success: false,
      message: 'Erreur lors de la récupération de la réparation',
    });
  }
};

// ============================================================
// GET - Route PUBLIQUE
// ============================================================
const POPULATE_PUBLIC = [
  ['client', 'nom phone'], ['status', 'label color'], ['categorie', 'nom'], ['objet', 'nom'],
  ['marque', 'nom'], ['modele', 'nom'], ['boutique', 'nom telephone adresse'],
];
const chargerPublic = (filtre) => {
  let q = Reparation.findOne({ ...filtre, isDeleted: false });
  POPULATE_PUBLIC.forEach(([p, s]) => { q = q.populate(p, s); });
  return q.lean();
};
/** Téléphone masqué : seuls les 2 derniers chiffres restent visibles. */
const masquerTel = (t) => {
  const d = String(t || '').replace(/[^0-9]/g, '');
  return d.length >= 4 ? `${'•'.repeat(d.length - 2)}${d.slice(-2)}` : null;
};

/**
 * ✅ Description du problème mise en avant au client sur le suivi QR, seulement si :
 *    - statut « en cours » depuis plus de 48 h (même règle que les retards), ou
 *    - statut « non réparé » (NON REPARE, SORTIE NON REPARE, SAV NON REPARE…).
 */
const sansAccents = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
const observationPublique = (reparation) => {
  const label = sansAccents(reparation.status?.label);
  const nonRepare = label.includes('non repar');
  const debut = new Date(reparation.dateReception || reparation.createdAt).getTime();
  const enCoursRetard = !nonRepare && label.includes('cours')
    && Number.isFinite(debut) && Date.now() - debut > RETARD_HEURES_DEFAUT * 3600 * 1000;
  if (!nonRepare && !enCoursRetard) return null;
  // ✅ Choix utilisateur : la DESCRIPTION du problème (problemeDeclare), jamais les observations
  const texte = String(reparation.problemeDeclare || '').trim();
  return texte ? { texte } : null;
};

/**
 * Données publiques d'un dossier.
 * complet = lien secret (/s/<code>) : état, appareil, dates, montants, prénom/nom du client, téléphone masqué.
 * sinon (ancien QR code par numéro, devinable) : état et appareil seulement, aucune donnée personnelle ni montant.
 */
const donneesPubliques = (reparation, complet) => {
  const base = {
    numero: reparation.numero,
    restreint: !complet,
    boutique: reparation.boutique
      ? { nom: reparation.boutique.nom, telephone: reparation.boutique.telephone, adresse: reparation.boutique.adresse }
      : null,
    objet: reparation.objet?.nom,
    categorie: reparation.categorie?.nom,
    marque: reparation.marque?.nom || null,
    modele: reparation.modele?.nom || null,
    status: { label: reparation.status?.label, color: reparation.status?.color },
    dateReception: reparation.dateReception || reparation.createdAt,
    datePrevisionnelle: reparation.datePrevisionnelle,
    dateCloture: reparation.dateCloture || null,
    isReparable: reparation.isReparable,
    updatedAt: reparation.updatedAt,
  };
  if (!complet) return base;
  const imprevus = reparation.diagnosticImprevus?.imprevus || [];
  const imprevusAcceptes = imprevus.filter((i) => i.accepte === true);
  const totalImprevusAcceptes = imprevusAcceptes.reduce((sum, i) => sum + (Number(i.prixSupplementaire) || 0), 0);
  const prixTotal = (reparation.prix || 0) + totalImprevusAcceptes;
  return {
    ...base,
    observationClient: observationPublique(reparation), // lien secret uniquement (le numéro se devine)
    client: { nom: reparation.client?.nom || '', phoneMasque: masquerTel(reparation.client?.phone) },
    panneType: reparation.panneType || [],
    // problemeDeclare : envoyé seulement via observationClient (en cours > 48 h ou non réparé)
    dateFinReelle: reparation.dateFinReelle,
    dateLivraison: reparation.dateLivraison,
    prix: reparation.prix,
    acompte: reparation.acompte,
    prixTotal,
    reste: Math.max(0, prixTotal - (reparation.acompte || 0)),
    imprevusAcceptes: imprevusAcceptes.map((i) => ({ description: i.description, prix: i.prixSupplementaire })),
    imprevusEnAttente: imprevus.filter((i) => i.accepte === null || i.accepte === undefined).length,
    ...accordClient.donneesAccord(reparation), // demandes en attente + réponses déjà données
    createdAt: reparation.createdAt,
  };
};

// ✅ Réponse du client à un imprévu (J'accepte / Je refuse)
exports.repondreImprevu = async (req, res) => {
  try {
    const { token, imprevuId } = req.params;
    await accordClient.repondre({
      token, imprevuId, accepte: req.body?.accepte, prix: req.body?.prix, ip: req.ip, appareil: req.get('user-agent'),
    });
    res.json({ success: true, data: donneesPubliques(await chargerPublic({ suiviToken: token }), true) });
  } catch (error) {
    const code = error.statusCode || error.status;
    if (code && code < 500) return res.status(code).json({ success: false, message: error.message });
    logger.error('Erreur repondreImprevu:', error);
    res.status(500).json({ success: false, message: "Votre réponse n'a pas pu être enregistrée. Réessayez." });
  }
};

// ✅ Lien secret de suivi (/s/<code>) : suivi complet
exports.getPublicBySuivi = async (req, res) => {
  try {
    const token = String(req.params.token || '');
    if (!/^[A-Za-z0-9_-]{16,64}$/.test(token)) {
      return res.status(404).json({ success: false, message: 'Lien de suivi invalide' });
    }
    const reparation = await chargerPublic({ suiviToken: token });
    if (!reparation) return res.status(404).json({ success: false, message: 'Lien de suivi invalide ou expiré' });
    res.json({ success: true, data: donneesPubliques(reparation, true) });
  } catch (error) {
    logger.error('Erreur getPublicBySuivi:', error);
    res.status(500).json({ success: false, message: 'Erreur lors de la récupération' });
  }
};

// ✅ Ancien QR code (/suivi/<numéro>) : le numéro se devine → état seulement, aucune donnée personnelle
exports.getPublicByNumero = async (req, res) => {
  try {
    const { numero } = req.params;
    if (!numero) return res.status(400).json({ success: false, message: 'Numéro de réparation requis' });
    const reparation = await chargerPublic({ numero: String(numero) });
    if (!reparation) return res.status(404).json({ success: false, message: 'Réparation non trouvée' });
    res.json({ success: true, data: donneesPubliques(reparation, false) });
  } catch (error) {
    logger.error('Erreur getPublicByNumero:', error);
    res.status(500).json({ success: false, message: 'Erreur lors de la récupération' });
  }
};

// ============================================================
// POST - Créer une réparation
// ============================================================
exports.create = async (req, res) => {
  try {
    const {
      client, categorie, objet, marque, modele,
      problemeDeclare, panneType, note, observation ,observations,
            diagnostic, diagnosticImprevus: diagnosticImprevusData,
      travauxEffectues, piecesUtilisees, prix, acompte, paymentType, status,
      representant, reparateur, reparateurSAV, prisEnChargePar,
      datePrevisionnelle, isReparable, isNotified,
    } = req.body;

    const clientExists = await Client.findById(client);
    if (!clientExists) {
      return res.status(400).json({ success: false, message: 'Client non trouvé' });
    }

    const statusExists = await Status.findById(status);
    if (!statusExists) {
      return res.status(400).json({ success: false, message: 'Statut non trouvé' });
    }

    if (!panneType || !Array.isArray(panneType) || panneType.length === 0) {
      return res.status(400).json({
        success: false, message: 'Au moins une panne est obligatoire',
      });
    }

    const cleanPanneTypes = panneType
      .filter((p) => p && typeof p === 'string' && p.trim() !== '')
      .map((p) => p.trim());

    if (cleanPanneTypes.length === 0) {
      return res.status(400).json({
        success: false, message: 'Au moins une panne valide est obligatoire',
      });
    }

    if (marque) {
      const marqueExists = await Marque.findById(marque);
      if (!marqueExists) {
        return res.status(400).json({ success: false, message: 'Marque non trouvée' });
      }
    }

    if (modele) {
      const modeleExists = await Modele.findById(modele);
      if (!modeleExists) {
        return res.status(400).json({ success: false, message: 'Modèle non trouvé' });
      }
    }

    const prixADefinir = req.body.prixADefinir === true;
    if (prixADefinir && sortieInterdite({ prixADefinir }, statusExists.label)) {
      return res.status(400).json({ success: false, code: 'PRIX_A_DEFINIR', message: MSG_PRIX_A_DEFINIR });
    }
    const finalPrix = prixADefinir ? 0 : (prix || 0);
    const finalAcompte = acompte || 0;
    let finalPaymentType = paymentType || 'unpaid';

    if (finalAcompte >= finalPrix && finalPrix > 0) finalPaymentType = 'paid';
    else if (finalAcompte > 0 && finalAcompte < finalPrix) finalPaymentType = 'partial';
    else finalPaymentType = 'unpaid';

    const cleanObservations = (observations || []).filter(
      (o) => o.text && o.text.trim() !== ''
    );

    const reparation = new Reparation({
      client, categorie, objet,
      marque: marque || null,
      modele: modele || null,
      problemeDeclare,
      panneType: cleanPanneTypes,
      note, observation,
      observations: cleanObservations,
      diagnostic,
      diagnosticImprevus: {
        constat: diagnosticImprevusData?.constat || '',
        imprevus: accordClient.imprevusCreation(diagnosticImprevusData?.imprevus),
        decisionClient: {
          statut: diagnosticImprevusData?.decisionClient?.statut || 'en_attente',
          date: diagnosticImprevusData?.decisionClient?.date || null,
          note: diagnosticImprevusData?.decisionClient?.note || '',
          enregistrePar: diagnosticImprevusData?.decisionClient?.enregistrePar || null,
        },
      },
      travauxEffectues, piecesUtilisees,
      prix: finalPrix,
      acompte: finalAcompte,
      prixADefinir,
      prixEstime: lirePrixEstime(req.body.prixEstime),
      modeAcompte: modeAcompteValide(req.body.modePaiementAcompte),
      paymentType: finalPaymentType,
      status,
      createdBy: req.user.id,
      representant: representant || req.user.id,
      reparateur: reparateur || null,
      reparateurSAV: reparateurSAV || null,
      prisEnChargePar: prisEnChargePar || null,
      datePrevisionnelle: datePrevisionnelle || null,
      isReparable: isReparable !== undefined ? isReparable : true,
      isNotified: isNotified !== undefined ? isNotified : false,
      modifications: [{
        field: '_create',
        oldValue: null,
        newValue: 'Réparation créée',
        modifiedBy: req.user.id,
        modifiedAt: new Date(),
      }],
    });

    // ✅ Réparé / Non réparé / Sortie dès la création : réparateur obligatoire (repris du « Pris en charge par »)
    const refusRep = regleReparateur(reparation, null, statusExists.label, req.user.id);
    if (refusRep) return res.status(refusRep.status).json(refusRep.body);

    // ✅ Créée directement « Sortie » avec un reste : crédit accordé (limite de l'employé)
    if (await refusCreditSortie(req, res, reparation, null, statusExists.label)) return;

    // ✅ NOUVEAU : si la réparation est créée directement clôturée → enregistrer dateCloture
    const statusLabel = (statusExists.label || '').toUpperCase().trim();
    if (isReparationCloturee(reparation, statusLabel)) {
      reparation.dateCloture = new Date();
      logger.info(
        `🔒 Réparation créée directement clôturée: ${statusLabel}`
      );
    }

    await reparation.save();
    suivreCreditSortie(req, reparation, null, statusExists.label);

    await syncPannesWithCategories(cleanPanneTypes, categorie);

    const populated = await getFullPopulate(Reparation.findById(reparation._id));

    logger.info(`Réparation créée: ${reparation.numero} par ${req.user.username}`);
    // ✅ Créée directement clôturée → commissions comme pour un changement de statut
    if (reparation.dateCloture) commissionService.syncReparationSafe(reparation._id, req.user._id);

    let smsInfo = null;
    if (req.body.envoyerSMS) {
      smsInfo = await trySendSMS(reparation._id, statusExists, req.user.id);
    }

    res.status(201).json({
      success: true,
      message: 'Réparation créée avec succès',
      sms: smsInfo,
      data: enrichReparation(populated.toObject()),
    });
  } catch (error) {
    logger.error('Erreur create reparation:', error);
    res.status(500).json({
      success: false,
      message: error.message || 'Erreur lors de la création de la réparation',
    });
  }
};

// ============================================================
// PUT - Modifier une réparation
// ============================================================
exports.update = async (req, res) => {
  try {
    const reparation = await Reparation.findById(req.params.id);

    if (!reparation || reparation.isDeleted) {
      return res.status(404).json({ success: false, message: 'Réparation non trouvée' });
    }

    const {
      client, categorie, objet, marque, modele,
      problemeDeclare, panneType, note, observation, observations,
      diagnostic, diagnosticImprevus: diagnosticImprevusData,
      travauxEffectues, piecesUtilisees, prix, acompte, paymentType, status,
      representant, reparateur, reparateurSAV, prisEnChargePar,
      datePrevisionnelle, isReparable, isNotified,
      envoyerSMS = false,
      dateModification,
      dateCloture: dateClotureOverride, // ✅ NOUVEAU
    } = req.body;

    // ✅ Gestion commerciale : prix et client figés une fois la réparation facturée
    const prixTotalAvant = computePrixTotal(reparation);
    const clientAvant = String(reparation.client || '');

    console.log('🔍 [UPDATE] req.user.role =', req.user?.role);
    console.log('🔍 [UPDATE] dateModification reçue =', dateModification);
    console.log('🔍 [UPDATE] dateClotureOverride reçue =', dateClotureOverride);

    if (client !== undefined && client !== null && client !== '') {
      const currentClientId = reparation.client ? reparation.client.toString() : null;
      if (client !== currentClientId) {
        const clientExists = await Client.findById(client);
        if (!clientExists) {
          return res.status(400).json({ success: false, message: 'Client non trouvé' });
        }
      }
    }

    let cleanPanneTypes = null;
    if (panneType !== undefined) {
      if (!Array.isArray(panneType)) {
        return res.status(400).json({
          success: false, message: 'Le type de panne doit être un tableau',
        });
      }

      cleanPanneTypes = panneType
        .filter((p) => p && typeof p === 'string' && p.trim() !== '')
        .map((p) => p.trim());

      if (cleanPanneTypes.length === 0) {
        return res.status(400).json({
          success: false, message: 'Au moins une panne est obligatoire',
        });
      }
    }

    const oldStatusId = reparation.status?.toString();
    let oldStatusLabel = '';
    if (oldStatusId) {
      const oldStatusDoc = await Status.findById(oldStatusId);
      oldStatusLabel = (oldStatusDoc?.label || '').toUpperCase().trim();
    }

    if (status && status !== oldStatusId) {
      const statusExists = await Status.findById(status);
      if (!statusExists) {
        return res.status(400).json({ success: false, message: 'Statut non trouvé' });
      }
    }

    if (marque !== undefined && marque !== null && marque !== '') {
      const currentMarqueId = reparation.marque ? reparation.marque.toString() : null;
      if (marque !== currentMarqueId) {
        const marqueExists = await Marque.findById(marque);
        if (!marqueExists) {
          return res.status(400).json({ success: false, message: 'Marque non trouvée' });
        }
      }
    }

    if (modele !== undefined && modele !== null && modele !== '') {
      const currentModeleId = reparation.modele ? reparation.modele.toString() : null;
      if (modele !== currentModeleId) {
        const modeleExists = await Modele.findById(modele);
        if (!modeleExists) {
          return res.status(400).json({ success: false, message: 'Modèle non trouvé' });
        }
      }
    }

    const oldValues = {
      client: reparation.client,
      categorie: reparation.categorie,
      objet: reparation.objet,
      marque: reparation.marque,
      modele: reparation.modele,
      problemeDeclare: reparation.problemeDeclare,
      panneType: [...(reparation.panneType || [])],
      note: reparation.note,
      observation: reparation.observation,
      observations: reparation.observations,
      diagnostic: reparation.diagnostic,
      diagnosticImprevus: JSON.parse(JSON.stringify(reparation.diagnosticImprevus || {})),
      travauxEffectues: reparation.travauxEffectues,
      piecesUtilisees: reparation.piecesUtilisees,
      prix: reparation.prix,
      acompte: reparation.acompte,
      status: reparation.status,
      reparateur: reparation.reparateur,
      reparateurSAV: reparation.reparateurSAV,
      prisEnChargePar: reparation.prisEnChargePar,
      datePrevisionnelle: reparation.datePrevisionnelle,
      isReparable: reparation.isReparable,
      isNotified: reparation.isNotified,
      dateCloture: reparation.dateCloture,
    };

    if (client !== undefined && client !== null && client !== '') {
      reparation.client = client;
    }

    reparation.categorie = categorie || reparation.categorie;
    reparation.objet = objet || reparation.objet;
    reparation.marque = marque !== undefined ? (marque || null) : reparation.marque;
    reparation.modele = modele !== undefined ? (modele || null) : reparation.modele;
    reparation.problemeDeclare = problemeDeclare !== undefined ? problemeDeclare : reparation.problemeDeclare;

    if (cleanPanneTypes !== null) {
      reparation.panneType = cleanPanneTypes;
      await syncPannesWithCategories(cleanPanneTypes, reparation.categorie);
    }

    reparation.note = note !== undefined ? note : reparation.note;
    reparation.observation = observation !== undefined ? observation : reparation.observation;

    if (observations !== undefined) {
      // ✅ Date fixée par le SERVEUR : une observation déjà enregistrée garde sa date,
      //    une nouvelle (ou modifiée) prend la date d'aujourd'hui (sert au rappel des retards)
      const anciennes = new Map((reparation.observations || []).map((o) => [String(o.text || '').trim(), o.date]));
      reparation.observations = observations
        .filter((o) => o.text && o.text.trim() !== '')
        .map((o) => {
          const t = o.text.trim();
          return { text: o.text, date: anciennes.has(t) ? anciennes.get(t) : new Date() };
        });
    }

    reparation.diagnostic = diagnostic !== undefined ? diagnostic : reparation.diagnostic;
    reparation.travauxEffectues = travauxEffectues !== undefined ? travauxEffectues : reparation.travauxEffectues;
    reparation.piecesUtilisees = piecesUtilisees !== undefined ? piecesUtilisees : reparation.piecesUtilisees;
    reparation.prix = prix !== undefined ? prix : reparation.prix;
    reparation.acompte = acompte !== undefined ? acompte : reparation.acompte;
    reparation.status = status || reparation.status;
    reparation.representant = representant || reparation.representant;
    reparation.reparateur = reparateur !== undefined ? reparateur : reparation.reparateur;
    reparation.reparateurSAV = reparateurSAV !== undefined ? reparateurSAV : reparation.reparateurSAV;
    if (prisEnChargePar !== undefined) reparation.prisEnChargePar = prisEnChargePar || null;
    reparation.datePrevisionnelle = datePrevisionnelle !== undefined ? datePrevisionnelle : reparation.datePrevisionnelle;
    reparation.isReparable = isReparable !== undefined ? isReparable : reparation.isReparable;
    reparation.isNotified = isNotified !== undefined ? isNotified : reparation.isNotified;
    const prixADefinirAvant = Boolean(reparation.prixADefinir);
    if (req.body.prixADefinir !== undefined) reparation.prixADefinir = req.body.prixADefinir === true;
    if (req.body.prixEstime !== undefined) reparation.prixEstime = lirePrixEstime(req.body.prixEstime);
    if (reparation.prixADefinir) reparation.prix = 0;

    if (diagnosticImprevusData !== undefined) {
      const oldDiag = reparation.diagnosticImprevus || {};
      const newImprevus = (diagnosticImprevusData.imprevus || []).filter(
        (i) => i.description?.trim()
      );

      const enrichedImprevus = newImprevus.map((newImp, idx) => {
        const oldImp = accordClient.ancienImprevu(oldDiag.imprevus, newImp, idx);
        const decisionChanged = oldImp && oldImp.accepte !== newImp.accepte;
        const isNewDecision = newImp.accepte !== null && newImp.accepte !== undefined;

        return {
          ...(oldImp?._id ? { _id: oldImp._id } : {}), // même identifiant : la page ouverte chez le client reste valable
          description: newImp.description,
          prixSupplementaire: newImp.prixSupplementaire || 0,
          accepte: newImp.accepte !== undefined ? newImp.accepte : null,
          dateDecision: (decisionChanged || (isNewDecision && !oldImp?.dateDecision))
            ? new Date()
            : (newImp.dateDecision || oldImp?.dateDecision || null),
          decisionPar: (decisionChanged || (isNewDecision && !oldImp?.decisionPar))
            ? req.user.id
            : (newImp.decisionPar || oldImp?.decisionPar || null),
          noteDecision: newImp.noteDecision || '',
          ...(accordClient.garderReponseClient(oldImp, newImp) || {}), // ✅ réponse du client : jamais écrasée
        };
      });

      const newDecision = diagnosticImprevusData.decisionClient || {};
      const oldDecision = oldDiag.decisionClient || {};
      const decisionChanged = oldDecision.statut !== newDecision.statut;

      reparation.diagnosticImprevus = {
        constat: diagnosticImprevusData.constat !== undefined ? diagnosticImprevusData.constat : (oldDiag.constat || ''),
        imprevus: enrichedImprevus,
        decisionClient: {
          statut: newDecision.statut || oldDecision.statut || 'en_attente',
          date: decisionChanged && newDecision.statut !== 'en_attente'
            ? new Date()
            : (newDecision.date || oldDecision.date || null),
          note: newDecision.note !== undefined ? newDecision.note : (oldDecision.note || ''),
          enregistrePar: decisionChanged && newDecision.statut !== 'en_attente'
            ? req.user.id
            : (newDecision.enregistrePar || oldDecision.enregistrePar || null),
        },
      };
    }

    if (Math.round(computePrixTotal(reparation) * 1000) !== Math.round(prixTotalAvant * 1000)
      || String(reparation.client || '') !== clientAvant) {
      const facture = await venteService.factureActiveDeReparation(reparation._id);
      if (facture) {
        return res.status(409).json({
          success: false,
          code: 'DEJA_FACTUREE',
          message: `Réparation facturée (${facture.numero}) : le prix et le client ne sont plus modifiables. Faites un avoir.`,
        });
      }
    }

    // ✅ Trop-perçu : acompte supérieur au prix total (prix fixé après coup, client qui
    //    refuse la réparation…) → l'excédent est remboursé ou gardé en avoir client.
    const acompteSaisi = Number(reparation.acompte) || 0;
    let tropPercu = null;
    if (!reparation.prixADefinir) {
      const excM = Math.round(acompteSaisi * 1000) - Math.round(computePrixTotal(reparation) * 1000);
      if (excM > 0) {
        const choix = req.body.traitementTropPercu;
        const montant = excM / 1000;
        if (!['rembourser', 'avoir'].includes(choix)) {
          return res.status(409).json({
            success: false,
            code: 'TROP_PERCU',
            montant,
            message: `L'acompte dépasse le prix de ${montant.toFixed(3)} DT : remboursez le client ou gardez la somme en avoir.`,
          });
        }
        if (choix === 'avoir' && req.tenant?.modules?.commercial === false) {
          return res.status(400).json({ success: false, message: 'L\'avoir client nécessite le module Ventes : remboursez le client.' });
        }
        tropPercu = { choix, montant, mode: choix === 'rembourser' ? modeAcompteValide(req.body.modeRemboursement) : 'AUTRE' };
        reparation.acompte = computePrixTotal(reparation);
      }
    }

    // ✅ Clôture : date saisie par l'admin prioritaire, sinon clôture automatique
    //    dès que le statut est "sortie réparé" et que le reste à payer est 0.
    //    Règle stricte : si la condition n'est plus remplie → déclôture.
    const roleUp = String(req.user?.role || '').toUpperCase();
    const finalStatusDoc = reparation.status ? await Status.findById(reparation.status) : null;
    if (sortieInterdite(reparation, finalStatusDoc?.label)) {
      return res.status(400).json({ success: false, code: 'PRIX_A_DEFINIR', message: MSG_PRIX_A_DEFINIR });
    }
    const ancienStatutCredit = oldValues.status ? (await Status.findById(oldValues.status).select('label').lean())?.label || '' : '';
    // ✅ Statut changé : réparateur obligatoire / pas de sortie depuis « En cours »
    if (status && String(status) !== String(oldStatusId || '')) {
      const refusRep = regleReparateur(reparation, ancienStatutCredit, finalStatusDoc?.label || '', req.user.id, (champ) => req.body[champ] !== undefined);
      if (refusRep) return res.status(refusRep.status).json(refusRep.body);
    }
    if (await refusCreditSortie(req, res, reparation, ancienStatutCredit, finalStatusDoc?.label)) return;
    const conditionCloture = isReparationCloturee(reparation, finalStatusDoc?.label);
    if (dateClotureOverride !== undefined && ['ADMIN', 'SUPER_ADMIN'].includes(roleUp)) {
      if (dateClotureOverride === null || dateClotureOverride === '') {
        reparation.dateCloture = null;
      } else {
        const d = new Date(dateClotureOverride);
        if (isNaN(d.getTime())) {
          return res.status(400).json({ success: false, message: 'Date de clôture invalide' });
        }
        if (!conditionCloture) {
          return res.status(400).json({
            success: false,
            message: 'Clôture impossible : la réparation doit être en statut « Sortie réparé » avec un reste à payer de 0.',
          });
        }
        reparation.dateCloture = d;
      }
    } else if (!reparation.dateCloture && conditionCloture) {
      reparation.dateCloture = new Date();
      reparation.modifications = [...(reparation.modifications || []), {
        field: 'dateCloture', oldValue: null, newValue: reparation.dateCloture,
        modifiedBy: req.user.id, modifiedAt: new Date(), comment: 'Clôture automatique (sortie réparé + reste 0)',
      }];
      logger.info(`🔒 Réparation ${reparation.numero} clôturée automatiquement`);
    } else if (reparation.dateCloture && !conditionCloture) {
      reparation.modifications = [...(reparation.modifications || []), {
        field: 'dateCloture', oldValue: reparation.dateCloture, newValue: null,
        modifiedBy: req.user.id, modifiedAt: new Date(), comment: 'Déclôture automatique (plus « sortie réparé » ou reste > 0)',
      }];
      reparation.dateCloture = null;
      logger.info(`🔓 Réparation ${reparation.numero} déclôturée automatiquement`);
    }

    const finalPrix = reparation.prix || 0;
    const finalAcompte = reparation.acompte || 0;
    if (finalAcompte >= finalPrix && finalPrix > 0) reparation.paymentType = 'paid';
    else if (finalAcompte > 0 && finalAcompte < finalPrix) reparation.paymentType = 'partial';
    else reparation.paymentType = 'unpaid';

    if (status) {
      const newStatusDoc = await Status.findById(status);
      if (newStatusDoc && newStatusDoc.label === 'Livré') {
        reparation.dateLivraison = new Date();
      }
    }

    // ✅ Intervention partagée : répartition explicite des commissions
    if (req.body.repartitionCommission !== undefined) {
      const canSplit = ['ADMIN', 'SUPER_ADMIN'].includes(req.user.role)
        || (req.user.permissions || []).some((p) => ['commissions_valider', 'remuneration_regles'].includes(p));
      if (!canSplit) {
        return res.status(403).json({ success: false, message: 'Permission requise pour répartir les commissions' });
      }
      const old = (reparation.repartitionCommission || []).map((r) => ({ reparateur: String(r.reparateur), pourcentage: r.pourcentage }));
      reparation.repartitionCommission = Array.isArray(req.body.repartitionCommission) ? req.body.repartitionCommission : [];
      reparation.modifications = [...(reparation.modifications || []), {
        field: 'repartitionCommission', oldValue: old, newValue: req.body.repartitionCommission,
        modifiedBy: req.user.id, modifiedAt: new Date(),
      }];
    }

    const trackedFields = [
      'client',
      'prix', 'acompte', 'status', 'reparateur', 'reparateurSAV', 'prisEnChargePar',
      'problemeDeclare',
      'panneType', 'marque', 'modele', 'note', 'observations',
      'datePrevisionnelle',
      'categorie', 'objet', 'observation',
      'diagnostic', 'diagnosticImprevus', 'travauxEffectues', 'piecesUtilisees',
      'isReparable', 'isNotified',
      'dateCloture', // ✅ NOUVEAU
    ];

    const newModifications = [];

    trackedFields.forEach((field) => {
      if (req.body[field] === undefined) return;

      const oldVal = oldValues[field];
      // Acompte saisi (l'ajustement du trop-perçu est tracé à part, avec son propre mode)
      const newVal = field === 'acompte' && tropPercu ? acompteSaisi : reparation[field];

      let changed = false;

      if (field === 'observations') {
        const oldStr = JSON.stringify((oldVal || []).map((o) => ({ text: o.text || '' })));
        const newStr = JSON.stringify((newVal || []).map((o) => ({ text: o.text || '' })));
        changed = oldStr !== newStr;
      } else if (field === 'panneType') {
        const oldStr = JSON.stringify([...(oldVal || [])].sort());
        const newStr = JSON.stringify([...(newVal || [])].sort());
        changed = oldStr !== newStr;
      } else if (field === 'diagnosticImprevus') {
        const oldStr = JSON.stringify({
          constat: oldVal?.constat || '',
          imprevus: (oldVal?.imprevus || []).map((i) => ({
            description: i.description || '',
            prixSupplementaire: i.prixSupplementaire || 0,
            accepte: i.accepte,
          })),
          decisionClient: {
            statut: oldVal?.decisionClient?.statut || 'en_attente',
            note: oldVal?.decisionClient?.note || '',
          },
        });
        const newStr = JSON.stringify({
          constat: newVal?.constat || '',
          imprevus: (newVal?.imprevus || []).map((i) => ({
            description: i.description || '',
            prixSupplementaire: i.prixSupplementaire || 0,
            accepte: i.accepte,
          })),
          decisionClient: {
            statut: newVal?.decisionClient?.statut || 'en_attente',
            note: newVal?.decisionClient?.note || '',
          },
        });
        changed = oldStr !== newStr;
      } else if (field === 'dateCloture') {
        const oldStr = oldVal ? new Date(oldVal).toISOString() : '';
        const newStr = newVal ? new Date(newVal).toISOString() : '';
        changed = oldStr !== newStr;
      } else if (typeof oldVal === 'boolean' || typeof newVal === 'boolean') {
        changed = Boolean(oldVal) !== Boolean(newVal);
      } else {
        const oldStr = oldVal?.toString() || '';
        const newStr = newVal?.toString() || '';
        changed = oldStr !== newStr;
      }

      if (changed) {
        newModifications.push({
          field,
          oldValue: oldVal,
          newValue: newVal,
          modifiedBy: req.user.id,
          modifiedAt: new Date(),
          // ✅ Acompte : mode de paiement du versement (caisse : seules les espèces comptent)
          ...(field === 'acompte' ? { modePaiement: modeAcompteValide(req.body.modePaiementAcompte) } : {}),
        });
      }
    });

    if (reparation.prixADefinir !== prixADefinirAvant) {
      newModifications.push({
        field: 'prixADefinir', oldValue: prixADefinirAvant, newValue: reparation.prixADefinir,
        modifiedBy: req.user.id, modifiedAt: new Date(),
      });
    }
    // ✅ Trop-perçu : baisse de l'acompte = sortie d'argent dans la caisse (mode du remboursement).
    //    Avoir : mode « AUTRE », compensé par l'avance client créée ci-dessous (caisse inchangée).
    if (tropPercu) {
      newModifications.push({
        field: 'acompte', oldValue: acompteSaisi, newValue: reparation.acompte,
        modifiedBy: req.user.id, modifiedAt: new Date(),
        modePaiement: tropPercu.mode,
        source: tropPercu.choix === 'avoir' ? 'trop_percu_avoir' : 'trop_percu_rembourse',
      });
    }

    if (newModifications.length > 0) {
      reparation.modifications = [
        ...(reparation.modifications || []),
        ...newModifications,
      ];
      logger.info(`📝 ${newModifications.length} modification(s) pour ${reparation.numero}`);
    }

    let stockRestauration = null;

    if (status && status !== oldStatusId) {
      const newStatusDoc = await Status.findById(status);
      const newStatusLabel = (newStatusDoc?.label || '').toUpperCase().trim();

      const wasNonRepare = isStatutNonRepare(oldStatusLabel);
      const isNonRepare = isStatutNonRepare(newStatusLabel);

      if (!wasNonRepare && isNonRepare) {
        logger.info(
          `♻️ Restauration stock pour ${reparation.numero} (${oldStatusLabel} → ${newStatusLabel})`
        );

        stockRestauration = await restaurerStockPourReparation(
          reparation,
          req.user.id,
          `Réparation ${newStatusLabel}`
        );

        if (stockRestauration.restaurees > 0) {
          reparation.modifications = [
            ...(reparation.modifications || []),
            {
              field: 'piecesStock',
              oldValue: null,
              newValue: `${stockRestauration.restaurees} pièce(s) restaurée(s) au stock`,
              modifiedBy: req.user.id,
              modifiedAt: new Date(),
            },
          ];
        }
      }
    }

     

    // ============================================================
    // ✅ Si admin + dateModification → ajouter une entrée dans l'historique
    // ============================================================
    const userRole = (req.user?.role || '').toString().toUpperCase().trim();
    const isAdmin = userRole === 'ADMIN';

    let forcedUpdatedAt = null;

    if (isAdmin && dateModification) {
      const parsed = new Date(dateModification);
      if (!isNaN(parsed.getTime())) {
        forcedUpdatedAt = parsed;

        const oldUpdatedAt = reparation.updatedAt;

        reparation.modifications = [
          ...(reparation.modifications || []),
          {
            field: 'updatedAt',
            oldValue: oldUpdatedAt,
            newValue: forcedUpdatedAt,
            modifiedBy: req.user.id,
            modifiedAt: new Date(),
            comment: 'Date de modification forcée par admin',
          },
        ];

        logger.info(
          `🕒 [UPDATE] Date de modification forcée: ${reparation.numero} → ${forcedUpdatedAt.toISOString()} par ${req.user.username}`
        );
      } else {
        logger.warn(`⚠️ dateModification invalide: "${dateModification}"`);
      }
    }

    const originalTimestamps = reparation.$timestamps;
    if (forcedUpdatedAt) {
      reparation.$timestamps = false;
      reparation.updatedAt = forcedUpdatedAt;
    }

    await reparation.save();
    suivreCreditSortie(req, reparation, ancienStatutCredit, finalStatusDoc?.label);

    reparation.$timestamps = originalTimestamps ?? true;

    // ✅ Trop-perçu gardé en avoir : avance non affectée sur le compte du client
    let avoirCree = null;
    if (tropPercu?.choix === 'avoir') {
      try {
        const reg = await venteService.creerReglement({
          client: String(reparation.client), sens: 'ENCAISSEMENT', mode: 'AUTRE', montant: tropPercu.montant,
          auto: false, reference: reparation.numero,
          observation: `Avoir : trop-perçu de l'acompte de la réparation ${reparation.numero}`,
        }, req.user.id);
        avoirCree = { numero: reg.numero, montant: tropPercu.montant };
      } catch (err) {
        logger.error(`Avoir trop-perçu ${reparation.numero} non créé:`, err);
        avoirCree = { erreur: `Avoir non créé (${err.message}) : créez une avance de ${tropPercu.montant.toFixed(3)} DT au client dans Règlements.` };
      }
    }

    let dateModifUpdated = false;
    if (forcedUpdatedAt) {
      try {
        const result = await Reparation.collection.updateOne(
          { _id: reparation._id },
          { $set: { updatedAt: forcedUpdatedAt } }
        );
        dateModifUpdated = (result.matchedCount ?? 0) > 0;
      } catch (err) {
        logger.error('Erreur updateOne dateModification:', err);
      }
    }

    let smsInfo = null;
    if (envoyerSMS) {
      smsInfo = await trySendSMS(
        reparation._id,
        status || reparation.status,
        req.user.id
      );
    }

    const populated = await getFullPopulate(Reparation.findById(reparation._id));

    if (forcedUpdatedAt) {
      console.log('🔍 [UPDATE] updatedAt réel en BDD =', populated?.updatedAt);
      console.log('🔍 [UPDATE] date forcée demandée =', forcedUpdatedAt.toISOString());
    }
    console.log('🔍 [UPDATE] dateCloture en BDD =', populated?.dateCloture);

    logger.info(`Réparation modifiée: ${reparation.numero} par ${req.user.username}`);
    commissionService.syncReparationSafe(reparation._id, req.user._id); // ✅ commissions

    res.json({
      success: true,
      message: 'Réparation modifiée avec succès',
      sms: smsInfo,
      stockRestauration,
      dateModifUpdated,
      tropPercu: tropPercu ? { ...tropPercu, avoir: avoirCree } : null,
      data: enrichReparation(populated.toObject()),
    });
  } catch (error) {
    // ✅ Le client a répondu (ou un collègue a enregistré) au même moment : rien n'est écrasé
    if (error?.name === 'VersionError') {
      return res.status(409).json({ success: false, code: 'DOSSIER_CHANGE', message: 'Ce dossier vient de changer : rouvrez-le puis enregistrez de nouveau.' });
    }
    logger.error('Erreur update reparation:', error);
    res.status(500).json({
      success: false,
      message: error.message || 'Erreur lors de la modification de la réparation',
    });
  }
};

// ============================================================
// PATCH - Changer le statut
// ============================================================
exports.changeStatus = async (req, res) => {
  try {
    const { status, comment, envoyerSMS = false } = req.body;

    const reparation = await Reparation.findById(req.params.id)
      .populate('client', 'nom phone phone2 email code codeFidelite');

    if (!reparation || reparation.isDeleted) {
      return res.status(404).json({ success: false, message: 'Réparation non trouvée' });
    }

    const statusExists = await Status.findById(status);
    if (!statusExists) {
      return res.status(400).json({ success: false, message: 'Statut non trouvé' });
    }

    const oldStatus = reparation.status;
    const oldStatusDoc = oldStatus ? await Status.findById(oldStatus) : null;
    const oldStatusLabel = (oldStatusDoc?.label || '').toUpperCase().trim();
    const newStatusLabel = (statusExists.label || '').toUpperCase().trim();

    if (statusExists.isTerminal) {
      if (!['ADMIN', 'SUPER_ADMIN'].includes(req.user.role)) {
        return res.status(403).json({
          success: false,
          message: 'Seul un administrateur peut changer un statut terminal',
        });
      }
    }

    if (sortieInterdite(reparation, statusExists.label)) {
      return res.status(400).json({ success: false, code: 'PRIX_A_DEFINIR', message: MSG_PRIX_A_DEFINIR });
    }
    // ✅ Réparateur obligatoire (repris du « Pris en charge par ») / pas de sortie depuis « En cours »
    const refusRep = regleReparateur(reparation, oldStatusDoc?.label || '', statusExists.label, req.user.id);
    if (refusRep) return res.status(refusRep.status).json(refusRep.body);
    if (await refusCreditSortie(req, res, reparation, oldStatusDoc?.label || '', statusExists.label)) return;

    reparation.status = status;

    reparation.modifications = [
      ...(reparation.modifications || []),
      {
        field: 'status',
        oldValue: oldStatus,
        newValue: status,
        modifiedBy: req.user.id,
        modifiedAt: new Date(),
        comment: comment || null,
      },
    ];

    let stockRestauration = null;

    const wasNonRepare = isStatutNonRepare(oldStatusLabel);
    const isNonRepare = isStatutNonRepare(newStatusLabel);

    if (!wasNonRepare && isNonRepare) {
      logger.info(
        `♻️ Restauration stock pour ${reparation.numero} (${oldStatusLabel} → ${newStatusLabel})`
      );

      stockRestauration = await restaurerStockPourReparation(
        reparation,
        req.user.id,
        `Réparation ${newStatusLabel}`
      );

      if (stockRestauration.restaurees > 0) {
        reparation.modifications = [
          ...(reparation.modifications || []),
          {
            field: 'piecesStock',
            oldValue: null,
            newValue: `${stockRestauration.restaurees} pièce(s) restaurée(s) au stock`,
            modifiedBy: req.user.id,
            modifiedAt: new Date(),
          },
        ];
      }
    }

    // ✅ NOUVEAU : calcul dateCloture dans changeStatus
    const cloture = isReparationCloturee(reparation, newStatusLabel);
    if (cloture && !reparation.dateCloture) {
      reparation.dateCloture = new Date();
      logger.info(`🔒 Réparation ${reparation.numero} clôturée le ${reparation.dateCloture.toISOString()}`);
    } else if (!cloture && reparation.dateCloture) {
      // Plus en « sortie réparé » (ou reste > 0) → n'est plus clôturée
      reparation.modifications = [...(reparation.modifications || []), {
        field: 'dateCloture', oldValue: reparation.dateCloture, newValue: null,
        modifiedBy: req.user.id, modifiedAt: new Date(), comment: `Déclôture automatique (statut ${newStatusLabel})`,
      }];
      reparation.dateCloture = null;
      logger.info(`🔓 Réparation ${reparation.numero} déclôturée (statut ${newStatusLabel})`);
    }

    await reparation.save();
    suivreCreditSortie(req, reparation, oldStatusDoc?.label || '', statusExists.label);

    let smsInfo = null;
    if (envoyerSMS) {
      smsInfo = await trySendSMS(reparation._id, statusExists, req.user.id);
    }

    const populated = await Reparation.findById(reparation._id)
      .populate('status', 'label color')
      .populate('piecesStock.stock')
      .lean();

    logger.info(`Statut changé: ${reparation.numero} → ${statusExists.label} par ${req.user.username}`);
    commissionService.syncReparationSafe(reparation._id, req.user._id); // ✅ commissions

    res.json({
      success: true,
      message: 'Statut changé avec succès',
      sms: smsInfo,
      stockRestauration,
      data: enrichReparation(populated),
    });
  } catch (error) {
    logger.error('Erreur changeStatus:', error);
    res.status(500).json({
      success: false,
      message: 'Erreur lors du changement de statut',
    });
  }
};

// ============================================================
// PATCH - Assigner un réparateur
// ============================================================
exports.assignReparateur = async (req, res) => {
  try {
    const { reparateur } = req.body;
    const reparation = await Reparation.findById(req.params.id);

    if (!reparation || reparation.isDeleted) {
      return res.status(404).json({ success: false, message: 'Réparation non trouvée' });
    }

    const oldReparateur = reparation.reparateur;
    reparation.reparateur = reparateur;

    reparation.modifications = [
      ...(reparation.modifications || []),
      {
        field: 'reparateur',
        oldValue: oldReparateur,
        newValue: reparateur,
        modifiedBy: req.user.id,
        modifiedAt: new Date(),
      },
    ];

    await reparation.save();

    const populated = await Reparation.findById(reparation._id)
      .populate('reparateur', 'username firstName lastName')
      .lean();

    logger.info(`Réparateur assigné: ${reparation.numero} par ${req.user.username}`);
    commissionService.syncReparationSafe(reparation._id, req.user._id); // ✅ commissions

    res.json({
      success: true,
      message: 'Réparateur assigné avec succès',
      data: populated,
    });
  } catch (error) {
    logger.error('Erreur assignReparateur:', error);
    res.status(500).json({
      success: false,
      message: "Erreur lors de l'assignation du réparateur",
    });
  }
};

// ============================================================
// DELETE - Supprimer une réparation (soft delete)
// ============================================================
exports.delete = async (req, res) => {
  try {
    const reparation = await Reparation.findById(req.params.id);

    if (!reparation || reparation.isDeleted) {
      return res.status(404).json({ success: false, message: 'Réparation non trouvée' });
    }

    reparation.isDeleted = true;

    reparation.modifications = [
      ...(reparation.modifications || []),
      {
        field: '_delete',
        oldValue: null,
        newValue: 'Réparation supprimée',
        modifiedBy: req.user.id,
        modifiedAt: new Date(),
      },
    ];

    await reparation.save();

    logger.info(`Réparation supprimée: ${reparation.numero} par ${req.user.username}`);
    commissionService.syncReparationSafe(reparation._id, req.user._id); // ✅ annule / contre-passe

    res.json({
      success: true,
      message: 'Réparation supprimée avec succès',
    });
  } catch (error) {
    logger.error('Erreur delete reparation:', error);
    res.status(500).json({
      success: false,
      message: 'Erreur lors de la suppression de la réparation',
    });
  }
};

// ============================================================
// GET - Générer le PDF du reçu
// ============================================================
// ✅ En-tête du ticket = identité de la boutique du dossier (jamais celle de la plateforme)
const optionsIdentite = async (reparation) => {
  const id = await identiteBoutique(reparation, { avecLogo: true });
  return { boutiqueName: id.nom, boutiqueAddress: id.adresse, boutiquePhone: id.telephone, boutiqueEmail: id.email, logo: id.logo };
};

exports.generatePDF = async (req, res) => {
  try {
    const reparation = await getFullPopulate(Reparation.findById(req.params.id));

    if (!reparation || reparation.isDeleted) {
      return res.status(404).json({ success: false, message: 'Réparation non trouvée' });
    }
    await assurerSuiviToken(reparation); // ✅ anciens dossiers : code de suivi créé à la demande

    const options = {
      ...(await optionsIdentite(reparation)),
      footerMessage: process.env.TICKET_FOOTER || 'Merci de votre confiance!',
      offsetLeft: parseFloat(req.query.offsetLeft) || 0.2,
      offsetRight: parseFloat(req.query.offsetRight) || 0.2,
    };

    const pdfBuffer = await pdfService.generateTicketPDF(reparation, options);

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="recu-${reparation.numero}.pdf"`);
    res.send(pdfBuffer);
  } catch (error) {
    logger.error('Erreur generatePDF:', error);
    res.status(500).json({ success: false, message: 'Erreur lors de la génération du PDF' });
  }
};

// ============================================================
// GET - Obtenir le HTML pour impression navigateur
// ============================================================
exports.getTicketHTML = async (req, res) => {
  try {
    const reparation = await getFullPopulate(Reparation.findById(req.params.id));

    if (!reparation || reparation.isDeleted) {
      return res.status(404).json({ success: false, message: 'Réparation non trouvée' });
    }
    await assurerSuiviToken(reparation); // ✅ anciens dossiers : code de suivi créé à la demande

    const options = {
      ...(await optionsIdentite(reparation)),
      footerMessage: process.env.TICKET_FOOTER || 'Merci de votre confiance!',
    };

    const html = await pdfService.generateTicketHTML(reparation, options);

    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(html);
  } catch (error) {
    logger.error('Erreur getTicketHTML:', error);
    res.status(500).json({ success: false, message: 'Erreur lors de la génération du ticket' });
  }
};

// ============================================================
// DELETE - Supprimer plusieurs réparations
// ============================================================
exports.deleteMany = async (req, res) => {
  try {
    const { ids } = req.body;

    if (!Array.isArray(ids) || ids.length === 0) {
      return res.status(400).json({
        success: false,
        message: 'Aucune réparation à supprimer',
      });
    }

    const result = await Reparation.updateMany(
      { _id: { $in: ids }, isDeleted: false },
      {
        $set: {
          isDeleted: true,
        },
      }
    );

    logger.info(`${result.modifiedCount} réparation(s) supprimée(s) par ${req.user.username}`);
    ids.forEach((id) => commissionService.syncReparationSafe(id, req.user._id)); // ✅ commissions

    res.json({
      success: true,
      message: `${result.modifiedCount} réparation(s) supprimée(s) avec succès`,
      deletedCount: result.modifiedCount,
    });
  } catch (error) {
    logger.error('Erreur deleteMany reparations:', error);
    res.status(500).json({
      success: false,
      message: 'Erreur lors de la suppression multiple',
    });
  }
};