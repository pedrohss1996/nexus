// Endereços do módulo de assinaturas anterior (/assinaturas-doc/...).
// Os documentos foram convertidos para a Assinatura digital; links antigos
// (notificações, e-mails, favoritos) levam ao documento novo correspondente.
const express = require('express');
const router = express.Router();
const { pdfDoLegado } = require('../services/assinatura/legado');

const irPara = (busca) => async (req, res, next) => {
  try {
    const id = await pdfDoLegado(busca(req));
    res.redirect(id ? `/assinatura-digital/pdf/${id}` : '/assinatura-digital/pendentes');
  } catch (err) { next(err); }
};

router.get('/pendentes', (req, res) => res.redirect('/assinatura-digital/pendentes'));
router.get('/assinar/:token', irPara(req => ({ token: req.params.token })));
router.get('/i/:tokenIndividual', irPara(req => ({ tokenIndividual: req.params.tokenIndividual })));
router.get('/pdf-assinado/:token', async (req, res, next) => {
  try {
    const id = await pdfDoLegado({ token: req.params.token });
    res.redirect(id ? `/assinatura-digital/pdf/${id}/arquivo?baixar=1` : '/assinatura-digital');
  } catch (err) { next(err); }
});

module.exports = router;
