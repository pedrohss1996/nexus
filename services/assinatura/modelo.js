// Assinatura digital — PDF a partir de um modelo (templates_pdf).
//
// Marcadores aceitos no HTML do modelo:
//   {{ASSINATURA:GRUPO:Nome}}       grupo, pelo nome
//   {{ASSINATURA:USUARIO:Nome}}     usuário, pelo nome
//   {{ASSINATURA:EXTERNO:Nome}}     externo cadastrado, pelo nome
//   {{ASSINATURA:EXTERNO_VAR:var}}  externo cujo nome vem do valor da variável
//   {{ASSINATURA:EXTERNO_ABERTO}}   externo em aberto (link próprio)
//   {{ASSINATURA:12}}  / {{ASSINATURA:U7}}   formatos antigos: grupo 12 / usuário 7
//   {{ASSINATURA:Nome}}             antigo: igual a GRUPO
//
// Cada marcador vira uma caixa de tamanho fixo. O PDF é gerado pelo mesmo
// renderizador dos documentos (utils/pdfGeneratorAdvanced) e a posição de cada
// caixa é lida do próprio PDF: dentro da caixa vai um texto invisível
// (ASSINMARK<n>X) cuja posição o pdf.js devolve. Assim a página e o ponto são
// os do PDF real, sem depender de estimar a paginação do navegador.

const { gerarPDF, substituirVariaveis, escaparHtml } = require('../../utils/pdfGeneratorAdvanced');

const RE_MARCADOR = /\{\{\s*ASSINATURA:([^{}]*?)\s*\}\}/g;
// Mesmo tamanho do carimbo (CARIMBO_PT), em px a 96 dpi: 435×94 px ≈ 326×70 pt
const CAIXA_PX = { w: 435, h: 94 };
const PX_PT = 0.75; // 96 dpi → 72 pt/pol
// Distância do topo da caixa até a linha de base do texto-marca (6px, line-height 6px)
const MARCA_TOPO_PT = 3.6;

function decodificarEntidades(s) {
  return String(s)
    .replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&amp;/g, '&')
    .replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim();
}

function interpretar(conteudo) {
  const v = decodificarEntidades(conteudo);
  let m;
  if ((m = v.match(/^U(\d+)$/i))) return { tipo: 'usuario', usuarioId: Number(m[1]) };
  if (/^\d+$/.test(v)) return { tipo: 'grupo', grupoId: Number(v) };
  if ((m = v.match(/^GRUPO:(.+)$/i))) return { tipo: 'grupo', nome: m[1].trim() };
  if ((m = v.match(/^USUARIO:(.+)$/i))) return { tipo: 'usuario', nome: m[1].trim() };
  if ((m = v.match(/^EXTERNO_VAR:(.+)$/i))) return { tipo: 'externo', variavel: m[1].trim() };
  if ((m = v.match(/^EXTERNO:(.+)$/i))) return { tipo: 'externo', nome: m[1].trim() };
  if (/^EXTERNO_ABERTO$/i.test(v)) return { tipo: 'aberto' };
  if (v) return { tipo: 'grupo', nome: v };
  return null;
}

// Marcadores na ordem em que aparecem
function lerMarcadores(html) {
  const lista = [];
  for (const m of String(html || '').matchAll(RE_MARCADOR)) {
    const info = interpretar(m[1]);
    if (info) lista.push({ bruto: m[0], ...info });
  }
  return lista;
}

// Tabelas que o editor antigo punha em volta do marcador saem (sobrariam bordas
// em volta da caixa)
function desembrulhar(html) {
  let atual = String(html || '');
  let anterior;
  do {
    anterior = atual;
    atual = atual.replace(
      /<table\b[^>]*>(?:(?!<table\b)[\s\S])*?(\{\{\s*ASSINATURA:[^{}]*\}\})(?:(?!<table\b)[\s\S])*?<\/table>/gi,
      '<p>$1</p>'
    );
  } while (atual !== anterior);
  return atual;
}

// Variáveis do formulário + remoção das não preenchidas (sem tocar nos marcadores)
// Um valor digitado com "{{ASSINATURA:...}}" não pode virar marcador: as chaves
// dos valores são quebradas antes da troca.
function aplicarVariaveis(html, variaveis) {
  const seguros = {};
  for (const [k, v] of Object.entries(variaveis || {})) {
    seguros[k] = v == null ? v : String(v).replace(/\{/g, '{\u200b').replace(/\}/g, '\u200b}');
  }
  return substituirVariaveis(html, seguros).replace(/\{\{(?!\s*ASSINATURA:)[^{}]*\}\}/g, '');
}

function caixaHtml(indice, rotulo) {
  return `<span data-assin="${indice}" style="position:relative;display:inline-block;box-sizing:border-box;`
    + `width:${CAIXA_PX.w}px;height:${CAIXA_PX.h}px;border:1px dashed #cbd5e1;border-radius:4px;`
    + `padding:14px 8px 4px;vertical-align:top;break-inside:avoid;page-break-inside:avoid;`
    + `font-family:Arial,Helvetica,sans-serif;font-size:9pt;line-height:1.3;color:#94a3b8;text-align:left;">`
    + `<span style="position:absolute;left:0;top:0;font-size:6px;line-height:6px;color:#fff;white-space:nowrap;">ASSINMARK${indice}X</span>`
    + `Assinatura — ${escaparHtml(rotulo)}</span>`;
}

// Troca cada marcador pela caixa (na ordem); rotulos[i] é o texto da caixa i
function trocarMarcadores(html, rotulos) {
  let i = 0;
  return String(html).replace(RE_MARCADOR, (bruto, conteudo) => {
    if (!interpretar(conteudo)) return '';
    const idx = i++;
    return caixaHtml(idx, rotulos[idx] || 'Assinatura');
  });
}

// Lê do PDF a posição de cada texto-marca → campo normalizado (0..1, topo-esquerda)
async function localizarCaixas(pdfBytes, total) {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const tarefa = pdfjs.getDocument({ data: new Uint8Array(pdfBytes), verbosity: 0, disableFontFace: true });
  const doc = await tarefa.promise;
  const achados = new Array(total).fill(null);
  try {
    for (let p = 1; p <= doc.numPages; p++) {
      const page = await doc.getPage(p);
      const [x0, y0, x1, y1] = page.view;
      const W = x1 - x0;
      const H = y1 - y0;
      const tc = await page.getTextContent();
      for (const item of tc.items) {
        const str = item.str || '';
        for (const m of str.matchAll(/ASSINMARK(\d+)X/g)) {
          const idx = Number(m[1]);
          if (idx >= total || achados[idx]) continue;
          const largura = Number(item.width) || 0;
          const x = item.transform[4] + (str.length ? (m.index / str.length) * largura : 0) - x0;
          const yBase = item.transform[5] - y0;
          const topo = yBase + MARCA_TOPO_PT;
          achados[idx] = {
            pagina: p,
            normX: x / W,
            normY: (H - topo) / H,
            normW: (CAIXA_PX.w * PX_PT) / W,
            normH: (CAIXA_PX.h * PX_PT) / H,
          };
        }
      }
    }
    return { paginas: doc.numPages, caixas: achados };
  } finally {
    await tarefa.destroy();
  }
}

// Marcadores do modelo depois das variáveis, na mesma ordem usada na geração
function marcadoresDoModelo(htmlModelo, variaveis) {
  return lerMarcadores(aplicarVariaveis(desembrulhar(htmlModelo), variaveis));
}

/**
 * Gera o PDF do modelo com as caixas de assinatura e devolve onde cada uma ficou.
 * @param {string} htmlModelo   conteudo_html do templates_pdf
 * @param {object} variaveis    valores do formulário
 * @param {string[]} rotulos    texto de cada caixa, na ordem de lerMarcadores()
 * @returns {Promise<{ pdf: Buffer, paginas: number, caixas: (object|null)[] }>}
 */
async function gerarPdfDoModelo(htmlModelo, variaveis, rotulos = []) {
  const comVariaveis = aplicarVariaveis(desembrulhar(htmlModelo), variaveis);
  const marcadores = lerMarcadores(comVariaveis);
  const html = trocarMarcadores(comVariaveis, rotulos);
  const r = await gerarPDF({ templateHTML: html, variaveis: {}, retornarBuffer: true });
  const { paginas, caixas } = await localizarCaixas(r.buffer, marcadores.length);
  return { pdf: r.buffer, paginas, caixas };
}

module.exports = {
  lerMarcadores, marcadoresDoModelo, interpretar, desembrulhar, aplicarVariaveis, trocarMarcadores, localizarCaixas,
  gerarPdfDoModelo, CAIXA_PX, RE_MARCADOR,
};
