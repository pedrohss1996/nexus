// Assinatura digital — funções puras de segurança: senhas, códigos, tokens,
// máscaras, cifra da senha do certificado, JWT do portal público e IP.
//
// Nada aqui acessa banco ou rede; tudo é testado em tests/assinaturaCripto.test.js.

const crypto = require('crypto');
const jwt = require('jsonwebtoken');

// Alfabeto da senha do externo: sem 0/O, 1/I/L (evita erro de digitação)
const ALFABETO_SENHA = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

// Senha de 8 caracteres para o externo cadastrado (mostrada uma única vez)
function gerarSenha(tamanho = 8) {
  let s = '';
  for (let i = 0; i < tamanho; i++) s += ALFABETO_SENHA[crypto.randomInt(ALFABETO_SENHA.length)];
  return s;
}

// Código de 6 dígitos enviado por e-mail no fluxo "em aberto"
function gerarCodigoEmail() {
  return String(crypto.randomInt(0, 10 ** 6)).padStart(6, '0');
}

// Código de verificação impresso no carimbo (16 hex maiúsculos, único no banco)
function gerarCodigoVerificacao(pdfId, campoId, ip) {
  return crypto
    .createHash('sha256')
    .update(`${pdfId}:${campoId}:${ip || ''}:${Date.now()}:${crypto.randomBytes(8).toString('hex')}`)
    .digest('hex')
    .slice(0, 16)
    .toUpperCase();
}

// Token do link do externo cadastrado: 24 bytes em base64url (/assinar/:token)
const tokenAcessoExterno = () => crypto.randomBytes(24).toString('base64url');
// Token do link "em aberto": 48 hex, um por campo (/assinar-aberto/:token)
const tokenAberto = () => crypto.randomBytes(24).toString('hex');

const sha256 = (dados) => crypto.createHash('sha256').update(dados).digest('hex');

const soDigitos = (v) => String(v == null ? '' : v).replace(/\D/g, '');

// CPF com 11 dígitos e dígitos verificadores corretos
function cpfValido(cpf) {
  const d = soDigitos(cpf);
  if (d.length !== 11 || /^(\d)\1{10}$/.test(d)) return false;
  const dv = (n) => {
    let soma = 0;
    for (let i = 0; i < n; i++) soma += Number(d[i]) * (n + 1 - i);
    const r = (soma * 10) % 11;
    return r === 10 ? 0 : r;
  };
  return dv(9) === Number(d[9]) && dv(10) === Number(d[10]);
}

// CPF mascarado: só os 6 dígitos do meio aparecem (***.123.456-**)
function mascararCpf(cpf) {
  const d = soDigitos(cpf);
  if (d.length !== 11) return '';
  return `***.${d.slice(3, 6)}.${d.slice(6, 9)}-**`;
}

function formatarCpf(cpf) {
  const d = soDigitos(cpf);
  return d.length === 11 ? `${d.slice(0, 3)}.${d.slice(3, 6)}.${d.slice(6, 9)}-${d.slice(9)}` : '';
}

function emailValido(email) {
  const e = String(email || '').trim();
  return e.length <= 200 && /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(e);
}

// E-mail mascarado: primeira e última letra do usuário (f***o@dominio.com)
function mascararEmail(email) {
  const e = String(email || '').trim();
  const arroba = e.lastIndexOf('@');
  if (arroba < 1) return '';
  const usuario = e.slice(0, arroba);
  const dominio = e.slice(arroba + 1);
  const meio = usuario.length <= 2 ? usuario[0] + '***' : `${usuario[0]}***${usuario[usuario.length - 1]}`;
  return `${meio}@${dominio}`;
}

// Código de verificação digitado: maiúsculo, só hex, 8 a 64 caracteres
function normalizarCodigo(codigo) {
  const c = String(codigo || '').trim().toUpperCase();
  return /^[A-F0-9]{8,64}$/.test(c) ? c : null;
}

// ── Cifra da senha do certificado (AES-256-GCM, iv(12)|tag(16)|cifra em hex) ──
// A chave vem de ASSINATURA_CHAVE (recomendado); sem ela, é derivada do
// JWT_SECRET com um rótulo próprio, para não reaproveitar o segredo cru.
function chaveCifra(segredo = process.env.ASSINATURA_CHAVE) {
  if (segredo) return crypto.createHash('sha256').update(String(segredo)).digest();
  const base = process.env.JWT_SECRET;
  if (!base) throw new Error('ASSINATURA_CHAVE ou JWT_SECRET precisa estar configurado.');
  return crypto.createHmac('sha256', base).update('nexus:assinatura-cert-key:v1').digest();
}

function cifrar(texto, chave = chaveCifra()) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', chave, iv);
  const cifra = Buffer.concat([c.update(String(texto), 'utf8'), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), cifra]).toString('hex');
}

function decifrar(hex, chave = chaveCifra()) {
  const b = Buffer.from(String(hex), 'hex');
  if (b.length < 28) throw new Error('Cifra inválida.');
  const d = crypto.createDecipheriv('aes-256-gcm', chave, b.subarray(0, 12));
  d.setAuthTag(b.subarray(12, 28));
  return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8');
}

// ── JWT do portal público (externos) ──
// Segredo DIFERENTE do JWT dos funcionários: um token público nunca verifica
// nas rotas internas, seja qual for o payload.
const TIPOS_PUBLICOS = new Set(['externo']);

function segredoPublico(base = process.env.JWT_SECRET) {
  if (process.env.JWT_PUBLIC_SECRET) return process.env.JWT_PUBLIC_SECRET;
  if (!base) throw new Error('JWT_SECRET não configurado.');
  return crypto.createHmac('sha256', base).update('nexus:public-portal-token:v1').digest('hex');
}

function emitirTokenPublico(payload, { segredo = segredoPublico(), expiraEm = '4h' } = {}) {
  if (!TIPOS_PUBLICOS.has(payload.type)) throw new Error('Tipo de token público desconhecido.');
  return jwt.sign(payload, segredo, { expiresIn: expiraEm, audience: 'nexus-publico' });
}

// Devolve o payload, ou null se inválido/expirado/de outro tipo
function verificarTokenPublico(token, { segredo = segredoPublico(), tipo = 'externo' } = {}) {
  try {
    const p = jwt.verify(String(token || ''), segredo, { audience: 'nexus-publico' });
    return p && p.type === tipo && TIPOS_PUBLICOS.has(p.type) ? p : null;
  } catch (_) {
    return null;
  }
}

// ── Desafio por e-mail ──
const MAX_TENTATIVAS = 5;
const VALIDADE_CODIGO_MS = 15 * 60 * 1000;

// Estado do desafio antes de conferir o código: usado | bloqueado | expirado | ok
function estadoDesafio(desafio, agora = new Date()) {
  if (!desafio) return 'inexistente';
  if (desafio.usado_em) return 'usado';
  if ((desafio.tentativas || 0) >= MAX_TENTATIVAS) return 'bloqueado';
  if (new Date(desafio.expira_em) <= agora) return 'expirado';
  return 'ok';
}

// ── IP da trilha ──
// req.ip já resolve o x-forwarded-for respeitando o "trust proxy" do app. Ler o
// 1º valor do header cru deixaria o próprio cliente escolher o IP gravado na
// assinatura; consultar um serviço de IP de saída gravaria o IP do servidor.
function ipDaRequisicao(req) {
  const ip = String(req.ip || (req.socket && req.socket.remoteAddress) || '').replace(/^::ffff:/i, '');
  return ip ? ip.slice(0, 60) : null;
}

const userAgentDe = (req) => String((req.headers && req.headers['user-agent']) || '').slice(0, 500) || null;

module.exports = {
  ALFABETO_SENHA, gerarSenha, gerarCodigoEmail, gerarCodigoVerificacao,
  tokenAcessoExterno, tokenAberto, sha256,
  soDigitos, cpfValido, mascararCpf, formatarCpf, emailValido, mascararEmail, normalizarCodigo,
  chaveCifra, cifrar, decifrar,
  segredoPublico, emitirTokenPublico, verificarTokenPublico,
  MAX_TENTATIVAS, VALIDADE_CODIGO_MS, estadoDesafio,
  ipDaRequisicao, userAgentDe,
};
