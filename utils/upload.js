// Upload de arquivos — configuração única do multer para todo o sistema.
//
// Antes cada rota tinha seu próprio fileFilter com regex sem âncora, aceitando
// o arquivo se a extensão OU o mimetype "contivessem" um tipo permitido, e
// gravava o nome original em disco. Um "x.html" enviado como image/png passava
// e era servido como HTML (XSS armazenado). Aqui a regra é:
//   1. extensão E mimetype precisam bater com a allowlist (mapa ext → mimes);
//   2. o arquivo é gravado com nome aleatório + a extensão já validada — o nome
//      original nunca vai para o disco (continua em file.originalname para o
//      banco, como antes).

const multer = require('multer');
const crypto = require('crypto');
const path = require('path');
const fs = require('fs');

// Extensão → mimetypes aceitos. Alguns navegadores/SOs enviam variações
// (ex.: zip no Windows chega como application/x-zip-compressed; csv como
// application/vnd.ms-excel quando o Excel está instalado).
const TIPOS = Object.freeze({
  pdf:  ['application/pdf'],
  doc:  ['application/msword'],
  docx: ['application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
  xls:  ['application/vnd.ms-excel'],
  xlsx: ['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
  csv:  ['text/csv', 'application/vnd.ms-excel', 'text/plain'],
  txt:  ['text/plain'],
  jpg:  ['image/jpeg', 'image/pjpeg'],
  jpeg: ['image/jpeg', 'image/pjpeg'],
  png:  ['image/png'],
  gif:  ['image/gif'],
  webp: ['image/webp'],
  zip:  ['application/zip', 'application/x-zip-compressed'],
  odt:  ['application/vnd.oasis.opendocument.text'],
  ods:  ['application/vnd.oasis.opendocument.spreadsheet'],
});

// Content-Type canônico de cada extensão (usado ao servir o arquivo)
const CONTENT_TYPE = Object.freeze(
  Object.fromEntries(Object.entries(TIPOS).map(([ext, mimes]) => [ext, mimes[0]]))
);

const IMAGENS = Object.freeze(['jpg', 'jpeg', 'png', 'gif', 'webp']);
const DOCUMENTOS = Object.freeze(Object.keys(TIPOS));

// Tipos que o navegador pode exibir inline sem risco de executar script
const INLINE = Object.freeze(['pdf', ...IMAGENS]);

// Extensão do nome original, em minúsculas e sem o ponto ('' se não houver)
function extensaoDe(nome) {
  return path.extname(String(nome || '')).slice(1).toLowerCase();
}

// Valida o arquivo contra a allowlist. Devolve a extensão aceita ou null.
function validarArquivo(file, tipos = DOCUMENTOS) {
  if (!file) return null;
  const ext = extensaoDe(file.originalname);
  if (!ext || !tipos.includes(ext) || !Object.prototype.hasOwnProperty.call(TIPOS, ext)) return null;
  // Comparação exata; parâmetros como "; charset=..." são descartados
  const mime = String(file.mimetype || '').split(';')[0].trim().toLowerCase();
  return TIPOS[ext].includes(mime) ? ext : null;
}

// O multer 1.x lê o nome do arquivo como latin1, mas os navegadores mandam
// UTF-8: "Relatório.pdf" chegava como "RelatÃ³rio.pdf". Reinterpreta como
// UTF-8 quando a conversão é exata; senão mantém o que veio.
function corrigirNomeOriginal(nome) {
  const LATIN1_ALTO = /[\x80-\xff]/;
  const FORA_DO_LATIN1 = /[^\x00-\xff]/;
  if (typeof nome !== 'string' || !LATIN1_ALTO.test(nome) || FORA_DO_LATIN1.test(nome)) return nome;
  const utf8 = Buffer.from(nome, 'latin1').toString('utf8');
  // U+FFFD = caractere de substituição: os bytes não eram UTF-8 válido
  return utf8.includes(String.fromCharCode(0xfffd)) ? nome : utf8;
}

function erroDeUpload(mensagem) {
  const err = new Error(mensagem);
  err.statusCode = 400;
  return err;
}

function nomeAleatorio(ext, prefixo = '') {
  return `${prefixo}${crypto.randomBytes(16).toString('hex')}.${ext}`;
}

/**
 * Cria um middleware multer com destino, limite e tipos permitidos.
 * @param {object} opcoes
 * @param {string|function(req):string} opcoes.destino - diretório, ou função que o
 *   calcula por requisição (pode lançar erro para recusar o upload)
 * @param {number} opcoes.maxMB - tamanho máximo por arquivo
 * @param {string[]} [opcoes.tipos] - extensões permitidas (padrão: DOCUMENTOS)
 * @param {string} [opcoes.prefixo] - prefixo do nome gravado (ex.: 'img-')
 * @param {string} [opcoes.mensagem] - mensagem de erro para tipo recusado
 */
function criarUpload({ destino, maxMB, tipos = DOCUMENTOS, prefixo = '', mensagem } = {}) {
  if (!destino) throw new Error('criarUpload: destino é obrigatório');
  if (!maxMB) throw new Error('criarUpload: maxMB é obrigatório');
  const invalidos = tipos.filter(t => !Object.prototype.hasOwnProperty.call(TIPOS, t));
  if (invalidos.length) throw new Error(`criarUpload: tipos desconhecidos: ${invalidos.join(', ')}`);

  if (typeof destino === 'string') fs.mkdirSync(destino, { recursive: true });

  const storage = multer.diskStorage({
    destination(req, file, cb) {
      try {
        const dir = typeof destino === 'function' ? destino(req, file) : destino;
        fs.mkdirSync(dir, { recursive: true });
        cb(null, dir);
      } catch (err) {
        cb(err);
      }
    },
    filename(req, file, cb) {
      // O fileFilter já rodou; revalidar aqui garante que o nome gravado só use
      // uma extensão da allowlist mesmo se alguém trocar o filtro no futuro.
      const ext = validarArquivo(file, tipos);
      if (!ext) return cb(erroDeUpload(mensagem || 'Tipo de arquivo não permitido.'));
      cb(null, nomeAleatorio(ext, prefixo));
    },
  });

  return multer({
    storage,
    limits: { fileSize: maxMB * 1024 * 1024 },
    fileFilter(req, file, cb) {
      file.originalname = corrigirNomeOriginal(file.originalname);
      if (validarArquivo(file, tipos)) return cb(null, true);
      const permitidos = tipos.map(t => t.toUpperCase()).join(', ');
      cb(erroDeUpload(mensagem || `Tipo de arquivo não permitido. Formatos aceitos: ${permitidos}.`));
    },
  });
}

module.exports = {
  criarUpload,
  validarArquivo,
  extensaoDe,
  nomeAleatorio,
  corrigirNomeOriginal,
  TIPOS,
  CONTENT_TYPE,
  IMAGENS,
  DOCUMENTOS,
  INLINE,
};
