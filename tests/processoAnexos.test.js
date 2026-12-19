// Testes: anexos do processo — ordem, PDF único e ZIP (sem banco nem disco)
process.env.AUDIT_DB = 'false';

const { test, describe } = require('node:test');
const assert = require('node:assert');
const { PDFDocument } = require('pdf-lib');
const { unzipSync, strFromU8 } = require('fflate');
const A = require('../services/processoAnexos');

// PNG 1x1 válido
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

async function pdfCom(paginas) {
  const d = await PDFDocument.create();
  for (let i = 0; i < paginas; i++) d.addPage();
  return Buffer.from(await d.save());
}

describe('anexos: utilidades', () => {
  test('lerIds aceita texto ou lista, ignora lixo e repetidos', () => {
    assert.deepStrictEqual(A.lerIds('3,1,x,2,3,-4,0'), [3, 1, 2]);
    assert.deepStrictEqual(A.lerIds(['5', 6]), [5, 6]);
    assert.deepStrictEqual(A.lerIds(undefined), []);
  });
  test('tipoParaPdf por extensão ou mimetype', () => {
    assert.strictEqual(A.tipoParaPdf({ nome_original: 'a.PDF' }), 'pdf');
    assert.strictEqual(A.tipoParaPdf({ nome_original: 'foto.jpeg' }), 'jpg');
    assert.strictEqual(A.tipoParaPdf({ nome_original: 'x', tipo: 'image/png' }), 'png');
    assert.strictEqual(A.tipoParaPdf({ nome_original: 'planilha.xlsx' }), null);
  });
  test('nomeNoZip numera na ordem e limpa caracteres proibidos', () => {
    assert.strictEqual(A.nomeNoZip({ nome_original: 'a/b:c?.pdf' }, 0, 3), '01 - a_b_c_.pdf');
    assert.strictEqual(A.nomeNoZip({ nome_original: 'z.pdf' }, 9, 120), '010 - z.pdf');
  });
});

describe('anexos: onde está o arquivo', () => {
  const path = require('path');
  const fs = require('fs');
  test('acha pelo caminho gravado, nas mesmas pastas do link /uploads', () => {
    const dir = path.join(__dirname, '..', 'public', 'uploads', 'processos');
    fs.mkdirSync(dir, { recursive: true });
    const nome = 'teste-localizar-' + process.pid + '.pdf';
    fs.writeFileSync(path.join(dir, nome), 'x');
    try {
      assert.strictEqual(A.caminhoDoArquivo({ caminho: '/uploads/processos/' + nome }), path.join(dir, nome));
      assert.strictEqual(A.caminhoDoArquivo({ nome_arquivo: nome }), path.join(dir, nome));
    } finally {
      fs.unlinkSync(path.join(dir, nome));
    }
  });
  test('arquivo inexistente ou caminho malicioso devolve null', () => {
    assert.strictEqual(A.caminhoDoArquivo({ caminho: '/uploads/processos/nao-existe.pdf' }), null);
    assert.strictEqual(A.caminhoDoArquivo({ caminho: '/uploads/../server.js', nome_arquivo: '../../server.js' }), null);
  });
});

describe('anexos: PDF único', () => {
  test('junta PDFs e imagens na ordem e lista o que ficou de fora', async () => {
    const arquivos = { 1: await pdfCom(2), 2: PNG, 3: Buffer.from('planilha'), 4: await pdfCom(1) };
    const anexos = [
      { id: 1, nome_original: 'termo.pdf' },
      { id: 2, nome_original: 'foto.png' },
      { id: 3, nome_original: 'cotacao.xlsx' },
      { id: 4, nome_original: 'parecer.pdf' }
    ];
    const r = await A.gerarPdfUnico(anexos, { lerArquivo: a => Promise.resolve(arquivos[a.id]) });
    assert.deepStrictEqual(r.incluidos, ['termo.pdf', 'foto.png', 'parecer.pdf']);
    assert.strictEqual(r.ignorados.length, 1);
    const pdf = await PDFDocument.load(r.buffer);
    // 2 + 1 (imagem) + 1 + 1 (página dos não incluídos)
    assert.strictEqual(pdf.getPageCount(), 5);
  });
  test('arquivo danificado ou sumido não derruba o resto', async () => {
    const r = await A.gerarPdfUnico([
      { id: 1, nome_original: 'ok.pdf' }, { id: 2, nome_original: 'quebrado.pdf' }, { id: 3, nome_original: 'sumiu.pdf' }
    ], { lerArquivo: async a => { if (a.id === 3) throw new Error('ENOENT'); return a.id === 1 ? pdfCom(1) : Buffer.from('não é pdf'); } });
    assert.deepStrictEqual(r.incluidos, ['ok.pdf']);
    assert.deepStrictEqual(r.ignorados.map(i => i.nome), ['quebrado.pdf', 'sumiu.pdf']);
  });
  test('sem nada convertível, avisa em vez de gerar PDF vazio', async () => {
    await assert.rejects(
      A.gerarPdfUnico([{ id: 1, nome_original: 'a.docx' }], { lerArquivo: async () => Buffer.from('x') }),
      A.ErroAnexo
    );
  });
});

describe('anexos: ZIP', () => {
  test('leva todos os formatos, numerados na ordem, e anota os que faltam', async () => {
    const buf = await A.gerarZip([
      { id: 1, nome_original: 'b.xlsx' }, { id: 2, nome_original: 'a.pdf' }, { id: 3, nome_original: 'sumiu.doc' }
    ], { lerArquivo: async a => { if (a.id === 3) throw new Error('ENOENT'); return Buffer.from('conteudo ' + a.id); } });
    const z = unzipSync(new Uint8Array(buf));
    assert.deepStrictEqual(Object.keys(z).sort(), ['01 - b.xlsx', '02 - a.pdf', 'LEIA-ME - arquivos faltando.txt']);
    assert.match(strFromU8(z['LEIA-ME - arquivos faltando.txt']), /sumiu\.doc/);
  });
});
