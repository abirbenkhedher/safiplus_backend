const winston = require('winston');
const path = require('path');

// ✅ Dossier fixe (safiplus_backend/logs), quel que soit le dossier de lancement
const logDir = process.env.LOG_DIR || path.resolve(__dirname, '..', '..', 'logs');

// ✅ Taille limitée : 5 fichiers de 5 Mo maximum par journal (les plus anciens sont supprimés).
//    Le fichier courant garde toujours le même nom (combined.log, error.log).
const MO = 1024 * 1024;
const rotation = {
  maxsize: (Number(process.env.LOG_MAX_MO) || 5) * MO,
  maxFiles: Number(process.env.LOG_MAX_FICHIERS) || 5,
  tailable: true,
};

const logger = winston.createLogger({
  level: process.env.NODE_ENV === 'production' ? 'info' : 'debug',
  format: winston.format.combine(
    winston.format.timestamp({
      format: 'YYYY-MM-DD HH:mm:ss'
    }),
    winston.format.errors({ stack: true }),
    winston.format.splat(),
    winston.format.json()
  ),
  defaultMeta: { service: 'atelier-api' },
  transports: [
    // Console
    new winston.transports.Console({
      format: winston.format.combine(
        winston.format.colorize(),
        winston.format.simple()
      )
    }),
    // Fichier erreurs
    new winston.transports.File({
      filename: path.join(logDir, 'error.log'),
      level: 'error',
      ...rotation,
    }),
    // Fichier toutes les logs
    new winston.transports.File({
      filename: path.join(logDir, 'combined.log'),
      ...rotation,
    })
  ]
});

module.exports = logger;