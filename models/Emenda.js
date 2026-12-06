// Model: Emenda parlamentar
// Emendas vinculadas a um estabelecimento (unidade). Cada uma tem um número de
// sequência único no sistema (coluna `sequencial`, exibido como EMD-000001).

const { query } = require('../config/database');

const TIPOS = {
  municipal: 'Municipal',
  estadual: 'Estadual',
  federal: 'Federal'
};

class ErroEmenda extends Error {}

// EMD-000001 a partir do sequencial
function codigo(sequencial) {
  return 'EMD-' + String(sequencial || 0).padStart(6, '0');
}

// Valida e normaliza o que vem do formulário. Lança ErroEmenda com a mensagem
// para o usuário.
function validar(dados) {
  const numero = String(dados.numero_emenda || '').trim();
  const parlamentar = String(dados.parlamentar || '').trim();
  const tipo = String(dados.tipo || '').trim().toLowerCase();
  const descricao = String(dados.descricao || '').trim();

  if (!numero) throw new ErroEmenda('Informe o número da emenda.');
  if (numero.length > 60) throw new ErroEmenda('O número da emenda pode ter no máximo 60 caracteres.');
  if (!parlamentar) throw new ErroEmenda('Informe o parlamentar.');
  if (parlamentar.length > 255) throw new ErroEmenda('O nome do parlamentar pode ter no máximo 255 caracteres.');
  if (!TIPOS[tipo]) throw new ErroEmenda('Escolha o tipo da emenda: municipal, estadual ou federal.');

  return { numero_emenda: numero, parlamentar, tipo, descricao: descricao || null };
}

// Emenda ativa com o mesmo número e tipo, se houver (para avisar em qual
// estabelecimento ela já está). excluirId ignora a própria emenda na edição.
async function buscarDuplicada(numero, tipo, excluirId = null) {
  const r = await query(
    `SELECT e.id, e.sequencial, u.nome AS unidade_nome
       FROM emendas_parlamentares e
       JOIN unidades u ON u.id = e.unidade_id
      WHERE e.ativo = true AND e.tipo = $1
        AND lower(btrim(e.numero_emenda)) = lower(btrim($2))
        AND ($3::int IS NULL OR e.id <> $3)
      LIMIT 1`,
    [tipo, numero, excluirId]
  );
  return r.rows[0] || null;
}

function mensagemDuplicada(dup, numero, tipo) {
  return `A emenda ${TIPOS[tipo].toLowerCase()} nº ${numero} já está cadastrada` +
    (dup ? ` (${codigo(dup.sequencial)}, ${dup.unidade_nome}).` : '.');
}

// Emendas ativas de uma unidade, com quantos contratos usam cada uma
async function listarPorUnidade(unidadeId) {
  const r = await query(
    `SELECT e.*, u.nome AS criado_por_nome,
            (SELECT COUNT(*)::int FROM contratos c WHERE c.emenda_id = e.id) AS total_contratos
       FROM emendas_parlamentares e
       LEFT JOIN usuarios u ON u.id = e.criado_por
      WHERE e.unidade_id = $1 AND e.ativo = true
      ORDER BY e.sequencial DESC`,
    [unidadeId]
  );
  return r.rows;
}

async function buscar(id, unidadeId) {
  const r = await query(
    'SELECT * FROM emendas_parlamentares WHERE id = $1 AND unidade_id = $2',
    [id, unidadeId]
  );
  return r.rows[0] || null;
}

async function criar(unidadeId, dados, usuarioId) {
  const v = validar(dados);
  const dup = await buscarDuplicada(v.numero_emenda, v.tipo);
  if (dup) throw new ErroEmenda(mensagemDuplicada(dup, v.numero_emenda, v.tipo));
  try {
    const r = await query(
      `INSERT INTO emendas_parlamentares (unidade_id, numero_emenda, descricao, parlamentar, tipo, criado_por)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
      [unidadeId, v.numero_emenda, v.descricao, v.parlamentar, v.tipo, usuarioId]
    );
    return r.rows[0];
  } catch (e) {
    // Cadastro simultâneo do mesmo número: o índice único segura
    if (e.code === '23505') throw new ErroEmenda(mensagemDuplicada(null, v.numero_emenda, v.tipo));
    throw e;
  }
}

async function atualizar(id, unidadeId, dados) {
  const v = validar(dados);
  const dup = await buscarDuplicada(v.numero_emenda, v.tipo, id);
  if (dup) throw new ErroEmenda(mensagemDuplicada(dup, v.numero_emenda, v.tipo));
  try {
    const r = await query(
      `UPDATE emendas_parlamentares
          SET numero_emenda = $1, descricao = $2, parlamentar = $3, tipo = $4, atualizado_em = NOW()
        WHERE id = $5 AND unidade_id = $6 AND ativo = true
        RETURNING *`,
      [v.numero_emenda, v.descricao, v.parlamentar, v.tipo, id, unidadeId]
    );
    return r.rows[0] || null;
  } catch (e) {
    if (e.code === '23505') throw new ErroEmenda(mensagemDuplicada(null, v.numero_emenda, v.tipo));
    throw e;
  }
}

// Exclusão lógica: a sequência nunca é reaproveitada e contratos que já
// apontam para a emenda continuam mostrando de onde veio o recurso.
async function desativar(id, unidadeId) {
  const r = await query(
    `UPDATE emendas_parlamentares SET ativo = false, atualizado_em = NOW()
      WHERE id = $1 AND unidade_id = $2 AND ativo = true
      RETURNING *`,
    [id, unidadeId]
  );
  return r.rows[0] || null;
}

// Para o campo "Emenda (fonte do recurso)" do contrato: ativas da unidade
// mais a já escolhida (mesmo se desativada depois), para não sumir na edição.
async function opcoesParaContrato(unidadeId, emendaAtualId = null) {
  const r = await query(
    `SELECT id, sequencial, numero_emenda, parlamentar, tipo, ativo
       FROM emendas_parlamentares
      WHERE unidade_id = $1 AND (ativo = true OR id = $2)
      ORDER BY sequencial DESC`,
    [unidadeId, emendaAtualId]
  );
  return r.rows;
}

// Garante que a emenda escolhida no contrato é da mesma unidade (e ativa, a
// menos que já fosse a do contrato). Devolve o id ou null.
async function validarParaContrato(emendaId, unidadeId, emendaAtualId = null) {
  if (emendaId === undefined || emendaId === null || emendaId === '') return null;
  const id = parseInt(emendaId, 10);
  if (!id) throw new ErroEmenda('Emenda inválida.');
  const r = await query(
    'SELECT id, ativo FROM emendas_parlamentares WHERE id = $1 AND unidade_id = $2',
    [id, unidadeId]
  );
  const e = r.rows[0];
  if (!e) throw new ErroEmenda('A emenda escolhida não pertence a este estabelecimento.');
  if (!e.ativo && String(id) !== String(emendaAtualId)) throw new ErroEmenda('A emenda escolhida foi excluída.');
  return id;
}

module.exports = {
  TIPOS,
  ErroEmenda,
  codigo,
  validar,
  listarPorUnidade,
  buscar,
  criar,
  atualizar,
  desativar,
  opcoesParaContrato,
  validarParaContrato
};
