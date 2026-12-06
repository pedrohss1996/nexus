// Testes: regras do cadastro de emendas parlamentares (sem banco)

const { test, describe } = require('node:test');
const assert = require('node:assert');
const Emenda = require('../models/Emenda');

describe('código da sequência', () => {
  test('formata com prefixo e 6 dígitos', () => {
    assert.strictEqual(Emenda.codigo(1), 'EMD-000001');
    assert.strictEqual(Emenda.codigo(123456), 'EMD-123456');
  });
  test('não corta sequências maiores que 6 dígitos', () => {
    assert.strictEqual(Emenda.codigo(1234567), 'EMD-1234567');
  });
});

describe('validação', () => {
  const base = { numero_emenda: ' 202512340001 ', parlamentar: ' Fulana de Tal ', tipo: 'Federal', descricao: ' ' };

  test('normaliza espaços, tipo e descrição vazia', () => {
    const v = Emenda.validar(base);
    assert.deepStrictEqual(v, { numero_emenda: '202512340001', parlamentar: 'Fulana de Tal', tipo: 'federal', descricao: null });
  });

  test('aceita os três tipos', () => {
    for (const tipo of ['municipal', 'estadual', 'federal']) {
      assert.strictEqual(Emenda.validar({ ...base, tipo }).tipo, tipo);
    }
  });

  test('recusa tipo fora da lista', () => {
    assert.throws(() => Emenda.validar({ ...base, tipo: 'distrital' }), Emenda.ErroEmenda);
  });

  test('exige número e parlamentar', () => {
    assert.throws(() => Emenda.validar({ ...base, numero_emenda: '  ' }), /número da emenda/);
    assert.throws(() => Emenda.validar({ ...base, parlamentar: '' }), /parlamentar/);
  });

  test('limita o tamanho do número', () => {
    assert.throws(() => Emenda.validar({ ...base, numero_emenda: 'x'.repeat(61) }), /60 caracteres/);
  });
});
