// Utilitário: planilhas .xlsx (leitura e escrita) e CSV
//
// Um .xlsx é um zip de arquivos XML. Para o que o sistema precisa — gerar uma
// planilha simples (cabeçalho em negrito, valores em reais) e ler a primeira
// aba de uma planilha preenchida pelo usuário — basta o fflate (zip, sem
// dependências). Bibliotecas completas como o exceljs trazem dependências com
// vulnerabilidades conhecidas e muito código que não usamos.
//
// Texto vai como "inlineStr": nunca é interpretado como fórmula, então um valor
// começando com "=" exportado do sistema não vira fórmula no Excel.

const { zipSync, unzipSync, strToU8, strFromU8 } = require('fflate');

class ErroPlanilha extends Error {}

const LIMITE_DESCOMPACTADO = 40 * 1024 * 1024; // por arquivo interno
const MAX_LINHAS = 20000;

// ── Escrita ────────────────────────────────────────────────────────────────
function escXml(s) {
  return String(s)
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F￾￿]/g, '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function letraColuna(i) {
  let s = '';
  let n = i + 1;
  while (n > 0) {
    const m = (n - 1) % 26;
    s = String.fromCharCode(65 + m) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
}

function indiceColuna(letras) {
  let n = 0;
  for (const ch of letras) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

// Estilos: 0 normal, 1 cabeçalho, 2 moeda, 3 texto com quebra
const ESTILOS = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
<numFmts count="1"><numFmt numFmtId="164" formatCode="#,##0.00"/></numFmts>
<fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts>
<fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FFDCE6F9"/><bgColor indexed="64"/></patternFill></fill></fills>
<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>
<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
<cellXfs count="4"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1"/><xf numFmtId="164" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0" applyAlignment="1"><alignment wrapText="1" vertical="top"/></xf></cellXfs>
<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>
</styleSheet>`;

// Célula: valor simples (string/número/null) ou { v, moeda: true } / { v, quebra: true }
function celulaXml(ref, celula, estiloLinha) {
  const obj = celula !== null && typeof celula === 'object' && !(celula instanceof Date) ? celula : { v: celula };
  const v = obj.v;
  if (v == null || v === '') return '';
  let s = estiloLinha;
  if (!s && obj.moeda) s = 2;
  if (!s && obj.quebra) s = 3;
  const attrS = s ? ` s="${s}"` : '';
  if (typeof v === 'number' && Number.isFinite(v)) return `<c r="${ref}"${attrS}><v>${v}</v></c>`;
  return `<c r="${ref}" t="inlineStr"${attrS}><is><t xml:space="preserve">${escXml(v)}</t></is></c>`;
}

function abaXml({ linhas, larguras = [], cabecalho = true }) {
  const cols = larguras.length
    ? `<cols>${larguras.map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`).join('')}</cols>`
    : '';
  const vista = cabecalho
    ? '<sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>'
    : '<sheetViews><sheetView workbookViewId="0"/></sheetViews>';
  const dados = linhas.map((linha, r) => {
    const estilo = cabecalho && r === 0 ? 1 : 0;
    const celulas = (linha || []).map((c, i) => celulaXml(`${letraColuna(i)}${r + 1}`, c, estilo)).join('');
    return `<row r="${r + 1}">${celulas}</row>`;
  }).join('');
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">${vista}${cols}<sheetData>${dados}</sheetData></worksheet>`;
}

// abas: [{ nome, linhas: [[...]], larguras?: [n], cabecalho?: bool }]
function gerarXlsx(abas) {
  const nomes = abas.map((a, i) => escXml(String(a.nome || `Planilha${i + 1}`).replace(/[\\/?*[\]:]/g, ' ').slice(0, 31)));
  const arquivos = {
    '[Content_Types].xml': strToU8(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>${abas.map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join('')}</Types>`),
    '_rels/.rels': strToU8(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`),
    'xl/workbook.xml': strToU8(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>${nomes.map((n, i) => `<sheet name="${n}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('')}</sheets></workbook>`),
    'xl/_rels/workbook.xml.rels': strToU8(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${abas.map((_, i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join('')}<Relationship Id="rId${abas.length + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`),
    'xl/styles.xml': strToU8(ESTILOS),
  };
  abas.forEach((a, i) => { arquivos[`xl/worksheets/sheet${i + 1}.xml`] = strToU8(abaXml(a)); });
  return Buffer.from(zipSync(arquivos, { level: 6 }));
}

// ── Leitura ────────────────────────────────────────────────────────────────
function decodificarXml(s) {
  return String(s)
    .replace(/_x([0-9A-Fa-f]{4})_/g, (_, h) => String.fromCharCode(parseInt(h, 16)))
    .replace(/&#x([0-9A-Fa-f]+);/g, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(parseInt(d, 10)))
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

// Texto de um <si> ou <is>: concatena todos os <t>, ignorando a fonética (<rPh>)
function textoRico(xml) {
  const limpo = xml.replace(/<rPh\b[\s\S]*?<\/rPh>/g, '');
  let out = '';
  const re = /<t\b[^>]*>([\s\S]*?)<\/t>|<t\b[^>]*\/>/g;
  let m;
  while ((m = re.exec(limpo))) out += m[1] ? decodificarXml(m[1]) : '';
  return out;
}

function atributo(attrs, nome) {
  const m = new RegExp(`\\b${nome}="([^"]*)"`).exec(attrs);
  return m ? m[1] : null;
}

// Primeira aba de um .xlsx como matriz de linhas (strings/números/booleanos)
function lerXlsx(buffer) {
  let arquivos;
  try {
    arquivos = unzipSync(new Uint8Array(buffer), {
      filter: (f) => f.originalSize <= LIMITE_DESCOMPACTADO
        && /^xl\/(workbook\.xml|_rels\/workbook\.xml\.rels|sharedStrings\.xml|worksheets\/[^/]+\.xml)$/.test(f.name),
    });
  } catch (_) {
    throw new ErroPlanilha('O arquivo não é uma planilha .xlsx válida.');
  }
  const ler = (nome) => (arquivos[nome] ? strFromU8(arquivos[nome]) : null);
  const workbook = ler('xl/workbook.xml');
  if (!workbook) throw new ErroPlanilha('O arquivo não é uma planilha .xlsx válida.');

  // Primeira aba pela ordem do workbook
  const primeira = /<sheet\b([^>]*)\/?>/.exec(workbook);
  let alvo = 'xl/worksheets/sheet1.xml';
  if (primeira) {
    const rid = atributo(primeira[1], 'r:id');
    const rels = ler('xl/_rels/workbook.xml.rels') || '';
    const re = /<Relationship\b([^>]*)\/?>/g;
    let m;
    while ((m = re.exec(rels))) {
      if (atributo(m[1], 'Id') === rid) {
        const t = atributo(m[1], 'Target') || '';
        alvo = t.startsWith('/') ? t.slice(1) : `xl/${t.replace(/^\.\//, '')}`;
      }
    }
  }
  const aba = ler(alvo);
  if (!aba) throw new ErroPlanilha('Não encontrei a primeira aba da planilha.');

  const compartilhadas = [];
  const sst = ler('xl/sharedStrings.xml');
  if (sst) {
    const re = /<si\b[^>]*>([\s\S]*?)<\/si>|<si\b[^>]*\/>/g;
    let m;
    while ((m = re.exec(sst))) compartilhadas.push(m[1] ? textoRico(m[1]) : '');
  }

  const linhas = [];
  const reLinha = /<row\b([^>]*)>([\s\S]*?)<\/row>|<row\b([^>]*)\/>/g;
  let ml;
  let proxima = 0;
  while ((ml = reLinha.exec(aba))) {
    const attrs = ml[1] || ml[3] || '';
    const rAttr = parseInt(atributo(attrs, 'r'), 10);
    const idx = Number.isInteger(rAttr) ? rAttr - 1 : proxima;
    proxima = idx + 1;
    if (idx >= MAX_LINHAS + 1) throw new ErroPlanilha(`A planilha passa de ${MAX_LINHAS} linhas. Divida em arquivos menores.`);
    const linha = [];
    const reCel = /<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g;
    let mc;
    let col = 0;
    while ((mc = reCel.exec(ml[2] || ''))) {
      const ca = mc[1];
      const ref = atributo(ca, 'r');
      const c = ref ? indiceColuna(ref.replace(/\d+/g, '')) : col;
      col = c + 1;
      const tipo = atributo(ca, 't');
      const corpo = mc[2] || '';
      const vm = /<v>([\s\S]*?)<\/v>/.exec(corpo);
      let valor = null;
      if (tipo === 's') valor = vm ? (compartilhadas[parseInt(vm[1], 10)] ?? '') : '';
      else if (tipo === 'inlineStr') valor = textoRico(corpo);
      else if (tipo === 'str') valor = vm ? decodificarXml(vm[1]) : '';
      else if (tipo === 'b') valor = vm ? vm[1] === '1' : null;
      else if (tipo === 'e') valor = null;
      else if (vm) {
        const n = Number(vm[1]);
        valor = Number.isFinite(n) ? n : decodificarXml(vm[1]);
      }
      linha[c] = valor;
    }
    linhas[idx] = linha;
  }
  for (let i = 0; i < linhas.length; i++) if (!linhas[i]) linhas[i] = [];
  return linhas;
}

// CSV (; ou ,). Excel no Brasil salva em Windows-1252: se não for UTF-8
// válido, lê como latin1.
function lerCsv(buffer) {
  let texto = Buffer.from(buffer).toString('utf8');
  if (texto.includes('�')) texto = Buffer.from(buffer).toString('latin1');
  texto = texto.replace(/^﻿/, '');
  const primeira = texto.split(/\r?\n/, 1)[0] || '';
  const sep = (primeira.match(/;/g) || []).length >= (primeira.match(/,/g) || []).length ? ';' : ',';
  const linhas = [];
  let linha = [];
  let campo = '';
  let aspas = false;
  for (let i = 0; i < texto.length; i++) {
    const ch = texto[i];
    if (aspas) {
      if (ch === '"') {
        if (texto[i + 1] === '"') { campo += '"'; i++; } else aspas = false;
      } else campo += ch;
    } else if (ch === '"') aspas = true;
    else if (ch === sep) { linha.push(campo); campo = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && texto[i + 1] === '\n') i++;
      linha.push(campo); linhas.push(linha); linha = []; campo = '';
      if (linhas.length > MAX_LINHAS + 1) throw new ErroPlanilha(`A planilha passa de ${MAX_LINHAS} linhas. Divida em arquivos menores.`);
    } else campo += ch;
  }
  if (campo !== '' || linha.length) { linha.push(campo); linhas.push(linha); }
  return linhas;
}

// Data serial do Excel (sistema 1900) → 'AAAA-MM-DD'
function dataDoExcel(serial) {
  const n = Number(serial);
  if (!Number.isFinite(n) || n < 1 || n > 200000) return null;
  const ms = Date.UTC(1899, 11, 30) + Math.floor(n) * 86400000;
  return new Date(ms).toISOString().slice(0, 10);
}

module.exports = {
  ErroPlanilha,
  gerarXlsx,
  lerXlsx,
  lerCsv,
  dataDoExcel,
  letraColuna,
  indiceColuna,
  MAX_LINHAS,
};
