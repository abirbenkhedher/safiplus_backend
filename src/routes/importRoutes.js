const express = require('express');
const multer = require('multer');
const ExcelJS = require('exceljs');
const { requireAuth } = require('../middleware/auth');
const { AppError } = require('../utils/appError');

// ============================================================
// ✅ §3.2 POST /api/import/tableau (fichier .xlsx ou .csv) → cellules en texte
//   Lecture seulement : rien n'est enregistré. Première feuille, 2 000 lignes au plus.
// ============================================================
const router = express.Router();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024 } });
const MAX = 2000;

const texteCellule = (v) => {
  if (v === null || v === undefined) return '';
  if (typeof v === 'object') {
    if (v.result !== undefined) return texteCellule(v.result); // formule : valeur calculée
    if (v.richText) return v.richText.map((t) => t.text).join('');
    if (v.text !== undefined) return String(v.text);
    if (v instanceof Date) return v.toISOString().slice(0, 10);
  }
  return String(v);
};

router.post('/tableau', requireAuth, upload.single('fichier'), async (req, res) => {
  if (!req.file) throw new AppError('Aucun fichier');
  const nom = String(req.file.originalname || '').toLowerCase();
  let rows = [];
  if (nom.endsWith('.csv') || nom.endsWith('.txt')) {
    const txt = req.file.buffer.toString('utf8').replace(/^\uFEFF/, '');
    const lignes = txt.replace(/\r/g, '').split('\n').filter((l) => l.trim());
    const sep = lignes.some((l) => l.includes(';')) ? ';' : lignes.some((l) => l.includes('\t')) ? '\t' : ',';
    rows = lignes.map((l) => l.split(sep).map((c) => c.trim().replace(/^"(.*)"$/, '$1')));
  } else if (nom.endsWith('.xlsx')) {
    const wb = new ExcelJS.Workbook();
    try { await wb.xlsx.load(req.file.buffer); } catch { throw new AppError('Fichier Excel illisible (format .xlsx attendu)'); }
    const ws = wb.worksheets[0];
    if (!ws) throw new AppError('Le fichier ne contient aucune feuille');
    ws.eachRow({ includeEmpty: false }, (row) => {
      if (rows.length >= MAX) return;
      const cells = [];
      for (let c = 1; c <= row.cellCount; c++) cells.push(texteCellule(row.getCell(c).value).trim());
      if (cells.some((x) => x)) rows.push(cells);
    });
  } else {
    throw new AppError('Format accepté : .xlsx ou .csv');
  }
  res.json({ success: true, data: { rows: rows.slice(0, MAX), tronque: rows.length > MAX } });
});

module.exports = router;
