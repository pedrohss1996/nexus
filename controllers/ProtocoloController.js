const { pool, transaction } = require('../config/database');
const { unidadeDaRequisicao, semUnidade } = require('../utils/unidadeScope');
const { lerPaginacao, montarMeta, limitOffset } = require('../utils/paginacao');
const { auditLog } = require('../utils/logger');

// Ciclo de vida do protocolo:
//   aguardando → (tramitar) → em_tramite → (receber) → recebido
//   aguardando/recebido → concluido → arquivado
//   aguardando/recebido/concluido → arquivado
// Quem age sobre o protocolo é a unidade que o detém (protocolos.unidade_id),
// que muda quando uma tramitação é recebida.
const STATUS = ['aguardando', 'em_tramite', 'recebido', 'concluido', 'arquivado', 'cancelado'];
const PRIORIDADES = ['baixa', 'normal', 'alta', 'urgente'];

function unidadesDoUsuario(req) {
  return (req.unidadesPermitidas || []).map(Number);
}

function texto(v, max) {
  if (v == null || !String(v).trim()) return null;
  const s = String(v).trim();
  return max ? s.slice(0, max) : s;
}

// Protocolo visível ao usuário: detido por uma unidade com a qual ele tem
// vínculo, ou que passou (ou está passando) por uma delas numa tramitação.
// Antes qualquer id era exibido, de qualquer unidade.
async function buscarProtocoloVisivel(req, id) {
  const pid = parseInt(id, 10);
  if (Number.isNaN(pid)) return null;
  const permitidas = unidadesDoUsuario(req);
  const r = await pool.query(`
    SELECT p.*, u.nome AS unidade_nome, us.nome AS criado_por_nome
    FROM protocolos p
    LEFT JOIN unidades u ON p.unidade_id = u.id
    LEFT JOIN usuarios us ON p.criado_por = us.id
    WHERE p.id = $1
      AND (p.unidade_id = ANY($2::int[])
           OR EXISTS (SELECT 1 FROM tramitacoes t
                      WHERE t.protocolo_id = p.id
                        AND (t.unidade_origem_id = ANY($2::int[]) OR t.unidade_destino_id = ANY($2::int[]))))
  `, [pid, permitidas]);
  return r.rows[0] || null;
}

class ProtocoloController {
  // Listar protocolos detidos pela unidade ativa
  async index(req, res) {
    try {
      if (semUnidade(req, res)) return;
      const unidadeSelecionada = unidadeDaRequisicao(req);

      const filtros = {
        busca: texto(req.query.busca, 100),
        status: STATUS.includes(req.query.status) ? req.query.status : null,
        prioridade: PRIORIDADES.includes(req.query.prioridade) ? req.query.prioridade : null
      };

      const condicoes = ['p.unidade_id = $1'];
      const valores = [unidadeSelecionada];
      if (filtros.busca) {
        valores.push(`%${filtros.busca}%`);
        condicoes.push(`(p.numero_protocolo ILIKE $${valores.length} OR p.assunto ILIKE $${valores.length} OR p.interessado ILIKE $${valores.length})`);
      }
      if (filtros.status) {
        valores.push(filtros.status);
        condicoes.push(`p.status = $${valores.length}`);
      }
      if (filtros.prioridade) {
        valores.push(filtros.prioridade);
        condicoes.push(`p.prioridade = $${valores.length}`);
      }

      const pag = lerPaginacao(req);
      const { sql: limite, valores: valoresLimite } = limitOffset(valores.length + 1, pag);

      const result = await pool.query(`
        SELECT
          p.*,
          u.nome as unidade_nome,
          us.nome as criado_por_nome,
          (SELECT COUNT(*) FROM tramitacoes WHERE protocolo_id = p.id) as total_tramitacoes,
          COUNT(*) OVER() AS _total
        FROM protocolos p
        LEFT JOIN unidades u ON p.unidade_id = u.id
        LEFT JOIN usuarios us ON p.criado_por = us.id
        WHERE ${condicoes.join(' AND ')}
        ORDER BY p.criado_em DESC` + limite,
        [...valores, ...valoresLimite]
      );

      const { itens, meta } = montarMeta(pag, result.rows, '/protocolo', req.query);

      // Sem a chave "unidades": req.unidades não existe e sobrescrevia
      // res.locals.unidades, quebrando o seletor de unidade do topo.
      res.render('protocolo/index', {
        title: 'Protocolo Eletrônico - E-DOC',
        protocolos: itens,
        meta,
        filtros,
        user: req.user
      });
    } catch (error) {
      console.error('Erro ao listar protocolos:', error);
      res.status(500).render('error', { title: 'Erro', message: 'Erro ao carregar protocolos', user: req.user });
    }
  }

  // Formulário de novo protocolo
  async novo(req, res) {
    try {
      if (semUnidade(req, res)) return;
      res.render('protocolo/form', {
        title: 'Novo Protocolo - E-DOC',
        protocolo: null,
        action: '/protocolo',
        user: req.user
      });
    } catch (error) {
      console.error('Erro ao carregar formulário:', error);
      res.status(500).render('error', { title: 'Erro', message: 'Erro ao carregar formulário', user: req.user });
    }
  }

  // Criar novo protocolo
  async criar(req, res) {
    try {
      if (semUnidade(req, res)) return;
      const unidadeSelecionada = unidadeDaRequisicao(req);
      const b = req.body || {};

      const tipo = texto(b.tipo_documento, 100);
      const assunto = texto(b.assunto);
      if (!tipo || !assunto) {
        req.flash && req.flash('error', 'Tipo de documento e assunto são obrigatórios.');
        return res.redirect('/protocolo/novo');
      }
      const prioridade = PRIORIDADES.includes(b.prioridade) ? b.prioridade : 'normal';

      const protocolo = await transaction(async (c) => {
        // Gerar número de protocolo (advisory lock na função — migration 023)
        const numeroResult = await c.query('SELECT gerar_numero_protocolo() as numero');
        const numero_protocolo = numeroResult.rows[0].numero;
        // O ano sai do próprio número (fuso de Brasília, calculado no banco) —
        // new Date() aqui usaria o fuso do servidor e podia divergir na virada.
        const ano = parseInt(numero_protocolo.split('/')[1], 10);

        const result = await c.query(`
          INSERT INTO protocolos (
            numero_protocolo, ano, tipo_documento, assunto, interessado,
            cpf_cnpj, origem, destino, prioridade, observacoes,
            unidade_id, criado_por, status
          ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, 'aguardando')
          RETURNING *
        `, [
          numero_protocolo, ano, tipo, assunto, texto(b.interessado, 255),
          texto(b.cpf_cnpj, 20), texto(b.origem, 255), texto(b.destino, 255), prioridade, texto(b.observacoes),
          unidadeSelecionada, req.user.id
        ]);
        const novo = result.rows[0];

        await c.query(`
          INSERT INTO historico_acoes (protocolo_id, usuario_id, acao, descricao, ip_usuario)
          VALUES ($1, $2, 'criacao', 'Protocolo criado', $3)
        `, [novo.id, req.user.id, req.ip]);
        return novo;
      });

      auditLog('PROTOCOLO_CRIADO', req.user.id, { protocoloId: protocolo.id, numero: protocolo.numero_protocolo, ip: req.ip });
      req.flash && req.flash('success', `Protocolo ${protocolo.numero_protocolo} criado.`);
      res.redirect(`/protocolo/${protocolo.id}`);
    } catch (error) {
      console.error('Erro ao criar protocolo:', error);
      req.flash && req.flash('error', 'Erro ao criar protocolo. Tente novamente.');
      res.redirect('/protocolo/novo');
    }
  }

  // Visualizar protocolo
  async visualizar(req, res) {
    try {
      if (semUnidade(req, res)) return;
      const unidadeSelecionada = unidadeDaRequisicao(req);
      const protocolo = await buscarProtocoloVisivel(req, req.params.id);

      if (!protocolo) {
        return res.status(404).render('error', { title: 'Não encontrado', message: 'Protocolo não encontrado', user: req.user });
      }

      const [tramitacoesResult, historicoResult] = await Promise.all([
        pool.query(`
          SELECT
            t.*,
            uo.nome as origem_nome,
            ud.nome as destino_nome,
            uso.nome as usuario_origem_nome,
            usd.nome as usuario_destino_nome
          FROM tramitacoes t
          LEFT JOIN unidades uo ON t.unidade_origem_id = uo.id
          LEFT JOIN unidades ud ON t.unidade_destino_id = ud.id
          LEFT JOIN usuarios uso ON t.usuario_origem_id = uso.id
          LEFT JOIN usuarios usd ON t.usuario_destino_id = usd.id
          WHERE t.protocolo_id = $1
          ORDER BY t.data_envio DESC
        `, [protocolo.id]),
        pool.query(`
          SELECT h.*, u.nome as usuario_nome
          FROM historico_acoes h
          LEFT JOIN usuarios u ON h.usuario_id = u.id
          WHERE h.protocolo_id = $1
          ORDER BY h.criado_em DESC
        `, [protocolo.id])
      ]);

      const pendente = tramitacoesResult.rows.find(t => t.status === 'pendente') || null;
      const detentora = Number(protocolo.unidade_id) === Number(unidadeSelecionada);
      const aberto = !['arquivado', 'cancelado'].includes(protocolo.status);

      res.render('protocolo/visualizar', {
        title: 'Detalhes do Protocolo - E-DOC',
        protocolo,
        tramitacoes: tramitacoesResult.rows,
        historico: historicoResult.rows,
        user: req.user,
        tramitacaoPendente: pendente,
        podeReceber: !!pendente && Number(pendente.unidade_destino_id) === Number(unidadeSelecionada),
        podeTramitar: detentora && aberto && !pendente,
        podeConcluir: detentora && !pendente && ['aguardando', 'recebido'].includes(protocolo.status),
        podeArquivar: detentora && !pendente && ['aguardando', 'recebido', 'concluido'].includes(protocolo.status)
      });
    } catch (error) {
      console.error('Erro ao visualizar protocolo:', error);
      res.status(500).render('error', { title: 'Erro', message: 'Erro ao carregar protocolo', user: req.user });
    }
  }

  // Muda o status de um protocolo detido pela unidade ativa
  async _mudarStatus(req, res, { de, para, acao, descricao }) {
    const id = parseInt(req.params.id, 10);
    try {
      if (semUnidade(req, res)) return;
      const unidadeSelecionada = unidadeDaRequisicao(req);

      const r = await transaction(async (c) => {
        const p = await c.query(
          'SELECT id, status, unidade_id FROM protocolos WHERE id = $1 FOR UPDATE',
          [id]
        );
        if (p.rows.length === 0 || Number(p.rows[0].unidade_id) !== Number(unidadeSelecionada)) {
          return { erro: 'Protocolo não encontrado na unidade selecionada.' };
        }
        const pend = await c.query(
          `SELECT 1 FROM tramitacoes WHERE protocolo_id = $1 AND status = 'pendente' LIMIT 1`, [id]
        );
        if (pend.rows.length > 0) return { erro: 'O protocolo tem uma tramitação pendente de recebimento.' };
        if (!de.includes(p.rows[0].status)) {
          return { erro: `Não é possível ${acao === 'conclusao' ? 'concluir' : 'arquivar'} um protocolo com status "${p.rows[0].status}".` };
        }
        await c.query(
          'UPDATE protocolos SET status = $1, atualizado_em = CURRENT_TIMESTAMP WHERE id = $2',
          [para, id]
        );
        const obs = texto(req.body && req.body.observacao, 2000);
        await c.query(`
          INSERT INTO historico_acoes (protocolo_id, usuario_id, acao, descricao, ip_usuario)
          VALUES ($1, $2, $3, $4, $5)
        `, [id, req.user.id, acao, obs ? `${descricao}: ${obs}` : descricao, req.ip]);
        return { ok: true };
      });

      if (r.erro) {
        req.flash && req.flash('error', r.erro);
      } else {
        auditLog(`PROTOCOLO_${para.toUpperCase()}`, req.user.id, { protocoloId: id, ip: req.ip });
        req.flash && req.flash('success', descricao + '.');
      }
      res.redirect(`/protocolo/${id}`);
    } catch (error) {
      console.error('Erro ao mudar status do protocolo:', error);
      req.flash && req.flash('error', 'Erro ao atualizar o protocolo.');
      res.redirect(`/protocolo/${Number.isNaN(id) ? '' : id}`);
    }
  }

  // Concluir atendimento do protocolo
  async concluir(req, res) {
    return ProtocoloController.prototype._mudarStatus.call(this, req, res, {
      de: ['aguardando', 'recebido'], para: 'concluido', acao: 'conclusao', descricao: 'Protocolo concluído'
    });
  }

  // Arquivar protocolo
  async arquivar(req, res) {
    return ProtocoloController.prototype._mudarStatus.call(this, req, res, {
      de: ['aguardando', 'recebido', 'concluido'], para: 'arquivado', acao: 'arquivamento', descricao: 'Protocolo arquivado'
    });
  }
}

const instancia = new ProtocoloController();
// Métodos usados direto como handler de rota: amarra o this
['index', 'novo', 'criar', 'visualizar', 'concluir', 'arquivar'].forEach(m => {
  instancia[m] = instancia[m].bind(instancia);
});

module.exports = instancia;
