// Controller: Gestão › Patrimônio (fase 1 — cadastro)
//
// Painel, lista de bens, ficha, cadastro (inclusive em lote), edição,
// arquivos, cancelamento, etiquetas com QR code, importação por planilha e
// configurações do módulo. Permissões em services/patrimonio/regras.js.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const regras = require('../services/patrimonio/regras');
const acesso = require('../services/patrimonio/acesso');
const Bens = require('../services/patrimonio/bens');
const Importacao = require('../services/patrimonio/importacao');
const { gerarEtiquetas, qrSvg, urlDoBem } = require('../services/patrimonio/etiquetas');
const { gerarXlsx, ErroPlanilha } = require('../utils/planilha');
const { lerPaginacao, montarMeta } = require('../utils/paginacao');
const { query } = require('../config/database');
const { esperaJson } = require('../utils/requestType');

const { ErroPatrimonio } = regras;

const RAIZ = path.join(__dirname, '..');
const DIR_UPLOADS = path.join(RAIZ, 'public', 'uploads', 'patrimonio');
const DIR_ENTRADA = path.join(DIR_UPLOADS, '_entrada');
const DIR_IMPORTACAO = path.join(RAIZ, 'uploads', 'tmp', 'patrimonio-importacao');

// ── Formatação para as views ───────────────────────────────────────────────
const fmt = {
  moeda(v) {
    if (v == null || v === '') return '—';
    return Number(v).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
  },
  numero(v) {
    return v == null || v === '' ? '' : Number(v).toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  },
  data(v) {
    if (!v) return '—';
    const s = v instanceof Date ? `${v.getFullYear()}-${String(v.getMonth() + 1).padStart(2, '0')}-${String(v.getDate()).padStart(2, '0')}` : String(v).slice(0, 10);
    const [a, m, d] = s.split('-');
    return d && m && a ? `${d}/${m}/${a}` : '—';
  },
  dataInput(v) {
    if (!v) return '';
    if (v instanceof Date) return `${v.getFullYear()}-${String(v.getMonth() + 1).padStart(2, '0')}-${String(v.getDate()).padStart(2, '0')}`;
    return String(v).slice(0, 10);
  },
  dataHora(v) {
    if (!v) return '—';
    const d = new Date(v);
    return d.toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });
  },
  emenda(seq) {
    return seq ? `EMD-${String(seq).padStart(6, '0')}` : '';
  },
};

function urlBase(req) {
  return process.env.APP_URL || `${req.protocol}://${req.get('host')}`;
}

function comum(req, res, extra = {}) {
  return {
    user: req.user,
    regras,
    fmt,
    ctxPat: req.ctxPat,
    secaoPatrimonio: extra.secaoPatrimonio || '',
    ...extra,
  };
}

function negar(req, res, mensagem = 'Você não tem permissão para esta ação no Patrimônio.') {
  if (esperaJson(req)) return res.status(403).json({ success: false, message: mensagem });
  return res.status(403).render('error', { status: 403, title: 'Acesso negado - Nexus', message: mensagem, user: req.user });
}

function naoEncontrado(req, res) {
  if (esperaJson(req)) return res.status(404).json({ success: false, message: 'Bem não encontrado.' });
  return res.status(404).render('error', {
    status: 404,
    title: 'Bem não encontrado - Nexus',
    message: 'Não encontramos este bem, ou você não tem acesso a ele.',
    user: req.user,
  });
}

// Arquivos que o multer gravou nesta requisição (em _entrada)
function arquivosEnviados(req) {
  if (!req.files) return [];
  if (Array.isArray(req.files)) return req.files;
  return Object.values(req.files).flat();
}

function descartarEnviados(req) {
  for (const f of arquivosEnviados(req)) fs.promises.unlink(f.path).catch(() => {});
}

// Move os arquivos enviados para a pasta do bem e grava os registros.
// `bemIds`: o arquivo físico fica na pasta do primeiro bem e é vinculado a
// todos (cadastro em lote com a mesma nota fiscal).
async function guardarArquivos(db, req, bemIds, usuarioId) {
  const grupos = req.files && !Array.isArray(req.files) ? req.files : {};
  const tipos = { fotos: 'foto', nota_fiscal: 'nota_fiscal', documentos: 'documento', arquivo: null };
  const gravados = [];
  const destino = path.join(DIR_UPLOADS, String(bemIds[0]));
  if (Object.values(grupos).some(l => l && l.length)) await fs.promises.mkdir(destino, { recursive: true });
  for (const [campo, lista] of Object.entries(grupos)) {
    for (const f of lista) {
      let tipo = tipos[campo];
      if (campo === 'arquivo') tipo = ['foto', 'nota_fiscal', 'documento'].includes(req.body.tipo) ? req.body.tipo : 'documento';
      if (!tipo) continue;
      const final = path.join(destino, path.basename(f.path));
      await fs.promises.rename(f.path, final);
      const caminho = `uploads/patrimonio/${bemIds[0]}/${path.basename(f.path)}`;
      for (const id of bemIds) {
        await db.query(
          `INSERT INTO patrimonio_arquivos (bem_id, tipo, nome_original, caminho, tamanho, criado_por)
           VALUES ($1, $2, $3, $4, $5, $6)`,
          [id, tipo, String(f.originalname || 'arquivo').slice(0, 255), caminho, f.size || null, usuarioId]
        );
      }
      gravados.push({ tipo, nome: f.originalname, caminho });
    }
  }
  return gravados;
}

function ehImagem(f) {
  return /\.(jpe?g|png|gif|webp)$/i.test(f.originalname || '') && /^image\//.test(f.mimetype || '');
}

// Lê o formulário: devolve a entrada para validarBem e o nome do setor novo
function entradaDoFormulario(body) {
  const e = { ...body };
  let setorNovo = null;
  if (body.setor_id === 'novo') {
    setorNovo = regras.texto(body.setor_novo, 120);
    e.setor_id = null;
  }
  e.inalienavel = body.inalienavel === 'sim' || body.inalienavel === 'on' || body.inalienavel === 'true';
  return { entrada: e, setorNovo };
}

// Remove o erro "informe o setor" quando o setor será criado
function ajustarErrosSetor(erros, setorNovo) {
  if (!setorNovo) return erros;
  return erros.filter(m => m !== 'Informe o setor / sala.');
}

class PatrimonioController {
  // Middleware: contexto de acesso + bloqueio de quem não tem nada no módulo
  static async carregarContexto(req, res, next) {
    const ctx = await acesso.contexto(req);
    if (!regras.acessoAmplo(ctx) && !(await acesso.ehResponsavelDeAlgum(ctx))) {
      return negar(req, res, 'O módulo Patrimônio é restrito ao setor de Patrimônio, gestores de unidade, Contabilidade, Diretoria e responsáveis por bens.');
    }
    req.ctxPat = ctx;
    res.locals.ctxPat = ctx;
    next();
  }

  // ── Painel ───────────────────────────────────────────────────────────────
  static async painel(req, res) {
    const ctx = req.ctxPat;
    const unidades = await acesso.unidadesVisiveis(ctx);
    const unidadeId = regras.inteiro(req.query.unidade_id);
    const filtroUn = unidadeId && unidades.some(u => u.id === unidadeId) ? unidadeId : null;
    const Mov = require('../services/patrimonio/movimentacoes');
    const Inv = require('../services/patrimonio/inventarios');
    const [dados, pendencias, invAbertos, transito] = await Promise.all([
      Bens.painel(ctx, acesso.filtroVisibilidade, filtroUn),
      Mov.pendenciasDoUsuario({ query }, ctx),
      Inv.listar({ query }, ctx, { status: 'aberto', unidadeId: filtroUn }),
      Mov.listar({ query }, { tipo: 'transferencia', status: 'abertas', unidade_id: filtroUn }, ctx, { porPagina: 8, offset: 0 }),
    ]);
    res.render('patrimonio/painel', comum(req, res, {
      pendencias,
      invAbertos,
      transferencias: transito,
      title: 'Patrimônio - Nexus',
      secaoPatrimonio: 'painel',
      dados,
      unidades,
      unidadeFiltro: filtroUn,
    }));
  }

  // ── Lista ────────────────────────────────────────────────────────────────
  static async listar(req, res) {
    const ctx = req.ctxPat;
    const filtros = {
      busca: regras.texto(req.query.busca, 100) || '',
      unidade_id: req.query.unidade_id || '',
      setor_id: req.query.setor_id || '',
      categoria_id: req.query.categoria_id || '',
      origem: req.query.origem || '',
      instrumento: regras.texto(req.query.instrumento, 120) || '',
      situacao: req.query.situacao || 'ativos',
      responsavel_id: req.query.responsavel_id || '',
      etiqueta: req.query.etiqueta || '',
      pendencia: req.query.pendencia || '',
      garantia: req.query.garantia || '',
      ordem: req.query.ordem || 'plaqueta',
    };
    const pag = lerPaginacao(req, { padrao: 50 });
    const [linhas, unidades, categorias] = await Promise.all([
      Bens.listar(filtros, ctx, acesso.filtroVisibilidade, { ...pag, ordem: filtros.ordem }),
      acesso.unidadesVisiveis(ctx),
      Bens.categorias({ incluirInativas: true }),
    ]);
    const { itens, meta } = montarMeta(pag, linhas, '/patrimonio/bens', filtros);
    const hoje = new Date();
    for (const b of itens) {
      b.dep = regras.depreciacao({ valor: b.valor_aquisicao, residual: b.valor_residual, vidaUtil: b.vida_util_meses, dataAquisicao: b.data_aquisicao }, hoje);
      b.podeEtiqueta = regras.podeImprimirEtiqueta(ctx, b);
    }
    const setores = regras.inteiro(filtros.unidade_id) ? await Bens.setores(regras.inteiro(filtros.unidade_id), { incluirInativos: true }) : [];
    const responsaveis = regras.inteiro(filtros.unidade_id) ? await Bens.responsaveis(regras.inteiro(filtros.unidade_id)) : [];
    res.render('patrimonio/bens', comum(req, res, {
      title: 'Bens patrimoniais - Nexus',
      secaoPatrimonio: 'bens',
      bens: itens,
      meta,
      filtros,
      unidades,
      categorias,
      setores,
      responsaveis,
      podeEtiquetaAlgum: ctx.podeCadastrar || ctx.unidadesGestor.size > 0,
    }));
  }

  static async exportar(req, res) {
    const ctx = req.ctxPat;
    const filtros = { ...req.query };
    const bens = await Bens.listarParaExportar(filtros, ctx, acesso.filtroVisibilidade);
    const hoje = new Date();
    const cab = ['Plaqueta', 'Plaqueta anterior', 'Descrição', 'Categoria', 'Marca', 'Modelo', 'Nº de série',
      'Unidade', 'Setor / sala', 'Responsável', 'Centro de custo', 'Situação', 'Estado de conservação',
      'Forma de entrada', 'Fornecedor', 'NF número', 'NF data', 'NF chave', 'Data de aquisição', 'Valor de aquisição',
      'Garantia até', 'Contrato', 'Origem do recurso', 'Instrumento', 'Órgão concedente', 'Inalienável até',
      'Conta contábil', 'Vida útil (meses)', 'Valor residual', 'Depreciação acumulada', 'Valor líquido', 'Etiqueta impressa em'];
    const linhas = [cab];
    for (const b of bens) {
      const d = regras.depreciacao({ valor: b.valor_aquisicao, residual: b.valor_residual, vidaUtil: b.vida_util_meses, dataAquisicao: b.data_aquisicao_iso }, hoje);
      linhas.push([
        b.plaqueta, b.plaqueta_anterior, b.descricao, b.categoria_nome, b.marca, b.modelo, b.numero_serie,
        b.unidade_nome, b.setor_nome, b.responsavel_nome, [b.centro_custo_codigo, b.centro_custo_nome].filter(Boolean).join(' - '),
        regras.SITUACOES[b.situacao], regras.ESTADOS[b.estado_conservacao],
        regras.FORMAS_ENTRADA[b.forma_entrada], b.fornecedor_nome, b.nf_numero, b.nf_data ? fmt.data(b.nf_data) : '', b.nf_chave,
        fmt.data(b.data_aquisicao_iso), { v: Number(b.valor_aquisicao), moeda: true },
        b.garantia_ate ? fmt.data(b.garantia_ate) : '', b.contrato_codigo, regras.ORIGENS[b.origem_recurso], b.instrumento, b.orgao_concedente,
        b.inalienavel ? (b.inalienavel_ate ? fmt.data(b.inalienavel_ate) : 'Sim') : '',
        [b.conta_codigo, b.conta_nome].filter(Boolean).join(' - '), b.vida_util_meses,
        { v: Number(b.valor_residual), moeda: true }, { v: d.acumulada, moeda: true }, { v: d.liquido, moeda: true },
        b.etiqueta_impressa_em ? fmt.dataHora(b.etiqueta_impressa_em) : '',
      ]);
    }
    const buf = gerarXlsx([{ nome: 'Bens', linhas, larguras: cab.map((c, i) => ([2, 22, 24].includes(i) ? 34 : 16)) }]);
    const nome = `patrimonio-bens-${new Date().toISOString().slice(0, 10)}.xlsx`;
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${nome}"`);
    res.send(buf);
  }

  // ── Cadastro ─────────────────────────────────────────────────────────────
  static async _dadosFormulario(req, unidadeId) {
    const ctx = req.ctxPat;
    const unidades = ctx.verTudo
      ? (await query('SELECT id, nome FROM unidades WHERE ativo = true ORDER BY nome')).rows
      : await acesso.unidadesVisiveis(ctx);
    const un = regras.inteiro(unidadeId)
      || (unidades.some(u => u.id === req.unidadeSelecionada) ? req.unidadeSelecionada : (unidades[0] && unidades[0].id));
    const [categorias, fornecedores, opcoes] = await Promise.all([
      Bens.categorias(),
      Bens.fornecedores(),
      Bens.opcoesUnidade(un),
    ]);
    return { unidades, unidadeId: un, categorias, fornecedores, opcoes };
  }

  static async novo(req, res) {
    if (!req.ctxPat.podeCadastrar) return negar(req, res);
    const dados = await PatrimonioController._dadosFormulario(req, req.query.unidade_id);
    res.render('patrimonio/form', comum(req, res, {
      title: 'Novo bem - Patrimônio',
      secaoPatrimonio: 'bens',
      editando: false,
      bem: { unidade_id: dados.unidadeId, situacao: 'ativo', origem_recurso: 'proprio', forma_entrada: 'compra', estado_conservacao: 'novo' },
      erro: null,
      ...dados,
      campos: { tudo: true, contabil: true },
    }));
  }

  static async criar(req, res) {
    const ctx = req.ctxPat;
    if (!ctx.podeCadastrar) { descartarEnviados(req); return negar(req, res); }
    const enviados = req.files && !Array.isArray(req.files) ? req.files : {};
    const { entrada, setorNovo } = entradaDoFormulario(req.body);
    const quantidade = Math.min(regras.MAX_LOTE, Math.max(1, parseInt(req.body.quantidade, 10) || 1));

    const { valores: v, erros: errosBase } = regras.validarBem(entrada, { estrito: true });
    const erros = ajustarErrosSetor(errosBase, setorNovo);
    if (v.situacao && !regras.SITUACOES_EDITAVEIS.includes(v.situacao)) erros.push('Situação inicial inválida.');
    if (quantidade > 1 && v.numero_serie) erros.push('No cadastro em lote, deixe o nº de série em branco e preencha depois em cada ficha.');
    if (v.forma_entrada === 'compra' && !(enviados.nota_fiscal && enviados.nota_fiscal.length)) {
      erros.push('Para entrada por compra, anexe a nota fiscal (PDF ou imagem) na aba Anexos.');
    }
    const fotos = enviados.fotos || [];
    if (fotos.length > regras.MAX_FOTOS) erros.push(`Envie no máximo ${regras.MAX_FOTOS} fotos.`);
    if (fotos.some(f => !ehImagem(f))) erros.push('As fotos precisam ser imagens (JPG, PNG, GIF ou WEBP).');
    if (!erros.length) {
      const refs = await Bens.conferirReferencias({ ...v, setor_id: setorNovo ? null : v.setor_id });
      erros.push(...refs);
    }

    if (erros.length) {
      descartarEnviados(req);
      const dados = await PatrimonioController._dadosFormulario(req, v.unidade_id || req.body.unidade_id);
      return res.status(422).render('patrimonio/form', comum(req, res, {
        title: 'Novo bem - Patrimônio',
        secaoPatrimonio: 'bens',
        editando: false,
        bem: { ...req.body, inalienavel: entrada.inalienavel },
        erro: erros,
        avisoArquivos: arquivosEnviados(req).length > 0,
        ...dados,
        campos: { tudo: true, contabil: true },
      }));
    }

    let criados;
    try {
      criados = await Bens.transaction(async (db) => {
        if (setorNovo) v.setor_id = await Bens.garantirSetor(db, v.unidade_id, setorNovo);
        await Bens.aplicarPadroesCategoria(v, db);
        if (v.valor_residual > v.valor_aquisicao) v.valor_residual = v.valor_aquisicao;
        const bens = await Bens.criarBens(db, v, { quantidade, usuarioId: req.user.id, ip: req.ip });
        await guardarArquivos(db, req, bens.map(b => b.id), req.user.id);
        return bens;
      });
    } catch (err) {
      descartarEnviados(req);
      throw err;
    }

    const repetidas = await Bens.bensComChaveNF(v.nf_chave, criados.map(b => b.id));
    if (repetidas.length) {
      req.flash('warning', `Atenção: a chave desta nota fiscal já foi usada em ${repetidas.map(b => b.plaqueta).join(', ')}.`);
    }
    if (criados.length > 1) {
      req.flash('success', `${criados.length} bens cadastrados: ${criados[0].plaqueta} a ${criados[criados.length - 1].plaqueta}. Imprima as etiquetas antes de colocar os bens em uso.`);
      return res.redirect(`/patrimonio/bens?ordem=recentes&situacao=todas&busca=`);
    }
    req.flash('success', `Bem cadastrado com a plaqueta ${criados[0].plaqueta}. Imprima a etiqueta antes de colocá-lo em uso.`);
    res.redirect(`/patrimonio/bens/${encodeURIComponent(criados[0].plaqueta)}`);
  }

  // ── Ficha ────────────────────────────────────────────────────────────────
  static async _bemVisivel(req) {
    const bem = await Bens.buscarPorPlaqueta(req.params.plaqueta);
    if (!bem || !regras.podeVerBem(req.ctxPat, bem)) return null;
    return bem;
  }

  static async ficha(req, res) {
    const bem = await PatrimonioController._bemVisivel(req);
    if (!bem) return naoEncontrado(req, res);
    const ctx = req.ctxPat;
    const Mov = require('../services/patrimonio/movimentacoes');
    const Termos = require('../services/patrimonio/termos');
    const Inv = require('../services/patrimonio/inventarios');
    const [historico, arquivos, qr, repetidas, movs, termos, invConferir, invAberto] = await Promise.all([
      Bens.historico(bem.id).then(Bens.rotularHistorico),
      Bens.arquivos(bem.id),
      qrSvg(urlDoBem(urlBase(req), bem.plaqueta)),
      Bens.bensComChaveNF(bem.nf_chave, [bem.id]),
      Mov.doBem({ query }, bem.id),
      Termos.listar({ query }, { bemId: bem.id, limite: 20 }),
      Inv.abertoParaConferir({ query }, bem.unidade_id, req.user.id),
      query("SELECT numero FROM patrimonio_inventarios WHERE unidade_id = $1 AND status = 'aberto'", [bem.unidade_id]).then(r => r.rows[0] || null),
    ]);
    const movAberta = movs.find(m => regras.STATUS_MOV_ABERTOS.includes(m.status)) || null;
    const bloqueio = (tipo) => regras.bloqueioMovimentacao(bem, tipo, { movimentacaoAberta: movAberta && movAberta.numero, inventarioAberto: invAberto && invAberto.numero });
    const podeMov = (tipo) => regras.podeSolicitar(ctx, bem, tipo) && !bloqueio(tipo);
    const dep = regras.depreciacao({ valor: bem.valor_aquisicao, residual: bem.valor_residual, vidaUtil: bem.vida_util_meses, dataAquisicao: bem.data_aquisicao_iso });
    const pendencias = [];
    if (!bem.etiqueta_impressa_em && !regras.SITUACOES_INATIVAS.includes(bem.situacao)) pendencias.push('Etiqueta ainda não impressa: imprima e afixe antes de colocar o bem em uso.');
    if (bem.forma_entrada === 'compra' && !arquivos.some(a => a.tipo === 'nota_fiscal')) pendencias.push('Compra sem nota fiscal anexada.');
    if (bem.forma_entrada === 'compra' && (!bem.fornecedor_id || !bem.nf_numero)) pendencias.push('Compra sem fornecedor ou número da nota fiscal.');
    if (!bem.conta_contabil_id) pendencias.push('Sem conta contábil.');
    if (repetidas.length) pendencias.push(`A chave da nota fiscal também está em ${repetidas.map(b => b.plaqueta).join(', ')}.`);

    res.render('patrimonio/ficha', comum(req, res, {
      title: `${bem.plaqueta} - Patrimônio`,
      secaoPatrimonio: 'bens',
      bem,
      dep,
      historico,
      arquivos,
      fotos: arquivos.filter(a => a.tipo === 'foto'),
      qr,
      pendencias,
      movs,
      movAberta,
      invConferir,
      invAberto,
      termos: termos.map(t => ({ ...t, linkAssinar: t.assinatura && t.assinatura.token ? `/assinaturas-doc/assinar/${t.assinatura.token}` : null })),
      motivoBloqueio: regras.podeSolicitar(ctx, bem, 'transferencia') ? bloqueio('transferencia') : null,
      pode: {
        transferir: podeMov('transferencia'),
        mudar: podeMov('mudanca_interna'),
        manutencao: podeMov('manutencao'),
        baixa: podeMov('baixa'),
        termo: regras.podeAprovarNaUnidade(ctx, bem.unidade_id) && !regras.SITUACOES_INATIVAS.includes(bem.situacao),
        ocorrencia: regras.podeRegistrarOcorrencia(ctx, bem) && !regras.SITUACOES_INATIVAS.includes(bem.situacao),
        editar: ctx.podeCadastrar || ctx.podeEditarContabil,
        etiqueta: regras.podeImprimirEtiqueta(ctx, bem),
        arquivos: ctx.podeCadastrar,
        cancelar: ctx.podeCadastrar && bem.situacao !== 'cancelado' && bem.situacao !== 'baixado',
      },
      ativo: !regras.SITUACOES_INATIVAS.includes(bem.situacao),
    }));
  }

  static async qr(req, res) {
    const bem = await PatrimonioController._bemVisivel(req);
    if (!bem) return res.status(404).end();
    res.setHeader('Content-Type', 'image/svg+xml');
    res.setHeader('Cache-Control', 'private, max-age=3600');
    res.send(await qrSvg(urlDoBem(urlBase(req), bem.plaqueta)));
  }

  // ── Edição ───────────────────────────────────────────────────────────────
  static async editar(req, res) {
    const ctx = req.ctxPat;
    if (!ctx.podeCadastrar && !ctx.podeEditarContabil) return negar(req, res);
    const bem = await PatrimonioController._bemVisivel(req);
    if (!bem) return naoEncontrado(req, res);
    if (bem.situacao === 'cancelado') return negar(req, res, 'Cadastro cancelado não pode ser editado.');
    const dados = await PatrimonioController._dadosFormulario(req, bem.unidade_id);
    res.render('patrimonio/form', comum(req, res, {
      title: `Editar ${bem.plaqueta} - Patrimônio`,
      secaoPatrimonio: 'bens',
      editando: true,
      bem,
      erro: null,
      ...dados,
      campos: { tudo: ctx.podeCadastrar, contabil: ctx.podeEditarContabil },
    }));
  }

  static async atualizar(req, res) {
    const ctx = req.ctxPat;
    if (!ctx.podeCadastrar && !ctx.podeEditarContabil) return negar(req, res);
    const atual = await PatrimonioController._bemVisivel(req);
    if (!atual) return naoEncontrado(req, res);
    if (atual.situacao === 'cancelado' || atual.situacao === 'baixado') return negar(req, res, 'Bem baixado ou cancelado não pode ser editado.');

    // Parte do formulário que este usuário pode alterar; o resto vem do bem
    const base = {};
    for (const c of Bens.COLUNAS_BEM) base[c] = atual[c] instanceof Date ? fmt.dataInput(atual[c]) : atual[c];
    const { entrada: doForm, setorNovo: setorNovoForm } = entradaDoFormulario(req.body);
    let entrada;
    const setorNovo = null;
    void setorNovoForm;
    if (ctx.podeCadastrar) {
      entrada = { ...base, ...doForm };
      for (const c of regras.CAMPOS_LOCALIZACAO) entrada[c] = base[c];
    } else {
      entrada = { ...base };
      for (const c of regras.CAMPOS_CONTABEIS) if (c in req.body) entrada[c] = req.body[c];
    }

    const { valores: v, erros: errosBase } = regras.validarBem(entrada, { estrito: !atual.importado });
    const erros = ajustarErrosSetor(errosBase, setorNovo);
    if (!erros.length) erros.push(...await Bens.conferirReferencias({ ...v, setor_id: setorNovo ? null : v.setor_id }));
    if (v.vida_util_meses == null) v.vida_util_meses = atual.vida_util_meses;
    if (v.valor_residual == null) v.valor_residual = Number(atual.valor_residual);
    if (v.valor_residual > v.valor_aquisicao) erros.push('O valor residual não pode ser maior que o valor de aquisição.');

    if (erros.length) {
      const dados = await PatrimonioController._dadosFormulario(req, v.unidade_id || atual.unidade_id);
      return res.status(422).render('patrimonio/form', comum(req, res, {
        title: `Editar ${atual.plaqueta} - Patrimônio`,
        secaoPatrimonio: 'bens',
        editando: true,
        bem: { ...atual, ...req.body, inalienavel: ctx.podeCadastrar ? doForm.inalienavel : atual.inalienavel, id: atual.id, plaqueta: atual.plaqueta,
          unidade_id: atual.unidade_id, setor_id: atual.setor_id, responsavel_id: atual.responsavel_id, centro_custo_id: atual.centro_custo_id, situacao: atual.situacao },
        erro: erros,
        ...dados,
        campos: { tudo: ctx.podeCadastrar, contabil: ctx.podeEditarContabil },
      }));
    }

    await Bens.transaction(async (db) => {
      if (setorNovo) v.setor_id = await Bens.garantirSetor(db, v.unidade_id, setorNovo);
      const mudancas = {};
      const permitidas = ctx.podeCadastrar ? Bens.COLUNAS_BEM.filter(c => !regras.CAMPOS_LOCALIZACAO.includes(c)) : regras.CAMPOS_CONTABEIS;
      for (const c of permitidas) mudancas[c] = v[c];
      await Bens.atualizarBem(db, atual, mudancas, {
        usuarioId: req.user.id, ip: req.ip,
        evento: ctx.podeCadastrar ? 'edicao' : 'edicao_contabil',
        descricao: ctx.podeCadastrar ? 'Edição da ficha' : 'Edição dos dados contábeis',
      });
    });
    req.flash('success', 'Ficha atualizada.');
    res.redirect(`/patrimonio/bens/${encodeURIComponent(atual.plaqueta)}`);
  }

  // ── Arquivos ─────────────────────────────────────────────────────────────
  static async enviarArquivo(req, res) {
    const ctx = req.ctxPat;
    if (!ctx.podeCadastrar) { descartarEnviados(req); return negar(req, res); }
    const bem = await PatrimonioController._bemVisivel(req);
    if (!bem) { descartarEnviados(req); return naoEncontrado(req, res); }
    const lista = (req.files && req.files.arquivo) || [];
    const voltar = `/patrimonio/bens/${encodeURIComponent(bem.plaqueta)}#anexos`;
    if (!lista.length) { req.flash('error', 'Escolha um arquivo.'); return res.redirect(voltar); }
    const tipo = ['foto', 'nota_fiscal', 'documento'].includes(req.body.tipo) ? req.body.tipo : 'documento';
    if (tipo === 'foto') {
      const atuais = (await Bens.arquivos(bem.id)).filter(a => a.tipo === 'foto').length;
      if (lista.some(f => !ehImagem(f))) { descartarEnviados(req); req.flash('error', 'Foto precisa ser uma imagem (JPG, PNG, GIF ou WEBP).'); return res.redirect(voltar); }
      if (atuais + lista.length > regras.MAX_FOTOS) { descartarEnviados(req); req.flash('error', `O bem pode ter no máximo ${regras.MAX_FOTOS} fotos.`); return res.redirect(voltar); }
    }
    await Bens.transaction(async (db) => {
      const gravados = await guardarArquivos(db, req, [bem.id], req.user.id);
      await Bens.registrar(db, {
        bemId: bem.id, evento: 'anexo', usuarioId: req.user.id, ip: req.ip,
        descricao: `${regras.TIPOS_ARQUIVO[tipo]} anexada: ${gravados.map(g => g.nome).join(', ')}`,
      });
    });
    req.flash('success', 'Arquivo anexado.');
    res.redirect(voltar);
  }

  static async removerArquivo(req, res) {
    const ctx = req.ctxPat;
    if (!ctx.podeCadastrar) return negar(req, res);
    const bem = await PatrimonioController._bemVisivel(req);
    if (!bem) return naoEncontrado(req, res);
    const id = regras.inteiro(req.params.arquivoId);
    await Bens.transaction(async (db) => {
      const r = await db.query(
        'UPDATE patrimonio_arquivos SET ativo = false WHERE id = $1 AND bem_id = $2 AND ativo = true RETURNING tipo, nome_original',
        [id, bem.id]
      );
      if (r.rows[0]) {
        await Bens.registrar(db, {
          bemId: bem.id, evento: 'anexo_removido', usuarioId: req.user.id, ip: req.ip,
          descricao: `${regras.TIPOS_ARQUIVO[r.rows[0].tipo]} removida da ficha: ${r.rows[0].nome_original} (o arquivo continua guardado)`,
        });
      }
    });
    req.flash('success', 'Arquivo retirado da ficha.');
    res.redirect(`/patrimonio/bens/${encodeURIComponent(bem.plaqueta)}#anexos`);
  }

  // ── Cancelamento (não existe exclusão) ───────────────────────────────────
  static async cancelar(req, res) {
    const ctx = req.ctxPat;
    if (!ctx.podeCadastrar) return negar(req, res);
    const bem = await PatrimonioController._bemVisivel(req);
    if (!bem) return naoEncontrado(req, res);
    const motivo = regras.texto(req.body.motivo, 1000);
    const voltar = `/patrimonio/bens/${encodeURIComponent(bem.plaqueta)}`;
    if (!motivo || motivo.length < 10) {
      req.flash('error', 'Explique o motivo do cancelamento (pelo menos 10 caracteres).');
      return res.redirect(voltar);
    }
    if (['cancelado', 'baixado'].includes(bem.situacao)) {
      req.flash('error', 'Este bem já está fora das listas ativas.');
      return res.redirect(voltar);
    }
    await Bens.transaction(async (db) => {
      await db.query(
        `UPDATE patrimonio_bens SET situacao = 'cancelado', cancelado_em = NOW(), cancelado_por = $2,
                motivo_cancelamento = $3, atualizado_em = NOW() WHERE id = $1`,
        [bem.id, req.user.id, motivo]
      );
      await Bens.registrar(db, {
        bemId: bem.id, evento: 'cancelamento', usuarioId: req.user.id, ip: req.ip,
        descricao: `Cadastro cancelado: ${motivo}`, antes: { situacao: bem.situacao }, depois: { situacao: 'cancelado' },
      });
    });
    req.flash('success', `Cadastro ${bem.plaqueta} cancelado. A ficha e o histórico continuam disponíveis para consulta.`);
    res.redirect(voltar);
  }

  // ── Etiquetas ────────────────────────────────────────────────────────────
  static async etiquetas(req, res) {
    const ctx = req.ctxPat;
    let ids = req.body.ids || req.body['ids[]'] || [];
    if (!Array.isArray(ids)) ids = String(ids).split(',');
    const bens = (await Bens.porIds(ids, ctx, acesso.filtroVisibilidade))
      .filter(b => regras.podeImprimirEtiqueta(ctx, b) && !regras.SITUACOES_INATIVAS.includes(b.situacao));
    if (!bens.length) {
      req.flash('error', 'Selecione ao menos um bem ativo que você possa etiquetar.');
      return res.redirect(req.body.voltar && /^\/patrimonio(\/|$|\?)/.test(req.body.voltar) ? req.body.voltar : '/patrimonio/bens');
    }
    const titulo = await PatrimonioController._config('etiqueta_titulo', 'INSTITUTO SINERGIA');
    const pdf = await gerarEtiquetas(bens, { urlBase: urlBase(req), titulo });
    await Bens.transaction(async (db) => {
      await db.query(
        'UPDATE patrimonio_bens SET etiqueta_impressa_em = NOW(), etiqueta_impressa_por = $2 WHERE id = ANY($1::int[])',
        [bens.map(b => b.id), req.user.id]
      );
      for (const b of bens) {
        await Bens.registrar(db, {
          bemId: b.id, evento: 'etiqueta', usuarioId: req.user.id, ip: req.ip,
          descricao: bens.length > 1 ? `Etiqueta impressa (lote de ${bens.length})` : 'Etiqueta impressa',
        });
      }
    });
    const nome = bens.length === 1 ? `etiqueta-${bens[0].plaqueta}.pdf` : `etiquetas-${bens.length}.pdf`;
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="${nome}"`);
    res.send(pdf);
  }

  static async _config(chaveCfg, padrao) {
    const r = await query('SELECT valor FROM patrimonio_config WHERE chave = $1', [chaveCfg]);
    return (r.rows[0] && r.rows[0].valor) || padrao;
  }

  // ── Importação ───────────────────────────────────────────────────────────
  static async importar(req, res) {
    if (!req.ctxPat.podeCadastrar) return negar(req, res);
    res.render('patrimonio/importar', comum(req, res, {
      title: 'Importar planilha - Patrimônio',
      secaoPatrimonio: 'importar',
      colunas: Importacao.COLUNAS,
      erro: null,
      resultado: null,
    }));
  }

  static async modelo(req, res) {
    if (!req.ctxPat.podeCadastrar) return negar(req, res);
    const buf = await Importacao.gerarModelo();
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', 'attachment; filename="modelo-importacao-patrimonio.xlsx"');
    res.send(buf);
  }

  static async _validarArquivoImportacao(caminho) {
    const ext = path.extname(caminho).slice(1).toLowerCase();
    const buf = await fs.promises.readFile(caminho);
    const registros = Importacao.lerArquivo(buf, ext);
    const refs = await Importacao.carregarReferencias();
    return Importacao.validarRegistros(registros, refs);
  }

  static async importarPrevia(req, res) {
    if (!req.ctxPat.podeCadastrar) { descartarEnviados(req); return negar(req, res); }
    const f = req.file;
    const render = (status, extra) => res.status(status).render('patrimonio/importar', comum(req, res, {
      title: 'Importar planilha - Patrimônio', secaoPatrimonio: 'importar', colunas: Importacao.COLUNAS, erro: null, resultado: null, ...extra,
    }));
    if (!f) return render(400, { erro: 'Escolha a planilha (.xlsx ou .csv).' });

    // Guarda o arquivo fora de public/ até a confirmação; a sessão lembra qual
    // é, para ninguém confirmar a importação de outra pessoa.
    await fs.promises.mkdir(DIR_IMPORTACAO, { recursive: true });
    const ext = path.extname(f.path).slice(1).toLowerCase();
    const nome = `${crypto.randomBytes(16).toString('hex')}.${ext}`;
    const destino = path.join(DIR_IMPORTACAO, nome);
    await fs.promises.rename(f.path, destino);
    if (req.session.importacaoPatrimonio) {
      fs.promises.unlink(path.join(DIR_IMPORTACAO, path.basename(req.session.importacaoPatrimonio))).catch(() => {});
    }

    let linhas;
    try {
      linhas = await PatrimonioController._validarArquivoImportacao(destino);
    } catch (err) {
      fs.promises.unlink(destino).catch(() => {});
      delete req.session.importacaoPatrimonio;
      if (err instanceof ErroPatrimonio || err instanceof ErroPlanilha) return render(422, { erro: err.message });
      throw err;
    }
    const comErro = linhas.filter(l => l.erros.length);
    if (comErro.length) {
      fs.promises.unlink(destino).catch(() => {});
      delete req.session.importacaoPatrimonio;
    } else {
      req.session.importacaoPatrimonio = nome;
    }
    render(200, {
      resultado: {
        arquivo: f.originalname,
        linhas,
        total: linhas.length,
        comErro: comErro.length,
        comAviso: linhas.filter(l => !l.erros.length && l.avisos.length).length,
        valorTotal: linhas.reduce((s, l) => s + (Number(l.valores.valor_aquisicao) || 0), 0),
        setoresNovos: [...new Set(linhas.filter(l => l.setorNovo).map(l => `${l.resumo.unidade} › ${l.setorNovo}`))],
        podeConfirmar: comErro.length === 0,
      },
    });
  }

  static async importarConfirmar(req, res) {
    if (!req.ctxPat.podeCadastrar) return negar(req, res);
    const nome = req.session.importacaoPatrimonio;
    if (!nome || !/^[a-f0-9]{32}\.(xlsx|csv)$/.test(nome)) {
      req.flash('error', 'A prévia expirou. Envie a planilha de novo.');
      return res.redirect('/patrimonio/bens/importar');
    }
    const caminho = path.join(DIR_IMPORTACAO, nome);
    let linhas;
    try {
      linhas = await PatrimonioController._validarArquivoImportacao(caminho);
    } catch (err) {
      delete req.session.importacaoPatrimonio;
      if (err.code === 'ENOENT') { req.flash('error', 'A prévia expirou. Envie a planilha de novo.'); return res.redirect('/patrimonio/bens/importar'); }
      if (err instanceof ErroPatrimonio || err instanceof ErroPlanilha) { req.flash('error', err.message); return res.redirect('/patrimonio/bens/importar'); }
      throw err;
    }
    // Revalida na confirmação: algo pode ter mudado desde a prévia
    if (linhas.some(l => l.erros.length)) {
      req.flash('error', 'A planilha passou a ter erros (algum cadastro mudou desde a prévia). Envie de novo para ver a lista.');
      return res.redirect('/patrimonio/bens/importar');
    }
    const criados = await Bens.transaction(async (db) => {
      const todos = [];
      const setoresCache = new Map();
      for (const l of linhas) {
        const v = { ...l.valores };
        if (l.setorNovo) {
          const k = `${v.unidade_id}|${regras.chave(l.setorNovo)}`;
          if (!setoresCache.has(k)) setoresCache.set(k, await Bens.garantirSetor(db, v.unidade_id, l.setorNovo));
          v.setor_id = setoresCache.get(k);
        }
        await Bens.aplicarPadroesCategoria(v, db);
        if (v.valor_residual > v.valor_aquisicao) v.valor_residual = v.valor_aquisicao;
        const [b] = await Bens.criarBens(db, v, {
          usuarioId: req.user.id, ip: req.ip, importado: true,
          descricaoEvento: `Cadastro por importação de planilha (linha ${l.linha})`,
        });
        todos.push(b);
      }
      return todos;
    });
    delete req.session.importacaoPatrimonio;
    fs.promises.unlink(caminho).catch(() => {});
    req.flash('success', `${criados.length} bens importados: ${criados[0].plaqueta} a ${criados[criados.length - 1].plaqueta}. Próximo passo: imprimir as etiquetas.`);
    res.redirect('/patrimonio/bens?etiqueta=pendente&ordem=recentes');
  }

  // ── API do formulário ────────────────────────────────────────────────────
  static async apiOpcoes(req, res) {
    const ctx = req.ctxPat;
    if (!ctx.podeCadastrar && !ctx.podeEditarContabil) return res.status(403).json({ success: false });
    const id = regras.inteiro(req.query.unidade_id);
    res.json({ success: true, ...(await Bens.opcoesUnidade(id)) });
  }

  static async apiChaveNF(req, res) {
    let chave = null;
    try { chave = regras.lerChaveNF(req.query.chave); } catch (_) { return res.json({ success: true, bens: [] }); }
    const exceto = regras.inteiro(req.query.exceto);
    res.json({ success: true, bens: await Bens.bensComChaveNF(chave, exceto ? [exceto] : []) });
  }

  // ── Configurações ────────────────────────────────────────────────────────
  static async configuracoes(req, res) {
    const ctx = req.ctxPat;
    if (!ctx.podeConfigurar) return negar(req, res);
    const unidades = (await query('SELECT id, nome FROM unidades WHERE ativo = true ORDER BY nome')).rows;
    const unidadeId = regras.inteiro(req.query.unidade_id) || req.unidadeSelecionada || (unidades[0] && unidades[0].id);
    const [categorias, setores, prefixo, titulo, papeis, grupos, proximo] = await Promise.all([
      Bens.categorias({ incluirInativas: true }),
      unidadeId ? Bens.setores(unidadeId, { incluirInativos: true }) : [],
      Bens.prefixoPlaqueta(),
      PatrimonioController._config('etiqueta_titulo', 'INSTITUTO SINERGIA'),
      query(`SELECT pp.id, pp.papel, g.nome AS grupo_nome, u.nome AS unidade_nome,
                    (SELECT COUNT(*)::int FROM usuarios_grupos ug WHERE ug.grupo_id = g.id) AS membros
               FROM patrimonio_papeis pp JOIN grupos g ON g.id = pp.grupo_id JOIN unidades u ON u.id = g.unidade_id
              ORDER BY pp.papel, u.nome, g.nome`),
      ctx.podeGerenciarPapeis
        ? query(`SELECT g.id, g.nome, u.nome AS unidade_nome FROM grupos g JOIN unidades u ON u.id = g.unidade_id
                  WHERE g.ativo = true AND u.ativo = true ORDER BY u.nome, g.nome`)
        : { rows: [] },
      query("SELECT CASE WHEN is_called THEN last_value + 1 ELSE last_value END AS n FROM patrimonio_plaqueta_seq"),
    ]);
    res.render('patrimonio/configuracoes', comum(req, res, {
      title: 'Configurações - Patrimônio',
      secaoPatrimonio: 'configuracoes',
      categorias,
      setores,
      unidades,
      unidadeId,
      prefixo,
      tituloEtiqueta: titulo,
      proximaPlaqueta: regras.formatarPlaqueta(prefixo, proximo.rows[0].n),
      papeis: papeis.rows,
      grupos: grupos.rows,
    }));
  }

  static _voltarConfig(req, ancora) {
    const un = regras.inteiro(req.body.unidade_id);
    return `/patrimonio/configuracoes${un ? `?unidade_id=${un}` : ''}#${ancora}`;
  }

  static async salvarGeral(req, res) {
    if (!req.ctxPat.podeCadastrar) return negar(req, res);
    try {
      await Bens.definirPrefixo(req.body.prefixo, req.user.id);
      const titulo = regras.texto(req.body.etiqueta_titulo, 40);
      if (!titulo) throw new ErroPatrimonio('Informe o título da etiqueta.');
      await query(
        `INSERT INTO patrimonio_config (chave, valor, atualizado_por) VALUES ('etiqueta_titulo', $1, $2)
         ON CONFLICT (chave) DO UPDATE SET valor = EXCLUDED.valor, atualizado_por = EXCLUDED.atualizado_por, atualizado_em = NOW()`,
        [titulo, req.user.id]
      );
      req.flash('success', 'Configurações gerais salvas.');
    } catch (err) {
      if (!(err instanceof ErroPatrimonio)) throw err;
      req.flash('error', err.message);
    }
    res.redirect('/patrimonio/configuracoes#geral');
  }

  static async salvarCategoria(req, res) {
    const ctx = req.ctxPat;
    if (!ctx.podeEditarContabil) return negar(req, res);
    const id = regras.inteiro(req.params.id);
    const nome = regras.texto(req.body.nome, 120);
    const vida = regras.inteiro(req.body.vida_util_meses);
    let pct = null;
    try { pct = regras.lerValor(req.body.valor_residual_pct, 'Valor residual (%)'); } catch (e) { req.flash('error', e.message); return res.redirect('/patrimonio/configuracoes#categorias'); }
    const conta = regras.texto(req.body.conta_contabil_codigo, 50);
    if (!vida || vida > 1200) { req.flash('error', 'Vida útil deve ficar entre 1 e 1200 meses.'); return res.redirect('/patrimonio/configuracoes#categorias'); }
    if (pct == null || pct >= 100) { req.flash('error', 'Valor residual deve ficar entre 0% e 99,99%.'); return res.redirect('/patrimonio/configuracoes#categorias'); }
    try {
      if (id) {
        // Contabilidade altera só vida útil, residual e conta; nome só o Patrimônio
        if (ctx.podeCadastrar && nome) {
          await query(
            `UPDATE patrimonio_categorias SET nome = $2, vida_util_meses = $3, valor_residual_pct = $4, conta_contabil_codigo = $5, atualizado_em = NOW() WHERE id = $1`,
            [id, nome, vida, pct, conta]
          );
        } else {
          await query(
            `UPDATE patrimonio_categorias SET vida_util_meses = $2, valor_residual_pct = $3, conta_contabil_codigo = $4, atualizado_em = NOW() WHERE id = $1`,
            [id, vida, pct, conta]
          );
        }
        req.flash('success', 'Categoria atualizada. Os novos padrões valem para os próximos cadastros.');
      } else {
        if (!ctx.podeCadastrar) return negar(req, res);
        if (!nome) { req.flash('error', 'Informe o nome da categoria.'); return res.redirect('/patrimonio/configuracoes#categorias'); }
        await query(
          `INSERT INTO patrimonio_categorias (nome, vida_util_meses, valor_residual_pct, conta_contabil_codigo) VALUES ($1, $2, $3, $4)`,
          [nome, vida, pct, conta]
        );
        req.flash('success', `Categoria "${nome}" criada.`);
      }
    } catch (err) {
      if (err.code === '23505') req.flash('error', 'Já existe uma categoria com esse nome.');
      else throw err;
    }
    res.redirect('/patrimonio/configuracoes#categorias');
  }

  static async alternarCategoria(req, res) {
    if (!req.ctxPat.podeCadastrar) return negar(req, res);
    await query('UPDATE patrimonio_categorias SET ativo = NOT ativo, atualizado_em = NOW() WHERE id = $1', [regras.inteiro(req.params.id)]);
    req.flash('success', 'Categoria atualizada.');
    res.redirect('/patrimonio/configuracoes#categorias');
  }

  static async salvarSetor(req, res) {
    if (!req.ctxPat.podeCadastrar) return negar(req, res);
    const id = regras.inteiro(req.params.id);
    const unidadeId = regras.inteiro(req.body.unidade_id);
    const nome = regras.texto(req.body.nome, 120);
    if (!nome) { req.flash('error', 'Informe o nome do setor.'); return res.redirect(PatrimonioController._voltarConfig(req, 'setores')); }
    try {
      if (id) {
        await query('UPDATE patrimonio_setores SET nome = $2 WHERE id = $1', [id, nome]);
        req.flash('success', 'Setor renomeado.');
      } else {
        const u = await query('SELECT 1 FROM unidades WHERE id = $1 AND ativo = true', [unidadeId]);
        if (!u.rows.length) { req.flash('error', 'Escolha a unidade.'); return res.redirect('/patrimonio/configuracoes#setores'); }
        await Bens.garantirSetor({ query }, unidadeId, nome);
        req.flash('success', `Setor "${nome}" disponível na unidade.`);
      }
    } catch (err) {
      if (err.code === '23505') req.flash('error', 'Já existe um setor com esse nome na unidade.');
      else throw err;
    }
    res.redirect(PatrimonioController._voltarConfig(req, 'setores'));
  }

  static async alternarSetor(req, res) {
    if (!req.ctxPat.podeCadastrar) return negar(req, res);
    await query('UPDATE patrimonio_setores SET ativo = NOT ativo WHERE id = $1', [regras.inteiro(req.params.id)]);
    req.flash('success', 'Setor atualizado.');
    res.redirect(PatrimonioController._voltarConfig(req, 'setores'));
  }

  static async adicionarPapel(req, res) {
    if (!req.ctxPat.podeGerenciarPapeis) return negar(req, res);
    const papel = req.body.papel;
    const grupoId = regras.inteiro(req.body.grupo_id);
    if (!regras.PAPEIS[papel] || !grupoId) {
      req.flash('error', 'Escolha o papel e o grupo.');
      return res.redirect('/patrimonio/configuracoes#papeis');
    }
    await query(
      'INSERT INTO patrimonio_papeis (papel, grupo_id, criado_por) VALUES ($1, $2, $3) ON CONFLICT (papel, grupo_id) DO NOTHING',
      [papel, grupoId, req.user.id]
    );
    req.flash('success', 'Grupo vinculado ao papel.');
    res.redirect('/patrimonio/configuracoes#papeis');
  }

  static async removerPapel(req, res) {
    if (!req.ctxPat.podeGerenciarPapeis) return negar(req, res);
    await query('DELETE FROM patrimonio_papeis WHERE id = $1', [regras.inteiro(req.params.id)]);
    req.flash('success', 'Vínculo removido.');
    res.redirect('/patrimonio/configuracoes#papeis');
  }
}

PatrimonioController.fmt = fmt;
PatrimonioController.comum = comum;
PatrimonioController.negar = negar;
PatrimonioController.naoEncontrado = naoEncontrado;
PatrimonioController.urlBase = urlBase;
PatrimonioController.arquivosEnviados = arquivosEnviados;
PatrimonioController.descartarEnviados = descartarEnviados;
PatrimonioController.ehImagem = ehImagem;
PatrimonioController.DIR_PUBLICO = path.join(RAIZ, 'public', 'uploads');
PatrimonioController.DIR_ENTRADA = DIR_ENTRADA;
module.exports = PatrimonioController;
