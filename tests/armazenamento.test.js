// Testes: pastas de arquivos ligadas ao volume (DADOS_DIR)
const { test, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { prepararArmazenamento } = require('../config/armazenamento');

function tmp(nome) { return fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-' + nome + '-')); }

describe('armazenamento permanente', () => {
  test('sem DADOS_DIR não faz nada', () => {
    assert.deepStrictEqual(prepararArmazenamento(''), { ativo: false });
  });

  test('liga as três pastas ao volume e leva o que já existia', () => {
    const raiz = tmp('raiz'); const volume = tmp('vol');
    try {
      fs.mkdirSync(path.join(raiz, 'public', 'uploads', 'processos'), { recursive: true });
      fs.writeFileSync(path.join(raiz, 'public', 'uploads', 'processos', 'a.pdf'), 'antigo');
      const r = prepararArmazenamento(volume, raiz);
      assert.strictEqual(r.ativo, true);
      assert.deepStrictEqual(r.ligadas, ['public/uploads', 'public/documentos', 'uploads']);
      // o arquivo antigo foi para o volume e continua acessível pelo caminho de sempre
      assert.strictEqual(fs.readFileSync(path.join(volume, 'public-uploads', 'processos', 'a.pdf'), 'utf8'), 'antigo');
      assert.strictEqual(fs.readFileSync(path.join(raiz, 'public', 'uploads', 'processos', 'a.pdf'), 'utf8'), 'antigo');
      // gravar pelo caminho do projeto grava no volume
      fs.writeFileSync(path.join(raiz, 'uploads', 'n.txt'), 'novo');
      assert.ok(fs.existsSync(path.join(volume, 'uploads', 'n.txt')));
      // segunda inicialização (próximo deploy com o mesmo volume) não perde nada
      const r2 = prepararArmazenamento(volume, raiz);
      assert.strictEqual(r2.ligadas.length, 3);
      assert.ok(fs.existsSync(path.join(raiz, 'public', 'uploads', 'processos', 'a.pdf')));
      assert.ok(fs.existsSync(path.join(volume, 'uploads', 'n.txt')));
    } finally {
      for (const l of ['public/uploads', 'public/documentos', 'uploads']) {
        try { fs.unlinkSync(path.join(raiz, l)); } catch (_) { try { fs.rmdirSync(path.join(raiz, l)); } catch (__) {} }
      }
      fs.rmSync(raiz, { recursive: true, force: true });
      fs.rmSync(volume, { recursive: true, force: true });
    }
  });
});
