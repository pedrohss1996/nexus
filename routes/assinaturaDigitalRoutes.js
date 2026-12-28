// Assinatura digital — rotas internas (montadas com authenticateToken + loadUnidades)
const express = require('express');
const router = express.Router();
const C = require('../controllers/AssinaturaDigitalController');
const { requireRole } = require('../middlewares/authMiddleware');

const soAdmin = requireRole(['admin']);

router.get('/', C.index);
router.get('/novo', C.novo);
router.post('/novo/upload', C.uploadPdf, C.criarUpload);
router.post('/novo/modelo', C.criarDeModelo);
router.get('/pendentes', C.pendentes);

router.get('/pdf/:id(\\d+)', C.ver);
router.get('/pdf/:id(\\d+)/arquivo', C.arquivo);
router.post('/pdf/:id(\\d+)/campos', C.salvarCampos);
router.get('/pdf/:id(\\d+)/externos', C.linksExternos);
router.post('/pdf/:id(\\d+)/externos/:externoId(\\d+)/nova-senha', C.novaSenha);
router.post('/pdf/:id(\\d+)/link-aberto', C.linkAberto);
router.post('/pdf/:id(\\d+)/inativar', C.inativar);
router.post('/pdf/:id(\\d+)/excluir', C.excluir);
router.post('/pdf/:id(\\d+)/finalizar', C.finalizar);
router.post('/pdf/:id(\\d+)/assinar-direto', C.assinarDireto);
router.post('/campos/:campoId(\\d+)/assinar', C.assinarCampo);

router.get('/externos', C.externos);
router.post('/externos', C.salvarExterno);
router.post('/externos/:externoId(\\d+)', C.salvarExterno);

router.get('/certificado', soAdmin, C.certificado);
router.post('/certificado', soAdmin, C.uploadPfx, C.enviarCertificado);
router.post('/certificado/:certId(\\d+)/desativar', soAdmin, C.desativarCertificado);
router.post('/certificado/selar-prontos', soAdmin, C.selarProntos);

module.exports = router;
