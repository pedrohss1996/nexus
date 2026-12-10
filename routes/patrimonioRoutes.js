const express = require('express');
const path = require('path');
const router = express.Router();
const PatrimonioController = require('../controllers/PatrimonioController');
const { criarUpload, IMAGENS } = require('../utils/upload');

// Tudo do módulo passa pelo contexto de acesso (papéis, gestor, responsável)
router.use(PatrimonioController.carregarContexto);

// Arquivos chegam numa pasta de entrada e são movidos para a pasta do bem
// depois de gravado o registro (no cadastro o id ainda não existe).
const uploadBem = criarUpload({
  destino: PatrimonioController.DIR_ENTRADA,
  maxMB: 15,
  tipos: ['pdf', ...IMAGENS, 'doc', 'docx', 'xls', 'xlsx', 'odt', 'ods', 'zip'],
  mensagem: 'Tipo de arquivo não permitido. Use PDF, imagens, DOC/DOCX, XLS/XLSX, ODT/ODS ou ZIP.',
});

const uploadPlanilha = criarUpload({
  destino: path.join(__dirname, '..', 'uploads', 'tmp', 'patrimonio-importacao'),
  maxMB: 10,
  tipos: ['xlsx', 'csv'],
  mensagem: 'Envie a planilha em .xlsx (Excel) ou .csv.',
});

// Rotas fixas antes de /bens/:plaqueta
router.get('/', PatrimonioController.painel);
router.get('/bens', PatrimonioController.listar);
router.get('/bens/exportar.xlsx', PatrimonioController.exportar);
router.get('/bens/novo', PatrimonioController.novo);
router.post('/bens', uploadBem.fields([
  { name: 'fotos', maxCount: 5 },
  { name: 'nota_fiscal', maxCount: 1 },
  { name: 'documentos', maxCount: 10 },
]), PatrimonioController.criar);

router.get('/bens/importar', PatrimonioController.importar);
router.get('/bens/importar/modelo.xlsx', PatrimonioController.modelo);
router.post('/bens/importar', uploadPlanilha.single('planilha'), PatrimonioController.importarPrevia);
router.post('/bens/importar/confirmar', PatrimonioController.importarConfirmar);

router.post('/etiquetas', PatrimonioController.etiquetas);

router.get('/api/opcoes', PatrimonioController.apiOpcoes);
router.get('/api/chave-nf', PatrimonioController.apiChaveNF);

router.get('/configuracoes', PatrimonioController.configuracoes);
router.post('/configuracoes/geral', PatrimonioController.salvarGeral);
router.post('/configuracoes/categorias', PatrimonioController.salvarCategoria);
router.post('/configuracoes/categorias/:id', PatrimonioController.salvarCategoria);
router.post('/configuracoes/categorias/:id/alternar', PatrimonioController.alternarCategoria);
router.post('/configuracoes/setores', PatrimonioController.salvarSetor);
router.post('/configuracoes/setores/:id', PatrimonioController.salvarSetor);
router.post('/configuracoes/setores/:id/alternar', PatrimonioController.alternarSetor);
router.post('/configuracoes/papeis', PatrimonioController.adicionarPapel);
router.post('/configuracoes/papeis/:id/excluir', PatrimonioController.removerPapel);

// Ficha do bem (endereço gravado no QR code)
router.get('/bens/:plaqueta', PatrimonioController.ficha);
router.get('/bens/:plaqueta/qr.svg', PatrimonioController.qr);
router.get('/bens/:plaqueta/editar', PatrimonioController.editar);
router.post('/bens/:plaqueta', PatrimonioController.atualizar);
router.post('/bens/:plaqueta/arquivos', uploadBem.fields([{ name: 'arquivo', maxCount: 5 }]), PatrimonioController.enviarArquivo);
router.post('/bens/:plaqueta/arquivos/:arquivoId/remover', PatrimonioController.removerArquivo);
router.post('/bens/:plaqueta/cancelar', PatrimonioController.cancelar);

module.exports = router;
