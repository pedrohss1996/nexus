// Middleware: Load Unidades
// Descrição: Carrega as unidades que o usuário autenticado pode acessar e
// ancora a unidade selecionada dentro desse conjunto.
//
// Este middleware é a fronteira do isolamento multi-unidade: tudo que os
// controllers consomem via req.unidadeSelecionada / req.unidadesPermitidas
// já passou por validação de vínculo aqui.

const Unidade = require('../models/Unidade');
const Emenda = require('../models/Emenda');

const loadUnidades = async (req, res, next) => {
  try {
    if (!req.user) {
      res.locals.unidades = [];
      res.locals.emendasPorUnidade = {};
      res.locals.unidadeSelecionada = null;
      req.unidadesPermitidas = [];
      req.unidadeSelecionada = null;
      return next();
    }

    // Somente as unidades com vínculo — admin recebe todas
    const unidades = await Unidade.buscarPorUsuario(req.user.id, req.user.perfil);
    res.locals.unidades = unidades || [];

    const idsPermitidos = res.locals.unidades.map(u => u.id);
    const atual = req.session.unidadeSelecionada != null
      ? parseInt(req.session.unidadeSelecionada, 10)
      : null;

    // Se a sessão aponta para uma unidade sem vínculo (ou não aponta para
    // nenhuma), reancorar na primeira permitida. Sem unidades, fica nulo e as
    // queries filtradas por unidade não retornam nada — fail-closed.
    if (atual == null || Number.isNaN(atual) || !idsPermitidos.includes(atual)) {
      req.session.unidadeSelecionada = idsPermitidos.length > 0 ? idsPermitidos[0] : null;
    }

    res.locals.unidadeSelecionada = req.session.unidadeSelecionada;
    req.unidadeSelecionada = req.session.unidadeSelecionada;
    req.unidadesPermitidas = idsPermitidos;

    // Emendas de cada unidade para o menu lateral do seletor. Falha aqui não
    // derruba a página: o seletor só fica sem o menu lateral.
    res.locals.emendasPorUnidade = {};
    res.locals.emendaAtualId = null;
    res.locals.emendaSelecionada = null;
    // Página atual, para o seletor de unidade voltar a ela depois da troca
    // (o Referer não chega: a política do helmet é no-referrer)
    res.locals.paginaAtual = req.method === 'GET' ? req.originalUrl : '';
    req.emendaSelecionada = null;
    try {
      res.locals.emendasPorUnidade = await Emenda.porUnidadeParaSeletor(idsPermitidos);
      const m = /^\/unidades\/\d+\/emendas\/(\d+)/.exec(req.originalUrl || '');
      if (m) res.locals.emendaAtualId = parseInt(m[1], 10);

      // Sub-unidade (emenda) escolhida no seletor: só vale se continuar ativa
      // e pertencer à unidade selecionada; senão o contexto volta à unidade.
      const emendaId = parseInt(req.session.emendaSelecionada, 10);
      if (emendaId) {
        const em = (res.locals.emendasPorUnidade[req.unidadeSelecionada] || []).find(e => e.id === emendaId);
        if (em) {
          const sel = { ...em, codigo: Emenda.codigo(em.sequencial) };
          req.emendaSelecionada = sel;
          res.locals.emendaSelecionada = sel;
        } else {
          delete req.session.emendaSelecionada;
        }
      }
    } catch (e) {
      console.error('Erro ao carregar emendas do seletor:', e.message);
    }

    next();
  } catch (error) {
    console.error('❌ Erro ao carregar unidades:', error);
    // Fail-closed: sem lista de unidades válida, nenhum dado por unidade é servido
    res.locals.unidades = [];
    res.locals.emendasPorUnidade = {};
    res.locals.unidadeSelecionada = null;
    req.unidadesPermitidas = [];
    req.unidadeSelecionada = null;
    next();
  }
};

module.exports = loadUnidades;
