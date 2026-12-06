// Controller: Grupo
// Descrição: Gerencia operações de grupos
//
// Isolamento: todo grupo pertence a uma unidade. Quem não é admin só enxerga
// e altera grupos das unidades a que tem acesso (Unidade.usuarioTemAcesso);
// um grupo de outra unidade se comporta como inexistente (404), para não
// revelar o que existe fora do alcance do usuário.

const Grupo = require('../models/Grupo');
const Unidade = require('../models/Unidade');
const { auditLog } = require('../utils/logger');
const acesso = require('../services/acesso');
const { esperaJson } = require('../utils/requestType');

// Resposta padrão de "não encontrado", em JSON ou página
function naoEncontrado(req, res, json) {
  if (json || esperaJson(req)) {
    return res.status(404).json({ success: false, message: 'Grupo não encontrado' });
  }
  return res.status(404).render('error', { title: 'Erro - DataFlow', message: 'Grupo não encontrado', user: req.user });
}

// Pedido explícito de forçar a operação (só vale para admin)
function pediuForcar(req) {
  const v = (req.body && req.body.forcar) || (req.query && req.query.forcar);
  return v === '1' || v === 'true' || v === true;
}

class GrupoController {
  // Carrega o grupo de req.params.id e confere o acesso à unidade dele.
  // Devolve o grupo ou null (nesse caso a resposta já foi enviada).
  static async _grupoComAcesso(req, res, { json = false } = {}) {
    const grupo = await Grupo.buscarPorId(req.params.id);
    if (!grupo) { naoEncontrado(req, res, json); return null; }
    if (req.user.perfil !== 'admin'
        && !(await Unidade.usuarioTemAcesso(req.user.id, req.user.perfil, grupo.unidade_id))) {
      console.warn(`⚠️  Acesso negado ao grupo ${grupo.id} (unidade ${grupo.unidade_id}) por ${req.user.email}`);
      naoEncontrado(req, res, json);
      return null;
    }
    return grupo;
  }

  // Unidades que podem aparecer nos selects (admin: todas)
  static async _unidadesVisiveis(req) {
    return req.user.perfil === 'admin'
      ? Unidade.buscarTodas()
      : Unidade.buscarPorUsuario(req.user.id, req.user.perfil);
  }

  // Listar todos os grupos (por padrão só da unidade selecionada)
  static async listar(req, res) {
    try {
      const { unidade_id, busca } = req.query;
      const filtros = {};
      // Primeira carga (sem unidade_id na URL): mostra só grupos da unidade selecionada; senão respeita o filtro (incluindo "Todas")
      // Se a unidade selecionada é a administradora (acesso_total), a primeira
      // carga mostra os grupos de todas as unidades.
      let padrao = res.locals.unidadeSelecionada;
      if (unidade_id === undefined && padrao) {
        const atual = await Unidade.buscarPorId(padrao);
        if (atual && atual.acesso_total) padrao = null;
      }
      const unidadeFiltro = unidade_id === undefined ? padrao : (unidade_id || null);
      if (unidadeFiltro) filtros.unidade_id = unidadeFiltro;
      if (busca) filtros.busca = busca;

      // "Todas" para quem não é admin = todas as unidades permitidas
      const permitidas = await acesso.unidadesPermitidasDe(req);
      if (permitidas) filtros.unidades_permitidas = permitidas;

      const grupos = await Grupo.buscarTodos(filtros);
      const unidades = await GrupoController._unidadesVisiveis(req);

      res.render('grupos/listar', {
        title: 'Grupos - DataFlow',
        user: req.user,
        grupos,
        unidades,
        filtros: { unidade_id: unidadeFiltro || '', busca: filtros.busca || '' }
      });
    } catch (error) {
      console.error('Erro ao listar grupos:', error);
      res.status(500).render('error', {
        title: 'Erro - DataFlow',
        message: 'Erro ao carregar grupos'
      });
    }
  }

  // Exibir detalhes do grupo
  static async detalhes(req, res) {
    try {
      const grupo = await GrupoController._grupoComAcesso(req, res);
      if (!grupo) return;

      const membros = await Grupo.buscarMembros(grupo.id);

      res.render('grupos/detalhes', {
        title: `${grupo.nome} - DataFlow`,
        user: req.user,
        grupo,
        membros,
        ok: req.query.ok || null
      });
    } catch (error) {
      console.error('Erro ao buscar grupo:', error);
      res.status(500).render('error', {
        title: 'Erro - DataFlow',
        message: 'Erro ao carregar grupo'
      });
    }
  }

  // Exibir formulário de criação
  static async formCriar(req, res) {
    try {
      const unidades = await GrupoController._unidadesVisiveis(req);

      res.render('grupos/form', {
        title: 'Novo Grupo - DataFlow',
        user: req.user,
        grupo: null,
        unidades,
        unidadeSelecionada: res.locals.unidadeSelecionada
      });
    } catch (error) {
      console.error('Erro ao carregar formulário:', error);
      res.status(500).render('error', {
        title: 'Erro - DataFlow',
        message: 'Erro ao carregar formulário'
      });
    }
  }

  // Criar novo grupo
  static async criar(req, res) {
    const reRender = async (status, erro) => {
      const unidades = await GrupoController._unidadesVisiveis(req).catch(() => []);
      return res.status(status).render('grupos/form', {
        title: 'Novo Grupo - DataFlow',
        user: req.user,
        grupo: null,
        unidades,
        unidadeSelecionada: res.locals.unidadeSelecionada,
        erro
      });
    };

    try {
      const { nome, descricao, unidade_id } = req.body;
      const nomeTrim = (nome || '').trim();
      if (!nomeTrim) return reRender(400, 'Nome do grupo é obrigatório.');

      // Garantir unidade válida: usa da sessão se vier vazio ou inválido
      const unidadeId = unidade_id ? parseInt(unidade_id, 10) : null;
      const unidadeSessao = res.locals.unidadeSelecionada != null ? parseInt(res.locals.unidadeSelecionada, 10) : null;
      const unidadeFinal = (unidadeId && !isNaN(unidadeId)) ? unidadeId : (unidadeSessao && !isNaN(unidadeSessao) ? unidadeSessao : null);
      if (!unidadeFinal || isNaN(unidadeFinal)) {
        return reRender(400, 'Selecione uma unidade no formulário ou no seletor do topo da página.');
      }

      // Gestor só cria grupo em unidade a que tem acesso
      if (!(await Unidade.usuarioTemAcesso(req.user.id, req.user.perfil, unidadeFinal))) {
        return reRender(403, 'Você só pode criar grupos nas unidades em que trabalha.');
      }

      const grupo = await Grupo.criar({
        nome: nomeTrim,
        descricao: (descricao || '').trim() || null,
        unidade_id: unidadeFinal,
        criado_por: req.user?.id ?? null
      });

      try {
        await auditLog('GRUPO_CRIADO', req.user?.id, { grupo_id: grupo.id, nome: nomeTrim, unidade_id: unidadeFinal });
      } catch (_) { /* não falha a criação por falha de log */ }

      res.redirect(`/grupos/${grupo.id}`);
    } catch (error) {
      // Detalhe técnico só no log; o usuário recebe mensagem genérica
      console.error('Erro ao criar grupo:', error?.message, error?.code, error?.detail);
      let msg = 'Erro ao criar grupo. Tente novamente.';
      if (error?.code === '23503') msg = 'Unidade ou usuário não encontrado. Selecione uma unidade válida.';
      else if (error?.code === '23502') msg = 'Dado obrigatório faltando. Preencha nome e unidade.';
      return reRender(500, msg);
    }
  }

  // Exibir formulário de edição
  static async formEditar(req, res) {
    try {
      const grupo = await GrupoController._grupoComAcesso(req, res);
      if (!grupo) return;

      const unidades = await GrupoController._unidadesVisiveis(req);

      res.render('grupos/form', {
        title: `Editar ${grupo.nome} - DataFlow`,
        user: req.user,
        grupo,
        unidades,
        unidadeSelecionada: res.locals.unidadeSelecionada
      });
    } catch (error) {
      console.error('Erro ao carregar formulário:', error);
      res.status(500).render('error', {
        title: 'Erro - DataFlow',
        message: 'Erro ao carregar formulário'
      });
    }
  }

  // Atualizar grupo. A unidade não muda depois da criação: um unidade_id
  // vindo do formulário é ignorado.
  static async atualizar(req, res) {
    try {
      const atual = await GrupoController._grupoComAcesso(req, res);
      if (!atual) return;

      const { id } = req.params;
      const nome = typeof req.body.nome === 'string' && req.body.nome.trim() ? req.body.nome.trim() : null;
      const descricao = typeof req.body.descricao === 'string' ? req.body.descricao.trim() : null;

      const grupo = await Grupo.atualizar(id, { nome, descricao });

      if (!grupo) return naoEncontrado(req, res);

      await auditLog('GRUPO_ATUALIZADO', req.user.id, { grupo_id: id, nome, descricao, unidade_id: atual.unidade_id });

      res.redirect(`/grupos/${id}`);
    } catch (error) {
      console.error('Erro ao atualizar grupo:', error);
      res.status(500).render('error', {
        title: 'Erro - DataFlow',
        message: 'Erro ao atualizar grupo'
      });
    }
  }

  // Desativar grupo. Recusa o grupo "Geral" (acesso padrão da unidade) e
  // grupos responsáveis por etapas de fluxo com tarefas pendentes — ninguém
  // mais conseguiria concluí-las. Os vínculos dos membros são removidos junto.
  static async desativar(req, res) {
    try {
      const grupo = await GrupoController._grupoComAcesso(req, res, { json: true });
      if (!grupo) return;

      if (grupo.nome === acesso.NOME_GRUPO_PADRAO) {
        return res.status(409).json({
          success: false,
          message: `O grupo "${acesso.NOME_GRUPO_PADRAO}" é o acesso padrão da unidade ${grupo.unidade_nome} e não pode ser desativado.`
        });
      }

      const pendentes = await Grupo.contarTarefasPendentes(grupo.id);
      if (pendentes > 0) {
        return res.status(409).json({
          success: false,
          message: `O grupo "${grupo.nome}" é responsável por ${pendentes} tarefa(s) pendente(s) em processos. Conclua ou transfira essas etapas antes de desativá-lo.`
        });
      }

      const desativado = await Grupo.desativar(grupo.id);
      if (!desativado) return naoEncontrado(req, res, true);

      await auditLog('GRUPO_DESATIVADO', req.user.id, {
        grupo_id: grupo.id, unidade_id: grupo.unidade_id, membros_removidos: desativado.membros_removidos
      });

      res.json({ success: true, message: 'Grupo desativado com sucesso' });
    } catch (error) {
      console.error('Erro ao desativar grupo:', error);
      res.status(500).json({ success: false, message: 'Erro ao desativar grupo' });
    }
  }

  // Formulário de adicionar membros: vários usuários de uma vez
  static async formAdicionarMembro(req, res) {
    try {
      const grupo = await GrupoController._grupoComAcesso(req, res);
      if (!grupo) return;
      return GrupoController._renderAdicionar(req, res, grupo, { erro: null });
    } catch (error) {
      console.error('Erro ao carregar formulário:', error);
      res.status(500).render('error', { title: 'Erro - DataFlow', message: 'Erro ao carregar formulário' });
    }
  }

  // Lista de candidatos: admin vê todos; gestor só quem trabalha em alguma
  // unidade dele ou quem ainda não tem unidade nenhuma (para incluir).
  static async _renderAdicionar(req, res, grupo, { erro, marcados = [] }) {
    const Usuario = require('../models/Usuario');
    const permitidas = await acesso.unidadesPermitidasDe(req);
    const filtros = { ativo: true };
    if (permitidas) filtros.visiveis_unidades = permitidas;
    const [usuarios, membros, unidade] = await Promise.all([
      Usuario.buscarTodos(filtros),
      Grupo.buscarMembros(grupo.id),
      Unidade.buscarPorId(grupo.unidade_id)
    ]);
    const idsMembros = new Set(membros.map(m => m.id));
    return res.render('grupos/adicionar-membro', {
      title: `Adicionar membros - ${grupo.nome} - Nexus`,
      user: req.user,
      grupo,
      unidade,
      usuarios: usuarios.map(u => ({ ...u, jaMembro: idsMembros.has(u.id) })),
      marcados: marcados.map(String),
      erro
    });
  }

  // Adicionar membros: aceita um ou vários usuario_id. A unidade é a do grupo.
  static async adicionarMembro(req, res) {
    const { id } = req.params;
    try {
      const grupo = await GrupoController._grupoComAcesso(req, res);
      if (!grupo) return;

      const ids = [].concat(req.body.usuario_id || req.body['usuario_id[]'] || [])
        .map(v => parseInt(v, 10)).filter(Boolean);
      const lider = req.body.is_lider === 'true' || req.body.is_lider === 'on';

      if (ids.length === 0) {
        return GrupoController._renderAdicionar(req, res, grupo, { erro: 'Marque pelo menos um usuário.' });
      }

      // Gestor só inclui usuários que ele enxerga (mesma regra da lista)
      const permitidas = await acesso.unidadesPermitidasDe(req);
      const Usuario = require('../models/Usuario');

      let adicionados = 0;
      const falhas = [];
      for (const usuarioId of [...new Set(ids)]) {
        try {
          if (permitidas && !(await Usuario.visivelPara(usuarioId, permitidas))) {
            falhas.push('Usuário não encontrado.');
            continue;
          }
          await acesso.concederAcesso({ usuarioId, grupoId: id, isLider: lider, quem: req.user });
          adicionados++;
        } catch (e) {
          if (e instanceof acesso.ErroAcesso) { falhas.push(e.message); continue; }
          throw e;
        }
      }

      await auditLog('GRUPO_MEMBROS_ADICIONADOS', req.user.id, {
        grupo_id: id, unidade_id: grupo.unidade_id, usuarios: ids, is_lider: lider
      });

      if (adicionados === 0) {
        return GrupoController._renderAdicionar(req, res, grupo, { erro: falhas[0] || 'Nenhum usuário foi adicionado.', marcados: ids });
      }
      const msg = adicionados === 1 ? '1 usuário adicionado ao grupo.' : `${adicionados} usuários adicionados ao grupo.`;
      res.redirect(`/grupos/${id}?ok=${encodeURIComponent(msg)}`);
    } catch (error) {
      console.error('Erro ao adicionar membros:', error);
      res.status(500).render('error', { title: 'Erro - DataFlow', message: 'Erro ao adicionar membros' });
    }
  }

  // Remover membro do grupo. Recusa se o grupo ficar sem nenhum membro ativo
  // tendo tarefas pendentes (admin pode forçar com forcar=1).
  static async removerMembro(req, res) {
    try {
      const grupo = await GrupoController._grupoComAcesso(req, res, { json: true });
      if (!grupo) return;
      const { usuario_id } = req.params;

      if (!(await Grupo.usuarioPertence(grupo.id, usuario_id))) {
        return res.status(404).json({ success: false, message: 'Membro não encontrado neste grupo' });
      }

      const orfaos = await acesso.gruposQueFicariamSemResponsavel(usuario_id, [grupo.id]);
      if (orfaos.length && !(req.user.perfil === 'admin' && pediuForcar(req))) {
        return res.status(409).json({ success: false, message: acesso.mensagemSemResponsavel(orfaos), podeForcar: req.user.perfil === 'admin' });
      }

      await Grupo.removerUsuario(grupo.id, usuario_id);

      await auditLog('GRUPO_MEMBRO_REMOVIDO', req.user.id, {
        grupo_id: grupo.id,
        usuario_id,
        forcado: orfaos.length > 0
      });

      res.json({ success: true, message: 'Membro removido com sucesso' });
    } catch (error) {
      console.error('Erro ao remover membro:', error);
      res.status(500).json({ success: false, message: 'Erro ao remover membro' });
    }
  }

  // Definir/remover líder
  static async definirLider(req, res) {
    try {
      const grupo = await GrupoController._grupoComAcesso(req, res, { json: true });
      if (!grupo) return;
      const { usuario_id } = req.params;
      const { is_lider } = req.body;
      const lider = is_lider === true || is_lider === 'true';

      const vinculo = await Grupo.definirLider(grupo.id, usuario_id, lider);
      if (!vinculo) {
        return res.status(404).json({ success: false, message: 'Membro não encontrado neste grupo' });
      }

      await auditLog('GRUPO_LIDER_ATUALIZADO', req.user.id, {
        grupo_id: grupo.id,
        usuario_id,
        is_lider: lider
      });

      res.json({ success: true, message: 'Líder atualizado com sucesso' });
    } catch (error) {
      console.error('Erro ao definir líder:', error);
      res.status(500).json({ success: false, message: 'Erro ao definir líder' });
    }
  }
}

module.exports = GrupoController;
