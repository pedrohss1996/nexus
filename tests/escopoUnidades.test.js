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

describe('consultaComContexto', () => {
  const emenda = { id: 7, unidade_id: 3 };
  test('sem sub-unidade selecionada devolve a query como veio', () => {
    const q = { busca: 'x' };
    assert.strictEqual(escopo.consultaComContexto({ query: q, emendaSelecionada: null }), q);
  });
  test('sem filtro na URL usa a unidade e a emenda do seletor', () => {
    assert.deepStrictEqual(escopo.consultaComContexto({ query: { busca: 'x' }, emendaSelecionada: emenda }),
      { busca: 'x', unidade_id: '3', emenda: '7' });
  });
  test('filtro explícito na URL prevalece, mesmo vazio ("Limpar")', () => {
    assert.deepStrictEqual(escopo.consultaComContexto({ query: { emenda: '' }, emendaSelecionada: emenda }), { emenda: '' });
    assert.deepStrictEqual(escopo.consultaComContexto({ query: { unidade_id: '' }, emendaSelecionada: emenda }), { unidade_id: '' });
  });
});
