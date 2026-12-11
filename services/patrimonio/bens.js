// Patrimônio: acesso a dados dos bens
//
// Consultas e gravações do módulo. As regras puras (validação, depreciação,
// permissões) ficam em ./regras.js; aqui ficam as conferências que dependem do
// banco (cada referência existe e pertence à unidade do bem) e o histórico,
// gravado na mesma transação de cada alteração.

const { query, transaction } = require('../../config/database');
const regras = require('./regras');

const { ErroPatrimonio } = regras;

// ── Configuração ───────────────────────────────────────────────────────────
async function prefixoPlaqueta(db = { query }) {
  const r = await db.query("SELECT valor FROM patrimonio_config WHERE chave = 'plaqueta_prefixo'");
  return (r.rows[0] && r.rows[0].valor) || 'SNG';
}

async function definirPrefixo(valor, usuarioId) {
  const p = regras.validarPrefixo(valor);
  await query(
    `INSERT INTO patrimonio_config (chave, valor, atualizado_por) VALUES ('plaqueta_prefixo', $1, $2)
     ON CONFLICT (chave) DO UPDATE SET valor = EXCLUDED.valor, atualizado_por = EXCLUDED.atualizado_por, atualizado_em = NOW()`,
    [p, usuarioId]
  );
  return p;
}

// ── Cadastros auxiliares ───────────────────────────────────────────────────
async function categorias({ incluirInativas = false } = {}) {
  const r = await query(
    `SELECT c.*, (SELECT COUNT(*)::int FROM patrimonio_bens b WHERE b.categoria_id = c.id) AS total_bens
       FROM patrimonio_categorias c
      ${incluirInativas ? '' : 'WHERE c.ativo = true'}
      ORDER BY c.ativo DESC, c.nome`
  );
  return r.rows;
}

async function setores(unidadeId, { incluirInativos = false } = {}) {
  const r = await query(
    `SELECT s.id, s.nome, s.ativo, s.unidade_id,
            (SELECT COUNT(*)::int FROM patrimonio_bens b WHERE b.setor_id = s.id AND b.situacao NOT IN ('baixado','cancelado')) AS total_bens
       FROM patrimonio_setores s
      WHERE s.unidade_id = $1 ${incluirInativos ? '' : 'AND s.ativo = true'}
      ORDER BY s.ativo DESC, s.nome`,
    [unidadeId]
  );
  return r.rows;
}

// Usuários ativos com acesso à unidade (grupo ativo da unidade, grupo de uma
// unidade de acesso total ou perfil admin)
async function responsaveis(unidadeId) {
  const r = await query(
    `SELECT u.id, u.nome, u.login, u.cargo
       FROM usuarios u
      WHERE u.ativo = true
        AND (u.perfil = 'admin'
             OR EXISTS (SELECT 1 FROM usuarios_grupos ug
                          JOIN grupos g ON g.id = ug.grupo_id AND g.ativo = true
                          JOIN unidades un ON un.id = ug.unidade_id AND un.ativo = true
                         WHERE ug.usuario_id = u.id AND (ug.unidade_id = $1 OR un.acesso_total)))
      ORDER BY u.nome`,
    [unidadeId]
  );
  return r.rows;
}

// Opções que dependem da unidade (o formulário recarrega ao trocar a unidade)
async function opcoesUnidade(unidadeId) {
  const id = regras.inteiro(unidadeId);
  if (!id) return { setores: [], centros: [], contas: [], responsaveis: [], contratos: [], emendas: [] };
  const [s, cc, contas, resp, contratos, emendas] = await Promise.all([
    setores(id),
    query(
      `SELECT id, codigo, nome, unidade_id FROM centros_custo
        WHERE ativo = true AND (unidade_id = $1 OR unidade_id IS NULL)
        ORDER BY (unidade_id IS NULL), codigo NULLS LAST, nome`,
      [id]
    ),
    query(
      `SELECT id, codigo, nome FROM contas_contabeis WHERE ativo = true AND unidade_id = $1 ORDER BY codigo`,
      [id]
    ),
    responsaveis(id),
    query(
      `SELECT id, codigo, nome FROM contratos
        WHERE (unidade_id = $1 OR unidade_id IS NULL) AND coalesce(status, 'ativo') <> 'cancelado'
        ORDER BY codigo`,
      [id]
    ),
    query(
      `SELECT id, sequencial, numero_emenda, parlamentar FROM emendas_parlamentares
        WHERE ativo = true AND unidade_id = $1 ORDER BY sequencial`,
      [id]
    ),
  ]);
  return {
    setores: s,
    centros: cc.rows,
    contas: contas.rows,
    responsaveis: resp,
    contratos: contratos.rows,
    emendas: emendas.rows.map(e => ({ ...e, codigo: `EMD-${String(e.sequencial).padStart(6, '0')}` })),
  };
}

async function fornecedores() {
  const r = await query(
    `SELECT id, coalesce(nullif(nome_fantasia, ''), nullif(razao_social, ''), nome) AS nome, cnpj
       FROM fornecedores WHERE ativo = true ORDER BY 2`
  );
  return r.rows;
}

// Cria o setor se ainda não existir na unidade (comparação sem maiúsculas)
async function garantirSetor(db, unidadeId, nome) {
  const n = regras.texto(nome, 120);
  if (!n) throw new ErroPatrimonio('Informe o nome do setor.');
  const r = await db.query(
    `INSERT INTO patrimonio_setores (unidade_id, nome) VALUES ($1, $2)
     ON CONFLICT (unidade_id, lower(btrim(nome))) DO UPDATE SET ativo = true
     RETURNING id`,
    [unidadeId, n]
  );
  return r.rows[0].id;
}

// ── Conferência das referências do bem ─────────────────────────────────────
// Cada id precisa existir, estar ativo e pertencer à unidade do bem. Devolve a
// lista de erros (vazia = ok).
async function conferirReferencias(v, db = { query }) {
  const erros = [];
  const um = async (sql, params) => (await db.query(sql, params)).rows[0];

  const unidade = v.unidade_id && await um('SELECT id FROM unidades WHERE id = $1 AND ativo = true', [v.unidade_id]);
  if (v.unidade_id && !unidade) erros.push('Unidade não encontrada ou inativa.');

  if (v.categoria_id && !await um('SELECT 1 FROM patrimonio_categorias WHERE id = $1 AND ativo = true', [v.categoria_id])) {
    erros.push('Categoria não encontrada ou inativa.');
  }
  if (unidade) {
    if (v.setor_id && !await um('SELECT 1 FROM patrimonio_setores WHERE id = $1 AND unidade_id = $2 AND ativo = true', [v.setor_id, v.unidade_id])) {
      erros.push('O setor escolhido não pertence à unidade.');
    }
    if (v.centro_custo_id && !await um('SELECT 1 FROM centros_custo WHERE id = $1 AND ativo = true AND (unidade_id = $2 OR unidade_id IS NULL)', [v.centro_custo_id, v.unidade_id])) {
      erros.push('O centro de custo escolhido não pertence à unidade.');
    }
    if (v.responsavel_id && !(await responsaveisIds(v.unidade_id, db)).has(v.responsavel_id)) {
      erros.push('O responsável escolhido não tem acesso à unidade.');
    }
    if (v.conta_contabil_id && !await um('SELECT 1 FROM contas_contabeis WHERE id = $1 AND unidade_id = $2 AND ativo = true', [v.conta_contabil_id, v.unidade_id])) {
      erros.push('A conta contábil escolhida não é do plano de contas da unidade.');
    }
    if (!v.conta_contabil_id && await um('SELECT 1 FROM contas_contabeis WHERE unidade_id = $1 AND ativo = true LIMIT 1', [v.unidade_id])) {
      erros.push('Escolha a conta contábil do bem.');
    }
    if (v.contrato_id && !await um('SELECT 1 FROM contratos WHERE id = $1 AND (unidade_id = $2 OR unidade_id IS NULL)', [v.contrato_id, v.unidade_id])) {
      erros.push('O contrato escolhido não é da unidade.');
    }
    if (v.emenda_id && !await um('SELECT 1 FROM emendas_parlamentares WHERE id = $1 AND unidade_id = $2 AND ativo = true', [v.emenda_id, v.unidade_id])) {
      erros.push('A emenda escolhida não é da unidade.');
    }
  }
  if (v.fornecedor_id && !await um('SELECT 1 FROM fornecedores WHERE id = $1 AND ativo = true', [v.fornecedor_id])) {
    erros.push('Fornecedor não encontrado ou inativo.');
  }
  return erros;
}

async function responsaveisIds(unidadeId, db = { query }) {
  const r = await db.query(
    `SELECT u.id FROM usuarios u
      WHERE u.ativo = true
        AND (u.perfil = 'admin'
             OR EXISTS (SELECT 1 FROM usuarios_grupos ug
                          JOIN grupos g ON g.id = ug.grupo_id AND g.ativo = true
                          JOIN unidades un ON un.id = ug.unidade_id AND un.ativo = true
                         WHERE ug.usuario_id = u.id AND (ug.unidade_id = $1 OR un.acesso_total)))`,
    [unidadeId]
  );
  return new Set(r.rows.map(x => x.id));
}

// Completa vida útil e valor residual com os padrões da categoria (quando
// não informados) e a conta contábil padrão da categoria, se houver na unidade
async function aplicarPadroesCategoria(v, db = { query }) {
  const cat = (await db.query('SELECT * FROM patrimonio_categorias WHERE id = $1', [v.categoria_id])).rows[0];
  if (!cat) return v;
  if (v.vida_util_meses == null) v.vida_util_meses = cat.vida_util_meses;
  if (v.valor_residual == null) v.valor_residual = regras.residualPadrao(v.valor_aquisicao, cat.valor_residual_pct);
  if (!v.conta_contabil_id && cat.conta_contabil_codigo && v.unidade_id) {
    const c = (await db.query(
      'SELECT id FROM contas_contabeis WHERE unidade_id = $1 AND codigo = $2 AND ativo = true',
      [v.unidade_id, cat.conta_contabil_codigo]
    )).rows[0];
    if (c) v.conta_contabil_id = c.id;
  }
  return v;
}

// ── Histórico ──────────────────────────────────────────────────────────────
async function registrar(db, { bemId, evento, descricao = null, antes = null, depois = null, usuarioId = null, ip = null }) {
  await db.query(
    `INSERT INTO patrimonio_historico (bem_id, evento, descricao, antes, depois, usuario_id, ip)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [bemId, evento, descricao, antes ? JSON.stringify(antes) : null, depois ? JSON.stringify(depois) : null, usuarioId, ip]
  );
}

const COLUNAS_BEM = [
  'plaqueta_anterior', 'descricao', 'categoria_id', 'marca', 'modelo', 'numero_serie',
  'unidade_id', 'setor_id', 'responsavel_id', 'centro_custo_id',
  'forma_entrada', 'fornecedor_id', 'nf_numero', 'nf_data', 'nf_chave', 'data_aquisicao', 'valor_aquisicao', 'garantia_ate', 'contrato_id',
  'origem_recurso', 'instrumento', 'orgao_concedente', 'emenda_id', 'inalienavel', 'inalienavel_ate',
  'situacao', 'estado_conservacao',
  'conta_contabil_id', 'vida_util_meses', 'valor_residual',
];

// Cria `quantidade` bens iguais (cadastro em lote), cada um com sua plaqueta.
// Roda dentro da transação `db`. Devolve [{ id, plaqueta }].
async function criarBens(db, v, { quantidade = 1, usuarioId, ip = null, importado = false, descricaoEvento = null } = {}) {
  const prefixo = await prefixoPlaqueta(db);
  const criados = [];
  for (let i = 0; i < quantidade; i++) {
    const seq = (await db.query("SELECT nextval('patrimonio_plaqueta_seq') AS n")).rows[0].n;
    const plaqueta = regras.formatarPlaqueta(prefixo, seq);
    const cols = ['plaqueta', ...COLUNAS_BEM, 'importado', 'criado_por'];
    const valores = [plaqueta, ...COLUNAS_BEM.map(c => (v[c] === undefined ? null : v[c])), importado, usuarioId];
    const r = await db.query(
      `INSERT INTO patrimonio_bens (${cols.join(', ')})
       VALUES (${cols.map((_, k) => `$${k + 1}`).join(', ')})
       RETURNING id, plaqueta`,
      valores
    );
    const bem = r.rows[0];
    await registrar(db, {
      bemId: bem.id,
      evento: importado ? 'importacao' : 'cadastro',
      descricao: descricaoEvento || (quantidade > 1 ? `Cadastro em lote (${i + 1} de ${quantidade})` : 'Cadastro do bem'),
      depois: { ...v, plaqueta },
      usuarioId,
      ip,
    });
    criados.push(bem);
  }
  return criados;
}

// Atualiza só as colunas informadas em `mudancas` e registra antes/depois
async function atualizarBem(db, bemAtual, mudancas, { usuarioId, ip, evento = 'edicao', descricao = 'Edição da ficha' }) {
  const alteradas = Object.keys(mudancas).filter(c => COLUNAS_BEM.includes(c) && !iguais(bemAtual[c], mudancas[c]));
  if (alteradas.length === 0) return [];
  const sets = alteradas.map((c, i) => `${c} = $${i + 2}`);
  await db.query(
    `UPDATE patrimonio_bens SET ${sets.join(', ')}, atualizado_em = NOW() WHERE id = $1`,
    [bemAtual.id, ...alteradas.map(c => mudancas[c])]
  );
  const antes = {};
  const depois = {};
  alteradas.forEach(c => { antes[c] = normalizarValor(bemAtual[c]); depois[c] = normalizarValor(mudancas[c]); });
  await registrar(db, { bemId: bemAtual.id, evento, descricao, antes, depois, usuarioId, ip });
  return alteradas;
}

function normalizarValor(v) {
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  if (v === undefined) return null;
  return v;
}

function iguais(a, b) {
  const na = normalizarValor(a);
  const nb = normalizarValor(b);
  if (na == null || na === '') return nb == null || nb === '';
  if (nb == null) return false;
  if (typeof na === 'boolean' || typeof nb === 'boolean') return Boolean(na) === Boolean(nb);
  if (!Number.isNaN(Number(na)) && !Number.isNaN(Number(nb)) && String(na).trim() !== '' && String(nb).trim() !== '') {
    return Number(na) === Number(nb);
  }
  return String(na) === String(nb);
}

// ── Consulta ───────────────────────────────────────────────────────────────
const SELECT_BEM = `
  SELECT b.*,
         to_char(b.data_aquisicao, 'YYYY-MM-DD') AS data_aquisicao_iso,
         c.nome AS categoria_nome,
         u.nome AS unidade_nome,
         s.nome AS setor_nome,
         r.nome AS responsavel_nome,
         cc.nome AS centro_custo_nome, cc.codigo AS centro_custo_codigo,
         coalesce(nullif(f.nome_fantasia, ''), nullif(f.razao_social, ''), f.nome) AS fornecedor_nome, f.cnpj AS fornecedor_cnpj,
         ct.codigo AS contrato_codigo, ct.nome AS contrato_nome,
         cb.codigo AS conta_codigo, cb.nome AS conta_nome,
         e.sequencial AS emenda_sequencial, e.numero_emenda, e.parlamentar AS emenda_parlamentar,
         cp.nome AS criado_por_nome,
         ep.nome AS etiqueta_impressa_por_nome
    FROM patrimonio_bens b
    JOIN patrimonio_categorias c ON c.id = b.categoria_id
    JOIN unidades u ON u.id = b.unidade_id
    JOIN patrimonio_setores s ON s.id = b.setor_id
    JOIN usuarios r ON r.id = b.responsavel_id
    JOIN centros_custo cc ON cc.id = b.centro_custo_id
    LEFT JOIN fornecedores f ON f.id = b.fornecedor_id
    LEFT JOIN contratos ct ON ct.id = b.contrato_id
    LEFT JOIN contas_contabeis cb ON cb.id = b.conta_contabil_id
    LEFT JOIN emendas_parlamentares e ON e.id = b.emenda_id
    LEFT JOIN usuarios cp ON cp.id = b.criado_por
    LEFT JOIN usuarios ep ON ep.id = b.etiqueta_impressa_por`;

async function buscarPorPlaqueta(plaqueta) {
  const p = regras.normalizarPlaqueta(plaqueta);
  if (!p) return null;
  const r = await query(`${SELECT_BEM} WHERE b.plaqueta = $1`, [p]);
  return r.rows[0] || null;
}

async function buscarPorId(id, db = { query }) {
  const r = await db.query(`${SELECT_BEM} WHERE b.id = $1`, [id]);
  return r.rows[0] || null;
}

// Vários bens com todos os nomes (termos, relatórios)
async function bensDetalhados(db, ids) {
  const lista = [...new Set((ids || []).map(regras.inteiro).filter(Boolean))];
  if (!lista.length) return [];
  const r = await db.query(`${SELECT_BEM} WHERE b.id = ANY($1::int[]) ORDER BY b.plaqueta`, [lista]);
  return r.rows;
}

// Log das ações do módulo que não pertencem a um bem só (imutável)
async function registrarLog(db, { acao, descricao = null, dados = null, usuarioId = null, ip = null }) {
  await db.query(
    'INSERT INTO patrimonio_log (acao, descricao, dados, usuario_id, ip) VALUES ($1, $2, $3, $4, $5)',
    [acao, descricao, dados ? JSON.stringify(dados) : null, usuarioId, ip]
  );
}

async function historico(bemId) {
  const r = await query(
    `SELECT h.*, u.nome AS usuario_nome
       FROM patrimonio_historico h
       LEFT JOIN usuarios u ON u.id = h.usuario_id
      WHERE h.bem_id = $1
      ORDER BY h.criado_em DESC, h.id DESC`,
    [bemId]
  );
  return r.rows;
}

// Traduz antes/depois do histórico em linhas legíveis: ids viram nomes e
// chaves de lista viram rótulos. Acrescenta h.mudancas = [{ campo, de, para }].
const TABELAS_NOMES = {
  categoria_id: "SELECT id, nome FROM patrimonio_categorias WHERE id = ANY($1::int[])",
  unidade_id: "SELECT id, nome FROM unidades WHERE id = ANY($1::int[])",
  setor_id: "SELECT id, nome FROM patrimonio_setores WHERE id = ANY($1::int[])",
  responsavel_id: "SELECT id, nome FROM usuarios WHERE id = ANY($1::int[])",
  centro_custo_id: "SELECT id, coalesce(codigo || ' — ', '') || nome AS nome FROM centros_custo WHERE id = ANY($1::int[])",
  fornecedor_id: "SELECT id, coalesce(nullif(nome_fantasia, ''), nullif(razao_social, ''), nome) AS nome FROM fornecedores WHERE id = ANY($1::int[])",
  contrato_id: "SELECT id, codigo || ' — ' || nome AS nome FROM contratos WHERE id = ANY($1::int[])",
  conta_contabil_id: "SELECT id, codigo || ' — ' || nome AS nome FROM contas_contabeis WHERE id = ANY($1::int[])",
  emenda_id: "SELECT id, 'EMD-' || lpad(sequencial::text, 6, '0') AS nome FROM emendas_parlamentares WHERE id = ANY($1::int[])",
};
const LISTAS = { forma_entrada: regras.FORMAS_ENTRADA, origem_recurso: regras.ORIGENS, situacao: regras.SITUACOES, estado_conservacao: regras.ESTADOS };

// Eventos com antes/depois de campos (o cadastro guarda a ficha inteira em "depois")
function temDiferenca(h) {
  return !['cadastro', 'importacao'].includes(h.evento) && (h.antes || h.depois);
}

async function rotularHistorico(itens) {
  const ids = {};
  for (const h of itens) {
    if (!temDiferenca(h)) continue;
    for (const lado of [h.antes, h.depois]) {
      for (const [c, v] of Object.entries(lado || {})) {
        if (TABELAS_NOMES[c] && regras.inteiro(v)) (ids[c] = ids[c] || new Set()).add(regras.inteiro(v));
      }
    }
  }
  const nomes = {};
  await Promise.all(Object.entries(ids).map(async ([c, set]) => {
    const r = await query(TABELAS_NOMES[c], [[...set]]);
    nomes[c] = new Map(r.rows.map(x => [x.id, x.nome]));
  }));
  const legivel = (c, v) => {
    if (v == null || v === '') return '—';
    if (nomes[c]) return nomes[c].get(regras.inteiro(v)) || `#${v}`;
    if (LISTAS[c]) return LISTAS[c][v] || v;
    if (typeof v === 'boolean') return v ? 'Sim' : 'Não';
    if (/^\d{4}-\d{2}-\d{2}/.test(String(v))) { const [a, m, d] = String(v).slice(0, 10).split('-'); return `${d}/${m}/${a}`; }
    if (['valor_aquisicao', 'valor_residual'].includes(c)) return Number(v).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
    return String(v);
  };
  for (const h of itens) {
    h.mudancas = [];
    if (!temDiferenca(h)) continue;
    const campos = new Set([...Object.keys(h.antes || {}), ...Object.keys(h.depois || {})]);
    for (const c of campos) {
      h.mudancas.push({ campo: regras.CAMPOS[c] || c, de: legivel(c, (h.antes || {})[c]), para: legivel(c, (h.depois || {})[c]) });
    }
  }
  return itens;
}

async function arquivos(bemId) {
  const r = await query(
    `SELECT a.*, u.nome AS criado_por_nome
       FROM patrimonio_arquivos a
       LEFT JOIN usuarios u ON u.id = a.criado_por
      WHERE a.bem_id = $1 AND a.ativo = true
      ORDER BY a.tipo, a.criado_em`,
    [bemId]
  );
  return r.rows;
}

// Outros bens (fora `excetoIds`) já cadastrados com a mesma chave de NF
async function bensComChaveNF(chave, excetoIds = []) {
  if (!chave) return [];
  const r = await query(
    `SELECT plaqueta, descricao FROM patrimonio_bens
      WHERE nf_chave = $1 AND situacao <> 'cancelado' AND NOT (id = ANY($2::int[]))
      ORDER BY plaqueta LIMIT 10`,
    [chave, excetoIds]
  );
  return r.rows;
}

// ── Listagem ───────────────────────────────────────────────────────────────
// filtros: { busca, unidade_id, categoria_id, origem, instrumento, situacao, responsavel_id, setor_id, etiqueta }
function montarFiltros(filtros, ctx, filtroVisibilidade) {
  const where = ['1=1'];
  const valores = [];
  const p = (v) => { valores.push(v); return `$${valores.length}`; };

  const vis = filtroVisibilidade(ctx, valores.length + 1);
  if (vis.sql) { where.push(vis.sql.replace(/^ AND /, '')); valores.push(...vis.valores); }

  if (filtros.busca) {
    const termo = `%${String(filtros.busca).trim()}%`;
    const t = p(termo);
    where.push(`(b.plaqueta ILIKE ${t} OR b.plaqueta_anterior ILIKE ${t} OR b.descricao ILIKE ${t}
                 OR b.numero_serie ILIKE ${t} OR b.nf_numero ILIKE ${t} OR b.nf_chave ILIKE ${t}
                 OR b.marca ILIKE ${t} OR b.modelo ILIKE ${t})`);
  }
  if (regras.inteiro(filtros.unidade_id)) where.push(`b.unidade_id = ${p(regras.inteiro(filtros.unidade_id))}`);
  if (regras.inteiro(filtros.setor_id)) where.push(`b.setor_id = ${p(regras.inteiro(filtros.setor_id))}`);
  if (regras.inteiro(filtros.categoria_id)) where.push(`b.categoria_id = ${p(regras.inteiro(filtros.categoria_id))}`);
  if (regras.inteiro(filtros.responsavel_id)) where.push(`b.responsavel_id = ${p(regras.inteiro(filtros.responsavel_id))}`);
  if (filtros.origem === 'parceria') where.push("b.origem_recurso <> 'proprio'");
  else if (filtros.origem && regras.ORIGENS[filtros.origem]) where.push(`b.origem_recurso = ${p(filtros.origem)}`);
  if (filtros.instrumento) where.push(`b.instrumento ILIKE ${p(`%${String(filtros.instrumento).trim()}%`)}`);

  const sit = filtros.situacao || 'ativos';
  if (sit === 'ativos') where.push("b.situacao NOT IN ('baixado','cancelado')");
  else if (sit !== 'todas' && regras.SITUACOES[sit]) where.push(`b.situacao = ${p(sit)}`);

  if (filtros.etiqueta === 'pendente') where.push('b.etiqueta_impressa_em IS NULL');
  if (filtros.pendencia === 'sem_nf') {
    where.push(`b.forma_entrada = 'compra' AND NOT EXISTS (SELECT 1 FROM patrimonio_arquivos a WHERE a.bem_id = b.id AND a.tipo = 'nota_fiscal' AND a.ativo)`);
  }
  if (filtros.garantia === '30') where.push("b.garantia_ate BETWEEN CURRENT_DATE AND CURRENT_DATE + 30");
  if (regras.inteiro(filtros.emenda_id)) where.push(`b.emenda_id = ${p(regras.inteiro(filtros.emenda_id))}`);
  return { where: where.join(' AND '), valores };
}

const ORDENS = {
  plaqueta: 'b.plaqueta',
  descricao: 'b.descricao, b.plaqueta',
  unidade: 'u.nome, s.nome, b.plaqueta',
  recentes: 'b.criado_em DESC, b.id DESC',
};

async function listar(filtros, ctx, filtroVisibilidade, { porPagina = 25, offset = 0, ordem = 'plaqueta' } = {}) {
  const { where, valores } = montarFiltros(filtros, ctx, filtroVisibilidade);
  const ord = ORDENS[ordem] || ORDENS.plaqueta;
  const r = await query(
    `SELECT b.id, b.plaqueta, b.plaqueta_anterior, b.descricao, b.situacao, b.origem_recurso, b.instrumento,
            b.valor_aquisicao, b.valor_residual, b.vida_util_meses, to_char(b.data_aquisicao, 'YYYY-MM-DD') AS data_aquisicao,
            b.etiqueta_impressa_em, b.inalienavel, b.unidade_id, b.responsavel_id,
            c.nome AS categoria_nome, u.nome AS unidade_nome, s.nome AS setor_nome, r.nome AS responsavel_nome,
            COUNT(*) OVER() AS _total
       FROM patrimonio_bens b
       JOIN patrimonio_categorias c ON c.id = b.categoria_id
       JOIN unidades u ON u.id = b.unidade_id
       JOIN patrimonio_setores s ON s.id = b.setor_id
       JOIN usuarios r ON r.id = b.responsavel_id
      WHERE ${where}
      ORDER BY ${ord}
      LIMIT $${valores.length + 1} OFFSET $${valores.length + 2}`,
    [...valores, porPagina, offset]
  );
  return r.rows;
}

// Exportação: mesmos filtros, sem paginação (limitada)
async function listarParaExportar(filtros, ctx, filtroVisibilidade, limite = 20000) {
  const { where, valores } = montarFiltros(filtros, ctx, filtroVisibilidade);
  const r = await query(`${SELECT_BEM} WHERE ${where} ORDER BY b.plaqueta LIMIT ${parseInt(limite, 10)}`, valores);
  return r.rows;
}

async function porIds(ids, ctx, filtroVisibilidade) {
  const lista = (Array.isArray(ids) ? ids : [ids]).map(regras.inteiro).filter(Boolean).slice(0, 500);
  if (lista.length === 0) return [];
  const vis = filtroVisibilidade(ctx, 2);
  const r = await query(
    `SELECT b.id, b.plaqueta, b.descricao, b.unidade_id, b.responsavel_id, b.situacao, u.nome AS unidade_nome
       FROM patrimonio_bens b JOIN unidades u ON u.id = b.unidade_id
      WHERE b.id = ANY($1::int[]) ${vis.sql}
      ORDER BY b.plaqueta`,
    [lista, ...vis.valores]
  );
  return r.rows;
}

// ── Painel ─────────────────────────────────────────────────────────────────
async function painel(ctx, filtroVisibilidade, unidadeId = null) {
  const vis = filtroVisibilidade(ctx, 1);
  const valores = [...vis.valores];
  let filtroUn = '';
  if (unidadeId) { valores.push(unidadeId); filtroUn = ` AND b.unidade_id = $${valores.length}`; }
  const base = `FROM patrimonio_bens b WHERE b.situacao NOT IN ('baixado','cancelado') ${vis.sql}${filtroUn}`;

  const [linhas, porSituacao, garantias, semEtiqueta, semNF, recentes] = await Promise.all([
    query(`SELECT b.unidade_id, u.nome AS unidade_nome, b.valor_aquisicao, b.valor_residual, b.vida_util_meses,
                  to_char(b.data_aquisicao, 'YYYY-MM-DD') AS data_aquisicao, b.origem_recurso
             FROM patrimonio_bens b JOIN unidades u ON u.id = b.unidade_id
            WHERE b.situacao NOT IN ('baixado','cancelado') ${vis.sql}${filtroUn}`, valores),
    query(`SELECT b.situacao, COUNT(*)::int AS total ${base} GROUP BY b.situacao`, valores),
    query(`SELECT b.plaqueta, b.descricao, to_char(b.garantia_ate, 'YYYY-MM-DD') AS garantia_ate
             ${base} AND b.garantia_ate BETWEEN CURRENT_DATE AND CURRENT_DATE + 30
            ORDER BY b.garantia_ate, b.plaqueta LIMIT 8`, valores),
    query(`SELECT COUNT(*)::int AS total ${base} AND b.etiqueta_impressa_em IS NULL`, valores),
    query(`SELECT COUNT(*)::int AS total ${base} AND b.forma_entrada = 'compra'
             AND NOT EXISTS (SELECT 1 FROM patrimonio_arquivos a WHERE a.bem_id = b.id AND a.tipo = 'nota_fiscal' AND a.ativo)`, valores),
    query(`SELECT b.plaqueta, b.descricao, b.criado_em, u.nome AS unidade_nome
             FROM patrimonio_bens b JOIN unidades u ON u.id = b.unidade_id
            WHERE b.situacao <> 'cancelado' ${vis.sql}${filtroUn}
            ORDER BY b.criado_em DESC, b.id DESC LIMIT 6`, valores),
  ]);

  const hoje = new Date();
  const unidades = new Map();
  let valorAquisicao = 0;
  let valorLiquido = 0;
  let parceria = 0;
  for (const b of linhas.rows) {
    const d = regras.depreciacao({ valor: b.valor_aquisicao, residual: b.valor_residual, vidaUtil: b.vida_util_meses, dataAquisicao: b.data_aquisicao }, hoje);
    valorAquisicao += Number(b.valor_aquisicao) || 0;
    valorLiquido += d.liquido;
    if (b.origem_recurso !== 'proprio') parceria++;
    if (!unidades.has(b.unidade_id)) unidades.set(b.unidade_id, { id: b.unidade_id, nome: b.unidade_nome, total: 0, liquido: 0 });
    const u = unidades.get(b.unidade_id);
    u.total++;
    u.liquido += d.liquido;
  }
  const situacoes = Object.fromEntries(porSituacao.rows.map(r => [r.situacao, r.total]));
  return {
    total: linhas.rows.length,
    valorAquisicao: Math.round(valorAquisicao * 100) / 100,
    valorLiquido: Math.round(valorLiquido * 100) / 100,
    parceria,
    porUnidade: [...unidades.values()].sort((a, b) => a.nome.localeCompare(b.nome, 'pt-BR')),
    situacoes,
    naoLocalizados: situacoes.nao_localizado || 0,
    emTransito: situacoes.transito || 0,
    garantias: garantias.rows,
    semEtiqueta: semEtiqueta.rows[0].total,
    semNF: semNF.rows[0].total,
    recentes: recentes.rows,
  };
}

module.exports = {
  prefixoPlaqueta,
  definirPrefixo,
  categorias,
  setores,
  responsaveis,
  responsaveisIds,
  opcoesUnidade,
  fornecedores,
  garantirSetor,
  conferirReferencias,
  aplicarPadroesCategoria,
  registrar,
  criarBens,
  atualizarBem,
  iguais,
  buscarPorPlaqueta,
  buscarPorId,
  bensDetalhados,
  registrarLog,
  SELECT_BEM,
  historico,
  rotularHistorico,
  arquivos,
  bensComChaveNF,
  listar,
  listarParaExportar,
  porIds,
  painel,
  transaction,
  COLUNAS_BEM,
};
