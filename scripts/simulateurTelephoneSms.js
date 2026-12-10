// scripts/simulateurTelephoneSms.js
// ============================================================
// ✅ SIMULATEUR du téléphone SMS d'une boutique (en attendant l'appli Android)
//
//  Joue le rôle de l'appli « Safiteck SMS » : vient chercher les SMS de sa boutique toutes
//  les 5 secondes, les AFFICHE (aucun SMS réel n'est envoyé), puis répond « envoyé » et « délivré ».
//
//  Jeton : Paramètres → SMS → « Lier un téléphone » (affiché sous le QR code).
//
//   npm run simulateur:sms -- --jeton=sms_xxx                          (serveur local, port 5000)
//   npm run simulateur:sms -- --jeton=sms_xxx --url=https://safiteck.com
//   options : --echec=0.3   (30 % des SMS répondent « échec », pour tester les nouveaux essais)
//             --une-fois    (un seul passage puis arrêt)
// ============================================================
const arg = (n) => (process.argv.find((a) => a.startsWith(`--${n}=`)) || '').split('=').slice(1).join('=') || null;
const JETON = arg('jeton');
const BASE = String(arg('url') || `http://localhost:${process.env.PORT || 5000}`).replace(/\/+$/, '').replace(/\/api(\/sms-passerelle)?$/, '');
const TAUX_ECHEC = Math.min(1, Math.max(0, Number(arg('echec')) || 0));
const UNE_FOIS = process.argv.includes('--une-fois');

if (!/^sms_[a-f0-9]{64}$/.test(String(JETON))) {
  console.error('Jeton manquant ou invalide : --jeton=sms_… (Paramètres → SMS → « Lier un téléphone »).');
  process.exit(2);
}

const appel = async (chemin, body = {}) => {
  const r = await fetch(`${BASE}/api/sms-passerelle${chemin}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${JETON}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) {
    const e = new Error(data.message || `HTTP ${r.status}`);
    e.code = data.code;
    throw e;
  }
  return data;
};

const heure = () => new Date().toLocaleTimeString('fr-FR');

const tour = async () => {
  const { data: lot } = await appel('/a-envoyer', { batterie: 87, enCharge: true, reseau: 'Simulateur', modele: 'Simulateur PC', versionApp: 'sim-1' });
  for (const sms of lot) {
    const echec = Math.random() < TAUX_ECHEC;
    console.log(`\n[${heure()}] 📨 SMS vers ${sms.telephone} (${sms.parties} SMS)${echec ? '  → ❌ échec simulé' : ''}\n   « ${sms.message} »`);
    await appel('/resultats', { resultats: [{ id: sms.id, statut: echec ? 'echec' : 'envoye', erreur: echec ? 'Échec simulé' : undefined }] });
    if (!echec) await appel('/resultats', { resultats: [{ id: sms.id, statut: 'delivre' }] });
  }
  return lot.length;
};

(async () => {
  const { data } = await appel('/signal', { versionApp: 'sim-1', modele: 'Simulateur PC' }).catch((e) => {
    console.error(`❌ ${e.message}`);
    process.exit(1);
  });
  console.log(`✅ Simulateur connecté : « ${data.nom} » — boutique ${data.boutique} (${BASE})`);
  console.log(UNE_FOIS ? 'Un seul passage.' : 'En attente de SMS… (Ctrl+C pour arrêter)');
  for (;;) {
    try {
      await tour();
    } catch (e) {
      console.error(`[${heure()}] ⚠️ ${e.message}`);
      if (['JETON_INVALIDE', 'SMS_INACTIF'].includes(e.code)) process.exit(1);
    }
    if (UNE_FOIS) break;
    await new Promise((r) => setTimeout(r, 5000));
  }
})();
