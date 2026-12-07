// Testes: filtro de unidade / sub-unidade (emenda) — partes sem banco

const { test, describe } = require('node:test');
const assert = require('node:assert');
const escopo = require('../services/escopoUnidades');

describe('sqlEmenda', () => {
  test('sem filtro de emenda não acrescenta nada', () => {
    assert.deepStrictEqual(escopo.sqlEmenda('cc.emenda_id', null, 3), { sql: '', valores: [] });
  });
  test('"nenhuma" = só itens da própria unidade', () => {
    assert.deepStrictEqual(escopo.sqlEmenda('cc.emenda_id', 'nenhuma', 3), { sql: ' AND cc.emenda_id IS NULL', valores: [] });
  });
  test('emenda específica usa parâmetro numerado', () => {
    assert.deepStrictEqual(escopo.sqlEmenda('c.emenda_id', 12, 4), { sql: ' AND c.emenda_id = $4', valores: [12] });
  });
});
