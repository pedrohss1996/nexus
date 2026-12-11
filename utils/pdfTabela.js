// Relatório tabular em PDF (pdfkit), A4 paisagem
//
// rel = {
//   titulo, subtitulo, instituicao, filtros: 'texto dos filtros',
//   colunas: [{ titulo, peso = 1, alinhar: 'left'|'right', tipo: 'texto'|'moeda'|'numero'|'data' }],
//   linhas: [ [celulas...] | { grupo: 'Título do grupo' } | { subtotal: [celulas...] } ],
//   totais: [celulas...] | null,
//   observacao: 'texto no fim'
// }
// Células de moeda/número vão como número; o PDF formata. O cabeçalho da
// tabela se repete a cada página.

const PDFDocument = require('pdfkit');

const MARGEM = 28;

function formatar(v, tipo) {
  if (v == null || v === '') return '';
  if (tipo === 'moeda') return Number(v).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
  if (tipo === 'numero') return Number(v).toLocaleString('pt-BR');
  if (tipo === 'data') {
    const s = v instanceof Date ? v.toISOString().slice(0, 10) : String(v).slice(0, 10);
    const [a, m, d] = s.split('-');
    return d ? `${d}/${m}/${a}` : s;
  }
  return String(v);
}

function gerarPdfTabela(rel) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', layout: 'landscape', margins: { top: MARGEM, bottom: MARGEM, left: MARGEM, right: MARGEM }, bufferPages: true });
    const partes = [];
    doc.on('data', c => partes.push(c));
    doc.on('end', () => resolve(Buffer.concat(partes)));
    doc.on('error', reject);

    const largura = doc.page.width - MARGEM * 2;
    const soma = rel.colunas.reduce((s, c) => s + (c.peso || 1), 0);
    const larg = rel.colunas.map(c => (largura * (c.peso || 1)) / soma);
    const PAD = 3;
    const FONTE = 7.5;
    const limite = () => doc.page.height - MARGEM - 16;

    const cabecalhoPagina = () => {
      doc.font('Helvetica-Bold').fontSize(7).fillColor('#1e3a6e').text(String(rel.instituicao || '').toUpperCase(), MARGEM, MARGEM, { characterSpacing: 1 });
      doc.font('Helvetica-Bold').fontSize(13).fillColor('#111').text(rel.titulo, MARGEM, doc.y + 1);
      if (rel.subtitulo) doc.font('Helvetica').fontSize(8.5).fillColor('#444').text(rel.subtitulo, MARGEM, doc.y + 1);
      if (rel.filtros) doc.font('Helvetica').fontSize(7.5).fillColor('#666').text(rel.filtros, MARGEM, doc.y + 1, { width: largura });
      doc.moveTo(MARGEM, doc.y + 4).lineTo(MARGEM + largura, doc.y + 4).lineWidth(1).strokeColor('#1e3a6e').stroke();
      doc.y += 8;
      cabecalhoTabela();
    };

    const cabecalhoTabela = () => {
      doc.font('Helvetica-Bold').fontSize(FONTE);
      const h = Math.max(...rel.colunas.map((c, i) => doc.heightOfString(c.titulo, { width: larg[i] - PAD * 2 }))) + PAD * 2;
      const y = doc.y;
      doc.rect(MARGEM, y, largura, h).fill('#eef2f8');
      let x = MARGEM;
      rel.colunas.forEach((c, i) => {
        doc.fillColor('#222').text(c.titulo, x + PAD, y + PAD, { width: larg[i] - PAD * 2, align: c.alinhar || (['moeda', 'numero'].includes(c.tipo) ? 'right' : 'left') });
        x += larg[i];
      });
      doc.y = y + h;
    };

    const linha = (celulas, { negrito = false, fundo = null } = {}) => {
      doc.font(negrito ? 'Helvetica-Bold' : 'Helvetica').fontSize(FONTE);
      const textos = rel.colunas.map((c, i) => formatar(celulas[i], c.tipo));
      const h = Math.max(...textos.map((t, i) => doc.heightOfString(t || ' ', { width: larg[i] - PAD * 2 }))) + PAD * 2;
      if (doc.y + h > limite()) { doc.addPage(); cabecalhoPagina(); }
      const y = doc.y;
      if (fundo) doc.rect(MARGEM, y, largura, h).fill(fundo);
      let x = MARGEM;
      textos.forEach((t, i) => {
        const c = rel.colunas[i];
        doc.fillColor('#111').text(t, x + PAD, y + PAD, { width: larg[i] - PAD * 2, align: c.alinhar || (['moeda', 'numero'].includes(c.tipo) ? 'right' : 'left') });
        x += larg[i];
      });
      doc.moveTo(MARGEM, y + h).lineTo(MARGEM + largura, y + h).lineWidth(0.4).strokeColor('#dddddd').stroke();
      doc.y = y + h;
    };

    const grupo = (texto) => {
      doc.font('Helvetica-Bold').fontSize(8.5);
      const h = doc.heightOfString(texto, { width: largura - PAD * 2 }) + PAD * 2 + 2;
      if (doc.y + h + 14 > limite()) { doc.addPage(); cabecalhoPagina(); }
      const y = doc.y + 2;
      doc.fillColor('#1e3a6e').text(texto, MARGEM + PAD, y + PAD, { width: largura - PAD * 2 });
      doc.y = y + h;
    };

    cabecalhoPagina();
    if (!rel.linhas.length) {
      doc.font('Helvetica').fontSize(9).fillColor('#666').text('Nenhum registro com os filtros escolhidos.', MARGEM, doc.y + 10);
    }
    for (const l of rel.linhas) {
      if (Array.isArray(l)) linha(l);
      else if (l.grupo) grupo(l.grupo);
      else if (l.subtotal) linha(l.subtotal, { negrito: true, fundo: '#f6f7f9' });
    }
    if (rel.totais) linha(rel.totais, { negrito: true, fundo: '#e3e9f3' });
    if (rel.observacao) {
      doc.font('Helvetica').fontSize(7).fillColor('#666');
      if (doc.y + 30 > limite()) doc.addPage();
      doc.text(rel.observacao, MARGEM, doc.y + 8, { width: largura });
    }

    // Rodapé: emissão e paginação
    const paginas = doc.bufferedPageRange();
    const emissao = new Date().toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' });
    for (let i = 0; i < paginas.count; i++) {
      doc.switchToPage(paginas.start + i);
      doc.page.margins.bottom = 0; // sem isso o texto no rodapé abriria uma página nova
      doc.font('Helvetica').fontSize(6.5).fillColor('#888')
        .text(`Emitido em ${emissao} · Nexus › Patrimônio · Página ${i + 1} de ${paginas.count}`, MARGEM, doc.page.height - MARGEM - 6, { width: largura, align: 'right', lineBreak: false });
    }
    doc.end();
  });
}

module.exports = { gerarPdfTabela, formatar };
