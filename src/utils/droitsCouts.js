// ============================================================
// ✅ §3.1 Contrôle des droits sur les coûts d'achat
//   Voient les coûts : administrateur, « voir les marges », statistiques / rapports,
//   et ceux qui saisissent les achats ou corrigent le CMP (ils les connaissent déjà).
//   Les autres ne reçoivent jamais ces champs (retirés de la réponse, pas seulement cachés).
// ============================================================
const DROITS = ['voir_marges', 'statistiques', 'rapports', 'rapport_commercial', 'achats', 'depenses', 'stock_modifier_tout']; // achats / dépenses : saisissent les prix d'achat
const CHAMPS = new Set(['cmp', 'dernierCoutAchat', 'coutUnitaire', 'coutManuel', 'coutReference', 'cmpAvant', 'cmpApres', 'prixAchat', 'valeurStock', 'valeur_stock', 'valeur', 'valeurEcarts', 'valeurTotale']);

const voitCouts = (user) => ['ADMIN', 'SUPER_ADMIN'].includes(user?.role) || (user?.permissions || []).some((p) => DROITS.includes(p));

const retirer = (v, vus = new Set()) => {
  if (!v || typeof v !== 'object' || vus.has(v)) return v;
  vus.add(v);
  if (Array.isArray(v)) { v.forEach((x) => retirer(x, vus)); return v; }
  for (const k of Object.keys(v)) {
    if (CHAMPS.has(k)) delete v[k];
    else retirer(v[k], vus);
  }
  return v;
};

/** Middleware : retire les coûts des réponses JSON pour les personnes sans le droit. */
const masquerCouts = (req, res, next) => {
  const json = res.json.bind(res);
  res.json = (corps) => {
    if (!req.user || voitCouts(req.user)) return json(corps);
    const copie = JSON.parse(JSON.stringify(corps ?? null)); // documents Mongoose → objets simples
    return json(retirer(copie));
  };
  next();
};

module.exports = { voitCouts, masquerCouts, CHAMPS };
