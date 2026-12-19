const fs = require('fs');
const { query, transaction } = require('../config/database');
const { auditLog } = require('../utils/logger');
const { unidadeDaRequisicao, semUnidade } = require('../utils/unidadeScope');
const { esperaJson } = require('../utils/requestType');
const { lerPaginacao, montarMeta, limitOffset } = require('../utils/paginacao');
const notificar = require('../sockets/notificar');
const FluxoEngine = require('../services/FluxoEngine');
const ProcessoVinculo = require('../models/ProcessoVinculo');
const Emenda = require('../models/Emenda');
const escopoUnidades = require('../services/escopoUnidades');
const acesso = require('../services/acesso');
const Anexos = require('../services/processoAnexos');

// Status em que o processo já terminou: não aceita mais edição nem decisão
const STATUS_FINAIS = ['aprovado', 'rejeitado'];

function ehAdmin(req) {
  return !!req.user && req.user.perfil === 'admin';
}

function ehGestor(req) {
  return !!req.user && ['admin', 'gestor'].includes(req.user.perfil);
}

function lerInt(v) {
  if (v === undefined || v === null || v === '') return null;
  const n = parseInt(v, 10);
  return Number.isNaN(n) ? null : n;
}

function texto(v) {
  return v != null && String(v).trim() ? String(v).trim() : null;
}

function concluido(p) {
  return STATUS_FINAIS.includes(p.status) || !!p.fluxo_concluido_em;
}

// Responde erro do motor de fluxo no formato da requisição
function responderErroFluxo(req, res, err, id) {
  const status = err.codigo === 'SEM_PERMISSAO' ? 403
    : err.codigo === 'NAO_ENCONTRADO' ? 404
    : err.codigo === 'CONCORRENCIA' ? 409 : 422;
  if (esperaJson(req)) {
    return res.status(status).json({ success: false, codigo: err.codigo, message: err.message });
  }
  req.flash && req.flash('error', err.message);
  return res.redirect(`/processos/${id}`);
}

// Remove arquivos enviados quando a criação é desfeita: sem isso o disco
// acumulava anexos de processos que não existem
function descartarUploads(files) {
  (files || []).forEach(f => {
    if (f && f.path) fs.promises.unlink(f.path).catch(() => {});
  });
}

// Processo acessível ao usuário na unidade ativa.
// Além dos processos da própria unidade, o usuário enxerga o processo cuja
// etapa atual é do grupo dele — necessário para fluxos compartilhados, em que
// a etapa pode pertencer a um grupo de outra unidade.
// Com { incluirVinculados: true } (só na tela do processo) também vale o
// processo vinculado a uma unidade/emenda de qualquer unidade do usuário.
// Decisões e edição continuam exigindo a unidade de origem ou a etapa.
async function buscarProcessoAcessivel(req, id, { incluirVinculados = false } = {}) {
  const pid = lerInt(id);
  if (!pid) return null;
  const unidadeId = unidadeDaRequisicao(req);
  const permitidas = incluirVinculados ? (req.unidadesPermitidas || []).map(n => parseInt(n, 10)) : [];
  const r = await query(
    `SELECT p.*,
            COALESCE(cc.nome, cta.nome) AS centro_custo_nome,
            u.nome  AS criado_por_nome,
            fo.nome_fantasia AS fornecedor_fantasia, fo.razao_social AS fornecedor_razao, fo.nome AS fornecedor_nome
     FROM processos p
     LEFT JOIN centros_custo cc    ON p.centro_custo_id = cc.id
     LEFT JOIN contas_contabeis cta ON p.conta_contabil_id = cta.id
     LEFT JOIN usuarios u          ON p.criado_por = u.id
     LEFT JOIN fornecedores fo     ON fo.id = p.fornecedor_id
     WHERE p.id = $1 AND p.ativo = true
       AND (p.unidade_id = $2
            OR EXISTS (
              SELECT 1 FROM fluxo_etapas e
              JOIN usuarios_grupos ug ON ug.grupo_id = e.proprietario_id AND ug.usuario_id = $3
              WHERE e.id = p.etapa_atual_id
            )
            OR EXISTS (
              SELECT 1 FROM processo_vinculos v
              WHERE v.processo_id = p.id AND v.unidade_id = ANY($4::int[])
            ))`,
    [pid, unidadeId, req.user.id, permitidas]
  );
  return r.rows[0] || null;
}

// Fluxos que podem ser escolhidos num processo novo: da unidade ativa ou
// compartilhados, e sem erro de desenho (um fluxo sem etapa inicial deixava o
// processo criado e parado para sempre).
async function fluxosDisponiveis(unidadeId) {
  const r = await query(
    `SELECT id, nome, slug, unidade_id FROM fluxos
     WHERE ativo = true AND (unidade_id IS NULL OR unidade_id = $1)
     ORDER BY nome`,
    [unidadeId]
  );
  const diagnosticos = await Promise.all(r.rows.map(f => FluxoEngine.validarDesenho(f.id)));
  return r.rows.map((f, i) => ({ ...f, diagnostico: diagnosticos[i] }));
}

// Ano corrente no fuso de Brasília (o servidor roda em UTC: às 21h de 31/12
// já seria o ano seguinte)
function anoBrasilia() {
  return parseInt(new Date().toLocaleString('en-US', { timeZone: 'America/Sao_Paulo', year: 'numeric' }), 10);
}

class ProcessoController {
  // Listar processos
  static async index(req, res) {
    try {
      if (semUnidade(req, res)) return;
      const unidadeId = unidadeDaRequisicao(req);

      // Sub-unidade escolhida no seletor do topo: só os processos ligados a
      // ela (vinculados à emenda ou com centro de custo da emenda).
      // ?emenda=todas mostra a unidade inteira sem trocar o seletor.
      const emendaCtx = req.emendaSelecionada && req.query.emenda !== 'todas' ? req.emendaSelecionada : null;
      const params = [unidadeId];
      let filtroEmenda = '';
      if (emendaCtx) {
        params.push(emendaCtx.id);
        filtroEmenda = `
           AND (EXISTS (SELECT 1 FROM processo_vinculos v WHERE v.processo_id = p.id AND v.emenda_id = $2)
                OR cc.emenda_id = $2)`;
      }

      const pag = lerPaginacao(req);
      const { sql: limite, valores: valoresLimite } = limitOffset(params.length + 1, pag);

      // Processos da unidade e os de outras unidades vinculados a ela
      // (diretamente ou por uma emenda dela)
      const processos = await query(
        `SELECT p.*,
         COALESCE(cc.nome, cta.nome) as centro_custo_nome,
         u.nome as criado_por_nome,
         uo.nome AS unidade_origem_nome,
         fe.nome AS etapa_atual_nome,
         ge.nome AS etapa_atual_grupo,
         (SELECT COUNT(*)::int FROM processo_vinculos v WHERE v.processo_id = p.id) AS total_vinculos,
         COUNT(*) OVER() AS _total
         FROM processos p
         LEFT JOIN centros_custo cc ON p.centro_custo_id = cc.id
         LEFT JOIN contas_contabeis cta ON p.conta_contabil_id = cta.id
         LEFT JOIN usuarios u ON p.criado_por = u.id
         LEFT JOIN unidades uo ON uo.id = p.unidade_id
         LEFT JOIN fluxo_etapas fe ON fe.id = p.etapa_atual_id
         LEFT JOIN grupos ge ON ge.id = fe.proprietario_id
         WHERE p.ativo = true
           AND (p.unidade_id = $1
                OR EXISTS (SELECT 1 FROM processo_vinculos v WHERE v.processo_id = p.id AND v.unidade_id = $1))` +
         filtroEmenda + `
         ORDER BY p.criado_em DESC` + limite,
        [...params, ...valoresLimite]
      );

      const { itens, meta } = montarMeta(pag, processos.rows, '/processos', req.query);

      res.render('processos/index', {
        title: 'Processos - DataFlow',
        user: req.user,
        processos: itens,
        unidadeAtualId: unidadeId,
        emendaFiltro: emendaCtx,
        meta
      });
    } catch (error) {
      console.error('Erro ao listar processos:', error);
      res.status(500).render('error', { title: 'Erro', message: 'Erro ao listar processos', user: req.user });
    }
  }

  // Centros de custo ativos da unidade (Gestão > Centros de custo), em grupos:
  // primeiro os da própria unidade, depois um grupo por emenda (sub-unidade).
  static async _centrosCusto(unidadeId) {
    if (!unidadeId) return [];
    const r = await query(
      `SELECT cc.id, cc.nome, cc.codigo, cc.emenda_id,
              e.sequencial, e.numero_emenda, e.parlamentar
         FROM centros_custo cc
         LEFT JOIN emendas_parlamentares e ON e.id = cc.emenda_id
        WHERE cc.unidade_id = $1 AND cc.ativo = true
          AND (cc.emenda_id IS NULL OR e.ativo = true)
        ORDER BY (cc.emenda_id IS NOT NULL), e.sequencial, cc.nome`,
      [unidadeId]
    );
    const grupos = new Map();
    for (const cc of r.rows) {
      const chave = cc.emenda_id || 0;
      if (!grupos.has(chave)) {
        grupos.set(chave, {
          emenda_id: cc.emenda_id || null,
          rotulo: cc.emenda_id
            ? [Emenda.codigo(cc.sequencial), cc.numero_emenda, cc.parlamentar].filter(Boolean).join(' · ')
            : 'Unidade',
          itens: []
        });
      }
      grupos.get(chave).itens.push({ id: cc.id, nome: cc.nome, codigo: cc.codigo });
    }
    return [...grupos.values()];
  }

  // O centro de custo precisa ser ativo e da unidade do processo
  static async _centroCustoValido(id, unidadeId) {
    if (!id) return true;
    const r = await query('SELECT 1 FROM centros_custo WHERE id = $1 AND unidade_id = $2 AND ativo = true', [id, unidadeId]);
    return r.rows.length > 0;
  }

  // Opções dos selects do formulário (criação e edição)
  static async _opcoesFormulario(unidadeId) {
    const [centrosCusto, fornecedores] = await Promise.all([
      ProcessoController._centrosCusto(unidadeId),
      query(
        `SELECT id, nome_fantasia, razao_social, nome FROM fornecedores WHERE ativo = true
         ORDER BY COALESCE(nome_fantasia, razao_social, nome)`
      )
    ]);
    return { centrosCusto, fornecedores: fornecedores.rows };
  }

  // Mostrar formulário de criação
  static async create(req, res) {
    try {
      if (semUnidade(req, res)) return;
      const unidadeId = unidadeDaRequisicao(req);

      const [numeroProcesso, opcoes, fluxos, escopoOpcoes] = await Promise.all([
        ProcessoController.previsaoNumeroProcesso(),
        ProcessoController._opcoesFormulario(unidadeId),
        fluxosDisponiveis(unidadeId),
        escopoUnidades.unidadesComEmendas(await acesso.unidadesPermitidasDe(req))
      ]);

      res.render('processos/create', {
        title: 'Novo Processo - DataFlow',
        user: req.user,
        numeroProcesso,
        centrosCusto: opcoes.centrosCusto,
        fornecedores: opcoes.fornecedores,
        // Só fluxos executáveis são oferecidos
        fluxos: fluxos.filter(f => f.diagnostico.valido),
        fluxosIndisponiveis: fluxos.filter(f => !f.diagnostico.valido).length,
        escopoOpcoes,
        unidadeOrigemId: unidadeId,
        vinculosMarcados: req.emendaSelecionada ? [`e:${req.emendaSelecionada.id}`] : [],
        centroCustoSugerido: (() => {
          const g = req.emendaSelecionada && opcoes.centrosCusto.find(x => x.emenda_id === req.emendaSelecionada.id);
          return g && g.itens.length === 1 ? g.itens[0].id : null;
        })()
      });
    } catch (error) {
      console.error('Erro ao carregar formulário:', error);
      res.status(500).render('error', { title: 'Erro', message: 'Erro ao carregar formulário de processo' });
    }
  }

  // Número que o próximo processo deve receber — só para exibir no formulário.
  // O número definitivo é atribuído no store, sob lock.
  static async previsaoNumeroProcesso() {
    const prefix = `PROC-${anoBrasilia()}-`;
    const r = await query(
      `SELECT COALESCE(MAX(CASE WHEN SUBSTRING(numero_processo FROM $2::int) ~ '^[0-9]+$'
                                THEN CAST(SUBSTRING(numero_processo FROM $2::int) AS INTEGER) END), 0) + 1 AS seq
       FROM processos WHERE numero_processo LIKE $1`,
      [prefix + '%', prefix.length + 1]
    );
    return prefix + String(r.rows[0].seq).padStart(5, '0');
  }

  // Gera o número do processo (PROC-YYYY-NNNNN) dentro da transação de quem
  // chama. O advisory lock de transação serializa a geração até o COMMIT —
  // com MAX()+1 puro, dois processos simultâneos recebiam o mesmo número.
  static async gerarNumeroProcesso(cliente) {
    await cliente.query(`SELECT pg_advisory_xact_lock(hashtext('gerar_numero_processo'))`);
    const r = await cliente.query(
      `SELECT EXTRACT(YEAR FROM (NOW() AT TIME ZONE 'America/Sao_Paulo'))::int AS ano`
    );
    const prefix = `PROC-${r.rows[0].ano}-`;
    const seq = await cliente.query(
      `SELECT COALESCE(MAX(CASE WHEN SUBSTRING(numero_processo FROM $2::int) ~ '^[0-9]+$'
                                THEN CAST(SUBSTRING(numero_processo FROM $2::int) AS INTEGER) END), 0) + 1 AS seq
       FROM processos WHERE numero_processo LIKE $1`,
      [prefix + '%', prefix.length + 1]
    );
    return prefix + String(seq.rows[0].seq).padStart(5, '0');
  }

  // Criar processo
  static async store(req, res) {
    const files = req.files || [];
    try {
      const {
        titulo,
        descricao_detalhada,
        observacao,
        emergencial,
        fornecedor_id,
        data_vencimento,
        centro_custo_id,
        fluxo_id
      } = req.body;
      const userId = req.user.id;

      if (semUnidade(req, res)) { descartarUploads(files); return; }
      const unidadeId = unidadeDaRequisicao(req);

      if (!titulo || !String(titulo).trim()) {
        descartarUploads(files);
        req.flash && req.flash('error', 'Título é obrigatório.');
        return res.redirect('/processos/novo');
      }

      // O fluxo precisa ser visível na unidade e executável. Antes qualquer
      // fluxo_id era aceito — inclusive de outra unidade ou sem etapa inicial.
      const fluxoId = lerInt(fluxo_id);
      if (fluxoId) {
        const f = await query(
          'SELECT id FROM fluxos WHERE id = $1 AND ativo = true AND (unidade_id IS NULL OR unidade_id = $2)',
          [fluxoId, unidadeId]
        );
        if (f.rows.length === 0) {
          descartarUploads(files);
          req.flash && req.flash('error', 'Fluxo inválido para esta unidade.');
          return res.redirect('/processos/novo');
        }
        const diag = await FluxoEngine.validarDesenho(fluxoId);
        if (!diag.valido) {
          descartarUploads(files);
          req.flash && req.flash('error',
            'O fluxo escolhido tem erros de configuração e não pode ser usado: ' +
            diag.problemas.filter(p => p.nivel === 'erro').map(p => p.mensagem).join(' '));
          return res.redirect('/processos/novo');
        }
      }

      const centroCustoId = lerInt(centro_custo_id);
      if (!(await ProcessoController._centroCustoValido(centroCustoId, unidadeId))) {
        descartarUploads(files);
        req.flash && req.flash('error', 'Centro de custo inválido para esta unidade.');
        return res.redirect('/processos/novo');
      }

      // Unidades/emendas vinculadas: só as que o usuário enxerga
      const permitidas = await acesso.unidadesPermitidasDe(req);
      const vinculos = await escopoUnidades.lerVinculos(req.body.vinculos, permitidas);

      // Processo, anexos, vínculos e entrada no fluxo: tudo ou nada
      const r = await transaction(async (c) => {
        const numeroProcesso = await ProcessoController.gerarNumeroProcesso(c);
        const ins = await c.query(
          `INSERT INTO processos (
            titulo, descricao, descricao_detalhada, observacao, numero_processo,
            emergencial, fornecedor_id, data_vencimento, centro_custo_id, conta_contabil_id, fluxo_id,
            status, criado_por, unidade_id, criado_em
          ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'pendente', $12, $13, NOW())
          RETURNING *`,
          [
            String(titulo).trim(),
            texto(descricao_detalhada),
            texto(descricao_detalhada),
            texto(observacao),
            numeroProcesso,
            emergencial === '1' || emergencial === 'on' || emergencial === 'sim',
            lerInt(fornecedor_id),
            data_vencimento || null,
            centroCustoId,
            null,
            fluxoId,
            userId,
            unidadeId
          ]
        );
        const processo = ins.rows[0];

        let ordemAnexo = 0;
        for (const file of files) {
          if (file && file.filename) {
            await c.query(
              `INSERT INTO anexos (processo_id, nome_original, nome_arquivo, caminho, tipo, tamanho, criado_por, ordem)
               VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
              [
                processo.id,
                file.originalname || file.filename,
                file.filename,
                '/uploads/processos/' + file.filename,
                file.mimetype || null,
                file.size || null,
                userId,
                ++ordemAnexo
              ]
            );
          }
        }

        await ProcessoVinculo.substituir(c, processo.id, vinculos, { unidadeOrigem: unidadeId, permitidas, usuarioId: userId });

        // Coloca o processo na etapa inicial do fluxo escolhido
        let inicio = null;
        if (fluxoId) {
          inicio = await FluxoEngine.iniciarNaTransacao(c, processo.id, fluxoId, { usuarioId: userId });
        }
        return { processo, numeroProcesso, inicio };
      });

      // Efeitos só depois do COMMIT
      if (r.inicio) FluxoEngine.posCommit(r.inicio.eventos);
      auditLog('PROCESSO_CRIADO', userId, {
        processoId: r.processo.id, titulo: r.processo.titulo, numero_processo: r.numeroProcesso, ip: req.ip
      });
      notificar.processoAtualizado(unidadeId, {
        processoId: r.processo.id, status: r.inicio ? 'em_andamento' : 'pendente', titulo: r.processo.titulo
      });

      req.flash && req.flash('success', `Processo criado: ${r.numeroProcesso}`);
      res.redirect(`/processos/${r.processo.id}`);
    } catch (error) {
      descartarUploads(files);
      if (error.name === 'ErroFluxo') {
        req.flash && req.flash('error', error.message);
        return res.redirect('/processos/novo');
      }
      console.error('Erro ao criar processo:', error);
      req.flash && req.flash('error', 'Erro ao criar processo. Tente novamente.');
      res.redirect('/processos/novo');
    }
  }

  // Mostrar processo
  static async show(req, res) {
    try {
      const { id } = req.params;

      if (semUnidade(req, res)) return;

      // O filtro por unidade também fecha o IDOR: um id de outra unidade
      // devolve 404 em vez de expor o processo.
      const processo = await buscarProcessoAcessivel(req, id, { incluirVinculados: true });
      if (!processo) {
        return res.status(404).render('error', {
          title: 'Não Encontrado - DataFlow',
          message: 'Processo não encontrado'
        });
      }
      // Aberto a partir de uma unidade vinculada: só leitura (edição e decisões
      // sem fluxo continuam com a unidade de origem)
      const daUnidade = processo.unidade_id === unidadeDaRequisicao(req);
      const [vinculos, origem] = await Promise.all([
        ProcessoVinculo.listar(processo.id),
        query('SELECT nome FROM unidades WHERE id = $1', [processo.unidade_id])
      ]);

      const [documentos, anexos, situacao, historico, documentosGerados, templates] = await Promise.all([
        query('SELECT * FROM documentos WHERE processo_id = $1 AND ativo = true ORDER BY criado_em DESC', [processo.id]),
        Anexos.listar(processo.id).then(rows => ({ rows })),
        FluxoEngine.situacao(processo.id),
        FluxoEngine.historico(processo.id),
        FluxoEngine.documentosDoProcesso(processo.id),
        query('SELECT id, nome, tipo_documento FROM templates_pdf WHERE ativo = true ORDER BY nome')
      ]);
      const [podeAgir, etapasPrevistas] = await Promise.all([
        situacao && situacao.etapa_atual_id ? FluxoEngine.podeAgir(req.user, situacao) : false,
        FluxoEngine.etapasPrevistas(situacao, historico).catch(err => {
          console.warn('Percurso previsto indisponível:', err.message);
          return [];
        })
      ]);

      const encerrado = concluido(processo);
      res.render('processos/show', {
        title: `Processo #${processo.id} - DataFlow`,
        user: req.user,
        processo,
        documentos: documentos.rows,
        // noServidor: o arquivo existe no disco (some se o servidor perder os uploads)
        anexos: anexos.rows.map(a => ({ ...a, entraNoPdf: !!Anexos.tipoParaPdf(a), noServidor: !!Anexos.caminhoDoArquivo(a) })),
        documentosGerados,
        templates: templates.rows,
        fluxo: situacao,
        historicoFluxo: historico,
        etapasPrevistas,
        podeAgirNaEtapa: podeAgir,
        etapaDecide: situacao ? FluxoEngine.etapaDecide(situacao) : false,
        etapaExigeAssinatura: situacao ? FluxoEngine.etapaExigeAssinatura(situacao) : false,
        podeEditar: daUnidade && !encerrado && (ehGestor(req) || processo.criado_por === req.user.id),
        podeDecidirSemFluxo: daUnidade && !processo.fluxo_id && !encerrado && ehGestor(req),
        vinculos,
        daUnidade,
        unidadeOrigemNome: origem.rows[0] ? origem.rows[0].nome : '—',
        unidadesPermitidas: (req.unidadesPermitidas || []).map(n => parseInt(n, 10)),
        podeReiniciarFluxo: ehAdmin(req) && !!processo.fluxo_id && !processo.etapa_atual_id && !processo.fluxo_concluido_em,
        podeGerarDocumento: daUnidade && !encerrado,
        // Mesmo critério da rota de anexar: unidade de origem ou grupo da etapa atual
        podeAnexar: !encerrado && (daUnidade || podeAgir),
        podeRemoverQualquerAnexo: ehGestor(req)
      });
    } catch (error) {
      console.error('Erro ao buscar processo:', error);
      res.status(500).render('error', { title: 'Erro', message: 'Erro ao buscar processo', user: req.user });
    }
  }

  // Executa a decisão sobre a etapa atual.
  // Com fluxo definido, quem manda é o desenho: o motor confere se o usuário
  // pertence ao grupo dono da etapa, valida exigências (assinatura, decisão
  // obrigatória) e resolve a próxima etapa pelas transições. Sem fluxo, mantém
  // o comportamento antigo de marcar o status direto.
  static async _decidir(req, res, decisao) {
    const { id } = req.params;
    const userId = req.user.id;

    if (semUnidade(req, res, { json: true })) return;
    const unidadeId = unidadeDaRequisicao(req);

    // Confere posse pela unidade (ou pela etapa do grupo) antes de qualquer coisa
    const processo = await buscarProcessoAcessivel(req, id);
    if (!processo) {
      return res.status(404).json({ success: false, message: 'Processo não encontrado' });
    }

    const observacao = texto(req.body?.observacao);

    // ── Caminho com fluxo ────────────────────────────────────────────────
    if (processo.fluxo_id) {
      try {
        const r = await FluxoEngine.avancar(processo.id, req.user, {
          decisao, observacao, tarefaId: req.body?.tarefa_id
        });
        const mensagem = r.concluido
          ? `Fluxo concluído: processo ${r.status}.`
          : `Etapa concluída. Agora em "${r.proximaEtapa.nome}".`;

        if (esperaJson(req)) return res.json({ success: true, message: mensagem, ...r });
        req.flash && req.flash('success', mensagem);
        return res.redirect(`/processos/${processo.id}`);
      } catch (err) {
        if (err.name === 'ErroFluxo') return responderErroFluxo(req, res, err, processo.id);
        throw err;
      }
    }

    // ── Caminho sem fluxo (legado) ───────────────────────────────────────
    // Só processos da unidade ativa e ainda em aberto: antes um processo já
    // aprovado podia ser "rejeitado" de novo, e de qualquer unidade.
    const aprovado = decisao === 'aprovado';
    const statusNovo = aprovado ? 'aprovado' : 'rejeitado';
    const result = await query(
      `UPDATE processos
       SET status = $1,
           ${aprovado ? 'aprovado_por = $2, aprovado_em = NOW()' : 'rejeitado_por = $2, rejeitado_em = NOW(), motivo_rejeicao = $5'}
           , atualizado_em = NOW()
       WHERE id = $3 AND ativo = true AND unidade_id = $4
         AND fluxo_id IS NULL
         AND COALESCE(status, 'pendente') NOT IN ('aprovado', 'rejeitado')
       RETURNING id, titulo`,
      aprovado ? [statusNovo, userId, processo.id, unidadeId] : [statusNovo, userId, processo.id, unidadeId, observacao]
    );

    if (result.rows.length === 0) {
      const msg = 'Este processo já foi decidido ou não pertence à unidade selecionada.';
      if (esperaJson(req)) return res.status(409).json({ success: false, message: msg });
      req.flash && req.flash('error', msg);
      return res.redirect(`/processos/${processo.id}`);
    }

    auditLog(aprovado ? 'PROCESSO_APROVADO' : 'PROCESSO_REJEITADO', userId, { processoId: processo.id, ip: req.ip });
    notificar.processoAtualizado(unidadeId, {
      processoId: result.rows[0].id, status: statusNovo, titulo: result.rows[0].titulo
    });

    const msg = aprovado ? 'Processo aprovado com sucesso' : 'Processo rejeitado';
    if (esperaJson(req)) return res.json({ success: true, message: msg });
    req.flash && req.flash('success', msg);
    return res.redirect(`/processos/${processo.id}`);
  }

  // Aprovar processo / concluir etapa com aprovação
  static async aprovar(req, res) {
    try {
      await ProcessoController._decidir(req, res, 'aprovado');
    } catch (error) {
      console.error('Erro ao aprovar processo:', error);
      res.status(500).json({ success: false, message: 'Erro ao aprovar processo' });
    }
  }

  // Rejeitar processo / concluir etapa com reprovação
  static async rejeitar(req, res) {
    try {
      await ProcessoController._decidir(req, res, 'reprovado');
    } catch (error) {
      console.error('Erro ao rejeitar processo:', error);
      res.status(500).json({ success: false, message: 'Erro ao rejeitar processo' });
    }
  }

  // Concluir etapa sem decisão (etapas de formulário/execução)
  static async concluirEtapa(req, res) {
    try {
      const { id } = req.params;
      if (semUnidade(req, res, { json: true })) return;

      const processo = await buscarProcessoAcessivel(req, id);
      if (!processo) {
        return res.status(404).json({ success: false, message: 'Processo não encontrado' });
      }

      const r = await FluxoEngine.avancar(processo.id, req.user, {
        decisao: null,
        observacao: texto(req.body?.observacao),
        tarefaId: req.body?.tarefa_id
      });
      const mensagem = r.concluido
        ? `Fluxo concluído: processo ${r.status}.`
        : `Etapa concluída. Agora em "${r.proximaEtapa.nome}".`;

      if (esperaJson(req)) return res.json({ success: true, message: mensagem, ...r });
      req.flash && req.flash('success', mensagem);
      res.redirect(`/processos/${processo.id}`);
    } catch (error) {
      if (error.name === 'ErroFluxo') return responderErroFluxo(req, res, error, req.params.id);
      console.error('Erro ao concluir etapa:', error);
      res.status(500).json({ success: false, message: 'Erro ao concluir etapa' });
    }
  }

  // Reinicia o fluxo de processo que ficou sem etapa (somente admin)
  static async reiniciarFluxo(req, res) {
    try {
      if (semUnidade(req, res, { json: true })) return;
      const processo = await buscarProcessoAcessivel(req, req.params.id);
      if (!processo) return res.status(404).json({ success: false, message: 'Processo não encontrado' });

      const r = await FluxoEngine.reiniciar(processo.id, req.user);
      const mensagem = `Fluxo reiniciado. Processo na etapa "${r.etapa.nome}".`;
      if (esperaJson(req)) return res.json({ success: true, message: mensagem });
      req.flash && req.flash('success', mensagem);
      res.redirect(`/processos/${processo.id}`);
    } catch (error) {
      if (error.name === 'ErroFluxo') return responderErroFluxo(req, res, error, req.params.id);
      console.error('Erro ao reiniciar fluxo:', error);
      res.status(500).json({ success: false, message: 'Erro ao reiniciar o fluxo' });
    }
  }

  // Caixa de tarefas: etapas pendentes endereçadas ao usuário
  static async minhasTarefas(req, res) {
    try {
      if (semUnidade(req, res)) return;
      const unidadeId = unidadeDaRequisicao(req);

      const pag = lerPaginacao(req);
      const linhas = await FluxoEngine.tarefasDoUsuario(req.user, unidadeId, pag);
      const { itens, meta } = montarMeta(pag, linhas, '/processos/tarefas', req.query);
      const patrimonio = await ProcessoController._tarefasPatrimonio(req);

      res.render('processos/tarefas', {
        title: 'Minhas Tarefas - DataFlow',
        user: req.user,
        tarefas: itens,
        meta,
        patrimonio
      });
    } catch (error) {
      console.error('Erro ao listar tarefas:', error);
      res.status(500).render('error', { title: 'Erro', message: 'Erro ao carregar tarefas', user: req.user });
    }
  }

  // Aprovações do Patrimônio que esperam o usuário (movimentações) e
  // inventários abertos em que ele está na comissão. Falha aqui não derruba
  // a página de tarefas.
  static async _tarefasPatrimonio(req) {
    try {
      const ctx = await require('../services/patrimonio/acesso').contexto(req);
      const db = { query };
      const [movs, inventarios] = await Promise.all([
        require('../services/patrimonio/movimentacoes').pendenciasDoUsuario(db, ctx),
        require('../services/patrimonio/inventarios').abertosDaComissao(db, req.user.id),
      ]);
      return { movs, inventarios };
    } catch (err) {
      console.error('Tarefas do Patrimônio indisponíveis:', err.message);
      return { movs: [], inventarios: [] };
    }
  }

  // Processo editável: da unidade ativa, não concluído, e o usuário é gestor
  // ou quem o criou. O fluxo não é editável — trocar o desenho no meio do
  // percurso invalidaria o histórico.
  static async _carregarEditavel(req, id) {
    const unidadeId = unidadeDaRequisicao(req);
    const r = await query(
      'SELECT * FROM processos WHERE id = $1 AND ativo = true AND unidade_id = $2',
      [lerInt(id), unidadeId]
    );
    const p = r.rows[0];
    if (!p) return { erro: { status: 404, mensagem: 'Processo não encontrado' } };
    if (concluido(p)) return { erro: { status: 409, mensagem: 'Processo concluído não pode ser editado.' }, processo: p };
    if (!ehGestor(req) && p.criado_por !== req.user.id) {
      return { erro: { status: 403, mensagem: 'Somente quem criou o processo ou um gestor pode editá-lo.' }, processo: p };
    }
    return { processo: p };
  }

  // Editar processo
  static async edit(req, res) {
    try {
      if (semUnidade(req, res)) return;
      const { processo, erro } = await ProcessoController._carregarEditavel(req, req.params.id);
      if (erro) {
        if (erro.status === 404) {
          return res.status(404).render('error', { title: 'Não Encontrado - DataFlow', message: erro.mensagem, user: req.user });
        }
        req.flash && req.flash('error', erro.mensagem);
        return res.redirect(`/processos/${processo.id}`);
      }
      const [opcoes, escopoOpcoes, vinculos] = await Promise.all([
        ProcessoController._opcoesFormulario(unidadeDaRequisicao(req)),
        escopoUnidades.unidadesComEmendas(await acesso.unidadesPermitidasDe(req)),
        ProcessoVinculo.listar(processo.id)
      ]);
      res.render('processos/edit', {
        title: `Editar ${processo.numero_processo || 'processo'} - DataFlow`,
        user: req.user,
        processo,
        escopoOpcoes,
        unidadeOrigemId: processo.unidade_id,
        vinculosMarcados: ProcessoVinculo.chaves(vinculos),
        centrosCusto: opcoes.centrosCusto,
        fornecedores: opcoes.fornecedores
      });
    } catch (error) {
      console.error('Erro ao abrir edição do processo:', error);
      res.status(500).render('error', { title: 'Erro', message: 'Erro ao abrir edição do processo', user: req.user });
    }
  }

  // Atualizar processo
  static async update(req, res) {
    const { id } = req.params;
    try {
      if (semUnidade(req, res)) return;
      const unidadeId = unidadeDaRequisicao(req);
      const { processo, erro } = await ProcessoController._carregarEditavel(req, id);
      if (erro) {
        if (esperaJson(req)) return res.status(erro.status).json({ success: false, message: erro.mensagem });
        if (erro.status === 404) {
          return res.status(404).render('error', { title: 'Não Encontrado - DataFlow', message: erro.mensagem, user: req.user });
        }
        req.flash && req.flash('error', erro.mensagem);
        return res.redirect(`/processos/${processo.id}`);
      }

      const b = req.body || {};
      if (!texto(b.titulo)) {
        if (esperaJson(req)) return res.status(400).json({ success: false, message: 'Título é obrigatório.' });
        req.flash && req.flash('error', 'Título é obrigatório.');
        return res.redirect(`/processos/${processo.id}/editar`);
      }

      // Centro de custo: só os de Gestão > Centros de custo da unidade do processo
      const centroCustoId = lerInt(b.centro_custo_id);
      if (!(await ProcessoController._centroCustoValido(centroCustoId, unidadeId))) {
        if (esperaJson(req)) return res.status(400).json({ success: false, message: 'Centro de custo inválido para esta unidade.' });
        req.flash && req.flash('error', 'Centro de custo inválido para esta unidade.');
        return res.redirect(`/processos/${processo.id}/editar`);
      }

      const descricao = texto(b.descricao_detalhada);
      const r = await query(
        `UPDATE processos SET
           titulo = $1, descricao = $2, descricao_detalhada = $2, observacao = $3,
           data_vencimento = $4, emergencial = $5, centro_custo_id = $6, fornecedor_id = $7,
           atualizado_em = NOW()
         WHERE id = $8 AND ativo = true AND unidade_id = $9
           AND COALESCE(status, 'pendente') NOT IN ('aprovado', 'rejeitado')
           AND fluxo_concluido_em IS NULL
         RETURNING id, titulo, status`,
        [
          String(b.titulo).trim().slice(0, 255),
          descricao,
          texto(b.observacao),
          b.data_vencimento || null,
          b.emergencial === '1' || b.emergencial === 'on' || b.emergencial === 'sim',
          centroCustoId,
          lerInt(b.fornecedor_id),
          processo.id,
          unidadeId
        ]
      );
      if (r.rows.length === 0) {
        req.flash && req.flash('error', 'O processo foi concluído enquanto você editava; nada foi alterado.');
        return res.redirect(`/processos/${processo.id}`);
      }

      // Vínculos: o formulário sempre envia a lista completa do que o usuário
      // enxerga (ausente = desmarcou tudo); clientes JSON sem o campo não mexem
      if (b.vinculos !== undefined || !esperaJson(req)) {
        const permitidas = await acesso.unidadesPermitidasDe(req);
        const vinculos = await escopoUnidades.lerVinculos(b.vinculos, permitidas);
        await transaction(c => ProcessoVinculo.substituir(c, processo.id, vinculos, { unidadeOrigem: processo.unidade_id, permitidas, usuarioId: req.user.id }));
      }

      auditLog('PROCESSO_ATUALIZADO', req.user.id, {
        processoId: processo.id,
        antes: { titulo: processo.titulo, data_vencimento: processo.data_vencimento, emergencial: processo.emergencial },
        ip: req.ip
      });
      notificar.processoAtualizado(unidadeId, { processoId: processo.id, status: r.rows[0].status, titulo: r.rows[0].titulo });

      if (esperaJson(req)) return res.json({ success: true, message: 'Processo atualizado.' });
      req.flash && req.flash('success', 'Processo atualizado.');
      res.redirect(`/processos/${processo.id}`);
    } catch (error) {
      console.error('Erro ao atualizar processo:', error);
      if (esperaJson(req)) return res.status(500).json({ success: false, message: 'Erro ao atualizar processo' });
      req.flash && req.flash('error', 'Erro ao atualizar processo.');
      res.redirect(`/processos/${id}/editar`);
    }
  }

  // Deletar processo (soft delete). As tarefas pendentes são canceladas na
  // mesma transação: antes elas continuavam na caixa de tarefas de processo
  // excluído e travavam a exclusão da etapa no editor.
  // Anexar arquivos depois de criado. Vale para quem tem o processo na
  // unidade de origem ou é do grupo da etapa atual; processo encerrado não
  // recebe mais anexos.
  static async anexar(req, res) {
    const files = req.files || [];
    const id = req.params.id;
    try {
      if (semUnidade(req, res)) { descartarUploads(files); return; }
      const processo = await buscarProcessoAcessivel(req, id);
      if (!processo) {
        descartarUploads(files);
        return res.status(404).render('error', { title: 'Não Encontrado - DataFlow', message: 'Processo não encontrado' });
      }
      if (concluido(processo)) {
        descartarUploads(files);
        req.flash && req.flash('error', 'Processo encerrado não recebe novos anexos.');
        return res.redirect(`/processos/${processo.id}#anexos`);
      }
      const validos = files.filter(f => f && f.filename);
      if (!validos.length) {
        req.flash && req.flash('error', 'Escolha ao menos um arquivo.');
        return res.redirect(`/processos/${processo.id}#anexos`);
      }
      await transaction(async (c) => {
        // Trava o processo: dois envios ao mesmo tempo não repetem a posição
        await c.query('SELECT id FROM processos WHERE id = $1 FOR UPDATE', [processo.id]);
        let ordem = await Anexos.proximaOrdem(c, processo.id);
        for (const file of validos) {
          await c.query(
            `INSERT INTO anexos (processo_id, nome_original, nome_arquivo, caminho, tipo, tamanho, criado_por, ordem)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
            [processo.id, file.originalname || file.filename, file.filename,
             '/uploads/processos/' + file.filename, file.mimetype || null, file.size || null, req.user.id, ordem++]
          );
        }
      });
      auditLog('PROCESSO_ANEXO_ADICIONADO', req.user.id, {
        processoId: processo.id, arquivos: validos.map(f => f.originalname), ip: req.ip
      });
      req.flash && req.flash('success', validos.length === 1 ? 'Arquivo anexado.' : `${validos.length} arquivos anexados.`);
      return res.redirect(`/processos/${processo.id}#anexos`);
    } catch (error) {
      descartarUploads(files);
      console.error('Erro ao anexar ao processo:', error);
      req.flash && req.flash('error', 'Não foi possível anexar o arquivo.');
      return res.redirect(`/processos/${id}#anexos`);
    }
  }

  // Remove (desativa) um anexo: quem enviou ou gestor, com o processo aberto.
  // O registro fica no banco (ativo = false) para a auditoria.
  static async removerAnexo(req, res) {
    const id = req.params.id;
    try {
      if (semUnidade(req, res)) return;
      const processo = await buscarProcessoAcessivel(req, id);
      if (!processo) {
        return res.status(404).render('error', { title: 'Não Encontrado - DataFlow', message: 'Processo não encontrado' });
      }
      const r = await query(
        'SELECT id, criado_por, nome_original FROM anexos WHERE id = $1 AND processo_id = $2 AND COALESCE(ativo, true) = true',
        [lerInt(req.params.anexoId), processo.id]
      );
      const anexo = r.rows[0];
      if (!anexo) {
        req.flash && req.flash('error', 'Anexo não encontrado.');
      } else if (concluido(processo)) {
        req.flash && req.flash('error', 'Processo encerrado: os anexos não podem mais ser removidos.');
      } else if (anexo.criado_por !== req.user.id && !ehGestor(req)) {
        req.flash && req.flash('error', 'Só quem enviou o arquivo ou um gestor pode removê-lo.');
      } else {
        await query('UPDATE anexos SET ativo = false WHERE id = $1', [anexo.id]);
        auditLog('PROCESSO_ANEXO_REMOVIDO', req.user.id, {
          processoId: processo.id, anexoId: anexo.id, arquivo: anexo.nome_original, ip: req.ip
        });
        req.flash && req.flash('success', 'Anexo removido.');
      }
      return res.redirect(`/processos/${processo.id}#anexos`);
    } catch (error) {
      console.error('Erro ao remover anexo:', error);
      req.flash && req.flash('error', 'Não foi possível remover o anexo.');
      return res.redirect(`/processos/${id}#anexos`);
    }
  }

  // Salva a ordem arrastada na aba Anexos (JSON: { ids: [3, 1, 2] }).
  // Quem pode anexar pode reordenar; processo encerrado fica como está.
  static async reordenarAnexos(req, res) {
    try {
      if (semUnidade(req, res)) return;
      const processo = await buscarProcessoAcessivel(req, req.params.id);
      if (!processo) return res.status(404).json({ erro: 'Processo não encontrado.' });
      if (concluido(processo)) return res.status(409).json({ erro: 'Processo encerrado: a ordem dos anexos não muda mais.' });
      await Anexos.reordenar(processo.id, req.body && req.body.ids);
      auditLog('PROCESSO_ANEXOS_REORDENADOS', req.user.id, { processoId: processo.id, ip: req.ip });
      return res.json({ ok: true });
    } catch (error) {
      if (error instanceof Anexos.ErroAnexo) return res.status(409).json({ erro: error.message });
      console.error('Erro ao reordenar anexos:', error);
      return res.status(500).json({ erro: 'Não foi possível salvar a ordem.' });
    }
  }

  // PDF único ou ZIP com os anexos, na ordem da tela (?ids=3,1,2).
  // Basta poder ver o processo.
  static async baixarAnexos(req, res) {
    const formato = req.params.formato;
    const id = req.params.id;
    try {
      if (semUnidade(req, res)) return;
      const processo = await buscarProcessoAcessivel(req, id, { incluirVinculados: true });
      if (!processo) {
        return res.status(404).render('error', { title: 'Não Encontrado - DataFlow', message: 'Processo não encontrado' });
      }
      const anexos = await Anexos.naOrdem(processo.id, req.query.ids);
      if (!anexos.length) throw new Anexos.ErroAnexo('Este processo não tem anexos.');
      const base = String(processo.numero_processo || `processo-${processo.id}`).replace(/[^\w.-]+/g, '_');
      let buffer;
      let tipo;
      let nome;
      if (formato === 'pdf') {
        const r = await Anexos.gerarPdfUnico(anexos, { titulo: `${processo.numero_processo || ''} ${processo.titulo || ''}`.trim() });
        buffer = r.buffer; tipo = 'application/pdf'; nome = `${base}-anexos.pdf`;
      } else {
        buffer = await Anexos.gerarZip(anexos); tipo = 'application/zip'; nome = `${base}-anexos.zip`;
      }
      auditLog('PROCESSO_ANEXOS_BAIXADOS', req.user.id, { processoId: processo.id, formato, arquivos: anexos.length, ip: req.ip });
      res.set({
        'Content-Type': tipo,
        'Content-Disposition': `${formato === 'pdf' ? 'inline' : 'attachment'}; filename="${nome}"`,
        'Content-Length': buffer.length,
        'Cache-Control': 'private, no-store'
      });
      return res.send(buffer);
    } catch (error) {
      const msg = error instanceof Anexos.ErroAnexo ? error.message : 'Não foi possível gerar o arquivo.';
      if (!(error instanceof Anexos.ErroAnexo)) console.error('Erro ao gerar arquivo único:', error);
      if (req.flash) req.flash('error', msg);
      return res.redirect(`/processos/${encodeURIComponent(id)}#anexos`);
    }
  }

  static async destroy(req, res) {
    try {
      const { id } = req.params;
      const userId = req.user.id;

      if (semUnidade(req, res, { json: true })) return;
      const unidadeId = unidadeDaRequisicao(req);

      const r = await transaction(async (c) => {
        const up = await c.query(
          `UPDATE processos SET ativo = false, etapa_atual_id = NULL, atualizado_em = NOW()
           WHERE id = $1 AND unidade_id = $2 AND ativo = true
           RETURNING id, titulo`,
          [lerInt(id), unidadeId]
        );
        if (up.rows.length === 0) return null;
        const canc = await c.query(
          `UPDATE processo_etapas SET status = 'cancelada', concluida_em = NOW()
           WHERE processo_id = $1 AND status = 'pendente'`,
          [up.rows[0].id]
        );
        return { processo: up.rows[0], canceladas: canc.rowCount };
      });

      if (!r) {
        return res.status(404).json({ success: false, message: 'Processo não encontrado' });
      }

      auditLog('PROCESSO_DELETADO', userId, { processoId: r.processo.id, tarefasCanceladas: r.canceladas, ip: req.ip });
      notificar.processoAtualizado(unidadeId, { processoId: r.processo.id, status: 'excluido', titulo: r.processo.titulo });

      if (esperaJson(req)) return res.json({ success: true, message: 'Processo deletado' });
      req.flash && req.flash('success', 'Processo excluído.');
      res.redirect('/processos');
    } catch (error) {
      console.error('Erro ao deletar processo:', error);
      res.status(500).json({ success: false, message: 'Erro ao deletar processo' });
    }
  }
}

module.exports = ProcessoController;
