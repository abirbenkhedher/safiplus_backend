const express = require('express');
const router = express.Router();
const qualiteController = require('../controllers/qualiteController');
const { requireAuth } = require('../middleware/auth');
const { requirePermission } = require('../middleware/permissions');

router.use(requireAuth);

// Lecture : stock, ventes ou formulaire de réparation ; gestion : stock
router.get('/', qualiteController.getAll);
router.post('/', requirePermission('stock'), qualiteController.create);
router.put('/:id', requirePermission('stock'), qualiteController.update);
router.delete('/:id', requirePermission('stock'), qualiteController.delete);

module.exports = router;
