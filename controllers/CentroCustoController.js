const { query } = require('../config/database');
const { auditLog } = require('../utils/logger');
const acesso = require('../services/acesso');
const { unidadeDaRequisicao } = require('../utils/unidadeScope');
const { esperaJson } = require('../utils/requestType');
const escopo = require('../services/escopoUnidades');
const Emenda = require('../models/Emenda');

// Isolamento: quem não é admin só lê e altera centros de custo das unidades a
// que tem acesso. Centro de outra unidade (ou sem unidade) se comporta como
// inexistente. Erros internos vão para o log; o cliente recebe texto genérico.

function erroGenerico(req, res, mensagem) {
  if (esperaJson(req)) return res.status(500).json({ success: false, message: mensagem });
  return res.status(500).render('error', { title: 'Erro', message: mensagem, user: req.user });
}

function naoEncontrado(req, res) {
  if (esperaJson(req)) return res.status(404).json({ success: false, message: 'Centro de custo não encontrado' });
  return res.status(404).render('error', { title: 'Erro', message: 'Centro de custo não encontrado', user: req.user });
}

class CentroCustoController {

  // Unidades para os selects: admin vê todas; demais, só as permitidas
  static async _unidades(permitidas) {
    const r = permitidas
      ? await query('SELECT id, nome FROM unidades WHERE ativo = true AND id = ANY($1::int[]) ORDER BY nome', [permitidas])
      : await query('SELECT id, nome FROM unidades WHERE ativo = true ORDER BY nome');
    return r.rows;
  }

  // Centro de custo de req.params.id, se estiver ao alcance do usuário
  static async _centroComAcesso(req, permitidas) {
    const r = await query('SELECT * FROM centros_custo WHERE id = $1 AND ativo = true', [req.params.id]);
    const centro = r.rows[0];
    if (!centro) return null;
    if (permitidas && !permitidas.includes(centro.unidade_id)) return null;
    return centro;
  }

  // Unidade de destino para criar/atualizar. Admin pode deixar sem unidade;
  // os demais precisam de uma unidade permitida (padrão: a selecionada).
  // Devolve { ok, unidadeId }.
  static _unidadeDestino(req, permitidas, informada) {
    const id = informada ? parseInt(informada, 10) : null;
    if (!permitidas) return { ok: true, unidadeId: Number.isNaN(id) ? null : id };
    const final = id && !Number.isNaN(id) ? id : unidadeDaRequisicao(req);
    if (!final || !permitidas.includes(final)) return { ok: false, unidadeId: null };
    return { ok: true, unidadeId: final };
  }

  // GET /centros-custo
  static async listar(req, res) {
    try {
      const { busca } = req.query;
      const permitidas = await acesso.unidadesPermitidasDe(req);
      // Unidade e sub-unidade (emenda): ?unidade_id= e ?emenda= (id ou "nenhuma")
      const filtro = await escopo.lerFiltro(escopo.consultaComContexto(req), permitidas);

      let sql = `
        SELECT cc.*, u.nome as unidade_nome,
               e.sequencial AS emenda_sequencial, e.parlamentar AS emenda_parlamentar
        FROM centros_custo cc
        LEFT JOIN unidades u ON u.id = cc.unidade_id
        LEFT JOIN emendas_parlamentares e ON e.id = cc.emenda_id
        WHERE cc.ativo = true
      `;
      const params = [];
      let n = 1;

      if (permitidas) { sql += ` AND cc.unidade_id = ANY($${n++}::int[])`; params.push(permitidas); }
      if (filtro.unidadeId) { sql += ` AND cc.unidade_id = $${n++}`; params.push(filtro.unidadeId); }
      const fe = escopo.sqlEmenda('cc.emenda_id', filtro.emenda, n);
      sql += fe.sql; params.push(...fe.valores); n += fe.valores.length;
      if (busca)      { sql += ` AND (cc.nome ILIKE $${n} OR cc.codigo ILIKE $${n})`; params.push('%'+busca+'%'); n++; }

      sql += ' ORDER BY u.nome NULLS LAST, e.sequencial NULLS FIRST, cc.codigo ASC, cc.nome ASC';

      const [ccRes, escopoOpcoes] = await Promise.all([
        query(sql, params),
        escopo.unidadesComEmendas(permitidas)
      ]);

      res.render('centros-custo/listar', {
        title: 'Centros de Custo - DataFlow',
        user: req.user,
        centros: ccRes.rows,
        escopoOpcoes,
        filtroEscopo: filtro,
        codigoEmenda: Emenda.codigo,
        filtros: { unidade_id: filtro.unidadeId, emenda: filtro.emenda, busca }
      });
    } catch (err) {
      console.error('Erro listar centros custo:', err);
      erroGenerico(req, res, 'Erro ao carregar centros de custo');
    }
  }

  // GET /centros-custo/novo
  static async formCriar(req, res) {
    try {
      const unidades = await CentroCustoController._unidades(await acesso.unidadesPermitidasDe(req));
      res.render('centros-custo/form', {
        title: 'Novo Centro de Custo - DataFlow',
        user: req.user,
        centro: null,
        unidades,
        erro: null
      });
    } catch (err) {
      console.error('Erro form centro custo:', err);
      erroGenerico(req, res, 'Erro ao carregar formulário');
    }
  }

  // POST /centros-custo
  static async criar(req, res) {
    let permitidas = null;
    const reRender = async (erro) => res.render('centros-custo/form', {
      title: 'Novo Centro de Custo - DataFlow', user: req.user,
      centro: req.body, unidades: await CentroCustoController._unidades(permitidas), erro
    });

    try {
      const { nome, codigo, descricao, responsavel, tipo, unidade_id, valor_total } = req.body;
      permitidas = await acesso.unidadesPermitidasDe(req);

      if (!nome || !String(nome).trim()) return reRender('Nome é obrigatório');

      const destino = CentroCustoController._unidadeDestino(req, permitidas, unidade_id);
      if (!destino.ok) return reRender('Selecione uma unidade em que você trabalha.');

      const result = await query(
        `INSERT INTO centros_custo
           (nome, codigo, descricao, responsavel, tipo, unidade_id, valor_total, criado_por)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
        [
          String(nome).trim(),
          codigo ? String(codigo).trim() : null,
          descricao || null,
          responsavel || null,
          tipo || 'operacional',
          destino.unidadeId,
          parseFloat(valor_total) || 0,
          req.user.id
        ]
      );

      try { auditLog('CENTRO_CUSTO_CRIADO', req.user.id, { id: result.rows[0].id, nome, unidade_id: destino.unidadeId }); } catch (_) {}
      res.redirect('/centros-custo');
    } catch (err) {
      if (err.code === '23505') {
        try { return await reRender('Código já cadastrado'); } catch (_) { /* cai no genérico */ }
      }
      console.error('Erro criar centro custo:', err);
      erroGenerico(req, res, 'Erro ao criar centro de custo');
    }
  }

  // GET /centros-custo/:id/editar
  static async formEditar(req, res) {
    try {
      const permitidas = await acesso.unidadesPermitidasDe(req);
      const [centro, unidades] = await Promise.all([
        CentroCustoController._centroComAcesso(req, permitidas),
        CentroCustoController._unidades(permitidas)
      ]);
      if (!centro) return naoEncontrado(req, res);
      res.render('centros-custo/form', {
        title: `Editar ${centro.nome} - DataFlow`,
        user: req.user, centro, unidades, erro: null
      });
    } catch (err) {
      console.error('Erro form editar centro custo:', err);
      erroGenerico(req, res, 'Erro ao carregar formulário');
    }
  }

  // POST /centros-custo/:id
  static async atualizar(req, res) {
    try {
      const { id } = req.params;
      const { nome, codigo, descricao, responsavel, tipo, unidade_id, valor_total } = req.body;
      const permitidas = await acesso.unidadesPermitidasDe(req);

      const centro = await CentroCustoController._centroComAcesso(req, permitidas);
      if (!centro) return naoEncontrado(req, res);

      // Não deixa mover o centro para uma unidade fora do alcance
      const destino = CentroCustoController._unidadeDestino(req, permitidas, permitidas ? (unidade_id || centro.unidade_id) : unidade_id);
      if (!destino.ok) {
        return res.status(403).render('centros-custo/form', {
          title: `Editar ${centro.nome} - DataFlow`, user: req.user,
          centro: { ...centro, ...req.body }, unidades: await CentroCustoController._unidades(permitidas),
          erro: 'Selecione uma unidade em que você trabalha.'
        });
      }

      await query(
        `UPDATE centros_custo
         SET nome=$1, codigo=$2, descricao=$3, responsavel=$4, tipo=$5,
             unidade_id=$6, valor_total=$7, atualizado_em=NOW()
         WHERE id=$8 AND ativo=true`,
        [
          nome, codigo || null, descricao || null, responsavel || null,
          tipo || 'operacional', destino.unidadeId,
          parseFloat(valor_total) || 0, id
        ]
      );

      try { auditLog('CENTRO_CUSTO_ATUALIZADO', req.user.id, { id, nome, unidade_id: destino.unidadeId }); } catch (_) {}
      res.redirect('/centros-custo');
    } catch (err) {
      console.error('Erro atualizar centro custo:', err);
      erroGenerico(req, res, 'Erro ao atualizar centro de custo');
    }
  }

  // DELETE/POST /centros-custo/:id/excluir
  static async excluir(req, res) {
    const wants = req.xhr || (req.headers.accept && req.headers.accept.includes('application/json'));
    try {
      const centro = await CentroCustoController._centroComAcesso(req, await acesso.unidadesPermitidasDe(req));
      if (!centro) {
        if (wants) return res.status(404).json({ success: false, message: 'Centro de custo não encontrado' });
        return naoEncontrado(req, res);
      }
      await query('UPDATE centros_custo SET ativo=false, atualizado_em=NOW() WHERE id=$1', [centro.id]);
      try { auditLog('CENTRO_CUSTO_EXCLUIDO', req.user.id, { id: centro.id, unidade_id: centro.unidade_id }); } catch (_) {}
      if (wants) return res.json({ success: true });
      res.redirect('/centros-custo');
    } catch (err) {
      console.error('Erro excluir centro custo:', err);
      res.status(500).json({ success: false, message: 'Erro ao excluir centro de custo' });
    }
  }
}

module.exports = CentroCustoController;
