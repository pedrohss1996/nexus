// Routes: API
// Descrição: Rotas de API para operações diversas

const express = require('express');
const router = express.Router();
const Unidade = require('../models/Unidade');
const { query } = require('../config/database');

// Rota para selecionar unidade
router.post('/selecionar-unidade', async (req, res) => {
  try {
    let { unidade_id, emenda_id } = req.body;

    // Escolher uma emenda (sub-unidade) no seletor — menu lateral, ou
    // "emenda:ID" no seletor do celular — põe a unidade dela E a emenda como
    // contexto de trabalho. Escolher só a unidade limpa a emenda.
    if (typeof unidade_id === 'string' && unidade_id.startsWith('emenda:')) {
      emenda_id = unidade_id.slice(7);
    }
    let emendaEscolhida = null;
    if (emenda_id) {
      const emendaId = parseInt(emenda_id, 10);
      const r = emendaId
        ? await query('SELECT id, unidade_id FROM emendas_parlamentares WHERE id = $1 AND ativo = true', [emendaId])
        : { rows: [] };
      if (!r.rows[0]) return res.redirect('/inicio');
      unidade_id = String(r.rows[0].unidade_id);
      emendaEscolhida = r.rows[0];
    }

    if (!unidade_id) {
      return res.redirect('/inicio');
    }

    const unidadeId = parseInt(unidade_id, 10);
    if (!unidadeId || Number.isNaN(unidadeId)) {
      return res.redirect('/inicio');
    }

    // Só troca se o usuário realmente tiver vínculo com a unidade — sem isto
    // qualquer usuário autenticado assume o contexto de qualquer unidade.
    const temAcesso = await Unidade.usuarioTemAcesso(
      req.user.id,
      req.user.perfil,
      unidadeId
    );

    if (!temAcesso) {
      console.warn(
        `⚠️  Troca de unidade negada: usuário ${req.user.email} tentou acessar unidade ${unidadeId}`
      );
      req.flash && req.flash('error', 'Você não tem acesso a esta unidade.');
      return res.redirect('/inicio');
    }

    // Salvar unidade (e sub-unidade) selecionada na sessão
    req.session.unidadeSelecionada = unidadeId;
    if (emendaEscolhida) req.session.emendaSelecionada = emendaEscolhida.id;
    else delete req.session.emendaSelecionada;

    // Salvar sessão explicitamente antes de redirecionar
    req.session.save((err) => {
      if (err) {
        console.error('❌ Erro ao salvar sessão:', err);
      }

      // Voltar para a página de onde veio: o campo "voltar" do formulário (o
      // Referer não chega, a política do helmet é no-referrer) ou o Referer.
      // Só rota interna — evita open redirect.
      const origem = `${req.protocol}://${req.get('host')}`;
      const candidato = (typeof req.body.voltar === 'string' && req.body.voltar) || req.get('Referer') || '';
      let destino = '/inicio';
      try {
        const url = new URL(candidato, origem);
        if (candidato && url.origin === origem && !url.pathname.startsWith('/api/')) {
          destino = url.pathname + url.search;
          if (/^\/unidades\/\d+\/emendas\/\d+/.test(url.pathname)) {
            // Estava na página de uma emenda: vai para a da emenda escolhida
            // (ou para a unidade, se escolheu só a unidade)
            destino = emendaEscolhida
              ? `/unidades/${emendaEscolhida.unidade_id}/emendas/${emendaEscolhida.id}`
              : `/unidades/${unidadeId}`;
          } else if (/^\/[^/]+\/\d+(\/|$)/.test(url.pathname)) {
            // Página de um registro (ex.: /processos/12): ele pode não existir
            // na unidade nova — volta para a listagem da seção
            destino = '/' + url.pathname.split('/')[1];
          }
        }
      } catch (_) { /* caminho inválido ou ausente — usa /inicio */ }
      res.redirect(destino);
    });
  } catch (error) {
    console.error('❌ Erro ao selecionar unidade:', error);
    res.redirect('/inicio');
  }
});

module.exports = router;
