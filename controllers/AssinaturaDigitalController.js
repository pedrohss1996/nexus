// Assinatura digital — telas internas (/assinatura-digital, exige login)
const fs = require('fs');
const path = require('path');
const multer = require('multer');
const { query } = require('../config/database');
const { auditLog } = require('../utils/logger');
const { criarUpload } = require('../utils/upload');
const { unidadeDaRequisicao } = require('../utils/unidadeScope');
const { esperaJson } = require('../utils/requestType');
const { extrairVariaveis } = require('../utils/pdfGeneratorAdvanced');
const P = require('../services/assinatura/pdfs');
const E = require('../services/assinatura/externos');
const V = require('../services/assinatura/verificacao');
const email = require('../services/assinatura/email');
const { mascararCpf, formatarCpf } = require('../services/assinatura/cripto');
const { linhasCarimbo, TEXTO_LEGAL } = require('../services/assinatura/carimbo');

const { ErroAssinatura } = P;

const uploadPdf = criarUpload({
  destino: path.join(P.PASTA, '_envio'), maxMB: 25, tipos: ['pdf'], mensagem: 'Envie um arquivo PDF.',
}).single('arquivo');

const uploadPfx = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 200 * 1024 },
  fileFilter(req, file, cb) {
    if (/\.(pfx|p12)$/i.test(file.originalname || '')) return cb(null, true);
    const err = new Error('Envie o certificado no formato .pfx ou .p12.');
    err.statusCode = 400;
    cb(err);
  },
}).single('certificado');

// Roda o multer e transforma erro de upload em flash + volta
const comUpload = (mw, voltar) => (req, res, next) => mw(req, res, (err) => {
  if (!err) return next();
  const msg = err.code === 'LIMIT_FILE_SIZE' ? 'Arquivo grande demais.' : (err.message || 'Falha no envio.');
  if (esperaJson(req)) return res.status(400).json({ success: false, message: msg });
  req.flash('error', msg);
  return res.redirect(typeof voltar === 'function' ? voltar(req) : voltar);
});

function falhar(req, res, err, voltar) {
  // Erros 4xx dos serviços (ex.: lerPdf: "protegido por senha") têm mensagem para o usuário
  const status = err instanceof ErroAssinatura ? err.status : Number(err.status || err.statusCode) || 500;
  const conhecido = err instanceof ErroAssinatura || (status >= 400 && status < 500);
  if (!conhecido) console.error('Assinatura digital:', err);
  let msg = conhecido ? err.message : 'Não foi possível concluir a operação.';
  // Administrador vê o motivo técnico, para não depender dos logs do servidor
  if (!conhecido && req.user && req.user.perfil === 'admin') {
    msg += ` Detalhe técnico: ${err.code ? err.code + ' — ' : ''}${String(err.message || err).slice(0, 300)}`;
  }
  if (esperaJson(req) || req.is('application/json')) {
    return res.status(conhecido ? status : 500).json({ success: false, message: msg, motivos: err.motivos, avisos: err.avisos });
  }
  req.flash('error', msg + (err.motivos ? ` ${err.motivos.join(' ')}` : ''));
  return res.redirect(voltar || '/assinatura-digital');
}

// Processo ativo da unidade selecionada (ou null se não informado)
async function processoDaUnidade(req, bruto) {
  if (bruto == null || bruto === '') return null;
  const pr = await query('SELECT id FROM processos WHERE id = $1 AND ativo = true AND unidade_id = $2', [parseInt(bruto, 10) || 0, unidadeDaRequisicao(req)]);
  if (!pr.rows[0]) throw new ErroAssinatura(404, 'Processo não encontrado na unidade selecionada.');
  return pr.rows[0].id;
}

const ehAdmin = (req) => req.user && req.user.perfil === 'admin';
const podeCadastrar = (req) => req.user && ['admin', 'gestor'].includes(req.user.perfil);

// Documento que o usuário pode ver (ou responde 404)
async function carregar(req, res) {
  const pdf = await P.obter(req.params.id);
  if (!pdf || !(await P.podeVer(pdf, req))) {
    if (esperaJson(req)) res.status(404).json({ success: false, message: 'Documento não encontrado.' });
    else res.status(404).render('error', { title: 'Não encontrado', message: 'Documento não encontrado.', user: req.user });
    return null;
  }
  return pdf;
}

async function carregarGerenciavel(req, res) {
  const pdf = await carregar(req, res);
  if (!pdf) return null;
  if (!P.podeGerenciar(pdf, req)) {
    falhar(req, res, new ErroAssinatura(403, 'Só quem criou o documento, um gestor da unidade ou um administrador pode fazer isso.'), `/assinatura-digital/pdf/${pdf.id}`);
    return null;
  }
  return pdf;
}

function enviarPdf(res, bytes, nome, baixar) {
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  const seguro = String(nome || 'documento').replace(/[^\w\- .À-ú]/g, '_').slice(0, 120) || 'documento';
  res.setHeader('Content-Disposition', `${baixar ? 'attachment' : 'inline'}; filename="${seguro.replace(/[^\x20-\x7e]/g, '_')}.pdf"; filename*=UTF-8''${encodeURIComponent(seguro)}.pdf`);
  res.send(bytes);
}

const AssinaturaDigitalController = {
  uploadPdf: comUpload(uploadPdf, '/assinatura-digital/novo'),
  uploadPfx: comUpload(uploadPfx, '/assinatura-digital/certificado'),

  // GET / — lista
  async index(req, res) {
    try {
      const filtros = { status: String(req.query.status || ''), q: String(req.query.q || '').trim().slice(0, 100), escopo: String(req.query.escopo || '') };
      const params = [];
      const cond = ["p.status <> 'cancelado'"];
      if (!ehAdmin(req) || filtros.escopo !== 'todas') {
        params.push((req.unidadesPermitidas || []).map(Number), req.user.id);
        cond.push(`(p.unidade_id = ANY($${params.length - 1}::int[]) OR p.criado_por = $${params.length})`);
      }
      if (filtros.status && P.STATUS_DESCRICAO[filtros.status]) { params.push(filtros.status); cond.push(`p.status = $${params.length}`); }
      if (filtros.q) { params.push(`%${filtros.q}%`); cond.push(`(p.titulo ILIKE $${params.length} OR p.template_nome ILIKE $${params.length})`); }
      const r = await query(
        `SELECT p.id, p.titulo, p.status, p.criado_em, p.criado_por_nome, p.template_nome, p.processo_id, pr.numero_processo,
                count(c.id)::int AS total_campos,
                count(c.id) FILTER (WHERE c.status = 'assinado')::int AS assinados,
                count(c.id) FILTER (WHERE c.status = 'discordou')::int AS discordancias,
                bool_or(c.tipo = 'externo') AS tem_externos, bool_or(c.tipo = 'aberto') AS tem_abertos
           FROM assin_pdf p
           LEFT JOIN assin_campo c ON c.pdf_id = p.id
           LEFT JOIN processos pr ON pr.id = p.processo_id
          WHERE ${cond.join(' AND ')}
          GROUP BY p.id, pr.numero_processo
          ORDER BY p.criado_em DESC
          LIMIT 300`, params);
      res.render('assinatura-digital/index', {
        title: 'Assinatura digital', user: req.user, documentos: r.rows, filtros,
        STATUS: P.STATUS_DESCRICAO, ehAdmin: ehAdmin(req), secao: 'documentos',
        pendentes: await P.contarPendentes(req.user.id),
      });
    } catch (err) { falhar(req, res, err, '/inicio'); }
  },

  // GET /novo
  async novo(req, res) {
    try {
      const templates = (await query('SELECT id, nome, descricao, conteudo_html FROM templates_pdf WHERE ativo = true ORDER BY nome')).rows
        .map(t => ({ id: t.id, nome: t.nome, descricao: t.descricao, variaveis: extrairVariaveis(t.conteudo_html || '') }));
      res.render('assinatura-digital/novo', {
        title: 'Novo documento para assinatura', user: req.user, templates,
        aba: req.query.aba === 'modelo' ? 'modelo' : 'upload', secao: 'documentos',
        processoId: parseInt(req.query.processo_id, 10) || null,
      });
    } catch (err) { falhar(req, res, err); }
  },

  // POST /novo/upload
  async criarUpload(req, res) {
    const arq = req.file;
    try {
      if (!arq) throw new ErroAssinatura(400, 'Escolha o arquivo PDF.');
      const bytes = await fs.promises.readFile(arq.path);
      const titulo = String(req.body.titulo || '').trim() || arq.originalname.replace(/\.pdf$/i, '');
      const processoId = await processoDaUnidade(req, req.body.processo_id);
      const { id } = await P.criarDeUpload({ bytes, titulo, usuario: req.user, unidadeId: unidadeDaRequisicao(req), processoId });
      auditLog('ASSINATURA_PDF_CRIADO', req.user.id, { pdfId: id, origem: 'upload' });
      req.flash('success', 'PDF enviado. Posicione os campos de assinatura e salve.');
      res.redirect(`/assinatura-digital/pdf/${id}`);
    } catch (err) {
      falhar(req, res, err, '/assinatura-digital/novo');
    } finally {
      if (arq) fs.promises.unlink(arq.path).catch(() => {});
    }
  },

  // POST /novo/modelo
  async criarDeModelo(req, res) {
    try {
      const { _csrf, template_id: templateId, titulo, processo_id: processoIdBruto, ...variaveis } = req.body || {};
      const t = (await query('SELECT * FROM templates_pdf WHERE id = $1 AND ativo = true', [parseInt(templateId, 10) || 0])).rows[0];
      if (!t) throw new ErroAssinatura(404, 'Modelo não encontrado.');
      const processoId = await processoDaUnidade(req, processoIdBruto);
      const r = await P.criarDeModelo({
        template: t, variaveis, titulo: String(titulo || '').trim() || variaveis.titulo || t.nome,
        usuario: req.user, unidadeId: unidadeDaRequisicao(req), processoId, base: P.baseUrl(req),
      });
      auditLog('ASSINATURA_PDF_CRIADO', req.user.id, { pdfId: r.id, origem: 'modelo', templateId: t.id, processoId });
      req.flash('success', r.status === 'pendente'
        ? 'Documento gerado e enviado para assinatura. Os assinantes foram avisados.'
        : r.campos ? 'Documento gerado. Confira os campos e salve para gerar os links dos externos.' : 'Documento gerado sem marcadores de assinatura: posicione os campos e salve.');
      res.redirect(`/assinatura-digital/pdf/${r.id}`);
    } catch (err) { falhar(req, res, err, '/assinatura-digital/novo?aba=modelo'); }
  },

  // GET /pendentes — campos do usuário
  async pendentes(req, res) {
    try {
      const campos = await P.meusCampos(req.user.id);
      const porDoc = new Map();
      for (const c of campos) {
        if (!porDoc.has(c.pdf_id)) porDoc.set(c.pdf_id, { id: c.pdf_id, titulo: c.pdf_titulo, criado_em: c.pdf_criado_em, criado_por_nome: c.criado_por_nome, numero_processo: c.numero_processo, processo_id: c.processo_id, campos: [] });
        porDoc.get(c.pdf_id).campos.push(c);
      }
      res.render('assinatura-digital/pendentes', { title: 'Para assinar', user: req.user, documentos: [...porDoc.values()], secao: 'pendentes' });
    } catch (err) { falhar(req, res, err, '/inicio'); }
  },

  // GET /pdf/:id — editor de campos ou visualização para assinar
  async ver(req, res) {
    try {
      const pdf = await carregar(req, res);
      if (!pdf) return;
      const grupos = await P.gruposDoUsuario(req.user.id);
      const gerenciar = P.podeGerenciar(pdf, req);
      const editavel = gerenciar && ['rascunho', 'pendente'].includes(pdf.status) && !pdf.campos.some(c => c.status === 'assinado');
      let opcoes = null;
      if (editavel) {
        opcoes = {
          usuarios: (await query('SELECT id, nome, cargo, email FROM usuarios WHERE ativo = true ORDER BY nome')).rows,
          grupos: (await query('SELECT id, nome FROM grupos ORDER BY nome')).rows,
          externos: (await E.listar()).map(e => ({ id: e.id, nome: e.nome, cpf: mascararCpf(e.cpf) })),
        };
      }
      const versoes = (await query('SELECT versao, sha256, selado, motivo, criado_em FROM assin_hash_pdf WHERE pdf_id = $1 ORDER BY versao DESC', [pdf.id])).rows;
      const meus = pdf.campos.filter(c => pdf.status === 'pendente' && P.podeAssinarCampo(c, req.user.id, grupos));
      // Prévia do carimbo de quem vai assinar (o código só existe depois de assinar)
      let previa = null;
      if (meus.length) {
        const u = await P.dadosDoUsuario(req.user.id);
        previa = linhasCarimbo({ assinado_por_nome: u && u.nome, assinado_por_cargo: u && u.cargo, assinado_por_cpf: u && u.cpf, data_hora: new Date() }, null)
          .filter(l => l.texto !== TEXTO_LEGAL);
        previa.push({ texto: 'Código de verificação gerado ao assinar', estilo: 'italico' });
        previa.push({ texto: TEXTO_LEGAL, estilo: 'cinza' });
        previa.push({ texto: `Verifique em: ${P.baseUrl(req)}/verificar-assinatura/…`, estilo: 'link' });
      }
      const abrirCampo = parseInt(req.query.assinar, 10) || null;
      res.render('assinatura-digital/pdf', {
        title: pdf.titulo, user: req.user, pdf, versoes, meus, gerenciar, editavel, opcoes, previa, abrirCampo,
        STATUS: P.STATUS_DESCRICAO, ehAdmin: ehAdmin(req), emailDisponivel: email.disponivel(),
        temCertificado: Boolean((await query('SELECT 1 FROM assin_certificado WHERE ativo')).rows[0]),
        mascararCpf, secao: 'documentos',
      });
    } catch (err) { falhar(req, res, err); }
  },

  // GET /pdf/:id/arquivo
  async arquivo(req, res) {
    try {
      const pdf = await carregar(req, res);
      if (!pdf) return;
      const original = req.query.original === '1' && P.podeGerenciar(pdf, req);
      const bytes = original ? await P.lerArquivo(pdf.arquivo_original) : await P.arquivoAtual(pdf, P.baseUrl(req));
      enviarPdf(res, bytes, pdf.titulo, req.query.baixar === '1');
    } catch (err) {
      if (err.code === 'ENOENT') return res.status(404).send('O arquivo deste documento não está no servidor.');
      falhar(req, res, err);
    }
  },

  // POST /pdf/:id/campos (JSON)
  async salvarCampos(req, res) {
    try {
      const pdf = await carregarGerenciavel(req, res);
      if (!pdf) return;
      const r = await P.salvarCampos(pdf.id, req.body && req.body.campos, { base: P.baseUrl(req) });
      auditLog('ASSINATURA_CAMPOS_SALVOS', req.user.id, { pdfId: pdf.id, campos: (req.body.campos || []).length });
      res.json({ success: true, ...r });
    } catch (err) { falhar(req, res, err); }
  },

  async linksExternos(req, res) {
    try {
      const pdf = await carregarGerenciavel(req, res);
      if (!pdf) return;
      res.json({ success: true, ...(await P.linksExternos(pdf.id, { base: P.baseUrl(req) })) });
    } catch (err) { falhar(req, res, err); }
  },

  async novaSenha(req, res) {
    try {
      const pdf = await carregarGerenciavel(req, res);
      if (!pdf) return;
      const senha = await P.novaSenhaExterno(pdf.id, parseInt(req.params.externoId, 10) || 0);
      auditLog('ASSINATURA_NOVA_SENHA_EXTERNO', req.user.id, { pdfId: pdf.id, externoId: req.params.externoId });
      res.json({ success: true, senha });
    } catch (err) { falhar(req, res, err); }
  },

  async linkAberto(req, res) {
    try {
      const pdf = await carregarGerenciavel(req, res);
      if (!pdf) return;
      res.json({ success: true, ...(await P.criarLinkAberto(pdf.id, { base: P.baseUrl(req) })) });
    } catch (err) { falhar(req, res, err); }
  },

  async inativar(req, res) {
    const voltar = `/assinatura-digital/pdf/${req.params.id}`;
    try {
      const pdf = await carregarGerenciavel(req, res);
      if (!pdf) return;
      await P.inativar(pdf.id, req.user, req.body.observacao);
      auditLog('ASSINATURA_PDF_INATIVADO', req.user.id, { pdfId: pdf.id });
      req.flash('success', 'Documento inativado.');
      res.redirect(voltar);
    } catch (err) { falhar(req, res, err, voltar); }
  },

  async excluir(req, res) {
    try {
      if (!ehAdmin(req)) throw new ErroAssinatura(403, 'Só administradores excluem documentos.');
      const pdf = await carregar(req, res);
      if (!pdf) return;
      await P.cancelar(pdf.id);
      auditLog('ASSINATURA_PDF_CANCELADO', req.user.id, { pdfId: pdf.id });
      req.flash('success', 'Documento excluído.');
      res.redirect('/assinatura-digital');
    } catch (err) { falhar(req, res, err, `/assinatura-digital/pdf/${req.params.id}`); }
  },

  async finalizar(req, res) {
    const voltar = `/assinatura-digital/pdf/${req.params.id}`;
    try {
      const pdf = await carregarGerenciavel(req, res);
      if (!pdf) return;
      const r = await P.finalizar(pdf.id, { base: P.baseUrl(req) });
      req.flash('success', r.status === 'finalizado' ? 'Documento selado com o certificado da instituição.' : 'Documento atualizado.');
      res.redirect(voltar);
    } catch (err) { falhar(req, res, err, voltar); }
  },

  async assinarDireto(req, res) {
    const voltar = `/assinatura-digital/pdf/${req.params.id}`;
    try {
      const pdf = await carregarGerenciavel(req, res);
      if (!pdf) return;
      await P.assinarDireto(pdf.id, { base: P.baseUrl(req) });
      auditLog('ASSINATURA_SELO_DIRETO', req.user.id, { pdfId: pdf.id });
      req.flash('success', 'Documento selado com o certificado da instituição.');
      res.redirect(voltar);
    } catch (err) { falhar(req, res, err, voltar); }
  },

  // POST /campos/:campoId/assinar (JSON ou formulário)
  async assinarCampo(req, res) {
    const voltar = String(req.body.voltar || '').startsWith('/assinatura-digital/') ? req.body.voltar : '/assinatura-digital/pendentes';
    try {
      const concorda = !(req.body.concorda === false || req.body.concorda === 'false' || req.body.concorda === '0');
      const r = await P.assinarCampo(req.params.campoId, req, { concorda, observacao: req.body.observacao });
      auditLog(concorda ? 'ASSINATURA_CAMPO_ASSINADO' : 'ASSINATURA_CAMPO_DISCORDOU', req.user.id, { campoId: req.params.campoId, pdfId: r.pdfId, codigo: r.codigo });
      if (esperaJson(req) || req.is('application/json')) return res.json({ success: true, ...r });
      if (concorda) req.flash('assinado', { codigo: r.codigo, pdfId: r.pdfId });
      else req.flash('success', 'Discordância registrada.');
      res.redirect(voltar);
    } catch (err) { falhar(req, res, err, voltar); }
  },

  // ── Externos ──
  async externos(req, res) {
    try {
      res.render('assinatura-digital/externos', {
        title: 'Externos', user: req.user, externos: await E.listar({ incluirInativos: true }),
        podeCadastrar: podeCadastrar(req), formatarCpf, secao: 'externos',
      });
    } catch (err) { falhar(req, res, err); }
  },

  async salvarExterno(req, res) {
    try {
      if (!podeCadastrar(req)) throw new ErroAssinatura(403, 'Só gestores e administradores cadastram externos.');
      const id = parseInt(req.params.externoId, 10) || null;
      const e = await E.salvar(id, req.body, req.user);
      auditLog(id ? 'ASSINATURA_EXTERNO_ALTERADO' : 'ASSINATURA_EXTERNO_CRIADO', req.user.id, { externoId: e.id });
      if (esperaJson(req) || req.is('application/json')) return res.json({ success: true, externo: { id: e.id, nome: e.nome, cpf: mascararCpf(e.cpf) } });
      req.flash('success', id ? 'Externo atualizado.' : 'Externo cadastrado.');
      res.redirect('/assinatura-digital/externos');
    } catch (err) { falhar(req, res, err, '/assinatura-digital/externos'); }
  },

  // ── Certificado institucional ──
  async certificado(req, res) {
    try {
      const prontos = (await query("SELECT count(*)::int AS n FROM assin_pdf WHERE status = 'pronto_para_selar'")).rows[0].n;
      res.render('assinatura-digital/certificado', {
        title: 'Certificado da instituição', user: req.user, certificados: await V.listarCertificados(),
        prontos, emailDisponivel: email.disponivel(), secao: 'certificado',
      });
    } catch (err) { falhar(req, res, err); }
  },

  async enviarCertificado(req, res) {
    try {
      if (!req.file) throw new ErroAssinatura(400, 'Escolha o arquivo do certificado.');
      const v = await V.salvarCertificado({ bytes: req.file.buffer, senha: req.body.senha, nome: req.body.nome, usuario: req.user });
      auditLog('ASSINATURA_CERTIFICADO_ENVIADO', req.user.id, { sujeito: v.sujeito, expiraEm: v.expiraEm });
      req.flash('success', `Certificado de ${v.sujeito} ativado.`);
      if (v.avisos.length) req.flash('warning', v.avisos.join(' '));
      res.redirect('/assinatura-digital/certificado');
    } catch (err) { falhar(req, res, err, '/assinatura-digital/certificado'); }
  },

  async desativarCertificado(req, res) {
    try {
      await V.desativarCertificado(parseInt(req.params.certId, 10) || 0);
      auditLog('ASSINATURA_CERTIFICADO_DESATIVADO', req.user.id, { certId: req.params.certId });
      req.flash('success', 'Certificado desativado. Os próximos documentos não serão selados.');
      res.redirect('/assinatura-digital/certificado');
    } catch (err) { falhar(req, res, err, '/assinatura-digital/certificado'); }
  },

  // Sela os documentos já assinados que esperavam o certificado
  async selarProntos(req, res) {
    try {
      const ids = (await query("SELECT id FROM assin_pdf WHERE status = 'pronto_para_selar' ORDER BY id")).rows.map(r => r.id);
      let ok = 0;
      for (const id of ids) {
        try { await P.finalizar(id, { base: P.baseUrl(req) }); ok++; } catch (e) { console.error(`Assinatura: selo do documento ${id} falhou:`, e.message); }
      }
      auditLog('ASSINATURA_SELAR_PRONTOS', req.user.id, { total: ids.length, selados: ok });
      req.flash(ok === ids.length ? 'success' : 'warning', `${ok} de ${ids.length} documento(s) selado(s).`);
      res.redirect('/assinatura-digital/certificado');
    } catch (err) { falhar(req, res, err, '/assinatura-digital/certificado'); }
  },
};

module.exports = AssinaturaDigitalController;
