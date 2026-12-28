// Assinatura digital — pessoas de fora da instituição.
//
// Externo cadastrado: link /assinar/:token + CPF + senha (bcrypt, mostrada uma
// vez) → JWT público de 4 h com segredo próprio → assina todos os seus campos.
// Externo "em aberto": link /assinar-aberto/:token → nome, CPF e e-mail →
// código de 6 dígitos por e-mail (15 min, 5 tentativas, uso único) → assina.
// Sem SMTP o fluxo em aberto fica bloqueado.

const bcrypt = require('bcryptjs');
const { query, transaction } = require('../../config/database');
const C = require('./cripto');
const email = require('./email');
const P = require('./pdfs');
const { localizarIp } = require('./geo');

const { ErroAssinatura } = P;

// ── Cadastro ────────────────────────────────────────────────────────────────
function validarDados(d) {
  const nome = String(d.nome || '').trim().slice(0, 200);
  const cpf = C.soDigitos(d.cpf);
  const em = String(d.email || '').trim().toLowerCase();
  if (nome.length < 3) throw new ErroAssinatura(400, 'Informe o nome completo.');
  if (!C.cpfValido(cpf)) throw new ErroAssinatura(400, 'CPF inválido.');
  if (em && !C.emailValido(em)) throw new ErroAssinatura(400, 'E-mail inválido.');
  return {
    nome, cpf, email: em || null,
    telefone: String(d.telefone || '').trim().slice(0, 30) || null,
    cargo: String(d.cargo || '').trim().slice(0, 120) || null,
  };
}

async function listar({ incluirInativos = false } = {}) {
  const r = await query(`SELECT * FROM assin_externo ${incluirInativos ? '' : 'WHERE ativo'} ORDER BY ativo DESC, nome`);
  return r.rows;
}

async function salvar(id, dados, usuario) {
  const d = validarDados(dados);
  try {
    if (id) {
      const r = await query(
        'UPDATE assin_externo SET nome=$2, cpf=$3, email=$4, telefone=$5, cargo=$6, ativo=$7 WHERE id=$1 RETURNING *',
        [id, d.nome, d.cpf, d.email, d.telefone, d.cargo, dados.ativo === undefined ? true : Boolean(dados.ativo) && dados.ativo !== 'false']
      );
      if (!r.rowCount) throw new ErroAssinatura(404, 'Externo não encontrado.');
      return r.rows[0];
    }
    const r = await query(
      'INSERT INTO assin_externo (nome, cpf, email, telefone, cargo, criado_por) VALUES ($1,$2,$3,$4,$5,$6) RETURNING *',
      [d.nome, d.cpf, d.email, d.telefone, d.cargo, usuario ? usuario.id : null]
    );
    return r.rows[0];
  } catch (e) {
    if (e.code === '23505') throw new ErroAssinatura(409, 'Já existe um externo com este CPF.');
    throw e;
  }
}

// ── Externo cadastrado ──────────────────────────────────────────────────────
async function acessoPorToken(token) {
  if (!/^[A-Za-z0-9_-]{20,64}$/.test(String(token || ''))) return null;
  const r = await query(
    `SELECT a.*, e.nome AS externo_nome, e.cpf AS externo_cpf
       FROM assin_externo_acesso a JOIN assin_externo e ON e.id = a.externo_id
      WHERE a.token = $1`, [token]);
  return r.rows[0] || null;
}

// CPF + senha → JWT público. Erro sempre genérico.
async function login(token, cpf, senha) {
  const acesso = await acessoPorToken(token);
  const generico = new ErroAssinatura(401, 'CPF ou senha inválidos.');
  if (!acesso || !acesso.ativo || !acesso.senha_hash) throw generico;
  if (C.soDigitos(cpf) !== String(acesso.externo_cpf).trim()) throw generico;
  const s = String(senha || '').trim();
  const ok = await bcrypt.compare(s, acesso.senha_hash) || await bcrypt.compare(s.toUpperCase(), acesso.senha_hash);
  if (!ok) throw generico;
  return C.emitirTokenPublico({ type: 'externo', acessoId: acesso.id, pdfId: acesso.pdf_id, externoId: acesso.externo_id });
}

// Confere o JWT público contra o token do link. Devolve o acesso ou lança 401.
async function acessoAutenticado(token, jwtPublico) {
  const p = C.verificarTokenPublico(jwtPublico);
  const acesso = p ? await acessoPorToken(token) : null;
  if (!acesso || !acesso.ativo || acesso.id !== p.acessoId || acesso.pdf_id !== p.pdfId || acesso.externo_id !== p.externoId) {
    throw new ErroAssinatura(401, 'Sessão expirada. Entre novamente com CPF e senha.');
  }
  return acesso;
}

// ── Externo em aberto ───────────────────────────────────────────────────────
async function campoAberto(token) {
  if (!/^[0-9a-f]{48}$/.test(String(token || ''))) return null;
  const r = await query(
    `SELECT c.*, p.titulo, p.status AS pdf_status, p.paginas, p.criado_em AS pdf_criado_em, p.criado_por_nome
       FROM assin_campo c JOIN assin_pdf p ON p.id = c.pdf_id
      WHERE c.tipo = 'aberto' AND c.token_aberto = $1`, [token]);
  return r.rows[0] || null;
}

async function enviarCodigo(token, dados, req) {
  if (!email.disponivel()) throw new ErroAssinatura(503, 'A assinatura por link em aberto está indisponível: o envio de e-mail ainda não foi configurado.');
  const campo = await campoAberto(token);
  if (!campo) throw new ErroAssinatura(404, 'Link de assinatura inválido.');
  if (campo.pdf_status !== 'pendente') throw new ErroAssinatura(409, 'O documento não está aguardando assinaturas.');
  if (campo.status === 'assinado') throw new ErroAssinatura(409, 'Este campo já foi assinado.');
  const d = validarDados(dados);
  if (!d.email) throw new ErroAssinatura(400, 'Informe o e-mail.');

  const codigo = C.gerarCodigoEmail();
  const ins = await query(
    `INSERT INTO assin_codigo_email (campo_id, nome, cpf, email, codigo_hash, expira_em, ip, user_agent)
     VALUES ($1, $2, $3, $4, $5, NOW() + ($6 || ' milliseconds')::interval, $7, $8)
     RETURNING id, expira_em`,
    [campo.id, d.nome, d.cpf, d.email, await bcrypt.hash(codigo, 8), String(C.VALIDADE_CODIGO_MS), C.ipDaRequisicao(req), C.userAgentDe(req)]
  );
  try {
    await email.enviarCodigo({ para: d.email, nome: d.nome, codigo, titulo: campo.titulo });
  } catch (e) {
    console.error('Assinatura: envio do código falhou:', e.message);
    await query('UPDATE assin_codigo_email SET usado_em = NOW() WHERE id = $1', [ins.rows[0].id]);
    throw new ErroAssinatura(502, 'Não foi possível enviar o e-mail. Confira o endereço e tente de novo.');
  }
  return { desafioId: ins.rows[0].id, email: C.mascararEmail(d.email), expiraEm: ins.rows[0].expira_em };
}

async function assinarAberto(token, { desafioId, codigo, cargo, concorda = true, observacao = null }, req) {
  const campo = await campoAberto(token);
  if (!campo) throw new ErroAssinatura(404, 'Link de assinatura inválido.');
  const local = await localizarIp(C.ipDaRequisicao(req));

  const r = await transaction(async (c) => {
    const desafio = (await c.query(
      'SELECT * FROM assin_codigo_email WHERE id = $1 AND campo_id = $2 FOR UPDATE',
      [parseInt(desafioId, 10) || 0, campo.id])).rows[0];
    const estado = C.estadoDesafio(desafio);
    const msg = {
      inexistente: 'Peça um novo código.', usado: 'Este código já foi usado. Peça um novo.',
      bloqueado: 'Tentativas esgotadas. Peça um novo código.', expirado: 'O código expirou. Peça um novo.',
    };
    if (estado !== 'ok') return { erro: new ErroAssinatura(400, msg[estado]) };
    if (!(await bcrypt.compare(String(codigo || '').trim(), desafio.codigo_hash))) {
      // Só código errado conta tentativa (e fica gravado mesmo com o erro)
      await c.query('UPDATE assin_codigo_email SET tentativas = tentativas + 1 WHERE id = $1', [desafio.id]);
      const restam = C.MAX_TENTATIVAS - desafio.tentativas - 1;
      return { erro: new ErroAssinatura(400, restam > 0 ? `Código incorreto. Restam ${restam} tentativa(s).` : 'Código incorreto. Tentativas esgotadas: peça um novo código.') };
    }
    const consumido = await c.query('UPDATE assin_codigo_email SET usado_em = NOW() WHERE id = $1 AND usado_em IS NULL', [desafio.id]);
    if (!consumido.rowCount) return { erro: new ErroAssinatura(409, 'Este código já foi usado.') };

    const pdf = (await c.query('SELECT status FROM assin_pdf WHERE id = $1', [campo.pdf_id])).rows[0];
    if (!pdf || pdf.status !== 'pendente') throw new ErroAssinatura(409, 'O documento não está aguardando assinaturas.');
    if (!concorda && !String(observacao || '').trim()) throw new ErroAssinatura(400, 'Informe o motivo da discordância.');
    // Nome e CPF vêm do desafio (o que recebeu o código), não do corpo desta chamada
    const [g] = await P.registrar(c, [campo.id], {
      pdfId: campo.pdf_id, concorda, observacao, nome: desafio.nome, cpf: desafio.cpf,
      cargo: String(cargo || '').trim().slice(0, 120) || null, email: desafio.email, emailVerificadoEm: new Date(),
      ip: C.ipDaRequisicao(req), userAgent: C.userAgentDe(req), local,
    });
    return { codigo: g.codigo_verificacao };
  });
  if (r.erro) throw r.erro;
  if (concorda) await P.gerarVersao(campo.pdf_id, { base: P.baseUrl(req), motivo: 'Assinatura de externo (em aberto)' }).catch(e => console.error('Assinatura: selo falhou (assinatura preservada):', e.message));
  return r;
}

module.exports = { validarDados, listar, salvar, acessoPorToken, login, acessoAutenticado, campoAberto, enviarCodigo, assinarAberto };
