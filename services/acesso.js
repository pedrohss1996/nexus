// Serviço: acesso de usuários às unidades
//
// Regra única do sistema: o acesso de um usuário a uma unidade é a participação
// dele em um GRUPO daquela unidade (tabela usuarios_grupos). A unidade é sempre
// a do grupo — nunca escolhida à parte. Antes, as telas pediam unidade e grupo
// em campos separados e aceitavam combinações impossíveis (grupo da unidade A
// gravado com unidade B), além de não haver grupo algum em unidades novas.
//
// Toda unidade tem um grupo "Geral" (migration 024 + garantirGrupoGeral na
// criação), destino padrão de quem só precisa acessar a unidade.

const { query } = require('../config/database');
const Grupo = require('../models/Grupo');
const Unidade = require('../models/Unidade');

const NOME_GRUPO_PADRAO = 'Geral';

class ErroAcesso extends Error {}

// Grupos que `quem` pode usar para dar acesso, já com a unidade de cada um.
// Admin vê todos; gestor só os das unidades a que ele próprio tem acesso.
async function gruposDisponiveis(quem) {
  // Gestor: unidades em que trabalha — ou todas, se for da unidade administradora
  const filtro = quem.perfil === 'admin'
    ? ''
    : `AND (u.id IN (SELECT ugm.unidade_id FROM usuarios_grupos ugm
                      JOIN grupos gm ON gm.id = ugm.grupo_id AND gm.ativo = true
                     WHERE ugm.usuario_id = $1)
            OR EXISTS (SELECT 1 FROM usuarios_grupos ugt JOIN unidades ut ON ut.id = ugt.unidade_id
                        JOIN grupos gt ON gt.id = ugt.grupo_id AND gt.ativo = true
                        WHERE ugt.usuario_id = $1 AND ut.acesso_total AND ut.ativo))`;
  const r = await query(
    `SELECT g.id, g.nome, g.unidade_id, u.nome AS unidade_nome, u.acesso_total
       FROM grupos g
       JOIN unidades u ON u.id = g.unidade_id
      WHERE g.ativo = true AND u.ativo = true ${filtro}
      ORDER BY u.acesso_total DESC, u.nome, (g.nome <> '${NOME_GRUPO_PADRAO}'), g.nome`,
    quem.perfil === 'admin' ? [] : [quem.id]
  );
  return r.rows;
}

// Agrupa a lista acima por unidade, para <optgroup>
function porUnidade(grupos) {
  const mapa = new Map();
  for (const g of grupos) {
    if (!mapa.has(g.unidade_id)) mapa.set(g.unidade_id, { id: g.unidade_id, nome: g.unidade_nome, acessoTotal: !!g.acesso_total, grupos: [] });
    mapa.get(g.unidade_id).grupos.push(g);
  }
  return [...mapa.values()];
}

// Grupo "Geral" da unidade; cria se não existir. Devolve o id.
async function garantirGrupoGeral(unidadeId) {
  const existente = await query(
    `SELECT id FROM grupos WHERE unidade_id = $1 AND ativo = true
      ORDER BY (nome <> $2), id LIMIT 1`,
    [unidadeId, NOME_GRUPO_PADRAO]
  );
  if (existente.rows.length) return existente.rows[0].id;
  const novo = await Grupo.criar({ nome: NOME_GRUPO_PADRAO, descricao: 'Acesso padrão à unidade', unidade_id: unidadeId });
  return novo.id;
}

// Dá a `usuarioId` acesso à unidade do grupo `grupoId`.
// `quem` é o usuário logado: gestor só concede acesso a unidades dele.
async function concederAcesso({ usuarioId, grupoId, isLider = false, quem }) {
  const gid = parseInt(grupoId, 10);
  const uid = parseInt(usuarioId, 10);
  if (!gid) throw new ErroAcesso('Escolha a unidade e o grupo.');
  if (!uid) throw new ErroAcesso('Usuário inválido.');

  const r = await query(
    `SELECT g.id, g.nome, g.unidade_id, u.nome AS unidade_nome
       FROM grupos g JOIN unidades u ON u.id = g.unidade_id
      WHERE g.id = $1 AND g.ativo = true AND u.ativo = true`,
    [gid]
  );
  const grupo = r.rows[0];
  if (!grupo) throw new ErroAcesso('Grupo não encontrado ou unidade inativa.');

  if (quem && quem.perfil !== 'admin' && !(await Unidade.usuarioTemAcesso(quem.id, quem.perfil, grupo.unidade_id))) {
    throw new ErroAcesso('Você só pode dar acesso às unidades em que trabalha.');
  }

  await Grupo.adicionarUsuario(gid, uid, grupo.unidade_id, !!isLider, quem ? quem.id : null);
  return grupo;
}

// Acessos atuais de um usuário, por unidade
async function acessosDoUsuario(usuarioId) {
  const r = await query(
    `SELECT ug.grupo_id, ug.unidade_id, ug.is_lider,
            g.nome AS grupo_nome, u.nome AS unidade_nome, u.ativo AS unidade_ativa
       FROM usuarios_grupos ug
       JOIN grupos g ON g.id = ug.grupo_id AND g.ativo = true
       JOIN unidades u ON u.id = ug.unidade_id
      WHERE ug.usuario_id = $1
      ORDER BY u.ativo DESC, u.nome, g.nome`,
    [usuarioId]
  );
  return r.rows;
}

// Ids das unidades que o usuário logado pode ver, para filtrar listagens.
// Admin → null (sem filtro). Demais → array (vazio = nada; fail-closed).
// Usa o que o middleware loadUnidades já calculou; se a rota não passou por
// ele, calcula aqui. Membros da unidade administradora (acesso_total) já
// recebem todas as unidades em Unidade.buscarPorUsuario.
async function unidadesPermitidasDe(req) {
  if (!req.user) return [];
  if (req.user.perfil === 'admin') return null;
  if (Array.isArray(req.unidadesPermitidas)) return req.unidadesPermitidas.map(n => parseInt(n, 10));
  const unidades = await Unidade.buscarPorUsuario(req.user.id, req.user.perfil);
  return unidades.map(u => u.id);
}

// Grupos que ficariam sem nenhum membro ativo se `usuarioId` saísse deles,
// mas que são responsáveis por etapas de fluxo com tarefas pendentes. Sem
// membro, ninguém mais consegue concluir essas tarefas e o processo trava.
// `grupoIds` limita a verificação (ex.: só o grupo do qual a pessoa sai);
// sem ele, considera todos os grupos do usuário (ex.: desativação da conta).
async function gruposQueFicariamSemResponsavel(usuarioId, grupoIds = null) {
  const uid = parseInt(usuarioId, 10);
  if (!uid) return [];
  const filtroGrupos = Array.isArray(grupoIds)
    ? 'AND g.id = ANY($2::int[])'
    : 'AND g.id IN (SELECT grupo_id FROM usuarios_grupos WHERE usuario_id = $1)';
  const valores = Array.isArray(grupoIds)
    ? [uid, grupoIds.map(n => parseInt(n, 10)).filter(Boolean)]
    : [uid];
  const r = await query(
    `SELECT g.id, g.nome, u.nome AS unidade_nome, COUNT(DISTINCT pe.id)::int AS tarefas_pendentes
       FROM grupos g
       JOIN unidades u        ON u.id = g.unidade_id
       JOIN fluxo_etapas e    ON e.proprietario_id = g.id AND e.proprietario_tipo = 'grupo'
       JOIN processo_etapas pe ON pe.etapa_id = e.id AND pe.status = 'pendente'
       JOIN processos p       ON p.id = pe.processo_id AND p.ativo = true
      WHERE g.ativo = true ${filtroGrupos}
        AND NOT EXISTS (
              SELECT 1 FROM usuarios_grupos ug
                JOIN usuarios us ON us.id = ug.usuario_id AND us.ativo = true
               WHERE ug.grupo_id = g.id AND ug.usuario_id <> $1)
      GROUP BY g.id, g.nome, u.nome
      ORDER BY g.nome`,
    valores
  );
  return r.rows;
}

// Texto único para a recusa acima
function mensagemSemResponsavel(grupos) {
  const lista = grupos.map(g => `"${g.nome}" (${g.unidade_nome}, ${g.tarefas_pendentes} tarefa(s) pendente(s))`).join(', ');
  return `Operação recusada: o(s) grupo(s) ${lista} ficaria(m) sem nenhum membro ativo e as tarefas pendentes não poderiam ser concluídas. Adicione outro membro antes.`;
}

module.exports = {
  unidadesPermitidasDe,
  gruposQueFicariamSemResponsavel,
  mensagemSemResponsavel,
  NOME_GRUPO_PADRAO,
  ErroAcesso,
  gruposDisponiveis,
  porUnidade,
  garantirGrupoGeral,
  concederAcesso,
  acessosDoUsuario,
};
