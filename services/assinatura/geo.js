// Assinatura digital — cidade/UF de quem assina, a partir do IP.
//
// Consulta um serviço externo uma vez, na hora da assinatura; o resultado fica
// gravado no campo (assin_campo.cidade/uf/pais) e vai para o carimbo.
//   ipinfo.io: funciona sem cadastro (com limite de consultas); com
//   IPINFO_TOKEN (conta gratuita ou paga em ipinfo.io) o limite aumenta.
//   GEOIP_DESLIGADO=true → não consulta (carimbo só com o IP)
// Nunca atrasa nem impede a assinatura: tempo limite curto e, se falhar,
// devolve null.

const net = require('net');

const TEMPO_LIMITE_MS = 2500;
const cache = new Map(); // ip → { valor, ate }
const CACHE_MS = 6 * 60 * 60 * 1000;
const CACHE_MAX = 500;

// ipinfo devolve o nome do estado; o carimbo usa a sigla
const UF_POR_NOME = {
  acre: 'AC', alagoas: 'AL', amapa: 'AP', amazonas: 'AM', bahia: 'BA', ceara: 'CE', 'distrito federal': 'DF',
  'espirito santo': 'ES', 'federal district': 'DF', goias: 'GO', maranhao: 'MA', 'mato grosso': 'MT',
  'mato grosso do sul': 'MS', 'minas gerais': 'MG', para: 'PA', paraiba: 'PB', parana: 'PR', pernambuco: 'PE',
  piaui: 'PI', 'rio de janeiro': 'RJ', 'rio grande do norte': 'RN', 'rio grande do sul': 'RS', rondonia: 'RO',
  roraima: 'RR', 'santa catarina': 'SC', 'sao paulo': 'SP', sergipe: 'SE', tocantins: 'TO',
};
const semAcento = (t) => String(t || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();

// IP de rede interna, loopback etc.: não tem localização pública
function ipPublico(ip) {
  const v = String(ip || '').replace(/^::ffff:/i, '');
  if (!net.isIP(v)) return false;
  if (net.isIPv4(v)) {
    const [a, b] = v.split('.').map(Number);
    return !(a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224);
  }
  const l = v.toLowerCase();
  return !(l === '::1' || l === '::' || l.startsWith('fc') || l.startsWith('fd') || l.startsWith('fe80'));
}

function limpar(t, max) {
  const s = String(t || '').replace(/[\u0000-\u001f]/g, '').trim();
  return s ? s.slice(0, max) : null;
}

// Resposta do provedor → { cidade, uf, pais }
function interpretar(provedor, j) {
  if (!j || j.error || j.bogon) return null;
  const pais = limpar(provedor === 'ipinfo' ? j.country : j.country_code || j.country, 2);
  let uf;
  if (provedor === 'ipinfo') uf = pais === 'BR' ? UF_POR_NOME[semAcento(j.region)] || limpar(j.region, 40) : limpar(j.region, 40);
  else uf = pais === 'BR' ? limpar(j.region_code, 40) || UF_POR_NOME[semAcento(j.region)] || null : limpar(j.region_code || j.region, 40);
  const r = { cidade: limpar(j.city, 120), uf: uf || null, pais: pais ? pais.toUpperCase() : null };
  return r.cidade || r.uf || r.pais ? r : null;
}

async function consultar(ip) {
  const token = process.env.IPINFO_TOKEN;
  const provedor = 'ipinfo';
  const url = `https://ipinfo.io/${encodeURIComponent(ip)}/json${token ? `?token=${encodeURIComponent(token)}` : ''}`;
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), TEMPO_LIMITE_MS);
  try {
    const r = await fetch(url, { signal: ctl.signal, headers: { Accept: 'application/json', 'User-Agent': 'nexus-assinatura' } });
    if (!r.ok) return null;
    return interpretar(provedor, await r.json());
  } finally {
    clearTimeout(t);
  }
}

/**
 * Cidade/UF do IP, ou null (IP interno, serviço fora do ar, limite atingido...).
 * @returns {Promise<{cidade:string|null, uf:string|null, pais:string|null}|null>}
 */
async function localizarIp(ip) {
  if (process.env.GEOIP_DESLIGADO === 'true' || process.env.NODE_ENV === 'test') return null;
  const v = String(ip || '').replace(/^::ffff:/i, '');
  if (!ipPublico(v)) return null;
  const c = cache.get(v);
  if (c && c.ate > Date.now()) return c.valor;
  let valor = null;
  try { valor = await consultar(v); } catch (e) { console.warn('Assinatura: localização do IP indisponível:', e.name === 'AbortError' ? 'tempo esgotado' : e.message); }
  if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value);
  cache.set(v, { valor, ate: Date.now() + (valor ? CACHE_MS : 10 * 60 * 1000) });
  return valor;
}

// Texto do local para o carimbo: "Goiânia/GO" (Brasil) ou "Lisboa, PT"
function textoLocal(c) {
  if (!c) return '';
  const pais = c.pais && c.pais !== 'BR' ? c.pais : '';
  if (!pais) return [c.cidade, c.uf].filter(Boolean).join('/');
  return [c.cidade || c.uf, pais].filter(Boolean).join(', ');
}

module.exports = { localizarIp, textoLocal, ipPublico, interpretar };
