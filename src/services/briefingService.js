const DocumentVente = require('../models/DocumentVente');
const Reparation = require('../models/Reparation');
const Stock = require('../models/Stock');
const { getTenant } = require('../config/tenantContext');
const logger = require('../config/logger');

// ============================================================
// ✅ BRIEFING DU MATIN (administrateurs)
// ------------------------------------------------------------
// Quelques phrases sur le dernier jour d'activité et sur ce qui attend aujourd'hui :
// ventes et réparations (comparées au même jour de la semaine précédente), meilleure vente,
// retards, appareils à rendre, articles bientôt en rupture, échéances clients, alertes du gardien.
// Phrases construites par des règles à partir des chiffres (sans IA externe : gratuit, illimité).
// Chaque partie est indépendante : si l'une échoue, les autres s'affichent quand même.
// ============================================================
const JOUR = 86400000;
const r3 = (n) => Math.round((Number(n) || 0) * 1000) / 1000;
const fmt = (n) => `${r3(n).toLocaleString('fr-FR', { maximumFractionDigits: 3 })} DT`;
const debutJour = (d) => { const x = new Date(d); x.setHours(0, 0, 0, 0); return x; };
const finJour = (d) => { const x = new Date(d); x.setHours(23, 59, 59, 999); return x; };
const JOURS = ['dimanche', 'lundi', 'mardi', 'mercredi', 'jeudi', 'vendredi', 'samedi'];
const nomJour = (d) => `${JOURS[d.getDay()]} ${String(d.getDate()).padStart(2, '0')}/${String(d.getMonth() + 1).padStart(2, '0')}`;
const pluriel = (n, mot, motPluriel = `${mot}s`) => `${n} ${n > 1 ? motPluriel : mot}`;
const variation = (a, b) => (b > 0 ? Math.round(((a - b) / b) * 100) : null);
const tonVariation = (v) => (v == null ? 'info' : v >= 10 ? 'bon' : v <= -10 ? 'attention' : 'info');
const texteVariation = (v, jourCompare, avant = ', ') => (v == null ? '' : `${avant}${v > 0 ? '+' : ''}${v} % par rapport à ${JOURS[jourCompare.getDay()]} dernier`);

const prixTotal = (r) => (Number(r.prix) || 0)
  + (r.diagnosticImprevus?.imprevus || []).filter((i) => i.accepte === true).reduce((s, i) => s + (Number(i.prixSupplementaire) || 0), 0);

/** Ventes d'une journée : CA HT net des avoirs, nombre de ventes, article le plus vendu. */
const ventesDuJour = async (d0, d1) => {
  const docs = await DocumentVente.find({ type: { $in: ['FACTURE', 'TICKET', 'AVOIR'] }, statut: 'valide', isDeleted: false, date: { $gte: d0, $lte: d1 } })
    .select('type totalHT lignes.type lignes.stock lignes.designation lignes.quantite').lean();
  let ca = 0; let nb = 0;
  const articles = new Map();
  for (const d of docs) {
    const avoir = d.type === 'AVOIR';
    ca += (avoir ? -1 : 1) * (Number(d.totalHT) || 0);
    if (avoir) continue;
    nb += 1;
    for (const l of d.lignes || []) {
      if (l.type !== 'article' || !l.stock) continue;
      const k = String(l.stock);
      const a = articles.get(k) || { nom: l.designation, qte: 0 };
      a.qte += Number(l.quantite) || 0;
      articles.set(k, a);
    }
  }
  const top = [...articles.values()].sort((a, b) => b.qte - a.qte)[0] || null;
  return { ca: r3(ca), nb, top };
};

/** Réparations d'une journée : rendues (CA réalisé) et reçues. */
const reparationsDuJour = async (d0, d1) => {
  const { filtreRealise } = require('./reparationsRealisees');
  const [rendues, recues] = await Promise.all([
    Reparation.find({ isDeleted: { $ne: true }, ...(await filtreRealise(d0, d1)) }).select('prix diagnosticImprevus.imprevus').lean(),
    Reparation.countDocuments({ isDeleted: { $ne: true }, dateReception: { $gte: d0, $lte: d1 } }),
  ]);
  return { rendues: rendues.length, ca: r3(rendues.reduce((s, r) => s + prixTotal(r), 0)), recues };
};

/** Dernier jour avec de l'activité avant aujourd'hui (14 jours au plus), sinon hier. */
const jourDeReference = async ({ atelier, commerce }, auj) => {
  const depuis = new Date(auj.getTime() - 14 * JOUR);
  const [v, r] = await Promise.all([
    commerce ? DocumentVente.findOne({ type: { $in: ['FACTURE', 'TICKET'] }, statut: 'valide', isDeleted: false, date: { $gte: depuis, $lt: auj } }).sort({ date: -1 }).select('date').lean() : null,
    atelier ? Reparation.findOne({ isDeleted: { $ne: true }, dateReception: { $gte: depuis, $lt: auj } }).sort({ dateReception: -1 }).select('dateReception').lean() : null,
  ]);
  const dates = [v?.date, r?.dateReception].filter(Boolean).map((d) => new Date(d).getTime());
  return debutJour(dates.length ? new Date(Math.max(...dates)) : new Date(auj.getTime() - JOUR));
};

/** Articles qui seront épuisés dans 7 jours au plus, au rythme des 30 derniers jours. */
const bientotEnRupture = async () => {
  const { mesurerPeriode } = require('./statsCatalogueService');
  const to = new Date();
  const from = new Date(to.getTime() - 30 * JOUR);
  const mesures = await mesurerPeriode({ from, to });
  const ids = [...mesures.entries()].filter(([, m]) => (m.vendusM || 0) + (m.atelierM || 0) > 0).map(([k]) => k);
  if (!ids.length) return { bientot: [], epuises: 0 };
  const stocks = await Stock.find({ _id: { $in: ids }, isActive: { $ne: false }, usage: { $ne: 'occasion' } })
    .select('designation quantite typeArticle marque modele qualite code').populate('typeArticle marque modele qualite', 'nom').lean();
  const bientot = [];
  let epuises = 0;
  for (const st of stocks) {
    const m = mesures.get(String(st._id));
    const parJour = ((m.vendusM || 0) + (m.atelierM || 0)) / 1000 / 30;
    const q = Number(st.quantite) || 0;
    if (parJour <= 0) continue;
    if (q <= 0) { epuises += 1; continue; }
    const jours = q / parJour;
    if (jours <= 7) bientot.push({ nom: Stock.nomDe(st), jours: Math.max(1, Math.round(jours)), quantite: q });
  }
  bientot.sort((a, b) => a.jours - b.jours);
  return { bientot, epuises };
};

/**
 * Briefing de l'administrateur connecté.
 * @returns {{ date, jourReference, salutation, lignes: [{ cle, icone, ton, texte, lien? }] }}
 */
const briefing = async (user) => {
  const ctx = getTenant() || {};
  const modules = ctx.modules || {};
  const atelier = modules.atelier !== false;
  const commerce = modules.commercial !== false;
  const maintenant = new Date();
  const auj = debutJour(maintenant);
  const ref = await jourDeReference({ atelier, commerce }, auj);
  const compare = new Date(ref.getTime() - 7 * JOUR);
  const hier = ref.getTime() === auj.getTime() - JOUR;
  const quand = hier ? `Hier (${nomJour(ref)})` : `Dernier jour d'activité (${nomJour(ref)})`;

  const lignes = [];
  const partie = async (nom, fn) => {
    try { await fn(); } catch (e) { logger.warn(`Briefing : partie « ${nom} » ignorée : ${e.message}`); }
  };

  await Promise.all([
    commerce && partie('ventes', async () => {
      const [a, b] = await Promise.all([ventesDuJour(ref, finJour(ref)), ventesDuJour(compare, finJour(compare))]);
      if (!a.nb && !a.ca) {
        lignes.push({ cle: 'ventes', ordre: 1, icone: 'ventes', ton: 'info', texte: `${quand} : aucune vente.` });
        return;
      }
      const v = variation(a.ca, b.ca);
      lignes.push({
        cle: 'ventes', ordre: 1, icone: 'ventes', ton: tonVariation(v),
        texte: `${quand} : ${fmt(a.ca)} HT de ventes (${pluriel(a.nb, 'vente')})${texteVariation(v, compare)}.`,
        lien: '/ventes',
      });
      if (a.top && a.top.qte > 1) {
        lignes.push({ cle: 'top', ordre: 3, icone: 'top', ton: 'bon', texte: `Le plus vendu : ${a.top.nom} (${r3(a.top.qte).toLocaleString('fr-FR')}).` });
      }
    }),
    atelier && partie('reparations', async () => {
      const [a, b] = await Promise.all([reparationsDuJour(ref, finJour(ref)), reparationsDuJour(compare, finJour(compare))]);
      if (!a.rendues && !a.recues) return;
      const v = variation(a.ca, b.ca);
      const morceaux = [];
      if (a.rendues) morceaux.push(`${pluriel(a.rendues, 'réparation rendue', 'réparations rendues')} (${fmt(a.ca)})`);
      if (a.recues) morceaux.push(`${pluriel(a.recues, 'appareil reçu', 'appareils reçus')}`);
      lignes.push({
        cle: 'reparations', ordre: 2, icone: 'reparations', ton: a.rendues ? tonVariation(v) : 'info',
        texte: `Atelier ${hier ? 'hier' : `le ${nomJour(ref)}`} : ${morceaux.join(' et ')}${a.rendues ? texteVariation(v, compare, ' ; chiffre ') : ''}.`,
        lien: '/reparations',
      });
    }),
    atelier && partie('retards', async () => {
      const { critereRetard } = require('./retardService');
      const critere = await critereRetard(48);
      if (!critere) return;
      const n = await Reparation.countDocuments({ isDeleted: false, ...critere });
      if (n) lignes.push({ cle: 'retards', ordre: 10, icone: 'retard', ton: 'attention', texte: `${pluriel(n, 'réparation', 'réparations')} en retard (en cours depuis plus de 48 h).`, lien: '/reparations?retard=1' });
    }),
    atelier && partie('a-rendre', async () => {
      const { filtreReparesNonLivres } = require('./reparationsRealisees');
      const q = { isDeleted: { $ne: true }, ...(await filtreReparesNonLivres()) };
      const [n, ancien] = await Promise.all([
        Reparation.countDocuments(q),
        Reparation.findOne(q).sort({ dateFinReelle: 1, dateReception: 1 }).select('dateFinReelle dateReception').lean(),
      ]);
      if (!n) return;
      const depuis = ancien ? Math.floor((maintenant - new Date(ancien.dateFinReelle || ancien.dateReception)) / JOUR) : 0;
      lignes.push({
        cle: 'a-rendre', ordre: 11, icone: 'rendre', ton: depuis >= 7 ? 'attention' : 'info',
        texte: `${n > 1 ? `${n} appareils réparés attendent leur client` : '1 appareil réparé attend son client'}${depuis >= 2 ? ` (${n > 1 ? 'le plus ancien ' : ''}depuis ${depuis} jours)` : ''}.`,
        lien: '/reparations',
      });
    }),
    partie('stock', async () => {
      const { bientot, epuises } = await bientotEnRupture();
      if (bientot.length) {
        const liste = bientot.slice(0, 3).map((x) => `${x.nom} (≈ ${pluriel(x.jours, 'jour')})`).join(', ');
        lignes.push({
          cle: 'rupture', ordre: 12, icone: 'stock', ton: 'attention',
          texte: `Bientôt en rupture : ${liste}${bientot.length > 3 ? ` et ${bientot.length - 3} autre(s)` : ''}.`,
          lien: '/stock/alertes',
        });
      }
      if (epuises) {
        lignes.push({ cle: 'epuises', ordre: 13, icone: 'stock', ton: 'attention', texte: `${pluriel(epuises, 'article vendu ces 30 derniers jours est', 'articles vendus ces 30 derniers jours sont')} déjà épuisé${epuises > 1 ? 's' : ''}.`, lien: '/stock/alertes' });
      }
    }),
    commerce && partie('echeances', async () => {
      const { lister } = require('./echeancesClientsService');
      const r = await lister({});
      const aujourdhui = Number(r?.previsions?.aujourdhui) || 0;
      const echu = Number(r?.kpis?.echu) || 0;
      const morceaux = [];
      if (aujourdhui > 0) morceaux.push(`${fmt(aujourdhui)} d'échéances clients à encaisser aujourd'hui`);
      if (echu > 0) morceaux.push(`${fmt(echu)} déjà échus`);
      if (morceaux.length) {
        lignes.push({ cle: 'echeances', ordre: 14, icone: 'argent', ton: echu > 0 ? 'attention' : 'info', texte: `${morceaux.join(' · ')}.`.replace(/^./, (c) => c.toUpperCase()), lien: '/reglements?tab=echeances' });
      }
    }),
    partie('gardien', async () => {
      const { analyser } = require('./gardienService');
      const { resume } = await analyser({}, user);
      if (resume.haute) {
        lignes.push({ cle: 'gardien', ordre: 4, icone: 'gardien', ton: 'attention', texte: `Gardien : ${pluriel(resume.haute, 'alerte grave', 'alertes graves')} à regarder${resume.aVoir > resume.haute ? ` (${resume.aVoir} en tout)` : ''}.`, lien: '/gardien' });
      } else if (resume.aVoir) {
        lignes.push({ cle: 'gardien', ordre: 15, icone: 'gardien', ton: 'info', texte: `Gardien : ${pluriel(resume.aVoir, 'alerte', 'alertes')} à vérifier, aucune grave.`, lien: '/gardien' });
      }
    }),
  ].filter(Boolean));

  lignes.sort((a, b) => a.ordre - b.ordre);
  const aFaire = lignes.filter((l) => l.ton === 'attention').length;
  if (!lignes.some((l) => l.ordre >= 4)) {
    lignes.push({ cle: 'calme', ordre: 99, icone: 'ok', ton: 'bon', texte: 'Rien d\'urgent ce matin : pas de retard, pas de rupture proche, pas d\'alerte grave.' });
  }
  const heure = maintenant.getHours();
  const prenom = user?.firstName || user?.username || '';
  return {
    date: maintenant,
    jourReference: ref,
    jourComparaison: compare,
    salutation: `${heure < 18 ? 'Bonjour' : 'Bonsoir'}${prenom ? ` ${prenom}` : ''}`,
    aFaire,
    lignes: lignes.map(({ ordre, ...l }) => l),
  };
};

module.exports = { briefing, bientotEnRupture };
