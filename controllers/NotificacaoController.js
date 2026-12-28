const { query } = require('../config/database');
const path = require('path');
const fs = require('fs');
const { criarUpload, IMAGENS, extensaoDe } = require('../utils/upload');

// ── Upload da imagem e do PDF das notificações ───────────────────────────────
// Só imagens rasterizadas (SVG executa script) e PDF, extensão + mimetype
// juntos. O campo "imagem" aceita só imagem (até 5 MB) e o campo "anexo" só
// PDF (até 10 MB) — conferido em adminCriar, já que o multer valida por upload.
const uploadDir = path.join(__dirname, '..', 'uploads', 'notificacoes');
if (!fs.existsSync(uploadDir)) fs.mkdirSync(uploadDir, { recursive: true });

const MAX_IMAGEM_MB = 5;
const upload = criarUpload({
  destino: uploadDir,
  maxMB: 10,
  tipos: [...IMAGENS, 'pdf'],
  prefixo: 'notif_',
  mensagem: 'Envie uma imagem (JPG, PNG, GIF, WebP) ou um PDF.',
});

// Apaga os arquivos recebidos quando o comunicado é recusado
function descartar(arquivos) {
  for (const f of arquivos) { try { fs.unlinkSync(f.path); } catch (_) {} }
}

// ── Helpers internos ─────────────────────────────────────────────────────────

// Resolve lista de usuario_ids a partir de arrays de unidade_ids e grupo_ids
async function resolverDestinatarios(unidadeIds = [], grupoIds = [], usuariosExtra = []) {
  const ids = new Set(usuariosExtra.map(Number).filter(Boolean));

  if (unidadeIds.length > 0) {
    // Vínculo com unidade é sempre por grupo (usuarios não tem unidade_id —
    // a consulta antiga a essa coluna inexistente derrubava a notificação)
    const r = await query(
      `SELECT DISTINCT u.id FROM usuarios u
       JOIN usuarios_grupos ug ON ug.usuario_id = u.id
       JOIN grupos g ON g.id = ug.grupo_id
       WHERE g.unidade_id = ANY($1::int[]) AND u.ativo = true`,
      [unidadeIds.map(Number)]
    );
    r.rows.forEach(row => ids.add(row.id));
  }

  if (grupoIds.length > 0) {
    const r = await query(
      `SELECT DISTINCT ug.usuario_id
       FROM usuarios_grupos ug
       JOIN usuarios u ON u.id = ug.usuario_id AND u.ativo = true
       WHERE ug.grupo_id = ANY($1::int[])`,
      [grupoIds.map(Number)]
    );
    r.rows.forEach(row => ids.add(row.usuario_id));
  }

  return [...ids];
}

// Insere destinatários para uma notificação — um único INSERT com unnest
// (antes era um INSERT por usuário: N idas ao banco para N destinatários)
async function inserirDestinatarios(notifId, userIds, cliente = null) {
  const ids = [...new Set((userIds || []).map(Number).filter(Boolean))];
  if (ids.length === 0) return 0;
  const exec = cliente ? cliente.query.bind(cliente) : query;
  const r = await exec(
    `INSERT INTO notificacoes_destinatarios (notificacao_id, usuario_id)
     SELECT $1, uid FROM unnest($2::int[]) AS uid
     ON CONFLICT DO NOTHING`,
    [notifId, ids]
  );
  return r.rowCount;
}

// Avisa em tempo real (toast) quem acabou de receber notificação.
// Import tardio: sockets/notificar não depende deste módulo, mas evita carregar
// socket em scripts/testes que só usam os helpers.
function emitirTempoReal(userIds, payload) {
  try {
    const notificar = require('../sockets/notificar');
    (userIds || []).forEach(uid => notificar.paraUsuario(uid, 'notificacao:nova', payload));
  } catch (_) { /* tempo real é acessório */ }
}

// ── Controller ────────────────────────────────────────────────────────────────
class NotificacaoController {

  // GET /notificacoes  — lista notificações do usuário logado
  static async listar(req, res) {
    try {
      const result = await query(
        `SELECT n.*, nd.lida, nd.lida_em, u.nome as criador_nome
         FROM notificacoes n
         JOIN notificacoes_destinatarios nd ON nd.notificacao_id = n.id
         LEFT JOIN usuarios u ON u.id = n.criado_por
         WHERE nd.usuario_id = $1 AND n.ativo = true
         ORDER BY n.criado_em DESC
         LIMIT 100`,
        [req.user.id]
      );

      res.render('notificacoes/listar', {
        title: 'Notificações',
        user: req.user,
        notificacoes: result.rows
      });
    } catch (err) {
      console.error('Erro em notificações:', err);
      res.status(500).render('error', { title: 'Erro', message: 'Erro ao carregar notificações', user: req.user });
    }
  }

  // POST /notificacoes/:id/lida  — marcar como lida
  static async marcarLida(req, res) {
    try {
      await query(
        `UPDATE notificacoes_destinatarios
         SET lida = true, lida_em = NOW()
         WHERE notificacao_id = $1 AND usuario_id = $2`,
        [req.params.id, req.user.id]
      );
      res.json({ success: true });
    } catch (err) {
      console.error('Erro em notificações:', err);
      res.status(500).json({ success: false, message: 'Erro ao processar a notificação' });
    }
  }

  // POST /notificacoes/todas-lidas  — marcar todas como lidas
  static async marcarTodasLidas(req, res) {
    try {
      await query(
        `UPDATE notificacoes_destinatarios
         SET lida = true, lida_em = NOW()
         WHERE usuario_id = $1 AND lida = false`,
        [req.user.id]
      );
      res.json({ success: true });
    } catch (err) {
      console.error('Erro em notificações:', err);
      res.status(500).json({ success: false, message: 'Erro ao processar a notificação' });
    }
  }

  // GET /api/notificacoes/nao-lidas  — contagem para o sininho
  static async contarNaoLidas(req, res) {
    try {
      const r = await query(
        `SELECT COUNT(*) as total
         FROM notificacoes_destinatarios nd
         JOIN notificacoes n ON n.id = nd.notificacao_id
         WHERE nd.usuario_id = $1 AND nd.lida = false AND n.ativo = true`,
        [req.user.id]
      );
      res.json({ total: parseInt(r.rows[0].total, 10) });
    } catch (err) {
      res.json({ total: 0 });
    }
  }

  // GET /notificacoes/admin  — formulário de criação (somente admin)
  static async adminIndex(req, res) {
    try {
      if (req.user.perfil !== 'admin') {
        return res.status(403).render('error', { title: 'Acesso negado', message: 'Apenas administradores.', user: req.user });
      }
      const [unidades, grupos] = await Promise.all([
        query('SELECT id, nome FROM unidades WHERE ativo = true ORDER BY nome'),
        query('SELECT id, nome FROM grupos WHERE ativo = true ORDER BY nome'),
      ]);
      const recentes = await query(
        `SELECT n.*, COUNT(nd.id) as total_dest,
                SUM(CASE WHEN nd.lida THEN 1 ELSE 0 END) as total_lidas,
                u.nome as criador_nome
         FROM notificacoes n
         LEFT JOIN notificacoes_destinatarios nd ON nd.notificacao_id = n.id
         LEFT JOIN usuarios u ON u.id = n.criado_por
         WHERE n.ativo = true
         GROUP BY n.id, u.nome
         ORDER BY n.criado_em DESC
         LIMIT 20`,
        []
      );
      res.render('notificacoes/admin', {
        title: 'Comunicação Interna',
        user: req.user,
        unidades: unidades.rows,
        grupos: grupos.rows,
        recentes: recentes.rows
      });
    } catch (err) {
      console.error('Erro em notificações:', err);
      res.status(500).render('error', { title: 'Erro', message: 'Erro ao carregar notificações', user: req.user });
    }
  }

  // POST /notificacoes/admin  — criar notificação
  static async adminCriar(req, res) {
    try {
      if (req.user.perfil !== 'admin') {
        return res.status(403).json({ success: false, message: 'Apenas administradores.' });
      }

      const imagem = req.files && req.files.imagem ? req.files.imagem[0] : null;
      const anexo  = req.files && req.files.anexo  ? req.files.anexo[0]  : null;
      const recebidos = [imagem, anexo].filter(Boolean);
      const recusar = (msg) => { descartar(recebidos); return res.status(400).json({ success: false, message: msg }); };

      const { titulo, mensagem, unidades = [], grupos = [], todos } = req.body;
      if (!titulo || !titulo.trim()) return recusar('Título é obrigatório.');
      if (imagem && (extensaoDe(imagem.originalname) === 'pdf' || imagem.size > MAX_IMAGEM_MB * 1024 * 1024)) {
        return recusar(`A imagem deve ser JPG, PNG, GIF ou WebP de até ${MAX_IMAGEM_MB} MB.`);
      }
      if (anexo && extensaoDe(anexo.originalname) !== 'pdf') return recusar('O anexo deve ser um arquivo PDF.');

      const imagemUrl = imagem ? `/uploads/notificacoes/${imagem.filename}` : null;
      const anexoUrl  = anexo  ? `/uploads/notificacoes/${anexo.filename}`  : null;
      const anexoNome = anexo  ? String(anexo.originalname || 'anexo.pdf').slice(0, 255) : null;

      const ins = await query(
        `INSERT INTO notificacoes (titulo, mensagem, imagem_url, anexo_url, anexo_nome, tipo, criado_por)
         VALUES ($1, $2, $3, $4, $5, 'manual', $6) RETURNING id`,
        [titulo.trim(), mensagem || null, imagemUrl, anexoUrl, anexoNome, req.user.id]
      );
      const notifId = ins.rows[0].id;

      let userIds = [];
      if (todos === 'true' || todos === true) {
        const r = await query('SELECT id FROM usuarios WHERE ativo = true');
        userIds = r.rows.map(r => r.id);
      } else {
        const unidadeArr = Array.isArray(unidades) ? unidades : [unidades].filter(Boolean);
        const grupoArr   = Array.isArray(grupos)   ? grupos   : [grupos].filter(Boolean);
        userIds = await resolverDestinatarios(unidadeArr, grupoArr);
      }

      await inserirDestinatarios(notifId, userIds);

      res.json({ success: true, notificacao_id: notifId, total_destinatarios: userIds.length });
    } catch (err) {
      console.error('Erro em notificações:', err);
      res.status(500).json({ success: false, message: 'Erro ao processar a notificação' });
    }
  }

  // DELETE /notificacoes/admin/:id  — arquivar notificação
  static async adminArquivar(req, res) {
    try {
      if (req.user.perfil !== 'admin') return res.status(403).json({ success: false });
      await query('UPDATE notificacoes SET ativo = false WHERE id = $1', [req.params.id]);
      res.json({ success: true });
    } catch (err) {
      console.error('Erro em notificações:', err);
      res.status(500).json({ success: false, message: 'Erro ao processar a notificação' });
    }
  }

  // ── Helpers estáticos (chamados por outros controllers) ──────────────────

  // Cria uma notificação de sistema para uma lista de usuários.
  // Retorna { notificacaoId, destinatarios }. Lança em caso de erro — quem
  // chama decide se engole (notificação é acessória ao fluxo principal).
  static async criarParaUsuarios({ titulo, mensagem = null, tipo = 'sistema' }, userIds) {
    const ids = [...new Set((userIds || []).map(Number).filter(Boolean))];
    if (ids.length === 0) return { notificacaoId: null, destinatarios: 0 };
    const ins = await query(
      `INSERT INTO notificacoes (titulo, mensagem, tipo, criado_por)
       VALUES ($1, $2, $3, NULL) RETURNING id`,
      [String(titulo).slice(0, 255), mensagem, tipo]
    );
    const notifId = ins.rows[0].id;
    await inserirDestinatarios(notifId, ids);
    emitirTempoReal(ids, { notificacaoId: notifId, titulo, mensagem, tipo });
    return { notificacaoId: notifId, destinatarios: ids.length };
  }

  // Mesma coisa, endereçada aos membros (ativos) de um ou mais grupos
  static async criarParaGrupos(dados, grupoIds, { excetoUsuarioId = null } = {}) {
    const ids = (await resolverDestinatarios([], (grupoIds || []).filter(Boolean)))
      .filter(id => !excetoUsuarioId || id !== Number(excetoUsuarioId));
    return NotificacaoController.criarParaUsuarios(dados, ids);
  }

  // Cria notificação automática de documento pendente de assinatura
  static async criarNotificacaoDocPendente(docTitulo, grupoIds, docToken, baseUrl) {
    try {
      const link = baseUrl ? `${baseUrl}/assinatura-digital/pendentes` : '/assinatura-digital/pendentes';
      const ins = await query(
        `INSERT INTO notificacoes (titulo, mensagem, tipo, criado_por)
         VALUES ($1, $2, 'doc_pendente', NULL) RETURNING id`,
        [
          `Assinatura pendente: ${docTitulo}`,
          `O documento "${docTitulo}" requer a sua assinatura eletrônica.\n\nAcesse: ${link}`
        ]
      );
      const notifId = ins.rows[0].id;
      const userIds = await resolverDestinatarios([], grupoIds);
      await inserirDestinatarios(notifId, userIds);
    } catch (_) {}
  }

  // Cria notificação de aniversário para um usuário
  static async criarNotificacaoAniversario(usuario) {
    try {
      const ins = await query(
        `INSERT INTO notificacoes (titulo, mensagem, tipo, criado_por)
         VALUES ($1, $2, 'aniversario', NULL) RETURNING id`,
        [
          `Feliz Aniversário, ${usuario.nome.split(' ')[0]}! 🎂`,
          `Hoje é o seu aniversário! Toda a equipe deseja a você um dia repleto de alegria, saúde e conquistas. Que este novo ano de vida seja cheio de realizações e momentos especiais. Parabéns! 🎉`
        ]
      );
      await inserirDestinatarios(ins.rows[0].id, [usuario.id]);
    } catch (_) {}
  }

  // Verifica aniversariantes do dia e cria notificações (chamado no boot e diariamente)
  static async verificarAniversarios() {
    try {
      const hoje = await query(
        `SELECT id, nome FROM usuarios
         WHERE ativo = true
           AND data_nascimento IS NOT NULL
           AND EXTRACT(MONTH FROM data_nascimento) = EXTRACT(MONTH FROM NOW())
           AND EXTRACT(DAY   FROM data_nascimento) = EXTRACT(DAY   FROM NOW())`
      );
      for (const u of hoje.rows) {
        // Verificar se já foi criada notificação de aniversário hoje para este usuário
        const jaExiste = await query(
          `SELECT 1 FROM notificacoes n
           JOIN notificacoes_destinatarios nd ON nd.notificacao_id = n.id
           WHERE n.tipo = 'aniversario'
             AND nd.usuario_id = $1
             AND DATE(n.criado_em) = CURRENT_DATE`,
          [u.id]
        );
        if (jaExiste.rows.length === 0) {
          await NotificacaoController.criarNotificacaoAniversario(u);
          console.log(`🎂 Notificação de aniversário criada para: ${u.nome}`);
        }
      }
    } catch (err) {
      console.warn('Aviso verificarAniversarios:', err.message);
    }
  }
}

NotificacaoController.upload = upload;
module.exports = NotificacaoController;
