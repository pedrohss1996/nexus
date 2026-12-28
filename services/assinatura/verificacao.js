// Assinatura digital — verificação pública (sem login) e certificado institucional.
//
// Verificação por código (impresso no carimbo) ou por SHA-256 do arquivo
// (calculado no navegador). Nunca expõe IP nem user-agent; CPF mascarado.

const crypto = require('crypto');
const { query, transaction } = require('../../config/database');
const C = require('./cripto');
const P = require('./pdfs');
const { validarPfx } = require('./selo');

const NIVEL = 'Assinatura eletrônica simples (Lei 14.063/2020, art. 4º, I)';

async function montarResposta(pdfId, extra = {}) {
  const pdf = (await query('SELECT id, titulo, criado_em, criado_por_nome, status, hash_pdf FROM assin_pdf WHERE id = $1', [pdfId])).rows[0];
  if (!pdf) return { found: false };
  const campos = (await query(
    `SELECT tipo, status, assinado_por_nome, assinado_por_cpf, assinado_por_cargo, data_hora,
            email_verificado_em, observacao, codigo_verificacao
       FROM assin_campo WHERE pdf_id = $1 AND status IN ('assinado', 'discordou')
      ORDER BY data_hora, id`, [pdfId])).rows;
  const versoes = (await query('SELECT versao, sha256, criado_em, selado, motivo FROM assin_hash_pdf WHERE pdf_id = $1 ORDER BY versao', [pdfId])).rows;
  return {
    found: true,
    tipo: 'pdf',
    documento: {
      titulo: pdf.titulo, criadoEm: pdf.criado_em, criadoPorNome: pdf.criado_por_nome,
      status: pdf.status, statusDescricao: P.STATUS_DESCRICAO[pdf.status] || pdf.status,
    },
    signatarios: campos.map(c => ({
      nome: c.assinado_por_nome,
      cpf: C.mascararCpf(c.assinado_por_cpf),
      cargo: c.assinado_por_cargo,
      dataHora: c.data_hora,
      status: c.status === 'assinado' ? 'assinado' : 'nao_concordou',
      observacao: c.observacao,
      nivel: 'simples',
      nivelDescricao: NIVEL,
      tipo: c.tipo === 'aberto' ? 'externo_aberto' : c.tipo === 'externo' ? 'externo' : 'interno',
      emailVerificado: Boolean(c.email_verificado_em),
      consultado: extra.codigoConsultado ? c.codigo_verificacao === extra.codigoConsultado : false,
    })),
    hashPdf: pdf.hash_pdf ? pdf.hash_pdf.trim() : null,
    seladoInstitucional: versoes.length ? versoes[versoes.length - 1].selado : false,
    versoes: versoes.map(v => ({ versao: v.versao, sha256: v.sha256.trim(), criadoEm: v.criado_em, selado: v.selado, motivo: v.motivo })),
    ...extra,
  };
}

async function porCodigo(codigoBruto) {
  const codigo = C.normalizarCodigo(codigoBruto);
  if (!codigo) return { found: false, invalido: true };
  const r = await query('SELECT pdf_id, status FROM assin_campo WHERE codigo_verificacao = $1', [codigo]);
  if (!r.rows[0]) return { found: false, codigoConsultado: codigo };
  return montarResposta(r.rows[0].pdf_id, { codigoConsultado: codigo });
}

async function porHash(shaBruto) {
  const sha = String(shaBruto || '').trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(sha)) return { found: false, invalido: true };
  const r = await query(
    `SELECT h.pdf_id, h.versao, (SELECT max(versao) FROM assin_hash_pdf x WHERE x.pdf_id = h.pdf_id) AS atual
       FROM assin_hash_pdf h WHERE h.sha256 = $1 ORDER BY h.criado_em DESC LIMIT 1`, [sha]);
  if (!r.rows[0]) return { found: false, sha256: sha };
  return montarResposta(r.rows[0].pdf_id, { arquivo: { sha256: sha, versao: r.rows[0].versao, versaoAtual: r.rows[0].atual } });
}

const shaDeBytes = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');

// ── Certificado institucional ───────────────────────────────────────────────
async function listarCertificados() {
  const r = await query(
    `SELECT c.id, c.nome, c.sujeito, c.emissor, c.expira_em, c.ativo, c.criado_em, u.nome AS enviado_por_nome
       FROM assin_certificado c LEFT JOIN usuarios u ON u.id = c.enviado_por ORDER BY c.ativo DESC, c.criado_em DESC`);
  return r.rows;
}

// Valida, guarda o .pfx fora de pasta pública, cifra a senha e ativa (só 1 ativo)
async function salvarCertificado({ bytes, senha, nome, usuario }) {
  const v = validarPfx(bytes, senha);
  if (!v.ok) throw new P.ErroAssinatura(400, 'Certificado recusado.', { motivos: v.erros, avisos: v.avisos });
  const rel = `${crypto.randomBytes(16).toString('hex')}.pfx`;
  await P.gravarArquivo(rel, bytes, P.PASTA_CERTS);
  await transaction(async (c) => {
    await c.query('UPDATE assin_certificado SET ativo = FALSE WHERE ativo');
    await c.query(
      `INSERT INTO assin_certificado (nome, sujeito, emissor, expira_em, arquivo, senha_criptografada, ativo, enviado_por)
       VALUES ($1, $2, $3, $4, $5, $6, TRUE, $7)`,
      [String(nome || v.sujeito || 'e-CNPJ').slice(0, 200), v.sujeito, v.emissor, v.expiraEm, rel, C.cifrar(senha), usuario ? usuario.id : null]
    );
  });
  return v;
}

async function desativarCertificado(id) {
  await query('UPDATE assin_certificado SET ativo = FALSE WHERE id = $1', [id]);
}

module.exports = { porCodigo, porHash, shaDeBytes, montarResposta, listarCertificados, salvarCertificado, desativarCertificado, NIVEL };
