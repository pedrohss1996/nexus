// Middleware: servir arquivos enviados (/uploads/...)
//
// Antes os anexos ficavam em public/uploads (servido pelo express.static sem
// login) e em uploads/ (montado em /uploads, também sem login), com o nome e a
// extensão escolhidos por quem enviou — um .html anexado virava página do
// próprio domínio. Agora:
//   - exige login (authenticateToken + loadUnidades montados antes, no server.js);
//   - o arquivo precisa pertencer a um registro conhecido (anexo de processo,
//     contrato, fornecedor, unidade, etapa de fluxo, imagem de notificação ou
//     imagem do editor); o que não for encontrado é 404;
//   - o usuário precisa ter acesso à unidade dona do registro (admin passa);
//   - resposta com nosniff, CSP restritiva e Content-Type derivado da extensão
//     pela allowlist; o que não é PDF/imagem vai como download (attachment).
//
// O formato das URLs não mudou (/uploads/processos/<arquivo>, etc.), então as
// views continuam funcionando sem alteração.

const path = require('path');
const fs = require('fs');
const { query } = require('../config/database');
const Unidade = require('../models/Unidade');
const { CONTENT_TYPE, INLINE, IMAGENS, extensaoDe } = require('../utils/upload');

const RAIZ = path.join(__dirname, '..');
// Mesma precedência de antes: public/uploads primeiro (era o express.static
// do public), depois uploads/ (era o app.use('/uploads', ...)).
const DIRETORIOS = [
  path.join(RAIZ, 'public', 'uploads'),
  path.join(RAIZ, 'uploads'),
];

// Caracteres que nunca aparecem num nome gravado por nós e que, no Windows,
// mudam o significado do caminho (":" abre fluxo alternativo NTFS, etc.)
const CARACTERE_PROIBIDO = /[\u0000-\u001f<>:"|?*\\]/;
const IMAGEM_EDITOR = new RegExp(`^img-[\\w-]+\\.(${IMAGENS.join('|')})$`, 'i');

// Quebra o caminho pedido em segmentos seguros, ou null se houver qualquer
// tentativa de sair do diretório (.., barra invertida, byte nulo, etc.)
function segmentosDe(reqPath) {
  let decodificado;
  try {
    decodificado = decodeURIComponent(reqPath);
  } catch (_) {
    return null;
  }
  if (decodificado.includes('\0') || decodificado.includes('\\')) return null;
  const partes = decodificado.split('/').filter(Boolean);
  if (partes.length === 0 || partes.length > 3) return null;
  if (partes.some(p => p === '.' || p === '..' || p.startsWith('.') || CARACTERE_PROIBIDO.test(p))) return null;
  return partes;
}

function localizarArquivo(partes) {
  for (const base of DIRETORIOS) {
    const candidato = path.resolve(base, ...partes);
    if (!candidato.startsWith(base + path.sep)) continue;
    try {
      if (fs.statSync(candidato).isFile()) return candidato;
    } catch (_) { /* não existe neste diretório */ }
  }
  return null;
}

// Verdadeiro se o usuário tem acesso a alguma das unidades (admin sempre).
async function acessaAlguma(user, unidadeIds) {
  if (user.perfil === 'admin') return true;
  for (const id of unidadeIds) {
    if (id != null && await Unidade.usuarioTemAcesso(user.id, user.perfil, id)) return true;
  }
  return false;
}

/**
 * Descobre o dono do arquivo e decide se o usuário pode baixá-lo.
 * Retorna true (pode), false (não pode / não encontrado).
 */
async function autorizar(partes, user, req = null) {
  const categoria = partes[0].toLowerCase();
  const arquivo = partes[partes.length - 1];

  // Imagens do editor (/upload/upload-imagem): ficam soltas em public/uploads
  // e são referenciadas no HTML dos documentos, sem tabela própria. Só imagem,
  // servida com Content-Type de imagem — basta estar logado.
  if (partes.length === 1) return IMAGEM_EDITOR.test(arquivo);

  if (categoria === 'processos' && partes.length === 2) {
    const r = await query(
      `SELECT p.unidade_id
         FROM anexos a
         JOIN processos p ON p.id = a.processo_id
        WHERE a.caminho = $1 OR a.nome_arquivo = $2`,
      [`/uploads/processos/${arquivo}`, arquivo]
    );
    return r.rows.length > 0 && acessaAlguma(user, r.rows.map(x => x.unidade_id));
  }

  if (categoria === 'contratos' && partes.length === 3) {
    const r = await query(
      `SELECT c.unidade_id
         FROM contrato_anexos ca
         JOIN contratos c ON c.id = ca.contrato_id
        WHERE ca.caminho = $1`,
      [`uploads/contratos/${partes[1]}/${arquivo}`]
    );
    return r.rows.length > 0 && acessaAlguma(user, r.rows.map(x => x.unidade_id));
  }

  if (categoria === 'fornecedores' && partes.length === 3) {
    // Cadastro de fornecedores é compartilhado pelo grupo (não é por unidade):
    // basta o anexo existir.
    const r = await query(
      'SELECT 1 FROM fornecedor_anexos WHERE caminho = $1 LIMIT 1',
      [`uploads/fornecedores/${partes[1]}/${arquivo}`]
    );
    return r.rows.length > 0;
  }

  if (categoria === 'unidades' && partes.length === 2) {
    const url = `/uploads/unidades/${arquivo}`;
    const r = await query(
      `SELECT unidade_id FROM unidade_anexos WHERE arquivo_url = $1
       UNION
       SELECT unidade_id FROM unidade_aditivos WHERE arquivo_url = $1`,
      [url]
    );
    return r.rows.length > 0 && acessaAlguma(user, r.rows.map(x => x.unidade_id));
  }

  if (categoria === 'fluxo-etapas' && partes.length === 2) {
    const r = await query(
      `SELECT f.unidade_id
         FROM fluxo_etapa_anexos a
         JOIN fluxo_etapas e ON e.id = a.etapa_id
         JOIN fluxos f ON f.id = e.fluxo_id
        WHERE a.nome_arquivo = $1`,
      [arquivo]
    );
    if (r.rows.length === 0) return false;
    // Fluxo sem unidade é modelo global — visível a qualquer usuário logado
    if (r.rows.some(x => x.unidade_id == null)) return true;
    return acessaAlguma(user, r.rows.map(x => x.unidade_id));
  }

  if (categoria === 'notificacoes' && partes.length === 2) {
    // Imagem ou PDF de notificação: admin, quem criou ou quem recebeu
    const r = await query(
      `SELECT 1
         FROM notificacoes n
        WHERE (n.imagem_url = $1 OR n.anexo_url = $1)
          AND ($3 = 'admin'
               OR n.criado_por = $2
               OR EXISTS (SELECT 1 FROM notificacoes_destinatarios d
                           WHERE d.notificacao_id = n.id AND d.usuario_id = $2))
        LIMIT 1`,
      [`/uploads/notificacoes/${arquivo}`, user.id, user.perfil]
    );
    return r.rows.length > 0;
  }

  if (categoria === 'patrimonio' && partes.length === 3) {
    // Foto, nota fiscal ou documento de bem: quem pode ver a ficha do bem
    // (Patrimônio/Contabilidade/Diretoria, gestor da unidade ou responsável)
    const r = await query(
      `SELECT b.unidade_id, b.responsavel_id
         FROM patrimonio_arquivos a
         JOIN patrimonio_bens b ON b.id = a.bem_id
        WHERE a.caminho = $1 AND a.ativo = true`,
      [`uploads/patrimonio/${partes[1]}/${arquivo}`]
    );
    if (r.rows.length === 0 || !req) return false;
    const ctx = await require('../services/patrimonio/acesso').contexto(req);
    const { podeVerBem } = require('../services/patrimonio/regras');
    return r.rows.some(b => podeVerBem(ctx, b));
  }

  if (categoria === 'patrimonio-mov' && partes.length === 3 && req) {
    // Anexo de movimentação (laudo, BO, termo de doação...): quem vê a movimentação
    const r = await query(
      'SELECT movimentacao_id FROM patrimonio_movimentacao_arquivos WHERE caminho = $1',
      [`uploads/patrimonio-mov/${partes[1]}/${arquivo}`]
    );
    if (r.rows.length === 0) return false;
    const ctx = await require('../services/patrimonio/acesso').contexto(req);
    return require('../services/patrimonio/movimentacoes').podeVer({ query }, ctx, r.rows[0].movimentacao_id);
  }

  if (categoria === 'patrimonio-inv' && partes.length === 3 && req) {
    // Foto tirada no inventário: quem vê o inventário (Patrimônio, gestor, comissão)
    const caminho = `uploads/patrimonio-inv/${partes[1]}/${arquivo}`;
    const r = await query(
      `SELECT inventario_id FROM patrimonio_inventario_itens WHERE foto_caminho = $1
       UNION SELECT inventario_id FROM patrimonio_inventario_achados WHERE foto_caminho = $1 LIMIT 1`,
      [caminho]
    );
    if (r.rows.length === 0) return false;
    const Inv = require('../services/patrimonio/inventarios');
    const ctx = await require('../services/patrimonio/acesso').contexto(req);
    return Inv.podeVer({ query }, ctx, await Inv.buscar({ query }, r.rows[0].inventario_id));
  }

  // Qualquer outra coisa (documentos gerados, diretórios desconhecidos) não é
  // servida por aqui — tem rota própria com checagem.
  return false;
}

function nomeParaDownload(arquivo) {
  return arquivo.replace(/[^\w.-]/g, '_').slice(0, 120) || 'arquivo';
}

async function servirUploads(req, res, next) {
  if (req.method !== 'GET' && req.method !== 'HEAD') return res.status(405).end();
  if (!req.user) return res.status(401).end();

  const partes = segmentosDe(req.path);
  if (!partes) return res.status(404).send('Arquivo não encontrado.');

  const fisico = localizarArquivo(partes);
  if (!fisico) return res.status(404).send('Arquivo não encontrado.');

  let permitido = false;
  try {
    permitido = await autorizar(partes, req.user, req);
  } catch (err) {
    return next(err);
  }
  // 404 também para "sem permissão": não confirma a existência do arquivo
  if (!permitido) return res.status(404).send('Arquivo não encontrado.');

  const ext = extensaoDe(fisico);
  const inline = INLINE.includes(ext);
  // Content-Type sai da allowlist; arquivo legado com extensão fora dela
  // (ex.: .html enviado antes da correção) vira octet-stream + download.
  res.setHeader('Content-Type', CONTENT_TYPE[ext] || 'application/octet-stream');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'private, no-cache');
  if (ext === 'pdf') {
    // "sandbox" impede o visualizador de PDF do Chrome; sem script mesmo assim
    res.setHeader('Content-Security-Policy', "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; object-src 'none'; frame-ancestors 'self'");
  } else {
    res.setHeader('Content-Security-Policy', "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; frame-ancestors 'self'; sandbox");
  }
  if (!inline) {
    res.setHeader('Content-Disposition', `attachment; filename="${nomeParaDownload(path.basename(fisico))}"`);
  }

  res.sendFile(fisico, { dotfiles: 'deny', lastModified: true }, (err) => {
    if (err && !res.headersSent) res.status(err.status || 404).send('Arquivo não encontrado.');
  });
}

module.exports = servirUploads;
module.exports.segmentosDe = segmentosDe;
module.exports.localizarArquivo = localizarArquivo;
