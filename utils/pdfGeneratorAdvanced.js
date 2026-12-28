/**
 * Gerador de PDF fiel ao HTML usando Puppeteer.
 * Renderiza o conteúdo exatamente como o browser vê.
 */

const puppeteer = require('puppeteer');
const path = require('path');
const fs = require('fs');

// ── Escape de texto para HTML ──────────────────────────────────────────────
function escaparHtml(valor) {
  return String(valor)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// ── Substituição de variáveis ──────────────────────────────────────────────
// Os valores vêm dos campos de texto do formulário (req.body) e entram no HTML
// como TEXTO: são escapados, e quebras de linha (textarea) viram <br>. Antes
// entravam crus — dava para injetar <img src="http://rede-interna/..."> ou
// qualquer marcação no PDF. Os blocos de assinatura não passam por aqui (são
// trocados à parte pelos controllers), então continuam sendo HTML.
// A troca é literal (split/join): a chave não vira regex e "$&" no valor não é
// interpretado. Só chaves \w+ são aceitas — "ASSINATURA:X" vindo do formulário
// não pode sobrescrever o marcador de assinatura.
function substituirVariaveis(template, variaveis) {
  let resultado = String(template || '');
  for (const [chave, valor] of Object.entries(variaveis || {})) {
    if (!/^\w+$/.test(chave)) continue;
    const texto = valor == null || valor === false ? '' : escaparHtml(valor).replace(/\r?\n/g, '<br>');
    resultado = resultado.split(`{{${chave}}}`).join(texto);
  }
  // Manter variáveis ASSINATURA:X intactas (serão processadas separadamente)
  // Remover apenas variáveis comuns não preenchidas
  resultado = resultado.replace(/\{\{(?!ASSINATURA:)\w+\}\}/g, '');
  return resultado;
}

// ── Detecta variáveis de assinatura no template ────────────────────────────
function extrairVariaveisAssinatura(templateHTML) {
  const regex = /\{\{ASSINATURA:(\d+)\}\}/g;
  const grupos = [];
  let match;
  while ((match = regex.exec(templateHTML)) !== null) {
    grupos.push({ placeholder: match[0], grupo_id: parseInt(match[1], 10) });
  }
  return grupos;
}

// ── Montar HTML completo da página A4 ─────────────────────────────────────
function montarHtmlA4(conteudo) {
  return `<!DOCTYPE html>
<html lang="pt-BR">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <style>
    *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }

    @page {
      size: A4 portrait;
      margin: 0;
    }

    html {
      -webkit-print-color-adjust: exact;
      print-color-adjust: exact;
    }

    body {
      width: 210mm;
      min-height: 297mm;
      background: #fff;
      font-family: Arial, Helvetica, sans-serif;
      font-size: 11pt;
      line-height: 1.5;
      color: #1a1a1a;
      padding: 20mm 25mm 20mm 25mm;
    }

    img { max-width: 100%; height: auto; }

    table { width: 100%; border-collapse: collapse; margin: 8pt 0; }
    th, td { border: 1px solid #999; padding: 5pt 8pt; vertical-align: top; word-break: break-word; }
    th { background: #f0f0f0; font-weight: bold; }

    ul, ol { margin: 6pt 0 6pt 20pt; }
    li { margin-bottom: 3pt; }

    p { margin: 0 0 6pt 0; }
    h1, h2, h3, h4, h5, h6 { page-break-after: avoid; margin-bottom: 6pt; }
    a { color: inherit; text-decoration: none; }
  </style>
</head>
<body>${conteudo}</body>
</html>`;
}

// ── Limite de navegadores simultâneos ──────────────────────────────────────
// Cada geração abre um Chromium (~100-200 MB). Sem limite, uma rajada de
// pedidos derrubava o servidor por memória. Os excedentes esperam na fila.
const MAX_NAVEGADORES = Math.max(1, parseInt(process.env.PDF_MAX_CONCORRENCIA, 10) || 2);
let emUso = 0;
const fila = [];

function adquirirVaga() {
  if (emUso < MAX_NAVEGADORES) {
    emUso++;
    return Promise.resolve();
  }
  return new Promise(resolve => fila.push(resolve));
}

function liberarVaga() {
  const proximo = fila.shift();
  // A vaga passa direto para o próximo da fila (emUso não muda)
  if (proximo) proximo();
  else emUso--;
}

// ── Política de rede da página ─────────────────────────────────────────────
// O HTML vem de templates editados por usuários: sem bloqueio, um <img>,
// <link> ou @import apontando para http://169.254.169.254/ ou para a rede
// interna fazia o servidor buscar a URL (SSRF). O conteúdo é carregado via
// setContent (about:blank) e as imagens do editor são base64 (data:), então
// nada além de data:/about: é necessário — todo o resto é abortado.
function requisicaoPermitida(url) {
  return /^(data|about):/i.test(String(url || ''));
}

// ── Gerador principal ──────────────────────────────────────────────────────
async function gerarPDF(opcoes) {
  await adquirirVaga();
  try {
    return await gerarPDFInterno(opcoes);
  } finally {
    liberarVaga();
  }
}

async function gerarPDFInterno({ templateHTML, variaveis = {}, outputPath, retornarBuffer = false }) {
  const htmlComDados = substituirVariaveis(templateHTML, variaveis);
  const htmlFinal = montarHtmlA4(htmlComDados);

  let browser;

  // Detectar se está no ambiente Railway/Linux (sem display)
  const isProduction = process.env.NODE_ENV === 'production' || process.platform === 'linux';

  const launchArgs = [
    '--no-sandbox',
    '--disable-setuid-sandbox',
    '--disable-dev-shm-usage',
    '--disable-accelerated-2d-canvas',
    '--disable-gpu',
    '--no-first-run',
    '--disable-extensions',
    '--disable-background-networking',
    '--disable-default-apps',
    '--disable-sync',
    '--disable-translate',
    '--hide-scrollbars',
    '--metrics-recording-only',
    '--mute-audio',
    '--no-first-run',
    '--safebrowsing-disable-auto-update',
  ];

  try {
    browser = await puppeteer.launch({
      headless: true,
      args: launchArgs,
      timeout: 30000,
    });

    const page = await browser.newPage();

    // Sem JavaScript: o template é conteúdo de usuário
    await page.setJavaScriptEnabled(false);

    // Sem rede: só data:/about: passam (ver requisicaoPermitida)
    await page.setRequestInterception(true);
    page.on('request', (request) => {
      if (request.isInterceptResolutionHandled()) return;
      if (requisicaoPermitida(request.url())) request.continue();
      else request.abort('blockedbyclient');
    });

    // Carregar HTML diretamente (sem rede)
    await page.setContent(htmlFinal, {
      waitUntil: 'domcontentloaded',
      timeout: 15000,
    });

    // Aguardar renderização de imagens e fontes
    await page.evaluate(() => document.fonts.ready).catch(() => {});

    // Gerar PDF
    const pdfBuffer = await page.pdf({
      format: 'A4',
      printBackground: true,
      preferCSSPageSize: true,
      margin: { top: 0, bottom: 0, left: 0, right: 0 },
      timeout: 30000,
    });

    await browser.close();
    browser = null;

    if (retornarBuffer) {
      return { sucesso: true, buffer: Buffer.from(pdfBuffer), tamanho: pdfBuffer.length };
    }

    const dir = path.dirname(outputPath);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(outputPath, pdfBuffer);

    return { sucesso: true, caminho: outputPath, tamanho: pdfBuffer.length };

  } catch (error) {
    throw error;
  } finally {
    if (browser) {
      try { await browser.close(); } catch (_) {}
    }
  }
}

// ── Extrai variáveis {{nome}} do HTML (exceto assinaturas) ─────────────────
function extrairVariaveis(templateHTML) {
  const regex = /\{\{((?!ASSINATURA:)\w+)\}\}/g;
  const variaveis = new Set();
  let match;
  while ((match = regex.exec(templateHTML)) !== null) {
    variaveis.add(match[1]);
  }
  // {{ASSINATURA:EXTERNO_VAR:nome}}: o nome do externo é pedido no formulário
  for (const m of String(templateHTML || '').matchAll(/\{\{\s*ASSINATURA:EXTERNO_VAR:(\w+)\s*\}\}/gi)) {
    variaveis.add(m[1]);
  }
  return Array.from(variaveis);
}

module.exports = {
  gerarPDF,
  substituirVariaveis,
  extrairVariaveis,
  extrairVariaveisAssinatura,
  escaparHtml,
  requisicaoPermitida,
};
