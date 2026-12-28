// Assinatura digital — visualizador e editor de campos (pdf.js + camada por cima)
//
// Os campos são guardados em frações da página (0..1, origem no canto superior
// esquerdo, como o pdf.js mostra). Na tela cada campo é posicionado em % da
// página, então zoom e tamanho de tela não mudam a posição.
import * as pdfjs from '/libs/pdfjs/pdf.min.mjs';

pdfjs.GlobalWorkerOptions.workerSrc = '/libs/pdfjs/pdf.worker.min.mjs';

const PALETA = ['#2563eb', '#db2777', '#059669', '#d97706', '#7c3aed', '#0891b2', '#dc2626', '#4d7c0f', '#9333ea', '#0f766e'];
// Tamanho do carimbo em pt (igual a CARIMBO_PT em services/assinatura/carimbo.js)
const CARIMBO_PT = { w: 210, h: 70 };
const LEGAL = 'Assinatura eletrônica simples – Lei 14.063/2020, art. 4º, I';
// Molde das linhas do carimbo, para ver no editor o espaço que ele ocupa
const molde = (rotulo) => [
  { texto: rotulo || 'Assinatura', estilo: 'negrito' },
  { texto: 'Cargo', estilo: 'molde' },
  { texto: 'CPF: ***.***.***-**', estilo: 'molde' },
  { texto: 'Data/Hora: dd/mm/aaaa hh:mm:ss', estilo: 'molde' },
  { texto: 'IP: 000.000.000.000 · Cidade/UF', estilo: 'molde' },
  { texto: 'Código de verificação: XXXXXXXXXXXXXXXX', estilo: 'molde' },
  { texto: LEGAL, estilo: 'molde' },
];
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
 *   paginas    números das páginas a mostrar (padrão: todas)
 *   paginado   mostra uma página por vez, trocada por setas (botões e teclado)
 *   campo.previa  linhas [{ texto, estilo }] para mostrar como o carimbo vai ficar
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
  let atual = 0; // índice em mostrar (modo paginado)
  let nav = null;

  const mostrar = (op.paginas && op.paginas.length ? op.paginas : Array.from({ length: doc.numPages }, (_, i) => i + 1))
    .filter(n => n >= 1 && n <= doc.numPages);
  for (const n of mostrar) {
    const page = await doc.getPage(n);
    const base = page.getViewport({ scale: 1 });
    const bloco = document.createElement('div');
    bloco.className = op.paginado ? '' : 'mb-4';
    bloco.dataset.bloco = String(n);
    const rotulo = document.createElement('div');
    rotulo.className = op.paginado ? 'hidden' : 'mb-1 text-xs text-muted';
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
    estado.paginas[n - 1] = { n, page, base, canvas, camada, folha, bloco };

    if (op.editavel) {
      camada.addEventListener('click', (e) => {
        if (e.target !== camada) return;
        const pen = op.caneta && op.caneta();
        if (!pen) { op.semCaneta && op.semCaneta(); return; }
        const r = camada.getBoundingClientRect();
        const x = (e.clientX - r.left) / r.width;
        const y = (e.clientY - r.top) / r.height;
        // Campo do tamanho exato do carimbo nesta página
        const w = Math.min(0.98, CARIMBO_PT.w / base.width);
        const h = Math.min(0.98, CARIMBO_PT.h / base.height);
        estado.campos.push({
          ...pen, _id: `n${Date.now()}${estado.seq++}`, pagina: n, status: 'pendente',
          normW: w, normH: h,
          normX: limitar(x - w / 2, 0, 1 - w),
          normY: limitar(y - h / 2, 0, 1 - h),
        });
        desenharCampos();
        avisar();
      });
    }
  }

  // Modo paginado: barra com setas; só a página atual fica visível
  const SETA = (d) => `<svg class="h-5 w-5" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="${d}"/></svg>`;
  if (op.paginado) {
    nav = document.createElement('div');
    nav.className = 'sticky top-16 z-10 -mx-3 -mt-3 mb-3 flex items-center justify-center gap-3 rounded-t-lg bg-active/95 px-3 py-2 text-sm backdrop-blur sm:-mx-5 sm:-mt-5';
    nav.innerHTML = `<button type="button" data-nav="-1" class="btn-secondary !h-9 !px-2.5" aria-label="Página anterior" title="Página anterior (←)">${SETA('M15 19l-7-7 7-7')}</button>`
      + '<span class="min-w-[8rem] text-center font-medium text-ink" data-nav-rotulo aria-live="polite"></span>'
      + `<button type="button" data-nav="1" class="btn-secondary !h-9 !px-2.5" aria-label="Próxima página" title="Próxima página (→)">${SETA('M9 5l7 7-7 7')}</button>`;
    alvo.prepend(nav);
    nav.querySelectorAll('[data-nav]').forEach(b => b.addEventListener('click', () => irParaPagina(atual + Number(b.dataset.nav))));
    document.addEventListener('keydown', (e) => {
      if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey) return;
      if (e.target.closest && e.target.closest('input, textarea, select, [contenteditable], dialog')) return;
      if (document.querySelector('dialog[open]')) return;
      if (e.key === 'ArrowLeft') { e.preventDefault(); irParaPagina(atual - 1); }
      if (e.key === 'ArrowRight') { e.preventDefault(); irParaPagina(atual + 1); }
    });
  }
  function mostrarPagina() {
    if (!op.paginado) return;
    mostrar.forEach((n, i) => { estado.paginas[n - 1].bloco.hidden = i !== atual; });
    nav.querySelector('[data-nav-rotulo]').textContent = `Página ${mostrar[atual]} de ${doc.numPages}`;
    nav.querySelector('[data-nav="-1"]').disabled = atual === 0;
    nav.querySelector('[data-nav="1"]').disabled = atual === mostrar.length - 1;
  }
  async function irParaPagina(i) {
    const novo = Math.max(0, Math.min(mostrar.length - 1, i));
    if (novo === atual && nav && nav.dataset.pronto) return;
    atual = novo;
    if (nav) nav.dataset.pronto = '1';
    mostrarPagina();
    await renderizar();
    ajustarFonte();
  }

  // Renderiza cada página visível na largura exibida (nítido em telas de alta densidade)
  async function renderizar() {
    for (const p of estado.paginas.filter(Boolean)) {
      if (p.bloco.hidden) continue;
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
    for (const p of estado.paginas.filter(Boolean)) p.camada.querySelectorAll('[data-campo]').forEach(el => el.remove());
    const destacar = new Set((op.destacar || []).map(String));
    for (const c of estado.campos) {
      const p = estado.paginas[c.pagina - 1];
      if (!p) continue;
      const cor = corDe(c);
      const el = document.createElement('div');
      el.dataset.campo = c._id;
      const assinado = c.status === 'assinado';
      const realce = destacar.has(String(c.id));
      // Prévia real (diálogo de assinar) ou molde (campo ainda não assinado)
      const linhas = Array.isArray(c.previa) && c.previa.length ? c.previa : (!assinado ? molde(c.rotulo) : null);
      const previa = Boolean(linhas);
      el.className = 'absolute flex select-none flex-col rounded-sm leading-tight';
      Object.assign(el.style, {
        left: `${c.normX * 100}%`, top: `${c.normY * 100}%`, width: `${c.normW * 100}%`, height: `${c.normH * 100}%`,
        // outline fica por fora: não rouba espaço do texto
        outline: assinado ? 'none' : `${c.previa ? 1 : 2}px solid ${c.previa ? cor + '99' : cor}`,
        background: assinado ? 'transparent' : c.previa ? '#fff' : 'rgba(255,255,255,.94)',
        boxShadow: realce ? `0 0 0 3px ${cor}55` : '',
        cursor: op.editavel ? 'move' : 'default',
      });
      if (previa) {
        // Como o carimbo vai ficar: mesmas linhas, tamanho proporcional à página
        el.classList.add('justify-start', 'overflow-hidden');
        el.style.paddingTop = '0.27em'; // 2 pt, como no carimbo
        el.dataset.previa = '1';
        const cores = { negrito: c.previa ? '#111' : cor, normal: '#333', cinza: '#6b6b6b', link: '#1d4fbf', italico: '#6b6b6b', molde: '#9aa3af' };
        for (const l of linhas) {
          const d = document.createElement('div');
          d.className = 'truncate';
          d.style.padding = '0 0.27em'; // 2 pt, como no carimbo
          d.style.color = cores[l.estilo] || '#333';
          if (l.estilo === 'negrito') d.style.fontWeight = '700';
          if (l.estilo === 'italico') d.style.fontStyle = 'italic';
          d.textContent = l.texto;
          el.append(d);
        }
      } else if (!assinado) {
        el.classList.add('items-center', 'justify-center', 'text-center');
        const t = document.createElement('div');
        t.className = 'max-w-full truncate px-1 text-[11px] font-medium';
        t.style.color = cor;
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
        x.className = 'absolute -right-2 -top-2 flex h-4 w-4 items-center justify-center rounded-full border border-gray-300 bg-white text-[11px] leading-none text-gray-600 shadow-sm hover:border-red-400 hover:text-red-600';
        x.textContent = '×';
        x.addEventListener('click', (e) => {
          e.stopPropagation();
          estado.campos = estado.campos.filter(k => k._id !== c._id);
          desenharCampos();
          avisar();
        });
        // Tamanho fixo (o do carimbo): o campo só se move
        el.append(x);
        arrastavel(el, c, p);
      }
      p.camada.append(el);
    }
    ajustarFonte();
  }

  // Texto da prévia em 7,5 pt da página, na escala em que ela aparece
  function ajustarFonte() {
    for (const p of estado.paginas.filter(Boolean)) {
      const px = (p.folha.clientWidth / p.base.width) * 7.5;
      p.camada.querySelectorAll('[data-previa]').forEach(el => { el.style.fontSize = `${px}px`; el.style.lineHeight = '1.25'; });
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

  // Campo maior que o carimbo (criado antes do tamanho fixo): fica do tamanho
  // do carimbo, no mesmo canto superior esquerdo — o carimbo sai lá, alinhado
  // ao topo. No editor, o tamanho novo é gravado ao salvar.
  for (const c of estado.campos) {
    const p = estado.paginas[c.pagina - 1];
    if (!p || c.status === 'assinado') continue;
    c.normW = Math.min(Number(c.normW), CARIMBO_PT.w / p.base.width);
    c.normH = Math.min(Number(c.normH), CARIMBO_PT.h / p.base.height);
  }
  mostrarPagina();
  await renderizar();
  desenharCampos();
  let espera;
  window.addEventListener('resize', () => { clearTimeout(espera); espera = setTimeout(() => { renderizar(); ajustarFonte(); }, 200); });

  return {
    ajustar: () => renderizar().then(ajustarFonte),
    campos: () => estado.campos.map(({ _id, ...c }) => c),
    corDe,
    async irPara(id) {
      const c = estado.campos.find(k => String(k._id) === String(id) || String(k.id) === String(id));
      if (op.paginado && c) await irParaPagina(mostrar.indexOf(c.pagina));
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
