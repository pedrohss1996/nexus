// Assinatura digital — rotas públicas (sem login), com limite por IP
const express = require('express');
const rateLimit = require('express-rate-limit');
const C = require('../controllers/AssinaturaPublicaController');

const limite = (max, minutos, mensagem) => rateLimit({
  windowMs: minutos * 60 * 1000,
  max,
  standardHeaders: true,
  legacyHeaders: false,
  handler(req, res) {
    const msg = mensagem || 'Muitas tentativas. Aguarde alguns minutos e tente novamente.';
    if (req.is('application/json') || (req.get('accept') || '').includes('application/json')) {
      return res.status(429).json({ success: false, message: msg });
    }
    if (req.flash) req.flash('error', msg);
    return res.redirect(req.originalUrl.replace(/\/(login|assinar)$/, ''));
  },
});

const limiteLogin = limite(10, 5);
const limiteCodigo = limite(5, 10, 'Muitos códigos pedidos. Aguarde 10 minutos.');
const limiteVerificar = limite(30, 1);

const TOKEN_EXT = ':token([A-Za-z0-9_-]{20,64})';
const TOKEN_ABERTO = ':token([0-9a-f]{48})';

const router = express.Router();

router.get(`/assinar/${TOKEN_EXT}`, C.externoPagina);
router.post(`/assinar/${TOKEN_EXT}/login`, limiteLogin, C.externoLogin);
router.post(`/assinar/${TOKEN_EXT}/sair`, C.externoSair);
router.get(`/assinar/${TOKEN_EXT}/arquivo`, C.externoArquivo);
router.post(`/assinar/${TOKEN_EXT}/assinar`, limiteLogin, C.externoAssinar);

router.get(`/assinar-aberto/${TOKEN_ABERTO}`, C.abertoPagina);
router.get(`/assinar-aberto/${TOKEN_ABERTO}/arquivo`, C.abertoArquivo);
router.post(`/assinar-aberto/${TOKEN_ABERTO}/codigo`, limiteCodigo, C.abertoCodigo);
router.post(`/assinar-aberto/${TOKEN_ABERTO}/assinar`, limiteLogin, C.abertoAssinar);

router.get('/verificar-assinatura', limiteVerificar, C.verificarPagina);
router.get('/verificar-assinatura/:codigo', limiteVerificar, C.verificarPagina);
router.post('/verificar-assinatura', limiteVerificar, C.uploadVerificar, C.verificar);

// Endereços do módulo anterior
router.get('/verificar', (req, res) => res.redirect(301, '/verificar-assinatura'));
router.get('/verificar/:codigo', (req, res) => res.redirect(301, `/verificar-assinatura/${encodeURIComponent(req.params.codigo)}`));

module.exports = router;
