const express = require('express');
const router = express.Router();
const path = require('path');
const fs = require('fs');
const { criarUpload } = require('../utils/upload');
const ContratoController = require('../controllers/ContratoController');
const contratoDaUnidade = require('../middlewares/contratoScope');
const { requireRole } = require('../middlewares/authMiddleware');

const uploadDir = path.join(__dirname, '..', 'public', 'uploads', 'contratos');
if (!fs.existsSync(uploadDir)) fs.mkdirSync(uploadDir, { recursive: true });

// Um subdiretório por contrato. O :id vira caminho em disco, então só aceita
// dígitos — nada de "..". Extensão e mimetype validados em utils/upload.js.
const upload = criarUpload({
  destino: (req) => {
    const id = String(req.params.id);
    if (!/^\d+$/.test(id)) throw new Error('Contrato inválido.');
    return path.join(uploadDir, id);
  },
  maxMB: 25,
});

// Todo :id de contrato é validado contra a unidade ativa antes de qualquer
// handler — inclusive antes do multer, para não gravar anexo de contrato alheio.
router.param('id', contratoDaUnidade);

// Contratos são documentos jurídico-financeiros: escrita restrita a admin/gestor
const podeEscrever = requireRole(['admin', 'gestor']);

// CRUD principal
router.get('/', ContratoController.index);
router.get('/novo', podeEscrever, ContratoController.formNovo);
router.post('/', podeEscrever, ContratoController.criar);
router.get('/:id', ContratoController.detalhes);
router.get('/:id/editar', podeEscrever, ContratoController.formEditar);
router.post('/:id', podeEscrever, ContratoController.atualizar);
router.delete('/:id', requireRole(['admin']), ContratoController.excluir);
router.post('/:id/excluir', requireRole(['admin']), ContratoController.excluir);
router.post('/:id/cancelar', podeEscrever, ContratoController.cancelar);

// Obrigações
router.post('/:id/obrigacoes', podeEscrever, ContratoController.criarObrigacao);
router.post('/:id/obrigacoes/:obrigacaoId', podeEscrever, ContratoController.atualizarObrigacao);
router.post('/:id/obrigacoes/:obrigacaoId/excluir', podeEscrever, ContratoController.excluirObrigacao);

// Pagamentos
router.post('/:id/pagamentos', podeEscrever, ContratoController.criarPagamento);
router.post('/:id/pagamentos/:pagamentoId/excluir', podeEscrever, ContratoController.excluirPagamento);

// SLAs
router.post('/:id/slas', podeEscrever, ContratoController.criarSLA);
router.post('/:id/slas/:slaId/excluir', podeEscrever, ContratoController.excluirSLA);

// Aditivos
router.post('/:id/aditivos', podeEscrever, ContratoController.criarAditivo);
router.post('/:id/aditivos/:aditivoId/excluir', podeEscrever, ContratoController.excluirAditivo);

// Anexos
router.post('/:id/anexos', podeEscrever, upload.single('anexo'), (req, res, next) => {
  ContratoController.uploadAnexo(req, res).catch(next);
});
router.post('/:id/anexos/:anexoId/excluir', podeEscrever, ContratoController.excluirAnexo);

module.exports = router;
