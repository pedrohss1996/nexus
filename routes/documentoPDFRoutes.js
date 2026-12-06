const express = require('express');
const router = express.Router();
const DocumentoPDFController = require('../controllers/DocumentoPDFController');
const { requireRole } = require('../middlewares/authMiddleware');

// Templates definem o conteúdo oficial dos documentos gerados: criar, editar e
// excluir é restrito a admin/gestor. Visualizar e gerar continua liberado.
const podeEditarTemplate = requireRole(['admin', 'gestor']);

// Rotas de templates de documentos PDF
router.get('/', DocumentoPDFController.index);
router.get('/novo', podeEditarTemplate, DocumentoPDFController.novo);
router.post('/criar', podeEditarTemplate, DocumentoPDFController.criar);
router.get('/:id/editar', podeEditarTemplate, DocumentoPDFController.editar);
router.post('/:id/atualizar', podeEditarTemplate, DocumentoPDFController.atualizar);
router.delete('/:id', podeEditarTemplate, DocumentoPDFController.excluir);
router.post('/:id/excluir', podeEditarTemplate, DocumentoPDFController.excluir);

// Rotas de geração de PDF
router.get('/:id/gerar', DocumentoPDFController.gerarFormulario);
router.post('/:id/gerar', DocumentoPDFController.gerar);

// Download e histórico
router.get('/download/:nomeArquivo', DocumentoPDFController.download);
router.get('/historico', DocumentoPDFController.historico);

module.exports = router;
