const { query } = require('../config/database');
const GovBr = require('../services/GovBrAssinaturaService');
const { auditLog } = require('../utils/logger');
const path  = require('path');
const fs    = require('fs');

/* Pasta onde ficam os PDFs materializados para assinatura gov.br */
const PDF_DIR = path.join(__dirname, '..', 'public', 'documentos');
/* Pasta usada pelo download de documentos gerados (DocumentoPDFController) */
const GERADOS_DIR = path.join(__dirname, '..', 'uploads', 'documentos-gerados');

/* ─────────────────────────────────────────────────────────────── */

function credenciaisConfiguradas() {
  return !!(
    process.env.GOVBR_ASSINATURA_CLIENT_ID &&
    process.env.GOVBR_ASSINATURA_CLIENT_SECRET &&
    process.env.GOVBR_ASSINATURA_REDIRECT_URI
  );
}

/* Página do documento — a rota real é /assinaturas/documento/:id (antes os
   redirects iam para /assinaturas/:id, que não existe) */
function urlDocumento(documentoId, { success, error } = {}) {
  const id = parseInt(documentoId, 10);
  const base = Number.isNaN(id) ? '/documentos-pdf/historico' : `/assinaturas/documento/${id}`;
  const qs = new URLSearchParams();
  if (success) qs.set('success', success);
  if (error) qs.set('error', error);
  const s = qs.toString();
  return s ? `${base}?${s}` : base;
}

/* Documento gerado acessível ao usuário: precisa ser de uma unidade com a qual
   ele tem vínculo (admin: todas). Documento sem unidade só o admin vê. As
   colunas reais são caminho_arquivo / gerado_em / gerado_por — o código antigo
   consultava arquivo_path / criado_em / usuario_id e quebrava sempre. */
async function carregarDocumento(req, documentoId) {
  const id = parseInt(documentoId, 10);
  if (Number.isNaN(id)) return null;
  const ehAdmin = req.user && req.user.perfil === 'admin';
  const permitidas = (req.unidadesPermitidas || []).map(Number);
  const r = await query(
    `SELECT dg.id, dg.titulo, dg.nome_arquivo, dg.caminho_arquivo, dg.gerado_em, dg.unidade_id,
            dg.conteudo_html, dg.processo_id,
            u.nome AS criado_por
     FROM documentos_gerados dg
     LEFT JOIN usuarios u ON u.id = dg.gerado_por
     WHERE dg.id = $1
       AND ($2::boolean OR dg.unidade_id = ANY($3::int[]))`,
    [id, ehAdmin, permitidas]
  );
  return r.rows[0] || null;
}

/* Arquivo PDF do documento. O gerador só envia o PDF para download e não o
   grava em disco; para assinar é preciso um arquivo fixo (o hash assinado tem
   de corresponder ao arquivo guardado). Se ainda não existe, é gerado uma vez a
   partir do HTML armazenado e gravado — as próximas assinaturas usam o mesmo. */
async function obterArquivoPdf(documento) {
  const nome = path.basename(documento.caminho_arquivo || documento.nome_arquivo || '');
  if (!nome || !/\.pdf$/i.test(nome)) return null;

  for (const dir of [PDF_DIR, GERADOS_DIR]) {
    const candidato = path.join(dir, nome);
    if (candidato.startsWith(dir + path.sep) && fs.existsSync(candidato)) return candidato;
  }
  if (!documento.conteudo_html) return null;

  const { gerarPDF } = require('../utils/pdfGeneratorAdvanced');
  const resultado = await gerarPDF({ templateHTML: documento.conteudo_html, variaveis: {}, retornarBuffer: true });
  if (!fs.existsSync(PDF_DIR)) fs.mkdirSync(PDF_DIR, { recursive: true });
  const destino = path.join(PDF_DIR, nome);
  fs.writeFileSync(destino, resultado.buffer);
  return destino;
}

/* Assinatura gov.br/simples com o documento ao qual pertence, filtrada pelas
   unidades do usuário */
async function carregarAssinatura(req, assinaturaId) {
  const id = parseInt(assinaturaId, 10);
  if (Number.isNaN(id)) return null;
  const ehAdmin = req.user && req.user.perfil === 'admin';
  const permitidas = (req.unidadesPermitidas || []).map(Number);
  const r = await query(
    `SELECT a.id, a.documento_id, a.govbr_pkcs7_path
     FROM assinaturas_digitais a
     JOIN documentos_gerados dg ON dg.id = a.documento_id
     WHERE a.id = $1
       AND ($2::boolean OR dg.unidade_id = ANY($3::int[]))`,
    [id, ehAdmin, permitidas]
  );
  return r.rows[0] || null;
}

class AssinaturaController {

  /* ── Lista assinaturas de um documento ── */
  static async index(req, res) {
    try {
      const documento = await carregarDocumento(req, req.params.documentoId);
      if (!documento) {
        return res.status(404).render('error', { title: 'Erro - DataFlow', message: 'Documento não encontrado', user: req.user });
      }

      const assinResult = await query(
        `SELECT a.*, u.nome AS assinante_nome, u.email AS assinante_email
         FROM assinaturas_digitais a
         LEFT JOIN usuarios u ON u.id = a.usuario_id
         WHERE a.documento_id = $1
         ORDER BY a.assinado_em DESC`,
        [documento.id]
      );

      res.render('assinaturas/index', {
        title: 'Assinaturas Digitais',
        user: req.user,
        documento: { ...documento, conteudo_html: undefined, criado_em: documento.gerado_em },
        assinaturas: assinResult.rows,
        credenciaisConfiguradas: credenciaisConfiguradas(),
        success: req.query.success || null,
        error: req.query.error || null,
      });
    } catch (err) {
      console.error('AssinaturaController.index:', err);
      res.status(500).render('error', { title: 'Erro - DataFlow', message: 'Erro ao carregar assinaturas', user: req.user });
    }
  }

  /* ── Inicia fluxo OAuth2 gov.br ── */
  static async iniciarGovBr(req, res) {
    const { documentoId } = req.params;
    try {
      // Sem credenciais o fluxo OAuth não tem como funcionar: fica desligado
      if (!credenciaisConfiguradas()) {
        return res.redirect(urlDocumento(documentoId, { error: 'Credenciais gov.br não configuradas' }));
      }

      const doc = await carregarDocumento(req, documentoId);
      if (!doc) return res.status(404).render('error', { title: 'Erro - DataFlow', message: 'Documento não encontrado', user: req.user });

      /* Gera state e salva na sessão */
      const { url, state } = GovBr.redirectUrl(doc.id, 'sign');
      req.session.govbrState = state;
      req.session.govbrDocumentoId = doc.id;

      auditLog('ASSINATURA_GOVBR_INICIO', req.user.id, { documentoId: doc.id, ip: req.ip });

      res.redirect(url);
    } catch (err) {
      console.error('AssinaturaController.iniciarGovBr:', err);
      res.redirect(urlDocumento(documentoId, { error: 'Erro ao iniciar assinatura' }));
    }
  }

  /* ── Callback OAuth2 gov.br ── */
  static async callbackGovBr(req, res) {
    const { code, state, error: oauthError } = req.query;

    /* O documento vem da sessão (definida no início do fluxo), não do state
       devolvido pela URL */
    const documentoId = req.session.govbrDocumentoId;

    if (!documentoId) {
      return res.redirect('/documentos-pdf/historico');
    }

    if (oauthError) {
      auditLog('ASSINATURA_GOVBR_CANCELADA', req.user?.id, { documentoId, oauthError: String(oauthError).slice(0, 100) });
      return res.redirect(urlDocumento(documentoId, { error: 'Autorização cancelada pelo usuário' }));
    }

    /* Valida state da sessão */
    if (!req.session.govbrState || req.session.govbrState !== state) {
      return res.redirect(urlDocumento(documentoId, { error: 'Estado inválido, tente novamente' }));
    }

    try {
      if (!credenciaisConfiguradas()) {
        return res.redirect(urlDocumento(documentoId, { error: 'Credenciais gov.br não configuradas' }));
      }

      const documento = await carregarDocumento(req, documentoId);
      if (!documento) return res.status(404).render('error', { title: 'Erro - DataFlow', message: 'Documento não encontrado', user: req.user });

      /* Passo 2: access token */
      const tokenData = await GovBr.exchangeCode(code);
      const accessToken = tokenData.access_token;

      /* Passo 3: certificado */
      let certificadoPem;
      try {
        certificadoPem = await GovBr.getCertificado(accessToken);
      } catch (certErr) {
        if (certErr.message === 'CONTA_BRONZE') {
          return res.redirect(urlDocumento(documentoId, {
            error: 'Conta gov.br precisa ser nível Prata ou Ouro. Acesse https://confiabilidades.acesso.gov.br/ para fazer upgrade'
          }));
        }
        throw certErr;
      }

      /* Lê (ou materializa) o arquivo PDF */
      const arquivoPath = await obterArquivoPdf(documento);
      if (!arquivoPath) {
        return res.redirect(urlDocumento(documentoId, { error: 'Arquivo PDF não encontrado' }));
      }
      const pdfBuffer = fs.readFileSync(arquivoPath);

      /* Passo 4: assinar hash */
      let pkcs7, hashBase64;
      try {
        const result = await GovBr.assinarHash(accessToken, pdfBuffer);
        pkcs7 = result.pkcs7;
        hashBase64 = result.hashBase64;
      } catch (signErr) {
        if (signErr.message === 'CONTA_BRONZE') {
          return res.redirect(urlDocumento(documentoId, { error: 'Conta gov.br precisa ser nível Prata ou Ouro' }));
        }
        throw signErr;
      }

      /* Salva arquivo .p7s ao lado do PDF */
      const p7sPath = arquivoPath.replace(/\.pdf$/i, `_govbr_${Date.now()}.p7s`);
      fs.writeFileSync(p7sPath, pkcs7);

      /* Registra no banco */
      await query(
        `INSERT INTO assinaturas_digitais
           (documento_id, usuario_id, tipo_assinatura, hash_documento,
            certificado_digital, ip_assinante, assinado_em, validado,
            govbr_pkcs7_path)
         VALUES ($1,$2,'gov_br',$3,$4,$5,NOW(),true,$6)`,
        [documento.id, req.user.id, hashBase64, certificadoPem, req.ip, path.basename(p7sPath)]
      );

      /* Limpa sessão */
      delete req.session.govbrState;
      delete req.session.govbrDocumentoId;

      auditLog('ASSINATURA_GOVBR_CONCLUIDA', req.user.id, { documentoId: documento.id, hash: hashBase64, ip: req.ip });

      res.redirect(urlDocumento(documento.id, { success: 'Documento assinado com sucesso via gov.br' }));
    } catch (err) {
      console.error('AssinaturaController.callbackGovBr:', err);
      auditLog('ASSINATURA_GOVBR_ERRO', req.user?.id, { documentoId, erro: err.message });
      res.redirect(urlDocumento(documentoId, { error: 'Erro ao processar assinatura gov.br. Tente novamente.' }));
    }
  }

  /* ── Assinatura simples (sem gov.br, apenas registro interno) ── */
  static async assinarSimples(req, res) {
    const { documentoId } = req.params;
    const { observacoes } = req.body;
    try {
      const documento = await carregarDocumento(req, documentoId);
      if (!documento) return res.status(404).render('error', { title: 'Erro - DataFlow', message: 'Documento não encontrado', user: req.user });

      /* Calcula hash do arquivo (materializado se preciso) */
      let hashBase64 = null;
      const arquivoPath = await obterArquivoPdf(documento).catch(() => null);
      if (arquivoPath) hashBase64 = GovBr.calcularHash(fs.readFileSync(arquivoPath));
      if (!hashBase64) {
        // hash_documento é obrigatório: sem arquivo, usa o HTML armazenado
        hashBase64 = require('crypto').createHash('sha256').update(documento.conteudo_html || String(documento.id)).digest('base64');
      }

      await query(
        `INSERT INTO assinaturas_digitais
           (documento_id, usuario_id, tipo_assinatura, hash_documento,
            ip_assinante, assinado_em, validado, observacoes)
         VALUES ($1,$2,'simples',$3,$4,NOW(),true,$5)`,
        [documento.id, req.user.id, hashBase64, req.ip, observacoes ? String(observacoes).slice(0, 2000) : null]
      );

      auditLog('ASSINATURA_SIMPLES', req.user.id, { documentoId: documento.id, ip: req.ip });

      res.redirect(urlDocumento(documento.id, { success: 'Assinatura simples registrada com sucesso' }));
    } catch (err) {
      console.error('AssinaturaController.assinarSimples:', err);
      res.redirect(urlDocumento(documentoId, { error: 'Erro ao registrar assinatura' }));
    }
  }

  /* ── Download do .p7s ── */
  static async downloadP7s(req, res) {
    try {
      const assinatura = await carregarAssinatura(req, req.params.assinaturaId);
      if (!assinatura || !assinatura.govbr_pkcs7_path) {
        return res.status(404).send('Arquivo não encontrado');
      }
      const filePath = path.join(PDF_DIR, path.basename(assinatura.govbr_pkcs7_path));
      if (!fs.existsSync(filePath)) return res.status(404).send('Arquivo não encontrado');
      res.download(filePath);
    } catch (err) {
      console.error('AssinaturaController.downloadP7s:', err);
      res.status(500).send('Erro ao baixar arquivo');
    }
  }

  /* ── Remove assinatura (somente admin/gestor) ── */
  static async remover(req, res) {
    try {
      const assinatura = await carregarAssinatura(req, req.params.assinaturaId);
      if (!assinatura) return res.status(404).render('error', { title: 'Erro - DataFlow', message: 'Assinatura não encontrada', user: req.user });
      await query('DELETE FROM assinaturas_digitais WHERE id = $1', [assinatura.id]);
      auditLog('ASSINATURA_REMOVIDA', req.user.id, { assinaturaId: assinatura.id, documentoId: assinatura.documento_id, ip: req.ip });
      res.redirect(urlDocumento(assinatura.documento_id, { success: 'Assinatura removida' }));
    } catch (err) {
      console.error('AssinaturaController.remover:', err);
      res.redirect('/documentos-pdf/historico');
    }
  }
}

module.exports = AssinaturaController;
