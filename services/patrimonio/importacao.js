// Patrimônio: importação do acervo existente por planilha
//
// Fluxo: o usuário baixa a planilha modelo, preenche, envia; o sistema valida
// linha a linha e mostra a prévia. Só grava quando não há nenhum erro, e grava
// tudo numa transação (ou todas as linhas entram, ou nenhuma).
//
// Os campos vêm por nome (unidade, setor, responsável por login/e-mail, centro
// de custo por código ou nome...). Setor que ainda não existe na unidade é
// criado na gravação e aparece como aviso na prévia.

const { query } = require('../../config/database');
const regras = require('./regras');
const planilha = require('../../utils/planilha');

const { chave } = regras;

// Colunas da planilha modelo. `data` indica coluna de data (o Excel guarda
// datas como número serial).
const COLUNAS = [
  { key: 'descricao', titulo: 'Descrição', obrigatorio: true, largura: 36 },
  { key: 'categoria', titulo: 'Categoria', obrigatorio: true, largura: 26 },
  { key: 'marca', titulo: 'Marca', largura: 16 },
  { key: 'modelo', titulo: 'Modelo', largura: 16 },
  { key: 'numero_serie', titulo: 'Nº de série', largura: 18 },
  { key: 'plaqueta_anterior', titulo: 'Plaqueta anterior', largura: 16 },
  { key: 'unidade', titulo: 'Unidade', obrigatorio: true, largura: 30 },
  { key: 'setor', titulo: 'Setor / sala', obrigatorio: true, largura: 22 },
  { key: 'responsavel', titulo: 'Responsável (login ou e-mail)', obrigatorio: true, largura: 26 },
  { key: 'centro_custo', titulo: 'Centro de custo (código ou nome)', obrigatorio: true, largura: 26 },
  { key: 'forma_entrada', titulo: 'Forma de entrada', obrigatorio: true, largura: 20 },
  { key: 'fornecedor', titulo: 'Fornecedor (CNPJ ou nome)', largura: 26 },
  { key: 'nf_numero', titulo: 'NF número', largura: 12 },
  { key: 'nf_data', titulo: 'NF data', data: true, largura: 12 },
  { key: 'nf_chave', titulo: 'NF chave (44 dígitos)', largura: 46 },
  { key: 'data_aquisicao', titulo: 'Data de aquisição', obrigatorio: true, data: true, largura: 16 },
  { key: 'valor_aquisicao', titulo: 'Valor de aquisição (R$)', obrigatorio: true, largura: 18 },
  { key: 'garantia_ate', titulo: 'Garantia até', data: true, largura: 13 },
  { key: 'contrato', titulo: 'Contrato (código)', largura: 16 },
  { key: 'origem_recurso', titulo: 'Origem do recurso', obrigatorio: true, largura: 22 },
  { key: 'instrumento', titulo: 'Instrumento (nº do termo/contrato/emenda)', largura: 28 },
  { key: 'orgao_concedente', titulo: 'Órgão concedente', largura: 24 },
  { key: 'inalienavel', titulo: 'Inalienável (sim/não)', largura: 14 },
  { key: 'inalienavel_ate', titulo: 'Inalienável até', data: true, largura: 14 },
  { key: 'estado_conservacao', titulo: 'Estado de conservação', obrigatorio: true, largura: 18 },
  { key: 'conta_contabil', titulo: 'Conta contábil (código)', largura: 18 },
  { key: 'vida_util_meses', titulo: 'Vida útil (meses)', largura: 12 },
  { key: 'valor_residual', titulo: 'Valor residual (R$)', largura: 14 },
];

function tituloColuna(c) {
  return c.obrigatorio ? `${c.titulo} *` : c.titulo;
}

// Cabeçalho da planilha → key. Aceita o título com ou sem "*" e sem acentos.
function mapearCabecalho(linha) {
  const porTitulo = new Map();
  for (const c of COLUNAS) {
    porTitulo.set(chave(c.titulo), c.key);
    porTitulo.set(chave(c.titulo.replace(/\(.*?\)/g, '')), c.key);
    porTitulo.set(chave(c.key), c.key);
  }
  const mapa = [];
  (linha || []).forEach((t, i) => {
    const k = porTitulo.get(chave(String(t == null ? '' : t).replace(/\*/g, '')));
    if (k) mapa[i] = k;
  });
  return mapa;
}

// ── Modelo ─────────────────────────────────────────────────────────────────
async function gerarModelo() {
  const [cats, uns] = await Promise.all([
    query('SELECT nome, vida_util_meses, valor_residual_pct FROM patrimonio_categorias WHERE ativo = true ORDER BY nome'),
    query('SELECT nome FROM unidades WHERE ativo = true ORDER BY nome'),
  ]);
  const listas = [
    ['Categorias', 'Vida útil padrão (meses)', 'Residual padrão (%)', '', 'Unidades', '', 'Forma de entrada', '', 'Origem do recurso', '', 'Estado de conservação'],
  ];
  const formas = Object.values(regras.FORMAS_ENTRADA);
  const origens = Object.values(regras.ORIGENS);
  const estados = Object.values(regras.ESTADOS);
  const n = Math.max(cats.rows.length, uns.rows.length, formas.length, origens.length, estados.length);
  for (let i = 0; i < n; i++) {
    const c = cats.rows[i];
    listas.push([
      c ? c.nome : '', c ? c.vida_util_meses : '', c ? Number(c.valor_residual_pct) : '', '',
      uns.rows[i] ? uns.rows[i].nome : '', '',
      formas[i] || '', '', origens[i] || '', '', estados[i] || '',
    ]);
  }
  const instrucoes = [
    ['Como preencher a planilha de bens'],
    ['1. Preencha uma linha por bem na aba "Bens", a partir da linha 2. Não altere a linha de títulos.'],
    ['2. Colunas com * são obrigatórias. Os valores aceitos para listas estão na aba "Listas".'],
    ['3. A plaqueta é gerada pelo sistema na importação (não digite). Se o bem já tem uma plaqueta antiga, informe em "Plaqueta anterior".'],
    ['4. Unidade: nome como cadastrado no sistema. Setor / sala: se não existir na unidade, será criado.'],
    ['5. Responsável: login ou e-mail de um usuário com acesso à unidade.'],
    ['6. Centro de custo: código ou nome. Conta contábil: código do plano de contas da unidade (em branco = padrão da categoria).'],
    ['7. Datas no formato DD/MM/AAAA. Valores em reais, ex.: 1.234,56.'],
    ['8. Bens de parceria (origem diferente de "Recurso próprio") exigem o instrumento.'],
    ['9. Vida útil e valor residual em branco usam o padrão da categoria.'],
    ['10. Compras sem fornecedor ou nota fiscal entram, mas ficam como pendência no painel.'],
    ['11. Nada é gravado se alguma linha tiver erro: o sistema mostra a lista para correção.'],
  ];
  return planilha.gerarXlsx([
    { nome: 'Bens', linhas: [COLUNAS.map(tituloColuna)], larguras: COLUNAS.map(c => c.largura) },
    { nome: 'Listas', linhas: listas, larguras: [30, 14, 12, 2, 34, 2, 26, 2, 24, 2, 20] },
    { nome: 'Instruções', linhas: instrucoes, larguras: [120], cabecalho: true },
  ]);
}

// ── Leitura ────────────────────────────────────────────────────────────────
function lerArquivo(buffer, extensao) {
  const linhas = extensao === 'csv' ? planilha.lerCsv(buffer) : planilha.lerXlsx(buffer);
  if (!linhas.length) throw new regras.ErroPatrimonio('A planilha está vazia.');
  const mapa = mapearCabecalho(linhas[0]);
  const presentes = new Set(mapa.filter(Boolean));
  const faltando = COLUNAS.filter(c => c.obrigatorio && !presentes.has(c.key)).map(c => c.titulo);
  if (faltando.length) {
    throw new regras.ErroPatrimonio(`Faltam colunas obrigatórias na primeira linha: ${faltando.join(', ')}. Use a planilha modelo.`);
  }
  const datas = new Set(COLUNAS.filter(c => c.data).map(c => c.key));
  const registros = [];
  for (let i = 1; i < linhas.length; i++) {
    const bruto = {};
    let vazio = true;
    (linhas[i] || []).forEach((v, c) => {
      const k = mapa[c];
      if (!k || v == null) return;
      let valor = v;
      if (typeof v === 'string') valor = v.trim();
      if (datas.has(k) && typeof v === 'number') valor = planilha.dataDoExcel(v) || String(v);
      if (valor !== '') { bruto[k] = valor; vazio = false; }
    });
    if (!vazio) registros.push({ linha: i + 1, bruto });
  }
  if (!registros.length) throw new regras.ErroPatrimonio('A planilha não tem nenhuma linha de bem preenchida.');
  if (registros.length > 5000) throw new regras.ErroPatrimonio('Importe no máximo 5.000 bens por planilha.');
  return registros;
}

// ── Referências (carregadas uma vez para todas as linhas) ──────────────────
async function carregarReferencias() {
  const [uns, cats, setores, usuarios, acessos, centros, forn, contas, contratos, emendas] = await Promise.all([
    query('SELECT id, nome, codigo_unidade, acesso_total FROM unidades WHERE ativo = true'),
    query('SELECT id, nome FROM patrimonio_categorias WHERE ativo = true'),
    query('SELECT id, unidade_id, nome FROM patrimonio_setores WHERE ativo = true'),
    query('SELECT id, nome, login, email, perfil FROM usuarios WHERE ativo = true'),
    query(`SELECT ug.usuario_id, ug.unidade_id, un.acesso_total
             FROM usuarios_grupos ug
             JOIN grupos g ON g.id = ug.grupo_id AND g.ativo = true
             JOIN unidades un ON un.id = ug.unidade_id AND un.ativo = true`),
    query('SELECT id, codigo, nome, unidade_id FROM centros_custo WHERE ativo = true'),
    query('SELECT id, cnpj, nome, razao_social, nome_fantasia FROM fornecedores WHERE ativo = true'),
    query('SELECT id, unidade_id, codigo FROM contas_contabeis WHERE ativo = true'),
    query('SELECT id, codigo, unidade_id FROM contratos'),
    query('SELECT id, sequencial, numero_emenda, unidade_id FROM emendas_parlamentares WHERE ativo = true'),
  ]);

  const unidades = new Map();
  for (const u of uns.rows) {
    unidades.set(chave(u.nome), u);
    if (u.codigo_unidade) unidades.set(chave(u.codigo_unidade), u);
    // "CSC – Central de Serviços Compartilhados" também casa com "CSC"
    const sigla = u.nome.split(/\s+[–-]\s+/)[0];
    if (sigla && sigla !== u.nome && !unidades.has(chave(sigla))) unidades.set(chave(sigla), u);
  }
  const categorias = new Map(cats.rows.map(c => [chave(c.nome), c]));
  const setoresMap = new Map(setores.rows.map(s => [`${s.unidade_id}|${chave(s.nome)}`, s]));
  const usuariosMap = new Map();
  for (const u of usuarios.rows) {
    if (u.login) usuariosMap.set(String(u.login).toLowerCase(), u);
    if (u.email) usuariosMap.set(String(u.email).toLowerCase(), u);
  }
  const acessoTotal = new Set();
  const acessoUn = new Map();
  for (const a of acessos.rows) {
    if (a.acesso_total) acessoTotal.add(a.usuario_id);
    if (!acessoUn.has(a.usuario_id)) acessoUn.set(a.usuario_id, new Set());
    acessoUn.get(a.usuario_id).add(a.unidade_id);
  }
  const fornecedores = new Map();
  for (const f of forn.rows) {
    const cnpj = String(f.cnpj || '').replace(/\D/g, '');
    if (cnpj) fornecedores.set(cnpj, f);
    for (const n of [f.nome, f.razao_social, f.nome_fantasia]) if (n) fornecedores.set(chave(n), f);
  }
  return {
    unidades,
    categorias,
    setores: setoresMap,
    usuarios: usuariosMap,
    temAcesso: (u, unidadeId) => u.perfil === 'admin' || acessoTotal.has(u.id) || (acessoUn.get(u.id) || new Set()).has(unidadeId),
    centros: centros.rows,
    fornecedores,
    contas: new Map(contas.rows.map(c => [`${c.unidade_id}|${chave(c.codigo)}`, c])),
    unidadesComPlano: new Set(contas.rows.map(c => c.unidade_id)),
    contratos: contratos.rows,
    emendas: emendas.rows,
  };
}

function acharCentro(refs, valor, unidadeId) {
  const k = chave(valor);
  const daUnidade = refs.centros.filter(c => c.unidade_id === unidadeId || c.unidade_id == null);
  return daUnidade.find(c => c.codigo && chave(c.codigo) === k)
    || daUnidade.find(c => chave(c.nome) === k)
    || null;
}

// ── Validação de cada linha ────────────────────────────────────────────────
// Devolve [{ linha, valores, setorNovo, erros, avisos, resumo }]
function validarRegistros(registros, refs, { hoje = new Date() } = {}) {
  const series = new Map();
  return registros.map(({ linha, bruto }) => {
    const erros = [];
    const avisos = [];
    const e = { ...bruto };
    let setorNovo = null;

    const unidade = bruto.unidade ? refs.unidades.get(chave(bruto.unidade)) : null;
    if (bruto.unidade && !unidade) erros.push(`Unidade "${bruto.unidade}" não encontrada.`);
    e.unidade_id = unidade ? unidade.id : null;

    const cat = bruto.categoria ? refs.categorias.get(chave(bruto.categoria)) : null;
    if (bruto.categoria && !cat) erros.push(`Categoria "${bruto.categoria}" não encontrada.`);
    e.categoria_id = cat ? cat.id : null;

    if (unidade && bruto.setor) {
      const s = refs.setores.get(`${unidade.id}|${chave(bruto.setor)}`);
      if (s) e.setor_id = s.id;
      else { setorNovo = regras.texto(bruto.setor, 120); e.setor_id = -1; avisos.push(`Setor "${setorNovo}" será criado na unidade.`); }
    }

    if (bruto.responsavel) {
      const u = refs.usuarios.get(String(bruto.responsavel).trim().toLowerCase());
      if (!u) erros.push(`Responsável "${bruto.responsavel}" não encontrado (use o login ou o e-mail).`);
      else if (unidade && !refs.temAcesso(u, unidade.id)) erros.push(`${u.nome} não tem acesso à unidade ${unidade.nome}.`);
      else e.responsavel_id = u.id;
    }

    if (unidade && bruto.centro_custo) {
      const cc = acharCentro(refs, bruto.centro_custo, unidade.id);
      if (!cc) erros.push(`Centro de custo "${bruto.centro_custo}" não encontrado na unidade.`);
      else e.centro_custo_id = cc.id;
    }

    if (bruto.fornecedor) {
      const dig = String(bruto.fornecedor).replace(/\D/g, '');
      const f = (dig.length === 14 && refs.fornecedores.get(dig)) || refs.fornecedores.get(chave(bruto.fornecedor));
      if (!f) erros.push(`Fornecedor "${bruto.fornecedor}" não encontrado no cadastro.`);
      else e.fornecedor_id = f.id;
    }

    if (bruto.contrato) {
      const c = refs.contratos.find(x => chave(x.codigo) === chave(bruto.contrato) && (!unidade || x.unidade_id == null || x.unidade_id === unidade.id));
      if (!c) erros.push(`Contrato "${bruto.contrato}" não encontrado na unidade.`);
      else e.contrato_id = c.id;
    }

    if (unidade && bruto.conta_contabil) {
      const c = refs.contas.get(`${unidade.id}|${chave(bruto.conta_contabil)}`);
      if (!c) erros.push(`Conta contábil "${bruto.conta_contabil}" não existe no plano de contas da unidade.`);
      else e.conta_contabil_id = c.id;
    }

    // Emenda: se a origem é emenda e o instrumento é o código EMD-xxxxxx ou o
    // número oficial de uma emenda da unidade, vincula ao cadastro
    if (unidade && chave(bruto.origem_recurso) === chave('Emenda parlamentar') && bruto.instrumento) {
      const k = chave(bruto.instrumento);
      const em = refs.emendas.find(x => x.unidade_id === unidade.id
        && (chave(`EMD-${String(x.sequencial).padStart(6, '0')}`) === k || chave(x.numero_emenda) === k));
      if (em) e.emenda_id = em.id;
    }

    e.inalienavel = bruto.inalienavel == null ? false : bruto.inalienavel;
    if (e.setor_id === -1) e.setor_id = null;
    const { valores, erros: errosBem, avisos: avisosBem } = regras.validarBem(e, { estrito: false, hoje });
    // A mensagem genérica de campo vazio sobra quando a coluna veio preenchida
    // com um nome que não foi encontrado (o erro específico já está na lista)
    // ou quando o setor será criado na gravação.
    const genericas = {
      'Escolha a unidade.': 'unidade',
      'Escolha a categoria.': 'categoria',
      'Informe o setor / sala.': 'setor',
      'Escolha o responsável pelo bem.': 'responsavel',
      'Escolha o centro de custo.': 'centro_custo',
    };
    const colunaDe = { unidade: 'Unidade', categoria: 'Categoria', setor: 'Setor / sala', responsavel: 'Responsável', centro_custo: 'Centro de custo' };
    for (const m of errosBem) {
      const k = genericas[m];
      if (k && bruto[k] != null && bruto[k] !== '') {
        if (k === 'setor' && !unidade && !erros.length) erros.push('Informe uma unidade válida para o setor.');
        continue;
      }
      const msg = k ? `Preencha a coluna "${colunaDe[k]}".` : m;
      if (!erros.includes(msg)) erros.push(msg);
    }
    avisos.push(...avisosBem);

    if (valores.situacao && !regras.SITUACOES_EDITAVEIS.includes(valores.situacao)) {
      erros.push(`Situação "${regras.SITUACOES[valores.situacao]}" não pode ser importada.`);
    }
    if (valores.vida_util_meses == null && cat) avisos.push('Vida útil e valor residual: padrão da categoria.');
    if (unidade && !valores.conta_contabil_id && refs.unidadesComPlano.has(unidade.id) && !bruto.conta_contabil) {
      avisos.push('Sem conta contábil: será usada a padrão da categoria, se houver.');
    }
    if (valores.numero_serie) {
      const ks = `${valores.categoria_id}|${chave(valores.numero_serie)}`;
      if (series.has(ks)) avisos.push(`Mesmo nº de série da linha ${series.get(ks)}.`);
      else series.set(ks, linha);
    }

    return {
      linha,
      valores,
      setorNovo,
      erros,
      avisos,
      resumo: {
        descricao: valores.descricao || bruto.descricao || '',
        unidade: unidade ? unidade.nome : (bruto.unidade || ''),
        setor: bruto.setor || '',
        valor: valores.valor_aquisicao,
      },
    };
  });
}

module.exports = {
  COLUNAS,
  tituloColuna,
  mapearCabecalho,
  gerarModelo,
  lerArquivo,
  carregarReferencias,
  validarRegistros,
};
