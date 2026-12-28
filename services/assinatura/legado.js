// Assinatura digital — conversão dos documentos do módulo anterior.
//
// documentos_gerados (HTML com {{ASSINATURA:...}}) + assinaturas_documentos
// viram assin_pdf + assin_campo: o HTML é renderizado com as caixas nos
// marcadores, cada assinatura vira um campo na posição da caixa, e as já
// feitas mantêm nome, CPF, cargo, IP, data/hora e o MESMO código de
// verificação (os PDFs e links antigos continuam verificáveis).
//
// Roda em segundo plano ao iniciar o servidor; é idempotente
// (assin_pdf.legado_documento_id é UNIQUE) e um documento com erro não impede
// os demais — fica para a próxima inicialização.

const { query, transaction } = require('../../config/database');
const C = require('./cripto');
const P = require('./pdfs');
const M = require('./modelo');
const { normalizarCampo, campoPadrao } = require('./geometria');

const chaveDe = (s) => String(s || '').replace(/^\{\{\s*|\s*\}\}$/g, '').replace(/\s+/g, '').toUpperCase();

// Mantém no HTML só os marcadores que têm assinatura, na ordem; devolve o HTML
// e a lista de assinaturas alinhada com as caixas.
function alinharMarcadores(html, assinaturas) {
  const filas = new Map();
  for (const a of assinaturas) {
    const k = chaveDe(a.placeholder_key);
    if (!filas.has(k)) filas.set(k, []);
    filas.get(k).push(a);
  }
  const ordem = [];
  const saida = M.desembrulhar(html).replace(M.RE_MARCADOR, (bruto, conteudo) => {
    const fila = filas.get(chaveDe(`ASSINATURA:${conteudo}`));
    if (!fila || !fila.length) return '';
    ordem.push(fila.shift());
    return bruto;
  });
  const sobras = [...filas.values()].flat();
  return { html: saida, ordem, sobras };
}

function campoDaAssinatura(a) {
  const assinado = a.status === 'assinado';
  const base = {
    status: assinado ? 'assinado' : 'pendente',
    legadoAssinaturaId: a.id,
    rotulo: a.usuario_designado_id ? a.designado_nome : (a.grupo_nome ? `Grupo: ${a.grupo_nome}` : null),
  };
  if (a.usuario_designado_id) Object.assign(base, { tipo: 'usuario', usuarioId: a.usuario_designado_id });
  else if (a.grupo_id) Object.assign(base, { tipo: 'grupo', grupoId: a.grupo_id });
  else if (assinado && a.usuario_id) Object.assign(base, { tipo: 'usuario', usuarioId: a.usuario_id });
  else return null;
  if (assinado) {
    Object.assign(base, {
      assinadoPorId: a.usuario_id, assinadoPorNome: a.nome_assinante, assinadoPorCargo: a.cargo_assinante,
      assinadoPorCpf: C.soDigitos(a.cpf_assinante).slice(0, 11) || null, ip: a.ip_assinante,
      dataHora: a.data_hora, codigoVerificacao: a.hash_assinatura ? String(a.hash_assinatura).toUpperCase() : null,
    });
  }
  return base;
}

async function converterDocumento(doc) {
  const assinaturas = (await query(
    `SELECT a.*, g.nome AS grupo_nome, ud.nome AS designado_nome
       FROM assinaturas_documentos a
       LEFT JOIN grupos g ON g.id = a.grupo_id
       LEFT JOIN usuarios ud ON ud.id = a.usuario_designado_id
      WHERE a.documento_gerado_id = $1 ORDER BY a.id`, [doc.id])).rows;
  const { html, ordem, sobras } = alinharMarcadores(doc.conteudo_html || '', assinaturas);
  const rotulos = ordem.map(a => (a.usuario_designado_id ? a.designado_nome : `Grupo: ${a.grupo_nome || a.grupo_id}`) || 'Assinatura');
  const { pdf, paginas, caixas } = await M.gerarPdfDoModelo(html, {}, rotulos);

  const autor = doc.gerado_por ? (await query('SELECT id, nome FROM usuarios WHERE id = $1', [doc.gerado_por])).rows[0] : null;
  let dados = null;
  try { dados = typeof doc.dados_variaveis === 'string' ? JSON.parse(doc.dados_variaveis) : doc.dados_variaveis; } catch (_) { dados = null; }

  const pdfId = await transaction(async (c) => {
    const ja = await c.query('SELECT id FROM assin_pdf WHERE legado_documento_id = $1', [doc.id]);
    if (ja.rows[0]) return null;
    const id = await P.inserirPdf(c, {
      bytes: pdf, titulo: doc.titulo || doc.template_nome || 'Documento', paginas, status: 'pendente',
      usuario: autor, unidadeId: doc.unidade_id, processoId: doc.processo_id, origem: doc.origem, origemId: doc.origem_id,
      templateId: doc.template_id, templateNome: doc.template_nome, dadosVariaveis: dados,
      legadoDocumentoId: doc.id, legadoToken: doc.token_assinatura,
    });
    if (doc.gerado_em) await c.query('UPDATE assin_pdf SET criado_em = $2 WHERE id = $1', [id, doc.gerado_em]);
    const todas = [...ordem.map((a, i) => ({ a, caixa: caixas[i] })), ...sobras.map((a, i) => ({ a, caixa: null, extra: i }))];
    for (const { a, caixa, extra } of todas) {
      const campo = campoDaAssinatura(a);
      if (!campo) continue;
      const pos = normalizarCampo(caixa || { ...campoPadrao(paginas), normY: Math.max(0.05, 0.80 - (extra || 0) * 0.14) }, paginas);
      await P.inserirCampo(c, id, { ...pos, ...campo });
    }
    await c.query('UPDATE patrimonio_termos SET assin_pdf_id = $1 WHERE documento_gerado_id = $2 AND assin_pdf_id IS NULL', [id, doc.id]);
    return id;
  });
  if (pdfId) await P.gerarVersao(pdfId, { motivo: 'Convertido do módulo anterior' });
  return pdfId;
}

let rodando = false;

async function converterTudo({ log = console } = {}) {
  if (rodando) return { convertidos: 0, falhas: 0 };
  rodando = true;
  let convertidos = 0;
  let falhas = 0;
  try {
    const existe = await query("SELECT to_regclass('public.assinaturas_documentos') AS t, to_regclass('public.assin_pdf') AS n");
    if (!existe.rows[0].t || !existe.rows[0].n) return { convertidos, falhas };
    const docs = (await query(
      `SELECT d.*, t.nome AS template_nome
         FROM documentos_gerados d
         LEFT JOIN templates_pdf t ON t.id = d.template_id
        WHERE d.token_assinatura IS NOT NULL
          AND EXISTS (SELECT 1 FROM assinaturas_documentos a WHERE a.documento_gerado_id = d.id)
          AND NOT EXISTS (SELECT 1 FROM assin_pdf p WHERE p.legado_documento_id = d.id)
        ORDER BY d.id`)).rows;
    if (!docs.length) return { convertidos, falhas };
    log.log(`✍️  Assinatura digital: convertendo ${docs.length} documento(s) do módulo anterior...`);
    for (const doc of docs) {
      try {
        if (await converterDocumento(doc)) convertidos++;
      } catch (e) {
        falhas++;
        log.error(`Assinatura digital: documento antigo ${doc.id} não convertido:`, e.message);
      }
    }
    log.log(`✍️  Assinatura digital: ${convertidos} convertido(s)${falhas ? `, ${falhas} com erro (nova tentativa no próximo início)` : ''}.`);
    return { convertidos, falhas };
  } finally {
    rodando = false;
  }
}

// Documento novo correspondente a um token/ID do módulo anterior (links velhos)
async function pdfDoLegado({ token, tokenIndividual, documentoId }) {
  if (token) {
    const r = await query('SELECT id FROM assin_pdf WHERE legado_token = $1', [String(token).slice(0, 64)]);
    return r.rows[0] ? r.rows[0].id : null;
  }
  if (tokenIndividual) {
    const r = await query(
      `SELECT p.id FROM assinaturas_documentos a JOIN assin_pdf p ON p.legado_documento_id = a.documento_gerado_id
        WHERE a.token_individual = $1`, [String(tokenIndividual).slice(0, 64)]);
    return r.rows[0] ? r.rows[0].id : null;
  }
  if (documentoId) {
    const r = await query('SELECT id FROM assin_pdf WHERE legado_documento_id = $1', [parseInt(documentoId, 10) || 0]);
    return r.rows[0] ? r.rows[0].id : null;
  }
  return null;
}

module.exports = { converterTudo, converterDocumento, alinharMarcadores, campoDaAssinatura, pdfDoLegado };
