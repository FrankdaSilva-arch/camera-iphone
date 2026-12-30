import * as store from './store.js?v=17';
import { readMovie } from './media.js?v=17';
const $ = id => document.getElementById(id);

let toastTimer;
export function toast(msg) {
  $('toast').textContent = msg;
  $('toast').classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => $('toast').classList.remove('show'), 2800);
}

let items = [], urls = [], thumbUrl, viewUrl, current = null;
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
    rows.push(['Estilo', i.style], ['Luz', `${i.ev > 0 ? '+' : ''}${num(i.ev)}`]);
    if (i.mode === 'retrato' || i.mode === 'cinema') rows.push(['Desfoque do fundo', i.blur ? `${Math.round(i.blur * 100)}%` : 'Não aplicado']);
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

async function view(m) {
  let f;
  try { f = await load(m); } catch { toast('Este arquivo não pôde ser aberto.'); return; }
  current = { m, f };
  viewUrl = URL.createObjectURL(f);
  const el = document.createElement(m.type.startsWith('video') ? 'video' : 'img');
  if (el.tagName === 'VIDEO') { el.controls = true; el.playsInline = true; } else el.alt = 'Foto capturada';
  el.src = viewUrl;
  $('v-media').replaceChildren(el);
  $('v-meta').textContent = `${m.w} × ${m.h} · ${(f.size / 1048576).toFixed(1).replace('.', ',')} MB`;
  const movie = m.type.startsWith('video') && !m.type.includes('webm') ? await readMovie(f).catch(() => null) : null;
  details(m, f, movie); showInfo(false);
  $('viewer').hidden = false;
}
function closeView() {
  $('v-media').replaceChildren(); $('viewer').hidden = true;
  if (viewUrl) URL.revokeObjectURL(viewUrl);
  viewUrl = current = null;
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
  $('v-close').onclick = closeView;
  $('v-more').onclick = () => showInfo($('v-info').hidden);
  $('v-share').onclick = () => share([current.f]);
  $('v-delete').onclick = async () => { if (await erase([current.m.id])) closeView(); };
}
