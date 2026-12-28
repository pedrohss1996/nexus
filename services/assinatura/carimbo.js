// Assinatura digital — carimbo de cada campo assinado (pdf-lib).
//
// O PDF final é sempre regerado a partir do ORIGINAL: original + carimbos de
// todos os campos assinados (+ selo, em selo.js). Nunca se carimba sobre um PDF
// já selado — qualquer alteração depois do selo o invalida.

const { PDFDocument, StandardFonts, rgb, degrees, PDFName, PDFString } = require('pdf-lib');
const { rectParaPagina } = require('./geometria');
const { mascararCpf } = require('./cripto');
const { textoLocal } = require('./geo');

const TEXTO_LEGAL = 'Assinatura eletrônica simples – Lei 14.063/2020, art. 4º, I';
// pt de branco em volta da caixa: cobre a borda tracejada da caixa do modelo.
// A posição vem do próprio PDF (exata), então a folga é pequena — uma folga
// grande apagaria o texto vizinho.
const FOLGA_BRANCO = 2;
const PAD = 2;
const ENTRELINHA = 1.25;
const FONTE_MIN = 4;
// Tamanho padrão do texto (como nos carimbos de outros sistemas): todas as
// linhas usam este tamanho; só a que não couber na largura diminui sozinha.
const FONTE_MAX = 7.5;
// Tamanho do carimbo completo (7 linhas em 7,5 pt; a linha da lei é a mais
// larga, ~190 pt, com folga para nome/cargo longos): tamanho padrão do campo.
const CARIMBO_PT = { w: 210, h: 70 };
const ROTULO_CODIGO = 'Código de verificação: ';

// As fontes padrão do PDF (Helvetica) só codificam WinAnsi. Caracteres fora
// dele (emoji, ideogramas) fariam o pdf-lib lançar erro — viram "?".
const EXTRA_WINANSI = new Set('€‚ƒ„…†‡ˆ‰Š‹ŒŽ‘’“”•–—˜™š›œžŸ');
function paraWinAnsi(texto) {
  return Array.from(String(texto == null ? '' : texto).normalize('NFC').replace(/[\r\n\t]+/g, ' '))
    .map(ch => {
      const c = ch.codePointAt(0);
      return (c >= 0x20 && c <= 0x7e) || (c >= 0xa0 && c <= 0xff) || EXTRA_WINANSI.has(ch) ? ch : '?';
    })
    .join('');
}

function formatarDataHora(dt) {
  if (!dt) return '';
  return new Date(dt).toLocaleString('pt-BR', {
    timeZone: 'America/Sao_Paulo', day: '2-digit', month: '2-digit', year: 'numeric',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
  }).replace(',', '');
}

// Linhas do carimbo, nesta ordem; linhas vazias são omitidas.
// estilo: 'negrito' | 'normal' | 'cinza' | 'codigo' (o código é o link da verificação)
// "IP: 200.1.2.3 · Goiânia/GO" (sem localização: só o IP)
function linhaIp(campo) {
  const ip = String(campo.ip || '').replace(/^::ffff:/i, '');
  if (!ip) return '';
  const local = textoLocal(campo);
  return local ? `IP: ${ip} · ${local}` : `IP: ${ip}`;
}

function linhasCarimbo(campo, urlVerificacao) {
  const cpf = mascararCpf(campo.assinado_por_cpf);
  return [
    { texto: campo.assinado_por_nome, estilo: 'negrito' },
    { texto: campo.assinado_por_cargo, estilo: 'normal' },
    { texto: cpf ? `CPF: ${cpf}` : '', estilo: 'normal' },
    { texto: campo.data_hora ? `Data/Hora: ${formatarDataHora(campo.data_hora)}` : '', estilo: 'normal' },
    { texto: linhaIp(campo), estilo: 'normal' },
    { texto: campo.codigo_verificacao ? `${ROTULO_CODIGO}${campo.codigo_verificacao}` : '', estilo: 'codigo', url: urlVerificacao || null },
    { texto: TEXTO_LEGAL, estilo: 'cinza' },
  ]
    .map(l => ({ ...l, texto: paraWinAnsi(String(l.texto || '').trim()) }))
    .filter(l => l.texto);
}

// Tamanho base: o padrão, reduzido só se as linhas não couberem na altura
function tamanhoFonte(linhas, alturaUtil) {
  if (!linhas.length) return FONTE_MAX;
  return Math.max(FONTE_MIN, Math.min(FONTE_MAX, alturaUtil / (linhas.length * ENTRELINHA)));
}

// Tamanho de uma linha: o base, ou menor se ela for mais larga que a caixa
function tamanhoLinha(base, larguraUtil, larguraA1pt) {
  return larguraA1pt > 0 ? Math.max(FONTE_MIN, Math.min(base, larguraUtil / larguraA1pt)) : base;
}

// Corta com "…" o que não couber nem no tamanho mínimo
function caber(texto, fonte, tamanho, largura) {
  if (fonte.widthOfTextAtSize(texto, tamanho) <= largura) return texto;
  let t = texto;
  while (t.length > 1 && fonte.widthOfTextAtSize(t + '…', tamanho) > largura) t = t.slice(0, -1);
  return t + '…';
}

const CORES = {
  negrito: rgb(0.07, 0.07, 0.07),
  normal: rgb(0.15, 0.15, 0.15),
  cinza: rgb(0.42, 0.42, 0.42),
  link: rgb(0.1, 0.3, 0.75),
  codigo: rgb(0.15, 0.15, 0.15),
};

function adicionarLink(pdfDoc, page, r, url) {
  const annot = pdfDoc.context.obj({
    Type: 'Annot',
    Subtype: 'Link',
    Rect: [r.x, r.y, r.x + r.w, r.y + r.h],
    Border: [0, 0, 0],
    A: { Type: 'Action', S: 'URI', URI: PDFString.of(url) },
  });
  const ref = pdfDoc.context.register(annot);
  const existentes = page.node.lookup(PDFName.of('Annots'));
  if (existentes && existentes.push) existentes.push(ref);
  else page.node.set(PDFName.of('Annots'), pdfDoc.context.obj([ref]));
}

function desenharCarimbo(pdfDoc, page, campo, fontes, urlVerificacao) {
  const r = rectParaPagina(page, {
    normX: Number(campo.norm_x), normY: Number(campo.norm_y), normW: Number(campo.norm_w), normH: Number(campo.norm_h),
  });
  const linhas = linhasCarimbo(campo, urlVerificacao);
  const fonteDe = (l) => (l.estilo === 'negrito' ? fontes.negrito : fontes.normal);

  // 1. Branco cobrindo a caixa + folga (apaga o placeholder impresso)
  page.drawRectangle({
    x: r.x - FOLGA_BRANCO, y: r.y - FOLGA_BRANCO, width: r.w + 2 * FOLGA_BRANCO, height: r.h + 2 * FOLGA_BRANCO,
    color: rgb(1, 1, 1),
  });

  if (r.rot === 0) {
    // 3. Fonte de tamanho fixo, bloco a partir do topo da caixa
    const lw = r.w - 2 * PAD;
    const lh = r.h - 2 * PAD;
    const tam = tamanhoFonte(linhas, lh);
    const passo = tam * ENTRELINHA;
    let y = r.y + r.h - PAD - tam;
    for (const l of linhas) {
      const f = fonteDe(l);
      const t = tamanhoLinha(tam, lw, f.widthOfTextAtSize(l.texto, 1));
      const texto = caber(l.texto, f, t, lw);
      if (l.estilo === 'codigo' && l.url && texto === l.texto && texto.startsWith(paraWinAnsi(ROTULO_CODIGO))) {
        // "Código de verificação: " normal + código azul sublinhado, clicável
        const rotulo = paraWinAnsi(ROTULO_CODIGO);
        const codigo = texto.slice(rotulo.length);
        const x0 = r.x + PAD + f.widthOfTextAtSize(rotulo, t);
        const wc = f.widthOfTextAtSize(codigo, t);
        page.drawText(rotulo, { x: r.x + PAD, y, size: t, font: f, color: CORES.normal });
        page.drawText(codigo, { x: x0, y, size: t, font: f, color: CORES.link });
        page.drawLine({ start: { x: x0, y: y - t * 0.15 }, end: { x: x0 + wc, y: y - t * 0.15 }, thickness: 0.4, color: CORES.link });
        adicionarLink(pdfDoc, page, { x: x0 - 1, y: y - t * 0.3, w: wc + 2, h: t * 1.25 }, l.url);
      } else {
        page.drawText(texto, { x: r.x + PAD, y, size: t, font: f, color: CORES[l.estilo] || CORES.normal });
      }
      y -= passo;
    }
  } else {
    // 4. Página rotacionada: tudo numa linha, girada para ficar de pé na tela
    const texto = linhas.map(l => l.texto).join(' · ');
    const vertical = r.rot === 90 || r.rot === 270;
    const comprimento = (vertical ? r.h : r.w) - 2 * PAD;
    const espessura = (vertical ? r.w : r.h) - 2 * PAD;
    const tam = Math.max(FONTE_MIN, Math.min(FONTE_MAX, espessura * 0.6,
      comprimento / Math.max(1, fontes.normal.widthOfTextAtSize(texto, 1))));
    const t = caber(texto, fontes.normal, tam, comprimento);
    const pos = {
      90: { x: r.x + r.w / 2 + tam / 3, y: r.y + PAD },
      180: { x: r.x + r.w - PAD, y: r.y + r.h / 2 + tam / 3 },
      270: { x: r.x + r.w / 2 - tam / 3, y: r.y + r.h - PAD },
    }[r.rot];
    page.drawText(t, { ...pos, size: tam, font: fontes.normal, color: CORES.normal, rotate: degrees(r.rot) });
  }

  // 5. Página girada: o texto vai numa linha só; o link cobre a caixa
  if (urlVerificacao && r.rot !== 0) adicionarLink(pdfDoc, page, r, urlVerificacao);
}

/**
 * Regera o PDF: original + carimbo de cada campo assinado.
 * @param {Buffer|Uint8Array} original
 * @param {object[]} campos  linhas de assin_campo (só as 'assinado' são desenhadas)
 * @param {(codigo:string)=>string} urlDe  URL pública de verificação do código
 * @returns {Promise<Buffer>}
 */
async function carimbarPdf(original, campos, urlDe) {
  const pdfDoc = await PDFDocument.load(original, { updateMetadata: false });
  const fontes = {
    normal: await pdfDoc.embedFont(StandardFonts.Helvetica),
    negrito: await pdfDoc.embedFont(StandardFonts.HelveticaBold),
  };
  const paginas = pdfDoc.getPages();
  for (const c of campos || []) {
    if (c.status !== 'assinado') continue;
    const page = paginas[Number(c.pagina) - 1];
    if (!page) continue;
    desenharCarimbo(pdfDoc, page, c, fontes, c.codigo_verificacao && urlDe ? urlDe(c.codigo_verificacao) : null);
  }
  return Buffer.from(await pdfDoc.save({ useObjectStreams: false }));
}

// PDF com criptografia só de permissões (abre sem senha, mas proíbe editar/
// copiar — comum em PDFs exportados por sistemas): o pdf-lib recusa. O fork
// @cantoo/pdf-lib decifra com a senha de abertura vazia e as páginas são
// copiadas para um PDF novo, sem criptografia. Se o PDF pede senha para
// abrir, lança erro.
async function desprotegerPdf(bytes) {
  const { PDFDocument: PDFDecifravel } = require('@cantoo/pdf-lib');
  const opcoes = { password: '', updateMetadata: false, throwOnInvalidObject: false, warnOnInvalidObjects: false };
  const doc = await PDFDecifravel.load(bytes, opcoes);
  if (doc.isEncrypted) throw new Error('senha de abertura');
  const novo = await PDFDecifravel.create({ updateMetadata: false });
  for (const p of await novo.copyPages(doc, doc.getPageIndices())) novo.addPage(p);
  return Buffer.from(await novo.save({ useObjectStreams: false }));
}

function erroPdf(msg) {
  const err = new Error(msg);
  err.status = 400;
  return err;
}

/**
 * Valida um PDF enviado e conta as páginas. Lança erro amigável se inválido.
 * @returns {{ paginas: number, bytes: Buffer }} bytes: o PDF a guardar (sem a
 *   proteção de permissões, se havia)
 */
async function lerPdf(bytes) {
  let doc;
  try {
    doc = await PDFDocument.load(bytes, { updateMetadata: false });
  } catch (e) {
    if (!/encrypt/i.test(e.message)) throw erroPdf('O arquivo não é um PDF válido.');
    try {
      bytes = await desprotegerPdf(bytes);
      doc = await PDFDocument.load(bytes, { updateMetadata: false });
    } catch (_) {
      throw erroPdf('O PDF pede senha para abrir. Envie uma versão sem senha.');
    }
  }
  const paginas = doc.getPageCount();
  if (!paginas) throw erroPdf('O arquivo não é um PDF válido.');
  return { paginas, bytes: Buffer.from(bytes) };
}

module.exports = { CARIMBO_PT, TEXTO_LEGAL, paraWinAnsi, formatarDataHora, linhasCarimbo, tamanhoFonte, tamanhoLinha, carimbarPdf, lerPdf };
