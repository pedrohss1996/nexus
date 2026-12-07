// Middleware: Contrato Scope
// Descrição: garante que o :id de contrato da rota pertence à unidade ativa.
//
// Aplicado a TODAS as rotas /contratos/:id/*, cobre de uma vez os sub-recursos
// (obrigações, pagamentos, SLAs, aditivos, anexos), que recebem o contrato pela
// URL e antes eram acessíveis com qualquer id.

const Contrato = require('../models/Contrato');
const { unidadeDaRequisicao } = require('../utils/unidadeScope');
const { esperaJson } = require('../utils/requestType');

const contratoDaUnidade = async (req, res, next) => {
  try {
    const unidadeId = unidadeDaRequisicao(req);
    const contratoId = parseInt(req.params.id, 10);

    if (!unidadeId || !contratoId || Number.isNaN(contratoId)) {
      return responder(req, res);
    }

    let ok = await Contrato.pertenceAUnidade(contratoId, unidadeId);

    // A listagem pode mostrar contratos de outras unidades do usuário (filtro
    // de unidade). Ao ABRIR um deles (GET), a unidade ativa passa a ser a do
    // contrato — como no seletor do topo. Escrita continua exigindo que o
    // contrato seja da unidade ativa.
    if (!ok && req.method === 'GET') {
      const dona = await Contrato.unidadeDe(contratoId);
      const permitidas = (req.unidadesPermitidas || []).map(n => parseInt(n, 10));
      if (dona && permitidas.includes(dona)) {
        req.session.unidadeSelecionada = dona;
        req.unidadeSelecionada = dona;
        res.locals.unidadeSelecionada = dona;
        ok = true;
      }
    }
    if (!ok) {
      console.warn(
        `⚠️  Acesso negado ao contrato ${contratoId} por ${req.user?.email} (unidade ${unidadeId})`
      );
      return responder(req, res);
    }

    next();
  } catch (error) {
    next(error);
  }
};

// Responde como "não encontrado": não revela a existência de contratos de
// outras unidades.
function responder(req, res) {
  if (esperaJson(req)) {
    return res.status(404).json({ success: false, message: 'Contrato não encontrado' });
  }
  return res.status(404).render('error', {
    title: 'Não Encontrado - DataFlow',
    message: 'Contrato não encontrado',
    user: req.user
  });
}

module.exports = contratoDaUnidade;
