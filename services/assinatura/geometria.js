// Assinatura digital — posição dos campos.
//
// O campo é guardado em frações da página (0..1), com origem no canto SUPERIOR
// esquerdo, no espaço de exibição (como o pdf.js mostra, já rotacionado). O
// pdf-lib usa pontos com origem no canto INFERIOR esquerdo e no espaço não
// rotacionado da página; rectParaPagina faz a conversão tratando /Rotate.

const limitar = (v, min, max) => Math.min(max, Math.max(min, v));

function rotacaoDe(page) {
  const angulo = page.getRotation ? page.getRotation().angle : 0;
  return ((Number(angulo || 0) % 360) + 360) % 360;
}

function rectParaPagina(page, { normX: nx, normY: ny, normW: nw, normH: nh }) {
  const { width: Wm, height: Hm } = page.getSize(); // MediaBox, sem rotação
  const r = rotacaoDe(page);
  if (r === 90) return { x: ny * Wm, y: nx * Hm, w: nh * Wm, h: nw * Hm, rot: 90 };
  if (r === 180) return { x: (1 - nx - nw) * Wm, y: ny * Hm, w: nw * Wm, h: nh * Hm, rot: 180 };
  if (r === 270) return { x: (1 - ny - nh) * Wm, y: (1 - nx - nw) * Hm, w: nh * Wm, h: nw * Hm, rot: 270 };
  return { x: nx * Wm, y: (1 - ny - nh) * Hm, w: nw * Wm, h: nh * Hm, rot: 0 };
}

// Valores aceitos de um campo vindo do editor ou da medição do modelo.
// Devolve null se a página ou os números forem inválidos.
function normalizarCampo(c, paginas) {
  const pagina = parseInt(c && (c.pagina ?? c.page), 10);
  if (!Number.isInteger(pagina) || pagina < 1 || (paginas && pagina > paginas)) return null;
  const nums = ['normX', 'normY', 'normW', 'normH'].map(k => Number(c[k]));
  if (nums.some(n => !Number.isFinite(n))) return null;
  const normW = limitar(nums[2], 0.05, 0.98);
  const normH = limitar(nums[3], 0.03, 0.3);
  const normX = limitar(nums[0], 0, Math.min(0.98, 1 - normW));
  const normY = limitar(nums[1], 0, Math.min(0.98, 1 - normH));
  return { pagina, normX, normY, normW, normH };
}

// Posição padrão do campo "em aberto" criado sem editor: última página
function campoPadrao(paginas) {
  return { pagina: Math.max(1, paginas || 1), normX: 0.10, normY: 0.80, normW: 0.353, normH: 0.084 };
}

module.exports = { rectParaPagina, rotacaoDe, normalizarCampo, campoPadrao, limitar };
