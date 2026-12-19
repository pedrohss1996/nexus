// Anexos do processo: ordem definida pelo usuário, PDF único e ZIP.
//
// A ordem fica em anexos.ordem (migration 036). O PDF único junta, na ordem
// recebida, os PDFs e as imagens (JPG/PNG); o que não dá para converter sem um
// editor de escritório (Word, Excel, ZIP...) fica listado na última página.
const fs = require('fs');
const path = require('path');
const { PDFDocument, StandardFonts, rgb } = require('pdf-lib');
const { zipSync } = require('fflate');
const { query, transaction } = require('../config/database');
const { segmentosDe, localizarArquivo } = require('../middlewares/servirUploads');

class ErroAnexo extends Error {}

// Anexos ativos do processo, na ordem definida (antigos sem ordem vão ao fim)
async function listar(processoId) {
  const r = await query(
    `SELECT a.*, u.nome AS enviado_por_nome
       FROM anexos a LEFT JOIN usuarios u ON u.id = a.criado_por
      WHERE a.processo_id = $1 AND COALESCE(a.ativo, true) = true
      ORDER BY a.ordem NULLS LAST, a.criado_em, a.id`,
    [processoId]
  );
  return r.rows;
}

// Próxima posição livre (novos anexos vão para o fim da lista)
async function proximaOrdem(cliente, processoId) {
  const r = await cliente.query(
    'SELECT COALESCE(MAX(ordem), 0) + 1 AS prox FROM anexos WHERE processo_id = $1',
    [processoId]
  );
  return Number(r.rows[0].prox);
}

// Lê "3,1,2" (ou array) e devolve ids inteiros únicos, na ordem recebida
function lerIds(v) {
  const lista = Array.isArray(v) ? v : String(v || '').split(',');
  const vistos = new Set();
  return lista.map(x => parseInt(x, 10)).filter(n => Number.isInteger(n) && n > 0 && !vistos.has(n) && vistos.add(n));
}

// Salva a nova ordem. Precisa trazer exatamente os anexos ativos do processo:
// evita gravar ordem parcial se outra pessoa anexou/removeu enquanto isso.
async function reordenar(processoId, ids) {
  const ativos = (await listar(processoId)).map(a => a.id);
  const pedidos = lerIds(ids);
  if (pedidos.length !== ativos.length || !ativos.every(id => pedidos.includes(id))) {
    throw new ErroAnexo('A lista de anexos mudou. Recarregue a página e ordene de novo.');
  }
  await transaction(async (c) => {
    for (let i = 0; i < pedidos.length; i++) {
      await c.query('UPDATE anexos SET ordem = $1 WHERE id = $2 AND processo_id = $3', [i + 1, pedidos[i], processoId]);
    }
  });
}

// Anexos na ordem pedida (a da tela). Sem ids, usa a ordem salva.
// Ids de outro processo ou removidos são ignorados.
async function naOrdem(processoId, ids) {
  const todos = await listar(processoId);
  const pedidos = lerIds(ids);
  if (!pedidos.length) return todos;
  const porId = new Map(todos.map(a => [a.id, a]));
  const escolhidos = pedidos.map(id => porId.get(id)).filter(Boolean);
  // Os que não vieram na lista (anexados depois de abrir a tela) vão ao fim
  todos.forEach(a => { if (!pedidos.includes(a.id)) escolhidos.push(a); });
  return escolhidos;
}

// Arquivo no disco, procurado do mesmo jeito que o link /uploads/... é
// servido (public/uploads ou uploads/, que no servidor pode ser um volume).
// Usa o caminho gravado; sem ele, processos/<nome_arquivo>.
function caminhoDoArquivo(anexo) {
  const tentativas = [];
  const caminho = String(anexo.caminho || '');
  if (caminho.startsWith('/uploads/')) tentativas.push(caminho.slice('/uploads'.length));
  if (anexo.nome_arquivo) tentativas.push('/processos/' + path.basename(anexo.nome_arquivo));
  for (const t of tentativas) {
    const partes = segmentosDe(t);
    const fisico = partes && localizarArquivo(partes);
    if (fisico) return fisico;
  }
  return null;
}

function extensao(anexo) {
  return path.extname(anexo.nome_original || anexo.nome_arquivo || '').toLowerCase();
}

// Como o anexo entra no PDF único: 'pdf', 'jpg', 'png' ou null (não entra)
function tipoParaPdf(anexo) {
  const ext = extensao(anexo);
  const mime = String(anexo.tipo || '').toLowerCase();
  if (ext === '.pdf' || mime === 'application/pdf') return 'pdf';
  if (['.jpg', '.jpeg'].includes(ext) || mime === 'image/jpeg') return 'jpg';
  if (ext === '.png' || mime === 'image/png') return 'png';
  return null;
}

// Texto seguro para as fontes padrão do PDF (WinAnsi): mantém acentos do
// português e troca o resto por "?"
function textoPdf(s) {
  return String(s || '').replace(/[^\x20-\x7E\u00A0-\u00FF]/g, '?');
}

const A4 = [595.28, 841.89];

// Junta os anexos num PDF só. Devolve { buffer, incluidos, ignorados }.
const lerDoDisco = (a) => {
  const fisico = caminhoDoArquivo(a);
  if (!fisico) return Promise.reject(new Error('arquivo não encontrado: ' + (a.caminho || a.nome_arquivo)));
  return fs.promises.readFile(fisico);
};

async function gerarPdfUnico(anexos, { titulo, lerArquivo = lerDoDisco } = {}) {
  const saida = await PDFDocument.create();
  saida.setTitle(textoPdf(titulo || 'Anexos do processo'));
  saida.setProducer('Nexus');
  const incluidos = [];
  const ignorados = [];

  for (const a of anexos) {
    const nome = a.nome_original || a.nome_arquivo;
    const tipo = tipoParaPdf(a);
    if (!tipo) { ignorados.push({ nome, motivo: 'formato não convertido em PDF' }); continue; }
    let bytes;
    try {
      bytes = await lerArquivo(a);
    } catch (e) {
      ignorados.push({ nome, motivo: 'arquivo não encontrado no servidor' });
      continue;
    }
    try {
      if (tipo === 'pdf') {
        const origem = await PDFDocument.load(bytes, { ignoreEncryption: true });
        const paginas = await saida.copyPages(origem, origem.getPageIndices());
        paginas.forEach(p => saida.addPage(p));
      } else {
        const img = tipo === 'jpg' ? await saida.embedJpg(bytes) : await saida.embedPng(bytes);
        // Página A4 na orientação da imagem, com margem de 1,5 cm
        const deitada = img.width > img.height;
        const [w, h] = deitada ? [A4[1], A4[0]] : A4;
        const margem = 42.5;
        const escala = Math.min((w - 2 * margem) / img.width, (h - 2 * margem) / img.height, 1);
        const iw = img.width * escala;
        const ih = img.height * escala;
        const pagina = saida.addPage([w, h]);
        pagina.drawImage(img, { x: (w - iw) / 2, y: (h - ih) / 2, width: iw, height: ih });
      }
      incluidos.push(nome);
    } catch (e) {
      ignorados.push({ nome, motivo: 'arquivo danificado ou protegido' });
    }
  }

  if (!incluidos.length) {
    console.warn('PDF único sem páginas:', JSON.stringify(ignorados.slice(0, 5)));
    const motivos = new Set(ignorados.map(i => i.motivo));
    if (motivos.size === 1 && motivos.has('arquivo não encontrado no servidor')) {
      throw new ErroAnexo('Os arquivos dos anexos não foram encontrados no servidor.');
    }
    if (motivos.size === 1 && motivos.has('formato não convertido em PDF')) {
      throw new ErroAnexo('Nenhum anexo pode entrar no PDF: só PDFs e imagens JPG/PNG são juntados.');
    }
    throw new ErroAnexo('Não foi possível juntar os anexos: ' + [...motivos].join('; ') + '.');
  }

  // Última página: o que ficou de fora, para ninguém achar que está completo
  if (ignorados.length) {
    const fonte = await saida.embedFont(StandardFonts.Helvetica);
    const negrito = await saida.embedFont(StandardFonts.HelveticaBold);
    let pagina = saida.addPage(A4);
    let y = A4[1] - 60;
    pagina.drawText('Arquivos não incluídos neste PDF', { x: 50, y, size: 14, font: negrito, color: rgb(0.1, 0.1, 0.1) });
    y -= 22;
    pagina.drawText(textoPdf('Baixe-os separadamente na aba Anexos do processo (ou no arquivo ZIP).'), { x: 50, y, size: 10, font: fonte, color: rgb(0.35, 0.35, 0.35) });
    y -= 26;
    for (const i of ignorados) {
      if (y < 60) { pagina = saida.addPage(A4); y = A4[1] - 60; }
      const nome = textoPdf(i.nome);
      const linha = '• ' + (nome.length > 92 ? nome.slice(0, 91) + '…' : nome);
      pagina.drawText(linha, { x: 50, y, size: 10.5, font: fonte, color: rgb(0.1, 0.1, 0.1) });
      pagina.drawText(textoPdf(i.motivo), { x: 62, y: y - 13, size: 9, font: fonte, color: rgb(0.45, 0.45, 0.45) });
      y -= 32;
    }
  }

  return { buffer: Buffer.from(await saida.save()), incluidos, ignorados };
}

// Nome seguro dentro do ZIP, numerado na ordem: "01 - Termo.pdf"
function nomeNoZip(anexo, i, total) {
  const largura = String(total).length < 2 ? 2 : String(total).length;
  const base = String(anexo.nome_original || anexo.nome_arquivo || 'arquivo')
    .replace(/[\\/:*?"<>|\x00-\x1F]/g, '_').trim().slice(0, 150) || 'arquivo';
  return `${String(i + 1).padStart(largura, '0')} - ${base}`;
}

// ZIP com todos os anexos, numerados na ordem. Arquivo sumido do disco vira
// uma nota de texto em vez de derrubar o download inteiro.
async function gerarZip(anexos, { lerArquivo = lerDoDisco } = {}) {
  const entradas = {};
  const faltando = [];
  for (let i = 0; i < anexos.length; i++) {
    const a = anexos[i];
    try {
      const bytes = await lerArquivo(a);
      entradas[nomeNoZip(a, i, anexos.length)] = [new Uint8Array(bytes), { level: 6 }];
    } catch (e) {
      faltando.push(a.nome_original || a.nome_arquivo);
    }
  }
  if (!Object.keys(entradas).length) throw new ErroAnexo('Nenhum arquivo encontrado para compactar.');
  if (faltando.length) {
    entradas['LEIA-ME - arquivos faltando.txt'] = new TextEncoder().encode(
      'Estes anexos não foram encontrados no servidor:\r\n\r\n' + faltando.map(n => '- ' + n).join('\r\n') + '\r\n'
    );
  }
  return Buffer.from(zipSync(entradas));
}

module.exports = {
  ErroAnexo,
  listar,
  proximaOrdem,
  lerIds,
  reordenar,
  naOrdem,
  tipoParaPdf,
  caminhoDoArquivo,
  nomeNoZip,
  gerarPdfUnico,
  gerarZip
};
