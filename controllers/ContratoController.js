const Contrato = require('../models/Contrato');
const escopoUnidades = require('../services/escopoUnidades');
const Emenda = require('../models/Emenda');
const { query } = require('../config/database');

// Listas que o formulário de contrato usa: fornecedores, usuários e as
// emendas parlamentares do estabelecimento (fonte do recurso, opcional).
async function opcoesFormulario(unidadeId, emendaAtualId = null) {
  const [fornecedores, usuarios, emendas] = await Promise.all([
    query('SELECT id, nome_fantasia, razao_social, cnpj FROM fornecedores WHERE ativo=true ORDER BY COALESCE(nome_fantasia,razao_social) ASC'),
    query('SELECT id, nome FROM usuarios WHERE ativo=true ORDER BY nome ASC'),
    unidadeId ? Emenda.opcoesParaContrato(unidadeId, emendaAtualId) : Promise.resolve([])
  ]);
  return {
    fornecedores: fornecedores.rows,
    usuarios: usuarios.rows,
    emendas,
    tiposEmenda: Emenda.TIPOS,
    codigoEmenda: Emenda.codigo
  };
}
const { auditLog } = require('../utils/logger');
const { unidadeDaRequisicao, semUnidade } = require('../utils/unidadeScope');
const { lerPaginacao, montarMeta, limitOffset } = require('../utils/paginacao');
const path = require('path');
const fs = require('fs');

const TIPO_LABELS = { prestacao_servico: 'Prestação de Serviço', fornecimento: 'Fornecimento', locacao: 'Locação', terceirizacao: 'Terceirização' };
const STATUS_LABELS = { ativo: 'Ativo', suspenso: 'Suspenso', encerrado: 'Encerrado', em_renovacao: 'Em Renovação', cancelado: 'Cancelado' };

class ContratoController {
  // ─── Listagem com mini-dashboard, gráfico e alertas ────────────────
  static async index(req, res) {
    try {
      if (semUnidade(req, res)) return;
      const unidadeId = unidadeDaRequisicao(req);

      // Filtro de unidade e sub-unidade (emenda). Sem ?unidade_id na URL vale
      // a unidade ativa, como antes; ?unidade_id= (vazio) = todas as unidades
      // do usuário. Só entram unidades a que ele tem acesso.
      const permitidas = (req.unidadesPermitidas || []).map(n => parseInt(n, 10));
      const consulta = escopoUnidades.consultaComContexto(req);
      const escolheuUnidade = Object.prototype.hasOwnProperty.call(consulta, 'unidade_id');
      const filtroEscopo = await escopoUnidades.lerFiltro(consulta, permitidas);
      if (!escolheuUnidade && !filtroEscopo.unidadeId) filtroEscopo.unidadeId = unidadeId;
      const escopo = {
        unidades: filtroEscopo.unidadeId ? [filtroEscopo.unidadeId] : permitidas,
        emenda: filtroEscopo.emenda
      };

      const pag = lerPaginacao(req);
      const filtros = {
        status: req.query.status, tipo: req.query.tipo,
        busca: req.query.busca, departamento: req.query.departamento,
        mes: req.query.mes || null,
        escopo,
        unidade_id: filtroEscopo.unidadeId || '',
        emenda: filtroEscopo.emenda,
        // o filtro saiu do padrão (unidade ativa, todas as emendas)?
        escopoAlterado: (filtroEscopo.unidadeId || null) !== unidadeId || !!filtroEscopo.emenda,
        pag
      };

      const agora = new Date();
      const grafInicio = req.query.graf_inicio || `${agora.getFullYear()}-01-01`;
      const grafFim = req.query.graf_fim || `${agora.getFullYear()}-12-01`;

      const [contratos, dash, alertas, departamentos, custoMensal] = await Promise.all([
        Contrato.listar(filtros),
        Contrato.dashboard(escopo),
        Contrato.alertas(escopo),
        Contrato.listarDepartamentos(escopo),
        Contrato.custoMensalPorPeriodo(grafInicio, grafFim, escopo),
      ]);
      const escopoOpcoes = await escopoUnidades.unidadesComEmendas(permitidas);
      const totalAlertas = (alertas.vencendo?.length || 0) + (alertas.obrigacoesAtrasadas?.length || 0) + (alertas.slaFora?.length || 0) + (alertas.reajustes?.length || 0);
      const { itens, meta } = montarMeta(pag, contratos, '/contratos', req.query);

      res.render('contratos/index', {
        title: 'Contratos - DataFlow', user: req.user,
        contratos: itens, meta, dash, alertas, totalAlertas, filtros, departamentos,
        custoMensal, grafInicio, grafFim,
        escopoOpcoes, filtroEscopo, variasUnidades: escopo.unidades.length > 1,
        codigoEmenda: Emenda.codigo,
        TIPO_LABELS, STATUS_LABELS
      });
    } catch (error) {
      console.error('Erro ao listar contratos:', error);
      res.status(500).render('error', { title: 'Erro', message: 'Erro ao carregar contratos' });
    }
  }

  // ─── Formulário novo ──────────────────────────────────────────────
  static async formNovo(req, res) {
    try {
      const unidadeId = unidadeDaRequisicao(req);
      const [proximoCodigo, opcoes] = await Promise.all([
        Contrato.proximoCodigo(unidadeId),
        opcoesFormulario(unidadeId)
      ]);
      res.render('contratos/form', {
        title: 'Novo Contrato - DataFlow', user: req.user,
        contrato: { codigo: proximoCodigo, status: 'ativo', moeda: 'BRL', emenda_id: req.emendaSelecionada ? req.emendaSelecionada.id : null },
        ...opcoes,
        editando: false, erro: null, TIPO_LABELS, STATUS_LABELS
      });
    } catch (error) {
      console.error('Erro ao abrir formulário:', error);
      res.status(500).render('error', { title: 'Erro', message: 'Erro ao abrir formulário de contrato' });
    }
  }

  // ─── Criar contrato ───────────────────────────────────────────────
  static async criar(req, res) {
    try {
      const dados = req.body;
      if (semUnidade(req, res)) return;
      const unidadeId = unidadeDaRequisicao(req);
      const reRender = async (erro) => res.render('contratos/form', {
        title: 'Novo Contrato - DataFlow', user: req.user,
        contrato: dados, ...(await opcoesFormulario(unidadeId)),
        editando: false, erro, TIPO_LABELS, STATUS_LABELS
      });
      // Código vazio é gerado automaticamente (Contrato.criar)
      if (!dados.nome || !dados.tipo) return reRender('Nome e tipo são obrigatórios.');
      // A emenda (fonte do recurso) precisa ser deste estabelecimento
      try {
        dados.emenda_id = await Emenda.validarParaContrato(dados.emenda_id, unidadeId);
      } catch (e) {
        if (e instanceof Emenda.ErroEmenda) return reRender(e.message);
        throw e;
      }
      dados.unidade_id = unidadeId;
      const contrato = await Contrato.criar(dados);
      auditLog('CONTRATO_CRIADO', req.user.id, { contrato_id: contrato.id, codigo: contrato.codigo, ip: req.ip });
      await Contrato.registrarAuditoria(contrato.id, req.user.id, 'criacao', null, `Contrato ${contrato.codigo} criado`);
      req.flash && req.flash('success', 'Contrato criado com sucesso!');
      res.redirect(`/contratos/${contrato.id}`);
    } catch (error) {
      if (error.code === '23505') {
        req.flash && req.flash('error', 'Código de contrato já existe.');
        return res.redirect('/contratos/novo');
      }
      console.error('Erro ao criar contrato:', error);
      res.status(500).render('error', { title: 'Erro', message: 'Erro ao criar contrato' });
    }
  }

  // ─── Detalhes (com todas as abas) ─────────────────────────────────
  static async detalhes(req, res) {
    try {
      const { id } = req.params;
      const contrato = await Contrato.buscarPorId(id, unidadeDaRequisicao(req));
      if (!contrato) return res.status(404).render('error', { title: 'Erro', message: 'Contrato não encontrado' });

      const [obrigacoes, pagamentos, slas, aditivos, anexos, auditoria, financeiro, slaTaxa, usuarios] = await Promise.all([
        Contrato.listarObrigacoes(id),
        Contrato.listarPagamentos(id),
        Contrato.listarSLAs(id),
        Contrato.listarAditivos(id),
        Contrato.listarAnexos(id),
        Contrato.listarAuditoria(id),
        Contrato.resumoFinanceiro(id),
        Contrato.taxaCumprimentoSLA(id),
        query('SELECT id, nome FROM usuarios WHERE ativo=true ORDER BY nome ASC')
      ]);

      res.render('contratos/detalhes', {
        title: `${contrato.codigo} - Contrato - DataFlow`, user: req.user,
        contrato, obrigacoes, pagamentos, slas, aditivos, anexos, auditoria,
        financeiro, slaTaxa, usuarios: usuarios.rows,
        TIPO_LABELS, STATUS_LABELS,
        aba: req.query.aba || 'resumo',
        cancelar: req.query.cancelar === '1'
      });
    } catch (error) {
      console.error('Erro ao buscar contrato:', error);
      res.status(500).render('error', { title: 'Erro', message: 'Erro ao carregar contrato' });
    }
  }

  // ─── Formulário edição ────────────────────────────────────────────
  static async formEditar(req, res) {
    try {
      const unidadeId = unidadeDaRequisicao(req);
      const contrato = await Contrato.buscarPorId(req.params.id, unidadeId);
      if (!contrato) return res.status(404).render('error', { title: 'Erro', message: 'Contrato não encontrado' });
      res.render('contratos/form', {
        title: `Editar ${contrato.codigo} - DataFlow`, user: req.user,
        contrato, ...(await opcoesFormulario(unidadeId, contrato.emenda_id)),
        editando: true, erro: null, TIPO_LABELS, STATUS_LABELS
      });
    } catch (error) {
      console.error('Erro ao carregar formulário:', error);
      res.status(500).render('error', { title: 'Erro', message: 'Erro ao carregar formulário' });
    }
  }

  // ─── Salvar edição ────────────────────────────────────────────────
  static async atualizar(req, res) {
    try {
      const { id } = req.params;
      const unidadeId = unidadeDaRequisicao(req);
      const antigo = await Contrato.buscarPorId(id, unidadeId);
      if (!antigo) return res.status(404).render('error', { title: 'Erro', message: 'Contrato não encontrado' });

      const dados = req.body;
      try {
        dados.emenda_id = await Emenda.validarParaContrato(dados.emenda_id, unidadeId, antigo.emenda_id);
      } catch (e) {
        if (!(e instanceof Emenda.ErroEmenda)) throw e;
        return res.render('contratos/form', {
          title: `Editar ${antigo.codigo} - DataFlow`, user: req.user,
          contrato: { ...antigo, ...dados, id: antigo.id, codigo: antigo.codigo },
          ...(await opcoesFormulario(unidadeId, antigo.emenda_id)),
          editando: true, erro: e.message, TIPO_LABELS, STATUS_LABELS
        });
      }
      const contrato = await Contrato.atualizar(id, dados, unidadeId);

      const campos = ['nome','tipo','descricao','empresa_contratada','departamento_responsavel','valor_total','valor_mensal','moeda','forma_pagamento','indice_reajuste','data_inicio','data_termino','prazo_meses','data_proximo_reajuste','status','emenda_id'];
      for (const campo of campos) {
        const va = antigo[campo] != null ? String(antigo[campo]) : '';
        const vn = dados[campo] != null ? String(dados[campo]) : '';
        if (va !== vn) await Contrato.registrarAuditoria(id, req.user.id, campo, va, vn);
      }

      auditLog('CONTRATO_ATUALIZADO', req.user.id, { contrato_id: id, ip: req.ip });
      req.flash && req.flash('success', 'Contrato atualizado!');
      res.redirect(`/contratos/${id}`);
    } catch (error) {
      console.error('Erro ao atualizar contrato:', error);
      res.status(500).render('error', { title: 'Erro', message: 'Erro ao atualizar contrato' });
    }
  }

  // ─── Excluir contrato ─────────────────────────────────────────────
  static async excluir(req, res) {
    try {
      const removido = await Contrato.excluir(req.params.id, unidadeDaRequisicao(req));
      if (!removido) return res.status(404).json({ success: false, message: 'Contrato não encontrado' });
      auditLog('CONTRATO_EXCLUIDO', req.user.id, { contrato_id: req.params.id, ip: req.ip });
      if (req.xhr || req.headers.accept?.includes('application/json')) return res.json({ success: true });
      req.flash && req.flash('success', 'Contrato excluído.');
      res.redirect('/contratos');
    } catch (error) {
      console.error('Erro ao excluir contrato:', error);
      res.status(500).json({ success: false, message: 'Erro ao excluir contrato' });
    }
  }

  // ─── Cancelar contrato ───────────────────────────────────────────
  static async cancelar(req, res) {
    try {
      const { id } = req.params;
      const { motivo_cancelamento, motivo_outro } = req.body;

      if (!motivo_cancelamento) {
        req.flash && req.flash('error', 'Selecione um motivo de cancelamento.');
        return res.redirect(`/contratos/${id}`);
      }

      const motivoFinal = motivo_cancelamento === 'outro'
        ? (motivo_outro || 'Outro').trim()
        : motivo_cancelamento;

      const unidadeId = unidadeDaRequisicao(req);
      const antigo = await Contrato.buscarPorId(id, unidadeId);
      if (!antigo) return res.status(404).render('error', { title: 'Erro', message: 'Contrato não encontrado' });

      await Contrato.cancelar(id, motivoFinal, unidadeId);
      await Contrato.registrarAuditoria(id, req.user.id, 'status', antigo.status, 'cancelado');
      await Contrato.registrarAuditoria(id, req.user.id, 'motivo_cancelamento', null, motivoFinal);
      auditLog('CONTRATO_CANCELADO', req.user.id, { contrato_id: id, motivo: motivoFinal, ip: req.ip });

      req.flash && req.flash('success', 'Contrato cancelado com sucesso.');
      res.redirect(`/contratos/${id}`);
    } catch (error) {
      console.error('Erro ao cancelar contrato:', error);
      req.flash && req.flash('error', 'Erro ao cancelar contrato.');
      res.redirect(`/contratos/${req.params.id}`);
    }
  }

  // ─── Obrigações ───────────────────────────────────────────────────
  static async criarObrigacao(req, res) {
    try {
      const dados = { ...req.body, contrato_id: req.params.id };
      await Contrato.criarObrigacao(dados);
      await Contrato.registrarAuditoria(req.params.id, req.user.id, 'obrigacao_criada', null, dados.descricao);
      req.flash && req.flash('success', 'Obrigação adicionada.');
      res.redirect(`/contratos/${req.params.id}?aba=obrigacoes`);
    } catch (error) {
      console.error('Erro ao criar obrigação:', error);
      req.flash && req.flash('error', 'Erro ao criar obrigação.');
      res.redirect(`/contratos/${req.params.id}?aba=obrigacoes`);
    }
  }

  // Sub-recursos: o id do item só vale junto com o :id do contrato da rota
  static async atualizarObrigacao(req, res) {
    try {
      const ok = await Contrato.atualizarObrigacao(req.params.obrigacaoId, req.params.id, req.body);
      if (!ok) req.flash && req.flash('error', 'Obrigação não encontrada neste contrato.');
      res.redirect(`/contratos/${req.params.id}?aba=obrigacoes`);
    } catch (error) {
      console.error('Erro ao atualizar obrigação:', error);
      res.redirect(`/contratos/${req.params.id}?aba=obrigacoes`);
    }
  }

  static async excluirObrigacao(req, res) {
    try {
      const ok = await Contrato.excluirObrigacao(req.params.obrigacaoId, req.params.id);
      if (!ok) req.flash && req.flash('error', 'Obrigação não encontrada neste contrato.');
      res.redirect(`/contratos/${req.params.id}?aba=obrigacoes`);
    } catch (error) {
      console.error('Erro ao excluir obrigação:', error);
      res.redirect(`/contratos/${req.params.id}?aba=obrigacoes`);
    }
  }

  // ─── Pagamentos ───────────────────────────────────────────────────
  static async criarPagamento(req, res) {
    try {
      const dados = { ...req.body, contrato_id: req.params.id };
      await Contrato.criarPagamento(dados);
      await Contrato.registrarAuditoria(req.params.id, req.user.id, 'pagamento_registrado', null, `R$ ${dados.valor_pago}`);
      req.flash && req.flash('success', 'Pagamento registrado.');
      res.redirect(`/contratos/${req.params.id}?aba=financeiro`);
    } catch (error) {
      console.error('Erro ao registrar pagamento:', error);
      req.flash && req.flash('error', 'Erro ao registrar pagamento.');
      res.redirect(`/contratos/${req.params.id}?aba=financeiro`);
    }
  }

  static async excluirPagamento(req, res) {
    try {
      const ok = await Contrato.excluirPagamento(req.params.pagamentoId, req.params.id);
      if (!ok) req.flash && req.flash('error', 'Pagamento não encontrado neste contrato.');
      res.redirect(`/contratos/${req.params.id}?aba=financeiro`);
    } catch (error) {
      console.error('Erro ao excluir pagamento:', error);
      res.redirect(`/contratos/${req.params.id}?aba=financeiro`);
    }
  }

  // ─── SLAs ─────────────────────────────────────────────────────────
  static async criarSLA(req, res) {
    try {
      const dados = { ...req.body, contrato_id: req.params.id };
      await Contrato.criarSLA(dados);
      req.flash && req.flash('success', 'Medição de SLA registrada.');
      res.redirect(`/contratos/${req.params.id}?aba=sla`);
    } catch (error) {
      console.error('Erro ao criar SLA:', error);
      req.flash && req.flash('error', 'Erro ao registrar SLA.');
      res.redirect(`/contratos/${req.params.id}?aba=sla`);
    }
  }

  static async excluirSLA(req, res) {
    try {
      const ok = await Contrato.excluirSLA(req.params.slaId, req.params.id);
      if (!ok) req.flash && req.flash('error', 'Medição de SLA não encontrada neste contrato.');
      res.redirect(`/contratos/${req.params.id}?aba=sla`);
    } catch (error) {
      console.error('Erro ao excluir SLA:', error);
      res.redirect(`/contratos/${req.params.id}?aba=sla`);
    }
  }

  // ─── Aditivos ─────────────────────────────────────────────────────
  // Registro + efeito no contrato numa só transação (Contrato.criarAditivo)
  static async criarAditivo(req, res) {
    try {
      const dados = { ...req.body, contrato_id: req.params.id };
      const aditivo = await Contrato.criarAditivo(dados, unidadeDaRequisicao(req), req.user.id);
      if (!aditivo) {
        req.flash && req.flash('error', 'Contrato não encontrado.');
      } else {
        auditLog('CONTRATO_ADITIVO_CRIADO', req.user.id, { contrato_id: req.params.id, aditivo_id: aditivo.id, ip: req.ip });
        req.flash && req.flash('success', 'Aditivo registrado.');
      }
      res.redirect(`/contratos/${req.params.id}?aba=aditivos`);
    } catch (error) {
      console.error('Erro ao criar aditivo:', error);
      req.flash && req.flash('error', 'Erro ao registrar aditivo.');
      res.redirect(`/contratos/${req.params.id}?aba=aditivos`);
    }
  }

  // Excluir aditivo desfaz o que ele aplicou (ver Contrato.excluirAditivo)
  static async excluirAditivo(req, res) {
    try {
      const r = await Contrato.excluirAditivo(req.params.aditivoId, req.params.id, unidadeDaRequisicao(req), req.user.id);
      if (!r.ok) {
        req.flash && req.flash('error', r.motivo);
      } else {
        auditLog('CONTRATO_ADITIVO_EXCLUIDO', req.user.id, { contrato_id: req.params.id, aditivo_id: req.params.aditivoId, revertidos: r.revertidos, ip: req.ip });
        const desfeito = r.revertidos.length ? ` Valores restaurados: ${r.revertidos.join(', ')}.` : '';
        req.flash && req.flash('success', 'Aditivo excluído.' + desfeito + (r.aviso ? ' ' + r.aviso : ''));
      }
      res.redirect(`/contratos/${req.params.id}?aba=aditivos`);
    } catch (error) {
      console.error('Erro ao excluir aditivo:', error);
      req.flash && req.flash('error', 'Erro ao excluir aditivo.');
      res.redirect(`/contratos/${req.params.id}?aba=aditivos`);
    }
  }

  // ─── Anexos ───────────────────────────────────────────────────────
  static async uploadAnexo(req, res) {
    try {
      if (!req.file) {
        req.flash && req.flash('error', 'Nenhum arquivo enviado.');
        return res.redirect(`/contratos/${req.params.id}?aba=anexos`);
      }
      const caminho = ['uploads', 'contratos', req.params.id, req.file.filename].join('/');
      await Contrato.criarAnexo({
        contrato_id: req.params.id,
        nome_original: req.file.originalname,
        nome_arquivo: req.file.filename,
        caminho,
        tipo: req.file.mimetype,
        tamanho: req.file.size,
        criado_por: req.user.id
      });
      req.flash && req.flash('success', 'Arquivo anexado.');
      res.redirect(`/contratos/${req.params.id}?aba=anexos`);
    } catch (error) {
      console.error('Erro ao anexar:', error);
      req.flash && req.flash('error', 'Erro ao anexar arquivo.');
      res.redirect(`/contratos/${req.params.id}?aba=anexos`);
    }
  }

  static async excluirAnexo(req, res) {
    try {
      const anexo = await Contrato.buscarAnexo(req.params.anexoId, req.params.id);
      if (anexo) {
        // Só apaga arquivo dentro da pasta de uploads de contratos
        const base = path.join(__dirname, '..', 'public', 'uploads', 'contratos');
        const caminhoFisico = path.join(__dirname, '..', 'public', anexo.caminho);
        if (caminhoFisico.startsWith(base + path.sep) && fs.existsSync(caminhoFisico)) fs.unlinkSync(caminhoFisico);
        await Contrato.excluirAnexo(req.params.anexoId, req.params.id);
      } else {
        req.flash && req.flash('error', 'Anexo não encontrado neste contrato.');
      }
      res.redirect(`/contratos/${req.params.id}?aba=anexos`);
    } catch (error) {
      console.error('Erro ao excluir anexo:', error);
      res.redirect(`/contratos/${req.params.id}?aba=anexos`);
    }
  }
}

module.exports = ContratoController;
