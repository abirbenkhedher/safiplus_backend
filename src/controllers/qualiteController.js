const mongoose = require('mongoose');
const Qualite = require('../models/Qualite');
const TypeArticle = require('../models/TypeArticle');
const Stock = require('../models/Stock');
const logger = require('../config/logger');
const { egalSansCasse } = require('../utils/regex');

const erreur = (res, e, defaut) => {
  if (e.code === 11000) return res.status(400).json({ success: false, message: 'Cette qualité existe déjà pour ce type' });
  logger.error(defaut, e);
  return res.status(500).json({ success: false, message: defaut });
};

// GET /qualites?typeArticle=… — Liste (filtrée par type d'article si demandé)
exports.getAll = async (req, res) => {
  try {
    const filter = {};
    if (req.query.typeArticle) {
      if (!mongoose.isValidObjectId(req.query.typeArticle)) return res.json({ success: true, data: [] });
      filter.typeArticle = req.query.typeArticle;
    }
    const data = await Qualite.find(filter).populate('typeArticle', 'nom').sort({ ordre: 1, nom: 1 });
    res.json({ success: true, data });
  } catch (e) { erreur(res, e, 'Erreur lors du chargement des qualités'); }
};

// POST /qualites { nom, typeArticle } — Création (renvoie l'existante si même nom)
exports.create = async (req, res) => {
  try {
    const nom = String(req.body.nom || '').trim();
    const { typeArticle } = req.body;
    if (!nom) return res.status(400).json({ success: false, message: 'Le nom est obligatoire' });
    if (!mongoose.isValidObjectId(typeArticle) || !(await TypeArticle.exists({ _id: typeArticle }))) {
      return res.status(400).json({ success: false, message: "Type d'article invalide" });
    }
    const existante = await Qualite.findOne({ typeArticle, nom: egalSansCasse(nom) });
    if (existante) return res.json({ success: true, data: existante, existed: true, message: 'Cette qualité existe déjà' });
    const ordre = await Qualite.countDocuments({ typeArticle });
    const q = await Qualite.create({ nom, typeArticle, ordre });
    logger.info(`Qualité créée : "${nom}" par ${req.user.username}`);
    res.status(201).json({ success: true, data: q });
  } catch (e) { erreur(res, e, 'Erreur lors de la création de la qualité'); }
};

// PUT /qualites/:id { nom?, ordre? } — Renommer (les articles suivent : ils pointent sur la qualité)
exports.update = async (req, res) => {
  try {
    const q = await Qualite.findById(req.params.id);
    if (!q) return res.status(404).json({ success: false, message: 'Qualité introuvable' });
    if (req.body.nom !== undefined) {
      const nom = String(req.body.nom || '').trim();
      if (!nom) return res.status(400).json({ success: false, message: 'Le nom est obligatoire' });
      q.nom = nom;
    }
    if (req.body.ordre !== undefined) q.ordre = Math.max(0, Number(req.body.ordre) || 0);
    await q.save();
    res.json({ success: true, data: q });
  } catch (e) { erreur(res, e, 'Erreur lors de la modification de la qualité'); }
};

// DELETE /qualites/:id — Refusé si des articles (toutes boutiques) l'utilisent encore
exports.delete = async (req, res) => {
  try {
    const q = await Qualite.findById(req.params.id);
    if (!q) return res.status(404).json({ success: false, message: 'Qualité introuvable' });
    const n = await Stock.collection.countDocuments({ organisation: q.organisation, qualite: q._id });
    if (n > 0) {
      return res.status(409).json({ success: false, message: `Qualité utilisée par ${n} article(s) : retirez-la d'abord de ces articles.` });
    }
    await q.deleteOne();
    res.json({ success: true, message: 'Qualité supprimée' });
  } catch (e) { erreur(res, e, 'Erreur lors de la suppression de la qualité'); }
};
