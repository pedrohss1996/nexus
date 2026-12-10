// Service: escopo por unidade e sub-unidade (emenda parlamentar)
// Descrição: opções e filtros "Unidade / Emenda" usados nas listagens
// (centros de custo, contratos) e nos vínculos de processo.
//
// A unidade continua sendo a fronteira de acesso: uma emenda só é aceita se a
// unidade dela estiver entre as permitidas ao usuário.

const { query } = require('../config/database');
const Emenda = require('../models/Emenda');

// Valor do filtro de emenda que significa "só itens da própria unidade"
const SEM_EMENDA = 'nenhuma';

function inteiro(v) {
  const n = parseInt(v, 10);
  return Number.isNaN(n) || n <= 0 ? null : n;
}

// Unidades ativas ao alcance do usuário (permitidas = null => todas), cada uma
// com as emendas ativas: [{ id, nome, emendas: [{ id, sequencial, codigo, ... }] }]
async function unidadesComEmendas(permitidas) {
  const r = permitidas
    ? await query('SELECT id, nome FROM unidades WHERE ativo = true AND id = ANY($1::int[]) ORDER BY nome', [permitidas])
    : await query('SELECT id, nome FROM unidades WHERE ativo = true ORDER BY nome');
  const mapa = await Emenda.porUnidadeParaSeletor(r.rows.map(u => u.id));
  return r.rows.map(u => ({
    ...u,
    emendas: (mapa[u.id] || []).map(e => ({ ...e, codigo: Emenda.codigo(e.sequencial) }))
  }));
}

// Lê ?unidade_id=&emenda= da listagem. A unidade só vale se for permitida;
// a emenda, se pertencer a uma unidade permitida (e à unidade escolhida, se
// houver). Devolve { unidadeId, emenda } com emenda = null | 'nenhuma' | id.
async function lerFiltro(q, permitidas) {
  let unidadeId = inteiro(q.unidade_id);
  if (unidadeId && permitidas && !permitidas.includes(unidadeId)) unidadeId = null;

  let emenda = null;
  if (q.emenda === SEM_EMENDA) {
    emenda = SEM_EMENDA;
  } else if (inteiro(q.emenda)) {
    const r = await query('SELECT id, unidade_id FROM emendas_parlamentares WHERE id = $1 AND ativo = true', [inteiro(q.emenda)]);
    const e = r.rows[0];
    const permitida = e && (!permitidas || permitidas.includes(e.unidade_id));
    if (permitida && (!unidadeId || unidadeId === e.unidade_id)) {
      emenda = e.id;
      unidadeId = e.unidade_id;
    }
  }
  return { unidadeId, emenda };
}

// Trecho SQL do filtro de emenda sobre a coluna dada.
// Ex.: sqlEmenda('cc.emenda_id', filtro.emenda, 3) -> { sql: ' AND cc.emenda_id = $3', valores: [12] }
function sqlEmenda(coluna, emenda, n) {
  if (emenda === SEM_EMENDA) return { sql: ` AND ${coluna} IS NULL`, valores: [] };
  if (emenda) return { sql: ` AND ${coluna} = $${n}`, valores: [emenda] };
  return { sql: '', valores: [] };
}

// Vínculos marcados no formulário de processo: valores "u:<unidade>" e
// "e:<emenda>". Devolve [{ unidade_id, emenda_id }] só com o que o usuário
// pode vincular; o resto é ignorado.
async function lerVinculos(bruto, permitidas) {
  const lista = (Array.isArray(bruto) ? bruto : (bruto ? [bruto] : [])).map(String);
  const unidades = new Set();
  const emendas = new Set();
  for (const v of lista) {
    const [tipo, id] = v.split(':');
    const n = inteiro(id);
    if (!n) continue;
    if (tipo === 'u') unidades.add(n);
    if (tipo === 'e') emendas.add(n);
  }
  const vinculos = [];
  if (unidades.size) {
    const r = await query('SELECT id FROM unidades WHERE ativo = true AND id = ANY($1::int[])', [[...unidades]]);
    for (const u of r.rows) {
      if (!permitidas || permitidas.includes(u.id)) vinculos.push({ unidade_id: u.id, emenda_id: null });
    }
  }
  if (emendas.size) {
    const r = await query('SELECT id, unidade_id FROM emendas_parlamentares WHERE ativo = true AND id = ANY($1::int[])', [[...emendas]]);
    for (const e of r.rows) {
      if (!permitidas || permitidas.includes(e.unidade_id)) vinculos.push({ unidade_id: e.unidade_id, emenda_id: e.id });
    }
  }
  return vinculos;
}

// Filtros de uma listagem com a sub-unidade do seletor do topo como padrão:
// sem ?unidade_id nem ?emenda na URL, valem a unidade e a emenda escolhidas.
// Qualquer um dos dois na URL (mesmo vazio) é escolha explícita e prevalece.
function consultaComContexto(req) {
  const q = req.query || {};
  const temFiltro = Object.prototype.hasOwnProperty.call(q, 'unidade_id') ||
                    Object.prototype.hasOwnProperty.call(q, 'emenda');
  if (temFiltro || !req.emendaSelecionada) return q;
  return { ...q, unidade_id: String(req.emendaSelecionada.unidade_id), emenda: String(req.emendaSelecionada.id) };
}

module.exports = { SEM_EMENDA, unidadesComEmendas, lerFiltro, sqlEmenda, lerVinculos, consultaComContexto };
