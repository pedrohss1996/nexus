// Patrimônio: etiquetas em PDF (50 × 25 mm) e QR code
//
// Uma etiqueta por página, no tamanho da etiqueta patrimonial padrão: é o
// formato que as impressoras térmicas de etiqueta esperam. O QR code é
// desenhado como vetor (quadrados), então sai nítido em qualquer resolução.

const PDFDocument = require('pdfkit');
const QRCode = require('qrcode');

const MM = 72 / 25.4;
const LARGURA = 50 * MM;
const ALTURA = 25 * MM;

// Endereço gravado no QR code: abre a ficha do bem (exige login)
function urlDoBem(base, plaqueta) {
  return `${String(base).replace(/\/+$/, '')}/patrimonio/bens/${encodeURIComponent(plaqueta)}`;
}

// QR code como SVG (para a ficha na tela)
async function qrSvg(texto) {
  return QRCode.toString(texto, { type: 'svg', errorCorrectionLevel: 'M', margin: 1 });
}

function desenharQr(doc, texto, x, y, tamanho) {
  const qr = QRCode.create(texto, { errorCorrectionLevel: 'M' });
  const n = qr.modules.size;
  const passo = tamanho / n;
  doc.save().fillColor('#000');
  for (let lin = 0; lin < n; lin++) {
    for (let col = 0; col < n; col++) {
      if (qr.modules.get(lin, col)) {
        // Sobreposição mínima evita linhas brancas entre módulos no PDF
        doc.rect(x + col * passo, y + lin * passo, passo + 0.05, passo + 0.05);
      }
    }
  }
  doc.fill().restore();
}

// Corta o texto para caber em `linhas` linhas da largura dada
function ajustarTexto(doc, texto, largura, linhas) {
  const palavras = String(texto || '').split(/\s+/).filter(Boolean);
  const saida = [];
  let atual = '';
  for (const p of palavras) {
    const teste = atual ? `${atual} ${p}` : p;
    if (doc.widthOfString(teste) <= largura) { atual = teste; continue; }
    if (atual) saida.push(atual);
    atual = p;
    if (saida.length === linhas) break;
  }
  if (saida.length < linhas && atual) saida.push(atual);
  const usadas = saida.join(' ').split(/\s+/).filter(Boolean).length;
  if (usadas < palavras.length && saida.length) {
    let ultima = saida[saida.length - 1];
    while (ultima && doc.widthOfString(`${ultima}…`) > largura) ultima = ultima.slice(0, -1);
    saida[saida.length - 1] = `${ultima.trimEnd()}…`;
  }
  return saida.slice(0, linhas);
}

/**
 * Gera o PDF das etiquetas.
 * @param {Array<{plaqueta, descricao}>} bens
 * @param {object} opcoes { urlBase, titulo }
 * @returns {Promise<Buffer>}
 */
function gerarEtiquetas(bens, { urlBase, titulo = 'INSTITUTO SINERGIA' } = {}) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: [LARGURA, ALTURA], margin: 0, autoFirstPage: false, info: { Title: 'Etiquetas patrimoniais' } });
    const partes = [];
    doc.on('data', (c) => partes.push(c));
    doc.on('end', () => resolve(Buffer.concat(partes)));
    doc.on('error', reject);

    const margem = 1.8 * MM;
    const qrTam = ALTURA - 2 * margem;
    const xTexto = margem + qrTam + 1.8 * MM;
    const larguraTexto = LARGURA - xTexto - margem;

    for (const bem of bens) {
      doc.addPage({ size: [LARGURA, ALTURA], margin: 0 });
      desenharQr(doc, urlDoBem(urlBase, bem.plaqueta), margem, margem, qrTam);

      let y = margem + 0.3 * MM;
      doc.fillColor('#000').font('Helvetica-Bold').fontSize(5.2);
      doc.text(ajustarTexto(doc, String(titulo).toUpperCase(), larguraTexto, 1)[0] || '', xTexto, y, { width: larguraTexto, lineBreak: false });
      y += 6;
      doc.font('Helvetica').fontSize(4.4).fillColor('#333');
      doc.text('PATRIMÔNIO', xTexto, y, { width: larguraTexto, characterSpacing: 0.6, lineBreak: false });
      y += 7;

      // Número da plaqueta: o maior texto que couber na largura
      doc.font('Helvetica-Bold').fillColor('#000');
      let tam = 9.5;
      doc.fontSize(tam);
      while (tam > 6 && doc.widthOfString(bem.plaqueta) > larguraTexto) { tam -= 0.5; doc.fontSize(tam); }
      doc.text(bem.plaqueta, xTexto, y, { width: larguraTexto, lineBreak: false });
      y += tam + 2.5;

      doc.font('Helvetica').fontSize(4.8).fillColor('#000');
      for (const linha of ajustarTexto(doc, bem.descricao, larguraTexto, 2)) {
        doc.text(linha, xTexto, y, { width: larguraTexto, lineBreak: false });
        y += 5.6;
      }

      doc.font('Helvetica-Oblique').fontSize(3.8).fillColor('#444');
      doc.text('Não remova esta etiqueta', xTexto, ALTURA - margem - 4.2, { width: larguraTexto, lineBreak: false });
    }
    doc.end();
  });
}

module.exports = { gerarEtiquetas, qrSvg, urlDoBem, LARGURA_MM: 50, ALTURA_MM: 25 };
