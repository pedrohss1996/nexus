// Assinatura digital — núcleo: documentos, campos, assinaturas e versões.
//
// Ciclo de vida:
//   upload/modelo → rascunho → (salvar campos) → pendente → (cada assinatura:
//   regera do original + carimbos + selo) → finalizado | pronto_para_selar
//   inativar (criador/admin, com observação) → inativado; excluir (admin) → cancelado
//
// Regras centrais:
//   - campos só podem ser redefinidos enquanto nenhum foi assinado (409);
//   - assinatura por update condicional (status pendente/discordou) contra corrida;
//   - a cada assinatura o PDF é regerado a partir do ORIGINAL e persistido; o
//     SHA-256 de cada versão entra em assin_hash_pdf. Download serve o arquivo
//     gravado — nunca regera (o hash mudaria e a verificação por arquivo quebraria).

const fs = require('fs');
const path = require('path');
const bcrypt = require('bcryptjs');
const { query, transaction } = require('../../config/database');
const C = require('./cripto');
const { normalizarCampo, campoPadrao } = require('./geometria');
const { carimbarPdf, lerPdf } = require('./carimbo');
const { localizarIp } = require('./geo');
const { selarPdf } = require('./selo');

const RAIZ = path.join(__dirname, '..', '..');
const PASTA = path.join(RAIZ, 'uploads', 'assinaturas');
const PASTA_CERTS = path.join(RAIZ, 'uploads', 'certs');

const STATUS_DESCRICAO = {
  rascunho: 'Rascunho',
  pendente: 'Aguardando assinaturas',
  finalizado: 'Finalizado e selado',
  pronto_para_selar: 'Assinado (aguardando selo institucional)',
  inativado: 'Inativado',
  cancelado: 'Cancelado',
};
const CONCLUIDOS = ['finalizado', 'pronto_para_selar'];

class ErroAssinatura extends Error {
  constructor(status, mensagem, extra) {
    super(mensagem);
    this.status = status;
    if (extra) Object.assign(this, extra);
  }
}

// ── Arquivos ────────────────────────────────────────────────────────────────
function caminhoAbsoluto(relativo, base = PASTA) {
  const abs = path.resolve(base, String(relativo || ''));
  if (!abs.startsWith(base + path.sep)) throw new Error('Caminho inválido.');
  return abs;
}

async function gravarArquivo(relativo, bytes, base = PASTA) {
  const abs = caminhoAbsoluto(relativo, base);
  await fs.promises.mkdir(path.dirname(abs), { recursive: true });
  const tmp = `${abs}.${process.pid}.${Date.now()}.tmp`;
  await fs.promises.writeFile(tmp, bytes);
  await fs.promises.rename(tmp, abs); // troca atômica: quem baixa nunca vê arquivo pela metade
}

const lerArquivo = (relativo, base = PASTA) => fs.promises.readFile(caminhoAbsoluto(relativo, base));

// ── URL pública ─────────────────────────────────────────────────────────────
// APP_URL fixa a base impressa nos carimbos (recomendado em produção). Sem ela,
// usa o endereço da requisição, ou o domínio público do Railway.
function baseUrl(req) {
  const fixa = String(process.env.APP_URL || process.env.FRONTEND_URL || '').split(',')[0].trim().replace(/\/+$/, '');
  if (fixa) return fixa;
  if (req && req.get) return `${req.protocol}://${req.get('host')}`;
  if (process.env.RAILWAY_PUBLIC_DOMAIN) return `https://${process.env.RAILWAY_PUBLIC_DOMAIN}`;
  return `http://localhost:${process.env.PORT || 3000}`;
}

const urlVerificacao = (base, codigo) => `${base}/verificar-assinatura/${codigo}`;
const linkExterno = (base, token) => `${base}/assinar/${token}`;
const linkAberto = (base, token) => `${base}/assinar-aberto/${token}`;

// ── Leitura ─────────────────────────────────────────────────────────────────
const SELECT_CAMPOS = `
  SELECT c.*,
         coalesce(c.rotulo, u.nome, g.nome, e.nome) AS assinante_nome,
         u.nome AS usuario_nome, g.nome AS grupo_nome, e.nome AS externo_nome
    FROM assin_campo c
    LEFT JOIN usuarios u ON u.id = c.usuario_id
    LEFT JOIN grupos g ON g.id = c.grupo_id
    LEFT JOIN assin_externo e ON e.id = c.externo_id`;

async function obter(pdfId, db = { query }) {
  const id = parseInt(pdfId, 10);
  if (!Number.isInteger(id)) return null;
  const r = await db.query(
    `SELECT p.*, un.nome AS unidade_nome, pr.numero_processo
       FROM assin_pdf p
       LEFT JOIN unidades un ON un.id = p.unidade_id
       LEFT JOIN processos pr ON pr.id = p.processo_id
      WHERE p.id = $1`, [id]);
  if (!r.rows[0]) return null;
  const campos = await db.query(`${SELECT_CAMPOS} WHERE c.pdf_id = $1 ORDER BY c.pagina, c.norm_y, c.norm_x, c.id`, [id]);
  return { ...r.rows[0], campos: campos.rows };
}

async function gruposDoUsuario(usuarioId, db = { query }) {
  const r = await db.query('SELECT grupo_id FROM usuarios_grupos WHERE usuario_id = $1', [usuarioId]);
  return r.rows.map(x => Number(x.grupo_id));
}

function podeAssinarCampo(campo, usuarioId, grupos) {
  if (campo.status === 'assinado') return false;
  if (campo.tipo === 'usuario') return Number(campo.usuario_id) === Number(usuarioId);
  if (campo.tipo === 'grupo') return grupos.includes(Number(campo.grupo_id));
  return false;
}

// Quem pode ver o documento: admin, unidade do documento, criador ou assinante
async function podeVer(pdf, req) {
  const u = req.user;
  if (!pdf || !u) return false;
  if (u.perfil === 'admin' || Number(pdf.criado_por) === Number(u.id)) return true;
  if (pdf.unidade_id && (req.unidadesPermitidas || []).map(Number).includes(Number(pdf.unidade_id))) return true;
  const grupos = await gruposDoUsuario(u.id);
  return (pdf.campos || []).some(c => (c.tipo === 'usuario' && Number(c.usuario_id) === Number(u.id))
    || (c.tipo === 'grupo' && grupos.includes(Number(c.grupo_id))));
}

// Quem pode editar campos, gerar links e inativar: criador, admin, ou gestor da unidade
function podeGerenciar(pdf, req) {
  const u = req.user;
  if (!pdf || !u) return false;
  if (u.perfil === 'admin' || Number(pdf.criado_por) === Number(u.id)) return true;
  return u.perfil === 'gestor' && pdf.unidade_id
    && (req.unidadesPermitidas || []).map(Number).includes(Number(pdf.unidade_id));
}

// ── Criação ─────────────────────────────────────────────────────────────────
async function inserirPdf(c, d) {
  const r = await c.query(
    `INSERT INTO assin_pdf
       (titulo, arquivo_original, paginas, status, unidade_id, processo_id, origem, origem_id,
        criado_por, criado_por_nome, template_id, template_nome, dados_variaveis, legado_documento_id, legado_token)
     VALUES ($1, '', $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
     RETURNING id`,
    [String(d.titulo || 'Documento').slice(0, 300), d.paginas, d.status || 'rascunho', d.unidadeId || null,
      d.processoId || null, d.origem || null, d.origemId || null, d.usuario ? d.usuario.id : null,
      d.usuario ? String(d.usuario.nome || '').slice(0, 200) : '', d.templateId || null, d.templateNome || null,
      d.dadosVariaveis ? JSON.stringify(d.dadosVariaveis) : null, d.legadoDocumentoId || null, d.legadoToken || null]
  );
  const id = r.rows[0].id;
  const rel = `${id}/original.pdf`;
  await gravarArquivo(rel, d.bytes);
  await c.query('UPDATE assin_pdf SET arquivo_original = $1 WHERE id = $2', [rel, id]);
  return id;
}

async function criarDeUpload({ bytes, titulo, usuario, unidadeId, processoId = null }) {
  const lido = await lerPdf(bytes);
  const { paginas } = lido;
  bytes = lido.bytes;
  const id = await transaction(c => inserirPdf(c, { bytes, titulo, paginas, usuario, unidadeId, processoId }));
  return { id, paginas };
}

// Insere um campo já validado; devolve a linha
async function inserirCampo(c, pdfId, campo) {
  const r = await c.query(
    `INSERT INTO assin_campo
       (pdf_id, pagina, norm_x, norm_y, norm_w, norm_h, tipo, usuario_id, grupo_id, externo_id, rotulo, token_aberto,
        status, observacao, assinado_por_id, assinado_por_nome, assinado_por_cargo, assinado_por_cpf, ip, user_agent,
        data_hora, codigo_verificacao, legado_assinatura_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12, coalesce($13,'pendente'),$14,$15,$16,$17,$18,$19,$20,$21,$22,$23)
     RETURNING *`,
    [pdfId, campo.pagina, campo.normX, campo.normY, campo.normW, campo.normH, campo.tipo,
      campo.usuarioId || null, campo.grupoId || null, campo.externoId || null,
      campo.rotulo ? String(campo.rotulo).slice(0, 200) : null,
      campo.tipo === 'aberto' ? (campo.tokenAberto || C.tokenAberto()) : null,
      campo.status || null, campo.observacao || null, campo.assinadoPorId || null, campo.assinadoPorNome || null,
      campo.assinadoPorCargo || null, campo.assinadoPorCpf || null, campo.ip || null, campo.userAgent || null,
      campo.dataHora || null, campo.codigoVerificacao || null, campo.legadoAssinaturaId || null]
  );
  return r.rows[0];
}

// Resolve um marcador do modelo para quem assina. Devolve { tipo, ..., rotulo } ou { erro }.
async function resolverMarcador(m, variaveis, db = { query }) {
  if (m.tipo === 'aberto') return { tipo: 'aberto', rotulo: 'Externo (em aberto)' };
  if (m.tipo === 'grupo') {
    const r = m.grupoId
      ? await db.query('SELECT id, nome FROM grupos WHERE id = $1', [m.grupoId])
      : await db.query('SELECT id, nome FROM grupos WHERE lower(nome) = lower($1) ORDER BY id LIMIT 1', [m.nome]);
    return r.rows[0] ? { tipo: 'grupo', grupoId: r.rows[0].id, rotulo: `Grupo: ${r.rows[0].nome}` }
      : { erro: `grupo "${m.nome || m.grupoId}"` };
  }
  if (m.tipo === 'usuario') {
    const r = m.usuarioId
      ? await db.query('SELECT id, nome FROM usuarios WHERE id = $1 AND ativo = true', [m.usuarioId])
      : await db.query('SELECT id, nome FROM usuarios WHERE lower(nome) = lower($1) AND ativo = true ORDER BY id LIMIT 1', [m.nome]);
    return r.rows[0] ? { tipo: 'usuario', usuarioId: r.rows[0].id, rotulo: r.rows[0].nome }
      : { erro: `usuário "${m.nome || m.usuarioId}"` };
  }
  if (m.tipo === 'externo') {
    const nome = m.variavel ? String((variaveis || {})[m.variavel] || '').trim() : m.nome;
    if (!nome) return { erro: `externo da variável "${m.variavel}" (não preenchida)` };
    const r = await db.query('SELECT id, nome FROM assin_externo WHERE lower(nome) = lower($1) AND ativo ORDER BY id LIMIT 1', [nome]);
    return r.rows[0] ? { tipo: 'externo', externoId: r.rows[0].id, rotulo: r.rows[0].nome }
      : { erro: `externo "${nome}" (cadastre em Assinatura digital › Externos)` };
  }
  return { erro: 'marcador desconhecido' };
}

/**
 * Gera o PDF do modelo e cria um campo por marcador.
 * Sem externos o documento já vai para "pendente" (assinantes avisados);
 * com externos fica em "rascunho" para salvar no editor e ver as senhas.
 */
async function criarDeModelo({ template, variaveis, titulo, usuario, unidadeId, processoId = null, origem = null, origemId = null, base }) {
  const { marcadoresDoModelo, gerarPdfDoModelo } = require('./modelo');
  const marcadores = marcadoresDoModelo(template.conteudo_html || '', variaveis);
  const resolvidos = [];
  for (const m of marcadores) resolvidos.push(await resolverMarcador(m, variaveis));
  const faltando = resolvidos.filter(r => r.erro).map(r => r.erro);
  if (faltando.length) {
    throw new ErroAssinatura(422, `Não encontrei quem deve assinar: ${[...new Set(faltando)].join('; ')}.`);
  }
  const { pdf, paginas, caixas } = await gerarPdfDoModelo(template.conteudo_html || '', variaveis, resolvidos.map(r => r.rotulo));
  const temExterno = resolvidos.some(r => r.tipo === 'externo');
  const status = resolvidos.length && !temExterno ? 'pendente' : 'rascunho';

  const id = await transaction(async (c) => {
    const pdfId = await inserirPdf(c, {
      bytes: pdf, titulo: titulo || template.nome, paginas, status, usuario, unidadeId, processoId, origem, origemId,
      templateId: template.id, templateNome: template.nome, dadosVariaveis: variaveis,
    });
    for (let i = 0; i < resolvidos.length; i++) {
      const pos = normalizarCampo(caixas[i] || { ...campoPadrao(paginas), normY: Math.min(0.85, 0.1 + i * 0.12) }, paginas);
      await inserirCampo(c, pdfId, { ...pos, ...resolvidos[i] });
    }
    return pdfId;
  });
  if (status === 'pendente') {
    await gerarVersao(id, { base, motivo: 'Documento criado' }).catch(e => console.error('Assinatura: versão inicial falhou:', e.message));
    avisarAssinantes(id, null).catch(e => console.error('Assinatura: aviso falhou:', e.message));
  }
  return { id, status, paginas, campos: resolvidos.length };
}

// ── Campos ──────────────────────────────────────────────────────────────────
const TIPOS_CAMPO = ['usuario', 'grupo', 'externo', 'aberto'];

/**
 * Substitui todos os campos e põe o documento em "pendente".
 * @returns {{ externos: [{externoId, nome, link, senha|null}], abertos: [{campoId, link}] }}
 */
async function salvarCampos(pdfId, camposBrutos, { base } = {}) {
  const lista = Array.isArray(camposBrutos) ? camposBrutos : [];
  if (lista.length > 200) throw new ErroAssinatura(400, 'Campos demais.');

  const r = await transaction(async (c) => {
    const pdf = (await c.query('SELECT * FROM assin_pdf WHERE id = $1 FOR UPDATE', [pdfId])).rows[0];
    if (!pdf) throw new ErroAssinatura(404, 'Documento não encontrado.');
    if (!['rascunho', 'pendente'].includes(pdf.status)) {
      throw new ErroAssinatura(409, `Documento ${STATUS_DESCRICAO[pdf.status].toLowerCase()}: os campos não podem mais ser alterados.`);
    }
    const antigos = (await c.query('SELECT * FROM assin_campo WHERE pdf_id = $1', [pdfId])).rows;
    if (antigos.some(x => x.status === 'assinado')) {
      throw new ErroAssinatura(409, 'Já há campo assinado: os campos não podem mais ser redefinidos.');
    }

    // Valida tudo antes de apagar
    const novos = [];
    for (const bruto of lista) {
      const pos = normalizarCampo(bruto, pdf.paginas);
      const tipo = String(bruto.tipo || '');
      if (!pos || !TIPOS_CAMPO.includes(tipo)) throw new ErroAssinatura(400, 'Campo inválido.');
      const campo = { ...pos, tipo };
      if (tipo === 'usuario') {
        const u = (await c.query('SELECT id, nome FROM usuarios WHERE id = $1 AND ativo = true', [parseInt(bruto.usuarioId, 10) || 0])).rows[0];
        if (!u) throw new ErroAssinatura(400, 'Usuário do campo não encontrado ou inativo.');
        Object.assign(campo, { usuarioId: u.id, rotulo: u.nome });
      } else if (tipo === 'grupo') {
        const g = (await c.query('SELECT id, nome FROM grupos WHERE id = $1', [parseInt(bruto.grupoId, 10) || 0])).rows[0];
        if (!g) throw new ErroAssinatura(400, 'Grupo do campo não encontrado.');
        Object.assign(campo, { grupoId: g.id, rotulo: `Grupo: ${g.nome}` });
      } else if (tipo === 'externo') {
        const e = (await c.query('SELECT id, nome FROM assin_externo WHERE id = $1 AND ativo', [parseInt(bruto.externoId, 10) || 0])).rows[0];
        if (!e) throw new ErroAssinatura(400, 'Externo do campo não encontrado ou inativo.');
        Object.assign(campo, { externoId: e.id, rotulo: e.nome });
      } else {
        // Campo em aberto que já existia mantém o link já enviado
        const antigo = antigos.find(a => a.tipo === 'aberto' && Number(a.id) === Number(bruto.id));
        Object.assign(campo, { rotulo: 'Externo (em aberto)', tokenAberto: antigo ? antigo.token_aberto : null });
      }
      novos.push(campo);
    }

    await c.query('DELETE FROM assin_campo WHERE pdf_id = $1', [pdfId]);
    const inseridos = [];
    for (const campo of novos) inseridos.push(await inserirCampo(c, pdfId, campo));

    // Acesso de cada externo: novo → link + senha (mostrada agora, uma vez)
    const externos = [];
    const idsExternos = [...new Set(inseridos.filter(x => x.tipo === 'externo').map(x => Number(x.externo_id)))];
    await c.query(
      'UPDATE assin_externo_acesso SET ativo = (externo_id = ANY($2::int[])) WHERE pdf_id = $1',
      [pdfId, idsExternos]
    );
    for (const externoId of idsExternos) {
      const ext = (await c.query('SELECT id, nome FROM assin_externo WHERE id = $1', [externoId])).rows[0];
      const atual = (await c.query('SELECT * FROM assin_externo_acesso WHERE pdf_id = $1 AND externo_id = $2', [pdfId, externoId])).rows[0];
      if (atual) {
        externos.push({ externoId, nome: ext.nome, link: linkExterno(base, atual.token), senha: null });
      } else {
        const senha = C.gerarSenha();
        const token = C.tokenAcessoExterno();
        await c.query(
          'INSERT INTO assin_externo_acesso (pdf_id, externo_id, token, senha_hash) VALUES ($1, $2, $3, $4)',
          [pdfId, externoId, token, await bcrypt.hash(senha, 10)]
        );
        externos.push({ externoId, nome: ext.nome, link: linkExterno(base, token), senha });
      }
    }

    const novoStatus = inseridos.length ? 'pendente' : 'rascunho';
    await c.query('UPDATE assin_pdf SET status = $1, atualizado_em = NOW() WHERE id = $2', [novoStatus, pdfId]);

    const chave = (x) => `${x.tipo}:${x.usuario_id || x.grupo_id || ''}`;
    const jaAvisados = new Set(pdf.status === 'pendente' ? antigos.map(chave) : []);
    return {
      externos,
      abertos: inseridos.filter(x => x.tipo === 'aberto').map(x => ({ campoId: x.id, link: linkAberto(base, x.token_aberto) })),
      novoStatus,
      avisar: inseridos.filter(x => ['usuario', 'grupo'].includes(x.tipo) && !jaAvisados.has(chave(x))),
    };
  });

  if (r.novoStatus === 'pendente') {
    await gerarVersao(pdfId, { base, motivo: 'Campos definidos' }).catch(e => console.error('Assinatura: versão falhou:', e.message));
    if (r.avisar.length) avisarAssinantes(pdfId, r.avisar).catch(e => console.error('Assinatura: aviso falhou:', e.message));
  }
  return { externos: r.externos, abertos: r.abertos, status: r.novoStatus };
}

// Cria um campo "em aberto" na posição padrão e devolve o link
async function criarLinkAberto(pdfId, { base }) {
  const campo = await transaction(async (c) => {
    const pdf = (await c.query('SELECT * FROM assin_pdf WHERE id = $1 FOR UPDATE', [pdfId])).rows[0];
    if (!pdf) throw new ErroAssinatura(404, 'Documento não encontrado.');
    if (!['rascunho', 'pendente'].includes(pdf.status)) throw new ErroAssinatura(409, 'Documento não aceita novos campos.');
    const novo = await inserirCampo(c, pdfId, { ...campoPadrao(pdf.paginas), tipo: 'aberto', rotulo: 'Externo (em aberto)' });
    await c.query("UPDATE assin_pdf SET status = 'pendente', atualizado_em = NOW() WHERE id = $1", [pdfId]);
    return novo;
  });
  return { campoId: campo.id, link: linkAberto(base, campo.token_aberto) };
}

async function linksExternos(pdfId, { base }) {
  const ext = await query(
    `SELECT a.externo_id, a.token, a.ativo, e.nome, e.cpf,
            count(c.id) AS total, count(c.id) FILTER (WHERE c.status = 'assinado') AS assinados
       FROM assin_externo_acesso a
       JOIN assin_externo e ON e.id = a.externo_id
       LEFT JOIN assin_campo c ON c.pdf_id = a.pdf_id AND c.externo_id = a.externo_id
      WHERE a.pdf_id = $1 AND a.ativo
      GROUP BY a.id, e.id ORDER BY e.nome`, [pdfId]);
  const abertos = await query("SELECT id, token_aberto, status, assinado_por_nome FROM assin_campo WHERE pdf_id = $1 AND tipo = 'aberto' ORDER BY id", [pdfId]);
  return {
    externos: ext.rows.map(x => ({
      externoId: x.externo_id, nome: x.nome, cpf: C.mascararCpf(x.cpf), link: linkExterno(base, x.token),
      status: Number(x.assinados) >= Number(x.total) && Number(x.total) > 0 ? 'assinado' : 'pendente',
    })),
    abertos: abertos.rows.map(x => ({ campoId: x.id, link: linkAberto(base, x.token_aberto), status: x.status, nome: x.assinado_por_nome })),
  };
}

async function novaSenhaExterno(pdfId, externoId) {
  const senha = C.gerarSenha();
  const r = await query(
    'UPDATE assin_externo_acesso SET senha_hash = $3 WHERE pdf_id = $1 AND externo_id = $2 AND ativo RETURNING id',
    [pdfId, externoId, await bcrypt.hash(senha, 10)]
  );
  if (!r.rowCount) throw new ErroAssinatura(404, 'Acesso do externo não encontrado neste documento.');
  return senha;
}

// ── Assinatura ──────────────────────────────────────────────────────────────
// Grava a assinatura (ou a discordância) dos campos, só se ainda não assinados.
async function registrar(c, campoIds, ev) {
  const concorda = ev.concorda !== false;
  const resultado = [];
  for (const campoId of campoIds) {
    const codigo = concorda ? C.gerarCodigoVerificacao(ev.pdfId, campoId, ev.ip) : null;
    const r = await c.query(
      `UPDATE assin_campo SET
         status = $2, observacao = $3, assinado_por_id = $4, assinado_por_nome = $5, assinado_por_cargo = $6,
         assinado_por_cpf = $7, ip = $8, user_agent = $9, assinado_por_email = $10, email_verificado_em = $11,
         data_hora = NOW(), codigo_verificacao = $12, cidade = $13, uf = $14, pais = $15
       WHERE id = $1 AND status IN ('pendente', 'discordou')
       RETURNING id, codigo_verificacao`,
      [campoId, concorda ? 'assinado' : 'discordou', ev.observacao ? String(ev.observacao).slice(0, 2000) : null,
        ev.usuarioId || null, String(ev.nome || '').slice(0, 200), ev.cargo ? String(ev.cargo).slice(0, 200) : null,
        C.soDigitos(ev.cpf).slice(0, 11) || null, ev.ip || null, ev.userAgent || null, ev.email || null,
        ev.emailVerificadoEm || null, codigo,
        (ev.local && ev.local.cidade) || null, (ev.local && ev.local.uf) || null, (ev.local && ev.local.pais) || null]
    );
    if (!r.rowCount) throw new ErroAssinatura(409, 'Este campo acabou de ser assinado por outra pessoa.');
    resultado.push(r.rows[0]);
  }
  return resultado;
}

// Dados do assinante interno: CPF e cargo do cadastro do usuário
async function dadosDoUsuario(usuarioId, db = { query }) {
  const r = await db.query('SELECT id, nome, cpf, cargo FROM usuarios WHERE id = $1', [usuarioId]);
  return r.rows[0] || null;
}

async function assinarCampo(campoId, req, { concorda = true, observacao = null } = {}) {
  const id = parseInt(campoId, 10);
  // Fora da transação: a consulta externa não segura o bloqueio do campo
  const local = await localizarIp(C.ipDaRequisicao(req));
  const r = await transaction(async (c) => {
    const campo = (await c.query(
      `SELECT c.*, p.status AS pdf_status FROM assin_campo c JOIN assin_pdf p ON p.id = c.pdf_id
        WHERE c.id = $1 FOR UPDATE OF c`, [id])).rows[0];
    if (!campo) throw new ErroAssinatura(404, 'Campo não encontrado.');
    if (campo.pdf_status !== 'pendente') throw new ErroAssinatura(409, 'O documento não está aguardando assinaturas.');
    if (campo.status === 'assinado') throw new ErroAssinatura(409, 'Este campo já foi assinado.');
    const grupos = await gruposDoUsuario(req.user.id, c);
    if (!podeAssinarCampo(campo, req.user.id, grupos)) throw new ErroAssinatura(403, 'Este campo não foi atribuído a você.');
    if (!concorda && !String(observacao || '').trim()) throw new ErroAssinatura(400, 'Informe o motivo da discordância.');
    const u = await dadosDoUsuario(req.user.id, c);
    const [gravado] = await registrar(c, [id], {
      pdfId: campo.pdf_id, concorda, observacao, usuarioId: u.id, nome: u.nome, cargo: u.cargo, cpf: u.cpf,
      ip: C.ipDaRequisicao(req), userAgent: C.userAgentDe(req), local,
    });
    return { pdfId: campo.pdf_id, codigo: gravado.codigo_verificacao };
  });
  if (concorda) await gerarVersao(r.pdfId, { base: baseUrl(req), motivo: 'Assinatura' }).catch(e => console.error('Assinatura: selo falhou (assinatura preservada):', e.message));
  return r;
}

// Externo cadastrado: assina todos os campos pendentes dele no documento
async function assinarComoExterno(acesso, req, { concorda = true, observacao = null } = {}) {
  const local = await localizarIp(C.ipDaRequisicao(req));
  const r = await transaction(async (c) => {
    const pdf = (await c.query('SELECT status FROM assin_pdf WHERE id = $1', [acesso.pdf_id])).rows[0];
    if (!pdf || pdf.status !== 'pendente') throw new ErroAssinatura(409, 'O documento não está aguardando assinaturas.');
    const campos = (await c.query(
      "SELECT id FROM assin_campo WHERE pdf_id = $1 AND externo_id = $2 AND status IN ('pendente','discordou') ORDER BY id FOR UPDATE",
      [acesso.pdf_id, acesso.externo_id])).rows;
    if (!campos.length) throw new ErroAssinatura(409, 'Não há assinatura pendente para você neste documento.');
    if (!concorda && !String(observacao || '').trim()) throw new ErroAssinatura(400, 'Informe o motivo da discordância.');
    const e = (await c.query('SELECT nome, cpf, cargo, email FROM assin_externo WHERE id = $1', [acesso.externo_id])).rows[0];
    const gravados = await registrar(c, campos.map(x => x.id), {
      pdfId: acesso.pdf_id, concorda, observacao, nome: e.nome, cargo: e.cargo, cpf: e.cpf,
      ip: C.ipDaRequisicao(req), userAgent: C.userAgentDe(req), local,
    });
    return { codigos: gravados.map(g => g.codigo_verificacao).filter(Boolean) };
  });
  if (concorda) await gerarVersao(acesso.pdf_id, { base: baseUrl(req), motivo: 'Assinatura de externo' }).catch(e => console.error('Assinatura: selo falhou (assinatura preservada):', e.message));
  return r;
}

// ── Versões: regera do original, carimba, sela e grava ─────────────────────
async function certificadoAtivo(db = { query }) {
  const r = await db.query('SELECT * FROM assin_certificado WHERE ativo ORDER BY id DESC LIMIT 1');
  const cert = r.rows[0];
  if (!cert) return null;
  return { ...cert, pfx: await lerArquivo(cert.arquivo, PASTA_CERTS), senha: C.decifrar(cert.senha_criptografada) };
}

/**
 * Regera a versão atual: original + carimbos dos assinados + selo (se houver
 * certificado). Serializado por documento (advisory lock na transação).
 * @param {object} opts { base, motivo, selar: true|false|'exigir' }
 */
async function gerarVersao(pdfId, { base = baseUrl(), motivo = null, selar = true } = {}) {
  return transaction(async (c) => {
    await c.query("SELECT pg_advisory_xact_lock(hashtext('assin_pdf'), $1)", [pdfId]);
    const pdf = (await c.query('SELECT * FROM assin_pdf WHERE id = $1', [pdfId])).rows[0];
    if (!pdf) throw new ErroAssinatura(404, 'Documento não encontrado.');
    const campos = (await c.query('SELECT * FROM assin_campo WHERE pdf_id = $1', [pdfId])).rows;
    const original = await lerArquivo(pdf.arquivo_original);
    let bytes = await carimbarPdf(original, campos, codigo => urlVerificacao(base, codigo));

    let selado = false;
    const cert = selar ? await certificadoAtivo(c) : null;
    if (selar === 'exigir' && !cert) throw new ErroAssinatura(409, 'Nenhum certificado institucional (e-CNPJ) ativo.');
    if (cert) {
      bytes = await selarPdf(bytes, { pfx: cert.pfx, senha: cert.senha, nome: cert.sujeito || cert.nome, motivo: `Documento: ${pdf.titulo}`.slice(0, 200) });
      selado = true;
    }

    const sha = C.sha256(bytes);
    const rel = `${pdfId}/assinado.pdf`;
    await gravarArquivo(rel, bytes);
    const ultima = (await c.query('SELECT versao, sha256 FROM assin_hash_pdf WHERE pdf_id = $1 ORDER BY versao DESC LIMIT 1', [pdfId])).rows[0];
    if (!ultima || ultima.sha256 !== sha) {
      await c.query(
        'INSERT INTO assin_hash_pdf (pdf_id, versao, sha256, selado, motivo) VALUES ($1, $2, $3, $4, $5)',
        [pdfId, (ultima ? ultima.versao : 0) + 1, sha, selado, motivo ? String(motivo).slice(0, 200) : null]
      );
    }

    const todosAssinados = campos.length > 0 && campos.every(x => x.status === 'assinado');
    let status = pdf.status;
    if (['pendente', 'pronto_para_selar'].includes(pdf.status) && todosAssinados) status = selado ? 'finalizado' : 'pronto_para_selar';
    if (pdf.status === 'rascunho' && !campos.length && selado) status = 'finalizado'; // selo direto
    await c.query(
      'UPDATE assin_pdf SET arquivo_assinado = $2, hash_pdf = $3, status = $4, atualizado_em = NOW() WHERE id = $1',
      [pdfId, rel, sha, status]
    );
    return { status, sha256: sha, selado, mudouStatus: status !== pdf.status, pdf };
  }).then(r => {
    if (r.mudouStatus && CONCLUIDOS.includes(r.status)) aoConcluir(r.pdf, r.status);
    return r;
  });
}

// Avisos quando o documento termina de ser assinado
function aoConcluir(pdf, status) {
  try {
    if (pdf.unidade_id) {
      require('../../sockets/notificar').documentoAtualizado(pdf.unidade_id, { documentoId: pdf.id, processoId: pdf.processo_id, status });
    }
  } catch (_) { /* aviso em tempo real é opcional */ }
  if (pdf.criado_por) {
    const NC = require('../../controllers/NotificacaoController');
    NC.criarParaUsuarios({
      titulo: 'Documento assinado',
      mensagem: `Todas as assinaturas de "${pdf.titulo}" foram coletadas.\n\nAcesse: /assinatura-digital/pdf/${pdf.id}`,
      tipo: 'sistema',
    }, [pdf.criado_por]).catch(() => {});
  }
}

async function finalizar(pdfId, { base }) {
  const pdf = await obter(pdfId);
  if (!pdf) throw new ErroAssinatura(404, 'Documento não encontrado.');
  if (!pdf.campos.length || pdf.campos.some(x => x.status !== 'assinado')) {
    throw new ErroAssinatura(409, 'Ainda há campos sem assinatura.');
  }
  return gerarVersao(pdfId, { base, motivo: 'Finalização', selar: 'exigir' });
}

async function assinarDireto(pdfId, { base }) {
  const pdf = await obter(pdfId);
  if (!pdf) throw new ErroAssinatura(404, 'Documento não encontrado.');
  if (pdf.campos.length) throw new ErroAssinatura(409, 'O documento tem campos de assinatura: use o fluxo normal.');
  if (pdf.status !== 'rascunho') throw new ErroAssinatura(409, 'O documento não está em rascunho.');
  return gerarVersao(pdfId, { base, motivo: 'Selo institucional', selar: 'exigir' });
}

async function inativar(pdfId, usuario, observacao) {
  if (!String(observacao || '').trim()) throw new ErroAssinatura(400, 'Informe o motivo da inativação.');
  const r = await query(
    `UPDATE assin_pdf SET status = 'inativado', observacao_inativacao = $2, inativado_por = $3, inativado_em = NOW(), atualizado_em = NOW()
      WHERE id = $1 AND status NOT IN ('inativado', 'cancelado') RETURNING id`,
    [pdfId, String(observacao).slice(0, 2000), usuario.id]
  );
  if (!r.rowCount) throw new ErroAssinatura(409, 'Documento já inativado ou cancelado.');
}

async function cancelar(pdfId) {
  const r = await query("UPDATE assin_pdf SET status = 'cancelado', atualizado_em = NOW() WHERE id = $1 AND status <> 'cancelado' RETURNING id", [pdfId]);
  if (!r.rowCount) throw new ErroAssinatura(404, 'Documento não encontrado ou já cancelado.');
}

// Bytes para exibir/baixar: a versão gravada; sem ela, o original com carimbos
async function arquivoAtual(pdf, base) {
  if (pdf.arquivo_assinado) {
    try { return await lerArquivo(pdf.arquivo_assinado); } catch (_) { /* cai no original */ }
  }
  const original = await lerArquivo(pdf.arquivo_original);
  const campos = pdf.campos || (await query('SELECT * FROM assin_campo WHERE pdf_id = $1', [pdf.id])).rows;
  return campos.some(x => x.status === 'assinado') ? carimbarPdf(original, campos, cod => urlVerificacao(base, cod)) : original;
}

// ── Avisos aos assinantes ───────────────────────────────────────────────────
async function avisarAssinantes(pdfId, somente) {
  const NC = require('../../controllers/NotificacaoController');
  const pdf = await obter(pdfId);
  if (!pdf) return;
  const alvo = (somente || pdf.campos).filter(x => x.status !== 'assinado');
  const dados = {
    titulo: 'Documento para assinar',
    mensagem: `${pdf.titulo}\n\nAcesse: /assinatura-digital/pendentes`,
    tipo: 'doc_pendente',
  };
  const usuarios = alvo.filter(x => x.tipo === 'usuario').map(x => x.usuario_id);
  const grupos = alvo.filter(x => x.tipo === 'grupo').map(x => x.grupo_id);
  if (usuarios.length) await NC.criarParaUsuarios(dados, usuarios);
  if (grupos.length) await NC.criarParaGrupos(dados, grupos);
}

// ── Pendências do usuário ───────────────────────────────────────────────────
async function meusCampos(usuarioId) {
  const grupos = await gruposDoUsuario(usuarioId);
  const r = await query(
    `${SELECT_CAMPOS.replace('SELECT c.*,', 'SELECT c.*, p.titulo AS pdf_titulo, p.criado_em AS pdf_criado_em, p.criado_por_nome, p.processo_id, pr.numero_processo,')}
      JOIN assin_pdf p ON p.id = c.pdf_id
      LEFT JOIN processos pr ON pr.id = p.processo_id
     WHERE p.status = 'pendente' AND c.status IN ('pendente', 'discordou')
       AND ((c.tipo = 'usuario' AND c.usuario_id = $1) OR (c.tipo = 'grupo' AND c.grupo_id = ANY($2::int[])))
     ORDER BY p.criado_em DESC, c.pagina, c.id`,
    [usuarioId, grupos]
  );
  return r.rows;
}

async function contarPendentes(usuarioId) {
  const grupos = await gruposDoUsuario(usuarioId);
  const r = await query(
    `SELECT count(DISTINCT c.pdf_id)::int AS n
       FROM assin_campo c JOIN assin_pdf p ON p.id = c.pdf_id
      WHERE p.status = 'pendente' AND c.status IN ('pendente', 'discordou')
        AND ((c.tipo = 'usuario' AND c.usuario_id = $1) OR (c.tipo = 'grupo' AND c.grupo_id = ANY($2::int[])))`,
    [usuarioId, grupos]
  );
  return r.rows[0].n;
}

// Situação de vários documentos: Map(id → { status, total, assinados, discordancias, assinantes[] })
async function situacao(pdfIds, db = { query }) {
  const ids = [...new Set((pdfIds || []).map(Number).filter(Boolean))];
  const mapa = new Map();
  if (!ids.length) return mapa;
  const docs = await db.query('SELECT id, status, titulo FROM assin_pdf WHERE id = ANY($1::int[])', [ids]);
  for (const d of docs.rows) mapa.set(d.id, { id: d.id, status: d.status, titulo: d.titulo, total: 0, assinados: 0, discordancias: 0, assinantes: [] });
  const campos = await db.query(`${SELECT_CAMPOS} WHERE c.pdf_id = ANY($1::int[]) ORDER BY c.id`, [ids]);
  for (const c of campos.rows) {
    const s = mapa.get(c.pdf_id);
    if (!s) continue;
    s.total++;
    if (c.status === 'assinado') s.assinados++;
    if (c.status === 'discordou') s.discordancias++;
    s.assinantes.push({ nome: c.status === 'assinado' ? c.assinado_por_nome : c.assinante_nome, status: c.status, data: c.data_hora, tipo: c.tipo, usuarioId: c.usuario_id, grupoId: c.grupo_id });
  }
  return mapa;
}

module.exports = {
  PASTA, PASTA_CERTS, STATUS_DESCRICAO, CONCLUIDOS, ErroAssinatura,
  caminhoAbsoluto, gravarArquivo, lerArquivo, baseUrl, urlVerificacao, linkExterno, linkAberto,
  obter, gruposDoUsuario, podeAssinarCampo, podeVer, podeGerenciar,
  inserirPdf, inserirCampo, criarDeUpload, resolverMarcador, criarDeModelo,
  salvarCampos, criarLinkAberto, linksExternos, novaSenhaExterno,
  registrar, dadosDoUsuario, assinarCampo, assinarComoExterno,
  certificadoAtivo, gerarVersao, finalizar, assinarDireto, inativar, cancelar, arquivoAtual,
  avisarAssinantes, meusCampos, contarPendentes, situacao,
};
