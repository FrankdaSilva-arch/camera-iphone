import * as store from './store.js?v=21';
import { readMovie } from './media.js?v=21';
const $ = id => document.getElementById(id);

let toastTimer;
export function toast(msg) {
  $('toast').textContent = msg;
  $('toast').classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => $('toast').classList.remove('show'), 2800);
}

let items = [], urls = [], thumbUrl, current = null;
let selecting = false;
const selected = new Map(); // id -> File já carregado (o share() do iOS exige o toque recente)

const toFile = (meta, blob) => new File([blob], store.fileName(meta), { type: meta.type.split(';')[0], lastModified: meta.date });
const load = async meta => {
  const blob = await store.file(meta.id);
  if (!blob) throw new Error('arquivo não encontrado');
  return toFile(meta, blob);
};

export async function refreshThumb() {
  items = await store.list();
  if (thumbUrl) URL.revokeObjectURL(thumbUrl);
  thumbUrl = items[0]?.thumb ? URL.createObjectURL(items[0].thumb) : null;
  $('open-gallery').style.backgroundImage = thumbUrl ? `url(${thumbUrl})` : '';
}

async function share(files) {
  if (!files.length) return;
  if (navigator.canShare?.({ files })) {
    try { await navigator.share({ files }); }
    catch (e) { if (e.name !== 'AbortError') toast('Não foi possível compartilhar. Tente com menos arquivos.'); }
    return;
  }
  for (const f of files) {
    const a = document.createElement('a'), u = URL.createObjectURL(f);
    a.href = u; a.download = f.name; a.click();
    setTimeout(() => URL.revokeObjectURL(u), 60000);
  }
}

async function render() {
  await refreshThumb();
  urls.forEach(u => URL.revokeObjectURL(u)); urls = [];
  $('g-empty').hidden = items.length > 0;
  $('g-select').hidden = !items.length;
  $('g-grid').replaceChildren(...items.map(m => {
    const b = document.createElement('button');
    const isVideo = m.type.startsWith('video');
    b.setAttribute('aria-label', `${isVideo ? 'Vídeo' : 'Foto'} de ${new Date(m.date).toLocaleString('pt-BR')}`);
    if (m.thumb) { const u = URL.createObjectURL(m.thumb); urls.push(u); b.style.backgroundImage = `url(${u})`; }
    if (isVideo) { const t = document.createElement('b'); t.textContent = m.duration || 'Vídeo'; b.append(t); }
    b.onclick = () => selecting ? toggle(m, b) : view(m);
    return b;
  }));
}

async function toggle(m, el) {
  if (selected.has(m.id)) { selected.delete(m.id); el.classList.remove('sel'); }
  else {
    selected.set(m.id, null); el.classList.add('sel');
    bar();
    try { const f = await load(m); if (selected.has(m.id)) selected.set(m.id, f); }
    catch { selected.delete(m.id); el.classList.remove('sel'); toast('Este arquivo não pôde ser aberto.'); }
  }
  bar();
}
function bar() {
  $('g-bar').hidden = !selecting;
  $('g-delete').disabled = !selected.size;
  $('g-share').disabled = !selected.size || [...selected.values()].includes(null);
}
function setSelecting(on) {
  selecting = on; selected.clear();
  $('g-select').textContent = on ? 'Cancelar' : 'Selecionar';
  document.querySelectorAll('#g-grid .sel').forEach(e => e.classList.remove('sel'));
  bar();
}

const num = (n, d = 1) => n.toFixed(d).replace('.', ',');
const MODES = { foto: 'Foto', retrato: 'Retrato', noite: 'Noite', video: 'Vídeo', cinema: 'Cinema', lapso: 'Time-lapse' };
const LENSES = { principal: 'Traseira principal', ultra: 'Traseira ultra-angular', frontal: 'Frontal' };
const bitrate = k => k >= 1000 ? `${num(k / 1000)} Mbps` : `${k} kbps`;
function details(m, f, movie) {
  const d = new Date(m.date), i = m.info, isVideo = m.type.startsWith('video');
  const rows = [
    ['Data', d.toLocaleDateString('pt-BR', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })],
    ['Hora', d.toLocaleTimeString('pt-BR')],
    ['Resolução', `${m.w} × ${m.h}${isVideo ? '' : ` (${num(m.w * m.h / 1e6)} MP)`}`],
    ['Tamanho', f.size < 1048576 ? `${Math.max(1, Math.round(f.size / 1024))} KB` : `${num(f.size / 1048576)} MB`],
    ['Formato', m.type.includes('png') ? 'PNG (sem perdas)' : m.type.includes('jpeg') ? 'JPEG' : m.type.includes('webm') ? 'WebM' : m.type.includes('quicktime') ? 'MOV' : 'MP4'],
  ];
  if (m.duration) rows.push(['Duração', m.duration]);
  if (movie?.video) rows.push(['Vídeo', [movie.video.codec, movie.video.kbps && bitrate(movie.video.kbps)].filter(Boolean).join(' · ')]);
  if (movie) {
    const a = movie.audio;
    rows.push(['Formato do áudio', a ? a.codec : 'Sem áudio']);
    if (a) rows.push(['Qualidade do áudio', [
      a.kbps && bitrate(a.kbps), a.rate && `${String(a.rate / 1000).replace('.', ',')} kHz`,
      a.bits && `${a.bits} bits`,
      a.channels === 1 ? 'mono' : a.channels === 2 ? 'estéreo' : a.channels && `${a.channels} canais`,
    ].filter(Boolean).join(' · ')]);
  }
  if (i) {
    rows.push(['Modo', MODES[i.mode]], ['Câmera', LENSES[i.lens]], ['Zoom', `${String(i.zoom).replace('.', ',')}×`]);
    if (i.mic) rows.push(['Microfone', i.mic]);
    if (movie?.video?.fps && i.mode !== 'lapso') {
      const { fps, pause } = movie.video; // medido no arquivo: mostra se a gravação perdeu quadros
      rows.push(['Quadros gravados', `${num(fps)} por segundo`], ['Maior pausa', `${Math.round(pause)} ms${pause > 2500 / fps ? ' (houve travada)' : ' (sem travadas)'}`]);
    }
    if (movie?.video && movie.audio && i.mode !== 'lapso') {
      const { video: v, audio: a } = movie, end = a.secs - v.lastAt; // imagem mais curta que o som = fim travado
      rows.push(['Imagem e som', `${num(v.lastAt)} s e ${num(a.secs)} s${end > 1 ? ` (a imagem para ${num(end)} s antes)` : ' (juntos até o fim)'}`]);
      if (i.idle) rows.push(['Câmera parada', `${num(i.idle)} s antes do fim da gravação`]);
    }
    if (i.fps) rows.push(['Quadros da câmera', `${i.fps} fps`]);
    if (i.mirror != null) rows.push(['Espelho', i.mirror ? 'Ligado' : 'Desligado']);
    rows.push(['Estilo', i.style], ['Luz', `${i.ev > 0 ? '+' : ''}${num(i.ev)}`]);
    if (i.mode === 'retrato' || i.mode === 'cinema') rows.push(['Desfoque do fundo', i.blur ? `${Math.round(i.blur * 100)}%` : 'Não aplicado']);
    if (i.cut) rows.push(['Recorte da pessoa', i.cut]);
    rows.push(['Flash', i.flash ? 'Ligado' : 'Desligado']);
  }
  rows.push(['Arquivo', f.name]);
  $('v-info').replaceChildren(...rows.map(([k, v]) => {
    const r = document.createElement('div'), t = document.createElement('dt'), x = document.createElement('dd');
    t.textContent = k; x.textContent = v; r.append(t, x);
    return r;
  }));
}
function showInfo(on) {
  $('v-info').hidden = !on; $('v-info').scrollTop = 0;
  $('v-more').setAttribute('aria-expanded', on);
}

/* Visor: a foto aberta e as duas vizinhas ficam prontas, lado a lado, para passar com o dedo. */
const slides = new Map(); // id -> { box, el, m, f, url }
let at = -1;              // posição da foto aberta em items
const GAP = 20;           // espaço entre as fotos ao arrastar

function makeSlide(m) {
  const s = { m, box: document.createElement('div') };
  s.box.className = 'slide';
  slides.set(m.id, s);
  $('v-media').append(s.box);
  s.ready = load(m).then(f => {
    if (slides.get(m.id) !== s) return;
    s.f = f; s.url = URL.createObjectURL(f);
    const el = s.el = document.createElement(m.type.startsWith('video') ? 'video' : 'img');
    if (el.tagName === 'VIDEO') { el.controls = true; el.playsInline = true; el.preload = 'metadata'; }
    else { el.alt = 'Foto capturada'; el.draggable = false; }
    el.src = s.url;
    s.box.append(el);
  });
  s.ready.catch(() => {});
  return s;
}
function dropSlide(s) {
  slides.delete(s.m.id);
  if (s.el?.tagName === 'VIDEO') { s.el.pause(); s.el.removeAttribute('src'); s.el.load(); }
  s.box.remove();
  if (s.url) URL.revokeObjectURL(s.url);
}
// Põe cada foto no lugar; dx = quanto o dedo arrastou.
function place(dx = 0, smooth = false) {
  const w = $('v-media').clientWidth + GAP;
  for (const s of slides.values()) {
    const k = items.indexOf(s.m) - at;
    s.box.style.transition = smooth ? 'transform .28s cubic-bezier(.2,.8,.2,1)' : 'none';
    s.box.style.transform = `translate3d(${k * w + dx}px,0,0)`;
  }
}
async function show(i, smooth = false) {
  resetZoom();
  if (current?.el?.tagName === 'VIDEO') current.el.pause();
  at = i;
  const m = items[i], near = [items[i - 1], m, items[i + 1]].filter(Boolean);
  for (const n of near) if (!slides.has(n.id)) {
    const s = makeSlide(n), side = Math.sign(items.indexOf(n) - at);
    s.box.style.transform = `translate3d(${side * 2 * $('v-media').clientWidth}px,0,0)`;
  }
  const s = current = slides.get(m.id);
  place(0, smooth);
  for (const o of [...slides.values()]) if (!near.includes(o.m)) dropSlide(o);
  $('v-meta').textContent = `${i + 1} de ${items.length}`;
  $('v-share').disabled = true;
  try { await s.ready; } catch { if (current === s) toast('Este arquivo não pôde ser aberto.'); return; }
  if (current !== s) return;
  $('v-share').disabled = false;
  $('v-meta').textContent = `${i + 1} de ${items.length} · ${m.w} × ${m.h} · ${num(s.f.size / 1048576)} MB`;
  const movie = m.type.startsWith('video') && !m.type.includes('webm') ? await readMovie(s.f).catch(() => null) : null;
  if (current === s) details(m, s.f, movie);
}
function view(m) {
  $('v-info').replaceChildren(); showInfo(false);
  $('viewer').hidden = false;
  show(items.indexOf(m));
}
function closeView() {
  current = null; at = -1;
  for (const s of [...slides.values()]) dropSlide(s);
  $('viewer').hidden = true;
}

/* Gestos do visor: um dedo passa as fotos (ou move a foto ampliada), dois dedos dão zoom, dois toques ampliam. */
const MAX_ZOOM = 6;
const zoom = { k: 1, x: 0, y: 0 };
function applyZoom(smooth = false) {
  const el = current?.el;
  if (!el || el.tagName === 'VIDEO') return;
  el.style.transition = smooth ? 'transform .22s ease-out' : 'none';
  el.style.transform = zoom.k === 1 && !zoom.x && !zoom.y ? '' : `translate(${zoom.x}px,${zoom.y}px) scale(${zoom.k})`;
}
function resetZoom(smooth = false) { zoom.k = 1; zoom.x = zoom.y = 0; applyZoom(smooth); }
// Não deixa a foto ampliada sair da tela.
function clampZoom() {
  const box = $('v-media'), el = current?.el, W = box.clientWidth, H = box.clientHeight;
  zoom.k = Math.min(MAX_ZOOM, Math.max(1, zoom.k));
  const fit = Math.min(W / (el?.naturalWidth || W), H / (el?.naturalHeight || H));
  const mx = Math.max(0, ((el?.naturalWidth || W) * fit * zoom.k - W) / 2), my = Math.max(0, ((el?.naturalHeight || H) * fit * zoom.k - H) / 2);
  zoom.x = Math.min(mx, Math.max(-mx, zoom.x)); zoom.y = Math.min(my, Math.max(-my, zoom.y));
}
// Amplia mantendo parado o ponto (px, py), medido a partir do centro.
function zoomAt(k, px, py) {
  zoom.x = px - (px - zoom.x) * k / zoom.k; zoom.y = py - (py - zoom.y) * k / zoom.k; zoom.k = k;
}
function initGestures() {
  const box = $('v-media'), touches = new Map();
  let mode = null, start = null, pinch = null, lastTap = null;
  const center = e => { const r = box.getBoundingClientRect(); return { x: e.clientX - r.left - r.width / 2, y: e.clientY - r.top - r.height / 2 }; };
  const pair = () => { const [a, b] = [...touches.values()]; return { d: Math.hypot(a.x - b.x, a.y - b.y), x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }; };
  const isPhoto = () => current?.el?.tagName === 'IMG';
  const begin = p => { start = { ...p, t: performance.now(), zx: zoom.x, zy: zoom.y }; };

  box.addEventListener('pointerdown', e => {
    if (!current || e.button) return;
    // A parte de baixo do vídeo é dos controles: arrastar ali muda o tempo do vídeo.
    if (!touches.size && current.el?.tagName === 'VIDEO' && box.getBoundingClientRect().bottom - e.clientY < 90) return;
    if (touches.size >= 2) return;
    touches.set(e.pointerId, center(e));
    if (touches.size === 1) { mode = 'wait'; begin(center(e)); }
    else if (isPhoto()) {
      if (mode === 'swipe') place(0, true);
      mode = 'pinch'; pinch = { ...pair(), k: zoom.k };
      for (const id of touches.keys()) box.setPointerCapture(id);
    }
  });
  box.addEventListener('pointermove', e => {
    if (!touches.has(e.pointerId)) return;
    const p = center(e); touches.set(e.pointerId, p);
    if (mode === 'pinch' && touches.size === 2) {
      const now = pair();
      zoomAt(Math.min(MAX_ZOOM, Math.max(0.7, pinch.k * now.d / pinch.d)), pinch.x, pinch.y);
      zoom.x += now.x - pinch.x; zoom.y += now.y - pinch.y;
      pinch.x = now.x; pinch.y = now.y;
      applyZoom();
      return;
    }
    const dx = p.x - start.x, dy = p.y - start.y;
    if (mode === 'wait' && Math.hypot(dx, dy) > 8) {
      const side = Math.abs(dx) > Math.abs(dy);
      if (zoom.k > 1) { // ampliada e já na borda: arrastar para fora passa a foto
        const x = zoom.x; zoom.x += Math.sign(dx) * 2; clampZoom();
        const stuck = Math.abs(zoom.x - x) < 1; zoom.x = x;
        mode = side && stuck && items[at - Math.sign(dx)] ? 'swipe' : 'pan';
      } else mode = side ? 'swipe' : 'none';
      if (mode !== 'none') box.setPointerCapture(e.pointerId);
    }
    if (mode === 'pan') { zoom.x = start.zx + dx; zoom.y = start.zy + dy; clampZoom(); applyZoom(); }
    if (mode === 'swipe') place(items[at - Math.sign(dx)] ? dx : dx * 0.3); // na ponta, a foto resiste
  });
  const end = e => {
    if (!touches.has(e.pointerId)) return;
    const p = e.type === 'pointerup' ? center(e) : touches.get(e.pointerId);
    touches.delete(e.pointerId);
    if (mode === 'pinch') {
      const small = zoom.k < 1.05;
      if (small) resetZoom(true); else { clampZoom(); applyZoom(true); }
      lastTap = null;
      const [rest] = touches.values(); // o dedo que ficou continua movendo a foto
      if (rest) { mode = small ? 'none' : 'pan'; begin(rest); } else mode = null;
      return;
    }
    if (touches.size) return;
    const dx = p.x - start.x, ms = performance.now() - start.t, was = mode;
    mode = null;
    if (was === 'swipe') {
      const next = at - Math.sign(dx), far = Math.abs(dx) > box.clientWidth * 0.25 || (Math.abs(dx) > 30 && Math.abs(dx) / ms > 0.4);
      if (e.type === 'pointerup' && far && items[next]) show(next, true); else place(0, true);
    } else if (was === 'wait' && e.type === 'pointerup' && isPhoto() && ms < 300) {
      if (lastTap && performance.now() - lastTap.t < 320 && Math.hypot(p.x - lastTap.x, p.y - lastTap.y) < 40) {
        lastTap = null;
        if (zoom.k > 1) resetZoom(true); else { zoomAt(2.5, p.x, p.y); clampZoom(); applyZoom(true); }
      } else lastTap = { ...p, t: performance.now() };
    }
  };
  box.addEventListener('pointerup', end);
  box.addEventListener('pointercancel', end);
  box.addEventListener('dragstart', e => e.preventDefault());
  addEventListener('resize', () => { if (current) { resetZoom(); place(); } });
  addEventListener('keydown', e => {
    if ($('viewer').hidden || current?.el?.tagName === 'VIDEO' && document.activeElement === current.el) return;
    const next = at + (e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0);
    if (next !== at && items[next]) show(next, true);
  });
}

async function erase(ids) {
  const what = ids.length === 1 ? 'este item' : `estes ${ids.length} itens`;
  if (!confirm(`Apagar ${what} da app? O que já foi salvo em Fotos continua lá.`)) return false;
  await store.remove(ids);
  setSelecting(false);
  await render();
  return true;
}

export function initGallery({ onOpen, onClose }) {
  $('open-gallery').onclick = async () => { onOpen(); $('gallery').hidden = false; setSelecting(false); await render(); };
  $('g-close').onclick = () => { setSelecting(false); $('gallery').hidden = true; onClose(); };
  $('g-select').onclick = () => setSelecting(!selecting);
  $('g-share').onclick = () => share([...selected.values()]);
  $('g-delete').onclick = () => erase([...selected.keys()]);
  initGestures();
  $('v-close').onclick = closeView;
  $('v-more').onclick = () => showInfo($('v-info').hidden);
  $('v-share').onclick = () => { if (current?.f) share([current.f]); };
  $('v-delete').onclick = async () => { if (await erase([current.m.id])) closeView(); };
}
