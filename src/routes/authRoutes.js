const express = require('express');
const router = express.Router();
const { 
  login, 
  refreshToken, 
  logout, 
  getMe 
} = require('../controllers/authController');
const { requireAuth } = require('../middleware/auth');
const inscription = require('../controllers/inscriptionController');
const limites = require('../middleware/rateLimit');

// Routes publiques
router.post('/login', login);
router.post('/refresh', refreshToken);
// ✅ Inscription en libre-service (essai gratuit)
router.get('/inscription/config', inscription.config);
router.post('/inscription', limites.inscription, inscription.inscription);
router.get('/inscription/identifiant', limites.identifiant, inscription.identifiant);

// Routes protégées
router.post('/logout', requireAuth, logout);
router.get('/me', requireAuth, getMe);
// ✅ Colonnes affichées des tableaux (réglage de l'utilisateur)
const colonnes = require('../controllers/colonnesController');
router.get('/colonnes', requireAuth, colonnes.lire);
router.put('/colonnes', requireAuth, colonnes.enregistrer);
const nouveautes = require('../controllers/nouveautesController');
router.get('/nouveautes', requireAuth, nouveautes.lire);
router.post('/nouveautes/vues', requireAuth, nouveautes.marquerVues);
// ✅ Langue de l'interface (français / arabe / anglais), gardée sur le compte
const langue = require('../controllers/langueController');
router.put('/langue', requireAuth, langue.enregistrer);

module.exports = router;