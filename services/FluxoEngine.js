// Motor de execução de fluxo
//
// O editor de fluxos produzia um desenho que ninguém lia: etapas, responsáveis,
// prazos, condições de transição e exigência de assinatura eram gravados e
// ignorados. Este módulo é o runtime que faltava — é ele que decide em que
// etapa um processo está, quem pode agir sobre ela e para onde o processo vai
// depois de cada decisão.
//
// Regras que ele respeita, todas vindas do desenho:
//   fluxo_etapas.eh_inicio           → onde o processo entra
//   fluxo_etapas.proprietario_id     → qual grupo pode agir (proprietario_tipo
//                                      é sempre 'grupo': o editor grava fixo)
//   fluxo_etapas.prazo_em_dias       → prazo da tarefa
//   fluxo_etapas.exige_assinatura    → bloqueia avanço sem documento assinado
//                                      (tipo_acao 'assinatura_digital' implica)
//   fluxo_etapas.eh_fim              → conclui o processo ao ser concluída
//   fluxo_edges.condicao_tipo        → qual caminho seguir após a decisão
//   fluxo_edges.etapa_destino_id NULL → "Encerrar o processo": a transição
//                                      conclui o processo em vez de levar a
//                                      outra etapa (ex.: "Se reprovado → encerra")
//
// Efeitos colaterais (auditoria, socket, notificações) só acontecem depois do
// COMMIT: antes, um rollback deixava o usuário avisado de algo que não ocorreu.

const { query, transaction } = require('../config/database');
const { auditLog } = require('../utils/logger');
const notificar = require('../sockets/notificar');

const DECISOES = ['aprovado', 'reprovado'];

// Condições de transição que o motor entende. 'expressao' existe no banco mas
// não é avaliada (seria executar código vindo de dado).
const CONDICOES = ['sempre', 'aprovado', 'reprovado'];

// Tipos de etapa que exigem decisão explícita (aprovar/reprovar).
// 'parecer' é o valor que o editor gravava antes da migration 028; o canônico
// é 'parecer_tecnico', mas o motor aceita os dois.
const TIPOS_DECISAO = new Set(['aprovacao', 'parecer_tecnico', 'parecer']);

class ErroFluxo extends Error {
  constructor(mensagem, codigo = 'FLUXO_ERRO') {
    super(mensagem);
    this.name = 'ErroFluxo';
    this.codigo = codigo;
  }
}

// ── Regras puras (sem banco) ────────────────────────────────────────────────

function normalizarTipoAcao(tipo) {
  if (!tipo) return 'formulario';
  const t = String(tipo).trim();
  return t === 'parecer' ? 'parecer_tecnico' : t;
}

function etapaDecide(etapa) {
  return !!etapa && TIPOS_DECISAO.has(etapa.tipo_acao);
}

function etapaExigeAssinatura(etapa) {
  return !!etapa && (!!etapa.exige_assinatura || etapa.tipo_acao === 'assinatura_digital');
}

// Converte o que vier do editor/IA ("Sim", "Se aprovado", "reprovado"...) na
// condição canônica. Devolve null para valor desconhecido.
function normalizarCondicao(valor) {
  if (valor == null || valor === '') return null;
  const v = String(valor).trim().toLowerCase();
  if (['sempre', 'seguir'].includes(v)) return 'sempre';
  if (['aprovado', 'aprovar', 'sim', 'se aprovado'].includes(v)) return 'aprovado';
  if (['reprovado', 'reprovar', 'não', 'nao', 'rejeitado', 'se reprovado'].includes(v)) return 'reprovado';
  if (v === 'expressao') return 'expressao';
  return null;
}

// Rótulo padrão exibido no editor para cada condição
function rotuloDaCondicao(condicao) {
  if (condicao === 'aprovado') return 'Se aprovado';
  if (condicao === 'reprovado') return 'Se reprovado';
  return 'Sempre';
}

// Escolhe as transições válidas para a decisão tomada
function transicoesValidas(edges, decisao) {
  return edges.filter(e => {
    const tipo = e.condicao_tipo || 'sempre';
    if (tipo === 'sempre') return true;
    if (tipo === 'aprovado') return decisao === 'aprovado';
    if (tipo === 'reprovado') return decisao === 'reprovado';
    // 'expressao' não é avaliada: avaliar string do banco seria execução de
    // código vinda de dado. Fica documentado em validarDesenho().
    return false;
  });
}

// Destinos distintos que uma decisão alcançaria a partir das saídas dadas
function destinosPara(saidas, decisao) {
  return new Set(transicoesValidas(saidas, decisao).map(s => s.etapa_destino_id));
}

// Análise do desenho a partir das linhas já carregadas. Separada da consulta
// para ser testável sem banco.
//   etapas: linhas de fluxo_etapas (+ grupo_unidade_id, grupo_ativo opcionais)
//   edges : linhas de fluxo_edges
//   fluxo : { unidade_id } opcional — valida a unidade dos grupos
function analisarDesenho(etapas, edges, fluxo = null) {
  const problemas = [];
  const erro = (mensagem, etapaId = null) => problemas.push({ nivel: 'erro', mensagem, etapa_id: etapaId });
  const aviso = (mensagem, etapaId = null) => problemas.push({ nivel: 'aviso', mensagem, etapa_id: etapaId });

  if (!etapas || etapas.length === 0) {
    erro('O fluxo não tem nenhuma etapa.');
    return { valido: false, problemas };
  }

  const iniciais = etapas.filter(e => e.eh_inicio);
  if (iniciais.length === 0) {
    erro('Nenhuma etapa marcada como inicial — o fluxo não pode ser iniciado.');
  } else if (iniciais.length > 1) {
    erro(`${iniciais.length} etapas marcadas como iniciais; deve haver exatamente uma.`);
  }

  // O processo termina numa etapa final ou numa transição "Encerrar o processo"
  if (!etapas.some(e => e.eh_fim) && !edges.some(x => x.etapa_destino_id == null)) {
    erro('Nenhum caminho encerra o processo — em alguma etapa, escolha "Encerrar o processo" como próximo passo.');
  }

  etapas.forEach(e => {
    if (!e.proprietario_id) {
      erro(`A etapa "${e.nome}" não tem grupo responsável — ninguém poderá agir nela.`, e.id);
    } else if (e.grupo_ativo === false) {
      erro(`O grupo responsável pela etapa "${e.nome}" está inativo.`, e.id);
    } else if (fluxo && fluxo.unidade_id && e.grupo_unidade_id != null
               && Number(e.grupo_unidade_id) !== Number(fluxo.unidade_id)) {
      erro(`O grupo responsável pela etapa "${e.nome}" é de outra unidade.`, e.id);
    }

    // Etapa final conclui o processo: as saídas dela nunca são seguidas
    if (e.eh_fim) return;

    const saidas = edges.filter(x => x.etapa_origem_id === e.id);
    if (saidas.length === 0) {
      erro(`A etapa "${e.nome}" não diz o que acontece depois — escolha a próxima etapa ou "Encerrar o processo".`, e.id);
      return;
    }

    if (etapaDecide(e)) {
      const conds = saidas.map(s => s.condicao_tipo || 'sempre');
      const temCondicional = conds.includes('aprovado') || conds.includes('reprovado');
      const destAprov = destinosPara(saidas, 'aprovado');
      const destReprov = destinosPara(saidas, 'reprovado');

      if (destReprov.size === 0) {
        erro(`A etapa de decisão "${e.nome}" não diz o que acontece se for reprovada.`, e.id);
      }
      if (destAprov.size === 0) {
        erro(`A etapa de decisão "${e.nome}" não diz o que acontece se for aprovada.`, e.id);
      }
      if (!temCondicional) {
        aviso(`A etapa de decisão "${e.nome}" só tem transições "Sempre": aprovar e reprovar seguem o mesmo caminho.`, e.id);
      }
      if (destAprov.size > 1 || destReprov.size > 1) {
        erro(`A etapa de decisão "${e.nome}" tem caminhos ambíguos: a mesma decisão leva a mais de uma etapa.`, e.id);
      }
    } else {
      // Sem decisão, só transições "Sempre" valem
      const destinos = destinosPara(saidas, null);
      if (destinos.size === 0) {
        erro(`A etapa "${e.nome}" não decide (não é aprovação/parecer), mas todas as suas saídas são condicionais — use "Sempre".`, e.id);
      } else if (destinos.size > 1) {
        aviso(`A etapa "${e.nome}" tem mais de uma saída "Sempre": só a primeira (pela ordem) será seguida.`, e.id);
      }
    }
  });

  // Alcançabilidade a partir da etapa inicial
  if (iniciais.length === 1) {
    const alcancadas = new Set([iniciais[0].id]);
    let mudou = true;
    while (mudou) {
      mudou = false;
      edges.forEach(x => {
        if (x.etapa_destino_id != null && alcancadas.has(x.etapa_origem_id) && !alcancadas.has(x.etapa_destino_id)) {
          alcancadas.add(x.etapa_destino_id);
          mudou = true;
        }
      });
    }
    etapas.filter(e => !alcancadas.has(e.id)).forEach(e => {
      aviso(`A etapa "${e.nome}" não é alcançável a partir da etapa inicial.`, e.id);
    });
  }

  // Expressões customizadas não são avaliadas — avisa em vez de fingir suporte
  if (edges.some(x => x.condicao_tipo === 'expressao')) {
    aviso('Há transição com condição do tipo "expressão", que não é avaliada pelo motor e será ignorada.');
  }
  if (edges.some(x => x.condicao_tipo && x.condicao_tipo !== 'expressao' && !CONDICOES.includes(x.condicao_tipo))) {
    aviso('Há transição com condição desconhecida, que será ignorada pelo motor.');
  }

  return { valido: !problemas.some(p => p.nivel === 'erro'), problemas };
}

// ── Leitura ─────────────────────────────────────────────────────────────────

// Situação atual do processo: etapa, tarefa aberta e quem responde por ela
async function situacao(processoId, cliente = null) {
  const exec = cliente ? cliente.query.bind(cliente) : query;

  const r = await exec(
    `SELECT p.id, p.titulo, p.numero_processo, p.status, p.ativo, p.fluxo_id,
            p.etapa_atual_id, p.unidade_id,
            p.fluxo_iniciado_em, p.fluxo_concluido_em,
            f.nome  AS fluxo_nome,
            e.id    AS etapa_id, e.nome AS etapa_nome, e.codigo AS etapa_codigo,
            e.tipo_acao, e.eh_fim, e.exige_assinatura, e.prazo_em_dias,
            e.proprietario_id AS grupo_id,
            g.nome  AS grupo_nome, g.unidade_id AS grupo_unidade_id,
            t.id    AS tarefa_id, t.prazo, t.iniciada_em
     FROM processos p
     LEFT JOIN fluxos f       ON f.id = p.fluxo_id
     LEFT JOIN fluxo_etapas e ON e.id = p.etapa_atual_id
     LEFT JOIN grupos g       ON g.id = e.proprietario_id
     LEFT JOIN processo_etapas t
            ON t.processo_id = p.id AND t.etapa_id = e.id AND t.status = 'pendente'
     WHERE p.id = $1`,
    [processoId]
  );
  return r.rows[0] || null;
}

// Histórico completo, para a linha do tempo na tela do processo
async function historico(processoId) {
  const r = await query(
    `SELECT pe.*, e.nome AS etapa_nome, e.codigo AS etapa_codigo,
            g.nome AS grupo_nome, u.nome AS responsavel_nome
     FROM processo_etapas pe
     JOIN fluxo_etapas e ON e.id = pe.etapa_id
     LEFT JOIN grupos g  ON g.id = e.proprietario_id
     LEFT JOIN usuarios u ON u.id = pe.responsavel_id
     WHERE pe.processo_id = $1
     ORDER BY pe.iniciada_em ASC, pe.id ASC`,
    [processoId]
  );
  return r.rows;
}

// Caminho previsto a partir de uma etapa: segue o "caminho feliz" (decisões
// aprovadas; nas demais, a primeira saída "Sempre" pela ordem, como avancar()).
// Para numa etapa final, numa saída "Encerrar o processo" ou ao repetir etapa.
//   etapas      : linhas de fluxo_etapas
//   edges       : linhas de fluxo_edges (ordenadas por ordem, id)
//   aPartirDeId : etapa de onde partir (não entra no resultado)
//   incluirPartida: true para incluir a própria etapa de partida
function caminhoPrevisto(etapas, edges, aPartirDeId, { incluirPartida = false } = {}) {
  const porId = new Map(etapas.map(e => [e.id, e]));
  const inicio = porId.get(aPartirDeId);
  if (!inicio) return [];
  const caminho = incluirPartida ? [inicio] : [];
  const vistas = new Set([inicio.id]);
  let atual = inicio;
  while (atual && !atual.eh_fim) {
    const saidas = edges.filter(x => x.etapa_origem_id === atual.id);
    const prox = transicoesValidas(saidas, etapaDecide(atual) ? 'aprovado' : null)[0];
    if (!prox || prox.etapa_destino_id == null || vistas.has(prox.etapa_destino_id)) break;
    atual = porId.get(prox.etapa_destino_id);
    if (!atual) break;
    vistas.add(atual.id);
    caminho.push(atual);
  }
  return caminho;
}

// Etapas que ainda faltam no processo, para o percurso completo na tela.
// Fluxo concluído não tem previsão; fluxo ainda sem etapa parte da inicial.
async function etapasPrevistas(processo, historicoFeito = []) {
  if (!processo || !processo.fluxo_id || processo.fluxo_concluido_em) return [];
  const [etapasR, edgesR] = await Promise.all([
    query(
      `SELECT e.*, g.nome AS grupo_nome
         FROM fluxo_etapas e LEFT JOIN grupos g ON g.id = e.proprietario_id
        WHERE e.fluxo_id = $1`,
      [processo.fluxo_id]
    ),
    query('SELECT * FROM fluxo_edges WHERE fluxo_id = $1 ORDER BY ordem, id', [processo.fluxo_id])
  ]);
  const etapas = etapasR.rows.map(e => ({ ...e, tipo_acao: normalizarTipoAcao(e.tipo_acao) }));
  if (processo.etapa_atual_id) {
    return caminhoPrevisto(etapas, edgesR.rows, processo.etapa_atual_id);
  }
  // Sem etapa atual e sem histórico: o fluxo nem começou
  if (historicoFeito.length === 0) {
    const inicial = etapas.find(e => e.eh_inicio);
    return inicial ? caminhoPrevisto(etapas, edgesR.rows, inicial.id, { incluirPartida: true }) : [];
  }
  return [];
}

// Tarefas abertas endereçadas ao usuário (grupos a que pertence).
//
// A unidade ativa entra pelos dois lados: processos da unidade OU tarefas cujo
// grupo dono é da unidade. O segundo caso existe por causa dos fluxos
// compartilhados (fluxos.unidade_id NULL): o processo é de uma unidade, mas a
// etapa pode ser de um grupo de outra — filtrar só por p.unidade_id escondia a
// tarefa de quem precisa agir.
// Admin enxerga todas as tarefas da unidade ativa.
async function tarefasDoUsuario(usuario, unidadeId, { pagina = 1, porPagina = 25 } = {}) {
  const offset = (pagina - 1) * porPagina;
  const ehAdmin = usuario.perfil === 'admin';

  const filtroGrupo = ehAdmin
    ? ''
    : `AND e.proprietario_id IN (
         SELECT grupo_id FROM usuarios_grupos WHERE usuario_id = $2
       )`;

  const params = ehAdmin
    ? [unidadeId, porPagina, offset]
    : [unidadeId, usuario.id, porPagina, offset];

  const iLimit = ehAdmin ? 2 : 3;

  const r = await query(
    `SELECT pe.id AS tarefa_id, pe.prazo, pe.iniciada_em,
            p.id AS processo_id, p.numero_processo, p.titulo,
            e.nome AS etapa_nome, e.tipo_acao, e.exige_assinatura,
            g.nome AS grupo_nome,
            (pe.prazo IS NOT NULL AND pe.prazo < NOW()) AS atrasada,
            COUNT(*) OVER() AS _total
     FROM processo_etapas pe
     JOIN processos p     ON p.id = pe.processo_id
     JOIN fluxo_etapas e  ON e.id = pe.etapa_id
     LEFT JOIN grupos g   ON g.id = e.proprietario_id
     WHERE pe.status = 'pendente'
       AND p.ativo = true
       AND (p.unidade_id = $1 OR g.unidade_id = $1)
       ${filtroGrupo}
     ORDER BY (pe.prazo IS NULL), pe.prazo ASC, pe.iniciada_em ASC
     LIMIT $${iLimit} OFFSET $${iLimit + 1}`,
    params
  );
  return r.rows;
}

// Documentos vinculados ao processo, com a situação das assinaturas.
// Fonte da verdade: Assinatura digital (assin_pdf + assin_campo). Entram também
// os PDFs gerados de modelo sem assinatura (documentos_gerados, "não requer").
// Documentos inativados ou excluídos não contam.
async function documentosDoProcesso(processoId, cliente = null) {
  const exec = cliente ? cliente.query.bind(cliente) : query;
  const assinados = await exec(
    `SELECT p.id, p.titulo, p.criado_em AS gerado_em, p.status, p.criado_por_nome AS gerado_por_nome,
            COUNT(c.id)::int                                        AS total_assinaturas,
            COUNT(c.id) FILTER (WHERE c.status = 'assinado')::int   AS assinadas,
            COUNT(c.id) FILTER (WHERE c.status <> 'assinado')::int  AS faltantes,
            COUNT(c.id) FILTER (WHERE c.status = 'discordou')::int  AS discordancias
     FROM assin_pdf p
     LEFT JOIN assin_campo c ON c.pdf_id = p.id
     WHERE p.processo_id = $1 AND p.status NOT IN ('inativado', 'cancelado')
     GROUP BY p.id`,
    [processoId]
  );
  const simples = await exec(
    `SELECT d.id, d.titulo, d.gerado_em, u.nome AS gerado_por_nome
     FROM documentos_gerados d
     LEFT JOIN usuarios u ON u.id = d.gerado_por
     WHERE d.processo_id = $1 AND d.token_assinatura IS NULL`,
    [processoId]
  );
  const docs = [
    ...assinados.rows.map(d => ({
      ...d,
      assinaturaPdfId: d.id,
      link: `/assinatura-digital/pdf/${d.id}`,
      totalmenteAssinado: d.total_assinaturas > 0 && ['finalizado', 'pronto_para_selar'].includes(d.status),
    })),
    ...simples.rows.map(d => ({ ...d, total_assinaturas: 0, assinadas: 0, faltantes: 0, discordancias: 0, totalmenteAssinado: false })),
  ];
  return docs.sort((a, b) => new Date(b.gerado_em) - new Date(a.gerado_em));
}

// ── Autorização ─────────────────────────────────────────────────────────────

// Quem pode agir numa etapa: membro do grupo proprietário, ou admin.
// Gestor NÃO recebe passe livre de propósito — o dono da etapa é o grupo
// definido no desenho; caso contrário o fluxo vira decorativo de novo.
async function podeAgir(usuario, etapa) {
  if (!etapa) return false;
  if (usuario.perfil === 'admin') return true;
  if (!etapa.proprietario_id && !etapa.grupo_id) return false;

  const grupoId = etapa.grupo_id || etapa.proprietario_id;
  const r = await query(
    'SELECT 1 FROM usuarios_grupos WHERE usuario_id = $1 AND grupo_id = $2 LIMIT 1',
    [usuario.id, grupoId]
  );
  return r.rows.length > 0;
}

// ── Validação do desenho ────────────────────────────────────────────────────

// Um fluxo mal desenhado só se revelava quando o processo travava. Isto detecta
// os problemas antes: sem início, etapa sem saída que não é fim, etapa de
// decisão sem caminho de reprovação, caminhos ambíguos, etapa inalcançável,
// grupo de outra unidade.
async function validarDesenho(fluxoId, cliente = null) {
  const exec = cliente ? cliente.query.bind(cliente) : query;
  const [fluxoR, etapasR, edgesR] = await Promise.all([
    exec('SELECT id, unidade_id FROM fluxos WHERE id = $1', [fluxoId]),
    exec(
      `SELECT e.*, g.unidade_id AS grupo_unidade_id, g.ativo AS grupo_ativo
       FROM fluxo_etapas e
       LEFT JOIN grupos g ON g.id = e.proprietario_id
       WHERE e.fluxo_id = $1 ORDER BY e.ordem, e.id`,
      [fluxoId]
    ),
    exec('SELECT * FROM fluxo_edges WHERE fluxo_id = $1 ORDER BY ordem, id', [fluxoId])
  ]);
  return analisarDesenho(etapasR.rows, edgesR.rows, fluxoR.rows[0] || null);
}

// ── Execução ────────────────────────────────────────────────────────────────

function calcularPrazo(prazoEmDias) {
  if (!prazoEmDias || prazoEmDias <= 0) return null;
  const d = new Date();
  d.setDate(d.getDate() + prazoEmDias);
  return d;
}

// Acumulador dos efeitos que só podem acontecer depois do COMMIT
function novosEventos() {
  return { auditoria: [], processos: [], novasTarefas: [] };
}

// Executa os efeitos colaterais. Nunca lança: a transação já foi confirmada.
function posCommit(eventos) {
  if (!eventos) return;
  eventos.auditoria.forEach(([acao, usuarioId, detalhes]) => {
    try { auditLog(acao, usuarioId, detalhes); } catch (_) { /* auditoria não derruba */ }
  });
  eventos.processos.forEach(([unidadeId, dados]) => {
    try { notificar.processoAtualizado(unidadeId, dados); } catch (_) { /* idem */ }
  });
  eventos.novasTarefas.forEach(t => {
    notificarNovaTarefa(t).catch(err =>
      console.warn(`⚠️  Falha ao notificar nova tarefa (processo ${t.processoId}): ${err.message}`));
  });
}

function dataBR(d) {
  return d ? new Date(d).toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo' }) : null;
}

// Notifica os membros do grupo dono da etapa que há uma tarefa nova
async function notificarNovaTarefa({ processoId, titulo, numero, etapaNome, grupoId, prazo }) {
  if (!grupoId) return;
  const NotificacaoController = require('../controllers/NotificacaoController');
  const ref = numero || `#${processoId}`;
  await NotificacaoController.criarParaGrupos({
    titulo: `Nova tarefa: ${etapaNome} — ${ref}`,
    mensagem: `O processo ${ref} "${titulo}" aguarda a etapa "${etapaNome}", de responsabilidade do seu grupo.` +
      (prazo ? ` Prazo: ${dataBR(prazo)}.` : '') +
      `\n\nAcesse: /processos/${processoId}`,
    tipo: 'tarefa_fluxo'
  }, [grupoId]);
}

// Abre a tarefa de uma etapa e aponta o processo para ela
async function abrirTarefa(cliente, processo, etapa, eventos) {
  const prazo = calcularPrazo(etapa.prazo_em_dias);

  await cliente.query(
    `INSERT INTO processo_etapas (processo_id, etapa_id, status, prazo)
     VALUES ($1, $2, 'pendente', $3)
     ON CONFLICT DO NOTHING`,
    [processo.id, etapa.id, prazo]
  );
  await cliente.query(
    'UPDATE processos SET etapa_atual_id = $1, atualizado_em = NOW() WHERE id = $2',
    [etapa.id, processo.id]
  );

  if (eventos) {
    eventos.novasTarefas.push({
      processoId: processo.id,
      titulo: processo.titulo,
      numero: processo.numero_processo,
      etapaNome: etapa.nome,
      grupoId: etapa.proprietario_id,
      prazo
    });
  }
  return prazo;
}

// Coloca o processo na etapa inicial, usando a transação de quem chama.
// Devolve { etapa, prazo, eventos } — quem chama executa posCommit(eventos)
// depois do COMMIT.
async function iniciarNaTransacao(cliente, processoId, fluxoId, { usuarioId } = {}) {
  const pr = await cliente.query(
    'SELECT id, titulo, numero_processo, unidade_id FROM processos WHERE id = $1 FOR UPDATE',
    [processoId]
  );
  if (pr.rows.length === 0) throw new ErroFluxo('Processo não encontrado', 'NAO_ENCONTRADO');
  const processo = pr.rows[0];

  const inicial = await cliente.query(
    `SELECT * FROM fluxo_etapas WHERE fluxo_id = $1 AND eh_inicio = true ORDER BY ordem, id LIMIT 1`,
    [fluxoId]
  );
  if (inicial.rows.length === 0) {
    throw new ErroFluxo(
      'O fluxo escolhido não tem etapa inicial definida e não pode ser iniciado.',
      'SEM_INICIO'
    );
  }

  const eventos = novosEventos();
  const etapa = inicial.rows[0];
  const prazo = await abrirTarefa(cliente, processo, etapa, eventos);
  await cliente.query(
    `UPDATE processos
     SET fluxo_iniciado_em = COALESCE(fluxo_iniciado_em, NOW()), status = 'em_andamento'
     WHERE id = $1`,
    [processoId]
  );

  eventos.auditoria.push(['FLUXO_INICIADO', usuarioId, { processoId, fluxoId, etapaId: etapa.id }]);
  eventos.processos.push([processo.unidade_id, { processoId, status: 'em_andamento', titulo: processo.titulo }]);
  return { etapa, prazo, eventos };
}

// Coloca o processo na etapa inicial do fluxo escolhido (transação própria)
async function iniciar(processoId, fluxoId, { usuarioId } = {}) {
  if (!fluxoId) return null;
  const r = await transaction(c => iniciarNaTransacao(c, processoId, fluxoId, { usuarioId }));
  posCommit(r.eventos);
  return { etapa: r.etapa, prazo: r.prazo };
}

// Reinicia o fluxo de um processo que ficou sem etapa atual sem ter sido
// concluído (ex.: criado antes da validação de desenho existir). Só admin.
async function reiniciar(processoId, usuario) {
  if (!usuario || usuario.perfil !== 'admin') {
    throw new ErroFluxo('Somente o administrador pode reiniciar o fluxo.', 'SEM_PERMISSAO');
  }
  const r = await transaction(async (cliente) => {
    const pr = await cliente.query(
      `SELECT id, fluxo_id, etapa_atual_id, fluxo_concluido_em, ativo
       FROM processos WHERE id = $1 FOR UPDATE`,
      [processoId]
    );
    const p = pr.rows[0];
    if (!p || !p.ativo) throw new ErroFluxo('Processo não encontrado', 'NAO_ENCONTRADO');
    if (!p.fluxo_id) throw new ErroFluxo('Este processo não segue nenhum fluxo.', 'SEM_FLUXO');
    if (p.etapa_atual_id) throw new ErroFluxo('O processo já está em uma etapa do fluxo.', 'EM_ANDAMENTO');
    if (p.fluxo_concluido_em) throw new ErroFluxo('O fluxo deste processo já foi concluído.', 'JA_CONCLUIDO');

    const diag = await validarDesenho(p.fluxo_id, cliente);
    if (!diag.valido) {
      throw new ErroFluxo(
        'O fluxo tem erros de configuração: ' + diag.problemas.filter(x => x.nivel === 'erro').map(x => x.mensagem).join(' '),
        'DESENHO_INVALIDO'
      );
    }

    await cliente.query(
      `UPDATE processo_etapas SET status = 'cancelada', concluida_em = NOW()
       WHERE processo_id = $1 AND status = 'pendente'`,
      [processoId]
    );
    const ini = await iniciarNaTransacao(cliente, processoId, p.fluxo_id, { usuarioId: usuario.id });
    ini.eventos.auditoria.push(['FLUXO_REINICIADO', usuario.id, { processoId, fluxoId: p.fluxo_id }]);
    return ini;
  });
  posCommit(r.eventos);
  return { etapa: r.etapa, prazo: r.prazo };
}

// Confere a exigência de assinatura: precisa haver documento vinculado ao
// processo e todos os documentos vinculados que pedem assinatura precisam estar
// completamente assinados.
async function conferirAssinaturas(cliente, processoId) {
  const docs = await documentosDoProcesso(processoId, cliente);
  const comAssinatura = docs.filter(d => d.total_assinaturas > 0);
  const incompletos = comAssinatura.filter(d => !d.totalmenteAssinado);

  if (comAssinatura.length === 0) {
    throw new ErroFluxo(
      'Esta etapa exige um documento assinado eletronicamente vinculado ao processo. ' +
      'Use "Gerar documento" na página do processo e colete as assinaturas.',
      'ASSINATURA_PENDENTE'
    );
  }
  if (incompletos.length > 0) {
    const lista = incompletos.map(d => `"${d.titulo}" (${d.faltantes} pendente${d.faltantes > 1 ? 's' : ''})`).join(', ');
    throw new ErroFluxo(`Ainda há assinaturas pendentes: ${lista}.`, 'ASSINATURA_PENDENTE');
  }
}

// Conclui a etapa atual e move o processo adiante.
//
// Concorrência: a linha do processo é travada (FOR UPDATE) e a situação é lida
// de novo dentro da transação. Se o chamador informa a tarefa sobre a qual o
// usuário decidiu (tarefaId), uma segunda requisição que chegue depois da
// primeira é recusada em vez de agir sobre a etapa seguinte.
async function avancar(processoId, usuario, { decisao = null, observacao = null, tarefaId = null } = {}) {
  if (decisao && !DECISOES.includes(decisao)) {
    throw new ErroFluxo(`Decisão inválida: ${decisao}`, 'DECISAO_INVALIDA');
  }

  const r = await transaction(async (cliente) => {
    const trava = await cliente.query(
      'SELECT id FROM processos WHERE id = $1 FOR UPDATE',
      [processoId]
    );
    if (trava.rows.length === 0) throw new ErroFluxo('Processo não encontrado', 'NAO_ENCONTRADO');

    const atual = await situacao(processoId, cliente);
    if (!atual || !atual.ativo) throw new ErroFluxo('Processo não encontrado', 'NAO_ENCONTRADO');
    if (!atual.fluxo_id) throw new ErroFluxo('Este processo não segue nenhum fluxo.', 'SEM_FLUXO');
    if (!atual.etapa_atual_id) {
      throw new ErroFluxo(
        atual.fluxo_concluido_em ? 'O fluxo deste processo já foi concluído.' : 'O processo não está em nenhuma etapa do fluxo.',
        'JA_CONCLUIDO'
      );
    }
    if (!atual.tarefa_id) throw new ErroFluxo('Não há tarefa aberta nesta etapa.', 'SEM_TAREFA');

    const esperada = tarefaId != null && tarefaId !== '' ? parseInt(tarefaId, 10) : null;
    if (esperada && esperada !== atual.tarefa_id) {
      throw new ErroFluxo('Esta etapa já foi concluída por outra pessoa.', 'CONCORRENCIA');
    }

    if (!(await podeAgir(usuario, atual))) {
      throw new ErroFluxo(
        `Esta etapa é de responsabilidade do grupo "${atual.grupo_nome || '—'}".`,
        'SEM_PERMISSAO'
      );
    }

    // Etapa de decisão exige decisão explícita; as demais não aceitam decisão
    // (uma "reprovação" numa etapa de formulário seguiria um caminho que o
    // desenho não prevê)
    if (etapaDecide(atual) && !decisao) {
      throw new ErroFluxo('Esta etapa exige aprovar ou reprovar.', 'DECISAO_OBRIGATORIA');
    }
    if (!etapaDecide(atual) && decisao) {
      throw new ErroFluxo('Esta etapa não é de aprovação: use "Concluir etapa".', 'DECISAO_INVALIDA');
    }

    // Exigência de assinatura declarada no desenho.
    // Reprovar não exige assinatura: barrar a reprovação por falta de assinatura
    // deixaria o processo sem saída quando o documento fosse justamente o problema.
    if (etapaExigeAssinatura(atual) && decisao !== 'reprovado') {
      await conferirAssinaturas(cliente, processoId);
    }

    // Fecha a tarefa atual. 0 linhas = alguém fechou antes de nós.
    const fechou = await cliente.query(
      `UPDATE processo_etapas
       SET status = $1, decisao = $2, observacao = $3, responsavel_id = $4, concluida_em = NOW()
       WHERE id = $5 AND status = 'pendente'`,
      [decisao === 'reprovado' ? 'rejeitada' : 'concluida', decisao, observacao, usuario.id, atual.tarefa_id]
    );
    if (fechou.rowCount === 0) {
      throw new ErroFluxo('Esta etapa já foi concluída por outra pessoa.', 'CONCORRENCIA');
    }

    const eventos = novosEventos();

    // Conclui o processo: na etapa final ou numa transição "Encerrar o processo"
    const concluir = async () => {
      // O desfecho é a última decisão tomada no percurso (a desta etapa, se
      // ela decide). Etapa final de "Reprovado" alcançada por reprovação
      // termina o processo como rejeitado, mesmo sendo só um "concluir".
      let decisaoFinal = decisao;
      if (!decisaoFinal) {
        const ult = await cliente.query(
          `SELECT decisao FROM processo_etapas
           WHERE processo_id = $1 AND decisao IS NOT NULL
           ORDER BY concluida_em DESC NULLS LAST, id DESC LIMIT 1`,
          [processoId]
        );
        decisaoFinal = ult.rows[0] ? ult.rows[0].decisao : null;
      }
      const statusFinal = decisaoFinal === 'reprovado' ? 'rejeitado' : 'aprovado';
      await cliente.query(
        `UPDATE processos
         SET etapa_atual_id = NULL, fluxo_concluido_em = NOW(), status = $1,
             ${statusFinal === 'rejeitado' ? 'rejeitado_por = $2, rejeitado_em = NOW()' : 'aprovado_por = $2, aprovado_em = NOW()'},
             atualizado_em = NOW()
         WHERE id = $3`,
        [statusFinal, usuario.id, processoId]
      );

      eventos.auditoria.push(['FLUXO_CONCLUIDO', usuario.id, { processoId, statusFinal, etapaId: atual.etapa_atual_id, decisao }]);
      eventos.processos.push([atual.unidade_id, { processoId, status: statusFinal, titulo: atual.titulo }]);
      return { concluido: true, status: statusFinal, proximaEtapa: null, eventos };
    };

    if (atual.eh_fim) return concluir();

    const edgesR = await cliente.query(
      'SELECT * FROM fluxo_edges WHERE etapa_origem_id = $1 ORDER BY ordem, id',
      [atual.etapa_atual_id]
    );
    const candidatas = transicoesValidas(edgesR.rows, decisao);

    // Etapa que não é final e não tem saída válida: desenho quebrado (ex.: a
    // etapa seguinte foi excluída). Antes isso concluía o processo como
    // aprovado; agora a transação é desfeita e o processo continua pendente.
    if (candidatas.length === 0) {
      throw new ErroFluxo(
        `O fluxo está mal configurado: a etapa "${atual.etapa_nome}" não tem transição de saída` +
        (decisao ? ` para a decisão "${decisao}"` : '') +
        '. O processo continua nesta etapa — avise o responsável pelo fluxo.',
        'DESENHO_INVALIDO'
      );
    }

    // Segue para a primeira transição válida (ordem define a precedência).
    // Paralelismo (fork) não é suportado: o desenho não tem gateway para isso.
    // Transição sem destino = "Encerrar o processo".
    if (candidatas[0].etapa_destino_id == null) return concluir();
    const destinoR = await cliente.query(
      'SELECT * FROM fluxo_etapas WHERE id = $1',
      [candidatas[0].etapa_destino_id]
    );
    const proxima = destinoR.rows[0];
    if (!proxima) throw new ErroFluxo('Transição aponta para etapa inexistente.', 'DESENHO_INVALIDO');

    const prazo = await abrirTarefa(cliente, atual, proxima, eventos);
    await cliente.query(
      `UPDATE processos SET status = 'em_andamento', atualizado_em = NOW() WHERE id = $1`,
      [processoId]
    );

    eventos.auditoria.push(['FLUXO_AVANCOU', usuario.id, {
      processoId, de: atual.etapa_codigo, para: proxima.codigo, decisao
    }]);
    eventos.processos.push([atual.unidade_id, { processoId, status: 'em_andamento', titulo: atual.titulo }]);

    return {
      concluido: false,
      status: 'em_andamento',
      proximaEtapa: { id: proxima.id, nome: proxima.nome, prazo },
      eventos
    };
  });

  posCommit(r.eventos);
  const { eventos, ...resultado } = r;
  return resultado;
}

// Avisa (uma única vez) o grupo dono de cada tarefa que passou do prazo.
// A marcação e a seleção são atômicas (FOR UPDATE SKIP LOCKED): com mais de
// uma réplica rodando o agendador, cada tarefa é avisada por uma só.
async function notificarTarefasAtrasadas({ limite = 200 } = {}) {
  const r = await query(
    `WITH alvo AS (
       SELECT pe.id
       FROM processo_etapas pe
       JOIN processos p ON p.id = pe.processo_id
       WHERE pe.status = 'pendente'
         AND pe.prazo IS NOT NULL AND pe.prazo < NOW()
         AND pe.notificada_atraso_em IS NULL
         AND p.ativo = true
       ORDER BY pe.prazo
       LIMIT $1
       FOR UPDATE OF pe SKIP LOCKED
     )
     UPDATE processo_etapas pe
        SET notificada_atraso_em = NOW()
       FROM alvo, processos p, fluxo_etapas e
      WHERE pe.id = alvo.id AND p.id = pe.processo_id AND e.id = pe.etapa_id
     RETURNING pe.id, pe.prazo, p.id AS processo_id, p.titulo, p.numero_processo,
               p.unidade_id, e.nome AS etapa_nome, e.proprietario_id AS grupo_id`,
    [limite]
  );

  const NotificacaoController = require('../controllers/NotificacaoController');
  for (const t of r.rows) {
    const ref = t.numero_processo || `#${t.processo_id}`;
    try {
      await NotificacaoController.criarParaGrupos({
        titulo: `Tarefa atrasada: ${t.etapa_nome} — ${ref}`,
        mensagem: `A etapa "${t.etapa_nome}" do processo ${ref} "${t.titulo}" venceu em ${dataBR(t.prazo)}.` +
          `\n\nAcesse: /processos/${t.processo_id}`,
        tipo: 'tarefa_atrasada'
      }, [t.grupo_id]);
      notificar.processoRequerAtencao(t.unidade_id, {
        processoId: t.processo_id, titulo: t.titulo, prioridade: 'alta'
      });
    } catch (err) {
      console.warn(`⚠️  Falha ao avisar atraso da tarefa ${t.id}: ${err.message}`);
    }
  }
  return r.rows.length;
}

module.exports = {
  ErroFluxo,
  CONDICOES,
  situacao,
  historico,
  caminhoPrevisto,
  etapasPrevistas,
  tarefasDoUsuario,
  documentosDoProcesso,
  podeAgir,
  validarDesenho,
  analisarDesenho,
  iniciar,
  iniciarNaTransacao,
  reiniciar,
  posCommit,
  avancar,
  notificarTarefasAtrasadas,
  transicoesValidas,
  calcularPrazo,
  normalizarTipoAcao,
  normalizarCondicao,
  rotuloDaCondicao,
  etapaDecide,
  etapaExigeAssinatura
};
