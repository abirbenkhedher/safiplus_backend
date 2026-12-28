// ============================================================
// ✅ RECHERCHE D'ARTICLES (§2.2) — une seule règle partout :
//   - référence ou code-barres EXACT : en tête (douchette, saisie « CH-045 »)
//   - sinon tous les mots, dans n'importe quel ordre, sans accents ni casse
//     (« chargeur 45W » = « 45w Chargeur ») ; espaces et tirets ignorés en
//     second choix (« 45 W » = « 45W », « CH045 » = « CH-045 »)
// Miroir front : safiplus_frontend/src/utils/recherche.js
// ============================================================
const plier = (s) => String(s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
const compact = (s) => plier(s).replace(/[^a-z0-9]/g, '');
const mots = (terme) => plier(terme).split(/\s+/).filter(Boolean);

/**
 * Score d'un article pour un terme : 3 = code / référence exact, 2 = tous les mots,
 * 1 = tous les mots sans espaces ni ponctuation, 0 = non trouvé (terme vide : 1).
 */
const scoreArticle = ({ code = '', reference = '', texte = '' }, terme) => {
  const t = plier(terme).trim();
  if (!t) return 1;
  if ((code && plier(code) === t) || (reference && plier(reference) === t)
    || (compact(t) && (compact(code) === compact(t) || compact(reference) === compact(t)))) return 3;
  const tout = plier(`${code} ${reference} ${texte}`);
  const ms = mots(t);
  if (ms.every((m) => tout.includes(m))) return 2;
  const c = compact(tout);
  if (ms.every((m) => !compact(m) || c.includes(compact(m)))) return 1;
  return 0;
};

/**
 * Filtre + tri : les meilleurs d'abord, puis l'ordre donné par `nom`.
 * ✅ 2026-12-23 : rien trouvé → recherche qui tolère les fautes (rechercheTolerante.js) ;
 *    `info` (facultatif) reçoit alors { correction, ignores } pour afficher « Résultats pour … ».
 */
const filtrerArticles = (list, terme, champs, nom = () => '', info = null) => {
  if (!String(terme || '').trim()) return list;
  const trouves = list
    .map((a) => ({ a, s: scoreArticle(champs(a), terme) }))
    .filter((x) => x.s > 0)
    .sort((x, y) => y.s - x.s || String(nom(x.a)).localeCompare(String(nom(y.a)), 'fr'))
    .map((x) => x.a);
  if (trouves.length) return trouves;
  const r = require('./rechercheTolerante').rechercheTolerante(list, terme, champs, nom);
  if (info && r.resultats.length) Object.assign(info, { correction: r.correction, ignores: r.ignores });
  return r.resultats;
};

module.exports = { plier, compact, mots, scoreArticle, filtrerArticles };
