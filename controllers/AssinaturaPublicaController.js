// Assinatura digital — páginas públicas (sem login do Nexus)
//   /assinar/:token          externo cadastrado (CPF + senha)
//   /assinar-aberto/:token   externo em aberto (código por e-mail)
//   /verificar-assinatura    verificação por código ou por arquivo
//
// A sessão do externo é um JWT público (segredo próprio, 4 h) num cookie
// httpOnly restrito ao caminho do próprio link.

const multer = require('multer');
const P = require('../services/assinatura/pdfs');
const E = require('../services/assinatura/externos');
const V = require('../services/assinatura/verificacao');
const email = require('../services/assinatura/email');
const { mascararCpf } = require('../services/assinatura/cripto');
const { auditLog } = require('../utils/logger');

const { ErroAssinatura } = P;
const COOKIE = 'assin_pub';

const uploadVerificar = multer({ storage: multer.memoryStorage(), limits: { fileSize: 30 * 1024 * 1024 } }).single('arquivo');

function semCache(res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Robots-Tag', 'noindex');
}

function enviarPdf(res, bytes, nome) {
  semCache(res);
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Disposition', `inline; filename="${String(nome || 'documento').replace(/[^\w\- .]/g, '_').slice(0, 100)}.pdf"`);
  res.send(bytes);
}

function erroJson(res, err) {
  const conhecido = err instanceof ErroAssinatura;
  if (!conhecido) console.error('Assinatura (pública):', err);
  res.status(conhecido ? err.status : 500).json({ success: false, message: conhecido ? err.message : 'Não foi possível concluir. Tente novamente.' });
}

const naoEncontrado = (res) => res.status(404).render('assinatura-digital/publico/mensagem', {
  title: 'Link inválido', titulo: 'Link inválido', mensagem: 'Este link de assinatura não existe ou foi desativado. Fale com quem enviou o documento.',
});

const cookieOpts = (token) => ({
  httpOnly: true, sameSite: 'lax', secure: process.env.NODE_ENV === 'production',
  path: `/assinar/${token}`, maxAge: 4 * 60 * 60 * 1000,
});

async function acessoDaSessao(req) {
  try {
    return await E.acessoAutenticado(req.params.token, req.cookies && req.cookies[COOKIE]);
  } catch (_) {
    return null;
  }
}

function camposVisiveis(campos) {
  return campos.map(c => ({
    id: c.id, pagina: c.pagina, normX: c.norm_x, normY: c.norm_y, normW: c.norm_w, normH: c.norm_h,
    status: c.status, tipo: c.tipo, externoId: c.externo_id,
  }));
}

const AssinaturaPublicaController = {
  uploadVerificar,

  // ── Externo cadastrado ──
  async externoPagina(req, res) {
    try {
      semCache(res);
      const acesso = await E.acessoPorToken(req.params.token);
      if (!acesso || !acesso.ativo) return naoEncontrado(res);
      const pdf = await P.obter(acesso.pdf_id);
      if (!pdf || ['cancelado'].includes(pdf.status)) return naoEncontrado(res);
      const logado = await acessoDaSessao(req);
      const meus = logado ? pdf.campos.filter(c => Number(c.externo_id) === Number(acesso.externo_id)) : [];
      res.render('assinatura-digital/publico/externo', {
        title: `Assinar: ${pdf.titulo}`, token: req.params.token, logado: Boolean(logado), pdf,
        nome: logado ? acesso.externo_nome : null, meus,
        pendentes: meus.filter(c => c.status !== 'assinado').length,
        campos: logado ? camposVisiveis(meus) : [], STATUS: P.STATUS_DESCRICAO,
        flash: res.locals.flash || {},
      });
    } catch (err) {
      console.error('Assinatura (pública):', err);
      res.status(500).render('assinatura-digital/publico/mensagem', { title: 'Erro', titulo: 'Erro', mensagem: 'Não foi possível abrir o documento. Tente novamente.' });
    }
  },

  async externoLogin(req, res) {
    const voltar = `/assinar/${encodeURIComponent(req.params.token)}`;
    try {
      const jwt = await E.login(req.params.token, req.body.cpf, req.body.senha);
      res.cookie(COOKIE, jwt, cookieOpts(req.params.token));
      res.redirect(voltar);
    } catch (err) {
      req.flash('error', err instanceof ErroAssinatura ? err.message : 'Não foi possível entrar.');
      res.redirect(voltar);
    }
  },

  async externoSair(req, res) {
    res.clearCookie(COOKIE, { path: `/assinar/${req.params.token}` });
    res.redirect(`/assinar/${encodeURIComponent(req.params.token)}`);
  },

  async externoArquivo(req, res) {
    try {
      const acesso = await acessoDaSessao(req);
      if (!acesso) return res.status(401).send('Entre com CPF e senha.');
      const pdf = await P.obter(acesso.pdf_id);
      enviarPdf(res, await P.arquivoAtual(pdf, P.baseUrl(req)), pdf.titulo);
    } catch (err) { erroJson(res, err); }
  },

  async externoAssinar(req, res) {
    const voltar = `/assinar/${encodeURIComponent(req.params.token)}`;
    try {
      const acesso = await acessoDaSessao(req);
      if (!acesso) throw new ErroAssinatura(401, 'Sessão expirada. Entre novamente com CPF e senha.');
      const concorda = req.body.concorda !== 'false';
      const resultado = await P.assinarComoExterno(acesso, req, { concorda, observacao: req.body.observacao });
      auditLog(concorda ? 'ASSINATURA_EXTERNO_ASSINOU' : 'ASSINATURA_EXTERNO_DISCORDOU', null, { pdfId: acesso.pdf_id, externoId: acesso.externo_id, codigos: resultado.codigos });
      req.flash('success', concorda ? `Documento assinado. Código de verificação: ${resultado.codigos.join(', ')}` : 'Sua discordância foi registrada.');
      res.redirect(voltar);
    } catch (err) {
      req.flash('error', err instanceof ErroAssinatura ? err.message : 'Não foi possível assinar. Tente novamente.');
      if (!(err instanceof ErroAssinatura)) console.error('Assinatura (pública):', err);
      res.redirect(voltar);
    }
  },

  // ── Externo em aberto ──
  async abertoPagina(req, res) {
    try {
      semCache(res);
      const campo = await E.campoAberto(req.params.token);
      if (!campo || campo.pdf_status === 'cancelado') return naoEncontrado(res);
      res.render('assinatura-digital/publico/aberto', {
        title: `Assinar: ${campo.titulo}`, token: req.params.token, campo,
        campos: camposVisiveis([campo]), emailDisponivel: email.disponivel(),
        cpfMascarado: mascararCpf(campo.assinado_por_cpf), STATUS: P.STATUS_DESCRICAO,
      });
    } catch (err) {
      console.error('Assinatura (pública):', err);
      res.status(500).render('assinatura-digital/publico/mensagem', { title: 'Erro', titulo: 'Erro', mensagem: 'Não foi possível abrir o documento. Tente novamente.' });
    }
  },

  async abertoArquivo(req, res) {
    try {
      const campo = await E.campoAberto(req.params.token);
      if (!campo || campo.pdf_status === 'cancelado') return res.status(404).send('Link inválido.');
      const pdf = await P.obter(campo.pdf_id);
      enviarPdf(res, await P.arquivoAtual(pdf, P.baseUrl(req)), pdf.titulo);
    } catch (err) { erroJson(res, err); }
  },

  async abertoCodigo(req, res) {
    try {
      res.json({ success: true, ...(await E.enviarCodigo(req.params.token, req.body || {}, req)) });
    } catch (err) { erroJson(res, err); }
  },

  async abertoAssinar(req, res) {
    try {
      const b = req.body || {};
      const concorda = !(b.concorda === false || b.concorda === 'false');
      const r = await E.assinarAberto(req.params.token, { desafioId: b.desafioId, codigo: b.codigo, cargo: b.cargo, concorda, observacao: b.observacao }, req);
      auditLog(concorda ? 'ASSINATURA_ABERTO_ASSINOU' : 'ASSINATURA_ABERTO_DISCORDOU', null, { token: req.params.token.slice(0, 8), codigo: r.codigo });
      res.json({ success: true, ...r });
    } catch (err) { erroJson(res, err); }
  },

  // ── Verificação ──
  async verificarPagina(req, res) {
    try {
      semCache(res);
      const resultado = req.params.codigo ? await V.porCodigo(req.params.codigo) : null;
      res.render('assinatura-digital/publico/verificar', { title: 'Verificar assinatura', resultado, codigo: req.params.codigo || '' });
    } catch (err) {
      console.error('Verificação:', err);
      res.status(500).render('assinatura-digital/publico/mensagem', { title: 'Erro', titulo: 'Erro', mensagem: 'Não foi possível verificar agora. Tente novamente.' });
    }
  },

  // POST /verificar-assinatura — JSON { sha256 } | { codigo } ou multipart com o PDF
  async verificar(req, res) {
    try {
      semCache(res);
      let r;
      if (req.file) r = await V.porHash(V.shaDeBytes(req.file.buffer));
      else if (req.body && req.body.sha256) r = await V.porHash(req.body.sha256);
      else if (req.body && req.body.codigo) r = await V.porCodigo(req.body.codigo);
      else throw new ErroAssinatura(400, 'Informe o código ou o arquivo.');
      res.json(r);
    } catch (err) { erroJson(res, err); }
  },
};

module.exports = AssinaturaPublicaController;
