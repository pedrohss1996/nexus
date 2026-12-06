const express = require('express');
const router = express.Router();
const path = require('path');
const fs = require('fs');
const { criarUpload } = require('../utils/upload');
const FornecedorController = require('../controllers/FornecedorController');
const { authenticateToken, requireRole } = require('../middlewares/authMiddleware');
const loadUnidades = require('../middlewares/loadUnidades');

router.use(authenticateToken);
router.use(loadUnidades);

// Armazenamento de anexos por fornecedor
const uploadDir = path.join(__dirname, '..', 'public', 'uploads', 'fornecedores');
if (!fs.existsSync(uploadDir)) fs.mkdirSync(uploadDir, { recursive: true });

// Um subdiretório por fornecedor. O :id vira caminho em disco, então só aceita
// dígitos — nada de "..". Extensão e mimetype validados em utils/upload.js.
const uploadAnexos = criarUpload({
  destino: (req) => {
    const id = String(req.params.id);
    if (!/^\d+$/.test(id)) throw new Error('Fornecedor inválido.');
    return path.join(uploadDir, id);
  },
  maxMB: 15,
  mensagem: 'Tipo de arquivo não permitido. Use PDF, DOC, XLS, ODT/ODS, CSV, TXT, imagens ou ZIP.',
});

// Cadastro de fornecedores é compartilhado pelo grupo hospitalar (não é
// escopado por unidade), então a escrita fica restrita a admin/gestor.
const podeEscrever = requireRole(['admin', 'gestor']);

// Rotas de fornecedores
router.get('/', FornecedorController.index);
router.get('/novo', podeEscrever, FornecedorController.create);
router.post('/', podeEscrever, FornecedorController.store);
router.get('/:id/editar', podeEscrever, FornecedorController.edit);
router.get('/:id', FornecedorController.show);
router.post('/:id', podeEscrever, FornecedorController.update);
router.delete('/:id', requireRole(['admin']), FornecedorController.destroy);

// Anexos
router.post('/:id/anexos', podeEscrever, uploadAnexos.single('anexo'), (req, res, next) => {
  FornecedorController.uploadAnexo(req, res).catch(next);
});
router.delete('/:id/anexos/:anexoId', podeEscrever, FornecedorController.destroyAnexo);
router.post('/:id/anexos/:anexoId/excluir', podeEscrever, FornecedorController.destroyAnexo);

module.exports = router;
