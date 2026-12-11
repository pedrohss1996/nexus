// Patrimônio: relatórios (fase 3) e fechamento mensal da depreciação
//
// Cada relatório sai na tela, em Excel e em PDF a partir da mesma estrutura
// (services/patrimonio/relatorios.js). O gestor de unidade vê só as suas.

const regras = require('../services/patrimonio/regras');
const acesso = require('../services/patrimonio/acesso');
const Bens = require('../services/patrimonio/bens');
const Rel = require('../services/patrimonio/relatorios');
const Inv = require('../services/patrimonio/inventarios');
const PC = require('./PatrimonioController');
const { gerarXlsx } = require('../utils/planilha');
const { gerarPdfTabela, formatar } = require('../utils/pdfTabela');
const { query } = require('../config/database');

const { ErroPatrimonio } = regras;
const { comum, negar } = PC;

const FILTROS = ['unidade_id', 'categoria_id', 'origem', 'de', 'ate', 'competencia', 'dias', 'inventario_id', 'tipo'];

function lerFiltros(q) {
  const f = {};
  for (const k of FILTROS) {
    const v = regras.texto(q[k], 40);
    if (v) f[k] = v;
  }
  return f;
}

function nomeArquivo(rel, ext) {
  const base = regras.semAcento(rel.titulo).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60) || 'relatorio';
  return `${base}-${new Date().toISOString().slice(0, 10)}.${ext}`;
}

// Planilha: título, filtros, cabeçalho, linhas (grupos e subtotais como linhas)
function paraXlsx(rel) {
  const n = rel.colunas.length;
  const vazio = () => Array(n).fill('');
  const linhas = [rel.colunas.map(c => c.titulo)];
  for (const l of rel.linhas) {
    if (Array.isArray(l)) linhas.push(l.map((v, i) => (rel.colunas[i] && rel.colunas[i].tipo === 'data' && v ? formatar(v, 'data') : v)));
    else if (l.grupo) { const g = vazio(); g[0] = l.grupo; linhas.push(g); }
    else if (l.subtotal) linhas.push(l.subtotal);
  }
  if (rel.totais) linhas.push(rel.totais);
  const info = [[rel.titulo], [rel.subtitulo || ''], [rel.filtros || ''], ...(rel.observacao ? [[rel.observacao]] : [])];
  return gerarXlsx([
    { nome: 'Relatório', linhas, larguras: rel.colunas.map(c => Math.max(10, Math.round((c.peso || 1) * 14))) },
    { nome: 'Sobre', linhas: info, larguras: [120], cabecalho: false },
  ]);
}

class PatrimonioRelatorioController {
  static async indice(req, res) {
    const ctx = req.ctxPat;
    if (!regras.podeVerRelatorios(ctx)) return negar(req, res, 'Relatórios: setor de Patrimônio, Contabilidade, Diretoria e gestores de unidade.');
    const d = new Date();
    const anterior = new Date(d.getFullYear(), d.getMonth() - 1, 1);
    res.render('patrimonio/relatorios', comum(req, res, {
      title: 'Relatórios - Patrimônio',
      secaoPatrimonio: 'relatorios',
      relatorios: Rel.RELATORIOS,
      fechamentos: await Rel.fechamentos(),
      podeFechar: regras.podeFecharDepreciacao(ctx),
      competenciaSugerida: `${anterior.getFullYear()}-${String(anterior.getMonth() + 1).padStart(2, '0')}`,
    }));
  }

  static async ver(req, res) {
    const ctx = req.ctxPat;
    if (!regras.podeVerRelatorios(ctx)) return negar(req, res, 'Relatórios: setor de Patrimônio, Contabilidade, Diretoria e gestores de unidade.');
    const tipo = req.params.tipo;
    if (!Rel.RELATORIOS[tipo]) return res.status(404).render('error', { status: 404, title: 'Relatório não encontrado', message: 'Relatório não encontrado.', user: req.user });
    const filtros = lerFiltros(req.query);
    const rel = await Rel.gerar(tipo, ctx, filtros);
    const titulo = await PC._config('etiqueta_titulo', 'INSTITUTO SINERGIA');
    rel.instituicao = titulo;

    if (req.query.formato === 'xlsx') {
      res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      res.setHeader('Content-Disposition', `attachment; filename="${nomeArquivo(rel, 'xlsx')}"`);
      return res.send(paraXlsx(rel));
    }
    if (req.query.formato === 'pdf') {
      const pdf = await gerarPdfTabela(rel);
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `inline; filename="${nomeArquivo(rel, 'pdf')}"`);
      return res.send(pdf);
    }

    const [unidades, categorias, inventarios] = await Promise.all([
      acesso.unidadesVisiveis(ctx),
      Bens.categorias({ incluirInativas: true }),
      tipo === 'inventario' ? Inv.listar({ query }, ctx, {}) : [],
    ]);
    const { de, ate } = Rel.periodo(filtros);
    const exportar = new URLSearchParams(filtros).toString();
    res.render('patrimonio/relatorio', comum(req, res, {
      title: `${rel.titulo} - Patrimônio`,
      secaoPatrimonio: 'relatorios',
      tipo,
      def: Rel.RELATORIOS[tipo],
      rel,
      filtros,
      periodo: { de, ate },
      unidades,
      categorias,
      inventarios,
      exportar,
      formatar,
      podeFechar: tipo === 'depreciacao' && regras.podeFecharDepreciacao(ctx),
    }));
  }

  static async fechar(req, res) {
    const ctx = req.ctxPat;
    if (!regras.podeFecharDepreciacao(ctx)) return negar(req, res, 'Só a Contabilidade fecha a competência da depreciação.');
    const comp = regras.texto(req.body.competencia, 10);
    try {
      const r = await Bens.transaction(db => Rel.fecharCompetencia(db, { ctx, usuarioId: req.user.id, ip: req.ip }, comp));
      req.flash('success', `Competência ${r.competencia.slice(5, 7)}/${r.competencia.slice(0, 4)} fechada: ${r.bens} bens, depreciação de ${formatar(r.total, 'moeda')}. Os valores ficam congelados.`);
      return res.redirect(`/patrimonio/relatorios/depreciacao?competencia=${r.competencia.slice(0, 7)}`);
    } catch (err) {
      if (!(err instanceof ErroPatrimonio) && err.code !== '23505') throw err;
      req.flash('error', err.code === '23505' ? 'Esta competência já está fechada.' : err.message);
      return res.redirect('/patrimonio/relatorios#depreciacao');
    }
  }

  static async reabrir(req, res) {
    const ctx = req.ctxPat;
    if (!regras.podeFecharDepreciacao(ctx)) return negar(req, res, 'Só a Contabilidade reabre a competência da depreciação.');
    try {
      const comp = await Bens.transaction(db => Rel.reabrirCompetencia(db, { ctx, usuarioId: req.user.id, ip: req.ip }, req.body.competencia, req.body.motivo));
      req.flash('success', `Competência ${comp.slice(5, 7)}/${comp.slice(0, 4)} reaberta. Feche de novo depois das correções.`);
    } catch (err) {
      if (!(err instanceof ErroPatrimonio)) throw err;
      req.flash('error', err.message);
    }
    return res.redirect('/patrimonio/relatorios#depreciacao');
  }
}

module.exports = PatrimonioRelatorioController;
