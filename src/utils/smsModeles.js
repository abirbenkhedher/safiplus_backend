// ============================================================
// ✅ MODÈLES DE SMS (par statut de réparation)
//
//  Chaque statut peut avoir son modèle (Status.sms) : { actif, texte }.
//   - actif null  → par défaut : actif si un texte par défaut existe pour ce libellé
//   - texte vide  → texte par défaut du libellé (Réparé, Non réparé, SAV…)
//  Variables entre accolades, remplacées à l'envoi : {client}, {numero}…
//  Le même fichier existe côté interface (src/utils/sms.js) : garder les deux alignés.
// ============================================================

const normalizeStatus = (label) => {
  if (!label) return '';
  return String(label)
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '');
};

/** Textes par défaut (libellé normalisé → texte). Même contenu que les anciens SMS. */
// ✅ Description du problème dans le SMS : « ({description}) » disparaît si la description est vide
const DEFAUTS = {
  REPARE: 'Bonjour {client}, votre réparation {numero} ({description}) est terminée. Vous pouvez venir la récupérer. - {boutique}',
  NONREPARE: "Bonjour {client}, votre appareil {numero} ({description}) n'a pas pu être réparé. Contactez-nous pour plus d'informations. - {boutique}",
  SORTIENONREPARE: 'Bonjour {client}, votre appareil {numero} ({description}) est disponible au retrait (non réparé). Merci de venir le récupérer. - {boutique}',
  SAV: 'Bonjour {client}, votre appareil {numero} ({description}) a été transmis au service après-vente. - {boutique}',
  SAVREPARE: 'Bonjour {client}, votre appareil {numero} ({description}) est de retour du SAV et est prêt. - {boutique}',
  SAVNONREPARE: "Bonjour {client}, votre appareil {numero} ({description}) n'a pas pu être réparé par le SAV. Vous pouvez venir le récupérer. - {boutique}",
};

/** Variables disponibles : [clé, libellé, exemple]. */
const VARIABLES = [
  ['client', 'Nom du client', 'Ahmed Ben Ali'],
  ['numero', 'N° de réparation', 'TUN1-R20260142'],
  ['appareil', 'Appareil', 'Apple iPhone 13'],
  ['description', 'Description du problème', 'Écran cassé'],
  ['boutique', 'Nom de la boutique', 'Safi Phone'],
  ['telephone_boutique', 'Téléphone de la boutique', '73 000 000'],
  ['prix', 'Prix total', '120,000 DT'],
  ['reste', 'Reste à payer', '45,000 DT'],
  ['lien_suivi', 'Lien de suivi', 'https://safiteck.com/s/AbCd1234EfGh5678'],
];
const EXEMPLE = Object.fromEntries(VARIABLES.map(([k, , ex]) => [k, ex]));

/** Remplace les variables connues ; une variable inconnue reste telle quelle (visible à l'aperçu). */
const rendre = (texte, vars = {}) => String(texte || '')
  .replace(/\{([a-z_]+)\}/g, (m, k) => (Object.prototype.hasOwnProperty.call(vars, k) ? String(vars[k] ?? '') : m))
  .replace(/[ \t]*\([ \t]*\)/g, '') // variable vide entre parenthèses (ex. description) : on retire « () »
  .replace(/[ \t]{2,}/g, ' ')
  .trim();

/** Modèle effectif d'un statut : { actif, texte, parDefaut, texteDefaut }. */
const modeleDuStatut = (status) => {
  const texteDefaut = DEFAUTS[normalizeStatus(status?.label)] || '';
  const perso = String(status?.sms?.texte || '').trim();
  const texte = perso || texteDefaut;
  const choix = status?.sms?.actif;
  const actif = !!texte && (typeof choix === 'boolean' ? choix : !!texteDefaut);
  return { actif, texte, parDefaut: !perso, texteDefaut };
};

// ------------------------------------------------------------
// Longueur : alphabet GSM (160 car. / SMS) ou Unicode (70 car. / SMS)
// é è à ù ì ò sont dans l'alphabet GSM ; ê â î ô ç, l'arabe, les emojis… non.
// ------------------------------------------------------------
const GSM_BASE = '@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !"#¤%&\'()*+,-./0123456789:;<=>?¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà';
const GSM_EXT = '^{}\\[~]|€\f';
const infosLongueur = (texte) => {
  const car = [...String(texte || '')];
  const horsGsm = [...new Set(car.filter((c) => !GSM_BASE.includes(c) && !GSM_EXT.includes(c)))];
  const unicode = horsGsm.length > 0;
  const longueur = unicode ? car.length : car.reduce((n, c) => n + (GSM_EXT.includes(c) ? 2 : 1), 0);
  const [un, plusieurs] = unicode ? [70, 67] : [160, 153];
  const parties = longueur === 0 ? 0 : longueur <= un ? 1 : Math.ceil(longueur / plusieurs);
  return { longueur, unicode, parties, parSms: parties > 1 ? plusieurs : un, horsGsm };
};

module.exports = { normalizeStatus, DEFAUTS, VARIABLES, EXEMPLE, rendre, modeleDuStatut, infosLongueur };
