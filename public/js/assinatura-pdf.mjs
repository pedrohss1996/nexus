// Assinatura digital — visualizador e editor de campos (pdf.js + camada por cima)
//
// Os campos são guardados em frações da página (0..1, origem no canto superior
// esquerdo, como o pdf.js mostra). Na tela cada campo é posicionado em % da
// página, então zoom e tamanho de tela não mudam a posição.
import * as pdfjs from '/libs/pdfjs/pdf.min.mjs';

pdfjs.GlobalWorkerOptions.workerSrc = '/libs/pdfjs/pdf.worker.min.mjs';

const PALETA = ['#2563eb', '#db2777', '#059669', '#d97706', '#7c3aed', '#0891b2', '#dc2626', '#4d7c0f', '#9333ea', '#0f766e'];
const TAM_PADRAO = { w: 0.36, h: 0.10 };
const limitar = (v, min, max) => Math.min(max, Math.max(min, v));

export function chaveAssinante(c) {
  if (c.tipo === 'usuario') return `u${c.usuarioId}`;
  if (c.tipo === 'grupo') return `g${c.grupoId}`;
  if (c.tipo === 'externo') return `e${c.externoId}`;
  return `a${c.id || c._id}`;
}

/**
 * @param {HTMLElement} alvo
 * @param {object} op
 *   url        endereço do PDF
 *   campos     [{ id?, pagina, normX, normY, normW, normH, tipo, usuarioId?, grupoId?, externoId?, rotulo, status }]
 *   editavel   permite inserir, arrastar, redimensionar e remover
 *   caneta()   devolve o assinante escolhido para inserir ({ tipo, usuarioId|grupoId|externoId, rotulo }) ou null
 *   aoMudar(campos)  chamado a cada alteração
 *   destacar   ids de campo para realçar (ex.: os do usuário)
 */
export async function montarVisualizador(alvo, op) {
  const estado = { campos: (op.campos || []).map((c, i) => ({ ...c, _id: c.id || `n${i}` })), paginas: [], seq: 0 };
  const cores = new Map();
  const corDe = (c) => {
    const k = chaveAssinante(c);
    if (!cores.has(k)) cores.set(k, PALETA[cores.size % PALETA.length]);
    return cores.get(k);
  };
  const avisar = () => op.aoMudar && op.aoMudar(estado.campos.map(({ _id, ...c }) => ({ ...c, _id })));

  alvo.innerHTML = '<p class="py-10 text-center text-sm text-muted">Carregando o PDF…</p>';
  let doc;
  try {
    doc = await pdfjs.getDocument({ url: op.url, withCredentials: true }).promise;
  } catch (e) {
    alvo.innerHTML = '<p class="py-10 text-center text-sm text-red-700">Não foi possível abrir o PDF.</p>';
    throw e;
  }
  alvo.innerHTML = '';

  for (let n = 1; n <= doc.numPages; n++) {
    const page = await doc.getPage(n);
    const base = page.getViewport({ scale: 1 });
    const bloco = document.createElement('div');
    bloco.className = 'mb-4';
    const rotulo = document.createElement('div');
    rotulo.className = 'mb-1 text-xs text-muted';
    rotulo.textContent = `Página ${n} de ${doc.numPages}`;
    const folha = document.createElement('div');
    folha.className = 'assin-folha relative mx-auto bg-white shadow ring-1 ring-black/10';
    folha.style.aspectRatio = `${base.width} / ${base.height}`;
    folha.style.maxWidth = '900px';
    folha.dataset.pagina = String(n);
    const canvas = document.createElement('canvas');
    canvas.className = 'block h-full w-full';
    const camada = document.createElement('div');
    camada.className = 'absolute inset-0';
    if (op.editavel) camada.style.cursor = 'crosshair';
    folha.append(canvas, camada);
    bloco.append(rotulo, folha);
    alvo.append(bloco);
    estado.paginas.push({ n, page, base, canvas, camada, folha });

    if (op.editavel) {
      camada.addEventListener('click', (e) => {
        if (e.target !== camada) return;
        const pen = op.caneta && op.caneta();
        if (!pen) { op.semCaneta && op.semCaneta(); return; }
        const r = camada.getBoundingClientRect();
        const x = (e.clientX - r.left) / r.width;
        const y = (e.clientY - r.top) / r.height;
        estado.campos.push({
          ...pen, _id: `n${Date.now()}${estado.seq++}`, pagina: n, status: 'pendente',
          normW: TAM_PADRAO.w, normH: TAM_PADRAO.h,
          normX: limitar(x - TAM_PADRAO.w / 2, 0, 1 - TAM_PADRAO.w),
          normY: limitar(y - TAM_PADRAO.h / 2, 0, 1 - TAM_PADRAO.h),
        });
        desenharCampos();
        avisar();
      });
    }
  }

  // Renderiza cada página na largura exibida (nítido em telas de alta densidade)
  async function renderizar() {
    for (const p of estado.paginas) {
      const largura = p.folha.clientWidth || 800;
      const escala = (largura / p.base.width) * Math.min(window.devicePixelRatio || 1, 2);
      const vp = p.page.getViewport({ scale: escala });
      if (p.canvas.width === Math.floor(vp.width)) continue;
      p.canvas.width = Math.floor(vp.width);
      p.canvas.height = Math.floor(vp.height);
      await p.page.render({ canvasContext: p.canvas.getContext('2d'), viewport: vp, canvas: p.canvas }).promise;
    }
  }

  function desenharCampos() {
    for (const p of estado.paginas) p.camada.querySelectorAll('[data-campo]').forEach(el => el.remove());
    const destacar = new Set((op.destacar || []).map(String));
    for (const c of estado.campos) {
      const p = estado.paginas[c.pagina - 1];
      if (!p) continue;
      const cor = corDe(c);
      const el = document.createElement('div');
      el.dataset.campo = c._id;
      const assinado = c.status === 'assinado';
      const realce = destacar.has(String(c.id));
      el.className = 'absolute flex flex-col overflow-hidden rounded border-2 text-[11px] leading-tight select-none';
      Object.assign(el.style, {
        left: `${c.normX * 100}%`, top: `${c.normY * 100}%`, width: `${c.normW * 100}%`, height: `${c.normH * 100}%`,
        borderColor: cor, background: assinado ? 'transparent' : `${cor}1f`,
        borderStyle: assinado ? 'solid' : 'dashed',
        boxShadow: realce ? `0 0 0 3px ${cor}66` : '',
        cursor: op.editavel ? 'move' : 'default',
      });
      if (!assinado) {
        const t = document.createElement('div');
        t.className = 'truncate px-1 py-0.5 font-semibold text-white';
        t.style.background = cor;
        t.textContent = c.rotulo || 'Assinatura';
        el.append(t);
        if (c.status === 'discordou') {
          const d = document.createElement('div');
          d.className = 'px-1 text-[10px] font-medium text-red-700';
          d.textContent = 'Não concordou';
          el.append(d);
        }
      }
      if (op.editavel) {
        const x = document.createElement('button');
        x.type = 'button';
        x.title = 'Remover campo';
        x.setAttribute('aria-label', 'Remover campo');
        x.className = 'absolute right-0.5 top-0.5 flex h-5 w-5 items-center justify-center rounded bg-white/90 text-sm font-bold text-red-700 shadow';
        x.textContent = '×';
        x.addEventListener('click', (e) => {
          e.stopPropagation();
          estado.campos = estado.campos.filter(k => k._id !== c._id);
          desenharCampos();
          avisar();
        });
        const alca = document.createElement('div');
        alca.className = 'absolute bottom-0 right-0 h-3 w-3';
        alca.style.cursor = 'nwse-resize';
        alca.style.background = cor;
        alca.dataset.alca = '1';
        el.append(x, alca);
        arrastavel(el, c, p);
      }
      p.camada.append(el);
    }
  }

  function arrastavel(el, c, p) {
    el.addEventListener('pointerdown', (e) => {
      if (e.target.closest('button')) return;
      e.preventDefault();
      const redimensionar = Boolean(e.target.dataset.alca);
      const r = p.camada.getBoundingClientRect();
      const inicio = { x: e.clientX, y: e.clientY, nx: c.normX, ny: c.normY, nw: c.normW, nh: c.normH };
      el.setPointerCapture(e.pointerId);
      const mover = (ev) => {
        const dx = (ev.clientX - inicio.x) / r.width;
        const dy = (ev.clientY - inicio.y) / r.height;
        if (redimensionar) {
          c.normW = limitar(inicio.nw + dx, 0.05, Math.min(0.6, 1 - c.normX));
          c.normH = limitar(inicio.nh + dy, 0.03, Math.min(0.3, 1 - c.normY));
        } else {
          c.normX = limitar(inicio.nx + dx, 0, 1 - c.normW);
          c.normY = limitar(inicio.ny + dy, 0, 1 - c.normH);
        }
        Object.assign(el.style, { left: `${c.normX * 100}%`, top: `${c.normY * 100}%`, width: `${c.normW * 100}%`, height: `${c.normH * 100}%` });
      };
      const soltar = () => {
        el.removeEventListener('pointermove', mover);
        el.removeEventListener('pointerup', soltar);
        el.removeEventListener('pointercancel', soltar);
        avisar();
      };
      el.addEventListener('pointermove', mover);
      el.addEventListener('pointerup', soltar);
      el.addEventListener('pointercancel', soltar);
    });
  }

  await renderizar();
  desenharCampos();
  let espera;
  window.addEventListener('resize', () => { clearTimeout(espera); espera = setTimeout(renderizar, 200); });

  return {
    campos: () => estado.campos.map(({ _id, ...c }) => c),
    corDe,
    irPara(id) {
      const el = alvo.querySelector(`[data-campo="${CSS.escape(String(id))}"]`);
      if (el) el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    },
    remover(id) {
      estado.campos = estado.campos.filter(k => String(k._id) !== String(id));
      desenharCampos();
      avisar();
    },
  };
}
