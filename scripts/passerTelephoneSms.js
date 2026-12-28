// scripts/passerTelephoneSms.js
// ============================================================
// ✅ SMS : passer les sociétés encore sur textbee vers l'appli « Safiteck SMS »
//    (le téléphone Android de chaque boutique).
//
//  Pour chaque société en passerelle « textbee », le script montre ses boutiques et
//  les téléphones déjà branchés (QR code scanné dans Paramètres → SMS).
//  ⚠️ Aucun repli : une boutique SANS téléphone garde ses SMS en attente jusqu'à ce
//  qu'un téléphone soit branché. Brancher les téléphones avant (ou juste après) --apply.
//
//  L'option SMS (actif, quota, offert/payant) ne change pas : seule la passerelle change.
//  Les SMS de la plateforme (alertes du super admin) restent sur textbee.
//  Rejouable sans risque.
//
//   npm run sms:telephone                          (simulation : rien n'est écrit)
//   npm run sms:telephone -- --apply               (toutes les sociétés sur textbee)
//   npm run sms:telephone -- --apply --org="Nom"   (une seule société)
//   npm run sms:telephone -- --retour --apply --org="Nom"   (revenir à textbee pour une société)
// ============================================================
require('dotenv').config();
const mongoose = require('mongoose');

const APPLY = process.argv.includes('--apply');
const RETOUR = process.argv.includes('--retour');
const ORG = (process.argv.find((a) => a.startsWith('--org=')) || '').slice(6).trim();
const URI = process.env.MIGRATE_MONGODB_URI || process.env.MONGODB_URI;

const echapper = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

(async () => {
  if (RETOUR && !ORG) throw new Error('--retour demande --org="Nom de la société"');
  await mongoose.connect(URI);
  const db = mongoose.connection;
  const orgs = db.collection('organisations');
  const boutiques = db.collection('boutiques');
  const appareils = db.collection('smsappareils');

  const depart = RETOUR ? 'telephone' : 'textbee';
  const arrivee = RETOUR ? 'textbee' : 'telephone';
  const filtre = RETOUR
    ? { 'sms.passerelle': { $ne: 'textbee' } }
    : { 'sms.passerelle': 'textbee' };
  if (ORG) filtre.nom = { $regex: `^${echapper(ORG)}$`, $options: 'i' };

  const liste = await orgs.find(filtre).project({ nom: 1, sms: 1, isActive: 1 }).sort({ nom: 1 }).toArray();
  if (ORG && !liste.length) {
    console.log(`Aucune société « ${ORG} » en passerelle ${depart}.`);
  }
  console.log(`${liste.length} société(s) à passer de ${depart} à ${arrivee} :\n`);

  let sansTelephone = 0;
  for (const o of liste) {
    const bs = await boutiques.find({ organisation: o._id, isActive: { $ne: false } }).project({ nom: 1 }).sort({ nom: 1 }).toArray();
    const tel = await appareils.find({ organisation: o._id, actif: { $ne: false } }).project({ boutique: 1, nom: 1, dernierSignal: 1 }).toArray();
    const etat = [o.isActive === false ? 'société désactivée' : null, o.sms?.actif ? 'option SMS active' : 'option SMS inactive'].filter(Boolean).join(', ');
    console.log(`• ${o.nom} (${etat})`);
    for (const b of bs) {
      const t = tel.filter((a) => String(a.boutique) === String(b._id));
      if (!t.length) sansTelephone += 1;
      const detail = t.length
        ? t.map((a) => `${a.nom}${a.dernierSignal ? `, dernier signal ${new Date(a.dernierSignal).toLocaleString('fr-FR')}` : ', jamais connecté'}`).join(' ; ')
        : '⚠️ aucun téléphone branché';
      console.log(`    - ${b.nom} : ${detail}`);
    }
  }

  if (!RETOUR && sansTelephone) {
    console.log(`\n⚠️ ${sansTelephone} boutique(s) sans téléphone : leurs SMS resteront en attente tant qu'un téléphone n'est pas branché (Paramètres → SMS → QR code).`);
  }

  if (!APPLY) {
    console.log('\nSimulation : rien n\'a été écrit. Relancez avec --apply pour appliquer.');
  } else if (liste.length) {
    const r = await orgs.updateMany({ _id: { $in: liste.map((o) => o._id) } }, { $set: { 'sms.passerelle': arrivee } });
    console.log(`\n✅ ${r.modifiedCount} société(s) passées en passerelle ${arrivee}.`);
  } else {
    console.log('\nRien à faire.');
  }
  await mongoose.disconnect();
})().catch(async (e) => {
  console.error('❌', e.message);
  await mongoose.disconnect().catch(() => {});
  process.exit(1);
});
