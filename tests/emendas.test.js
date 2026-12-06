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

  test('normaliza espaços, tipo e descrição vazia; campos opcionais vazios', () => {
    const v = Emenda.validar(base);
    assert.deepStrictEqual(v, {
      numero_emenda: '202512340001', parlamentar: 'Fulana de Tal', tipo: 'federal', descricao: null,
      valor: null, ano: null, vigencia_inicio: null, vigencia_fim: null, situacao: 'indicada'
    });
  });

  test('valor aceita formato brasileiro e com ponto decimal', () => {
    assert.strictEqual(Emenda.lerValor('R$ 1.234.567,89'), '1234567.89');
    assert.strictEqual(Emenda.lerValor('150000'), '150000');
    assert.strictEqual(Emenda.lerValor('150000.5'), '150000.5');
    assert.throws(() => Emenda.lerValor('dez mil'), /Valor inválido/);
    assert.throws(() => Emenda.lerValor('-10'), /Valor inválido/);
  });

  test('ano, vigência e situação', () => {
    const v = Emenda.validar({ ...base, ano: '2025', vigencia_inicio: '2025-02-01', vigencia_fim: '2025-12-31', situacao: 'Empenhada' });
    assert.strictEqual(v.ano, 2025);
    assert.strictEqual(v.situacao, 'empenhada');
    assert.throws(() => Emenda.validar({ ...base, ano: '25' }), /Ano inválido/);
    assert.throws(() => Emenda.validar({ ...base, vigencia_inicio: '2025-06-01', vigencia_fim: '2025-01-01' }), /fim da vigência/);
    assert.throws(() => Emenda.validar({ ...base, vigencia_inicio: '01/06/2025' }), /início da vigência inválida/);
    assert.throws(() => Emenda.validar({ ...base, situacao: 'arquivada' }), /Situação inválida/);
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
