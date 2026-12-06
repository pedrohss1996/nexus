const fs = require('fs');
const path = require('path');

// Criar diretório de logs se não existir
const logsDir = path.join(__dirname, '../logs');
if (!fs.existsSync(logsDir)) {
  fs.mkdirSync(logsDir, { recursive: true });
}

// Função para formatar data
const formatDate = () => {
  return new Date().toISOString().replace('T', ' ').substring(0, 19);
};

// Deduz tabela/registro a partir dos detalhes mais comuns, para a trilha em
// banco poder ser consultada por "tudo que aconteceu com o processo X".
const CHAVES_REGISTRO = [
  ['processoId', 'processos'], ['processo_id', 'processos'],
  ['fluxoId', 'fluxos'], ['fluxo_id', 'fluxos'],
  ['documentoId', 'documentos_gerados'], ['documento_id', 'documentos_gerados'],
  ['protocoloId', 'protocolos'], ['protocolo_id', 'protocolos'],
  ['assinaturaId', 'assinaturas_documentos']
];

function registroDe(details) {
  for (const [chave, tabela] of CHAVES_REGISTRO) {
    const v = parseInt(details[chave], 10);
    if (!Number.isNaN(v)) return { tabela, registroId: v };
  }
  return { tabela: null, registroId: null };
}

// Grava a trilha também na tabela `auditoria`. Nunca bloqueia nem lança: a
// auditoria em arquivo continua sendo a garantia mínima, e uma falha do banco
// não pode derrubar a ação que está sendo auditada.
// AUDIT_DB=false desliga (útil em testes sem banco).
function gravarNoBanco(action, userId, details) {
  if (process.env.AUDIT_DB === 'false') return;
  try {
    // require tardio: evita ciclo de dependência e não abre pool só por
    // carregar o logger
    const { query } = require('../config/database');
    const { tabela, registroId } = registroDe(details);
    const uid = parseInt(userId, 10);
    const ip = details.ip ? String(details.ip).slice(0, 45) : null;
    Promise.resolve(query(
      `INSERT INTO auditoria (usuario_id, acao, tabela, registro_id, dados_novos, ip)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [Number.isNaN(uid) ? null : uid, String(action).slice(0, 100), tabela, registroId,
       JSON.stringify(details || {}), ip]
    )).catch(err => {
      console.warn(`[AUDIT] falha ao gravar no banco (${action}): ${err.message}`);
    });
  } catch (err) {
    console.warn(`[AUDIT] falha ao gravar no banco (${action}): ${err.message}`);
  }
}

// Logger de auditoria (para ações sensíveis)
const auditLog = (action, userId, details = {}) => {
  details = details || {};
  const logEntry = {
    timestamp: formatDate(),
    action,
    userId,
    details,
    ip: details.ip || 'N/A'
  };

  try {
    const logLine = JSON.stringify(logEntry) + '\n';
    const logFile = path.join(logsDir, `audit-${new Date().toISOString().split('T')[0]}.log`);
    fs.appendFileSync(logFile, logLine, 'utf8');
  } catch (err) {
    console.warn(`[AUDIT] falha ao gravar arquivo: ${err.message}`);
  }
  console.log(`[AUDIT] ${action} - User: ${userId}`);

  gravarNoBanco(action, userId, details);
};

// Logger de erros
const errorLog = (error, context = {}) => {
  const logEntry = {
    timestamp: formatDate(),
    level: 'ERROR',
    message: error.message,
    stack: error.stack,
    context
  };

  const logLine = JSON.stringify(logEntry) + '\n';
  const logFile = path.join(logsDir, `error-${new Date().toISOString().split('T')[0]}.log`);

  try {
    fs.appendFileSync(logFile, logLine, 'utf8');
  } catch (_) { /* sem disco não há o que fazer além do console */ }
  console.error(`[ERROR] ${error.message}`);
};

module.exports = {
  auditLog,
  errorLog
};
