// Testes: regras de desenho do fluxo (sem banco)
//
// Cobrem as correções de "Reprovar segue o caminho de aprovar", etapa de
// parecer que não pedia decisão, assinatura e a validação que impede iniciar
// processo em fluxo quebrado.

process.env.AUDIT_DB = 'false';

const { test, describe } = require('node:test');
const assert = require('node:assert');

const {
  transicoesValidas, analisarDesenho, normalizarCondicao, normalizarTipoAcao,
  rotuloDaCondicao, etapaDecide, etapaExigeAssinatura, CONDICOES, caminhoPrevisto
} = require('../services/FluxoEngine');

const etapa = (id, nome, extra = {}) => ({
  id, nome, proprietario_id: 1, tipo_acao: 'formulario', eh_inicio: false, eh_fim: false, ...extra
});
const edge = (origem, destino, condicao = 'sempre', ordem = 0) => ({
  etapa_origem_id: origem, etapa_destino_id: destino, condicao_tipo: condicao, ordem
});
const erros = (r) => r.problemas.filter(p => p.nivel === 'erro').map(p => p.mensagem);
const avisos = (r) => r.problemas.filter(p => p.nivel === 'aviso').map(p => p.mensagem);

// Desenho de referência: início → aprovação → [aprovado → Aprovado] / [reprovado → Reprovado]
function desenhoAprovacao() {
  return {
    etapas: [
      etapa(1, 'Solicitação', { eh_inicio: true }),
      etapa(2, 'Aprovação', { tipo_acao: 'aprovacao' }),
      etapa(3, 'Aprovado', { eh_fim: true }),
      etapa(4, 'Reprovado', { eh_fim: true })
    ],
    edges: [edge(1, 2), edge(2, 3, 'aprovado', 1), edge(2, 4, 'reprovado', 2)]
  };
}

describe('normalizarCondicao', () => {
  test('rótulos antigos do editor viram condição', () => {
    assert.strictEqual(normalizarCondicao('Sim'), 'aprovado');
    assert.strictEqual(normalizarCondicao('Não'), 'reprovado');
    assert.strictEqual(normalizarCondicao('nao'), 'reprovado');
    assert.strictEqual(normalizarCondicao('sempre'), 'sempre');
    assert.strictEqual(normalizarCondicao('Se aprovado'), 'aprovado');
    assert.strictEqual(normalizarCondicao('Se reprovado'), 'reprovado');
  });

  test('valor desconhecido não vira condição (falha fechada)', () => {
    assert.strictEqual(normalizarCondicao('Pendente'), null);
    assert.strictEqual(normalizarCondicao(''), null);
    assert.strictEqual(normalizarCondicao(null), null);
  });

  test('condições aceitas pelo motor', () => {
    assert.deepStrictEqual(CONDICOES, ['sempre', 'aprovado', 'reprovado']);
    assert.strictEqual(rotuloDaCondicao('aprovado'), 'Se aprovado');
    assert.strictEqual(rotuloDaCondicao('reprovado'), 'Se reprovado');
    assert.strictEqual(rotuloDaCondicao('sempre'), 'Sempre');
  });
});

describe('tipo de etapa', () => {
  test('parecer (valor antigo do editor) e parecer_tecnico pedem decisão', () => {
    assert.strictEqual(etapaDecide({ tipo_acao: 'parecer' }), true);
    assert.strictEqual(etapaDecide({ tipo_acao: 'parecer_tecnico' }), true);
    assert.strictEqual(etapaDecide({ tipo_acao: 'aprovacao' }), true);
    assert.strictEqual(etapaDecide({ tipo_acao: 'questionario' }), false);
    assert.strictEqual(normalizarTipoAcao('parecer'), 'parecer_tecnico');
    assert.strictEqual(normalizarTipoAcao('aprovacao'), 'aprovacao');
  });

  test('etapa do tipo assinatura digital exige assinatura mesmo sem a flag', () => {
    assert.strictEqual(etapaExigeAssinatura({ tipo_acao: 'assinatura_digital', exige_assinatura: false }), true);
    assert.strictEqual(etapaExigeAssinatura({ tipo_acao: 'formulario', exige_assinatura: true }), true);
    assert.strictEqual(etapaExigeAssinatura({ tipo_acao: 'formulario', exige_assinatura: false }), false);
  });
});

describe('transicoesValidas', () => {
  test('reprovar segue o caminho de reprovação, não o de aprovação', () => {
    const { edges } = desenhoAprovacao();
    const saidas = edges.filter(e => e.etapa_origem_id === 2);
    assert.deepStrictEqual(transicoesValidas(saidas, 'reprovado').map(e => e.etapa_destino_id), [4]);
    assert.deepStrictEqual(transicoesValidas(saidas, 'aprovado').map(e => e.etapa_destino_id), [3]);
  });
});

describe('analisarDesenho', () => {
  test('desenho correto não tem erros', () => {
    const { etapas, edges } = desenhoAprovacao();
    const r = analisarDesenho(etapas, edges);
    assert.deepStrictEqual(erros(r), []);
    assert.strictEqual(r.valido, true);
  });

  test('etapa de decisão sem caminho de reprovação é erro', () => {
    const { etapas, edges } = desenhoAprovacao();
    const r = analisarDesenho(etapas, edges.filter(e => e.condicao_tipo !== 'reprovado'));
    assert.strictEqual(r.valido, false);
    assert.ok(erros(r).some(m => /reprova/.test(m)));
  });

  test('etapa de decisão só com "Sempre" é aviso (aprovar e reprovar seguem o mesmo caminho)', () => {
    const r = analisarDesenho(
      [etapa(1, 'A', { eh_inicio: true, tipo_acao: 'aprovacao' }), etapa(2, 'Fim', { eh_fim: true })],
      [edge(1, 2, 'sempre')]
    );
    assert.strictEqual(r.valido, true);
    assert.ok(avisos(r).some(m => /mesmo caminho/.test(m)));
  });

  test('mesma decisão levando a duas etapas é erro de ambiguidade', () => {
    const r = analisarDesenho(
      [
        etapa(1, 'A', { eh_inicio: true, tipo_acao: 'aprovacao' }),
        etapa(2, 'B', { eh_fim: true }), etapa(3, 'C', { eh_fim: true }), etapa(4, 'D', { eh_fim: true })
      ],
      [edge(1, 2, 'aprovado'), edge(1, 3, 'sempre'), edge(1, 4, 'reprovado')]
    );
    assert.strictEqual(r.valido, false);
    assert.ok(erros(r).some(m => /ambíguos/.test(m)));
  });

  test('etapa que não decide com saídas só condicionais é erro', () => {
    const r = analisarDesenho(
      [etapa(1, 'Form', { eh_inicio: true }), etapa(2, 'Fim', { eh_fim: true })],
      [edge(1, 2, 'aprovado')]
    );
    assert.strictEqual(r.valido, false);
  });

  test('sem etapa inicial, sem etapa final e etapa sem saída são erros', () => {
    const r = analisarDesenho([etapa(1, 'Solta')], []);
    assert.strictEqual(r.valido, false);
    const msgs = erros(r).join(' | ');
    assert.match(msgs, /inicial/);
    assert.match(msgs, /encerra o processo/);
    assert.match(msgs, /acontece depois/);
  });

  test('excluir a etapa seguinte deixa a anterior sem saída (erro, não conclusão)', () => {
    const { etapas, edges } = desenhoAprovacao();
    // Simula o ON DELETE CASCADE: a etapa 2 some e leva a transição 1→2
    const r = analisarDesenho(etapas.filter(e => e.id !== 2), edges.filter(e => e.etapa_origem_id !== 2 && e.etapa_destino_id !== 2));
    assert.strictEqual(r.valido, false);
    assert.ok(erros(r).some(m => /Solicitação/.test(m)));
  });

  test('grupo de outra unidade num fluxo de unidade é erro; em fluxo compartilhado não', () => {
    const { etapas, edges } = desenhoAprovacao();
    const comGrupo = etapas.map(e => ({ ...e, grupo_unidade_id: e.id === 2 ? 9 : 1 }));
    assert.strictEqual(analisarDesenho(comGrupo, edges, { unidade_id: 1 }).valido, false);
    assert.strictEqual(analisarDesenho(comGrupo, edges, { unidade_id: null }).valido, true);
  });

  test('etapa sem grupo responsável é erro', () => {
    const { etapas, edges } = desenhoAprovacao();
    etapas[1].proprietario_id = null;
    assert.strictEqual(analisarDesenho(etapas, edges).valido, false);
  });
});

describe('transição "Encerrar o processo" (destino nulo)', () => {
  test('aprovação que encerra ao reprovar e segue ao aprovar é válida sem etapa final', () => {
    const etapas = [
      etapa(1, 'Solicitação', { eh_inicio: true }),
      etapa(2, 'Aprovação', { tipo_acao: 'aprovacao' }),
      etapa(3, 'Compra')
    ];
    const edges = [edge(1, 2), edge(2, 3, 'aprovado'), edge(2, null, 'reprovado'), edge(3, null)];
    const r = analisarDesenho(etapas, edges);
    assert.deepStrictEqual(erros(r), []);
    assert.strictEqual(r.valido, true);
  });
  test('sem etapa final e sem transição de encerramento é erro', () => {
    const r = analisarDesenho([etapa(1, 'A', { eh_inicio: true }), etapa(2, 'B')], [edge(1, 2), edge(2, 1)]);
    assert.ok(erros(r).some(m => /encerra o processo/.test(m)));
  });
  test('encerramento não conta como etapa alcançada nem quebra a análise', () => {
    const r = analisarDesenho([etapa(1, 'A', { eh_inicio: true }), etapa(2, 'Solta')], [edge(1, null)]);
    assert.ok(avisos(r).some(m => /Solta/.test(m) && /alcançável/.test(m)));
  });
  test('problemas apontam a etapa', () => {
    const r = analisarDesenho([etapa(1, 'A', { eh_inicio: true, proprietario_id: null })], [edge(1, null)]);
    assert.ok(r.problemas.some(p => p.etapa_id === 1 && /grupo/.test(p.mensagem)));
  });
});

describe('caminhoPrevisto (percurso completo)', () => {
  const nomes = (c) => c.map(e => e.nome);
  const etapas = [
    etapa(1, 'Solicitação', { eh_inicio: true }),
    etapa(2, 'Aprovação', { tipo_acao: 'aprovacao' }),
    etapa(3, 'Compra'),
    etapa(4, 'Ajustar pedido'),
    etapa(5, 'Arquivo', { eh_fim: true })
  ];
  const edges = [
    edge(1, 2), edge(2, 3, 'aprovado'), edge(2, 4, 'reprovado'),
    edge(4, 2), edge(3, 5)
  ];

  test('segue o caminho aprovado até a etapa final', () => {
    assert.deepStrictEqual(nomes(caminhoPrevisto(etapas, edges, 1)), ['Aprovação', 'Compra', 'Arquivo']);
  });
  test('incluirPartida põe a etapa inicial', () => {
    assert.deepStrictEqual(nomes(caminhoPrevisto(etapas, edges, 1, { incluirPartida: true })), ['Solicitação', 'Aprovação', 'Compra', 'Arquivo']);
  });
  test('etapa final não tem próximas', () => {
    assert.deepStrictEqual(caminhoPrevisto(etapas, edges, 5), []);
  });
  test('para em "Encerrar o processo"', () => {
    assert.deepStrictEqual(nomes(caminhoPrevisto(etapas, [edge(1, 2), edge(2, null, 'aprovado'), edge(2, 1, 'reprovado')], 1)), ['Aprovação']);
  });
  test('não entra em ciclo', () => {
    const c = caminhoPrevisto([etapa(1, 'A'), etapa(2, 'B')], [edge(1, 2), edge(2, 1)], 1);
    assert.deepStrictEqual(nomes(c), ['B']);
  });
  test('etapa desconhecida devolve vazio', () => {
    assert.deepStrictEqual(caminhoPrevisto(etapas, edges, 99), []);
  });
  test('sem decisão, segue a primeira saída "Sempre" pela ordem', () => {
    const c = caminhoPrevisto(etapas, [edge(1, 3, 'sempre', 0), edge(1, 4, 'sempre', 1)], 1);
    assert.deepStrictEqual(nomes(c), ['Compra']);
  });
});
