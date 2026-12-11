// Patrimônio: regras de negócio puras (sem banco)
//
// Rótulos das listas, formato da plaqueta, depreciação linear, validação da
// ficha do bem e a matriz de permissões da especificação (item 8). Tudo aqui é
// testável sem banco — ver tests/patrimonio.test.js.

class ErroPatrimonio extends Error {}

// ── Listas ─────────────────────────────────────────────────────────────────
const FORMAS_ENTRADA = Object.freeze({
  compra: 'Compra',
  doacao: 'Doação',
  cessao: 'Cessão / permissão de uso',
  transferencia_parceria: 'Transferência de parceria',
});

const ORIGENS = Object.freeze({
  proprio: 'Recurso próprio',
  termo_colaboracao: 'Termo de colaboração',
  termo_fomento: 'Termo de fomento',
  contrato_gestao: 'Contrato de gestão',
  convenio: 'Convênio',
  emenda_parlamentar: 'Emenda parlamentar',
  doacao: 'Doação',
});

const SITUACOES = Object.freeze({
  ativo: 'Ativo',
  manutencao: 'Em manutenção',
  cedido: 'Cedido',
  transito: 'Em trânsito',
  nao_localizado: 'Não localizado',
  baixado: 'Baixado',
  cancelado: 'Cancelado',
});

// Situações que a ficha pode receber por edição (com justificativa). Trânsito
// e baixa só acontecem por movimentação; cancelamento tem ação própria.
const SITUACOES_EDITAVEIS = Object.freeze(['ativo', 'manutencao', 'cedido', 'nao_localizado']);

// Fora das listas ativas
const SITUACOES_INATIVAS = Object.freeze(['baixado', 'cancelado']);

const ESTADOS = Object.freeze({
  novo: 'Novo',
  bom: 'Bom',
  regular: 'Regular',
  ruim: 'Ruim',
  inservivel: 'Inservível',
});

const TIPOS_ARQUIVO = Object.freeze({
  foto: 'Foto',
  nota_fiscal: 'Nota fiscal',
  documento: 'Documento',
});

const PAPEIS = Object.freeze({
  patrimonio: 'Setor de Patrimônio (sede)',
  contabilidade: 'Financeiro / Contabilidade',
  diretoria: 'Diretoria Estatutária',
});

// Rótulos dos eventos do histórico e dos campos da ficha
const EVENTOS = Object.freeze({
  cadastro: 'Cadastro do bem',
  importacao: 'Cadastro por importação',
  edicao: 'Ficha editada',
  edicao_contabil: 'Dados contábeis editados',
  correcao_localizacao: 'Correção de localização / situação',
  etiqueta: 'Etiqueta impressa',
  anexo: 'Anexo incluído',
  anexo_removido: 'Anexo retirado da ficha',
  cancelamento: 'Cadastro cancelado',
  transferencia_solicitada: 'Transferência solicitada',
  transferencia_aprovada: 'Transferência aprovada — em trânsito',
  transferencia_recebida: 'Transferência recebida',
  transferencia_recusada: 'Recebimento recusado — volta à origem',
  mudanca_interna: 'Mudança de setor / responsável',
  manutencao_saida: 'Saída para manutenção',
  manutencao_retorno: 'Retorno da manutenção',
  cessao_saida: 'Cessão temporária',
  cessao_retorno: 'Retorno da cessão',
  baixa_solicitada: 'Baixa solicitada',
  baixa: 'Baixa aprovada',
  movimentacao_reprovada: 'Movimentação reprovada',
  movimentacao_cancelada: 'Movimentação cancelada',
  termo: 'Termo gerado para assinatura',
  ocorrencia: 'Ocorrência registrada',
  inventario_conferido: 'Conferido no inventário',
  inventario_nao_localizado: 'Não localizado no inventário',
  inventario_localizado: 'Localizado no inventário',
});

// ── Movimentações (fase 2) ─────────────────────────────────────────────────
const TIPOS_MOV = Object.freeze({
  transferencia: 'Transferência entre unidades',
  mudanca_interna: 'Mudança de setor / responsável',
  manutencao: 'Manutenção',
  cessao: 'Cessão temporária',
  baixa: 'Baixa',
});

const STATUS_MOV = Object.freeze({
  solicitada: 'Solicitada',
  aguardando_patrimonio: 'Aguardando o Patrimônio',
  em_transito: 'Em trânsito',
  em_andamento: 'Fora (aguardando retorno)',
  concluida: 'Concluída',
  recusada: 'Recusada no recebimento',
  reprovada: 'Reprovada',
  cancelada: 'Cancelada',
});
const STATUS_MOV_ABERTOS = Object.freeze(['solicitada', 'aguardando_patrimonio', 'em_transito', 'em_andamento']);

const PILL_MOV = Object.freeze({
  solicitada: 'pill-warn',
  aguardando_patrimonio: 'pill-warn',
  em_transito: 'pill-info',
  em_andamento: 'pill-info',
  concluida: 'pill-ok',
  recusada: 'pill-bad',
  reprovada: 'pill-bad',
  cancelada: 'pill-neutral',
});

const MOTIVOS_BAIXA = Object.freeze({
  doacao: 'Doação',
  venda: 'Venda',
  descarte: 'Descarte por inservibilidade',
  furto_roubo: 'Furto / roubo',
  extravio: 'Extravio',
  sinistro: 'Sinistro',
  devolucao_concedente: 'Devolução ao concedente',
});

const TIPOS_ARQ_MOV = Object.freeze({
  laudo: 'Laudo de inservibilidade',
  boletim_ocorrencia: 'Boletim de ocorrência',
  termo_doacao: 'Termo de doação',
  nf_venda: 'Nota fiscal de venda',
  autorizacao_concedente: 'Autorização do órgão concedente',
  orcamento: 'Orçamento',
  nota_servico: 'Nota fiscal do serviço',
  outro: 'Outro documento',
});

// Anexos exigidos na baixa: cada item é uma lista de tipos aceitos (basta um).
// Bem de parceria exige ainda a autorização do concedente (art. 40 do
// Estatuto e Lei 13.019/2014) — sem ela o sistema bloqueia a baixa.
const DOCS_BAIXA = Object.freeze({
  doacao: [['termo_doacao']],
  venda: [['nf_venda']],
  descarte: [['laudo']],
  furto_roubo: [['boletim_ocorrencia']],
  extravio: [['boletim_ocorrencia']],
  sinistro: [['boletim_ocorrencia', 'laudo']],
  devolucao_concedente: [],
});

function documentosFaltantesBaixa(motivo, tiposAnexados, parceria) {
  const tem = new Set(tiposAnexados || []);
  const exigidos = [...(DOCS_BAIXA[motivo] || [])];
  if (parceria || motivo === 'devolucao_concedente') exigidos.push(['autorizacao_concedente']);
  return exigidos
    .filter(alternativas => !alternativas.some(t => tem.has(t)))
    .map(alternativas => alternativas.map(t => TIPOS_ARQ_MOV[t]).join(' ou '));
}

const TIPOS_TERMO = Object.freeze({
  transferencia: 'Termo de transferência',
  responsabilidade: 'Termo de responsabilidade',
  baixa: 'Termo de baixa',
  inventario: 'Relatório de inventário',
});

const OCORRENCIAS = Object.freeze({
  avaria: 'Avaria / dano',
  nao_localizado: 'Bem não localizado',
  localizado: 'Bem localizado',
  observacao: 'Observação',
});

// Por que este bem não pode entrar numa nova movimentação (ou null).
// Regra 10.4: em trânsito, em manutenção (ou cedido) ou em inventário aberto
// não se movimenta de novo; baixado e cancelado também não.
function bloqueioMovimentacao(bem, tipo, { movimentacaoAberta = null, inventarioAberto = null } = {}) {
  if (!bem) return 'Bem não encontrado.';
  if (bem.situacao === 'cancelado') return `${bem.plaqueta}: cadastro cancelado.`;
  if (bem.situacao === 'baixado') return `${bem.plaqueta}: bem já baixado.`;
  if (movimentacaoAberta) return `${bem.plaqueta}: já está na movimentação ${movimentacaoAberta} em andamento.`;
  if (inventarioAberto) return `${bem.plaqueta}: a unidade está com o inventário ${inventarioAberto} aberto.`;
  if (bem.situacao === 'transito') return `${bem.plaqueta}: está em trânsito.`;
  if (bem.situacao === 'manutencao') return `${bem.plaqueta}: está em manutenção.`;
  if (bem.situacao === 'cedido') return `${bem.plaqueta}: está cedido.`;
  if (bem.situacao === 'nao_localizado' && tipo !== 'baixa') return `${bem.plaqueta}: não localizado — só pode ser baixado ou reencontrado.`;
  return null;
}

// Primeiro status de uma transferência, pulando as etapas que o próprio
// solicitante já cumpre (gestor da origem aprova; Patrimônio dá o aceite).
function statusInicialTransferencia({ parceria, solicitanteAprovaOrigem, solicitanteEhPatrimonio }) {
  if (!solicitanteAprovaOrigem) return 'solicitada';
  if (parceria && !solicitanteEhPatrimonio) return 'aguardando_patrimonio';
  return 'em_transito';
}

// Competência (1º dia do mês) a partir de 'AAAA-MM' ou data
function lerCompetencia(v) {
  const s = String(v || '').trim();
  const r = /^(\d{4})-(\d{2})(?:-\d{2})?$/.exec(s);
  if (!r) throw new ErroPatrimonio('Competência inválida: use AAAA-MM.');
  const a = +r[1];
  const m = +r[2];
  if (a < 1900 || a > 2200 || m < 1 || m > 12) throw new ErroPatrimonio('Competência inválida.');
  return `${a}-${String(m).padStart(2, '0')}-01`;
}

// Último dia do mês da competência 'AAAA-MM-01'
function fimDaCompetencia(comp) {
  const [a, m] = comp.split('-').map(Number);
  const d = new Date(Date.UTC(a, m, 0));
  return d.toISOString().slice(0, 10);
}

// Depreciação do mês da competência: acumulada no fim do mês menos a do fim
// do mês anterior. Bem baixado para de depreciar na data da baixa.
function depreciacaoDoMes(bem, comp) {
  const fim = fimDaCompetencia(comp);
  const [a, m] = comp.split('-').map(Number);
  const fimAnterior = new Date(Date.UTC(a, m - 1, 0)).toISOString().slice(0, 10);
  const limite = (ref) => (bem.baixado_em && String(bem.baixado_em).slice(0, 10) < ref ? String(bem.baixado_em).slice(0, 10) : ref);
  const base = { valor: bem.valor_aquisicao, residual: bem.valor_residual, vidaUtil: bem.vida_util_meses, dataAquisicao: bem.data_aquisicao };
  const ate = depreciacao(base, limite(fim));
  const antes = depreciacao(base, limite(fimAnterior));
  return {
    valorMes: Math.round((ate.acumulada - antes.acumulada) * 100) / 100,
    acumulada: ate.acumulada,
    liquido: ate.liquido,
  };
}

const CAMPOS = Object.freeze({
  plaqueta_anterior: 'Plaqueta anterior', descricao: 'Descrição', categoria_id: 'Categoria', marca: 'Marca', modelo: 'Modelo',
  numero_serie: 'Nº de série', unidade_id: 'Unidade', setor_id: 'Setor / sala', responsavel_id: 'Responsável',
  centro_custo_id: 'Centro de custo', forma_entrada: 'Forma de entrada', fornecedor_id: 'Fornecedor', nf_numero: 'Nº da NF',
  nf_data: 'Data da NF', nf_chave: 'Chave da NF', data_aquisicao: 'Data de aquisição', valor_aquisicao: 'Valor de aquisição',
  garantia_ate: 'Garantia até', contrato_id: 'Contrato', origem_recurso: 'Origem do recurso', instrumento: 'Instrumento',
  orgao_concedente: 'Órgão concedente', emenda_id: 'Emenda', inalienavel: 'Inalienável', inalienavel_ate: 'Inalienável até',
  situacao: 'Situação', estado_conservacao: 'Estado de conservação', conta_contabil_id: 'Conta contábil',
  vida_util_meses: 'Vida útil (meses)', valor_residual: 'Valor residual',
});

const MAX_FOTOS = 5;
const MAX_LOTE = 200;

// Classe visual (pill) por situação
const PILL_SITUACAO = Object.freeze({
  ativo: 'pill-ok',
  manutencao: 'pill-warn',
  cedido: 'pill-info',
  transito: 'pill-info',
  nao_localizado: 'pill-bad',
  baixado: 'pill-neutral',
  cancelado: 'pill-neutral',
});

// ── Plaqueta ───────────────────────────────────────────────────────────────
function formatarPlaqueta(prefixo, numero) {
  const p = String(prefixo || 'SNG').trim().toUpperCase();
  return `${p}-${String(numero).padStart(6, '0')}`;
}

// Prefixo aceito na configuração: 2 a 6 letras/dígitos, começando por letra
function validarPrefixo(v) {
  const p = String(v || '').trim().toUpperCase();
  if (!/^[A-Z][A-Z0-9]{1,5}$/.test(p)) {
    throw new ErroPatrimonio('Prefixo da plaqueta inválido: use de 2 a 6 letras ou números, começando por letra (ex.: SNG).');
  }
  return p;
}

// Normaliza o que veio na URL / busca (maiúsculas, sem espaços)
function normalizarPlaqueta(v) {
  return String(v || '').trim().toUpperCase().replace(/\s+/g, '');
}

// ── Conversões de entrada ──────────────────────────────────────────────────
function texto(v, max = 255) {
  if (v == null) return null;
  const s = String(v).trim().replace(/\s+/g, ' ');
  return s ? s.slice(0, max) : null;
}

function inteiro(v) {
  if (v == null || v === '') return null;
  const n = typeof v === 'number' ? v : parseInt(String(v).trim(), 10);
  return Number.isInteger(n) && n > 0 ? n : null;
}

// Valor em reais: aceita "R$ 1.234,56", "1234,56", "1234.56" e números.
// Devolve número com 2 casas, ou null se vazio. Lança se inválido.
function lerValor(v, rotulo = 'Valor') {
  if (v == null || v === '') return null;
  if (typeof v === 'number') {
    if (!Number.isFinite(v) || v < 0) throw new ErroPatrimonio(`${rotulo} inválido.`);
    return Math.round(v * 100) / 100;
  }
  let s = String(v).trim().replace(/^R\$\s*/i, '').replace(/\s/g, '');
  if (!s) return null;
  if (s.includes(',')) s = s.replace(/\./g, '').replace(',', '.');
  else if (/^\d{1,3}(\.\d{3})+$/.test(s)) s = s.replace(/\./g, '');
  if (!/^\d+(\.\d+)?$/.test(s)) throw new ErroPatrimonio(`${rotulo} inválido: "${v}".`);
  const n = Number(s);
  if (!Number.isFinite(n)) throw new ErroPatrimonio(`${rotulo} inválido: "${v}".`);
  return Math.round(n * 100) / 100;
}

function dataValida(a, m, d) {
  const dt = new Date(Date.UTC(a, m - 1, d));
  return dt.getUTCFullYear() === a && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

// Data: aceita AAAA-MM-DD, DD/MM/AAAA e Date. Devolve 'AAAA-MM-DD' ou null.
function lerData(v, rotulo = 'Data') {
  if (v == null || v === '') return null;
  if (v instanceof Date) {
    if (Number.isNaN(v.getTime())) throw new ErroPatrimonio(`${rotulo} inválida.`);
    // Data local (não UTC): à noite, no Brasil, o UTC já está no dia seguinte
    return `${v.getFullYear()}-${String(v.getMonth() + 1).padStart(2, '0')}-${String(v.getDate()).padStart(2, '0')}`;
  }
  const s = String(v).trim();
  if (!s) return null;
  let a, m, d;
  let r = /^(\d{4})-(\d{2})-(\d{2})/.exec(s);
  if (r) { a = +r[1]; m = +r[2]; d = +r[3]; }
  else if ((r = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(s))) { d = +r[1]; m = +r[2]; a = +r[3]; }
  else throw new ErroPatrimonio(`${rotulo} inválida: "${s}". Use DD/MM/AAAA.`);
  if (a < 1900 || a > 2200 || !dataValida(a, m, d)) throw new ErroPatrimonio(`${rotulo} inválida: "${s}".`);
  return `${a}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

function lerBooleano(v) {
  if (v === true || v === false) return v;
  const s = semAcento(String(v == null ? '' : v)).trim().toLowerCase();
  if (['sim', 's', 'true', '1', 'on', 'yes', 'x'].includes(s)) return true;
  if (['nao', 'n', 'false', '0', 'off', 'no', ''].includes(s)) return false;
  throw new ErroPatrimonio(`Valor "${v}" não é sim/não.`);
}

function semAcento(s) {
  return String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '');
}

// Chave de comparação: sem acento, minúsculas, só letras/dígitos
function chave(s) {
  return semAcento(s).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

// Aceita a chave interna ("emenda_parlamentar") ou o rótulo ("Emenda parlamentar")
function lerOpcao(v, mapa) {
  if (v == null || v === '') return null;
  const s = String(v).trim();
  if (Object.prototype.hasOwnProperty.call(mapa, s)) return s;
  const k = chave(s);
  for (const [id, rotulo] of Object.entries(mapa)) {
    if (chave(id) === k || chave(rotulo) === k) return id;
  }
  // Rótulos com barra ("Cessão / permissão de uso"): aceita só a 1ª parte
  for (const [id, rotulo] of Object.entries(mapa)) {
    if (chave(rotulo.split('/')[0]) === k) return id;
  }
  return undefined;
}

// Chave de acesso da NF-e: 44 dígitos
function lerChaveNF(v) {
  if (v == null || v === '') return null;
  const s = String(v).replace(/\D/g, '');
  if (!s) return null;
  if (s.length !== 44) throw new ErroPatrimonio('A chave da nota fiscal deve ter 44 dígitos.');
  return s;
}

// ── Depreciação linear ─────────────────────────────────────────────────────
// Calculada mês a mês a partir do mês seguinte à aquisição. Conta os meses já
// encerrados na data de referência (o mês corrente entra no último dia dele),
// para que em 31/12 o saldo feche com o balanço. O valor líquido nunca fica
// abaixo do valor residual.
function ultimoDiaDoMes(d) {
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate() === d.getUTCDate();
}

function paraDataUTC(v) {
  if (v instanceof Date) return new Date(Date.UTC(v.getFullYear(), v.getMonth(), v.getDate()));
  const s = String(v).slice(0, 10);
  const [a, m, d] = s.split('-').map(Number);
  return new Date(Date.UTC(a, m - 1, d));
}

function depreciacao({ valor, residual, vidaUtil, dataAquisicao }, referencia = new Date()) {
  const v = Number(valor) || 0;
  const r = Math.min(v, Math.max(0, Number(residual) || 0));
  const vida = parseInt(vidaUtil, 10) || 0;
  const zero = { meses: 0, mensal: 0, acumulada: 0, liquido: v, depreciavel: v - r, totalmenteDepreciado: false };
  if (!dataAquisicao || vida <= 0 || v <= 0) return zero;

  const aq = paraDataUTC(dataAquisicao);
  const ref = paraDataUTC(referencia);
  let meses = (ref.getUTCFullYear() * 12 + ref.getUTCMonth()) - (aq.getUTCFullYear() * 12 + aq.getUTCMonth()) - 1;
  if (ultimoDiaDoMes(ref)) meses += 1;
  meses = Math.max(0, Math.min(vida, meses));

  const depreciavel = v - r;
  const mensal = depreciavel / vida;
  const acumulada = meses >= vida ? depreciavel : Math.round(mensal * meses * 100) / 100;
  return {
    meses,
    mensal: Math.round(mensal * 100) / 100,
    acumulada,
    liquido: Math.round((v - acumulada) * 100) / 100,
    depreciavel,
    totalmenteDepreciado: meses >= vida,
  };
}

// Valor residual padrão a partir do percentual da categoria
function residualPadrao(valor, pct) {
  const v = Number(valor) || 0;
  const p = Number(pct) || 0;
  return Math.round(v * p) / 100;
}

// ── Validação da ficha ─────────────────────────────────────────────────────
// Recebe os campos já convertidos para ids (o controller resolve nomes e
// confere que cada referência existe e pertence à unidade). Devolve
// { valores, erros, avisos } — nunca lança, para a importação poder listar
// todos os problemas de cada linha.
//
// opcoes.estrito: exige fornecedor e NF quando a entrada é compra (cadastro
// manual). Na importação do acervo existente isso vira aviso, porque bens
// antigos muitas vezes não têm a NF à mão.
// opcoes.hoje: data de referência (testes)
function validarBem(entrada, opcoes = {}) {
  const { estrito = true, hoje = new Date() } = opcoes;
  const erros = [];
  const avisos = [];
  const tentar = (fn) => { try { return fn(); } catch (e) { erros.push(e.message); return null; } };

  const v = {
    descricao: texto(entrada.descricao, 255),
    categoria_id: inteiro(entrada.categoria_id),
    marca: texto(entrada.marca, 120),
    modelo: texto(entrada.modelo, 120),
    numero_serie: texto(entrada.numero_serie, 120),
    plaqueta_anterior: texto(entrada.plaqueta_anterior, 60),

    unidade_id: inteiro(entrada.unidade_id),
    setor_id: inteiro(entrada.setor_id),
    responsavel_id: inteiro(entrada.responsavel_id),
    centro_custo_id: inteiro(entrada.centro_custo_id),

    forma_entrada: lerOpcao(entrada.forma_entrada, FORMAS_ENTRADA),
    fornecedor_id: inteiro(entrada.fornecedor_id),
    nf_numero: texto(entrada.nf_numero, 60),
    nf_data: tentar(() => lerData(entrada.nf_data, 'Data da nota fiscal')),
    nf_chave: tentar(() => lerChaveNF(entrada.nf_chave)),
    data_aquisicao: tentar(() => lerData(entrada.data_aquisicao, 'Data de aquisição')),
    valor_aquisicao: tentar(() => lerValor(entrada.valor_aquisicao, 'Valor de aquisição')),
    garantia_ate: tentar(() => lerData(entrada.garantia_ate, 'Garantia')),
    contrato_id: inteiro(entrada.contrato_id),

    origem_recurso: lerOpcao(entrada.origem_recurso, ORIGENS),
    instrumento: texto(entrada.instrumento, 120),
    orgao_concedente: texto(entrada.orgao_concedente, 255),
    emenda_id: inteiro(entrada.emenda_id),
    inalienavel: tentar(() => lerBooleano(entrada.inalienavel)),
    inalienavel_ate: tentar(() => lerData(entrada.inalienavel_ate, 'Data final da inalienabilidade')),

    situacao: entrada.situacao == null || entrada.situacao === '' ? 'ativo' : lerOpcao(entrada.situacao, SITUACOES),
    estado_conservacao: lerOpcao(entrada.estado_conservacao, ESTADOS),

    conta_contabil_id: inteiro(entrada.conta_contabil_id),
    vida_util_meses: entrada.vida_util_meses == null || entrada.vida_util_meses === '' ? null : inteiro(entrada.vida_util_meses),
    valor_residual: tentar(() => lerValor(entrada.valor_residual, 'Valor residual')),
  };

  if (!v.descricao) erros.push('Informe a descrição do bem.');
  if (!v.categoria_id) erros.push('Escolha a categoria.');
  if (!v.unidade_id) erros.push('Escolha a unidade.');
  if (!v.setor_id) erros.push('Informe o setor / sala.');
  if (!v.responsavel_id) erros.push('Escolha o responsável pelo bem.');
  if (!v.centro_custo_id) erros.push('Escolha o centro de custo.');

  if (v.forma_entrada === undefined) erros.push(`Forma de entrada inválida: "${entrada.forma_entrada}".`);
  else if (!v.forma_entrada) erros.push('Escolha a forma de entrada.');

  if (v.origem_recurso === undefined) erros.push(`Origem do recurso inválida: "${entrada.origem_recurso}".`);
  else if (!v.origem_recurso) erros.push('Escolha a origem do recurso.');

  if (v.situacao === undefined) erros.push(`Situação inválida: "${entrada.situacao}".`);
  if (v.estado_conservacao === undefined) erros.push(`Estado de conservação inválido: "${entrada.estado_conservacao}".`);
  else if (!v.estado_conservacao) erros.push('Escolha o estado de conservação.');

  if (!v.data_aquisicao && !erros.some(e => e.startsWith('Data de aquisição'))) erros.push('Informe a data de aquisição.');
  if (v.valor_aquisicao == null && !erros.some(e => e.startsWith('Valor de aquisição'))) erros.push('Informe o valor de aquisição.');

  const hojeISO = lerData(hoje);
  if (v.data_aquisicao && v.data_aquisicao > hojeISO) erros.push('A data de aquisição não pode ser futura.');
  if (v.nf_data && v.data_aquisicao && v.nf_data > hojeISO) erros.push('A data da nota fiscal não pode ser futura.');

  if (v.forma_entrada === 'compra') {
    const faltam = [];
    if (!v.fornecedor_id) faltam.push('o fornecedor');
    if (!v.nf_numero) faltam.push('o número da nota fiscal');
    if (!v.nf_data) faltam.push('a data da nota fiscal');
    if (faltam.length) {
      const msg = `Compra sem ${faltam.join(', ')}.`;
      if (estrito) erros.push(`Para entrada por compra, informe ${faltam.join(', ')}.`);
      else avisos.push(msg);
    }
  }

  // Bem de parceria: instrumento e cláusula de inalienabilidade
  if (v.origem_recurso && v.origem_recurso !== 'proprio') {
    if (!v.instrumento) erros.push('Bem de parceria: informe o instrumento (nº do termo, contrato ou emenda).');
    if (v.inalienavel && !v.inalienavel_ate) erros.push('Informe a data final da cláusula de inalienabilidade.');
  } else if (v.origem_recurso === 'proprio') {
    // Recurso próprio não tem instrumento nem cláusula
    v.instrumento = null;
    v.orgao_concedente = null;
    v.emenda_id = null;
    v.inalienavel = false;
    v.inalienavel_ate = null;
  }
  if (!v.inalienavel) v.inalienavel_ate = null;
  if (v.origem_recurso !== 'emenda_parlamentar') v.emenda_id = null;
  if (v.inalienavel == null) v.inalienavel = false;

  if (v.vida_util_meses != null && (v.vida_util_meses <= 0 || v.vida_util_meses > 1200)) {
    erros.push('Vida útil deve ficar entre 1 e 1200 meses.');
  }
  if (entrada.vida_util_meses != null && entrada.vida_util_meses !== '' && v.vida_util_meses == null) {
    erros.push('Vida útil inválida.');
  }
  if (v.valor_residual != null && v.valor_aquisicao != null && v.valor_residual > v.valor_aquisicao) {
    erros.push('O valor residual não pode ser maior que o valor de aquisição.');
  }
  if (v.garantia_ate && v.data_aquisicao && v.garantia_ate < v.data_aquisicao) {
    erros.push('A garantia não pode terminar antes da aquisição.');
  }

  return { valores: v, erros, avisos };
}

// ── Permissões (item 8 da especificação) ───────────────────────────────────
// ctx = { userId, admin, papeis: Set, unidadesGestor: Set<number> }
function verTudo(ctx) {
  return !!ctx && (ctx.admin || ctx.papeis.size > 0);
}

function podeCadastrar(ctx) {
  return !!ctx && (ctx.admin || ctx.papeis.has('patrimonio'));
}

function podeEditarContabil(ctx) {
  return podeCadastrar(ctx) || (!!ctx && ctx.papeis.has('contabilidade'));
}

function ehGestorDa(ctx, unidadeId) {
  return !!ctx && ctx.unidadesGestor.has(parseInt(unidadeId, 10));
}

function podeVerBem(ctx, bem) {
  if (!ctx || !bem) return false;
  return verTudo(ctx) || ehGestorDa(ctx, bem.unidade_id) || bem.responsavel_id === ctx.userId;
}

function podeImprimirEtiqueta(ctx, bem) {
  return podeCadastrar(ctx) || (!!bem && ehGestorDa(ctx, bem.unidade_id));
}

// Configurações: Patrimônio tudo; Contabilidade só contas e vida útil (categorias)
function podeConfigurar(ctx) {
  return podeEditarContabil(ctx);
}

function podeGerenciarPapeis(ctx) {
  return !!ctx && ctx.admin;
}

// Pode abrir o módulo: quem vê tudo, é gestor de alguma unidade ou é
// responsável por algum bem (este último checado no banco)
function acessoAmplo(ctx) {
  return verTudo(ctx) || (!!ctx && ctx.unidadesGestor.size > 0);
}

function ehResponsavelPelo(ctx, bem) {
  return !!ctx && !!bem && bem.responsavel_id === ctx.userId;
}

// Item 8: solicitar transferência — Patrimônio, gestor e responsável.
// Manutenção, cessão e baixa — Patrimônio e gestor da unidade.
function podeSolicitar(ctx, bem, tipo) {
  if (!ctx || !bem) return false;
  const base = podeCadastrar(ctx) || ehGestorDa(ctx, bem.unidade_id);
  if (tipo === 'transferencia' || tipo === 'mudanca_interna') return base || ehResponsavelPelo(ctx, bem);
  return base;
}

// Aprovar na origem / receber no destino: Patrimônio ou gestor da unidade
function podeAprovarNaUnidade(ctx, unidadeId) {
  return podeCadastrar(ctx) || ehGestorDa(ctx, unidadeId);
}

// Aceite de bem de parceria: setor de Patrimônio
function podeAceitarParceria(ctx) {
  return podeCadastrar(ctx);
}

// Baixa: só a Diretoria Estatutária aprova (o admin do sistema também, para
// não travar enquanto o grupo da Diretoria não estiver configurado)
function podeAprovarBaixa(ctx) {
  return !!ctx && (ctx.admin || ctx.papeis.has('diretoria'));
}

function podeGerenciarInventario(ctx) {
  return podeCadastrar(ctx);
}

// Relatórios: Patrimônio, Contabilidade e Diretoria — todos; gestor — da sua unidade
function podeVerRelatorios(ctx) {
  return verTudo(ctx) || (!!ctx && ctx.unidadesGestor.size > 0);
}

function podeFecharDepreciacao(ctx) {
  return podeEditarContabil(ctx);
}

function podeRegistrarOcorrencia(ctx, bem) {
  return podeCadastrar(ctx) || (!!bem && (ehGestorDa(ctx, bem.unidade_id) || ehResponsavelPelo(ctx, bem)));
}

// ── Campos da ficha por grupo de permissão ─────────────────────────────────
const CAMPOS_CONTABEIS = Object.freeze(['conta_contabil_id', 'vida_util_meses', 'valor_residual']);
const CAMPOS_LOCALIZACAO = Object.freeze(['unidade_id', 'setor_id', 'responsavel_id', 'centro_custo_id', 'situacao']);

module.exports = {
  ErroPatrimonio,
  FORMAS_ENTRADA,
  ORIGENS,
  SITUACOES,
  SITUACOES_EDITAVEIS,
  SITUACOES_INATIVAS,
  ESTADOS,
  TIPOS_ARQUIVO,
  PAPEIS,
  EVENTOS,
  CAMPOS,
  PILL_SITUACAO,
  MAX_FOTOS,
  MAX_LOTE,
  CAMPOS_CONTABEIS,
  CAMPOS_LOCALIZACAO,
  formatarPlaqueta,
  validarPrefixo,
  normalizarPlaqueta,
  texto,
  inteiro,
  lerValor,
  lerData,
  lerBooleano,
  lerOpcao,
  lerChaveNF,
  chave,
  semAcento,
  depreciacao,
  residualPadrao,
  validarBem,
  verTudo,
  podeCadastrar,
  podeEditarContabil,
  ehGestorDa,
  podeVerBem,
  podeImprimirEtiqueta,
  podeConfigurar,
  podeGerenciarPapeis,
  acessoAmplo,
  TIPOS_MOV,
  STATUS_MOV,
  STATUS_MOV_ABERTOS,
  PILL_MOV,
  MOTIVOS_BAIXA,
  TIPOS_ARQ_MOV,
  DOCS_BAIXA,
  TIPOS_TERMO,
  OCORRENCIAS,
  documentosFaltantesBaixa,
  bloqueioMovimentacao,
  statusInicialTransferencia,
  lerCompetencia,
  fimDaCompetencia,
  depreciacaoDoMes,
  ehResponsavelPelo,
  podeSolicitar,
  podeAprovarNaUnidade,
  podeAceitarParceria,
  podeAprovarBaixa,
  podeGerenciarInventario,
  podeVerRelatorios,
  podeFecharDepreciacao,
  podeRegistrarOcorrencia,
};
