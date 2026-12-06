// Testes: validação de uploads e geração de PDF
// O filtro antigo aceitava o arquivo se a extensão OU o mimetype "contivessem"
// um tipo permitido (regex sem âncora) e gravava o nome original — um x.html
// enviado como image/png virava página do próprio domínio (XSS armazenado).

const { test, describe } = require('node:test');
const assert = require('node:assert');

const {
  validarArquivo, nomeAleatorio, corrigirNomeOriginal, criarUpload, IMAGENS, DOCUMENTOS, CONTENT_TYPE, INLINE,
} = require('../utils/upload');
const { segmentosDe } = require('../middlewares/servirUploads');
const { substituirVariaveis, escaparHtml, requisicaoPermitida } = require('../utils/pdfGeneratorAdvanced');

const arq = (originalname, mimetype) => ({ originalname, mimetype });

describe('validarArquivo (extensão E mimetype)', () => {
  test('aceita combinações válidas', () => {
    assert.strictEqual(validarArquivo(arq('contrato.pdf', 'application/pdf')), 'pdf');
    assert.strictEqual(validarArquivo(arq('FOTO.JPG', 'image/jpeg')), 'jpg');
    assert.strictEqual(validarArquivo(arq('planilha.xlsx',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')), 'xlsx');
    assert.strictEqual(validarArquivo(arq('dados.csv', 'text/csv')), 'csv');
    assert.strictEqual(validarArquivo(arq('pacote.zip', 'application/x-zip-compressed')), 'zip');
    assert.strictEqual(validarArquivo(arq('texto.odt', 'application/vnd.oasis.opendocument.text')), 'odt');
  });

  test('recusa HTML disfarçado de imagem (o ataque original)', () => {
    assert.strictEqual(validarArquivo(arq('x.html', 'image/png')), null);
    assert.strictEqual(validarArquivo(arq('x.htm', 'application/pdf')), null);
  });

  test('recusa extensão válida com mimetype de outro tipo', () => {
    assert.strictEqual(validarArquivo(arq('x.png', 'text/html')), null);
    assert.strictEqual(validarArquivo(arq('x.pdf', 'image/png')), null);
    assert.strictEqual(validarArquivo(arq('x.pdf', 'application/octet-stream')), null);
  });

  test('não casa por substring (regex sem âncora do filtro antigo)', () => {
    // "pdf" contido em "pdfx", "png" contido em "image/pngx"
    assert.strictEqual(validarArquivo(arq('x.pdfx', 'application/pdf')), null);
    assert.strictEqual(validarArquivo(arq('x.png', 'image/pngx')), null);
    assert.strictEqual(validarArquivo(arq('x.svg', 'image/svg+xml')), null);
    assert.strictEqual(validarArquivo(arq('x.php.jpg.html', 'image/jpeg')), null);
  });

  test('recusa arquivo sem extensão ou sem dados', () => {
    assert.strictEqual(validarArquivo(arq('semextensao', 'application/pdf')), null);
    assert.strictEqual(validarArquivo(arq('x.pdf', undefined)), null);
    assert.strictEqual(validarArquivo(null), null);
  });

  test('respeita a lista de tipos da rota', () => {
    assert.strictEqual(validarArquivo(arq('x.pdf', 'application/pdf'), IMAGENS), null);
    assert.strictEqual(validarArquivo(arq('x.png', 'image/png'), IMAGENS), 'png');
  });

  test('ignora parâmetros do mimetype', () => {
    assert.strictEqual(validarArquivo(arq('x.txt', 'text/plain; charset=utf-8')), 'txt');
  });
});

describe('nome gravado em disco', () => {
  test('é aleatório e só usa a extensão validada', () => {
    const a = nomeAleatorio('pdf');
    const b = nomeAleatorio('pdf');
    assert.match(a, /^[0-9a-f]{32}\.pdf$/);
    assert.notStrictEqual(a, b);
    assert.match(nomeAleatorio('png', 'img-'), /^img-[0-9a-f]{32}\.png$/);
  });

  test('nome original em UTF-8 lido como latin1 é corrigido', () => {
    const lidoComoLatin1 = Buffer.from('Relatório.pdf', 'utf8').toString('latin1');
    assert.strictEqual(corrigirNomeOriginal(lidoComoLatin1), 'Relatório.pdf');
    assert.strictEqual(corrigirNomeOriginal('simples.pdf'), 'simples.pdf');
    assert.strictEqual(corrigirNomeOriginal('já-correto-€.pdf'), 'já-correto-€.pdf');
  });

  test('criarUpload recusa tipos fora da allowlist na configuração', () => {
    assert.throws(() => criarUpload({ destino: 'x', maxMB: 1, tipos: ['html'] }));
  });

  test('toda extensão permitida tem Content-Type e só PDF/imagens são inline', () => {
    for (const ext of DOCUMENTOS) assert.ok(CONTENT_TYPE[ext], ext);
    assert.deepStrictEqual([...INLINE].sort(), ['gif', 'jpeg', 'jpg', 'pdf', 'png', 'webp']);
  });
});

describe('segmentosDe (caminho pedido em /uploads)', () => {
  test('aceita caminhos normais, inclusive com espaço/acentos', () => {
    assert.deepStrictEqual(segmentosDe('/processos/abc.pdf'), ['processos', 'abc.pdf']);
    assert.deepStrictEqual(segmentosDe('/contratos/12/Relat%C3%B3rio%20final.pdf'),
      ['contratos', '12', 'Relatório final.pdf']);
  });

  test('recusa travessia de diretório e truques de caminho', () => {
    assert.strictEqual(segmentosDe('/processos/../../server.js'), null);
    assert.strictEqual(segmentosDe('/processos/..%2f..%2f.env'), null);
    assert.strictEqual(segmentosDe('/processos/..%5c..%5c.env'), null);
    assert.strictEqual(segmentosDe('/.env'), null);
    assert.strictEqual(segmentosDe('/processos/a.pdf%00.png'), null);
    assert.strictEqual(segmentosDe('/processos/a.pdf%3A%24DATA'), null);
    assert.strictEqual(segmentosDe('/%E0%A4%A'), null);
    assert.strictEqual(segmentosDe('/'), null);
  });
});

describe('substituirVariaveis (PDF)', () => {
  test('escapa HTML nos valores', () => {
    const html = substituirVariaveis('<p>{{nome}}</p>', { nome: '<img src="http://10.0.0.1/x">' });
    assert.strictEqual(html, '<p>&lt;img src=&quot;http://10.0.0.1/x&quot;&gt;</p>');
  });

  test('quebra de linha vira <br> e "$&" não é interpretado', () => {
    assert.strictEqual(substituirVariaveis('{{obs}}', { obs: 'a\nb' }), 'a<br>b');
    assert.strictEqual(substituirVariaveis('{{v}}', { v: 'R$& 10' }), 'R$&amp; 10');
  });

  test('chave não vira regex e não sobrescreve marcador de assinatura', () => {
    const tpl = '<p>{{a}}</p>{{ASSINATURA:5}}';
    assert.strictEqual(substituirVariaveis(tpl, { '.*': 'x', 'ASSINATURA:5': '<b>falso</b>' }),
      '<p></p>{{ASSINATURA:5}}');
  });

  test('variáveis não preenchidas somem; zero é mantido', () => {
    assert.strictEqual(substituirVariaveis('{{a}}-{{b}}', { a: 0 }), '0-');
  });

  test('escaparHtml cobre os cinco caracteres', () => {
    assert.strictEqual(escaparHtml(`<>&"'`), '&lt;&gt;&amp;&quot;&#39;');
  });
});

describe('requisicaoPermitida (rede do Puppeteer)', () => {
  test('só data: e about: passam', () => {
    assert.ok(requisicaoPermitida('data:image/png;base64,AAAA'));
    assert.ok(requisicaoPermitida('about:blank'));
    for (const url of [
      'http://169.254.169.254/latest/meta-data/',
      'https://example.com/a.png',
      'file:///etc/passwd',
      'ftp://x/y',
      '//evil/x',
      '',
    ]) {
      assert.strictEqual(requisicaoPermitida(url), false, url);
    }
  });
});
