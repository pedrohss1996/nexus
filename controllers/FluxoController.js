const { query, transaction } = require('../config/database');
const { unidadeDaRequisicao } = require('../utils/unidadeScope');
const { auditLog } = require('../utils/logger');
const FluxoEngine = require('../services/FluxoEngine');
const Grupo = require('../models/Grupo');
const Unidade = require('../models/Unidade');
const path = require('path');
const fs = require('fs');
const { criarUpload } = require('../utils/upload');

const fluxoEtapasUploadDir = path.join(__dirname, '..', 'uploads', 'fluxo-etapas');
if (!fs.existsSync(fluxoEtapasUploadDir)) fs.mkdirSync(fluxoEtapasUploadDir, { recursive: true });

// Antes só o mimetype (informado pelo cliente) era checado e a extensão do nome
// original ia para o disco. Agora extensão + mimetype juntos e nome aleatório.
const uploadAnexoMulter = criarUpload({
  destino: fluxoEtapasUploadDir,
  maxMB: 15,
});

function slugify(text) {
  return String(text)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
}

function tryParseJSON(str) {
  if (str == null || str === '') return null;
  try {
    return JSON.parse(str);
  } catch (_) {
    return null;
  }
}

async function buildDocumentosVinculados(body) {
  const raw = body.documento_templates;
  const templateIds = Array.isArray(raw) ? raw : (raw != null && raw !== '' ? [].concat(raw) : []);
  if (templateIds.length > 0) {
    const ids = templateIds.map(t => parseInt(t, 10)).filter(n => !isNaN(n) && n > 0);
    if (ids.length === 0) return [];
    const templates = await query('SELECT id, nome FROM templates_pdf WHERE id = ANY($1::int[]) AND ativo = true', [ids]);
    return (templates.rows || []).map(r => ({ template_id: r.id, nome: r.nome }));
  }
  if (typeof body.documentos_vinculados === 'string') {
    const lines = body.documentos_vinculados.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
    return lines.map(nome => ({ nome }));
  }
  return [];
}

// ── Escopo de unidade ─────────────────────────────────────────────────────────
// fluxos.unidade_id preenchido = fluxo da unidade; NULL = fluxo compartilhado,
// visível em todas as unidades e editável só pelo administrador.

function ehAdmin(req) {
  return !!req.user && req.user.perfil === 'admin';
}

function unidadesDoUsuario(req) {
  return (req.unidadesPermitidas || []).map(Number);
}

function querJson(req) {
  return !!(req.xhr || (req.headers.accept && req.headers.accept.includes('application/json')));
}

// Responde uma recusa no formato certo (JSON para o editor, flash + redirect
// para formulário)
function recusar(req, res, status, mensagem, destino) {
  if (querJson(req)) return res.status(status).json({ success: false, message: mensagem });
  req.flash && req.flash('error', mensagem);
  return res.redirect(destino || '/fluxos');
}

// Carrega o fluxo conferindo se o usuário pode vê-lo (edicao=false) ou
// alterá-lo (edicao=true). Fluxo de unidade sem vínculo responde como
// inexistente, para não revelar o que há em outras unidades.
async function carregarFluxo(req, id, { edicao = false } = {}) {
  const fid = parseInt(id, 10);
  if (Number.isNaN(fid)) return { erro: { status: 404, mensagem: 'Fluxo não encontrado.' } };
  const r = await query('SELECT * FROM fluxos WHERE id = $1 AND ativo = true', [fid]);
  const fluxo = r.rows[0];
  if (!fluxo) return { erro: { status: 404, mensagem: 'Fluxo não encontrado.' } };

  if (fluxo.unidade_id == null) {
    if (edicao && !ehAdmin(req)) {
      return { erro: { status: 403, mensagem: 'Fluxos compartilhados entre unidades só podem ser alterados pelo administrador.' } };
    }
    return { fluxo };
  }
  if (!ehAdmin(req) && !unidadesDoUsuario(req).includes(Number(fluxo.unidade_id))) {
    return { erro: { status: 404, mensagem: 'Fluxo não encontrado.' } };
  }
  return { fluxo };
}

// O grupo dono da etapa precisa ser da unidade do fluxo (qualquer unidade,
// se o fluxo é compartilhado). Devolve mensagem de erro ou null.
async function conferirGrupoDoFluxo(fluxo, grupoId) {
  if (!grupoId) return null;
  const g = await query('SELECT id, unidade_id FROM grupos WHERE id = $1 AND ativo = true', [grupoId]);
  if (g.rows.length === 0) return 'Grupo responsável não encontrado ou inativo.';
  if (fluxo.unidade_id != null && Number(g.rows[0].unidade_id) !== Number(fluxo.unidade_id)) {
    return 'O grupo responsável precisa ser da mesma unidade do fluxo.';
  }
  return null;
}

// Processos que ainda dependem do desenho deste fluxo
async function processosEmAndamento(fluxoId) {
  const r = await query(
    `SELECT COUNT(*)::int AS total FROM processos
     WHERE fluxo_id = $1 AND ativo = true AND etapa_atual_id IS NOT NULL`,
    [fluxoId]
  );
  return r.rows[0].total;
}

function lerBool(v) {
  return v === 'on' || v === true || v === '1' || v === 'true';
}

function lerInt(v) {
  if (v === undefined || v === null || v === '') return null;
  const n = parseInt(v, 10);
  return Number.isNaN(n) ? null : n;
}

// Lê o "o que acontece depois" do painel da etapa.
//   etapa que decide : { aprovado, reprovado }
//   demais           : { sempre }
// Cada valor: id de outra etapa do fluxo, "fim" (encerrar o processo) ou ""
// (ainda não definido). Devolve { transicoes: [{ condicao, destino }] } ou { erro }.
async function lerSaidas(bruto, { fluxoId, etapaId, decide }, exec = query) {
  let s = bruto;
  if (typeof s === 'string') { try { s = JSON.parse(s); } catch (_) { return { erro: 'Formato inválido do próximo passo.' }; } }
  if (!s || typeof s !== 'object') return { erro: 'Formato inválido do próximo passo.' };
  const condicoes = decide ? ['aprovado', 'reprovado'] : ['sempre'];
  const transicoes = [];
  const ids = [];
  for (const condicao of condicoes) {
    const v = s[condicao];
    if (v === undefined || v === null || v === '') continue;
    if (v === 'fim') { transicoes.push({ condicao, destino: null }); continue; }
    const id = lerInt(v);
    if (!id || id === Number(etapaId)) return { erro: 'A próxima etapa precisa ser outra etapa deste fluxo.' };
    transicoes.push({ condicao, destino: id });
    ids.push(id);
  }
  if (ids.length) {
    const r = await exec('SELECT id FROM fluxo_etapas WHERE fluxo_id = $1 AND id = ANY($2::int[])', [fluxoId, ids]);
    if (r.rows.length !== new Set(ids).size) return { erro: 'A próxima etapa precisa ser outra etapa deste fluxo.' };
  }
  return { transicoes };
}

// Troca todas as saídas da etapa pelas transições dadas (dentro da transação)
async function gravarSaidas(c, fluxoId, etapaId, transicoes) {
  await c.query('DELETE FROM fluxo_edges WHERE fluxo_id = $1 AND etapa_origem_id = $2', [fluxoId, etapaId]);
  for (const t of transicoes) {
    await c.query(
      `INSERT INTO fluxo_edges (fluxo_id, etapa_origem_id, etapa_destino_id, label, condicao_tipo, ordem)
       VALUES ($1, $2, $3, $4, $5, (SELECT COALESCE(MAX(ordem), 0) + 1 FROM fluxo_edges WHERE fluxo_id = $1))`,
      [fluxoId, etapaId, t.destino, FluxoEngine.rotuloDaCondicao(t.condicao), t.condicao]
    );
  }
}

// Etapa final que ganha uma saída deixa de ser final; os outros caminhos dela
// continuam encerrando o processo, agora como transições "Encerrar"
async function deixarDeSerFinal(c, fluxoId, etapa, condicaoUsada) {
  const fim = await c.query(
    'UPDATE fluxo_etapas SET eh_fim = false WHERE id = $1 AND fluxo_id = $2 AND eh_fim = true RETURNING id',
    [etapa.id, fluxoId]
  );
  if (!fim.rows.length) return;
  const outras = (FluxoEngine.etapaDecide(etapa) ? ['aprovado', 'reprovado'] : ['sempre']).filter(x => x !== condicaoUsada);
  for (const cond of outras) {
    await c.query(
      `INSERT INTO fluxo_edges (fluxo_id, etapa_origem_id, etapa_destino_id, label, condicao_tipo, ordem)
       VALUES ($1, $2, NULL, $3, $4, (SELECT COALESCE(MAX(ordem), 0) + 1 FROM fluxo_edges WHERE fluxo_id = $1))`,
      [fluxoId, etapa.id, FluxoEngine.rotuloDaCondicao(cond), cond]
    );
  }
}

class FluxoController {
  static async index(req, res) {
    try {
      const unidadeId = unidadeDaRequisicao(req);
      // Fluxos da unidade ativa + os compartilhados (unidade_id NULL)
      const result = await query(
        `SELECT f.id, f.nome, f.slug, f.versao, f.criticidade_sla, f.criado_em, f.unidade_id,
                un.nome AS unidade_nome,
                (SELECT COUNT(*) FROM fluxo_etapas e WHERE e.fluxo_id = f.id) AS total_etapas,
                (SELECT COUNT(*) FROM processos p
                  WHERE p.fluxo_id = f.id AND p.ativo = true AND p.etapa_atual_id IS NOT NULL) AS em_andamento
         FROM fluxos f
         LEFT JOIN unidades un ON un.id = f.unidade_id
         WHERE f.ativo = true
           AND (f.unidade_id IS NULL OR f.unidade_id = $1)
         ORDER BY f.nome ASC`,
        [unidadeId]
      );
      res.render('fluxos/index', {
        title: 'Fluxos - DataFlow',
        user: req.user,
        fluxos: result.rows
      });
    } catch (error) {
      console.error('Erro ao listar fluxos:', error);
      res.status(500).render('error', { title: 'Erro', message: 'Erro ao listar fluxos' });
    }
  }

  static create(req, res) {
    res.render('fluxos/form', {
      title: 'Novo Fluxo - DataFlow',
      user: req.user,
      fluxo: null,
      podeCompartilhar: ehAdmin(req)
    });
  }

  static async store(req, res) {
    try {
      const { nome, descricao, versao, criticidade_sla, compartilhado } = req.body;
      if (!nome || !String(nome).trim()) {
        req.flash('error', 'Nome do fluxo é obrigatório.');
        return res.redirect('/fluxos/novo');
      }
      // O fluxo nasce na unidade ativa. Só o admin pode criar um compartilhado.
      const unidadeId = unidadeDaRequisicao(req);
      const global = ehAdmin(req) && lerBool(compartilhado);
      if (!global && !unidadeId) {
        req.flash('error', 'Selecione uma unidade para criar o fluxo.');
        return res.redirect('/fluxos/novo');
      }
      const slug = slugify(nome);
      const result = await query(
        `INSERT INTO fluxos (nome, slug, descricao, versao, criticidade_sla, criado_por, unidade_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         RETURNING *`,
        [
          String(nome).trim(),
          slug,
          descricao ? String(descricao).trim() : null,
          versao ? String(versao).trim() : '1.0',
          criticidade_sla ? String(criticidade_sla).trim() : null,
          req.user.id,
          global ? null : unidadeId
        ]
      );
      const row = result.rows[0];
      auditLog('FLUXO_CRIADO', req.user.id, { fluxo_id: row.id, nome: row.nome, unidade_id: row.unidade_id, ip: req.ip });
      req.flash('success', 'Fluxo criado. Agora configure as etapas e transições.');
      res.redirect('/fluxos/' + row.id + '/configurar');
    } catch (error) {
      if (error.code === '23505') {
        req.flash('error', 'Já existe um fluxo com nome semelhante.');
        return res.redirect('/fluxos/novo');
      }
      console.error('Erro ao criar fluxo:', error);
      res.status(500).render('error', { title: 'Erro', message: 'Erro ao criar fluxo' });
    }
  }

  static async configurar(req, res) {
    try {
      const { id } = req.params;
      const { fluxo: f, erro } = await carregarFluxo(req, id);
      if (erro) {
        req.flash('error', erro.mensagem);
        return res.redirect('/fluxos');
      }
      const etapas = await query(
        `SELECT e.*, g.nome AS proprietario_nome
         FROM fluxo_etapas e
         LEFT JOIN grupos g ON e.proprietario_tipo = 'grupo' AND e.proprietario_id = g.id
         WHERE e.fluxo_id = $1
         ORDER BY e.ordem ASC, e.codigo ASC`,
        [f.id]
      );
      const edges = await query(
        `SELECT e.*, o.codigo AS origem_codigo, o.nome AS origem_nome, d.codigo AS destino_codigo, d.nome AS destino_nome
         FROM fluxo_edges e
         JOIN fluxo_etapas o ON o.id = e.etapa_origem_id
         LEFT JOIN fluxo_etapas d ON d.id = e.etapa_destino_id
         WHERE e.fluxo_id = $1
         ORDER BY e.ordem`,
        [f.id]
      );

      // Grupos oferecidos: os da unidade do fluxo; num fluxo compartilhado,
      // os de todas as unidades (com o nome da unidade para distinguir)
      let gruposUnidade;
      let unidadeNome;
      if (f.unidade_id != null) {
        gruposUnidade = await Grupo.buscarTodos({ unidade_id: f.unidade_id });
        const un = await Unidade.buscarPorId(f.unidade_id);
        unidadeNome = un ? un.nome : '';
      } else {
        const todos = await Grupo.buscarTodos(ehAdmin(req) ? {} : { unidades_permitidas: unidadesDoUsuario(req) });
        gruposUnidade = todos.map(g => ({ ...g, nome: `${g.nome} (${g.unidade_nome})` }));
        unidadeNome = 'Compartilhado entre unidades';
      }

      let fluxoGruposIds = [];
      try {
        const fluxoGruposResult = await query('SELECT grupo_id FROM fluxo_grupos WHERE fluxo_id = $1', [f.id]);
        fluxoGruposIds = (fluxoGruposResult.rows || []).map(r => r.grupo_id);
      } catch (_) { /* tabela fluxo_grupos pode não existir ainda */ }

      const templatesPdf = await query('SELECT id, nome, tipo_documento FROM templates_pdf WHERE ativo = true ORDER BY tipo_documento, nome');
      let anexosPorEtapa = {};
      if ((etapas.rows || []).length > 0) {
        try {
          const anexos = await query(
            'SELECT a.* FROM fluxo_etapa_anexos a INNER JOIN fluxo_etapas e ON e.id = a.etapa_id WHERE e.fluxo_id = $1 ORDER BY a.criado_em',
            [f.id]
          );
          (anexos.rows || []).forEach(a => {
            if (!anexosPorEtapa[a.etapa_id]) anexosPorEtapa[a.etapa_id] = [];
            anexosPorEtapa[a.etapa_id].push(a);
          });
        } catch (_) { /* tabela fluxo_etapa_anexos pode não existir */ }
      }

      // Diagnostico do desenho: aponta o que impediria o fluxo de rodar antes
      // que alguem descubra com um processo travado no meio do caminho.
      const [diagnostico, emAndamento] = await Promise.all([
        FluxoEngine.validarDesenho(f.id),
        processosEmAndamento(f.id)
      ]);
      const podeEditar = !(await carregarFluxo(req, f.id, { edicao: true })).erro
        && ['admin', 'gestor'].includes(req.user.perfil);

      res.render('fluxos/configurar', {
        title: 'Configurar Fluxo - DataFlow',
        user: req.user,
        diagnostico,
        fluxo: f,
        etapas: etapas.rows,
        edges: edges.rows,
        gruposUnidade: gruposUnidade || [],
        fluxoGruposIds: fluxoGruposIds,
        templatesPdf: (templatesPdf.rows || []),
        anexosPorEtapa: anexosPorEtapa,
        unidadeSelecionada: f.unidade_id,
        unidadeNome: unidadeNome || '',
        processosEmAndamento: emAndamento,
        podeEditarFluxo: podeEditar
      });
    } catch (error) {
      console.error('Erro ao carregar fluxo:', error);
      res.status(500).render('error', { title: 'Erro', message: 'Erro ao carregar fluxo' });
    }
  }

  static async edit(req, res) {
    try {
      const { fluxo, erro } = await carregarFluxo(req, req.params.id, { edicao: true });
      if (erro) return recusar(req, res, erro.status, erro.mensagem, '/fluxos');
      res.render('fluxos/form', {
        title: 'Editar Fluxo - DataFlow',
        user: req.user,
        fluxo,
        podeCompartilhar: false
      });
    } catch (error) {
      console.error('Erro ao abrir edição:', error);
      res.status(500).render('error', { title: 'Erro', message: 'Erro ao abrir edição' });
    }
  }

  static async update(req, res) {
    try {
      const { id } = req.params;
      const { erro } = await carregarFluxo(req, id, { edicao: true });
      if (erro) return recusar(req, res, erro.status, erro.mensagem, '/fluxos');
      const { nome, descricao, versao, criticidade_sla } = req.body;
      if (!nome || !String(nome).trim()) {
        req.flash('error', 'Nome do fluxo é obrigatório.');
        return res.redirect('/fluxos/' + id + '/editar');
      }
      const slug = slugify(nome);
      await query(
        `UPDATE fluxos SET nome = $1, slug = $2, descricao = $3, versao = $4, criticidade_sla = $5, atualizado_em = NOW()
         WHERE id = $6 AND ativo = true`,
        [
          String(nome).trim(),
          slug,
          descricao ? String(descricao).trim() : null,
          versao ? String(versao).trim() : '1.0',
          criticidade_sla ? String(criticidade_sla).trim() : null,
          id
        ]
      );
      auditLog('FLUXO_ATUALIZADO', req.user.id, { fluxo_id: id, ip: req.ip });
      req.flash('success', 'Fluxo atualizado.');
      res.redirect('/fluxos/' + id + '/configurar');
    } catch (error) {
      if (error.code === '23505') {
        req.flash('error', 'Já existe um fluxo com nome semelhante.');
        return res.redirect('/fluxos/' + req.params.id + '/editar');
      }
      console.error('Erro ao atualizar fluxo:', error);
      res.status(500).render('error', { title: 'Erro', message: 'Erro ao atualizar fluxo' });
    }
  }

  static async storeEtapa(req, res) {
    const destino = '/fluxos/' + req.params.id + '/configurar';
    try {
      const { fluxo, erro } = await carregarFluxo(req, req.params.id, { edicao: true });
      if (erro) return recusar(req, res, erro.status, erro.mensagem, '/fluxos');
      const fluxoId = fluxo.id;
      const { nome, codigo, ordem, eh_inicio, eh_fim, proprietario_id, tipo_acao, prazo_em_dias, exige_assinatura } = req.body;

      const pid = lerInt(proprietario_id);
      const erroGrupo = await conferirGrupoDoFluxo(fluxo, pid);
      if (erroGrupo) return recusar(req, res, 400, erroGrupo, destino);

      // "+ Próxima etapa" a partir de outra: já cria a ligação. Numa etapa
      // que decide, a ligação é do caminho escolhido (aprovado/reprovado).
      let origem = null;
      let condicaoOrigem = 'sempre';
      const origemId = lerInt(req.body.origem_id);
      if (origemId) {
        const o = await query('SELECT id, tipo_acao, pos_x, pos_y FROM fluxo_etapas WHERE id = $1 AND fluxo_id = $2', [origemId, fluxoId]);
        if (!o.rows[0]) return recusar(req, res, 400, 'Etapa de origem não encontrada.', destino);
        origem = o.rows[0];
        if (FluxoEngine.etapaDecide(origem)) {
          condicaoOrigem = FluxoEngine.normalizarCondicao(req.body.condicao_origem) === 'reprovado' ? 'reprovado' : 'aprovado';
        }
      }

      const tipo = FluxoEngine.normalizarTipoAcao(tipo_acao || 'formulario');
      const cod = (codigo && String(codigo).trim()) || slugify(nome || 'etapa');
      const docs = await buildDocumentosVinculados(req.body);
      const prazo = lerInt(prazo_em_dias);
      // Etapa do tipo assinatura sempre exige documento assinado
      const assinatura = lerBool(exige_assinatura) || tipo === 'assinatura_digital';
      const ef = lerBool(eh_fim);

      // Desmarcar a inicial anterior e inserir a nova precisam acontecer
      // juntos: se o INSERT falhar, o fluxo não pode ficar sem etapa inicial.
      const row = await transaction(async (c) => {
        const info = await c.query(
          'SELECT COUNT(*)::int AS total, COALESCE(MAX(ordem), 0) + 1 AS proxima FROM fluxo_etapas WHERE fluxo_id = $1',
          [fluxoId]
        );
        const totalEtapas = info.rows[0].total;
        // A primeira etapa do fluxo é sempre a inicial
        const ei = lerBool(eh_inicio) || totalEtapas === 0;
        if (ei) {
          await c.query('UPDATE fluxo_etapas SET eh_inicio = false WHERE fluxo_id = $1', [fluxoId]);
        }
        const ord = lerInt(ordem) != null ? lerInt(ordem) : info.rows[0].proxima;
        // Posição: a informada (IA), ao lado da etapa de origem, ou em grade
        let posX = lerInt(req.body.pos_x);
        let posY = lerInt(req.body.pos_y);
        if (posX == null || posY == null) {
          if (origem) {
            posX = (origem.pos_x || 0) + 360;
            posY = (origem.pos_y || 0) + (condicaoOrigem === 'reprovado' ? 190 : 0);
          } else {
            posX = 50 + (totalEtapas % 4) * 360;
            posY = 50 + Math.floor(totalEtapas / 4) * 190;
          }
        }
        const ins = await c.query(
          `INSERT INTO fluxo_etapas (fluxo_id, nome, codigo, ordem, eh_inicio, eh_fim, proprietario_tipo, proprietario_id, tipo_acao, documentos_vinculados, prazo_em_dias, exige_assinatura, pos_x, pos_y)
           VALUES ($1, $2, $3, $4, $5, $6, 'grupo', $7, $8, $9, $10, $11, $12, $13)
           RETURNING *`,
          [fluxoId, String(nome || 'Nova etapa').trim(), cod, ord, ei, ef, pid, tipo, JSON.stringify(docs), prazo, assinatura, posX, posY]
        );
        const nova = ins.rows[0];
        if (origem) {
          // Substitui o que a origem fazia nesse caminho (ex.: "encerrar")
          await c.query(
            'DELETE FROM fluxo_edges WHERE fluxo_id = $1 AND etapa_origem_id = $2 AND condicao_tipo = $3',
            [fluxoId, origem.id, condicaoOrigem]
          );
          await c.query(
            `INSERT INTO fluxo_edges (fluxo_id, etapa_origem_id, etapa_destino_id, label, condicao_tipo, ordem)
             VALUES ($1, $2, $3, $4, $5, (SELECT COALESCE(MAX(ordem), 0) + 1 FROM fluxo_edges WHERE fluxo_id = $1))`,
            [fluxoId, origem.id, nova.id, FluxoEngine.rotuloDaCondicao(condicaoOrigem), condicaoOrigem]
          );
          // A origem deixa de ser final: agora o processo segue para a nova
          await deixarDeSerFinal(c, fluxoId, origem, condicaoOrigem);
        }
        return nova;
      });

      auditLog('FLUXO_ETAPA_CRIADA', req.user.id, { fluxo_id: fluxoId, etapa_id: row.id, ip: req.ip });
      if (querJson(req)) return res.json({ success: true, etapa: row });
      req.flash('success', 'Etapa adicionada.');
      res.redirect(destino);
    } catch (error) {
      if (error.code === '23505') return recusar(req, res, 400, 'Código da etapa já existe neste fluxo.', destino);
      console.error('Erro ao criar etapa:', error);
      return recusar(req, res, 500, 'Erro ao criar etapa.', destino);
    }
  }

  static async reorderEtapas(req, res) {
    try {
      const { fluxo, erro } = await carregarFluxo(req, req.params.id, { edicao: true });
      if (erro) return res.status(erro.status).json({ success: false, message: erro.mensagem });
      const { ordens } = req.body;
      if (!Array.isArray(ordens)) return res.status(400).json({ success: false, message: 'Formato inválido' });
      // Tudo ou nada: uma reordenação pela metade embaralha a precedência
      await transaction(async (c) => {
        for (const item of ordens) {
          await c.query('UPDATE fluxo_etapas SET ordem = $1 WHERE id = $2 AND fluxo_id = $3',
            [lerInt(item.ordem), lerInt(item.id), fluxo.id]);
        }
      });
      res.json({ success: true });
    } catch (error) {
      console.error('Erro ao reordenar etapas:', error);
      res.status(500).json({ success: false, message: 'Erro ao reordenar etapas.' });
    }
  }

  static async updateEtapa(req, res) {
    const destino = '/fluxos/' + req.params.id + '/configurar';
    try {
      const { fluxo, erro } = await carregarFluxo(req, req.params.id, { edicao: true });
      if (erro) return recusar(req, res, erro.status, erro.mensagem, '/fluxos');
      const fluxoId = fluxo.id;
      const { etapaId } = req.params;
      const { nome, codigo, ordem, eh_inicio, eh_fim, proprietario_id, tipo_acao, prazo_em_dias, exige_assinatura, campos_requeridos } = req.body;
      const etapa = await query('SELECT id FROM fluxo_etapas WHERE id = $1 AND fluxo_id = $2', [etapaId, fluxoId]);
      if (etapa.rows.length === 0) return recusar(req, res, 404, 'Etapa não encontrada.', destino);

      const pid = lerInt(proprietario_id);
      const erroGrupo = await conferirGrupoDoFluxo(fluxo, pid);
      if (erroGrupo) return recusar(req, res, 400, erroGrupo, destino);

      const tipo = tipo_acao ? FluxoEngine.normalizarTipoAcao(tipo_acao) : null;
      const cod = (codigo && String(codigo).trim()) || null;
      const ord = lerInt(ordem);
      const ei = lerBool(eh_inicio);
      const ef = lerBool(eh_fim);
      const docs = await buildDocumentosVinculados(req.body);
      const prazo = lerInt(prazo_em_dias);
      const assinatura = lerBool(exige_assinatura) || tipo === 'assinatura_digital';
      const camposReq = campos_requeridos ? tryParseJSON(campos_requeridos) : null;

      // Próximos passos escolhidos no painel (substituem as saídas da etapa)
      let saidas = null;
      if (req.body.saidas !== undefined && req.body.saidas !== null && req.body.saidas !== '') {
        const tipoFinal = tipo || (await query('SELECT tipo_acao FROM fluxo_etapas WHERE id = $1', [etapaId])).rows[0].tipo_acao;
        saidas = await lerSaidas(req.body.saidas, { fluxoId, etapaId, decide: FluxoEngine.etapaDecide({ tipo_acao: tipoFinal }) });
        if (saidas.erro) return recusar(req, res, 400, saidas.erro, destino);
      }

      const atualizada = await transaction(async (c) => {
        if (ei) {
          await c.query('UPDATE fluxo_etapas SET eh_inicio = false WHERE fluxo_id = $1 AND id != $2', [fluxoId, etapaId]);
        }
        const up = await c.query(
          `UPDATE fluxo_etapas SET
            nome = COALESCE($1, nome),
            codigo = COALESCE($2, codigo),
            ordem = COALESCE($3, ordem),
            eh_inicio = $4,
            eh_fim = $5,
            proprietario_tipo = 'grupo',
            proprietario_id = $6,
            tipo_acao = COALESCE($7, tipo_acao),
            documentos_vinculados = COALESCE($8, documentos_vinculados),
            prazo_em_dias = $9,
            exige_assinatura = ($10 OR COALESCE($7, tipo_acao) = 'assinatura_digital'),
            campos_requeridos = COALESCE($11, campos_requeridos)
           WHERE id = $12 AND fluxo_id = $13
           RETURNING *`,
          [nome && String(nome).trim() ? String(nome).trim() : null, cod, ord, ei, saidas ? false : ef, pid, tipo, JSON.stringify(docs), prazo, assinatura, camposReq ? JSON.stringify(camposReq) : null, etapaId, fluxoId]
        );
        // Com os próximos passos definidos no painel, "encerrar" é uma saída
        // (não mais a marca de etapa final)
        if (saidas) await gravarSaidas(c, fluxoId, etapaId, saidas.transicoes);
        return up.rows[0];
      });

      auditLog('FLUXO_ETAPA_ATUALIZADA', req.user.id, { fluxo_id: fluxoId, etapa_id: etapaId, ip: req.ip });
      if (querJson(req)) return res.json({ success: true, etapa: atualizada });
      req.flash('success', 'Etapa atualizada.');
      res.redirect(destino);
    } catch (error) {
      if (error.code === '23505') return recusar(req, res, 400, 'Código da etapa já existe neste fluxo.', destino);
      console.error('Erro ao atualizar etapa:', error);
      return recusar(req, res, 500, 'Erro ao atualizar etapa.', destino);
    }
  }

  // Excluir etapa de fluxo em uso apagava (em cascata) as transições da etapa
  // anterior, e o motor tratava "sem saída" como fim: processos eram aprovados
  // sozinhos. Agora a exclusão é recusada enquanto houver processo dependendo
  // da etapa, ou histórico de execução apontando para ela.
  static async destroyEtapa(req, res) {
    const destino = '/fluxos/' + req.params.id + '/configurar';
    try {
      const { fluxo, erro } = await carregarFluxo(req, req.params.id, { edicao: true });
      if (erro) return recusar(req, res, erro.status, erro.mensagem, '/fluxos');
      const { etapaId } = req.params;
      const etapa = await query('SELECT id, nome FROM fluxo_etapas WHERE id = $1 AND fluxo_id = $2', [etapaId, fluxo.id]);
      if (etapa.rows.length === 0) return recusar(req, res, 404, 'Etapa não encontrada.', destino);

      const uso = await query(
        `SELECT
           (SELECT COUNT(*)::int FROM processos
             WHERE etapa_atual_id = $1 AND ativo = true)                         AS atuais,
           (SELECT COUNT(*)::int FROM processo_etapas
             WHERE etapa_id = $1 AND status = 'pendente')                        AS pendentes,
           (SELECT COUNT(*)::int FROM processo_etapas WHERE etapa_id = $1)        AS historico,
           (SELECT COUNT(*)::int FROM processos WHERE etapa_atual_id = $1)        AS referencias`,
        [etapaId]
      );
      const u = uso.rows[0];
      if (u.atuais > 0 || u.pendentes > 0) {
        const n = Math.max(u.atuais, u.pendentes);
        return recusar(req, res, 409,
          `Não é possível excluir a etapa "${etapa.rows[0].nome}": ${n} processo(s) estão nela agora. ` +
          'Conclua ou mova esses processos antes de alterar o desenho.', destino);
      }
      if (u.historico > 0 || u.referencias > 0) {
        return recusar(req, res, 409,
          `Não é possível excluir a etapa "${etapa.rows[0].nome}": ela já tem histórico de execução em processos. ` +
          'Para mudar o percurso, ajuste as transições ou crie uma nova versão do fluxo.', destino);
      }

      await query('DELETE FROM fluxo_etapas WHERE id = $1 AND fluxo_id = $2', [etapaId, fluxo.id]);
      auditLog('FLUXO_ETAPA_EXCLUIDA', req.user.id, { fluxo_id: fluxo.id, etapa_id: etapaId, ip: req.ip });
      if (querJson(req)) return res.json({ success: true });
      req.flash('success', 'Etapa removida.');
      res.redirect(destino);
    } catch (error) {
      console.error('Erro ao excluir etapa:', error);
      return recusar(req, res, 500, 'Erro ao excluir etapa.', destino);
    }
  }

  static async updateEtapaArea(req, res) {
    try {
      const { fluxo, erro } = await carregarFluxo(req, req.params.id, { edicao: true });
      if (erro) return res.status(erro.status).json({ success: false, message: erro.mensagem });
      const { etapaId } = req.params;
      const etapa = await query('SELECT id FROM fluxo_etapas WHERE id = $1 AND fluxo_id = $2', [etapaId, fluxo.id]);
      if (etapa.rows.length === 0) return res.status(404).json({ success: false, message: 'Etapa não encontrada.' });
      const pid = lerInt(req.body.proprietario_id);
      const erroGrupo = await conferirGrupoDoFluxo(fluxo, pid);
      if (erroGrupo) return res.status(400).json({ success: false, message: erroGrupo });
      await query(
        `UPDATE fluxo_etapas SET proprietario_tipo = 'grupo', proprietario_id = $1 WHERE id = $2 AND fluxo_id = $3`,
        [pid, etapaId, fluxo.id]
      );
      return res.json({ success: true });
    } catch (error) {
      console.error('Erro ao atualizar área da etapa:', error);
      return res.status(500).json({ success: false, message: 'Erro ao atualizar a área da etapa.' });
    }
  }

  static async updateEtapaPosicao(req, res) {
    try {
      const { fluxo, erro } = await carregarFluxo(req, req.params.id, { edicao: true });
      if (erro) return res.status(erro.status).json({ success: false, message: erro.mensagem });
      const { etapaId } = req.params;
      const { pos_x, pos_y } = req.body;
      const r = await query(
        `UPDATE fluxo_etapas SET pos_x = $1, pos_y = $2 WHERE id = $3 AND fluxo_id = $4`,
        [lerInt(pos_x), lerInt(pos_y), etapaId, fluxo.id]
      );
      if (r.rowCount === 0) return res.status(404).json({ success: false, message: 'Etapa não encontrada.' });
      return res.json({ success: true });
    } catch (error) {
      console.error('Erro ao atualizar posição da etapa:', error);
      return res.status(500).json({ success: false, message: 'Erro ao salvar a posição.' });
    }
  }

  // "Organizar": grava as posições de várias etapas de uma vez
  static async salvarPosicoes(req, res) {
    try {
      const { fluxo, erro } = await carregarFluxo(req, req.params.id, { edicao: true });
      if (erro) return res.status(erro.status).json({ success: false, message: erro.mensagem });
      const lista = Array.isArray(req.body.posicoes) ? req.body.posicoes.slice(0, 500) : null;
      if (!lista) return res.status(400).json({ success: false, message: 'Formato inválido.' });
      await transaction(async (c) => {
        for (const p of lista) {
          const x = lerInt(p.x), y = lerInt(p.y), id = lerInt(p.id);
          if (id == null || x == null || y == null) continue;
          await c.query('UPDATE fluxo_etapas SET pos_x = $1, pos_y = $2 WHERE id = $3 AND fluxo_id = $4',
            [Math.max(0, x), Math.max(0, y), id, fluxo.id]);
        }
      });
      return res.json({ success: true });
    } catch (error) {
      console.error('Erro ao organizar etapas:', error);
      return res.status(500).json({ success: false, message: 'Erro ao salvar as posições.' });
    }
  }

  // Transição entre etapas. A condição (condicao_tipo) é o que o motor usa
  // para escolher o caminho: "Se aprovado", "Se reprovado" ou "Sempre". Antes
  // só o rótulo era gravado e a condição ficava em 'sempre' — reprovar seguia
  // o caminho de aprovar.
  static async storeEdge(req, res) {
    try {
      const { fluxo, erro } = await carregarFluxo(req, req.params.id, { edicao: true });
      if (erro) return res.status(erro.status).json({ success: false, message: erro.mensagem });
      const fluxoId = fluxo.id;
      const { etapa_origem_id, etapa_destino_id, label, condicao_tipo } = req.body;
      const origemId = lerInt(etapa_origem_id);
      const destinoId = lerInt(etapa_destino_id);
      if (!origemId || !destinoId) return res.status(400).json({ success: false, message: 'Origem e destino são obrigatórios.' });
      if (origemId === destinoId) return res.status(400).json({ success: false, message: 'A transição precisa ligar duas etapas diferentes.' });

      // Condição explícita tem prioridade; sem ela, deriva do rótulo (fluxos
      // gerados pela IA mandam "Sim"/"Não"/"sempre")
      const explicita = condicao_tipo != null && condicao_tipo !== '';
      let condicao = explicita
        ? FluxoEngine.normalizarCondicao(condicao_tipo)
        : (FluxoEngine.normalizarCondicao(label) || 'sempre');
      if (!condicao || !FluxoEngine.CONDICOES.includes(condicao)) {
        return res.status(400).json({ success: false, message: 'Condição inválida. Use "Se aprovado", "Se reprovado" ou "Sempre".' });
      }

      const check = await query('SELECT id, tipo_acao FROM fluxo_etapas WHERE id IN ($1, $2) AND fluxo_id = $3', [origemId, destinoId, fluxoId]);
      if (check.rows.length !== 2) return res.status(400).json({ success: false, message: 'Etapas devem pertencer ao fluxo.' });
      const origem = check.rows.find(r => r.id === origemId);
      // Condição deduzida do rótulo numa etapa que não decide vira "Sempre"
      if (!explicita && condicao !== 'sempre' && !FluxoEngine.etapaDecide(origem)) condicao = 'sempre';
      if (condicao !== 'sempre' && !FluxoEngine.etapaDecide(origem)) {
        return res.status(400).json({
          success: false,
          message: 'Só etapas de aprovação ou parecer têm "Se aprovado"/"Se reprovado". Para as demais, use "Sempre".'
        });
      }

      const rotulo = label && String(label).trim() && FluxoEngine.normalizarCondicao(label) !== condicao
        ? String(label).trim().slice(0, 120)
        : FluxoEngine.rotuloDaCondicao(condicao);

      // Ligar de novo o mesmo caminho troca o destino (em vez de criar uma
      // segunda saída ambígua), e a origem deixa de ser etapa final
      const result = await transaction(async (c) => {
        await c.query(
          'DELETE FROM fluxo_edges WHERE fluxo_id = $1 AND etapa_origem_id = $2 AND condicao_tipo = $3',
          [fluxoId, origemId, condicao]
        );
        await deixarDeSerFinal(c, fluxoId, origem, condicao);
        return c.query(
          `INSERT INTO fluxo_edges (fluxo_id, etapa_origem_id, etapa_destino_id, label, condicao_tipo, ordem)
           VALUES ($1, $2, $3, $4, $5, (SELECT COALESCE(MAX(ordem), 0) + 1 FROM fluxo_edges WHERE fluxo_id = $1))
           RETURNING *`,
          [fluxoId, origemId, destinoId, rotulo, condicao]
        );
      });
      auditLog('FLUXO_TRANSICAO_CRIADA', req.user.id, { fluxo_id: fluxoId, edge_id: result.rows[0].id, condicao, ip: req.ip });
      return res.json({ success: true, edge: result.rows[0] });
    } catch (error) {
      console.error('Erro ao criar transição:', error);
      return res.status(500).json({ success: false, message: 'Erro ao criar a transição.' });
    }
  }

  static async destroyEdge(req, res) {
    try {
      const { fluxo, erro } = await carregarFluxo(req, req.params.id, { edicao: true });
      if (erro) return res.status(erro.status).json({ success: false, message: erro.mensagem });
      const result = await query('DELETE FROM fluxo_edges WHERE id = $1 AND fluxo_id = $2 RETURNING id', [req.params.edgeId, fluxo.id]);
      if (result.rowCount === 0) return res.status(404).json({ success: false, message: 'Transição não encontrada.' });
      auditLog('FLUXO_TRANSICAO_EXCLUIDA', req.user.id, { fluxo_id: fluxo.id, edge_id: req.params.edgeId, ip: req.ip });
      return res.json({ success: true });
    } catch (error) {
      console.error('Erro ao excluir transição:', error);
      return res.status(500).json({ success: false, message: 'Erro ao excluir a transição.' });
    }
  }

  static async updateGrupos(req, res) {
    const destino = '/fluxos/' + req.params.id + '/configurar';
    try {
      const { fluxo, erro } = await carregarFluxo(req, req.params.id, { edicao: true });
      if (erro) return recusar(req, res, erro.status, erro.mensagem, '/fluxos');
      const raw = req.body.grupo_ids;
      const grupoIds = Array.isArray(raw) ? raw : (raw != null && raw !== '' ? [].concat(raw) : []);
      const ids = grupoIds.map(g => parseInt(g, 10)).filter(n => !isNaN(n) && n > 0);
      // Substituição atômica: sem transação, uma falha no meio deixava o fluxo
      // sem grupo nenhum
      await transaction(async (c) => {
        await c.query('DELETE FROM fluxo_grupos WHERE fluxo_id = $1', [fluxo.id]);
        if (ids.length > 0) {
          await c.query(
            `INSERT INTO fluxo_grupos (fluxo_id, grupo_id)
             SELECT $1, g.id FROM grupos g
             WHERE g.id = ANY($2::int[]) AND ($3::int IS NULL OR g.unidade_id = $3)
             ON CONFLICT DO NOTHING`,
            [fluxo.id, ids, fluxo.unidade_id]
          );
        }
      });
      if (querJson(req)) return res.json({ success: true, message: 'Grupos atualizados.' });
      req.flash('success', 'Grupos do processo atualizados.');
      res.redirect(destino);
    } catch (error) {
      console.error('Erro ao atualizar grupos do fluxo:', error);
      return recusar(req, res, 500, 'Erro ao atualizar grupos.', destino);
    }
  }

  static async uploadAnexo(req, res) {
    try {
      const { fluxo, erro } = await carregarFluxo(req, req.params.id, { edicao: true });
      if (erro) return res.status(erro.status).json({ success: false, message: erro.mensagem });
      const { etapaId } = req.params;
      if (!req.file || !req.file.filename) {
        return res.status(400).json({ success: false, message: 'Nenhum arquivo enviado.' });
      }
      const etapa = await query('SELECT id FROM fluxo_etapas WHERE id = $1 AND fluxo_id = $2', [etapaId, fluxo.id]);
      if (etapa.rows.length === 0) return res.status(404).json({ success: false, message: 'Etapa não encontrada.' });
      const nomeOriginal = req.file.originalname || req.file.filename;
      const result = await query(
        'INSERT INTO fluxo_etapa_anexos (etapa_id, nome_arquivo, nome_original, tamanho, tipo_mime) VALUES ($1, $2, $3, $4, $5) RETURNING *',
        [etapaId, req.file.filename, nomeOriginal, req.file.size || 0, req.file.mimetype || null]
      );
      return res.json({ success: true, anexo: result.rows[0] });
    } catch (error) {
      console.error('Erro ao fazer upload de anexo:', error);
      return res.status(500).json({ success: false, message: 'Erro ao anexar arquivo.' });
    }
  }

  static async deleteAnexo(req, res) {
    try {
      const { fluxo, erro } = await carregarFluxo(req, req.params.id, { edicao: true });
      if (erro) return res.status(erro.status).json({ success: false, message: erro.mensagem });
      const { etapaId, anexoId } = req.params;
      const anexo = await query(
        'SELECT a.* FROM fluxo_etapa_anexos a INNER JOIN fluxo_etapas e ON e.id = a.etapa_id WHERE a.id = $1 AND a.etapa_id = $2 AND e.fluxo_id = $3',
        [anexoId, etapaId, fluxo.id]
      );
      if (anexo.rows.length === 0) return res.status(404).json({ success: false, message: 'Anexo não encontrado.' });
      const nomeArquivo = path.basename(anexo.rows[0].nome_arquivo);
      const filePath = path.join(fluxoEtapasUploadDir, nomeArquivo);
      if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
      await query('DELETE FROM fluxo_etapa_anexos WHERE id = $1', [anexoId]);
      return res.json({ success: true });
    } catch (error) {
      console.error('Erro ao excluir anexo:', error);
      return res.status(500).json({ success: false, message: 'Erro ao excluir anexo.' });
    }
  }

  static async downloadAnexo(req, res) {
    try {
      const { fluxo, erro } = await carregarFluxo(req, req.params.id);
      if (erro) return res.status(404).send('Anexo não encontrado.');
      const { etapaId, anexoId } = req.params;
      const anexo = await query(
        'SELECT a.* FROM fluxo_etapa_anexos a INNER JOIN fluxo_etapas e ON e.id = a.etapa_id WHERE a.id = $1 AND a.etapa_id = $2 AND e.fluxo_id = $3',
        [anexoId, etapaId, fluxo.id]
      );
      if (anexo.rows.length === 0) return res.status(404).send('Anexo não encontrado.');
      const filePath = path.join(fluxoEtapasUploadDir, path.basename(anexo.rows[0].nome_arquivo));
      if (!fs.existsSync(filePath)) return res.status(404).send('Arquivo não encontrado.');
      res.download(filePath, anexo.rows[0].nome_original);
    } catch (error) {
      console.error('Erro ao baixar anexo:', error);
      res.status(500).send('Erro ao baixar arquivo.');
    }
  }

  static async aiSuggest(req, res) {
    try {
      const { descricao, grupos } = req.body;
      if (!descricao || !String(descricao).trim()) {
        return res.status(400).json({ success: false, message: 'Descrição do processo é obrigatória.' });
      }

      const hasAnthropic = !!process.env.ANTHROPIC_API_KEY;
      const hasGemini    = !!process.env.GEMINI_API_KEY;

      if (!hasAnthropic && !hasGemini) {
        return res.status(503).json({ success: false, message: 'Nenhuma chave de IA configurada. Adicione GEMINI_API_KEY (gratuito) ou ANTHROPIC_API_KEY no arquivo .env e reinicie o servidor.' });
      }

      const gruposStr = Array.isArray(grupos) && grupos.length > 0
        ? grupos.map(g => `- "${g.nome}" (id: ${g.id})`).join('\n')
        : '(nenhum grupo disponível)';

      const prompt = `Você é um especialista em mapeamento de processos e BPM (Business Process Management).
Analise a descrição do processo abaixo e gere uma estrutura de fluxo de trabalho no formato JSON.

Tipos de etapa disponíveis:
- "questionario": formulário que um usuário preenche com dados/informações
- "aprovacao": etapa de aprovação/reprovação por um responsável
- "parecer": emissão de parecer técnico por especialista
- "assinatura_digital": etapa que requer assinatura digital de documento

Regras:
1. UMA etapa com "eh_inicio": true (a primeira) e UMA com "eh_fim": true (a última)
2. Use "label": "sempre" para fluxo linear, "Sim"/"Não" para ramificações de aprovação
3. Sugira o grupo mais adequado usando os IDs dos grupos disponíveis
4. 3 a 8 etapas para a maioria dos processos

Grupos disponíveis:
${gruposStr}

Processo: ${String(descricao).trim()}

Retorne APENAS JSON válido neste formato (sem texto extra, sem markdown):
{"titulo_sugerido":"...","descricao_sugerida":"...","etapas":[{"ordem":1,"nome":"...","tipo_acao":"questionario","eh_inicio":true,"eh_fim":false,"grupo_id_sugerido":null,"prazo_em_dias":null}],"edges":[{"origem_ordem":1,"destino_ordem":2,"label":"sempre"}]}`;

      let raw = '';

      if (hasAnthropic) {
        const Anthropic = require('@anthropic-ai/sdk');
        const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
        const message = await client.messages.create({
          model: 'claude-haiku-4-5-20251001',
          max_tokens: 2048,
          messages: [{ role: 'user', content: prompt }]
        });
        raw = message.content[0].text.trim();
      } else {
        const { GoogleGenerativeAI } = require('@google/generative-ai');
        const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY);
        const model = genAI.getGenerativeModel({ model: 'gemini-2.5-flash' });
        const result = await model.generateContent(prompt);
        raw = result.response.text().trim();
      }

      const jsonMatch = raw.match(/```(?:json)?\s*([\s\S]*?)```/) || raw.match(/(\{[\s\S]*\})/);
      if (!jsonMatch) {
        return res.status(500).json({ success: false, message: 'A IA não retornou JSON válido. Tente reformular a descrição.' });
      }
      const suggestion = JSON.parse(jsonMatch[1]);
      return res.json({ success: true, suggestion });
    } catch (error) {
      console.error('Erro no AI suggest:', error);
      const body = error.error || {};
      const msg = (error.status === 401 || (error.message||'').includes('API key'))
                    ? 'Chave de API inválida. Verifique o .env e reinicie o servidor.'
                  : error.status === 429
                    ? 'Limite de requisições atingido. Aguarde um momento e tente novamente.'
                  : (error.status === 400 && String(body.message||'').includes('credit'))
                    ? 'Saldo insuficiente na Anthropic API. Use GEMINI_API_KEY (gratuito) ou adicione créditos em console.anthropic.com.'
                  : error.message || 'Erro ao chamar a IA.';
      return res.status(500).json({ success: false, message: msg });
    }
  }
}

FluxoController.uploadAnexoMulter = uploadAnexoMulter;
module.exports = FluxoController;
