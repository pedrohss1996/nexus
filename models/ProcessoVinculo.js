// Model: vínculos de processo com unidades e sub-unidades (emendas)
// O processo tem uma unidade de origem (processos.unidade_id). Os vínculos
// ligam o processo a outras unidades e/ou a emendas parlamentares; as unidades
// vinculadas passam a ver o processo. Ver migration 031.

const { query } = require('../config/database');
const Emenda = require('./Emenda');

// Vínculos de um processo, com nomes para exibir
async function listar(processoId) {
  const r = await query(
    `SELECT v.unidade_id, v.emenda_id, u.nome AS unidade_nome,
            e.sequencial AS emenda_sequencial, e.parlamentar AS emenda_parlamentar, e.ativo AS emenda_ativa
       FROM processo_vinculos v
       JOIN unidades u ON u.id = v.unidade_id
       LEFT JOIN emendas_parlamentares e ON e.id = v.emenda_id
      WHERE v.processo_id = $1
      ORDER BY u.nome, e.sequencial NULLS FIRST`,
    [processoId]
  );
  return r.rows.map(v => ({ ...v, emenda_codigo: v.emenda_id ? Emenda.codigo(v.emenda_sequencial) : null }));
}

// Chaves "u:<id>" / "e:<id>" dos vínculos, para marcar o formulário
function chaves(vinculos) {
  return vinculos.map(v => (v.emenda_id ? 'e:' + v.emenda_id : 'u:' + v.unidade_id));
}

// Substitui os vínculos do processo pelos informados, dentro da transação `c`.
// - o vínculo com a própria unidade de origem (sem emenda) é redundante e é ignorado;
// - vínculos com unidades que o usuário não enxerga (permitidas != null) são
//   preservados: ele não pode removê-los porque nem os vê no formulário.
async function substituir(c, processoId, vinculos, { unidadeOrigem, permitidas, usuarioId }) {
  const validos = vinculos.filter(v => !(v.unidade_id === unidadeOrigem && !v.emenda_id));
  if (permitidas) {
    await c.query('DELETE FROM processo_vinculos WHERE processo_id = $1 AND unidade_id = ANY($2::int[])', [processoId, permitidas]);
  } else {
    await c.query('DELETE FROM processo_vinculos WHERE processo_id = $1', [processoId]);
  }
  for (const v of validos) {
    await c.query(
      `INSERT INTO processo_vinculos (processo_id, unidade_id, emenda_id, criado_por)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (processo_id, unidade_id, COALESCE(emenda_id, 0)) DO NOTHING`,
      [processoId, v.unidade_id, v.emenda_id, usuarioId]
    );
  }
  return validos.length;
}

// Processos vinculados a uma emenda (página da emenda)
async function processosDaEmenda(emendaId) {
  const r = await query(
    `SELECT p.id, p.numero_processo, p.titulo, p.status, p.criado_em, u.nome AS unidade_origem
       FROM processo_vinculos v
       JOIN processos p ON p.id = v.processo_id AND p.ativo = true
       JOIN unidades u ON u.id = p.unidade_id
      WHERE v.emenda_id = $1
      ORDER BY p.criado_em DESC`,
    [emendaId]
  );
  return r.rows;
}

module.exports = { listar, chaves, substituir, processosDaEmenda };
