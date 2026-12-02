// ============================================================
// ✅ KIT DE DÉMARRAGE d'une nouvelle organisation
// ------------------------------------------------------------
// Une boutique qui s'inscrit doit pouvoir saisir sa première réparation
// tout de suite : statuts, familles / catégories, pannes courantes,
// appareils (objets → marques → modèles) et types d'articles.
//
// Les documents portent explicitement leur organisation : la fonction
// s'exécute en contexte "system" (aucun filtrage tenant).
// Idempotent : un élément déjà présent (même nom) n'est pas recréé.
// ============================================================
const { runAsSystem } = require('../config/tenantContext');
const Status = require('../models/Status');
const Famille = require('../models/Famille');
const Categorie = require('../models/Categorie');
const Panne = require('../models/Panne');
const Objet = require('../models/Objet');
const Marque = require('../models/Marque');
const Modele = require('../models/Modele');
const TypeArticle = require('../models/TypeArticle');

// Statuts reconnus par les règles métier (clôture = « Sortie réparé », restauration du stock = « non réparé »)
const STATUTS = [
  { label: 'EN COURS', parDefault: true, color: '#0d6efd' },
  { label: 'REPARE', color: '#17a2b8' },
  { label: 'SORTIE REPARE', color: '#198754', isTerminal: true },
  { label: 'NON REPARE', color: '#fd7e14' },
  { label: 'SORTIE NON REPARE', color: '#6c757d', isTerminal: true },
  { label: 'SAV EN COURS', color: '#6f42c1' },
  { label: 'SAV REPARE', color: '#20c997' },
  { label: 'SAV NON REPARE', color: '#dc3545' },
  { label: 'SAV SORTIE REPARE', color: '#28a745', isTerminal: true },
  { label: 'SAV SORTIE NON REPARE', color: '#495057', isTerminal: true },
];

// Familles → catégories (clé = nom dans seed/pannes.js, valeur = nom affiché)
const FAMILLES = [
  { nom: 'GSM', categories: { 'GSM-LCD': 'GSM-LCD', 'GSM-Hard': 'GSM-HARD', 'GSM-AUTRE': 'GSM-AUTRE' } },
  { nom: 'GSM SOFT', categories: { 'GSM-SOFT': 'GSM-SOFT' } },
  { nom: 'INFORMATIQUE', categories: { 'INFORMATIQUE-HARD': 'INFORMATIQUE-HARD', 'INFORMATIQUE-SOFT': 'INFORMATIQUE-SOFT', 'INFORMATIQUE-AUTRE': 'INFORMATIQUE-AUTRE' } },
  { nom: 'ELECTRONIQUE', categories: { ELECTRONIQUE: 'ELECTRONIQUE', 'recepteur bein': 'RECEPTEUR SATELLITE' } },
  // Vente occasion : module à part (menu « Vente occasion »), les « pannes » sont les états
  { nom: 'VENTE OCCASION', categories: { 'VENTE GSM OCCASION': 'GSM OCCASION', 'VENTE PC OCCASION': 'INFORMATIQUE OCCASION' } },
];

const TYPES_ARTICLES = ['Écran', 'Batterie', 'Connecteur de charge', 'Vitre arrière', 'Accessoire'];

const cle = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').trim().toLowerCase();

/** Insère les éléments absents (comparaison sans casse ni accents sur les champs de `champs`). */
const insererAbsents = async (Model, organisation, docs, champs) => {
  const existants = await Model.find({ organisation }).select(champs.join(' ')).lean();
  const vus = new Set(existants.map((d) => champs.map((c) => cle(d[c])).join('|')));
  const nouveaux = [];
  for (const d of docs) {
    const k = champs.map((c) => cle(d[c])).join('|');
    if (vus.has(k)) continue;
    vus.add(k);
    nouveaux.push({ ...d, organisation });
  }
  if (nouveaux.length) await Model.insertMany(nouveaux, { ordered: false });
  return Model.find({ organisation }).lean();
};

/**
 * Installe le kit de démarrage. Retourne un résumé { statuts, categories, pannes, objets, marques, modeles }.
 */
const installerKit = (organisationId) => runAsSystem(async () => {
  const organisation = organisationId;
  const resume = {};

  // 1. Statuts
  const st = await insererAbsents(Status, organisation,
    STATUTS.map((s, i) => ({ isTerminal: false, parDefault: false, ...s, order: i })), ['label']);
  resume.statuts = st.length;

  // 2. Familles + catégories
  const familles = await insererAbsents(Famille, organisation,
    FAMILLES.map((f, i) => ({ nom: f.nom, ordre: i })), ['nom']);
  const famId = new Map(familles.map((f) => [cle(f.nom), f._id]));
  const catDocs = [];
  FAMILLES.forEach((f) => Object.values(f.categories).forEach((nom, i) => catDocs.push({ nom, famille: famId.get(cle(f.nom)), ordre: i })));
  const categories = await insererAbsents(Categorie, organisation, catDocs, ['famille', 'nom']);
  resume.categories = categories.length;

  // 3. Pannes courantes par catégorie
  const pannesData = require('../../seed/pannes');
  const catId = new Map(categories.map((c) => [cle(c.nom), c._id]));
  const panneDocs = [];
  FAMILLES.forEach((f) => Object.entries(f.categories).forEach(([source, nom]) => {
    const cat = catId.get(cle(nom));
    (pannesData[source] || []).forEach((p, i) => cat && panneDocs.push({ nom: p, categorie: cat, ordre: i + 1, isActive: true }));
  }));
  resume.pannes = (await insererAbsents(Panne, organisation, panneDocs, ['categorie', 'nom'])).length;

  // 4. Appareils : objets → marques → modèles
  const { objets } = require('../../seed/data');
  const objetsBase = await insererAbsents(Objet, organisation,
    objets.map((o) => ({ nom: o.nom, ordre: o.ordre || 0 })), ['nom']);
  const objId = new Map(objetsBase.map((o) => [cle(o.nom), o._id]));
  const marqueDocs = [];
  objets.forEach((o) => (o.marques || []).forEach((m) => marqueDocs.push({ nom: m.nom, objet: objId.get(cle(o.nom)), ordre: m.ordre || 0 })));
  const marques = await insererAbsents(Marque, organisation, marqueDocs, ['objet', 'nom']);
  const marqueId = new Map(marques.map((m) => [`${m.objet}|${cle(m.nom)}`, m._id]));
  const modeleDocs = [];
  objets.forEach((o) => (o.marques || []).forEach((m) => {
    const id = marqueId.get(`${objId.get(cle(o.nom))}|${cle(m.nom)}`);
    (m.modeles || []).forEach((nom) => id && modeleDocs.push({ nom, marque: id, ordre: 0 }));
  }));
  const modeles = await insererAbsents(Modele, organisation, modeleDocs, ['marque', 'nom']);
  Object.assign(resume, { objets: objetsBase.length, marques: marques.length, modeles: modeles.length });

  // 5. Types d'articles du stock
  resume.typesArticles = (await insererAbsents(TypeArticle, organisation,
    TYPES_ARTICLES.map((nom, i) => ({ nom, ordre: i + 1, isActive: true })), ['nom'])).length;

  return resume;
});

module.exports = { installerKit, STATUTS };
