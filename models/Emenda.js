// Model: Emenda parlamentar
// Emendas vinculadas a um estabelecimento (unidade). Cada uma tem um número de
// sequência único no sistema (coluna `sequencial`, exibido como EMD-000001).

const { query } = require('../config/database');

const TIPOS = {
  municipal: 'Municipal',
  estadual: 'Estadual',
  federal: 'Federal'
};

const SITUACOES = {
  indicada: 'Indicada',
  empenhada: 'Empenhada',
  paga: 'Paga',
  em_execucao: 'Em execução',
  executada: 'Executada',
  cancelada: 'Cancelada'
};

class ErroEmenda extends Error {}

// Valor em reais vindo do formulário: aceita '1.234,56', '1234,56' e '1234.56'
function lerValor(bruto) {
  const t = String(bruto == null ? '' : bruto).trim().replace(/^R\$\s*/i, '');
  if (!t) return null;
  const normal = t.includes(',') ? t.replace(/\./g, '').replace(',', '.') : t;
  if (!/^\d+(\.\d{1,2})?$/.test(normal)) throw new ErroEmenda('Valor inválido. Use, por exemplo, 150.000,00.');
  return normal;
}

function lerData(bruto, rotulo) {
  const t = String(bruto || '').trim();
  if (!t) return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(t) || isNaN(new Date(t + 'T00:00:00').getTime())) throw new ErroEmenda(rotulo + ' inválida.');
  return t;
}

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

  const valor = lerValor(dados.valor);
  const anoTxt = String(dados.ano || '').trim();
  let ano = null;
  if (anoTxt) {
    ano = parseInt(anoTxt, 10);
    if (!/^\d{4}$/.test(anoTxt) || ano < 1990 || ano > 2100) throw new ErroEmenda('Ano inválido.');
  }
  const vigencia_inicio = lerData(dados.vigencia_inicio, 'Data de início da vigência');
  const vigencia_fim = lerData(dados.vigencia_fim, 'Data de fim da vigência');
  if (vigencia_inicio && vigencia_fim && vigencia_fim < vigencia_inicio) {
    throw new ErroEmenda('O fim da vigência não pode ser antes do início.');
  }
  const situacao = String(dados.situacao || 'indicada').trim().toLowerCase();
  if (!SITUACOES[situacao]) throw new ErroEmenda('Situação inválida.');

  return { numero_emenda: numero, parlamentar, tipo, descricao: descricao || null,
    valor, ano, vigencia_inicio, vigencia_fim, situacao };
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

// Emendas ativas das unidades dadas, agrupadas por unidade: alimenta o menu
// lateral do seletor de unidade no topo. Uma consulta só por requisição.
async function porUnidadeParaSeletor(unidadeIds) {
  const mapa = {};
  if (!unidadeIds || unidadeIds.length === 0) return mapa;
  const r = await query(
    `SELECT id, unidade_id, sequencial, numero_emenda, parlamentar
       FROM emendas_parlamentares
      WHERE ativo = true AND unidade_id = ANY($1::int[])
      ORDER BY unidade_id, sequencial`, [unidadeIds]);
  for (const e of r.rows) (mapa[e.unidade_id] = mapa[e.unidade_id] || []).push(e);
  return mapa;
}

// Emendas ativas de uma unidade, com quantos contratos usam cada uma
async function listarPorUnidade(unidadeId) {
  const r = await query(
    `SELECT e.*, u.nome AS criado_por_nome,
            (SELECT COUNT(*)::int FROM contratos c WHERE c.emenda_id = e.id) AS total_contratos,
            (SELECT COALESCE(SUM(cc.valor_total), 0) FROM centros_custo cc WHERE cc.emenda_id = e.id AND cc.ativo) AS total_centros_custo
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
      `INSERT INTO emendas_parlamentares
         (unidade_id, numero_emenda, descricao, parlamentar, tipo, valor, ano, vigencia_inicio, vigencia_fim, situacao, criado_por)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING *`,
      [unidadeId, v.numero_emenda, v.descricao, v.parlamentar, v.tipo, v.valor, v.ano, v.vigencia_inicio, v.vigencia_fim, v.situacao, usuarioId]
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
          SET numero_emenda = $1, descricao = $2, parlamentar = $3, tipo = $4,
              valor = $7, ano = $8, vigencia_inicio = $9, vigencia_fim = $10, situacao = $11,
              atualizado_em = NOW()
        WHERE id = $5 AND unidade_id = $6 AND ativo = true
        RETURNING *`,
      [v.numero_emenda, v.descricao, v.parlamentar, v.tipo, id, unidadeId, v.valor, v.ano, v.vigencia_inicio, v.vigencia_fim, v.situacao]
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

// Contratos que usam a emenda como fonte do recurso
async function contratosDaEmenda(id) {
  const r = await query(
    `SELECT id, codigo, nome, status, valor_total, data_inicio, data_termino
       FROM contratos WHERE emenda_id = $1 ORDER BY codigo`,
    [id]
  );
  return r.rows;
}

module.exports = {
  TIPOS,
  SITUACOES,
  lerValor,
  contratosDaEmenda,
  ErroEmenda,
  codigo,
  validar,
  listarPorUnidade,
  porUnidadeParaSeletor,
  buscar,
  criar,
  atualizar,
  desativar,
  opcoesParaContrato,
  validarParaContrato
};
