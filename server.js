require('dotenv').config();
const express = require('express');
const cors = require('cors');
const connectDB = require('./src/config/database');
const logger = require('./src/config/logger');
const errorHandler = require('./src/middleware/errorHandler');

// Import routes
const authRoutes = require('./src/routes/authRoutes');
const userRoutes = require('./src/routes/userRoutes');
const familleRoutes = require('./src/routes/familleRoutes');
const categorieRoutes = require('./src/routes/categorieRoutes');
const objetRoutes = require('./src/routes/objetRoutes');
const statusRoutes = require('./src/routes/statusRoutes');
const clientRoutes = require('./src/routes/clientRoutes');
const reparationRoutes = require('./src/routes/reparationRoutes');
const venteOccasionRoutes = require('./src/routes/venteOccasionRoutes'); // ✅ vente occasion (module à part)
const dashboardRoutes = require('./src/routes/dashboardRoutes');
const exportRoutes = require('./src/routes/exportRoutes');
const historyRoutes = require('./src/routes/historyRoutes');
const teamMessagesRouter = require('./src/routes/teamMessages');
const marquesRoutes =  require('./src/routes/marquesRoutes');
const modelesRoutes =  require('./src/routes/modelesRoutes');
const qualitesRoutes = require('./src/routes/qualitesRoutes'); // ✅ qualités des pièces (par type d'article)
const pannesRoutes =  require('./src/routes/pannesRoutes');
const statistiquesRoutes = require('./src/routes/statistiquesRoutes');
const zonesRoutes = require('./src/routes/zonesRoutes');
const depensesRoutes = require('./src/routes/depensesRoutes');
const commandeFournisseurRoutes = require('./src/routes/commandeFournisseurRoutes');
const achatRoutes = require('./src/routes/achatRoutes');
const catalogueRoutes = require('./src/routes/catalogueRoutes');
const importRoutes = require('./src/routes/importRoutes');
const analysesRoutes = require('./src/routes/analysesRoutes');
const stockRoutes = require('./src/routes/stockRoutes');
const promotionRoutes = require('./src/routes/promotionRoutes'); // ✅ prix promotionnels
const typeArticleRoutes = require('./src/routes/typeArticlesRoutes');
const organisationRoutes = require('./src/routes/organisationRoutes');
const boutiqueRoutes = require('./src/routes/boutiqueRoutes');
// ✅ Module atelier (cahier des charges V1.1)
const atelierRoutes = require('./src/routes/atelierRoutes');
const remunerationRoutes = require('./src/routes/remunerationRoutes');
const rapportsRoutes = require('./src/routes/rapportsRoutes');
const venteRoutes = require('./src/routes/venteRoutes'); // ✅ gestion commerciale
const copieInterneRoutes = require('./src/routes/copieInterneRoutes'); // ✅ copies internes de factures (écran seulement)
const gardienRoutes = require('./src/routes/gardienRoutes'); // ✅ gardien anti-fraude (administrateurs)
const briefingRoutes = require('./src/routes/briefingRoutes'); // ✅ briefing du matin (administrateurs)
const relanceRoutes = require('./src/routes/relanceRoutes'); // ✅ relance des clients perdus (administrateurs)
const caisseRoutes = require('./src/routes/caisseRoutes'); // ✅ caisse + rapport commercial
const pushRoutes = require('./src/routes/pushRoutes'); // ✅ notifications push (rappel des retards)
const assistantRoutes = require('./src/routes/assistantRoutes'); // ✅ assistant IA (aide)
const smsPasserelleRoutes = require('./src/routes/smsPasserelleRoutes'); // ✅ téléphone SMS des boutiques
const smsRoutes = require('./src/routes/smsRoutes'); // ✅ Paramètres → SMS (option SMS)

const helmet = require('helmet');
const limites = require('./src/middleware/rateLimit');
const { demarrerSauvegardeAuto } = require('./src/services/backupService');
const { demarrerPurgeDemandes } = require('./src/services/validationInscriptionService');
const { demarrerRappelsRetards } = require('./src/services/pushService');
const { demarrerEntretienSms } = require('./src/services/smsService');

const app = express();
const PORT = process.env.PORT || 5000;

// ✅ Derrière un proxy (nginx…) : TRUST_PROXY=1 pour lire la vraie adresse IP du client
if (process.env.TRUST_PROXY) {
  const v = process.env.TRUST_PROXY;
  app.set('trust proxy', /^\d+$/.test(v) ? Number(v) : v === 'true' ? true : v);
}
app.disable('x-powered-by');

// ✅ En-têtes de sécurité HTTP. L'API ne sert que du JSON : la politique de contenu
//    stricte ne gêne rien. Les ressources (tickets, exports) restent lisibles par le frontend.
app.use(helmet({ crossOriginResourcePolicy: { policy: 'cross-origin' } }));

// Middleware
app.use(cors({
  origin: [
    'http://localhost:3000',
    'http://localhost:5173',
    process.env.FRONTEND_URL
  ].filter(Boolean),
  credentials: true,
  allowedHeaders: ['Content-Type', 'Authorization', 'X-Boutique-Id', 'Idempotency-Key'],
  exposedHeaders: ['Content-Disposition', 'Idempotent-Replay'],
}));

// ✅ Taille maximale d'une requête JSON (les fichiers passent par des envois dédiés, limités à part)
const LIMITE_JSON = process.env.JSON_LIMIT || '2mb';
app.use(express.json({ limit: LIMITE_JSON }));
app.use(express.urlencoded({ limit: LIMITE_JSON, extended: true }));

// ✅ Limites de requêtes (force brute sur la connexion, saturation)
app.use('/api/auth/login', limites.login);
app.use('/api/auth/refresh', limites.refresh);
app.use('/api', limites.api);

// Logger middleware
app.use((req, res, next) => {
  logger.info(`${req.method} ${req.url}`);
  next();
});

// Routes
app.use('/api/auth', authRoutes);
app.use('/api/users', userRoutes);
app.use('/api/familles', familleRoutes);
app.use('/api/categories', categorieRoutes);
app.use('/api/objets', objetRoutes);
app.use('/api/statuses', statusRoutes);
app.use('/api/clients', clientRoutes);
app.use('/api/reparations', reparationRoutes);
app.use('/api/ventes-occasion', venteOccasionRoutes);
app.use('/api/dashboard', dashboardRoutes);
app.use('/api/export', exportRoutes);
app.use('/api/history', historyRoutes);
app.use('/api/team-messages', teamMessagesRouter);
app.use('/api/marques', marquesRoutes);
app.use('/api/modeles', modelesRoutes);
app.use('/api/qualites', qualitesRoutes);
app.use('/api/pannes', pannesRoutes);
app.use("/api/statistiques", statistiquesRoutes);
app.use('/api/zones', zonesRoutes);
app.use('/api/depenses', depensesRoutes);
app.use('/api/commandes-fournisseurs', commandeFournisseurRoutes); // ✅ bons de commande fournisseur
app.use('/api/achats', achatRoutes); // ✅ réceptions, dette et règlements fournisseur, retours
app.use('/api/import', importRoutes); // ✅ §3.2 lecture de tableaux Excel / CSV
app.use('/api/catalogue', catalogueRoutes); // ✅ §2.3 catalogue d'articles (arbre facultatif)
app.use('/api/analyses', analysesRoutes); // ✅ palmarès, santé des articles, comparaison (cahier déc. 2026)
app.use('/api/stock', stockRoutes);
app.use('/api/promotions', promotionRoutes);
app.use('/api/typearticles',typeArticleRoutes);
app.use('/api/organisations', organisationRoutes);
app.use('/api/boutiques', boutiqueRoutes);
app.use('/api/atelier', atelierRoutes);
app.use('/api/remuneration', remunerationRoutes);
app.use('/api/rapports', rapportsRoutes);
app.use('/api/ventes', venteRoutes.ventes);
app.use('/api/reglements', venteRoutes.reglements);
app.use('/api/registre-factures', copieInterneRoutes);
app.use('/api/gardien', gardienRoutes);
app.use('/api/briefing', briefingRoutes);
app.use('/api/relances', relanceRoutes);
app.use('/api/caisse', caisseRoutes.caisse);
app.use('/api/rapport-commercial', caisseRoutes.rapport);
app.use('/api/push', pushRoutes);
app.use('/api/assistant', assistantRoutes);
app.use('/api/sms-passerelle', smsPasserelleRoutes);
app.use('/api/sms', smsRoutes);

// Error handler
app.use(errorHandler);

// Start server
const startServer = async () => {
  try {
    await connectDB();
    // ✅ Index uniques garantissant des règles métier : signaler s'ils ne peuvent pas être créés
    //    (données en double à corriger), au lieu d'échouer en silence.
    for (const nom of ['ParametresAtelier', 'SessionCaisse']) {
      require('mongoose').model(nom).init()
        .catch((e) => logger.error(`⚠️ Index unique non créé pour ${nom} : ${e.message} (doublons à corriger dans la base)`));
    }
    // ✅ Stock : index d'unicité avec la désignation libre (remplace l'ancien)
    require('./src/models/Stock').migrerIndex()
      .catch((e) => logger.error(`⚠️ Index du stock non migré : ${e.message}`));
    app.listen(PORT, () => {
      logger.info(`🚀 Serveur démarré sur http://localhost:${PORT}`);
      logger.info(`📊 Environnement: ${process.env.NODE_ENV}`);
    });
    demarrerSauvegardeAuto(); // ✅ sauvegarde quotidienne (BACKUP_AUTO=false pour désactiver)
    demarrerPurgeDemandes(); // ✅ inscriptions en attente / refusées depuis plus de 30 jours supprimées
    demarrerRappelsRetards(); // ✅ notifications push des retards (9 h – 18 h, toutes les 30 min)
    demarrerEntretienSms(); // ✅ SMS bloqués (téléphone éteint) : remis en file ou abandonnés, toutes les 10 min
  } catch (error) {
    logger.error('❌ Erreur lors du démarrage:', error);
    process.exit(1);
  }
};

startServer();

process.on('SIGTERM', () => {
  logger.info('SIGTERM reçu, arrêt du serveur...');
  process.exit(0);
});