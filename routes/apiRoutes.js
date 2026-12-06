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

    // Escolher uma emenda no seletor (menu lateral, ou "emenda:ID" no
    // seletor do celular) troca para a unidade dela e abre a página da emenda.
    if (typeof unidade_id === 'string' && unidade_id.startsWith('emenda:')) {
      emenda_id = unidade_id.slice(7);
    }
    let destinoEmenda = null;
    if (emenda_id) {
      const emendaId = parseInt(emenda_id, 10);
      const r = emendaId
        ? await query('SELECT id, unidade_id FROM emendas_parlamentares WHERE id = $1 AND ativo = true', [emendaId])
        : { rows: [] };
      if (!r.rows[0]) return res.redirect('/inicio');
      unidade_id = String(r.rows[0].unidade_id);
      destinoEmenda = `/unidades/${r.rows[0].unidade_id}/emendas/${r.rows[0].id}`;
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

    // Salvar unidade selecionada na sessão
    req.session.unidadeSelecionada = unidadeId;

    // Salvar sessão explicitamente antes de redirecionar
    req.session.save((err) => {
      if (err) {
        console.error('❌ Erro ao salvar sessão:', err);
      }

      // Redirecionar de volta — valida que é rota interna para evitar open redirect
      const referer = req.get('Referer') || '';
      let destino = '/inicio';
      if (destinoEmenda) return res.redirect(destinoEmenda);
      try {
        const url = new URL(referer);
        if (url.origin === `${req.protocol}://${req.get('host')}`) {
          destino = url.pathname + url.search;
        }
      } catch (_) { /* referer inválido ou ausente — usa /inicio */ }
      res.redirect(destino);
    });
  } catch (error) {
    console.error('❌ Erro ao selecionar unidade:', error);
    res.redirect('/inicio');
  }
});

module.exports = router;
