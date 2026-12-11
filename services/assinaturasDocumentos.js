// Pedido de assinatura para documentos gerados por outros módulos
//
// O módulo Assinaturas guarda o documento em documentos_gerados (HTML com um
// marcador {{ASSINATURA:...}} por assinante) e uma linha pendente por
// assinante em assinaturas_documentos. Os documentos dos templates usam grupos
// como assinantes; aqui o assinante pode ser uma pessoa (usuario_designado_id)
// ou um grupo. O PDF assinado é montado sob demanda pelo próprio módulo
// Assinaturas (/assinaturas-doc/pdf-assinado/:token).

const crypto = require('crypto');

const token = () => crypto.randomBytes(24).toString('hex');

// Marcador do assinante no HTML
function marcador(assinante) {
  return assinante.usuarioId ? `ASSINATURA:U${assinante.usuarioId}` : `ASSINATURA:${assinante.grupoId}`;
}

// Cria o documento e os pedidos de assinatura, na transação `db`.
//   html: corpo do documento, já com {{ASSINATURA:...}} (use marcador())
//   assinantes: [{ usuarioId } | { grupoId }] — repetidos são ignorados
// Devolve { documentoId, token, links: [{ usuarioId|grupoId, tokenIndividual }] }
async function pedirAssinaturas(db, { titulo, html, unidadeId, geradoPor, assinantes, origem = null, origemId = null, nomeArquivo = null }) {
  const vistos = new Set();
  const lista = (assinantes || []).filter(a => {
    const k = marcador(a);
    if (!a || (!a.usuarioId && !a.grupoId) || vistos.has(k)) return false;
    vistos.add(k);
    return true;
  });
  if (!lista.length) throw new Error('Documento sem assinantes.');

  const tokDoc = token();
  const doc = (await db.query(
    `INSERT INTO documentos_gerados
       (template_id, nome_arquivo, titulo, dados_variaveis, gerado_por, unidade_id, conteudo_html,
        token_assinatura, status_assinatura, origem, origem_id)
     VALUES (NULL, $1, $2, '{}'::jsonb, $3, $4, $5, $6, 'pendente', $7, $8)
     RETURNING id`,
    [nomeArquivo || `${String(titulo).replace(/[^a-z0-9]+/gi, '_').slice(0, 80)}.pdf`, titulo, geradoPor, unidadeId, html, tokDoc, origem, origemId]
  )).rows[0];

  const links = [];
  for (const a of lista) {
    const tokInd = token();
    await db.query(
      `INSERT INTO assinaturas_documentos
         (documento_gerado_id, template_id, grupo_id, usuario_designado_id, placeholder_key, status, token_individual)
       VALUES ($1, NULL, $2, $3, $4, 'pendente', $5)`,
      [doc.id, a.grupoId || null, a.usuarioId || null, marcador(a), tokInd]
    );
    links.push({ usuarioId: a.usuarioId || null, grupoId: a.grupoId || null, tokenIndividual: tokInd });
  }
  return { documentoId: doc.id, token: tokDoc, links };
}

// Avisa cada assinante (depois do COMMIT). Falha de aviso não desfaz nada.
async function avisarAssinantes(pedido, titulo) {
  const NotificacaoController = require('../controllers/NotificacaoController');
  const pessoas = pedido.links.filter(l => l.usuarioId);
  for (const l of pessoas) {
    await NotificacaoController.criarParaUsuarios({
      titulo: 'Documento para assinar',
      mensagem: `${titulo}\n\nAcesse: /assinaturas-doc/i/${l.tokenIndividual}`,
      tipo: 'sistema',
    }, [l.usuarioId]).catch(err => console.error('Aviso de assinatura falhou:', err.message));
  }
  const grupos = pedido.links.filter(l => l.grupoId).map(l => l.grupoId);
  if (grupos.length) {
    await NotificacaoController.criarParaGrupos({
      titulo: 'Documento para assinar',
      mensagem: `${titulo}\n\nAcesse: /assinaturas-doc/assinar/${pedido.token}`,
      tipo: 'sistema',
    }, grupos).catch(err => console.error('Aviso de assinatura falhou:', err.message));
  }
}

// Situação das assinaturas de vários documentos: Map(documentoId → { total, assinadas, status, token, assinantes[] })
async function situacao(db, documentoIds) {
  const ids = [...new Set((documentoIds || []).filter(Boolean))];
  const mapa = new Map();
  if (!ids.length) return mapa;
  const r = await db.query(
    `SELECT d.id AS documento_id, d.token_assinatura, d.status_assinatura,
            a.id, a.status, a.data_hora, a.token_individual, a.usuario_designado_id, a.grupo_id,
            coalesce(a.nome_assinante, ud.nome, g.nome) AS nome
       FROM documentos_gerados d
       JOIN assinaturas_documentos a ON a.documento_gerado_id = d.id
       LEFT JOIN usuarios ud ON ud.id = a.usuario_designado_id
       LEFT JOIN grupos g ON g.id = a.grupo_id
      WHERE d.id = ANY($1::int[])
      ORDER BY a.id`,
    [ids]
  );
  for (const x of r.rows) {
    if (!mapa.has(x.documento_id)) {
      mapa.set(x.documento_id, { total: 0, assinadas: 0, status: x.status_assinatura, token: x.token_assinatura, assinantes: [] });
    }
    const s = mapa.get(x.documento_id);
    s.total++;
    if (x.status === 'assinado') s.assinadas++;
    s.assinantes.push({ nome: x.nome, status: x.status, data: x.data_hora, usuarioId: x.usuario_designado_id, tokenIndividual: x.token_individual });
  }
  return mapa;
}

module.exports = { pedirAssinaturas, avisarAssinantes, situacao, marcador };
