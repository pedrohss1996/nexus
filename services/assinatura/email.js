// Assinatura digital — envio de e-mail (código do fluxo "em aberto").
//
// Configuração por variáveis de ambiente:
//   SMTP_HOST, SMTP_PORT (587), SMTP_USER, SMTP_PASS, SMTP_FROM, SMTP_SECURE (true p/ 465)
// Sem SMTP_HOST e SMTP_FROM o envio fica indisponível e o fluxo em aberto é
// bloqueado: sem e-mail verificado não há como identificar quem assinou.

const nodemailer = require('nodemailer');
const { TEXTO_LEGAL } = require('./carimbo');

let transporte = null;

function disponivel() {
  return Boolean(process.env.SMTP_HOST && process.env.SMTP_FROM);
}

function obterTransporte() {
  if (!disponivel()) return null;
  if (!transporte) {
    const porta = parseInt(process.env.SMTP_PORT, 10) || 587;
    transporte = nodemailer.createTransport({
      host: process.env.SMTP_HOST,
      port: porta,
      secure: process.env.SMTP_SECURE ? process.env.SMTP_SECURE === 'true' : porta === 465,
      auth: process.env.SMTP_USER ? { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS || '' } : undefined,
      connectionTimeout: 15000,
      greetingTimeout: 10000,
      socketTimeout: 20000,
    });
  }
  return transporte;
}

const esc = (v) => String(v == null ? '' : v)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

async function enviarCodigo({ para, nome, codigo, titulo }) {
  const t = obterTransporte();
  if (!t) {
    const err = new Error('Envio de e-mail não configurado.');
    err.status = 503;
    throw err;
  }
  const texto = [
    `Olá, ${nome}.`,
    '',
    `Seu código para assinar o documento "${titulo}" é: ${codigo}`,
    'Ele vale por 15 minutos e só pode ser usado uma vez.',
    '',
    `${TEXTO_LEGAL}.`,
    'Se você não pediu este código, ignore este e-mail.',
  ].join('\n');
  const html = `<p>Olá, ${esc(nome)}.</p>`
    + `<p>Seu código para assinar o documento <strong>${esc(titulo)}</strong> é:</p>`
    + `<p style="font-size:24px;font-weight:bold;letter-spacing:4px">${esc(codigo)}</p>`
    + '<p>Ele vale por 15 minutos e só pode ser usado uma vez.</p>'
    + `<p style="color:#666;font-size:12px">${esc(TEXTO_LEGAL)}.<br>Se você não pediu este código, ignore este e-mail.</p>`;
  await t.sendMail({
    from: process.env.SMTP_FROM,
    to: para,
    subject: `Código de assinatura: ${codigo}`,
    text: texto,
    html,
  });
}

module.exports = { disponivel, enviarCodigo };
