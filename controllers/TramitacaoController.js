const { pool, transaction } = require('../config/database');
const { unidadeDaRequisicao, semUnidade } = require('../utils/unidadeScope');
const { auditLog } = require('../utils/logger');
const notificar = require('../sockets/notificar');

const TIPOS = ['encaminhamento', 'devolucao', 'arquivamento', 'redistribuicao', 'ciencia'];

function texto(v, max) {
  if (v == null || !String(v).trim()) return null;
  const s = String(v).trim();
  return max ? s.slice(0, max) : s;
}

// Erro de regra de negócio: vira flash + redirect, não 500
class ErroTramitacao extends Error {}

// Destino de uma tramitação pode ser QUALQUER unidade ativa (não só as do
// usuário): o protocolo é enviado para fora.
async function unidadesDestino(excetoId) {
  const r = await pool.query(
    'SELECT id, nome FROM unidades WHERE ativo = true AND id <> $1 ORDER BY nome ASC',
    [excetoId || 0]
  );
  return r.rows;
}

class TramitacaoController {
  // Listar tramitações
  async index(req, res) {
    try {
      if (semUnidade(req, res)) return;
      const unidadeSelecionada = unidadeDaRequisicao(req);

      const [recebidas, enviadas] = await Promise.all([
        // A receber: enviadas para a unidade ativa e ainda pendentes
        pool.query(`
          SELECT t.*, p.numero_protocolo, p.assunto, p.tipo_documento, p.prioridade,
                 uo.nome as origem_nome, uso.nome as usuario_origem_nome
          FROM tramitacoes t
          INNER JOIN protocolos p ON t.protocolo_id = p.id
          LEFT JOIN unidades uo ON t.unidade_origem_id = uo.id
          LEFT JOIN usuarios uso ON t.usuario_origem_id = uso.id
          WHERE t.unidade_destino_id = $1 AND t.status = 'pendente'
          ORDER BY t.data_envio DESC
        `, [unidadeSelecionada]),
        pool.query(`
          SELECT t.*, p.numero_protocolo, p.assunto, p.tipo_documento,
                 ud.nome as destino_nome, usd.nome as usuario_destino_nome
          FROM tramitacoes t
          INNER JOIN protocolos p ON t.protocolo_id = p.id
          LEFT JOIN unidades ud ON t.unidade_destino_id = ud.id
          LEFT JOIN usuarios usd ON t.usuario_destino_id = usd.id
          WHERE t.unidade_origem_id = $1
          ORDER BY t.data_envio DESC
          LIMIT 50
        `, [unidadeSelecionada])
      ]);

      // Sem a chave "unidades": req.unidades não existe e sobrescrevia
      // res.locals.unidades, quebrando o seletor de unidade do topo.
      res.render('tramitacao/index', {
        title: 'Tramitação de Documentos - E-DOC',
        recebidas: recebidas.rows,
        enviadas: enviadas.rows,
        user: req.user
      });
    } catch (error) {
      console.error('Erro ao listar tramitações:', error);
      res.status(500).render('error', { title: 'Erro', message: 'Erro ao carregar tramitações', user: req.user });
    }
  }

  // Formulário de tramitação
  async novoForm(req, res) {
    try {
      if (semUnidade(req, res)) return;
      const unidadeSelecionada = unidadeDaRequisicao(req);
      const protocoloId = parseInt(req.params.protocolo_id, 10);

      // Só a unidade que detém o protocolo pode tramitá-lo
      const protocolo = await pool.query(`
        SELECT p.*, u.nome as unidade_nome
        FROM protocolos p
        LEFT JOIN unidades u ON p.unidade_id = u.id
        WHERE p.id = $1 AND p.unidade_id = $2
      `, [Number.isNaN(protocoloId) ? 0 : protocoloId, unidadeSelecionada]);

      if (protocolo.rows.length === 0) {
        return res.status(404).render('error', { title: 'Não encontrado', message: 'Protocolo não encontrado na unidade selecionada', user: req.user });
      }
      const p = protocolo.rows[0];
      if (['em_tramite', 'arquivado', 'cancelado'].includes(p.status)) {
        req.flash && req.flash('error', p.status === 'em_tramite'
          ? 'Este protocolo já tem uma tramitação aguardando recebimento.'
          : 'Protocolo arquivado ou cancelado não pode ser tramitado.');
        return res.redirect(`/protocolo/${p.id}`);
      }

      res.render('tramitacao/form', {
        title: 'Nova Tramitação - E-DOC',
        protocolo: p,
        unidadesDisponiveis: await unidadesDestino(unidadeSelecionada),
        user: req.user
      });
    } catch (error) {
      console.error('Erro ao carregar formulário:', error);
      res.status(500).render('error', { title: 'Erro', message: 'Erro ao carregar formulário', user: req.user });
    }
  }

  // Criar tramitação
  async criar(req, res) {
    const protocoloId = parseInt(req.params.protocolo_id, 10);
    try {
      if (semUnidade(req, res)) return;
      const unidadeSelecionada = unidadeDaRequisicao(req);
      const b = req.body || {};
      const destinoId = parseInt(b.unidade_destino_id, 10);
      const tipo = TIPOS.includes(b.tipo_tramitacao) ? b.tipo_tramitacao : null;

      if (Number.isNaN(protocoloId)) throw new ErroTramitacao('Protocolo inválido.');
      if (!tipo) throw new ErroTramitacao('Tipo de tramitação inválido.');
      if (Number.isNaN(destinoId) || destinoId === Number(unidadeSelecionada)) {
        throw new ErroTramitacao('Escolha uma unidade de destino diferente da atual.');
      }

      const r = await transaction(async (c) => {
        // Trava o protocolo: duas tramitações simultâneas do mesmo protocolo
        // deixariam o documento "em dois lugares"
        const p = await c.query(
          'SELECT id, numero_protocolo, assunto, status, unidade_id FROM protocolos WHERE id = $1 FOR UPDATE',
          [protocoloId]
        );
        if (p.rows.length === 0 || Number(p.rows[0].unidade_id) !== Number(unidadeSelecionada)) {
          throw new ErroTramitacao('Protocolo não encontrado na unidade selecionada.');
        }
        const protocolo = p.rows[0];
        if (['arquivado', 'cancelado'].includes(protocolo.status)) {
          throw new ErroTramitacao('Protocolo arquivado ou cancelado não pode ser tramitado.');
        }
        const pend = await c.query(
          `SELECT 1 FROM tramitacoes WHERE protocolo_id = $1 AND status = 'pendente' LIMIT 1`,
          [protocoloId]
        );
        if (pend.rows.length > 0) {
          throw new ErroTramitacao('Este protocolo já tem uma tramitação aguardando recebimento.');
        }
        const dest = await c.query('SELECT id, nome FROM unidades WHERE id = $1 AND ativo = true', [destinoId]);
        if (dest.rows.length === 0) throw new ErroTramitacao('Unidade de destino inválida.');

        const result = await c.query(`
          INSERT INTO tramitacoes (
            protocolo_id, unidade_origem_id, unidade_destino_id,
            usuario_origem_id, tipo_tramitacao, despacho, prazo_resposta, status
          ) VALUES ($1, $2, $3, $4, $5, $6, $7, 'pendente')
          RETURNING *
        `, [protocoloId, unidadeSelecionada, destinoId, req.user.id, tipo, texto(b.despacho), b.prazo_resposta || null]);

        await c.query(`
          UPDATE protocolos SET status = 'em_tramite', atualizado_em = CURRENT_TIMESTAMP WHERE id = $1
        `, [protocoloId]);

        await c.query(`
          INSERT INTO historico_acoes (protocolo_id, usuario_id, acao, descricao, ip_usuario)
          VALUES ($1, $2, 'tramitacao', $3, $4)
        `, [protocoloId, req.user.id, `Tramitado para ${dest.rows[0].nome} — tipo: ${tipo}`, req.ip]);

        return { tramitacao: result.rows[0], protocolo, destino: dest.rows[0] };
      });

      auditLog('TRAMITACAO_ENVIADA', req.user.id, { protocoloId, tramitacaoId: r.tramitacao.id, destino: destinoId, ip: req.ip });
      notificar.paraUnidade(destinoId, 'processo:notificacao', {
        tipo: 'tramitacao', mensagem: `Protocolo ${r.protocolo.numero_protocolo} enviado para ${r.destino.nome}`
      });
      req.flash && req.flash('success', `Protocolo enviado para ${r.destino.nome}.`);
      res.redirect(`/protocolo/${protocoloId}`);
    } catch (error) {
      const msg = error instanceof ErroTramitacao ? error.message
        : error.code === '23505' ? 'Este protocolo já tem uma tramitação aguardando recebimento.'
        : null;
      if (!msg) console.error('Erro ao criar tramitação:', error);
      req.flash && req.flash('error', msg || 'Erro ao criar tramitação.');
      res.redirect(Number.isNaN(protocoloId) ? '/protocolo' : `/protocolo/${protocoloId}`);
    }
  }

  // Receber tramitação.
  // Só quem tem vínculo com a unidade de destino recebe, e só tramitação
  // pendente. Ao receber, o protocolo passa a ser da unidade de destino.
  async receber(req, res) {
    const id = parseInt(req.params.id, 10);
    try {
      if (semUnidade(req, res)) return;
      const permitidas = (req.unidadesPermitidas || []).map(Number);

      const r = await transaction(async (c) => {
        const t = await c.query(
          `SELECT t.*, p.numero_protocolo
           FROM tramitacoes t JOIN protocolos p ON p.id = t.protocolo_id
           WHERE t.id = $1 FOR UPDATE OF t, p`,
          [Number.isNaN(id) ? 0 : id]
        );
        if (t.rows.length === 0) throw new ErroTramitacao('Tramitação não encontrada.');
        const tram = t.rows[0];
        if (!permitidas.includes(Number(tram.unidade_destino_id))) {
          throw new ErroTramitacao('Você não pertence à unidade de destino desta tramitação.');
        }
        if (tram.status !== 'pendente') throw new ErroTramitacao('Esta tramitação já foi recebida.');

        await c.query(`
          UPDATE tramitacoes
          SET status = 'recebido', data_recebimento = CURRENT_TIMESTAMP, usuario_destino_id = $1
          WHERE id = $2 AND status = 'pendente'
        `, [req.user.id, tram.id]);

        // Tramitação para arquivamento: ao ser recebida o protocolo é arquivado
        const novoStatus = tram.tipo_tramitacao === 'arquivamento' ? 'arquivado' : 'recebido';
        await c.query(`
          UPDATE protocolos
          SET unidade_id = $1, status = $2, atualizado_em = CURRENT_TIMESTAMP
          WHERE id = $3
        `, [tram.unidade_destino_id, novoStatus, tram.protocolo_id]);

        await c.query(`
          INSERT INTO historico_acoes (protocolo_id, usuario_id, acao, descricao, ip_usuario)
          VALUES ($1, $2, 'recebimento', $3, $4)
        `, [tram.protocolo_id, req.user.id,
            novoStatus === 'arquivado' ? 'Tramitação recebida e protocolo arquivado' : 'Tramitação recebida', req.ip]);

        return tram;
      });

      auditLog('TRAMITACAO_RECEBIDA', req.user.id, { protocoloId: r.protocolo_id, tramitacaoId: r.id, ip: req.ip });
      req.flash && req.flash('success', `Protocolo ${r.numero_protocolo} recebido.`);
      res.redirect(`/protocolo/${r.protocolo_id}`);
    } catch (error) {
      if (!(error instanceof ErroTramitacao)) console.error('Erro ao receber tramitação:', error);
      req.flash && req.flash('error', error instanceof ErroTramitacao ? error.message : 'Erro ao receber tramitação.');
      res.redirect('/tramitacao');
    }
  }
}

const instancia = new TramitacaoController();
['index', 'novoForm', 'criar', 'receber'].forEach(m => { instancia[m] = instancia[m].bind(instancia); });

module.exports = instancia;
