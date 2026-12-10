// Utilitário: destino de retorno seguro
//
// Usado para voltar à página pedida depois do login. Só aceita caminho interno
// ("/patrimonio/bens/SNG-000001"): nada de "//outro-site", barra invertida
// (alguns navegadores tratam "/\\x" como "//x"), esquemas, quebras de linha nem
// rotas de autenticação/API. Devolve o caminho ou null.

function destinoSeguro(v) {
  if (typeof v !== 'string') return null;
  const s = v.trim();
  if (!s || s.length > 500) return null;
  if (!s.startsWith('/') || s.startsWith('//') || s.includes('\\')) return null;
  if (/[\u0000-\u001f\u007f]/.test(s)) return null;
  if (/^\/(auth|api)(\/|\?|$)/i.test(s)) return null;
  return s;
}

module.exports = { destinoSeguro };
