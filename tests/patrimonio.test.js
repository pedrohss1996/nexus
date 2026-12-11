// Testes: módulo Patrimônio (regras puras, planilha e retorno após login — sem banco)

const { test, describe } = require('node:test');
const assert = require('node:assert');
const regras = require('../services/patrimonio/regras');
const planilha = require('../utils/planilha');
const Importacao = require('../services/patrimonio/importacao');
const { destinoSeguro } = require('../utils/destinoSeguro');

describe('plaqueta', () => {
  test('formato SNG-000001, sequencial com 6 dígitos', () => {
    assert.strictEqual(regras.formatarPlaqueta('SNG', 1), 'SNG-000001');
    assert.strictEqual(regras.formatarPlaqueta('sng', 123456), 'SNG-123456');
    assert.strictEqual(regras.formatarPlaqueta('SNG', 1234567), 'SNG-1234567');
  });
  test('prefixo configurável só com letras/dígitos', () => {
    assert.strictEqual(regras.validarPrefixo(' isg '), 'ISG');
    assert.throws(() => regras.validarPrefixo('1AB'), regras.ErroPatrimonio);
    assert.throws(() => regras.validarPrefixo('S'), regras.ErroPatrimonio);
    assert.throws(() => regras.validarPrefixo('SNG-1'), regras.ErroPatrimonio);
  });
  test('normaliza a plaqueta digitada', () => {
    assert.strictEqual(regras.normalizarPlaqueta(' sng-000003 '), 'SNG-000003');
  });
});

describe('conversões', () => {
  test('valor em reais', () => {
    assert.strictEqual(regras.lerValor('R$ 1.234,56'), 1234.56);
    assert.strictEqual(regras.lerValor('1234.5'), 1234.5);
    assert.strictEqual(regras.lerValor('1.500'), 1500);
    assert.strictEqual(regras.lerValor(99.999), 100);
    assert.strictEqual(regras.lerValor(''), null);
    assert.throws(() => regras.lerValor('mil reais'), /inválido/);
    assert.throws(() => regras.lerValor(-1), /inválido/);
  });
  test('datas DD/MM/AAAA e ISO', () => {
    assert.strictEqual(regras.lerData('05/03/2024'), '2024-03-05');
    assert.strictEqual(regras.lerData('2024-03-05'), '2024-03-05');
    assert.strictEqual(regras.lerData(new Date(2024, 2, 5, 23, 30)), '2024-03-05');
    assert.throws(() => regras.lerData('31/02/2024'), /inválida/);
    assert.throws(() => regras.lerData('2024/03/05'), /inválida/);
  });
  test('listas aceitam chave ou rótulo, sem acento', () => {
    assert.strictEqual(regras.lerOpcao('Emenda parlamentar', regras.ORIGENS), 'emenda_parlamentar');
    assert.strictEqual(regras.lerOpcao('DOACAO', regras.FORMAS_ENTRADA), 'doacao');
    assert.strictEqual(regras.lerOpcao('cessão', regras.FORMAS_ENTRADA), 'cessao');
    assert.strictEqual(regras.lerOpcao('inservivel', regras.ESTADOS), 'inservivel');
    assert.strictEqual(regras.lerOpcao('quebrado', regras.ESTADOS), undefined);
    assert.strictEqual(regras.lerOpcao('', regras.ESTADOS), null);
  });
  test('chave de NF com 44 dígitos', () => {
    const chave = '3524 0112 3456 7800 0190 5500 1000 0012 3410 0012 3456';
    assert.strictEqual(regras.lerChaveNF(chave).length, 44);
    assert.throws(() => regras.lerChaveNF('123'), /44 dígitos/);
  });
});

describe('depreciação linear', () => {
  const bem = { valor: 12000, residual: 1200, vidaUtil: 120, dataAquisicao: '2026-01-15' };

  test('começa no mês seguinte à aquisição', () => {
    assert.strictEqual(regras.depreciacao(bem, new Date(2026, 0, 31)).meses, 0);
    assert.strictEqual(regras.depreciacao(bem, new Date(2026, 1, 10)).meses, 0);
    assert.strictEqual(regras.depreciacao(bem, new Date(2026, 1, 28)).meses, 1);
  });

  test('fecha 31/12 com os meses de fevereiro a dezembro', () => {
    const d = regras.depreciacao(bem, new Date(2026, 11, 31));
    assert.strictEqual(d.meses, 11);
    assert.strictEqual(d.mensal, 90);
    assert.strictEqual(d.acumulada, 990);
    assert.strictEqual(d.liquido, 11010);
  });

  test('valor líquido nunca abaixo do residual', () => {
    const d = regras.depreciacao(bem, new Date(2045, 0, 1));
    assert.strictEqual(d.meses, 120);
    assert.strictEqual(d.liquido, 1200);
    assert.ok(d.totalmenteDepreciado);
  });

  test('sem valor ou vida útil não deprecia', () => {
    assert.strictEqual(regras.depreciacao({ ...bem, valor: 0 }, new Date(2030, 0, 1)).acumulada, 0);
    assert.strictEqual(regras.depreciacao({ ...bem, vidaUtil: 0 }, new Date(2030, 0, 1)).liquido, 12000);
  });

  test('residual padrão pelo percentual da categoria', () => {
    assert.strictEqual(regras.residualPadrao(1999.99, 10), 200);
    assert.strictEqual(regras.residualPadrao(1000, 0), 0);
  });
});

describe('validação da ficha', () => {
  const base = {
    descricao: '  Notebook 15,6"  ', categoria_id: '2', unidade_id: '1', setor_id: '3', responsavel_id: '4', centro_custo_id: '5',
    forma_entrada: 'compra', fornecedor_id: '6', nf_numero: '123', nf_data: '2026-01-10',
    data_aquisicao: '2026-01-10', valor_aquisicao: '4.500,00', origem_recurso: 'proprio', estado_conservacao: 'novo',
  };
  const hoje = new Date(2026, 5, 1);

  test('ficha completa passa e normaliza', () => {
    const { valores, erros } = regras.validarBem(base, { hoje });
    assert.deepStrictEqual(erros, []);
    assert.strictEqual(valores.descricao, 'Notebook 15,6"');
    assert.strictEqual(valores.valor_aquisicao, 4500);
    assert.strictEqual(valores.situacao, 'ativo');
    assert.strictEqual(valores.inalienavel, false);
  });

  test('obrigatórios', () => {
    const { erros } = regras.validarBem({}, { hoje });
    for (const trecho of ['descrição', 'categoria', 'unidade', 'setor', 'responsável', 'centro de custo', 'forma de entrada', 'origem do recurso', 'estado de conservação', 'data de aquisição', 'valor de aquisição']) {
      assert.ok(erros.some(e => e.toLowerCase().includes(trecho)), `faltou erro para ${trecho}: ${erros.join(' | ')}`);
    }
  });

  test('compra exige fornecedor e NF no cadastro; na importação vira aviso', () => {
    const semNF = { ...base, fornecedor_id: '', nf_numero: '', nf_data: '' };
    const estrito = regras.validarBem(semNF, { hoje });
    assert.ok(estrito.erros.some(e => /fornecedor/.test(e)));
    const importacao = regras.validarBem(semNF, { estrito: false, hoje });
    assert.deepStrictEqual(importacao.erros, []);
    assert.ok(importacao.avisos.some(a => /Compra sem/.test(a)));
  });

  test('bem de parceria exige instrumento e data da cláusula', () => {
    const p = { ...base, origem_recurso: 'termo_colaboracao', inalienavel: true };
    const { erros } = regras.validarBem(p, { hoje });
    assert.ok(erros.some(e => /instrumento/.test(e)));
    assert.ok(erros.some(e => /inalienabilidade/.test(e)));
    const ok = regras.validarBem({ ...p, instrumento: 'TC 12/2025', inalienavel_ate: '2030-12-31' }, { hoje });
    assert.deepStrictEqual(ok.erros, []);
  });

  test('recurso próprio limpa instrumento, emenda e cláusula', () => {
    const { valores } = regras.validarBem({ ...base, instrumento: 'X', emenda_id: '9', inalienavel: true, inalienavel_ate: '2030-01-01' }, { hoje });
    assert.strictEqual(valores.instrumento, null);
    assert.strictEqual(valores.emenda_id, null);
    assert.strictEqual(valores.inalienavel, false);
    assert.strictEqual(valores.inalienavel_ate, null);
  });

  test('datas e valores coerentes', () => {
    assert.ok(regras.validarBem({ ...base, data_aquisicao: '2026-07-01' }, { hoje }).erros.some(e => /futura/.test(e)));
    assert.ok(regras.validarBem({ ...base, valor_residual: '5.000,00' }, { hoje }).erros.some(e => /residual/.test(e)));
    assert.ok(regras.validarBem({ ...base, garantia_ate: '2025-01-01' }, { hoje }).erros.some(e => /garantia/i.test(e)));
    assert.ok(regras.validarBem({ ...base, vida_util_meses: '0' }, { hoje }).erros.some(e => /Vida útil/.test(e)));
    assert.ok(regras.validarBem({ ...base, estado_conservacao: 'quebrado' }, { hoje }).erros.some(e => /conservação inválido/.test(e)));
  });
});

describe('permissões (item 8)', () => {
  const ctx = (o = {}) => ({ userId: 10, admin: false, papeis: new Set(), unidadesGestor: new Set(), ...o });
  const bem = { unidade_id: 1, responsavel_id: 99 };

  test('admin e Patrimônio cadastram; Contabilidade só dados contábeis', () => {
    assert.ok(regras.podeCadastrar(ctx({ admin: true })));
    assert.ok(regras.podeCadastrar(ctx({ papeis: new Set(['patrimonio']) })));
    const cont = ctx({ papeis: new Set(['contabilidade']) });
    assert.ok(!regras.podeCadastrar(cont));
    assert.ok(regras.podeEditarContabil(cont));
    assert.ok(!regras.podeEditarContabil(ctx({ papeis: new Set(['diretoria']) })));
  });

  test('consulta: papéis veem tudo; gestor, a sua unidade; responsável, seus bens', () => {
    assert.ok(regras.podeVerBem(ctx({ papeis: new Set(['diretoria']) }), bem));
    assert.ok(regras.podeVerBem(ctx({ unidadesGestor: new Set([1]) }), bem));
    assert.ok(!regras.podeVerBem(ctx({ unidadesGestor: new Set([2]) }), bem));
    assert.ok(regras.podeVerBem(ctx({ userId: 99 }), bem));
    assert.ok(!regras.podeVerBem(ctx(), bem));
  });

  test('etiqueta: Patrimônio e gestor da unidade; responsável não', () => {
    assert.ok(regras.podeImprimirEtiqueta(ctx({ papeis: new Set(['patrimonio']) }), bem));
    assert.ok(regras.podeImprimirEtiqueta(ctx({ unidadesGestor: new Set([1]) }), bem));
    assert.ok(!regras.podeImprimirEtiqueta(ctx({ userId: 99 }), bem));
    assert.ok(!regras.podeImprimirEtiqueta(ctx({ papeis: new Set(['contabilidade']) }), bem));
  });

  test('papéis do módulo só o admin altera', () => {
    assert.ok(regras.podeGerenciarPapeis(ctx({ admin: true })));
    assert.ok(!regras.podeGerenciarPapeis(ctx({ papeis: new Set(['patrimonio']) })));
  });
});

describe('planilha .xlsx', () => {
  test('gera e lê de volta (texto, número, acentos, vazios)', () => {
    const buf = planilha.gerarXlsx([{ nome: 'Bens', linhas: [['Descrição *', 'Valor'], ['Cadeira <giratória> & "braços"', 1234.5], [null, 7], ['=SOMA(A1)', '']] }]);
    const linhas = planilha.lerXlsx(buf);
    assert.deepStrictEqual(linhas[0], ['Descrição *', 'Valor']);
    assert.deepStrictEqual(linhas[1], ['Cadeira <giratória> & "braços"', 1234.5]);
    assert.strictEqual(linhas[2][1], 7);
    assert.strictEqual(linhas[3][0], '=SOMA(A1)');
  });

  test('recusa arquivo que não é xlsx', () => {
    assert.throws(() => planilha.lerXlsx(Buffer.from('não sou um zip')), planilha.ErroPlanilha);
  });

  test('CSV com ponto e vírgula, aspas e latin1', () => {
    const csv = Buffer.from('Descrição;Valor\r\n"Mesa; redonda";"1.200,00"\r\nCadeira;300\r\n', 'latin1');
    const linhas = planilha.lerCsv(csv);
    assert.deepStrictEqual(linhas[0], ['Descrição', 'Valor']);
    assert.deepStrictEqual(linhas[1], ['Mesa; redonda', '1.200,00']);
  });

  test('data serial do Excel', () => {
    assert.strictEqual(planilha.dataDoExcel(45292), '2024-01-01');
    assert.strictEqual(planilha.dataDoExcel('x'), null);
  });

  test('colunas da letra e do índice', () => {
    assert.strictEqual(planilha.letraColuna(0), 'A');
    assert.strictEqual(planilha.letraColuna(27), 'AB');
    assert.strictEqual(planilha.indiceColuna('AB'), 27);
  });
});

describe('importação', () => {
  test('cabeçalho do modelo é reconhecido com ou sem * e acento', () => {
    const mapa = Importacao.mapearCabecalho(['Descricao *', 'Unidade', 'Responsável (login ou e-mail) *', 'Coluna estranha']);
    assert.deepStrictEqual(mapa.slice(0, 3), ['descricao', 'unidade', 'responsavel']);
    assert.strictEqual(mapa[3], undefined);
  });

  test('lê o modelo preenchido e exige colunas obrigatórias', () => {
    const cab = Importacao.COLUNAS.map(Importacao.tituloColuna);
    const linha = Importacao.COLUNAS.map(c => (c.key === 'descricao' ? 'Cadeira' : (c.key === 'data_aquisicao' ? 45292 : '')));
    const buf = planilha.gerarXlsx([{ nome: 'Bens', linhas: [cab, linha, []] }]);
    const regs = Importacao.lerArquivo(buf, 'xlsx');
    assert.strictEqual(regs.length, 1);
    assert.strictEqual(regs[0].linha, 2);
    assert.strictEqual(regs[0].bruto.descricao, 'Cadeira');
    assert.strictEqual(regs[0].bruto.data_aquisicao, '2024-01-01');
    const sem = planilha.gerarXlsx([{ nome: 'Bens', linhas: [['Descrição'], ['x']] }]);
    assert.throws(() => Importacao.lerArquivo(sem, 'xlsx'), /Faltam colunas obrigatórias/);
  });

  test('valida cada linha com as referências', () => {
    const refs = {
      unidades: new Map([['csc', { id: 1, nome: 'CSC' }]]),
      categorias: new Map([['mobiliario', { id: 7, nome: 'Mobiliário' }]]),
      setores: new Map([['1|financeiro', { id: 3 }]]),
      usuarios: new Map([['joao', { id: 4, nome: 'João', perfil: 'usuario' }], ['maria', { id: 5, nome: 'Maria', perfil: 'usuario' }]]),
      temAcesso: (u, un) => u.id === 4 && un === 1,
      centros: [{ id: 8, codigo: 'CC-01', nome: 'Administração', unidade_id: 1 }],
      fornecedores: new Map(),
      contas: new Map(),
      unidadesComPlano: new Set(),
      contratos: [],
      emendas: [],
    };
    const ok = { descricao: 'Cadeira', categoria: 'Mobiliario', unidade: 'CSC', setor: 'Financeiro', responsavel: 'JOAO', centro_custo: 'cc-01',
      forma_entrada: 'Doação', data_aquisicao: '01/02/2024', valor_aquisicao: '350,00', origem_recurso: 'Recurso próprio', estado_conservacao: 'Bom' };
    const [a, b, c] = Importacao.validarRegistros([
      { linha: 2, bruto: ok },
      { linha: 3, bruto: { ...ok, setor: 'Sala nova', responsavel: 'maria' } },
      { linha: 4, bruto: { ...ok, unidade: 'HCJ', categoria: 'Naves' } },
    ], refs, { hoje: new Date(2026, 0, 1) });
    assert.deepStrictEqual(a.erros, []);
    assert.strictEqual(a.valores.setor_id, 3);
    assert.strictEqual(a.valores.centro_custo_id, 8);
    assert.strictEqual(b.setorNovo, 'Sala nova');
    assert.ok(b.erros.some(e => /não tem acesso/.test(e)), b.erros.join(' | '));
    assert.ok(c.erros.some(e => /Unidade "HCJ"/.test(e)));
    assert.ok(c.erros.some(e => /Categoria "Naves"/.test(e)));
    assert.ok(!c.erros.includes('Escolha a unidade.'));
  });
});

describe('retorno após login', () => {
  test('aceita só caminho interno', () => {
    assert.strictEqual(destinoSeguro('/patrimonio/bens/SNG-000001'), '/patrimonio/bens/SNG-000001');
    assert.strictEqual(destinoSeguro('/processos?pagina=2'), '/processos?pagina=2');
    for (const ruim of ['//evil.com', '/\\evil.com', 'https://evil.com', 'javascript:alert(1)', '/auth/login', '/api/x', '/a\nb', '', null]) {
      assert.strictEqual(destinoSeguro(ruim), null, String(ruim));
    }
  });
});

// ── Fases 2 e 3: movimentações, baixa, depreciação mensal, permissões ─────
describe('regras de movimentação', () => {
  const ctx = (o = {}) => ({ userId: 9, admin: false, papeis: new Set(), unidadesGestor: new Set(), ...o });
  const bem = (o = {}) => ({ id: 1, plaqueta: 'SNG-000001', unidade_id: 1, responsavel_id: 5, situacao: 'ativo', ...o });

  test('bloqueia bem em trânsito, manutenção, cedido, baixado, em outra movimentação ou inventário aberto', () => {
    assert.match(regras.bloqueioMovimentacao(bem({ situacao: 'transito' }), 'transferencia'), /trânsito/);
    assert.match(regras.bloqueioMovimentacao(bem({ situacao: 'manutencao' }), 'transferencia'), /manutenção/);
    assert.match(regras.bloqueioMovimentacao(bem({ situacao: 'cedido' }), 'baixa'), /cedido/);
    assert.match(regras.bloqueioMovimentacao(bem({ situacao: 'baixado' }), 'transferencia'), /baixado/);
    assert.match(regras.bloqueioMovimentacao(bem(), 'transferencia', { movimentacaoAberta: 'MOV-000001' }), /MOV-000001/);
    assert.match(regras.bloqueioMovimentacao(bem(), 'mudanca_interna', { inventarioAberto: 'INV-000001' }), /INV-000001/);
    assert.equal(regras.bloqueioMovimentacao(bem(), 'transferencia'), null);
  });

  test('bem não localizado só pode ser baixado', () => {
    assert.ok(regras.bloqueioMovimentacao(bem({ situacao: 'nao_localizado' }), 'transferencia'));
    assert.equal(regras.bloqueioMovimentacao(bem({ situacao: 'nao_localizado' }), 'baixa'), null);
  });

  test('transferência pula as etapas que o solicitante já cumpre', () => {
    assert.equal(regras.statusInicialTransferencia({ parceria: false, solicitanteAprovaOrigem: false, solicitanteEhPatrimonio: false }), 'solicitada');
    assert.equal(regras.statusInicialTransferencia({ parceria: false, solicitanteAprovaOrigem: true, solicitanteEhPatrimonio: false }), 'em_transito');
    assert.equal(regras.statusInicialTransferencia({ parceria: true, solicitanteAprovaOrigem: true, solicitanteEhPatrimonio: false }), 'aguardando_patrimonio');
    assert.equal(regras.statusInicialTransferencia({ parceria: true, solicitanteAprovaOrigem: true, solicitanteEhPatrimonio: true }), 'em_transito');
  });

  test('baixa exige os documentos do motivo e, na parceria, a autorização do concedente', () => {
    assert.deepEqual(regras.documentosFaltantesBaixa('descarte', [], false), [regras.TIPOS_ARQ_MOV.laudo]);
    assert.deepEqual(regras.documentosFaltantesBaixa('descarte', ['laudo'], false), []);
    assert.equal(regras.documentosFaltantesBaixa('sinistro', ['laudo'], false).length, 0);
    assert.equal(regras.documentosFaltantesBaixa('doacao', ['termo_doacao'], true).length, 1);
    assert.equal(regras.documentosFaltantesBaixa('doacao', ['termo_doacao', 'autorizacao_concedente'], true).length, 0);
    assert.equal(regras.documentosFaltantesBaixa('devolucao_concedente', [], false).length, 1);
  });

  test('responsável pede transferência dos seus bens; manutenção e baixa só gestor ou Patrimônio', () => {
    const resp = ctx({ userId: 5 });
    assert.equal(regras.podeSolicitar(resp, bem(), 'transferencia'), true);
    assert.equal(regras.podeSolicitar(resp, bem(), 'baixa'), false);
    assert.equal(regras.podeSolicitar(ctx({ unidadesGestor: new Set([1]) }), bem(), 'baixa'), true);
    assert.equal(regras.podeSolicitar(ctx(), bem(), 'transferencia'), false);
  });

  test('baixa é aprovada pela Diretoria (ou admin); aceite da parceria pelo Patrimônio', () => {
    assert.equal(regras.podeAprovarBaixa(ctx({ papeis: new Set(['diretoria']) })), true);
    assert.equal(regras.podeAprovarBaixa(ctx({ admin: true })), true);
    assert.equal(regras.podeAprovarBaixa(ctx({ unidadesGestor: new Set([1]) })), false);
    assert.equal(regras.podeAceitarParceria(ctx({ papeis: new Set(['patrimonio']) })), true);
    assert.equal(regras.podeAceitarParceria(ctx({ papeis: new Set(['diretoria']) })), false);
  });
});

describe('depreciação mensal', () => {
  const bem = { valor_aquisicao: 1200, valor_residual: 0, vida_util_meses: 12, data_aquisicao: '2025-01-15' };

  test('lê a competência e o último dia do mês', () => {
    assert.equal(regras.lerCompetencia('2025-02'), '2025-02-01');
    assert.equal(regras.fimDaCompetencia('2024-02-01'), '2024-02-29');
    assert.throws(() => regras.lerCompetencia('02/2025'));
  });

  test('deprecia a partir do mês seguinte à aquisição', () => {
    assert.equal(regras.depreciacaoDoMes(bem, '2025-01-01').valorMes, 0);
    assert.deepEqual(regras.depreciacaoDoMes(bem, '2025-02-01'), { valorMes: 100, acumulada: 100, liquido: 1100 });
  });

  test('para de depreciar quando o bem é baixado e não passa do total', () => {
    assert.equal(regras.depreciacaoDoMes({ ...bem, baixado_em: '2025-03-10' }, '2025-05-01').valorMes, 0);
    assert.equal(regras.depreciacaoDoMes(bem, '2026-03-01').valorMes, 0);
    assert.equal(regras.depreciacaoDoMes(bem, '2026-03-01').liquido, 0);
  });
});
