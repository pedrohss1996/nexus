// Patrimônio: relatórios (item 7 da especificação)
//
// Cada relatório devolve a mesma estrutura de tabela, usada pela tela, pelo
// Excel e pelo PDF (utils/pdfTabela.js):
//   { titulo, subtitulo, colunas, linhas, totais, observacao }
// Filtros comuns: unidade, categoria, origem do recurso e período. O gestor
// de unidade vê só as suas unidades (escopo aplicado aqui, não na tela).

const { query } = require('../../config/database');
const regras = require('./regras');
const Inventarios = require('./inventarios');

const RELATORIOS = Object.freeze({
  bens_unidade: { titulo: 'Bens por unidade e setor', uso: 'Conferência pelos gestores e termo de responsabilidade', filtros: ['unidade', 'categoria', 'origem', 'periodo'] },
  bens_origem: { titulo: 'Bens por origem do recurso e instrumento', uso: 'Prestação de contas de cada termo, contrato ou emenda', filtros: ['unidade', 'categoria', 'origem', 'periodo'] },
  movimentacoes: { titulo: 'Movimentações no período', uso: 'Entradas, transferências e baixas, para auditoria', filtros: ['unidade', 'categoria', 'origem', 'periodo'] },
  depreciacao: { titulo: 'Depreciação mensal', uso: 'Lançamento contábil por conta e centro de custo', filtros: ['unidade', 'categoria', 'origem', 'competencia'] },
  balanco: { titulo: 'Resumo para o balanço', uso: 'Saldo inicial, entradas, baixas, depreciação e saldo final por conta contábil', filtros: ['unidade', 'categoria', 'origem', 'periodo'] },
  garantias: { titulo: 'Garantias a vencer', uso: 'Bens com garantia nos próximos 30, 60 ou 90 dias', filtros: ['unidade', 'categoria', 'origem', 'dias'] },
  inventario: { titulo: 'Resultado do inventário', uso: 'Conferidos, em local diferente, não localizados e sem registro', filtros: ['inventario'] },
});

const hojeISO = () => new Date().toISOString().slice(0, 10);

// Unidades que o usuário pode ver nos relatórios (null = todas)
function escopo(ctx) {
  return ctx.verTudo ? null : [...ctx.unidadesGestor];
}

// Período padrão: ano corrente
function periodo(f) {
  const ano = new Date().getFullYear();
  let de = null;
  let ate = null;
  try { de = regras.lerData(f.de, 'Data inicial'); } catch (_) { de = null; }
  try { ate = regras.lerData(f.ate, 'Data final'); } catch (_) { ate = null; }
  de = de || `${ano}-01-01`;
  ate = ate || `${ano}-12-31`;
  if (de > ate) [de, ate] = [ate, de];
  return { de, ate };
}

// WHERE sobre bens (alias b) com escopo e filtros comuns
function filtroBens(ctx, f, valores, { incluirInativos = false } = {}) {
  const where = ["b.situacao <> 'cancelado'"];
  const p = (v) => { valores.push(v); return `$${valores.length}`; };
  if (!incluirInativos) where.push("b.situacao <> 'baixado'");
  const esc = escopo(ctx);
  if (esc) where.push(`b.unidade_id = ANY(${p(esc)}::int[])`);
  const un = regras.inteiro(f.unidade_id);
  if (un) where.push(`b.unidade_id = ${p(un)}`);
  const cat = regras.inteiro(f.categoria_id);
  if (cat) where.push(`b.categoria_id = ${p(cat)}`);
  if (f.origem === 'parceria') where.push("b.origem_recurso <> 'proprio'");
  else if (f.origem && regras.ORIGENS[f.origem]) where.push(`b.origem_recurso = ${p(f.origem)}`);
  return where.join(' AND ');
}

async function nomesFiltros(f, extra = []) {
  const partes = [];
  const un = regras.inteiro(f.unidade_id);
  if (un) partes.push(`Unidade: ${((await query('SELECT nome FROM unidades WHERE id = $1', [un])).rows[0] || {}).nome || un}`);
  const cat = regras.inteiro(f.categoria_id);
  if (cat) partes.push(`Categoria: ${((await query('SELECT nome FROM patrimonio_categorias WHERE id = $1', [cat])).rows[0] || {}).nome || cat}`);
  if (f.origem === 'parceria') partes.push('Origem: todos os bens de parceria');
  else if (f.origem && regras.ORIGENS[f.origem]) partes.push(`Origem: ${regras.ORIGENS[f.origem]}`);
  return [...extra, ...partes].join(' · ') || 'Sem filtros';
}

const br = (iso) => (iso ? String(iso).slice(0, 10).split('-').reverse().join('/') : '');

const BEM_COLS = `b.id, b.plaqueta, b.descricao, b.situacao, b.estado_conservacao, b.origem_recurso, b.instrumento, b.orgao_concedente,
  b.valor_aquisicao, b.valor_residual, b.vida_util_meses, to_char(b.data_aquisicao, 'YYYY-MM-DD') AS data_aquisicao,
  to_char(b.baixado_em, 'YYYY-MM-DD') AS baixado_em, to_char(b.inalienavel_ate, 'YYYY-MM-DD') AS inalienavel_ate, b.inalienavel,
  b.unidade_id, u.nome AS unidade_nome, s.nome AS setor_nome, r.nome AS responsavel_nome, c.nome AS categoria_nome,
  b.conta_contabil_id, cb.codigo AS conta_codigo, cb.nome AS conta_nome, b.centro_custo_id, coalesce(cc.codigo || ' — ', '') || cc.nome AS centro_nome`;
const BEM_JOINS = `JOIN unidades u ON u.id = b.unidade_id
  JOIN patrimonio_setores s ON s.id = b.setor_id
  JOIN usuarios r ON r.id = b.responsavel_id
  JOIN patrimonio_categorias c ON c.id = b.categoria_id
  JOIN centros_custo cc ON cc.id = b.centro_custo_id
  LEFT JOIN contas_contabeis cb ON cb.id = b.conta_contabil_id`;

function liquidoEm(b, ref) {
  const limite = b.baixado_em && b.baixado_em < ref ? b.baixado_em : ref;
  return regras.depreciacao({ valor: b.valor_aquisicao, residual: b.valor_residual, vidaUtil: b.vida_util_meses, dataAquisicao: b.data_aquisicao }, limite);
}

// ── 1. Bens por unidade e setor ────────────────────────────────────────────
async function bensUnidade(ctx, f) {
  const valores = [];
  const where = filtroBens(ctx, f, valores);
  const { de, ate } = periodo(f);
  const usarPeriodo = !!(f.de || f.ate);
  const sqlPer = usarPeriodo ? ` AND b.data_aquisicao BETWEEN $${valores.push(de)} AND $${valores.push(ate)}` : '';
  const r = await query(`SELECT ${BEM_COLS} FROM patrimonio_bens b ${BEM_JOINS} WHERE ${where}${sqlPer} ORDER BY u.nome, s.nome, b.plaqueta`, valores);
  const ref = hojeISO();
  const linhas = [];
  let grupoAtual = null;
  let sub = null;
  const tot = { n: 0, v: 0, l: 0 };
  const fechar = () => { if (sub) linhas.push({ subtotal: [`Subtotal (${sub.n})`, '', '', '', '', '', sub.v, sub.l] }); };
  for (const b of r.rows) {
    const g = `${b.unidade_nome} › ${b.setor_nome}`;
    if (g !== grupoAtual) { fechar(); linhas.push({ grupo: g }); grupoAtual = g; sub = { n: 0, v: 0, l: 0 }; }
    const d = liquidoEm(b, ref);
    linhas.push([b.plaqueta, b.descricao, b.categoria_nome, b.responsavel_nome, regras.SITUACOES[b.situacao], regras.ESTADOS[b.estado_conservacao], Number(b.valor_aquisicao), d.liquido]);
    sub.n++; sub.v += Number(b.valor_aquisicao); sub.l += d.liquido;
    tot.n++; tot.v += Number(b.valor_aquisicao); tot.l += d.liquido;
  }
  fechar();
  return {
    titulo: RELATORIOS.bens_unidade.titulo,
    subtitulo: `Posição em ${br(ref)}`,
    filtros: await nomesFiltros(f, usarPeriodo ? [`Aquisição de ${br(de)} a ${br(ate)}`] : []),
    colunas: [
      { titulo: 'Plaqueta', peso: 1 }, { titulo: 'Descrição', peso: 3 }, { titulo: 'Categoria', peso: 1.5 }, { titulo: 'Responsável', peso: 1.6 },
      { titulo: 'Situação', peso: 1 }, { titulo: 'Estado', peso: 0.9 }, { titulo: 'Valor de aquisição', peso: 1.2, tipo: 'moeda' }, { titulo: 'Valor líquido', peso: 1.2, tipo: 'moeda' },
    ],
    linhas,
    totais: [`Total (${tot.n} bens)`, '', '', '', '', '', tot.v, tot.l],
  };
}

// ── 2. Bens por origem do recurso e instrumento ────────────────────────────
async function bensOrigem(ctx, f) {
  const valores = [];
  const where = filtroBens(ctx, f, valores, { incluirInativos: true });
  const { de, ate } = periodo(f);
  const usarPeriodo = !!(f.de || f.ate);
  const sqlPer = usarPeriodo ? ` AND b.data_aquisicao BETWEEN $${valores.push(de)} AND $${valores.push(ate)}` : '';
  const r = await query(
    `SELECT ${BEM_COLS} FROM patrimonio_bens b ${BEM_JOINS} WHERE ${where}${sqlPer}
      ORDER BY (b.origem_recurso = 'proprio'), b.origem_recurso, coalesce(b.instrumento, ''), b.plaqueta`, valores
  );
  const ref = hojeISO();
  const linhas = [];
  let g0 = null;
  let sub = null;
  const tot = { n: 0, v: 0, l: 0 };
  const fechar = () => { if (sub) linhas.push({ subtotal: [`Subtotal (${sub.n})`, '', '', '', '', '', sub.v, sub.l] }); };
  for (const b of r.rows) {
    const g = `${regras.ORIGENS[b.origem_recurso]}${b.instrumento ? ` › ${b.instrumento}` : ''}${b.orgao_concedente ? ` (${b.orgao_concedente})` : ''}`;
    if (g !== g0) { fechar(); linhas.push({ grupo: g }); g0 = g; sub = { n: 0, v: 0, l: 0 }; }
    const d = liquidoEm(b, ref);
    const liq = b.situacao === 'baixado' ? 0 : d.liquido;
    linhas.push([b.plaqueta, b.descricao, b.unidade_nome, b.data_aquisicao, regras.SITUACOES[b.situacao],
      b.inalienavel ? (b.inalienavel_ate ? br(b.inalienavel_ate) : 'Sim') : 'Não', Number(b.valor_aquisicao), liq]);
    sub.n++; sub.v += Number(b.valor_aquisicao); sub.l += liq;
    tot.n++; tot.v += Number(b.valor_aquisicao); tot.l += liq;
  }
  fechar();
  return {
    titulo: RELATORIOS.bens_origem.titulo,
    subtitulo: `Posição em ${br(ref)} · inclui bens baixados (valor líquido zero)`,
    filtros: await nomesFiltros(f, usarPeriodo ? [`Aquisição de ${br(de)} a ${br(ate)}`] : []),
    colunas: [
      { titulo: 'Plaqueta', peso: 1 }, { titulo: 'Descrição', peso: 3 }, { titulo: 'Unidade', peso: 1.6 }, { titulo: 'Aquisição', peso: 0.9, tipo: 'data' },
      { titulo: 'Situação', peso: 1 }, { titulo: 'Inalienável até', peso: 0.9 }, { titulo: 'Valor de aquisição', peso: 1.2, tipo: 'moeda' }, { titulo: 'Valor líquido', peso: 1.2, tipo: 'moeda' },
    ],
    linhas,
    totais: [`Total (${tot.n} bens)`, '', '', '', '', '', tot.v, tot.l],
  };
}

// ── 3. Movimentações no período ────────────────────────────────────────────
async function movimentacoes(ctx, f) {
  const { de, ate } = periodo(f);
  const valores = [];
  const whereBens = filtroBens(ctx, f, valores, { incluirInativos: true });
  const iDe = valores.push(de);
  const iAte = valores.push(ate);
  // Entradas: bens adquiridos no período
  const entradas = await query(
    `SELECT 'entrada' AS tipo, to_char(b.data_aquisicao, 'YYYY-MM-DD') AS data, NULL AS numero, b.plaqueta, b.descricao,
            u.nome AS origem, NULL AS destino, b.forma_entrada AS detalhe, 'concluida' AS status, b.valor_aquisicao AS valor
       FROM patrimonio_bens b JOIN unidades u ON u.id = b.unidade_id
      WHERE ${whereBens} AND b.data_aquisicao BETWEEN $${iDe} AND $${iAte}`,
    valores
  );
  // Movimentações (concluídas, recusadas ou reprovadas) no período, por bem.
  // Escopo: unidade de origem ou de destino.
  const v3 = [de, ate];
  const p3 = (v) => { v3.push(v); return `$${v3.length}`; };
  const w3 = [`coalesce(m.concluido_em, m.solicitado_em)::date BETWEEN $1 AND $2`, "b.situacao <> 'cancelado'", "m.status <> 'cancelada'"];
  const esc = escopo(ctx);
  if (esc) { const e = p3(esc); w3.push(`(m.unidade_origem_id = ANY(${e}::int[]) OR m.unidade_destino_id = ANY(${e}::int[]))`); }
  const un = regras.inteiro(f.unidade_id);
  if (un) { const x = p3(un); w3.push(`(m.unidade_origem_id = ${x} OR m.unidade_destino_id = ${x})`); }
  const cat = regras.inteiro(f.categoria_id);
  if (cat) w3.push(`b.categoria_id = ${p3(cat)}`);
  if (f.origem === 'parceria') w3.push("b.origem_recurso <> 'proprio'");
  else if (f.origem && regras.ORIGENS[f.origem]) w3.push(`b.origem_recurso = ${p3(f.origem)}`);
  if (regras.TIPOS_MOV[f.tipo]) w3.push(`m.tipo = ${p3(f.tipo)}`);
  const movsOk = await query(
    `SELECT m.tipo, to_char(coalesce(m.concluido_em, m.solicitado_em), 'YYYY-MM-DD') AS data, m.numero, b.plaqueta, b.descricao,
            uo.nome AS origem, ud.nome AS destino, coalesce(m.motivo_baixa, '') AS detalhe, m.status, b.valor_aquisicao AS valor
       FROM patrimonio_movimentacoes m
       JOIN patrimonio_movimentacao_itens i ON i.movimentacao_id = m.id
       JOIN patrimonio_bens b ON b.id = i.bem_id
       JOIN unidades uo ON uo.id = m.unidade_origem_id
       LEFT JOIN unidades ud ON ud.id = m.unidade_destino_id
      WHERE ${w3.join(' AND ')}`,
    v3
  );
  const todas = [...(f.tipo && f.tipo !== 'entrada' ? [] : entradas.rows), ...(f.tipo === 'entrada' ? [] : movsOk.rows)]
    .sort((a, b) => (a.data < b.data ? -1 : a.data > b.data ? 1 : String(a.plaqueta).localeCompare(String(b.plaqueta))));
  const rotulo = (t) => (t === 'entrada' ? 'Entrada' : regras.TIPOS_MOV[t]);
  const detalhe = (x) => (x.tipo === 'entrada' ? regras.FORMAS_ENTRADA[x.detalhe] || '' : x.tipo === 'baixa' ? regras.MOTIVOS_BAIXA[x.detalhe] || '' : '');
  const totPor = {};
  for (const x of todas) totPor[x.tipo] = (totPor[x.tipo] || 0) + 1;
  return {
    titulo: RELATORIOS.movimentacoes.titulo,
    subtitulo: `De ${br(de)} a ${br(ate)}`,
    filtros: await nomesFiltros(f, regras.TIPOS_MOV[f.tipo] ? [`Tipo: ${regras.TIPOS_MOV[f.tipo]}`] : f.tipo === 'entrada' ? ['Tipo: entradas'] : []),
    colunas: [
      { titulo: 'Data', peso: 0.8, tipo: 'data' }, { titulo: 'Tipo', peso: 1.5 }, { titulo: 'Número', peso: 1 }, { titulo: 'Plaqueta', peso: 1 },
      { titulo: 'Descrição', peso: 2.6 }, { titulo: 'Origem', peso: 1.5 }, { titulo: 'Destino', peso: 1.5 }, { titulo: 'Detalhe / situação', peso: 1.5 },
      { titulo: 'Valor do bem', peso: 1.1, tipo: 'moeda' },
    ],
    linhas: todas.map(x => [x.data, rotulo(x.tipo), x.numero || '', x.plaqueta, x.descricao, x.origem || '', x.destino || '',
      [detalhe(x), x.tipo !== 'entrada' && x.status !== 'concluida' ? regras.STATUS_MOV[x.status] : ''].filter(Boolean).join(' · '), Number(x.valor)]),
    totais: null,
    observacao: Object.entries(totPor).map(([t, n]) => `${rotulo(t)}: ${n}`).join(' · ') || null,
  };
}

// ── 4. Depreciação mensal ──────────────────────────────────────────────────
// Competência fechada: valores congelados. Aberta: prévia calculada agora.
async function depreciacaoMensal(ctx, f) {
  const comp = (() => { try { return regras.lerCompetencia(f.competencia); } catch (_) { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-01`; } })();
  const fech = (await query('SELECT f.*, u.nome AS fechado_por_nome FROM patrimonio_depreciacao_fechamentos f JOIN usuarios u ON u.id = f.fechado_por WHERE competencia = $1', [comp])).rows[0];
  const linhasBens = fech ? await linhasCongeladas(ctx, f, comp) : await linhasCalculadas(ctx, f, comp);
  const grupos = new Map();
  for (const x of linhasBens) {
    const k = `${x.unidade_nome}|${x.conta || 'Sem conta contábil'}|${x.centro_nome}`;
    if (!grupos.has(k)) grupos.set(k, { unidade: x.unidade_nome, conta: x.conta || 'Sem conta contábil', centro: x.centro_nome, n: 0, mes: 0, acum: 0, liq: 0, aq: 0 });
    const g = grupos.get(k);
    g.n++; g.mes += x.valor_mes; g.acum += x.acumulada; g.liq += x.liquido; g.aq += x.valor_aquisicao;
  }
  const lista = [...grupos.values()].sort((a, b) => a.unidade.localeCompare(b.unidade) || a.conta.localeCompare(b.conta) || a.centro.localeCompare(b.centro));
  const tot = lista.reduce((t, g) => ({ n: t.n + g.n, mes: t.mes + g.mes, acum: t.acum + g.acum, liq: t.liq + g.liq, aq: t.aq + g.aq }), { n: 0, mes: 0, acum: 0, liq: 0, aq: 0 });
  const [a, m] = comp.split('-');
  return {
    titulo: RELATORIOS.depreciacao.titulo,
    subtitulo: `Competência ${m}/${a} — ${fech ? `fechada em ${new Date(fech.fechado_em).toLocaleDateString('pt-BR')} por ${fech.fechado_por_nome}` : 'PRÉVIA (competência ainda não fechada)'}`,
    filtros: await nomesFiltros(f),
    colunas: [
      { titulo: 'Unidade', peso: 1.6 }, { titulo: 'Conta contábil', peso: 2.2 }, { titulo: 'Centro de custo', peso: 2 }, { titulo: 'Bens', peso: 0.6, tipo: 'numero' },
      { titulo: 'Valor de aquisição', peso: 1.2, tipo: 'moeda' }, { titulo: 'Depreciação do mês', peso: 1.2, tipo: 'moeda' }, { titulo: 'Depreciação acumulada', peso: 1.2, tipo: 'moeda' }, { titulo: 'Valor líquido', peso: 1.2, tipo: 'moeda' },
    ],
    linhas: lista.map(g => [g.unidade, g.conta, g.centro, g.n, g.aq, Math.round(g.mes * 100) / 100, Math.round(g.acum * 100) / 100, Math.round(g.liq * 100) / 100]),
    totais: ['Total', '', '', tot.n, tot.aq, Math.round(tot.mes * 100) / 100, Math.round(tot.acum * 100) / 100, Math.round(tot.liq * 100) / 100],
    observacao: 'Método linear, a partir do mês seguinte à aquisição; o valor líquido não fica abaixo do residual (ITG 2002 / NBC TG 27). Lançamento sugerido: D — Despesa de depreciação (centro de custo) · C — Depreciação acumulada (conta do bem).',
    competencia: comp,
    fechada: !!fech,
  };
}

// Bens que depreciam na competência (existiam e não estavam baixados antes dela)
async function bensDaCompetencia(ctx, f, comp, db = { query }) {
  const valores = [];
  const where = filtroBens(ctx, f, valores, { incluirInativos: true });
  const fim = regras.fimDaCompetencia(comp);
  const i1 = valores.push(fim);
  const i2 = valores.push(comp);
  const r = await db.query(
    `SELECT ${BEM_COLS}, b.categoria_id, b.origem_recurso
       FROM patrimonio_bens b ${BEM_JOINS}
      WHERE ${where} AND b.data_aquisicao <= $${i1} AND (b.baixado_em IS NULL OR b.baixado_em >= $${i2})`,
    valores
  );
  return r.rows;
}

async function linhasCalculadas(ctx, f, comp) {
  const bens = await bensDaCompetencia(ctx, f, comp);
  return bens.map(b => {
    const d = regras.depreciacaoDoMes(b, comp);
    return { ...b, conta: b.conta_codigo ? `${b.conta_codigo} — ${b.conta_nome}` : null, valor_mes: d.valorMes, acumulada: d.acumulada, liquido: d.liquido, valor_aquisicao: Number(b.valor_aquisicao) };
  }).filter(x => x.valor_mes > 0 || x.acumulada > 0);
}

async function linhasCongeladas(ctx, f, comp) {
  const valores = [comp];
  const p = (v) => { valores.push(v); return `$${valores.length}`; };
  const w = ['d.competencia = $1'];
  const esc = escopo(ctx);
  if (esc) w.push(`d.unidade_id = ANY(${p(esc)}::int[])`);
  const un = regras.inteiro(f.unidade_id);
  if (un) w.push(`d.unidade_id = ${p(un)}`);
  const cat = regras.inteiro(f.categoria_id);
  if (cat) w.push(`d.categoria_id = ${p(cat)}`);
  if (f.origem === 'parceria') w.push("d.origem_recurso <> 'proprio'");
  else if (f.origem && regras.ORIGENS[f.origem]) w.push(`d.origem_recurso = ${p(f.origem)}`);
  const r = await query(
    `SELECT d.*, u.nome AS unidade_nome, cb.codigo || ' — ' || cb.nome AS conta, coalesce(cc.codigo || ' — ', '') || cc.nome AS centro_nome
       FROM patrimonio_depreciacao_mensal d
       JOIN unidades u ON u.id = d.unidade_id
       JOIN centros_custo cc ON cc.id = d.centro_custo_id
       LEFT JOIN contas_contabeis cb ON cb.id = d.conta_contabil_id
      WHERE ${w.join(' AND ')}`,
    valores
  );
  return r.rows.map(x => ({ ...x, valor_mes: Number(x.valor_mes), acumulada: Number(x.acumulada), liquido: Number(x.liquido), valor_aquisicao: Number(x.valor_aquisicao) }));
}

// Fecha a competência: congela a depreciação de cada bem (todas as unidades)
async function fecharCompetencia(db, ator, competencia) {
  const comp = regras.lerCompetencia(competencia);
  const fim = regras.fimDaCompetencia(comp);
  if (fim > hojeISO()) throw new regras.ErroPatrimonio('Só é possível fechar um mês que já terminou.');
  const ja = (await db.query('SELECT 1 FROM patrimonio_depreciacao_fechamentos WHERE competencia = $1', [comp])).rows[0];
  if (ja) throw new regras.ErroPatrimonio('Esta competência já está fechada.');
  const tudo = { verTudo: true, unidadesGestor: new Set() };
  const bens = await bensDaCompetencia(tudo, {}, comp, db);
  let total = 0;
  const linhas = [];
  for (const b of bens) {
    const d = regras.depreciacaoDoMes(b, comp);
    if (d.valorMes <= 0 && d.acumulada <= 0) continue;
    linhas.push([b, d]);
    total += d.valorMes;
  }
  await db.query('INSERT INTO patrimonio_depreciacao_fechamentos (competencia, total, bens, fechado_por) VALUES ($1, $2, $3, $4)', [comp, Math.round(total * 100) / 100, linhas.length, ator.usuarioId]);
  for (const [b, d] of linhas) {
    await db.query(
      `INSERT INTO patrimonio_depreciacao_mensal (competencia, bem_id, unidade_id, categoria_id, conta_contabil_id, centro_custo_id, origem_recurso, valor_aquisicao, valor_mes, acumulada, liquido)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
      [comp, b.id, b.unidade_id, b.categoria_id, b.conta_contabil_id, b.centro_custo_id, b.origem_recurso, b.valor_aquisicao, d.valorMes, d.acumulada, d.liquido]
    );
  }
  const Bens = require('./bens');
  await Bens.registrarLog(db, { acao: 'depreciacao_fechada', descricao: `Competência ${comp.slice(5, 7)}/${comp.slice(0, 4)} fechada: ${linhas.length} bens, ${total.toFixed(2)}`, dados: { competencia: comp, total, bens: linhas.length }, usuarioId: ator.usuarioId, ip: ator.ip });
  return { competencia: comp, total, bens: linhas.length };
}

// Reabre só a última competência fechada (correção), com registro no log
async function reabrirCompetencia(db, ator, competencia, motivo) {
  const comp = regras.lerCompetencia(competencia);
  const ultima = (await db.query('SELECT max(competencia) AS c FROM patrimonio_depreciacao_fechamentos')).rows[0].c;
  const ultimaIso = ultima ? (ultima instanceof Date ? `${ultima.getFullYear()}-${String(ultima.getMonth() + 1).padStart(2, '0')}-01` : String(ultima).slice(0, 10)) : null;
  if (ultimaIso !== comp) throw new regras.ErroPatrimonio('Só a última competência fechada pode ser reaberta.');
  const m = regras.texto(motivo, 1000);
  if (!m || m.length < 10) throw new regras.ErroPatrimonio('Explique o motivo da reabertura (pelo menos 10 caracteres).');
  await db.query('DELETE FROM patrimonio_depreciacao_fechamentos WHERE competencia = $1', [comp]);
  const Bens = require('./bens');
  await Bens.registrarLog(db, { acao: 'depreciacao_reaberta', descricao: `Competência ${comp.slice(5, 7)}/${comp.slice(0, 4)} reaberta: ${m}`, dados: { competencia: comp }, usuarioId: ator.usuarioId, ip: ator.ip });
  return comp;
}

async function fechamentos(limite = 24) {
  const r = await query(
    `SELECT f.*, to_char(f.competencia, 'YYYY-MM') AS comp, u.nome AS fechado_por_nome
       FROM patrimonio_depreciacao_fechamentos f JOIN usuarios u ON u.id = f.fechado_por
      ORDER BY f.competencia DESC LIMIT $1`, [limite]
  );
  return r.rows;
}

// ── 5. Resumo para o balanço ───────────────────────────────────────────────
async function balanco(ctx, f) {
  const { de, ate } = periodo(f);
  const valores = [];
  const where = filtroBens(ctx, f, valores, { incluirInativos: true });
  const i = valores.push(ate);
  const r = await query(`SELECT ${BEM_COLS} FROM patrimonio_bens b ${BEM_JOINS} WHERE ${where} AND b.data_aquisicao <= $${i}`, valores);
  const vespera = new Date(Date.UTC(+de.slice(0, 4), +de.slice(5, 7) - 1, +de.slice(8, 10) - 1)).toISOString().slice(0, 10);
  const grupos = new Map();
  for (const b of r.rows) {
    const k = `${b.unidade_nome}|${b.conta_codigo ? `${b.conta_codigo} — ${b.conta_nome}` : 'Sem conta contábil'}`;
    if (!grupos.has(k)) grupos.set(k, { unidade: b.unidade_nome, conta: k.split('|')[1], ini: 0, ent: 0, bx: 0, depIni: 0, depPer: 0, depBx: 0 });
    const g = grupos.get(k);
    const v = Number(b.valor_aquisicao);
    const baixadoAntes = b.baixado_em && b.baixado_em < de;
    const baixadoNoPeriodo = b.baixado_em && b.baixado_em >= de && b.baixado_em <= ate;
    const existiaNoInicio = b.data_aquisicao < de && !baixadoAntes;
    if (baixadoAntes) continue;
    if (existiaNoInicio) { g.ini += v; g.depIni += liquidoEm(b, vespera).acumulada; }
    if (b.data_aquisicao >= de) g.ent += v;
    const depFim = liquidoEm(b, ate).acumulada;
    const depInicio = existiaNoInicio ? liquidoEm(b, vespera).acumulada : 0;
    g.depPer += depFim - depInicio;
    if (baixadoNoPeriodo) { g.bx += v; g.depBx += depFim; }
  }
  const lista = [...grupos.values()].sort((a, b) => a.unidade.localeCompare(b.unidade) || a.conta.localeCompare(b.conta));
  const linha = (g) => {
    const finalBruto = g.ini + g.ent - g.bx;
    const depFinal = g.depIni + g.depPer - g.depBx;
    return [g.unidade, g.conta, g.ini, g.ent, g.bx, finalBruto, g.depIni, g.depPer, g.depBx, depFinal, finalBruto - depFinal].map(x => (typeof x === 'number' ? Math.round(x * 100) / 100 : x));
  };
  const linhas = lista.map(linha);
  const soma = (i) => Math.round(linhas.reduce((s, l) => s + l[i], 0) * 100) / 100;
  return {
    titulo: RELATORIOS.balanco.titulo,
    subtitulo: `De ${br(de)} a ${br(ate)}`,
    filtros: await nomesFiltros(f),
    colunas: [
      { titulo: 'Unidade', peso: 1.4 }, { titulo: 'Conta contábil', peso: 2 }, { titulo: 'Saldo inicial', peso: 1.1, tipo: 'moeda' }, { titulo: 'Entradas', peso: 1.1, tipo: 'moeda' },
      { titulo: 'Baixas', peso: 1.1, tipo: 'moeda' }, { titulo: 'Saldo final (custo)', peso: 1.1, tipo: 'moeda' }, { titulo: 'Depr. acumulada inicial', peso: 1.1, tipo: 'moeda' },
      { titulo: 'Depreciação do período', peso: 1.1, tipo: 'moeda' }, { titulo: 'Depr. das baixas', peso: 1.1, tipo: 'moeda' }, { titulo: 'Depr. acumulada final', peso: 1.1, tipo: 'moeda' },
      { titulo: 'Saldo líquido final', peso: 1.2, tipo: 'moeda' },
    ],
    linhas,
    totais: linhas.length ? ['Total', '', ...[2, 3, 4, 5, 6, 7, 8, 9, 10].map(soma)] : null,
    observacao: 'Custo: valor de aquisição. Saldo final = inicial + entradas − baixas. Depreciação calculada pelo método linear com os parâmetros atuais de cada bem; para o mês já fechado, confira com o relatório de depreciação mensal.',
  };
}

// ── 6. Garantias a vencer ──────────────────────────────────────────────────
async function garantias(ctx, f) {
  const dias = [30, 60, 90].includes(parseInt(f.dias, 10)) ? parseInt(f.dias, 10) : 30;
  const valores = [];
  const where = filtroBens(ctx, f, valores);
  const i = valores.push(dias);
  const r = await query(
    `SELECT b.plaqueta, b.descricao, u.nome AS unidade_nome, s.nome AS setor_nome,
            coalesce(nullif(fo.nome_fantasia, ''), nullif(fo.razao_social, ''), fo.nome) AS fornecedor,
            to_char(b.garantia_ate, 'YYYY-MM-DD') AS garantia, (b.garantia_ate - CURRENT_DATE) AS restam, b.valor_aquisicao
       FROM patrimonio_bens b JOIN unidades u ON u.id = b.unidade_id JOIN patrimonio_setores s ON s.id = b.setor_id
       LEFT JOIN fornecedores fo ON fo.id = b.fornecedor_id
      WHERE ${where} AND b.garantia_ate BETWEEN CURRENT_DATE AND CURRENT_DATE + $${i}::int
      ORDER BY b.garantia_ate, b.plaqueta`,
    valores
  );
  return {
    titulo: RELATORIOS.garantias.titulo,
    subtitulo: `Próximos ${dias} dias`,
    filtros: await nomesFiltros(f),
    colunas: [
      { titulo: 'Plaqueta', peso: 1 }, { titulo: 'Descrição', peso: 3 }, { titulo: 'Unidade', peso: 1.6 }, { titulo: 'Setor', peso: 1.4 },
      { titulo: 'Fornecedor', peso: 2 }, { titulo: 'Garantia até', peso: 1, tipo: 'data' }, { titulo: 'Dias restantes', peso: 0.8, tipo: 'numero' }, { titulo: 'Valor', peso: 1.1, tipo: 'moeda' },
    ],
    linhas: r.rows.map(x => [x.plaqueta, x.descricao, x.unidade_nome, x.setor_nome, x.fornecedor || '', x.garantia, x.restam, Number(x.valor_aquisicao)]),
    totais: null,
    observacao: `${r.rows.length} bem(ns) com garantia vencendo.`,
  };
}

// ── 7. Resultado do inventário ─────────────────────────────────────────────
async function inventario(ctx, f) {
  const id = regras.inteiro(f.inventario_id);
  const db = { query };
  const inv = id ? await Inventarios.buscar(db, id) : null;
  if (!inv || !(await Inventarios.podeVer(db, ctx, inv))) {
    return { titulo: RELATORIOS.inventario.titulo, subtitulo: 'Escolha o inventário', filtros: '', colunas: [{ titulo: 'Resultado' }], linhas: [], totais: null };
  }
  const itens = await Inventarios.itens(db, inv.id);
  const ach = await Inventarios.achados(db, inv.id);
  const resultado = (x) => {
    if (!x.conferido_em) {
      if (['manutencao', 'cedido'].includes(x.situacao_esperada)) return `Fora da unidade (${regras.SITUACOES[x.situacao_esperada]})`;
      return inv.status === 'aberto' ? 'Pendente' : 'Não localizado';
    }
    const dif = [];
    if (x.setor_encontrado_id !== x.setor_esperado_id) dif.push(`em outro setor (${x.setor_encontrado_nome})`);
    if (x.estado_encontrado && x.estado_encontrado !== x.estado_esperado) dif.push(`estado ${regras.ESTADOS[x.estado_encontrado]}`);
    return dif.length ? `Conferido — ${dif.join(', ')}` : 'Conferido';
  };
  const linhas = [];
  let g0 = null;
  for (const x of itens) {
    if (x.setor_esperado_nome !== g0) { linhas.push({ grupo: x.setor_esperado_nome }); g0 = x.setor_esperado_nome; }
    linhas.push([x.plaqueta, x.descricao, x.responsavel_esperado_nome, regras.ESTADOS[x.estado_esperado], resultado(x), x.conferido_em ? new Date(x.conferido_em).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' }) : '', x.conferido_por_nome || '']);
  }
  if (ach.length) {
    linhas.push({ grupo: 'Achados (bens sem registro ou de outra unidade)' });
    for (const a of ach) {
      linhas.push([a.plaqueta || '—', a.descricao, '', '', a.tipo === 'outra_unidade' ? `De outra unidade (${a.unidade_do_bem})` : `Sem registro${a.plaqueta_cadastrada ? ` — cadastrado como ${a.plaqueta_cadastrada}` : ''}`, new Date(a.registrado_em).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' }), a.registrado_por_nome]);
    }
  }
  const conferidos = itens.filter(x => x.conferido_em).length;
  return {
    titulo: `${RELATORIOS.inventario.titulo} ${inv.numero}`,
    subtitulo: `${inv.unidade_nome} · referência ${br(inv.data_referencia_iso)} · ${inv.status === 'aberto' ? 'em andamento' : inv.status}`,
    filtros: `${conferidos} de ${itens.length} bens conferidos · ${ach.length} achados`,
    colunas: [
      { titulo: 'Plaqueta', peso: 1 }, { titulo: 'Descrição', peso: 3 }, { titulo: 'Responsável', peso: 1.6 }, { titulo: 'Estado cadastrado', peso: 1 },
      { titulo: 'Resultado', peso: 2.4 }, { titulo: 'Conferido em', peso: 1.3 }, { titulo: 'Por', peso: 1.4 },
    ],
    linhas,
    totais: null,
  };
}

const GERADORES = { bens_unidade: bensUnidade, bens_origem: bensOrigem, movimentacoes, depreciacao: depreciacaoMensal, balanco, garantias, inventario };

async function gerar(tipo, ctx, filtros) {
  const fn = GERADORES[tipo];
  if (!fn) return null;
  const rel = await fn(ctx, filtros || {});
  rel.tipo = tipo;
  return rel;
}

module.exports = { RELATORIOS, gerar, fecharCompetencia, reabrirCompetencia, fechamentos, periodo, escopo };
