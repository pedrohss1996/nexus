const Unidade  = require('../models/Unidade');
const Grupo    = require('../models/Grupo');
const Usuario  = require('../models/Usuario');
const PlanoContas = require('../models/PlanoContas');
const { auditLog } = require('../utils/logger');
const { query } = require('../config/database');
const acesso = require('../services/acesso');
const Emenda = require('../models/Emenda');
const { criarUpload } = require('../utils/upload');
const path   = require('path');
const fs     = require('fs');

// ── Upload de anexos/aditivos de unidade ────────────────────────────────────
// Antes sem filtro algum. Agora extensão + mimetype validados e nome aleatório
// (utils/upload.js); o diretório continua o mesmo.
const uploadAnexo = criarUpload({
  destino: path.join(__dirname, '..', 'uploads', 'unidades'),
  maxMB: 20,
});

// ── Helper: registrar histórico ─────────────────────────────────────────────
async function registrarHistorico(unidade_id, descricao, tipo_evento, usuario_id, dados_extras = null, emenda_id = null) {
  try {
    await query(
      `INSERT INTO unidade_historico (unidade_id, descricao, tipo_evento, usuario_id, dados_extras, emenda_id)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [unidade_id, descricao, tipo_evento, usuario_id, dados_extras ? JSON.stringify(dados_extras) : null,
       emenda_id || (dados_extras && dados_extras.emenda_id) || null]
    );
  } catch (_) {}
}

// Itens (centro de custo, meta, obrigação, anexo, aditivo) são do
// estabelecimento ou de uma emenda dele. Nas rotas /unidades/:id/emendas/:emendaId/...
// router.param('emendaId') já carregou req.emenda (da mesma unidade e ativa).
function escopoItens(req) {
  const unidadeId = req.params.id;
  const emendaId = req.emenda ? req.emenda.id : null;
  const base = emendaId ? `/unidades/${unidadeId}/emendas/${emendaId}` : `/unidades/${unidadeId}`;
  return { unidadeId, emendaId, base };
}

class UnidadeController {

  // ── Listar unidades ───────────────────────────────────────────────────────
  static async listar(req, res) {
    try {
      const { cd_tipo, busca } = req.query;
      const filtros = {};
      if (cd_tipo) filtros.cd_tipo = cd_tipo;
      if (busca)   filtros.busca   = busca;
      // Quem não é admin só vê as unidades a que tem acesso
      const permitidas = await acesso.unidadesPermitidasDe(req);
      if (permitidas) filtros.ids = permitidas;
      const unidades = await Unidade.buscarTodas(filtros);
      res.render('unidades/listar', { title: 'Unidades - DataFlow', user: req.user, unidades, filtros });
    } catch (error) {
      console.error('Erro ao listar unidades:', error);
      res.status(500).render('error', { title: 'Erro - DataFlow', message: 'Erro ao carregar unidades' });
    }
  }

  // ── Detalhes da unidade (com todas as abas) ───────────────────────────────
  static async detalhes(req, res) {
    try {
      const { id } = req.params;
      const unidade = await Unidade.buscarPorId(id);
      if (!unidade) {
        return res.status(404).render('error', { title: 'Erro - DataFlow', message: 'Unidade não encontrada' });
      }

      // Candidatos a vínculo: gestor só vê usuários das unidades dele ou sem unidade
      const permitidas = await acesso.unidadesPermitidasDe(req);
      const filtroUsuarios = permitidas ? { ativo: true, visiveis_unidades: permitidas } : { ativo: true };
      const [grupos, usuarios, todosUsuarios, estatisticas] = await Promise.all([
        Unidade.buscarGrupos(id),
        Unidade.buscarUsuarios(id),
        Usuario.buscarTodos(filtroUsuarios),
        Unidade.obterEstatisticas(id),
      ]);

      let planoTree = [];
      try { planoTree = await PlanoContas.buildTree(id); } catch (_) {}

      // Centros de Custo vinculados
      let centrosCusto = [];
      try {
        const r = await query(
          `SELECT cc.*, u.nome AS unidade_nome
           FROM centros_custo cc
           LEFT JOIN unidades u ON u.id = cc.unidade_id
           WHERE cc.unidade_id = $1 AND cc.ativo = true AND cc.emenda_id IS NULL
           ORDER BY cc.nome`, [id]);
        centrosCusto = r.rows;
      } catch (_) {}

      // Metas
      let metas = [];
      try {
        const r = await query(
          `SELECT m.*, u.nome AS criado_por_nome
           FROM unidade_metas m
           LEFT JOIN usuarios u ON u.id = m.criado_por
           WHERE m.unidade_id = $1 AND m.emenda_id IS NULL
           ORDER BY m.criado_em DESC`, [id]);
        metas = r.rows;
      } catch (_) {}

      // Emendas parlamentares do estabelecimento
      let emendas = [];
      try { emendas = await Emenda.listarPorUnidade(id); } catch (_) {}

      // Obrigações
      let obrigacoes = [];
      try {
        const r = await query(
          `SELECT o.*, u.nome AS criado_por_nome
           FROM unidade_obrigacoes o
           LEFT JOIN usuarios u ON u.id = o.criado_por
           WHERE o.unidade_id = $1 AND o.emenda_id IS NULL
           ORDER BY o.data_vencimento ASC NULLS LAST, o.criado_em DESC`, [id]);
        obrigacoes = r.rows;
      } catch (_) {}

      // Anexos
      let anexos = [];
      try {
        const r = await query(
          `SELECT a.*, u.nome AS criado_por_nome
           FROM unidade_anexos a
           LEFT JOIN usuarios u ON u.id = a.criado_por
           WHERE a.unidade_id = $1 AND a.emenda_id IS NULL
           ORDER BY a.criado_em DESC`, [id]);
        anexos = r.rows;
      } catch (_) {}

      // Aditivos
      let aditivos = [];
      try {
        const r = await query(
          `SELECT ad.*, u.nome AS criado_por_nome
           FROM unidade_aditivos ad
           LEFT JOIN usuarios u ON u.id = ad.criado_por
           WHERE ad.unidade_id = $1 AND ad.emenda_id IS NULL
           ORDER BY ad.data_assinatura DESC NULLS LAST, ad.criado_em DESC`, [id]);
        aditivos = r.rows;
      } catch (_) {}

      // Histórico
      let historico = [];
      try {
        const r = await query(
          `SELECT h.*, u.nome AS usuario_nome, ep.sequencial AS emenda_sequencial, ep.ativo AS emenda_ativa
           FROM unidade_historico h
           LEFT JOIN usuarios u ON u.id = h.usuario_id
           LEFT JOIN emendas_parlamentares ep ON ep.id = h.emenda_id
           WHERE h.unidade_id = $1
           ORDER BY h.criado_em DESC
           LIMIT 100`, [id]);
        historico = r.rows;
      } catch (_) {}

      res.render('unidades/detalhes', {
        title: `${unidade.nome} - DataFlow`,
        user: req.user,
        unidade,
        grupos,
        usuarios,
        todosUsuarios: todosUsuarios || [],
        planoTree,
        estatisticas,
        centrosCusto,
        metas,
        emendas,
        tiposEmenda: Emenda.TIPOS,
        situacoesEmenda: Emenda.SITUACOES,
        codigoEmenda: Emenda.codigo,
        mensagem: req.query.msg ? String(req.query.msg).slice(0, 300) : null,
        obrigacoes,
        anexos,
        aditivos,
        historico,
        abaAtiva: req.query.aba || 'geral',
        erro: req.query.erro || null,
        sucesso: req.query.sucesso || null,
      });
    } catch (error) {
      console.error('Erro ao buscar unidade:', error);
      res.status(500).render('error', { title: 'Erro - DataFlow', message: 'Erro ao carregar unidade' });
    }
  }

  // ── Formulário criar / editar ─────────────────────────────────────────────
  static async formCriar(req, res) {
    res.render('unidades/form', { title: 'Nova Unidade - DataFlow', user: req.user, unidade: null });
  }

  static async criar(req, res) {
    try {
      const campos = UnidadeController._extrairCampos(req.body);
      const unidade = await Unidade.criar({ ...campos, criado_por: req.user.id });
      // Toda unidade nasce com o grupo "Geral" e com quem a criou dentro dele:
      // sem grupo, ninguém conseguia ser vinculado à unidade nova.
      try {
        const grupoGeral = await acesso.garantirGrupoGeral(unidade.id);
        await acesso.concederAcesso({ usuarioId: req.user.id, grupoId: grupoGeral, isLider: true, quem: req.user });
      } catch (e) { console.error('Erro ao criar grupo padrão da unidade:', e); }
      try { auditLog('UNIDADE_CRIADA', req.user.id, { unidade_id: unidade.id, nome: campos.nome }); } catch (_) {}
      await registrarHistorico(unidade.id, `Unidade "${unidade.nome}" criada`, 'criacao', req.user.id);
      res.redirect(`/unidades/${unidade.id}`);
    } catch (error) {
      console.error('Erro ao criar unidade:', error);
      res.status(500).render('error', { title: 'Erro - DataFlow', message: 'Erro ao criar unidade' });
    }
  }

  static async formEditar(req, res) {
    try {
      const unidade = await Unidade.buscarPorId(req.params.id);
      if (!unidade) return res.status(404).render('error', { title: 'Erro - DataFlow', message: 'Unidade não encontrada' });
      res.render('unidades/form', { title: `Editar ${unidade.nome} - DataFlow`, user: req.user, unidade });
    } catch (error) {
      res.status(500).render('error', { title: 'Erro - DataFlow', message: 'Erro ao carregar formulário' });
    }
  }

  static async atualizar(req, res) {
    try {
      const { id } = req.params;
      const campos = UnidadeController._extrairCampos(req.body);
      const unidade = await Unidade.atualizar(id, campos);
      if (!unidade) return res.status(404).render('error', { title: 'Erro - DataFlow', message: 'Unidade não encontrada' });
      try { auditLog('UNIDADE_ATUALIZADA', req.user.id, { unidade_id: id }); } catch (_) {}
      await registrarHistorico(id, `Dados cadastrais atualizados`, 'edicao', req.user.id);
      res.redirect(`/unidades/${id}`);
    } catch (error) {
      console.error('Erro ao atualizar unidade:', error);
      res.status(500).render('error', { title: 'Erro - DataFlow', message: 'Erro ao atualizar unidade' });
    }
  }

  static _extrairCampos(body) {
    const { nome, cd_tipo, descricao, endereco, telefone, email,
            cnpj, razao_social, inscricao_estadual, inscricao_municipal,
            responsavel_legal, codigo_unidade, site,
            cep, numero, complemento, bairro, cidade, estado } = body;
    return { nome, cd_tipo, descricao, endereco, telefone, email,
             cnpj, razao_social, inscricao_estadual, inscricao_municipal,
             responsavel_legal, codigo_unidade, site,
             cep, numero, complemento, bairro, cidade, estado };
  }

  // ── Plano de Contas ───────────────────────────────────────────────────────
  static async planoContas(req, res) {
    try {
      const { id } = req.params;
      const unidade = await Unidade.buscarPorId(id);
      if (!unidade) return res.status(404).render('error', { title: 'Erro - DataFlow', message: 'Unidade não encontrada' });
      let tree = [];
      try { tree = await PlanoContas.buildTree(id); } catch (_) {}
      res.render('unidades/plano-contas', { title: `Plano de Contas - ${unidade.nome} - DataFlow`, user: req.user, unidade, tree });
    } catch (error) {
      res.status(500).render('error', { title: 'Erro - DataFlow', message: 'Erro ao carregar plano de contas' });
    }
  }

  static async criarSubcontaContabil(req, res) {
    try {
      const { id: unidadeId } = req.params;
      const { parent_id, nome, descricao, valor } = req.body;
      if (!nome || !String(nome).trim()) return res.status(400).json({ success: false, message: 'Nome é obrigatório' });
      const node = await PlanoContas.criarSubconta(unidadeId, {
        parent_id: parent_id || null,
        nome: String(nome).trim(),
        descricao: descricao ? String(descricao).trim() : null,
        valor: valor != null ? parseFloat(valor) : undefined,
        criado_por: req.user.id
      });
      try { auditLog('CONTA_CONTABIL_CRIADA', req.user.id, { unidade_id: unidadeId, conta_id: node.id }); } catch (_) {}
      return res.status(201).json({ success: true, conta: node });
    } catch (error) {
      if (error.code === 'TETO_EXCEDIDO') return res.status(400).json({ success: false, message: error.message, erro: 'teto', disponivel: error.disponivel });
      console.error('Erro ao criar subconta:', error);
      return res.status(500).json({ success: false, message: 'Erro ao criar subconta' });
    }
  }

  static async atualizarContaContabil(req, res) {
    try {
      const { id: unidadeId, contaId } = req.params;
      const { nome, valor } = req.body;
      const dados = {};
      if (nome !== undefined) dados.nome = String(nome).trim();
      if (valor !== undefined) { const v = parseFloat(valor); if (Number.isNaN(v)) return res.status(400).json({ success: false, message: 'Valor inválido' }); dados.valor = v; }
      if (Object.keys(dados).length === 0) return res.status(400).json({ success: false, message: 'Envie nome ou valor' });
      const node = await PlanoContas.atualizarConta(contaId, unidadeId, dados);
      if (!node) return res.status(404).json({ success: false, message: 'Conta não encontrada' });
      return res.json({ success: true, conta: node });
    } catch (error) {
      if (error.code === 'TETO_EXCEDIDO') return res.status(400).json({ success: false, erro: 'teto', disponivel: error.disponivel, mensagem: error.message });
      console.error('Erro ao atualizar conta:', error);
      return res.status(500).json({ success: false, message: 'Erro ao atualizar conta' });
    }
  }

  static async excluirContaContabil(req, res) {
    try {
      const { id: unidadeId, contaId } = req.params;
      const ok = await PlanoContas.excluirConta(contaId, unidadeId);
      if (!ok) return res.status(404).json({ success: false, message: 'Conta não encontrada' });
      try { auditLog('CONTA_CONTABIL_EXCLUIDA', req.user.id, { unidade_id: unidadeId, conta_id: contaId }); } catch (_) {}
      return res.json({ success: true, message: 'Conta e subcontas excluídas' });
    } catch (error) {
      console.error('Erro ao excluir conta:', error);
      return res.status(500).json({ success: false, message: 'Erro ao excluir conta' });
    }
  }

  static async criarContaContabil(req, res) {
    try {
      const { id } = req.params;
      const { codigo, nome, descricao } = req.body;
      if (!codigo || !nome) return res.redirect(`/unidades/${id}`);
      await Unidade.criarContaContabil(id, { codigo: codigo.trim(), nome: nome.trim(), descricao: descricao ? descricao.trim() : null, criado_por: req.user.id });
      res.redirect(`/unidades/${id}`);
    } catch (error) {
      if (error.code === '23505') return res.redirect(`/unidades/${req.params.id}?erro=conta_duplicada`);
      res.redirect(`/unidades/${req.params.id}`);
    }
  }

  // ── Grupos e usuários ─────────────────────────────────────────────────────
  static async criarGrupo(req, res) {
    try {
      const { id } = req.params;
      const { nome, descricao } = req.body;
      if (!nome || !nome.trim()) return res.redirect(`/unidades/${id}?erro=grupo_nome_obrigatorio&aba=grupos`);
      const grupo = await Grupo.criar({ nome: nome.trim(), descricao: descricao ? descricao.trim() : null, unidade_id: id, criado_por: req.user.id });
      try { auditLog('GRUPO_CRIADO', req.user.id, { grupo_id: grupo.id, unidade_id: id }); } catch (_) {}
      await registrarHistorico(id, `Grupo "${grupo.nome}" criado na unidade`, 'outro', req.user.id);
      res.redirect(`/unidades/${id}?aba=grupos`);
    } catch (error) {
      res.redirect(`/unidades/${req.params.id}?aba=grupos`);
    }
  }

  static async vincularUsuarioGrupo(req, res) {
    try {
      const { id: unidadeId } = req.params;
      const { grupo_id, usuario_id, is_lider } = req.body;
      if (!grupo_id || !usuario_id) return res.redirect(`/unidades/${unidadeId}?erro=grupo_usuario_obrigatorio&aba=grupos`);
      // A unidade vem do grupo; um grupo de outra unidade é recusado
      const g = await query('SELECT unidade_id FROM grupos WHERE id = $1', [grupo_id]);
      if (!g.rows.length || String(g.rows[0].unidade_id) !== String(unidadeId)) {
        return res.redirect(`/unidades/${unidadeId}?erro=grupo_de_outra_unidade&aba=grupos`);
      }
      // Gestor só vincula usuários que ele enxerga (mesma regra das listas)
      const permitidas = await acesso.unidadesPermitidasDe(req);
      if (permitidas && !(await Usuario.visivelPara(usuario_id, permitidas))) {
        return res.redirect(`/unidades/${unidadeId}?erro=sem_permissao&aba=grupos`);
      }
      try {
        await acesso.concederAcesso({ usuarioId: usuario_id, grupoId: grupo_id, isLider: is_lider === 'true' || is_lider === 'on', quem: req.user });
      } catch (e) {
        if (e instanceof acesso.ErroAcesso) return res.redirect(`/unidades/${unidadeId}?erro=sem_permissao&aba=grupos`);
        throw e;
      }
      try { auditLog('USUARIO_VINCULADO_GRUPO', req.user.id, { unidade_id: unidadeId, grupo_id, usuario_id }); } catch (_) {}
      res.redirect(`/unidades/${unidadeId}?aba=grupos`);
    } catch (error) {
      if (error.code === '23505') return res.redirect(`/unidades/${req.params.id}?erro=usuario_ja_no_grupo&aba=grupos`);
      res.redirect(`/unidades/${req.params.id}?aba=grupos`);
    }
  }

  // ── Centros de Custo ──────────────────────────────────────────────────────
  static async criarCentroCusto(req, res) {
    try {
      const esc = escopoItens(req);
      const { id } = req.params;
      const { nome, codigo, descricao, responsavel, tipo, valor_total } = req.body;
      if (!nome || !nome.trim()) return res.redirect(`${esc.base}?erro=cc_nome_obrigatorio&aba=centros-custo`);
      await query(
        `INSERT INTO centros_custo (nome, codigo, descricao, responsavel, tipo, valor_total, unidade_id, criado_por, ativo, emenda_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,true,$9)`,
        [nome.trim(), codigo || null, descricao || null, responsavel || null, tipo || 'operacional',
         valor_total ? parseFloat(valor_total) : 0, id, req.user.id, esc.emendaId]
      );
      await registrarHistorico(id, `Centro de custo "${nome}" cadastrado`, 'centro_custo', req.user.id, null, esc.emendaId);
      res.redirect(`${esc.base}?aba=centros-custo&sucesso=cc_criado`);
    } catch (error) {
      console.error('Erro ao criar centro de custo:', error);
      res.redirect(`${escopoItens(req).base}?aba=centros-custo&erro=cc_erro`);
    }
  }

  static async excluirCentroCusto(req, res) {
    try {
      const esc = escopoItens(req);
      const { id, ccId } = req.params;
      await query(`UPDATE centros_custo SET ativo = false WHERE id = $1 AND unidade_id = $2 AND emenda_id IS NOT DISTINCT FROM $3`, [ccId, id, esc.emendaId]);
      res.json({ success: true });
    } catch (error) {
      console.error('Erro ao excluir item da unidade:', error);
      res.status(500).json({ success: false, message: 'Erro ao excluir. Tente novamente.' });
    }
  }

  // ── Metas ─────────────────────────────────────────────────────────────────
  // ── Emendas parlamentares ─────────────────────────────────────────────────
  // O acesso à unidade já foi conferido por router.param('id') em unidadeRoutes.
  static async criarEmenda(req, res) {
    const { id } = req.params;
    const voltar = (q) => res.redirect(`/unidades/${id}?aba=emendas&${q}`);
    try {
      const emenda = await Emenda.criar(id, req.body, req.user.id);
      const cod = Emenda.codigo(emenda.sequencial);
      await registrarHistorico(id, `Emenda ${cod} (nº ${emenda.numero_emenda}, ${emenda.parlamentar}) cadastrada`, 'emenda', req.user.id,
        { emenda_id: emenda.id, sequencial: emenda.sequencial }, emenda.id);
      try { auditLog('EMENDA_CRIADA', req.user.id, { unidade_id: id, emenda_id: emenda.id, sequencial: emenda.sequencial }); } catch (_) {}
      voltar('sucesso=emenda_criada&msg=' + encodeURIComponent(`Emenda ${cod} cadastrada.`));
    } catch (error) {
      if (error instanceof Emenda.ErroEmenda) return voltar('erro=emenda&msg=' + encodeURIComponent(error.message));
      console.error('Erro ao cadastrar emenda:', error);
      voltar('erro=emenda&msg=' + encodeURIComponent('Não foi possível cadastrar a emenda.'));
    }
  }

  // Página própria da emenda: os mesmos controles do estabelecimento
  // (centros de custo, metas, obrigações, anexos, aditivos) só da emenda.
  static async paginaEmenda(req, res) {
    try {
      const { id } = req.params;
      const emenda = req.emenda; // carregada e conferida por router.param('emendaId')
      const unidade = await Unidade.buscarPorId(id);
      if (!unidade) return res.status(404).render('error', { title: 'Erro - DataFlow', message: 'Unidade não encontrada', user: req.user });

      const doItem = (sql) => query(sql, [id, emenda.id]).then(r => r.rows).catch(() => []);
      const [centrosCusto, metas, obrigacoes, anexos, aditivos, contratos, historico] = await Promise.all([
        doItem(`SELECT cc.* FROM centros_custo cc
                 WHERE cc.unidade_id = $1 AND cc.emenda_id = $2 AND cc.ativo = true ORDER BY cc.nome`),
        doItem(`SELECT m.*, u.nome AS criado_por_nome FROM unidade_metas m LEFT JOIN usuarios u ON u.id = m.criado_por
                 WHERE m.unidade_id = $1 AND m.emenda_id = $2 ORDER BY m.criado_em DESC`),
        doItem(`SELECT o.*, u.nome AS criado_por_nome FROM unidade_obrigacoes o LEFT JOIN usuarios u ON u.id = o.criado_por
                 WHERE o.unidade_id = $1 AND o.emenda_id = $2 ORDER BY o.data_vencimento ASC NULLS LAST, o.criado_em DESC`),
        doItem(`SELECT a.*, u.nome AS criado_por_nome FROM unidade_anexos a LEFT JOIN usuarios u ON u.id = a.criado_por
                 WHERE a.unidade_id = $1 AND a.emenda_id = $2 ORDER BY a.criado_em DESC`),
        doItem(`SELECT ad.*, u.nome AS criado_por_nome FROM unidade_aditivos ad LEFT JOIN usuarios u ON u.id = ad.criado_por
                 WHERE ad.unidade_id = $1 AND ad.emenda_id = $2 ORDER BY ad.data_assinatura DESC NULLS LAST, ad.criado_em DESC`),
        Emenda.contratosDaEmenda(emenda.id).catch(() => []),
        doItem(`SELECT h.*, u.nome AS usuario_nome FROM unidade_historico h LEFT JOIN usuarios u ON u.id = h.usuario_id
                 WHERE h.unidade_id = $1 AND h.emenda_id = $2 ORDER BY h.criado_em DESC LIMIT 100`)
      ]);
      const processos = await require('../models/ProcessoVinculo').processosDaEmenda(emenda.id).catch(() => []);

      res.render('unidades/emenda', {
        title: `${Emenda.codigo(emenda.sequencial)} - ${unidade.nome} - Nexus`,
        user: req.user,
        unidade,
        emenda,
        centrosCusto, metas, obrigacoes, anexos, aditivos, contratos, historico, processos,
        tiposEmenda: Emenda.TIPOS,
        situacoesEmenda: Emenda.SITUACOES,
        codigoEmenda: Emenda.codigo,
        abaAtiva: req.query.aba || 'geral',
        erro: req.query.erro || null,
        sucesso: req.query.sucesso || null,
        mensagem: req.query.msg ? String(req.query.msg).slice(0, 300) : null
      });
    } catch (error) {
      console.error('Erro ao carregar emenda:', error);
      res.status(500).render('error', { title: 'Erro - DataFlow', message: 'Erro ao carregar a emenda', user: req.user });
    }
  }

  static async atualizarEmenda(req, res) {
    const { id, emendaId } = req.params;
    // Editada a partir da própria página da emenda: volta para ela
    const daPagina = req.body && req.body.voltar === 'emenda';
    const voltar = (q) => res.redirect(daPagina
      ? `/unidades/${id}/emendas/${emendaId}?aba=geral&${q}`
      : `/unidades/${id}?aba=emendas&${q}`);
    try {
      const emenda = await Emenda.atualizar(emendaId, id, req.body);
      if (!emenda) return voltar('erro=emenda&msg=' + encodeURIComponent('Emenda não encontrada.'));
      const cod = Emenda.codigo(emenda.sequencial);
      await registrarHistorico(id, `Emenda ${cod} alterada`, 'emenda', req.user.id, { emenda_id: emenda.id }, emenda.id);
      try { auditLog('EMENDA_ALTERADA', req.user.id, { unidade_id: id, emenda_id: emenda.id }); } catch (_) {}
      voltar('sucesso=emenda_alterada&msg=' + encodeURIComponent(`Emenda ${cod} alterada.`));
    } catch (error) {
      if (error instanceof Emenda.ErroEmenda) return voltar('erro=emenda&msg=' + encodeURIComponent(error.message));
      console.error('Erro ao alterar emenda:', error);
      voltar('erro=emenda&msg=' + encodeURIComponent('Não foi possível alterar a emenda.'));
    }
  }

  static async excluirEmenda(req, res) {
    const { id, emendaId } = req.params;
    try {
      const emenda = await Emenda.desativar(emendaId, id);
      if (!emenda) return res.status(404).json({ success: false, message: 'Emenda não encontrada.' });
      const cod = Emenda.codigo(emenda.sequencial);
      await registrarHistorico(id, `Emenda ${cod} (nº ${emenda.numero_emenda}) excluída`, 'emenda', req.user.id, { emenda_id: emenda.id }, emenda.id);
      try { auditLog('EMENDA_EXCLUIDA', req.user.id, { unidade_id: id, emenda_id: emenda.id }); } catch (_) {}
      res.json({ success: true });
    } catch (error) {
      console.error('Erro ao excluir emenda:', error);
      res.status(500).json({ success: false, message: 'Não foi possível excluir a emenda.' });
    }
  }

  static async criarMeta(req, res) {
    try {
      const esc = escopoItens(req);
      const { id } = req.params;
      const { titulo, descricao, indicador, valor_meta, valor_atual, unidade_medida, data_inicio, data_fim, status } = req.body;
      if (!titulo || !titulo.trim()) return res.redirect(`${esc.base}?erro=meta_titulo_obrigatorio&aba=metas`);
      await query(
        `INSERT INTO unidade_metas
         (unidade_id, titulo, descricao, indicador, valor_meta, valor_atual, unidade_medida, data_inicio, data_fim, status, criado_por, emenda_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
        [id, titulo.trim(), descricao || null, indicador || null,
         valor_meta ? parseFloat(valor_meta) : null, valor_atual ? parseFloat(valor_atual) : 0,
         unidade_medida || null,
         data_inicio || null, data_fim || null, status || 'em_andamento', req.user.id, esc.emendaId]
      );
      await registrarHistorico(id, `Meta "${titulo}" cadastrada`, 'meta', req.user.id, null, esc.emendaId);
      res.redirect(`${esc.base}?aba=metas&sucesso=meta_criada`);
    } catch (error) {
      console.error('Erro ao criar meta:', error);
      res.redirect(`${escopoItens(req).base}?aba=metas&erro=meta_erro`);
    }
  }

  static async atualizarMeta(req, res) {
    try {
      const esc = escopoItens(req);
      const { id, metaId } = req.params;
      const { titulo, descricao, indicador, valor_meta, valor_atual, unidade_medida, data_inicio, data_fim, status } = req.body;
      await query(
        `UPDATE unidade_metas SET
         titulo=$1, descricao=$2, indicador=$3, valor_meta=$4, valor_atual=$5,
         unidade_medida=$6, data_inicio=$7, data_fim=$8, status=$9, atualizado_em=NOW()
         WHERE id=$10 AND unidade_id=$11 AND emenda_id IS NOT DISTINCT FROM $12`,
        [titulo, descricao || null, indicador || null,
         valor_meta ? parseFloat(valor_meta) : null, valor_atual ? parseFloat(valor_atual) : 0,
         unidade_medida || null, data_inicio || null, data_fim || null,
         status || 'em_andamento', metaId, id, esc.emendaId]
      );
      res.redirect(`${esc.base}?aba=metas&sucesso=meta_atualizada`);
    } catch (error) {
      res.redirect(`${escopoItens(req).base}?aba=metas&erro=meta_erro`);
    }
  }

  static async excluirMeta(req, res) {
    try {
      const esc = escopoItens(req);
      const { id, metaId } = req.params;
      await query(`DELETE FROM unidade_metas WHERE id = $1 AND unidade_id = $2 AND emenda_id IS NOT DISTINCT FROM $3`, [metaId, id, esc.emendaId]);
      res.json({ success: true });
    } catch (error) {
      console.error('Erro ao excluir item da unidade:', error);
      res.status(500).json({ success: false, message: 'Erro ao excluir. Tente novamente.' });
    }
  }

  // ── Obrigações ────────────────────────────────────────────────────────────
  static async criarObrigacao(req, res) {
    try {
      const esc = escopoItens(req);
      const { id } = req.params;
      const { titulo, descricao, tipo, periodicidade, data_vencimento, responsavel, status } = req.body;
      if (!titulo || !titulo.trim()) return res.redirect(`${esc.base}?erro=obrig_titulo_obrigatorio&aba=obrigacoes`);
      await query(
        `INSERT INTO unidade_obrigacoes
         (unidade_id, titulo, descricao, tipo, periodicidade, data_vencimento, responsavel, status, criado_por, emenda_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
        [id, titulo.trim(), descricao || null, tipo || 'legal', periodicidade || 'unica',
         data_vencimento || null, responsavel || null, status || 'pendente', req.user.id, esc.emendaId]
      );
      await registrarHistorico(id, `Obrigação "${titulo}" cadastrada`, 'obrigacao', req.user.id, null, esc.emendaId);
      res.redirect(`${esc.base}?aba=obrigacoes&sucesso=obrig_criada`);
    } catch (error) {
      res.redirect(`${escopoItens(req).base}?aba=obrigacoes&erro=obrig_erro`);
    }
  }

  static async atualizarObrigacao(req, res) {
    try {
      const esc = escopoItens(req);
      const { id, obrigacaoId } = req.params;
      const { titulo, descricao, tipo, periodicidade, data_vencimento, data_cumprimento, responsavel, status } = req.body;
      await query(
        `UPDATE unidade_obrigacoes SET
         titulo=$1, descricao=$2, tipo=$3, periodicidade=$4,
         data_vencimento=$5, data_cumprimento=$6, responsavel=$7, status=$8, atualizado_em=NOW()
         WHERE id=$9 AND unidade_id=$10 AND emenda_id IS NOT DISTINCT FROM $11`,
        [titulo, descricao || null, tipo || 'legal', periodicidade || 'unica',
         data_vencimento || null, data_cumprimento || null, responsavel || null,
         status || 'pendente', obrigacaoId, id, esc.emendaId]
      );
      res.redirect(`${esc.base}?aba=obrigacoes&sucesso=obrig_atualizada`);
    } catch (error) {
      res.redirect(`${escopoItens(req).base}?aba=obrigacoes&erro=obrig_erro`);
    }
  }

  static async excluirObrigacao(req, res) {
    try {
      const esc = escopoItens(req);
      const { id, obrigacaoId } = req.params;
      await query(`DELETE FROM unidade_obrigacoes WHERE id = $1 AND unidade_id = $2 AND emenda_id IS NOT DISTINCT FROM $3`, [obrigacaoId, id, esc.emendaId]);
      res.json({ success: true });
    } catch (error) {
      console.error('Erro ao excluir item da unidade:', error);
      res.status(500).json({ success: false, message: 'Erro ao excluir. Tente novamente.' });
    }
  }

  // ── Anexos ────────────────────────────────────────────────────────────────
  static async criarAnexo(req, res) {
    try {
      const esc = escopoItens(req);
      const { id } = req.params;
      const { nome, descricao } = req.body;
      const arquivo = req.file;
      if (!arquivo) return res.redirect(`${esc.base}?erro=anexo_arquivo_obrigatorio&aba=anexos`);
      const arquivo_url = `/uploads/unidades/${arquivo.filename}`;
      const tamanho_kb  = Math.round(arquivo.size / 1024);
      await query(
        `INSERT INTO unidade_anexos (unidade_id, nome, descricao, arquivo_url, tipo_arquivo, tamanho_kb, criado_por, emenda_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [id, (nome || arquivo.originalname).trim(), descricao || null,
         arquivo_url, arquivo.mimetype, tamanho_kb, req.user.id, esc.emendaId]
      );
      await registrarHistorico(id, `Anexo "${nome || arquivo.originalname}" adicionado`, 'anexo', req.user.id, null, esc.emendaId);
      res.redirect(`${esc.base}?aba=anexos&sucesso=anexo_criado`);
    } catch (error) {
      res.redirect(`${escopoItens(req).base}?aba=anexos&erro=anexo_erro`);
    }
  }

  static async excluirAnexo(req, res) {
    try {
      const esc = escopoItens(req);
      const { id, anexoId } = req.params;
      const r = await query(`SELECT arquivo_url FROM unidade_anexos WHERE id = $1 AND unidade_id = $2 AND emenda_id IS NOT DISTINCT FROM $3`, [anexoId, id, esc.emendaId]);
      if (r.rows.length > 0) {
        const filePath = path.join(__dirname, '..', r.rows[0].arquivo_url);
        try { fs.unlinkSync(filePath); } catch (_) {}
        await query(`DELETE FROM unidade_anexos WHERE id = $1 AND unidade_id = $2 AND emenda_id IS NOT DISTINCT FROM $3`, [anexoId, id, esc.emendaId]);
      }
      res.json({ success: true });
    } catch (error) {
      console.error('Erro ao excluir item da unidade:', error);
      res.status(500).json({ success: false, message: 'Erro ao excluir. Tente novamente.' });
    }
  }

  // ── Aditivos ──────────────────────────────────────────────────────────────
  static async criarAditivo(req, res) {
    try {
      const esc = escopoItens(req);
      const { id } = req.params;
      const { numero, titulo, descricao, tipo, valor_original, valor_aditado, data_assinatura, data_vigencia_inicio, data_vigencia_fim } = req.body;
      const arquivo = req.file;
      if (!titulo || !titulo.trim()) return res.redirect(`${esc.base}?erro=aditivo_titulo_obrigatorio&aba=aditivos`);
      const arquivo_url = arquivo ? `/uploads/unidades/${arquivo.filename}` : null;
      await query(
        `INSERT INTO unidade_aditivos
         (unidade_id, numero, titulo, descricao, tipo, valor_original, valor_aditado,
          data_assinatura, data_vigencia_inicio, data_vigencia_fim, arquivo_url, criado_por, emenda_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
        [id, numero || null, titulo.trim(), descricao || null, tipo || 'prazo',
         valor_original ? parseFloat(valor_original) : null,
         valor_aditado  ? parseFloat(valor_aditado)  : null,
         data_assinatura || null, data_vigencia_inicio || null, data_vigencia_fim || null,
         arquivo_url, req.user.id, esc.emendaId]
      );
      await registrarHistorico(id, `Aditivo "${titulo}" cadastrado`, 'aditivo', req.user.id, null, esc.emendaId);
      res.redirect(`${esc.base}?aba=aditivos&sucesso=aditivo_criado`);
    } catch (error) {
      console.error('Erro ao criar aditivo:', error);
      res.redirect(`${escopoItens(req).base}?aba=aditivos&erro=aditivo_erro`);
    }
  }

  static async excluirAditivo(req, res) {
    try {
      const esc = escopoItens(req);
      const { id, aditivoId } = req.params;
      const r = await query(`SELECT arquivo_url FROM unidade_aditivos WHERE id = $1 AND unidade_id = $2 AND emenda_id IS NOT DISTINCT FROM $3`, [aditivoId, id, esc.emendaId]);
      if (r.rows.length > 0 && r.rows[0].arquivo_url) {
        const filePath = path.join(__dirname, '..', r.rows[0].arquivo_url);
        try { fs.unlinkSync(filePath); } catch (_) {}
      }
      await query(`DELETE FROM unidade_aditivos WHERE id = $1 AND unidade_id = $2 AND emenda_id IS NOT DISTINCT FROM $3`, [aditivoId, id, esc.emendaId]);
      res.json({ success: true });
    } catch (error) {
      console.error('Erro ao excluir item da unidade:', error);
      res.status(500).json({ success: false, message: 'Erro ao excluir. Tente novamente.' });
    }
  }

  // ── Desativar unidade ─────────────────────────────────────────────────────
  // Recusa a unidade administradora (acesso_total): desativá-la tiraria de uma
  // vez o acesso de todos os seus membros a todas as unidades. Com tarefas de
  // processo pendentes, protocolos em trâmite ou contratos vigentes, exige
  // confirmação explícita (forcar=1) e informa as contagens.
  static async desativar(req, res) {
    try {
      const { id } = req.params;
      const unidade = await Unidade.buscarPorId(id);
      if (!unidade) return res.status(404).json({ success: false, message: 'Unidade não encontrada' });

      if (unidade.acesso_total) {
        return res.status(409).json({
          success: false,
          message: `A unidade "${unidade.nome}" é a unidade administradora (acesso a todas as unidades) e não pode ser desativada.`
        });
      }

      const p = await Unidade.pendenciasParaDesativar(id);
      const temPendencias = p.tarefas_pendentes + p.protocolos_em_tramite + p.contratos_ativos > 0;
      const forcar = ['1', 'true'].includes(String((req.body && req.body.forcar) || req.query.forcar || ''));
      if (temPendencias && !forcar) {
        const itens = [];
        if (p.tarefas_pendentes) itens.push(`${p.tarefas_pendentes} tarefa(s) de processo pendente(s)`);
        if (p.protocolos_em_tramite) itens.push(`${p.protocolos_em_tramite} protocolo(s) em aberto/trâmite`);
        if (p.contratos_ativos) itens.push(`${p.contratos_ativos} contrato(s) vigente(s)`);
        return res.status(409).json({
          success: false,
          precisaConfirmar: true,
          pendencias: p,
          message: `A unidade "${unidade.nome}" tem ${itens.join(', ')}. Resolva essas pendências ou confirme a desativação (forcar=1).`
        });
      }

      const desativada = await Unidade.desativar(id);
      if (!desativada) return res.status(404).json({ success: false, message: 'Unidade não encontrada' });
      try { auditLog('UNIDADE_DESATIVADA', req.user.id, { unidade_id: id, forcado: temPendencias, pendencias: p }); } catch (_) {}
      await registrarHistorico(id, 'Unidade desativada', 'outro', req.user.id, temPendencias ? { pendencias: p } : null);
      res.json({ success: true, message: 'Unidade desativada com sucesso' });
    } catch (error) {
      console.error('Erro ao desativar unidade:', error);
      res.status(500).json({ success: false, message: 'Erro ao desativar unidade' });
    }
  }
}

UnidadeController.uploadAnexo = uploadAnexo;

module.exports = UnidadeController;
