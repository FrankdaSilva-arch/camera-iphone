import { Renderer, STYLES } from './render.js?v=21';
import * as store from './store.js?v=21';
import { readMovie } from './media.js?v=21';
import { loadPortrait, portraitReady, personMask, loadFine, fineReady, fineMask } from './portrait.js?v=21';
import { initGallery, refreshThumb, toast } from './gallery.js?v=21';

const $ = id => document.getElementById(id);
const app = $('app'), video = $('video'), frame = $('frame'), stage = $('stage');
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const wait = ms => new Promise(r => setTimeout(r, ms));
const even = n => Math.max(2, Math.round(n / 2) * 2);

/* ---------- Estado ---------- */
const saved = (() => { try { return JSON.parse(localStorage.camera || '{}'); } catch { return {}; } })();
const S = { aspect: '4:3', res: '1080p', fps: 60, timer: 0, grid: false, style: 'padrao', blur: 0.6, remote: null, audio: 'aac', voice: false, codec: 'hevc', mic: null, micWay: null, mirrorPhoto: false, mirrorVideo: false, ...saved,
  mode: 'foto', front: false, zoom: 1, ev: 0, flash: false, clap: false };
if (!STYLES[S.style]) S.style = 'padrao';
if (typeof S.voice === 'string') S.voice = S.voice !== 'off'; // a versão 15 guardava o filtro de voz como texto
if (!saved.codec) S.fps = 60; // versão 11: quem já usava a app passa uma vez para 60 fps, mais fluido
function persist() {
  const { aspect, res, fps, timer, grid, style, blur, remote, audio, voice, codec, mic, micWay, mirrorPhoto, mirrorVideo } = S;
  try { localStorage.camera = JSON.stringify({ aspect, res, fps, timer, grid, style, blur, remote, audio, voice, codec, mic, micWay, mirrorPhoto, mirrorVideo }); } catch { /* sem armazenamento */ }
}
const isMovie = () => S.mode === 'video' || S.mode === 'cinema' || S.mode === 'lapso';
const hasSound = () => S.mode === 'video' || S.mode === 'cinema';
const hasBlur = () => S.mode === 'retrato' || S.mode === 'cinema';
const movieFps = () => S.mode === 'video' ? S.fps : 30;

let stream = null, track = null, caps = {}, openToken = 0, ready = false;
let lenses = { wide: null, ultra: null }, usingUltra = false;
let nativeZ = 1, zoomBusy = false;
let rec = null;       // gravação em curso
let busy = false;     // foto em curso
let previewR = null, photoR = null;

/* ---------- Abrir a câmera ---------- */
function stopStream() {
  stopListening();
  stream?.getTracks().forEach(t => t.stop());
  stream = track = null; ready = false;
}
function constraints(deviceId) {
  const big = !isMovie();
  const [w, h] = big ? [4032, 3024] : S.mode === 'video' && S.res === '4K' ? [3840, 2160] : [1920, 1080];
  const v = { width: { ideal: w }, height: { ideal: h }, frameRate: { ideal: movieFps() } };
  if (deviceId) v.deviceId = { exact: deviceId };
  else v.facingMode = { ideal: S.front ? 'user' : 'environment' };
  return v;
}
async function getStream(deviceId) {
  const v = constraints(deviceId);
  if (!hasSound()) {
    if (S.clap && !isMovie()) {
      // Sem os filtros de voz, que apagariam a palma.
      const audio = { echoCancellation: false, noiseSuppression: false, autoGainControl: false };
      try { return await navigator.mediaDevices.getUserMedia({ video: v, audio }); }
      catch { S.clap = false; toast('Sem acesso ao microfone: a palma foi desligada.'); }
    }
    return navigator.mediaDevices.getUserMedia({ video: v });
  }
  let s;
  try { s = await navigator.mediaDevices.getUserMedia({ video: v, audio: soundRules() }); }
  catch (e) {
    s = await navigator.mediaDevices.getUserMedia({ video: v });
    toast('Sem acesso ao microfone: o vídeo sairá sem som.');
    return s;
  }
  return s; // o microfone externo entra depois, com a câmera já ligada (settleMic)
}

/* ---------- Microfone ---------- */
// Com o filtro de voz o iOS deixa o som com cara de ligação telefônica; sem ele, vem o som natural do microfone.
const soundRules = () => ({ echoCancellation: S.voice, noiseSuppression: S.voice, autoGainControl: S.voice });
const OWN_MIC = /iphone|ipad|built-?in|internal|intern[ao]|integrad|embutid|default|padrão|communications/i;
const BLUETOOTH = /airpods|bluetooth|hands-?free/i; // só por escolha: o som do Bluetooth costuma ser pior
let mics = [], micsSeen = '';
async function listMics() {
  mics = (await navigator.mediaDevices.enumerateDevices()).filter(d => d.kind === 'audioinput' && d.label);
  return mics;
}
const isExternal = label => !!label && !OWN_MIC.test(label);
// A escolha da pessoa; no automático, um microfone externo ligado no iPhone vem antes do interno.
const wantedMic = () => mics.find(m => m.label === S.mic) ?? mics.find(m => isExternal(m.label) && !BLUETOOTH.test(m.label));
const usesMic = (t, m) => t.label === m.label || t.getSettings().deviceId === m.deviceId;
// O Safari lista o microfone externo, mas entrega o do iPhone se ele for pedido com o som parado.
// Com o som e a câmera já funcionando, a troca é aceita (visto no Safari 26.6 com um Lark M2).
const openAudio = async audio => (await navigator.mediaDevices.getUserMedia({ audio })).getAudioTracks()[0];
const exactly = (id, rules = soundRules()) => openAudio({ ...rules, deviceId: { exact: id } });
const session = type => { try { if (navigator.audioSession) navigator.audioSession.type = type; } catch { /* sem suporte */ } };
// now = microfone ligado neste momento. O que funcionar fica guardado em S.micWay.
const WAYS = {
  troca: id => exactly(id),
  reabre: async (id, now) => {
    now.stop(); await wait(600);
    const first = await openAudio(soundRules());
    try { await wait(500); return await exactly(id); } finally { first.stop(); }
  },
  filtro: id => exactly(id, { echoCancellation: !S.voice, noiseSuppression: !S.voice, autoGainControl: !S.voice }),
  sessao: async id => { session('play-and-record'); await wait(300); return exactly(id); },
  repete: async id => {
    const first = await exactly(id);
    try { await wait(1000); return await exactly(id); } finally { first.stop(); }
  },
};
let micRefused = ''; // microfone que falhou em todas as tentativas: não insiste até algo mudar
// Troca o microfone de uma gravação aberta. Devolve o que aconteceu; ok = o microfone certo ficou ligado.
async function tryWay(s, way, label, valid) {
  const now = s.getAudioTracks()[0];
  let t = null, ok = false, note;
  try {
    const want = (await listMics()).find(m => m.label === label); // o identificador pode mudar a cada vez
    if (!want) return { note: 'sumiu da lista' };
    t = await WAYS[way](want.deviceId, now);
    if (now !== t) now.stop();
    await wait(500);
    ok = t.readyState === 'live' && usesMic(t, want);
    note = ok ? 'funcionou' : `veio ${t.label || 'sem nome'}${t.readyState === 'live' ? '' : ' (parado)'}`;
  } catch (e) { note = e.name || 'erro'; }
  if (way === 'sessao' && !ok) session('auto');
  if (!valid()) { t?.stop(); return { note: 'cancelado' }; } // a câmera fechou no meio
  if (t?.readyState !== 'live' && now.readyState !== 'live') t = await openAudio(soundRules()).catch(() => null); // nunca fica mudo
  if (!valid()) { t?.stop(); return { note: 'cancelado' }; }
  if (t && t !== now) { s.removeTrack(now); now.stop(); s.addTrack(t); }
  return { ok, note };
}
async function useBestMic(s, valid) {
  try {
    await listMics();
    const want = wantedMic(), now = s.getAudioTracks()[0];
    if (!valid() || !want || !now || (now.readyState === 'live' && usesMic(now, want)) || micRefused === want.label) return;
    if (!isExternal(want.label)) { await tryWay(s, 'troca', want.label, valid); return; }
    const best = WAYS[S.micWay] ? S.micWay : 'troca';
    for (const way of [best, best === 'reabre' ? 'troca' : 'reabre', best]) {
      if ((await tryWay(s, way, want.label, valid)).ok || !valid()) return;
    }
    micRefused = want.label;
  } catch (e) { console.warn(e); }
}
// Acerta o microfone com a câmera já na tela; a gravação espera terminar.
let settling = null;
function settleMic(s) {
  const job = useBestMic(s, () => s === stream).finally(() => {
    if (settling === job) settling = null;
    if (s === stream) layout();
  });
  settling = job;
  layout();
  return job;
}
const micName = () => stream?.getAudioTracks()[0]?.label || '';
let micTimer, micChanged = false; // mudou durante uma gravação: reabre quando ela terminar
navigator.mediaDevices?.addEventListener?.('devicechange', () => {
  clearTimeout(micTimer);
  micTimer = setTimeout(async () => { // o iOS avisa várias vezes ao ligar um aparelho
    await listMics();
    if (mics.map(m => m.label).sort().join('|') !== micsSeen) micRefused = '';
    micUi();
    if (!hasSound() || !ready || mics.map(m => m.label).sort().join('|') === micsSeen) return;
    if (rec) { micChanged = true; toast('O microfone mudou. Pare e grave de novo para usar o novo.'); return; }
    await openCamera();
    if (micName()) toast(`Microfone: ${micName()}`);
  }, 700);
});
// Os nomes das câmeras só aparecem depois da permissão e vêm no idioma do aparelho.
async function findLenses() {
  const cams = (await navigator.mediaDevices.enumerateDevices()).filter(d => d.kind === 'videoinput');
  const back = cams.filter(d => /back|rear|traseira/i.test(d.label));
  const multi = /dual|dupl|tripl/i;
  lenses.ultra = back.find(d => /ultra/i.test(d.label) && !multi.test(d.label))?.deviceId ?? null;
  lenses.wide = back.find(d => !/ultra|tele/i.test(d.label) && !multi.test(d.label))?.deviceId ?? null;
}
const wantsUltra = () => !S.front && S.zoom < 1 && !!lenses.ultra;

async function openCamera() {
  const token = ++openToken;
  stopStream();
  $('error').hidden = true;
  if (!navigator.mediaDevices?.getUserMedia) {
    showError('Este endereço não permite usar a câmera.\nAbra a app por um link https:// no Safari.');
    return;
  }
  try {
    let ultra = wantsUltra();
    let s = await getStream(S.front ? null : ultra ? lenses.ultra : lenses.wide);
    if (token !== openToken) { s.getTracks().forEach(t => t.stop()); return; }
    if (!S.front && !lenses.wide) {
      await findLenses();
      const id = s.getVideoTracks()[0].getSettings().deviceId;
      ultra = wantsUltra();
      const target = ultra ? lenses.ultra : lenses.wide;
      if (target && id && target !== id) {
        s.getTracks().forEach(t => t.stop());
        s = await getStream(target);
      }
      if (token !== openToken) { s.getTracks().forEach(t => t.stop()); return; }
    }
    stream = s; track = s.getVideoTracks()[0]; usingUltra = ultra;
    caps = track.getCapabilities?.() ?? {};
    nativeZ = track.getSettings().zoom ?? 1;
    track.onended = () => { if (token === openToken) { endRecording(); showError('A câmera foi interrompida por outro app.'); } };
    video.srcObject = s;
    await video.play().catch(() => {});
    if (token !== openToken) return;
    ready = true;
    if (!canFlash()) S.flash = false;
    applyZoom(); syncTorch(); ui();
    if (S.clap && !isMovie()) listen(s);
    if (hasSound()) {
      micsSeen = (await listMics().catch(() => [])).map(m => m.label).sort().join('|');
      if (s !== stream) return;
      settleMic(s).then(() => { if (s === stream) checkCodec(); });
    }
  } catch (e) {
    if (token !== openToken) return;
    showError(e.name === 'NotAllowedError'
      ? 'A câmera está sem permissão.\nLibere em Ajustes › Apps › Safari › Câmera e tente de novo.'
      : e.name === 'NotFoundError' ? 'Nenhuma câmera foi encontrada neste aparelho.'
      : 'Não foi possível abrir a câmera. Feche outros apps que a usem e tente de novo.');
  }
}
function showError(msg) {
  stopStream();
  $('error').firstElementChild.textContent = msg;
  $('error').hidden = false;
}

/* ---------- Disparo por palma ---------- */
let audioCtx = null, clapModule = null, clapNodes = null;
function stopListening() {
  clapNodes?.forEach(n => n.disconnect());
  clapNodes = null;
}
async function listen(s) {
  try {
    await (clapModule ??= audioCtx.audioWorklet.addModule('clap.js?v=21'));
    await Promise.race([audioCtx.resume(), wait(1000)]);
    if (s !== stream || !s.getAudioTracks().length) return;
    stopListening();
    const src = audioCtx.createMediaStreamSource(s), node = new AudioWorkletNode(audioCtx, 'clap');
    const mute = audioCtx.createGain(); mute.gain.value = 0; // mantém a análise ativa sem tocar nada
    src.connect(node).connect(mute).connect(audioCtx.destination);
    node.port.onmessage = () => { if (s === stream && S.clap && !busy && !rec && performance.now() - snapAt > 1000) takePhoto(2); };
    clapNodes = [src, node, mute];
  } catch (e) {
    console.error(e); clapModule = null; S.clap = false; ui();
    toast('O disparo por palma não funcionou neste aparelho.');
  }
}
function toggleClap() {
  S.clap = !S.clap;
  if (!S.clap) { toast('Palma desligada'); return; }
  audioCtx ??= new AudioContext(); // precisa nascer de um toque no iOS
  audioCtx.resume();
  toast('Bata uma palma: a foto sai em 2 segundos');
}
// Depois de uma ligação ou de sair da app, o iOS pausa o áudio até um novo toque.
addEventListener('pointerup', () => { if (S.clap && audioCtx?.state !== 'running') audioCtx?.resume(); });

/* ---------- Som da foto ---------- */
// Contexto de áudio próprio, que só existe nos modos de foto: ao ir para vídeo ele é fechado e não encosta no som gravado.
let snapCtx = null, snapSound = null, snapAt = -Infinity;
function readySnap() { // o iOS só libera som depois de um toque
  if (isMovie()) return;
  try {
    snapCtx ??= new AudioContext();
    if (snapCtx.state !== 'running') snapCtx.resume().catch(() => {});
  } catch { snapCtx = null; }
}
function closeSnap() { snapCtx?.close().catch(() => {}); snapCtx = snapSound = null; }
// Dois estalos curtos, como a cortina de uma câmera abrindo e fechando.
function snapBuffer(ctx) {
  const rate = ctx.sampleRate, b = ctx.createBuffer(1, Math.round(rate * 0.16), rate), d = b.getChannelData(0);
  for (const [at, level, fall, tone] of [[0, 0.8, 0.007, 1900], [0.062, 1, 0.012, 1300]]) {
    let low = 0;
    for (let i = 0, o = Math.round(at * rate); o < d.length; i++, o++) {
      const t = i / rate, n = Math.random() * 2 - 1;
      low += (n - low) * 0.45; // tira o chiado mais agudo
      d[o] += level * Math.min(1, t / 0.0006) * (low * Math.exp(-t / fall) + 0.35 * Math.sin(2 * Math.PI * tone * t) * Math.exp(-t / (fall * 0.7)));
    }
  }
  const top = d.reduce((m, v) => Math.max(m, Math.abs(v)), 0);
  for (let i = 0; i < d.length; i++) d[i] *= 0.7 / top * Math.min(1, (d.length - i) / (rate * 0.02));
  return b;
}
async function snap() {
  const ctx = snapCtx;
  if (!ctx) return;
  try {
    if (ctx.state !== 'running') await Promise.race([ctx.resume(), wait(250)]);
    if (ctx !== snapCtx || ctx.state !== 'running') return; // sem som é melhor que som atrasado
    const src = ctx.createBufferSource();
    src.buffer = snapSound ??= snapBuffer(ctx);
    src.connect(ctx.destination); src.start();
    snapAt = performance.now();
  } catch (e) { console.warn(e); } // a foto nunca depende do som
}
for (const type of ['pointerup', 'keydown']) addEventListener(type, readySnap, true);

/* ---------- Zoom ---------- */
const lensZoom = () => usingUltra ? S.zoom * 2 : S.zoom;
const digital = () => Math.max(1, lensZoom() / nativeZ);
const maxZoom = () => isMovie() ? 3 : 5;

function setZoom(z) {
  let min = !S.front && lenses.ultra ? 0.5 : 1;
  let max = maxZoom();
  if (rec) { // não dá para trocar de lente no meio da gravação
    if (!usingUltra) min = 1;
    if (!rec.canvas) max = Math.min(max, (caps.zoom?.max ?? 1) / (usingUltra ? 2 : 1));
  }
  S.zoom = clamp(z, min, Math.max(min, max));
  if (!rec && wantsUltra() !== usingUltra) { openCamera(); ui(); return; }
  applyZoom(); ui();
}
async function applyZoom() {
  const t = track;
  if (t && caps.zoom?.max > 1 && !zoomBusy) {
    const target = clamp(lensZoom(), caps.zoom.min, caps.zoom.max);
    if (Math.abs(target - nativeZ) > 0.005) {
      zoomBusy = true;
      try {
        await t.applyConstraints({ advanced: [{ zoom: target }] });
        if (t === track) nativeZ = t.getSettings().zoom ?? target;
        if (t === track && Math.abs(nativeZ - target) > 0.1) caps.zoom = null; // o aparelho ignorou: zoom por recorte
      } catch { if (t === track) caps.zoom = null; }
      zoomBusy = false;
      applyZoom(); return;
    }
  }
  layout();
}

/* ---------- Enquadramento e visualização ---------- */
function aspectValue() {
  const [a, b] = (isMovie() ? '16:9' : S.aspect).split(':').map(Number);
  const portrait = video.videoWidth ? video.videoHeight > video.videoWidth : innerHeight > innerWidth;
  return portrait ? b / a : a / b;
}
function cropRect(ratio = aspectValue(), dig = digital()) {
  const vw = video.videoWidth, vh = video.videoHeight;
  let w = vw, h = vw / ratio;
  if (h > vh) { h = vh; w = vh * ratio; }
  w /= dig; h /= dig;
  return { x: (vw - w) / 2 / vw, y: (vh - h) / 2 / vh, w: w / vw, h: h / vh, pw: w, ph: h };
}
// Câmera frontal: na tela é sempre espelho; no arquivo, só se a pessoa pedir em Configurações.
const mirrored = () => S.front && (isMovie() ? S.mirrorVideo : S.mirrorPhoto);
const look = () => ({ ...STYLES[S.style], ev: S.ev });
const processed = () => hasBlur() || S.style !== 'padrao' || S.ev !== 0;

function layout() {
  const r = aspectValue(), W = stage.clientWidth, H = stage.clientHeight;
  const w = Math.min(W, H * r);
  frame.style.width = `${Math.floor(w)}px`;
  frame.style.height = `${Math.floor(w / r)}px`;
  const d = digital();
  video.style.transform = `scale(${S.front ? -d : d}, ${d})`;
  $('preview').hidden = !processed();
  if (video.videoWidth) {
    const c = cropRect(r), st = track?.getSettings?.() ?? {};
    $('info').textContent = isMovie()
      ? `${Math.min(video.videoWidth, video.videoHeight)}p${hasSound() && st.frameRate ? ` · ${Math.round(st.frameRate)} fps` : ''}${hasSound() ? `\n${settling ? 'Mic: conectando…' : micName() ? `Mic: ${micName()}` : 'Sem microfone'}` : ''}`
      : `${(c.pw * c.ph / 1e6).toFixed(1).replace('.', ',')} MP`;
  }
}

function eachFrame(fn) {
  const next = () => video.requestVideoFrameCallback ? video.requestVideoFrameCallback(tick) : requestAnimationFrame(tick);
  const tick = () => { try { fn(); } finally { next(); } };
  next();
}
// Retrato e Cinema: a máscara é refeita ~10x por segundo no Retrato e ~20x no Cinema,
// menos se o aparelho for lento.
let mask = null, maskAt = 0, maskCost = 0, maskKey = '';
const PERSON = 0.02; // fração mínima da imagem para considerar que há alguém
function updateMask(crop) {
  const now = performance.now(), key = `${S.front}|${S.zoom}|${S.aspect}|${openToken}`;
  if (key !== maskKey) { mask = null; maskKey = key; }
  if (!mask || now - maskAt > Math.max(S.mode === 'cinema' ? 50 : 100, maskCost * 3)) {
    maskAt = now;
    mask = personMask(video, video.videoWidth, video.videoHeight, crop, mask);
    maskCost = performance.now() - now;
  }
  const found = mask.cover > PERSON;
  $('hint').textContent = found ? '' : 'Enquadre uma pessoa';
  return found;
}
// Foco do Cinema: 1 = pessoa nítida, -1 = fundo nítido. Passa de um para o outro aos poucos.
const focus = { target: 1, now: 1, presence: 0, at: 0 };
function resetFocus() { focus.target = focus.now = 1; focus.presence = 0; }
function stepFocus(found) {
  const t = performance.now(), dt = Math.min(0.1, (t - focus.at) / 1000); focus.at = t;
  const go = (v, to, step) => v < to ? Math.min(to, v + step) : Math.max(to, v - step);
  focus.now = go(focus.now, focus.target, dt * 2.5);             // troca em ~0,8 s
  focus.presence = go(focus.presence, found ? 1 : 0, dt * 3);    // sem salto se a pessoa sair de cena
}
const ease = x => x * x * (3 - 2 * x);
function drawCinema(renderer, w, h, opts) {
  const blur = S.blur * ease(Math.abs(focus.now)) * ease(focus.presence);
  if (blur < 0.004) renderer.draw(video, w, h, opts);
  else renderer.drawPortrait(video, w, h, opts, mask, blur, { side: focus.now < 0 ? 1 : 0, detail: renderer === previewR ? 480 : 640 });
}
function switchFocus() {
  if (S.mode !== 'cinema' || !portraitReady()) return;
  focus.target = -focus.target;
  toast(focus.target > 0 ? 'Foco na pessoa' : 'Foco no fundo');
}
// O recorte preciso baixa em segundo plano; até ficar pronto, a foto usa o recorte rápido.
function prepareFine() { if (!fineReady()) loadFine().catch(e => console.warn(e)); }
async function preparePortrait() {
  if (portraitReady()) return;
  $('hint').textContent = 'Carregando o desfoque…';
  try { await loadPortrait(); if (hasBlur()) $('hint').textContent = ''; }
  catch (e) {
    console.error(e);
    if (hasBlur()) $('hint').textContent = 'O desfoque precisa de internet no primeiro uso. Conecte-se e escolha o modo de novo.';
  }
}

let lastFrameAt = 0; // último quadro que a câmera entregou
function onFrame() {
  lastFrameAt = performance.now();
  if (!ready || !video.videoWidth) return;
  if (processed() && !(rec?.renderer?.canvas.isConnected)) {
    previewR ??= new Renderer($('preview'));
    const k = Math.min(devicePixelRatio || 1, 2);
    const w = even(frame.clientWidth * k), h = even(frame.clientHeight * k), opts = { crop: cropRect(), mirror: S.front, look: look() };
    if (!hasBlur() || !portraitReady()) previewR.draw(video, w, h, opts);
    else {
      const found = updateMask(opts.crop);
      if (S.mode === 'cinema') { stepFocus(found); drawCinema(previewR, w, h, opts); }
      else if (found) previewR.drawPortrait(video, w, h, opts, mask, S.blur);
      else previewR.draw(video, w, h, opts);
    }
  }
  if (rec?.canvas) {
    const opts = { crop: cropRect(rec.w / rec.h), mirror: mirrored(), look: look() };
    if (S.mode === 'cinema' && portraitReady() && rec.renderer.canvas.isConnected) stepFocus(updateMask(opts.crop));
    if (S.mode === 'cinema' && mask) drawCinema(rec.renderer, rec.w, rec.h, opts);
    else rec.renderer.draw(video, rec.w, rec.h, opts);
  }
}
const nextFrame = () => new Promise(r => {
  const t = setTimeout(r, 400); // não trava se a câmera parar de entregar quadros
  const done = () => { clearTimeout(t); r(); };
  video.requestVideoFrameCallback ? video.requestVideoFrameCallback(done) : requestAnimationFrame(done);
});

/* ---------- Foto ---------- */
const photoRenderer = () => {
  if (!photoR || photoR.lost) photoR = new Renderer(document.createElement('canvas'));
  return photoR;
};
const toJpeg = (canvas, q = 0.95) => new Promise((ok, no) => canvas.toBlob(b => b ? ok(b) : no(new Error('sem imagem')), 'image/jpeg', q));
const toPng = canvas => new Promise((ok, no) => canvas.toBlob(b => b ? ok(b) : no(new Error('sem imagem')), 'image/png'));
function thumbOf(src, w, h) {
  const c = document.createElement('canvas'); c.width = c.height = 300;
  const s = Math.min(w, h);
  c.getContext('2d').drawImage(src, (w - s) / 2, (h - s) / 2, s, s, 0, 0, 300, 300);
  return toJpeg(c, 0.8);
}
// Ajustes usados na captura, mostrados em "Informações" na galeria.
const shotInfo = () => ({
  mode: S.mode, lens: S.front ? 'frontal' : usingUltra ? 'ultra' : 'principal', zoom: Math.round(S.zoom * 10) / 10,
  style: STYLES[S.style].nome, ev: S.ev, flash: S.flash, mirror: S.front ? mirrored() : undefined,
  blur: S.mode === 'cinema' ? S.blur : undefined,
  mic: hasSound() ? micName() || undefined : undefined,
  fps: hasSound() ? Math.round(track?.getSettings?.().frameRate || movieFps()) : undefined,
});
async function keep(blob, type, w, h, thumb, extra = {}) {
  const date = extra.date ?? Date.now();
  if (type === 'image/png') blob = store.withDate(blob, date);
  try {
    await store.save({ id: `${date}-${Math.random().toString(36).slice(2, 8)}`, date, type, w, h, thumb, duration: extra.duration, info: extra.info }, blob);
  } catch (e) {
    toast(e?.name === 'QuotaExceededError' ? 'Sem espaço. Salve em Fotos e apague itens da galeria.' : 'Não foi possível guardar o arquivo.');
    return;
  }
  await refreshThumb();
}
function blink() { const b = $('blink'); b.classList.remove('go'); void b.offsetWidth; b.classList.add('go'); }

async function shoot() {
  const r = photoRenderer(), c = cropRect(), date = Date.now(), info = shotInfo(), mirror = mirrored();
  let w = even(c.pw), h = even(c.ph);
  if (S.mode === 'noite') {
    const k = Math.min(1, 3264 / Math.max(w, h)); // limite de memória gráfica
    w = even(w * k); h = even(h * k);
    const msg = $('count'); msg.className = 'msg'; msg.textContent = 'Não mexa o iPhone';
    try { await r.stack(video, w, h, c, { ...look(), ev: S.ev + 0.6, gamma: 0.88 }, 14, nextFrame, mirror); snap(); }
    finally { msg.textContent = ''; msg.className = ''; }
  } else if (S.mode === 'retrato') {
    // Congela o quadro para a máscara e a foto serem do mesmo instante.
    const still = document.createElement('canvas'); still.width = w; still.height = h;
    still.getContext('2d').drawImage(video, c.x * video.videoWidth, c.y * video.videoHeight, c.pw, c.ph, 0, 0, w, h);
    snap();
    const all = { x: 0, y: 0, w: 1, h: 1 }, m = personMask(still, w, h, all);
    if (m.cover > PERSON) {
      let best = null;
      if (fineReady()) {
        blink();
        const msg = $('count'); msg.className = 'msg'; msg.textContent = 'Recortando o fundo…';
        await wait(50); // mostra o aviso antes de o iPhone ficar ocupado
        try { best = await fineMask(still, w, h, m); }
        catch (e) { console.warn(e); }
        finally { msg.textContent = ''; msg.className = ''; }
      }
      r.drawPortrait(still, w, h, { crop: all, mirror, look: look() }, best ?? m, S.blur);
      info.blur = S.blur; info.cut = best ? 'Preciso' : 'Rápido';
    }
    else { r.draw(still, w, h, { crop: all, mirror, look: look() }); toast('Ninguém reconhecido: foto salva sem desfoque.'); }
    still.width = still.height = 1; // devolve a memória logo
  } else {
    r.draw(video, w, h, { crop: c, mirror, look: look() });
    snap();
  }
  if (!info.cut || info.cut === 'Rápido') blink();
  const thumb = thumbOf(r.canvas, w, h);
  app.classList.add('saving'); // o PNG é grande: mostra que ainda está guardando
  try {
    const blob = await toPng(r.canvas);
    await keep(blob, 'image/png', w, h, await thumb, { date, info });
  } finally { app.classList.remove('saving'); }
}

let cancelTimer = null;
async function takePhoto(minDelay = 0) {
  if (cancelTimer) { cancelTimer(); return; }
  if (busy || !ready || !video.videoWidth) return;
  if (S.mode === 'retrato' && !portraitReady()) { toast('O Retrato ainda não carregou.'); return; }
  busy = true;
  let white = null;
  try {
    const delay = Math.max(S.timer, minDelay); // na palma, dá tempo de baixar as mãos
    if (delay && !(await countdown(delay))) return;
    if (!ready) return;
    if (S.flash) {
      if (S.front) {
        white = document.createElement('div');
        white.style.cssText = 'position:fixed;inset:0;background:#fff;z-index:9';
        document.body.append(white);
      } else await torch(true);
      await wait(700); // tempo para a exposição se ajustar
    }
    await shoot();
  } catch (e) {
    console.error(e); toast('A foto falhou. Tente de novo.');
  } finally {
    white?.remove();
    if (S.flash && !S.front) torch(false);
    busy = false;
  }
}
async function countdown(n) {
  let stop = false;
  cancelTimer = () => { stop = true; };
  for (let i = n; i > 0 && !stop; i--) {
    $('count').textContent = i;
    for (let k = 0; k < 10 && !stop; k++) await wait(100);
  }
  $('count').textContent = ''; cancelTimer = null;
  return !stop;
}

let bursting = false;
async function burst() {
  if (busy || !ready || S.mode !== 'foto') return;
  busy = bursting = true;
  let n = 0;
  try { while (bursting && ready && n < 50) { await shoot(); $('count').textContent = ++n; } }
  catch (e) { console.error(e); toast('A sequência foi interrompida.'); }
  finally { bursting = busy = false; $('count').textContent = ''; if (n > 1) toast(`${n} fotos em sequência`); }
}

/* ---------- Flash ---------- */
const canFlash = () => S.front ? !isMovie() : !!caps.torch;
async function torch(on) { try { await track?.applyConstraints({ advanced: [{ torch: on }] }); } catch { /* sem lanterna */ } }
function syncTorch() { if (!S.front && caps.torch && isMovie()) torch(S.flash); }

/* ---------- Vídeo e time-lapse ---------- */
const clockText = s => `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
async function wakeLock() { try { return await navigator.wakeLock?.request('screen'); } catch { return null; } }

// Formatos em ordem de preferência. O nível do codec acompanha a resolução e os quadros por segundo.
const can = t => !!window.MediaRecorder?.isTypeSupported(t);
const H264 = { hd: ['avc1.64002A', 'avc1.640028', 'avc1.42E01E', 'avc1'], uhd: ['avc1.640034', 'avc1.640033', 'avc1.640028', 'avc1'] };
const HEVC = { hd: ['hvc1.1.6.L123.B0', 'hvc1.1.6.L153.B0', 'hvc1'], uhd: ['hvc1.1.6.L153.B0', 'hvc1.1.6.L123.B0', 'hvc1'] };
const mp4 = (list, audio) => list.map(v => `video/mp4;codecs=${v}${audio ? `,${audio}` : ''}`).find(can);
const lossless = list => mp4(list, 'pcm') ?? mp4(list, 'alac'); // PCM linear ou, se só houver ele, ALAC
const isHevc = t => /hvc1|hev1/.test(t);
const MIME = mp4(H264.hd, 'mp4a.40.2') ?? ['video/mp4', 'video/webm'].find(can);
const HAS_HEVC = !!(mp4(HEVC.hd, 'mp4a.40.2') ?? mp4(HEVC.hd));
const LOSSLESS = lossless(H264.hd) ?? lossless(HEVC.hd);

// Alguns aparelhos dizem que gravam HEVC e entregam um arquivo vazio. Só é usado depois de uma gravação de teste.
const tested = new Map(); // formato -> true (gravou HEVC de verdade) ou false
let checking = null;
function formats(sound, big) {
  const size = big ? 'uhd' : 'hd', out = [];
  for (const list of S.codec === 'hevc' ? [HEVC[size], H264[size]] : [H264[size]]) {
    if (sound && S.audio === 'pcm') out.push(lossless(list));
    out.push(mp4(list, sound ? 'mp4a.40.2' : ''));
  }
  return [...new Set([...out, MIME])].filter(t => t && tested.get(t) !== false);
}
const isBig = () => Math.max(video.videoWidth, video.videoHeight) > 1920;
function checkCodec() {
  const s = stream;
  return checking ??= (async () => {
    for (;;) {
      const t = formats(!!s?.getAudioTracks().length, isBig())[0];
      if (!t || !isHevc(t) || tested.has(t) || s !== stream || rec) break;
      let ok = false;
      try {
        const mr = record(s, { mimeType: t, videoBitsPerSecond: 8e6 });
        const failed = new Promise(r => { mr.onerror = r; });
        mr.start();
        await Promise.race([failed, wait(900)]);
        if (mr.state !== 'inactive') mr.stop();
        const blob = await Promise.race([mr.result, wait(3000)]);
        ok = blob?.size > 0 && (await readMovie(blob))?.video?.codec === 'HEVC';
      } catch (e) { console.warn(e); }
      if (s !== stream) break; // a câmera fechou no meio: o teste não vale
      tested.set(t, ok);
    }
  })().finally(() => {
    checking = null; videoUi();
    if (s !== stream && ready && hasSound()) checkCodec(); // a câmera reabriu durante o teste
  });
}

function record(src, options) {
  const chunks = [], mr = new MediaRecorder(src, options);
  mr.ondataavailable = e => { if (e.data.size) chunks.push(e.data); };
  mr.result = new Promise(ok => { mr.onstop = () => ok(new Blob(chunks, { type: mr.mimeType || options.mimeType })); });
  return mr;
}
// Cria e inicia o gravador no melhor formato que o aparelho aceitar.
function startRecorder(src, w, h, fps, safe = false) {
  const sound = src.getAudioTracks().length > 0, big = Math.max(w, h) > 1920;
  const proven = [...tested].some(([t, ok]) => ok && isHevc(t));
  const list = formats(sound, big).filter(t => !isHevc(t) || (!safe && (sound ? tested.get(t) : proven)));
  let error;
  for (const mimeType of list) {
    // O HEVC precisa de menos dados para a mesma qualidade.
    const o = { mimeType, videoBitsPerSecond: (big ? 45e6 : 14e6) * (fps > 30 ? 1.5 : 1) * (isHevc(mimeType) ? 0.65 : 1) };
    if (sound && !/pcm|alac/.test(mimeType)) o.audioBitsPerSecond = 256000;
    try { const mr = record(src, o); mr.format = mimeType; mr.start(1000); return mr; } // em partes de 1 s: o Safari pode perder o fim de um vídeo longo guardado de uma vez só
    catch (e) { console.warn(e); error = e; tested.set(mimeType, false); }
  }
  throw error ?? new Error('nenhum formato de vídeo');
}

let starting = false;
async function startVideo() {
  if (!ready || rec || starting) return;
  if (!MIME) { toast('Este navegador não grava vídeo.'); return; }
  if (S.mode === 'cinema' && !portraitReady()) { toast('O Cinema ainda não carregou.'); return; }
  if (hasSound()) {
    starting = true;
    try {
      if (!settling) settleMic(stream); // confere se o microfone certo continua ligado
      await settling;
      await checking;
    } finally { starting = false; }
    if (!ready || rec || !hasSound()) return;
  }
  const vw = video.videoWidth, vh = video.videoHeight;
  // Sem estilo, recorte nem espelho grava direto da câmera; senão passa pelo canvas (até 1080p).
  const viaCanvas = processed() || mirrored() || digital() > 1.01 || !(caps.zoom?.max > 1);
  const r = { kind: 'video', canvas: viaCanvas, w: vw, h: vh, start: Date.now() };
  let src = stream, renderer = null;
  try {
    if (viaCanvas) {
      const ratio = aspectValue(), k = Math.min(1, 1920 / Math.max(vw, vh)), c = cropRect(ratio, 1);
      r.w = even(c.pw * k); r.h = even(c.ph * k);
      renderer = r.renderer = new Renderer(document.createElement('canvas'));
      renderer.draw(video, r.w, r.h, { crop: cropRect(r.w / r.h), mirror: mirrored(), look: look() });
      // Sem taxa fixa: cada quadro da câmera vira um quadro do vídeo, sem repetir nem pular.
      src = new MediaStream([...renderer.canvas.captureStream().getVideoTracks(), ...stream.getAudioTracks()]);
    }
    r.mr = startRecorder(src, r.w, r.h, movieFps());
    r.mr.onerror = () => endRecording();
  } catch (e) { console.error(e); toast('Não foi possível iniciar a gravação.'); return; }
  r.thumb = thumbOf(renderer?.canvas ?? video, r.w, r.h);
  begin(r);
}

function startLapse() {
  if (!ready || rec) return;
  if (!MIME) { toast('Este navegador não grava vídeo.'); return; }
  const c = cropRect(), k = Math.min(1, 1920 / Math.max(c.pw, c.ph));
  const r = { kind: 'lapso', canvas: true, w: even(c.pw * k), h: even(c.ph * k), start: Date.now(), frames: [], every: 500 };
  r.renderer = new Renderer(document.createElement('canvas'));
  const snap = async () => {
    if (rec !== r) return;
    const t0 = Date.now();
    try { r.frames.push(await toJpeg(r.renderer.canvas, 0.9)); } catch { /* perde um quadro */ }
    // Ao chegar a 30 s de vídeo pronto, fica com metade dos quadros e dobra o intervalo.
    if (r.frames.length >= 900) { r.frames = r.frames.filter((_, i) => i % 2 === 0); r.every *= 2; }
    setTimeout(snap, Math.max(0, r.every - (Date.now() - t0)));
  };
  begin(r);
  onFrame(); snap();
}

function begin(r) {
  r.info = shotInfo();
  rec = r;
  // Mostra na tela o próprio quadro gravado, em vez de processar a imagem duas vezes.
  if (r.canvas && processed()) {
    r.renderer.canvas.className = 'live';
    r.renderer.canvas.style.transform = S.front && !mirrored() ? 'scaleX(-1)' : '';
    $('preview').after(r.renderer.canvas);
  }
  app.classList.add('recording');
  $('clock').hidden = false; $('clock').textContent = '00:00';
  r.tick = setInterval(() => { $('clock').textContent = clockText((Date.now() - r.start) / 1000); }, 250);
  wakeLock().then(l => { if (rec === r) r.lock = l; else l?.release(); });
  ui();
}

// Segundos de som depois do último quadro de imagem.
async function frozenEnd(blob) {
  const m = blob.type.includes('mp4') ? await readMovie(blob) : null;
  return m?.video && m.audio ? m.audio.secs - m.video.lastAt : 0;
}
async function endRecording() {
  const r = rec;
  if (!r) return;
  rec = null;
  clearInterval(r.tick); r.lock?.release();
  r.renderer?.canvas.remove();
  app.classList.remove('recording'); $('clock').hidden = true;
  ui();
  const secs = (Date.now() - r.start) / 1000, idle = (performance.now() - lastFrameAt) / 1000;
  if (r.kind === 'video' && idle > 0.5 && !document.hidden) r.info.idle = idle; // a própria câmera parou antes do fim
  try {
    if (r.kind === 'video') {
      if (r.mr.state !== 'inactive') r.mr.stop();
      const blob = await r.mr.result;
      if (!blob.size) { tested.set(r.mr.format, false); throw new Error('vídeo vazio'); }
      await keep(blob, blob.type, r.w, r.h, await r.thumb, { date: r.start, duration: clockText(secs), info: r.info });
      const end = await frozenEnd(blob).catch(() => 0);
      if (end > 1) toast(`A imagem parou ${Math.round(end)} s antes do som. Veja em Informações.`);
    } else await buildLapse(r);
  } catch (e) { console.error(e); toast('O vídeo não pôde ser guardado.'); }
  finally { r.renderer?.gl.getExtension('WEBGL_lose_context')?.loseContext(); }
  if (micChanged) { micChanged = false; if (hasSound() && ready && !rec && !document.hidden) openCamera(); }
}

async function buildLapse(r) {
  if (r.frames.length < 4) { toast('Time-lapse curto demais. Grave por mais alguns segundos.'); return; }
  busy = true;
  const msg = $('count'); msg.className = 'msg';
  try {
    const c = document.createElement('canvas'); c.width = r.w; c.height = r.h;
    const g = c.getContext('2d');
    const paint = async b => { const i = await createImageBitmap(b); g.drawImage(i, 0, 0); i.close(); };
    await paint(r.frames[0]);
    const thumb = await thumbOf(c, r.w, r.h);
    // Às vezes o gravador do aparelho não entrega nada; os quadros continuam aqui, então tenta de novo.
    let blob = null;
    for (let attempt = 1; attempt <= 4 && !blob?.size; attempt++) {
      const mr = startRecorder(c.captureStream(30), r.w, r.h, 30, attempt > 2);
      const started = new Promise(ok => { mr.onstart = ok; });
      await Promise.race([started, wait(1000)]);
      const t0 = performance.now();
      for (let i = 0; i < r.frames.length; i++) {
        await paint(r.frames[i]);
        msg.textContent = `Montando time-lapse ${Math.round(100 * (i + 1) / r.frames.length)}%`;
        await wait(Math.max(0, t0 + (i + 1) * 1000 / 30 - performance.now()));
      }
      await wait(300 * attempt); // segura o último quadro para o gravador terminar
      if (mr.state !== 'inactive') mr.stop();
      blob = await mr.result;
      if (!blob.size) console.warn(`time-lapse vazio, tentativa ${attempt}`);
    }
    if (!blob.size) throw new Error('time-lapse vazio');
    await keep(blob, blob.type, r.w, r.h, thumb, { date: r.start, duration: clockText(r.frames.length / 30), info: r.info });
    toast('Time-lapse pronto');
  } finally { busy = false; msg.textContent = ''; msg.className = ''; }
}

/* ---------- Nível ---------- */
let levelOn = false;
function onMotion(e) {
  const g = e.accelerationIncludingGravity;
  if (!g || g.x == null || Math.hypot(g.x, g.y) < 4) { $('levelline').hidden = true; return; }
  let a = -Math.atan2(g.x, -g.y) * 180 / Math.PI;
  a -= Math.round(a / 90) * 90;
  $('levelline').hidden = false;
  $('levelline').classList.toggle('ok', Math.abs(a) < 1);
  $('levelline').firstElementChild.style.transform = `rotate(${a.toFixed(1)}deg)`;
}
async function toggleLevel() {
  if (!levelOn && window.DeviceMotionEvent?.requestPermission) {
    const p = await DeviceMotionEvent.requestPermission().catch(() => 'denied');
    if (p !== 'granted') { toast('Sem permissão para o sensor de movimento.'); return; }
  }
  levelOn = !levelOn;
  window[levelOn ? 'addEventListener' : 'removeEventListener']('devicemotion', onMotion);
  $('levelline').hidden = true;
  ui();
}

/* ---------- Interface ---------- */
function ui() {
  app.dataset.mode = S.mode;
  document.querySelectorAll('#modes button').forEach(b => {
    const on = b.dataset.mode === S.mode;
    b.classList.toggle('on', on); b.setAttribute('aria-pressed', on);
  });
  $('flash').disabled = !canFlash();
  $('flash').setAttribute('aria-pressed', S.flash);
  $('timer').classList.toggle('on', S.timer > 0);
  $('timer').lastElementChild.textContent = S.timer ? `${S.timer}s` : '';
  $('clap').setAttribute('aria-pressed', S.clap);
  $('aspect').textContent = S.aspect;
  $('res').textContent = S.res;
  $('fps').textContent = `${S.fps} fps`;
  $('grid').setAttribute('aria-pressed', S.grid); $('gridlines').hidden = !S.grid;
  $('level').setAttribute('aria-pressed', levelOn);
  $('tab-styles').classList.toggle('on', S.style !== 'padrao');
  $('tab-styles').textContent = S.style === 'padrao' ? 'Estilo' : STYLES[S.style].nome;
  $('tab-ev').classList.toggle('on', S.ev !== 0);
  $('tab-blur').hidden = !hasBlur();
  if (!hasBlur()) { $('blurbox').hidden = true; $('tab-blur').ariaExpanded = 'false'; }
  $('blur').value = S.blur; $('blurout').textContent = `${Math.round(S.blur * 100)}%`;
  $('evout').textContent = `${S.ev > 0 ? '+' : ''}${S.ev.toFixed(1).replace('.', ',')}`;
  document.querySelectorAll('#styles button').forEach(b => {
    b.classList.toggle('on', b.dataset.style === S.style); b.setAttribute('aria-pressed', b.dataset.style === S.style);
  });
  $('shutter').setAttribute('aria-label', rec ? 'Parar gravação' : isMovie() ? 'Gravar' : 'Fotografar');

  const steps = [...(!S.front && lenses.ultra ? [0.5] : []), 1, 2, maxZoom()];
  const active = steps.filter(s => s <= S.zoom + 0.001).pop() ?? steps[0];
  $('zooms').replaceChildren(...steps.map(z => {
    const b = document.createElement('button'), s = document.createElement('span');
    const n = z === active ? S.zoom : z;
    s.textContent = `${String(Math.round(n * 10) / 10).replace('.', ',')}${z === active ? '×' : ''}`;
    b.append(s); b.className = z === active ? 'on' : '';
    b.setAttribute('aria-label', `Zoom ${String(z).replace('.', ',')} vezes`);
    b.onclick = () => setZoom(z);
    return b;
  }));
  layout();
}
function setMode(m) {
  if (rec || busy) return;
  $('hint').textContent = '';
  if (m === 'retrato' || m === 'cinema') preparePortrait().then(() => { if (S.mode === 'retrato' && portraitReady()) prepareFine(); });
  if (m === S.mode) return;
  if (isMovie()) torch(false);
  if (m === 'cinema') { resetFocus(); toast('Toque na imagem para trocar o foco'); }
  S.mode = m; S.flash = false; S.zoom = Math.min(S.zoom, maxZoom());
  if (isMovie()) closeSnap(); else readySnap();
  ui(); openCamera();
}
const change = (fn, reopen) => () => { if (rec || busy) return; fn(); persist(); ui(); if (reopen) openCamera(); };
const cycle = (list, v) => list[(list.indexOf(v) + 1) % list.length];

$('styles').append(...Object.entries(STYLES).map(([k, s]) => {
  const b = document.createElement('button');
  b.dataset.style = k; b.textContent = s.nome; b.onclick = change(() => { S.style = k; });
  return b;
}));
document.querySelectorAll('#modes button').forEach(b => { b.onclick = () => setMode(b.dataset.mode); });
$('flash').onclick = change(() => { S.flash = !S.flash; syncTorch(); });
$('timer').onclick = change(() => { S.timer = cycle([0, 3, 10], S.timer); });
$('aspect').onclick = change(() => { S.aspect = cycle(['4:3', '16:9', '1:1'], S.aspect); });
$('res').onclick = change(() => { S.res = cycle(['1080p', '4K'], S.res); }, true);
$('fps').onclick = change(() => { S.fps = cycle([30, 60], S.fps); }, true);
$('grid').onclick = change(() => { S.grid = !S.grid; });
$('clap').onclick = change(toggleClap, true);
$('level').onclick = toggleLevel;
$('flip').onclick = change(() => { S.front = !S.front; S.zoom = 1; S.flash = false; }, true);
$('retry').onclick = openCamera;
$('ev').oninput = e => { S.ev = Number(e.target.value); ui(); };
$('blur').oninput = e => { S.blur = Number(e.target.value); persist(); ui(); };
$('ev').ondblclick = () => { S.ev = 0; $('ev').value = 0; ui(); };
const PANELS = [['tab-styles', 'styles'], ['tab-ev', 'evbox'], ['tab-blur', 'blurbox']];
for (const [tab, panel] of PANELS) {
  $(tab).onclick = () => {
    const open = $(panel).hidden;
    for (const [t, p] of PANELS) { $(p).hidden = true; $(t).ariaExpanded = 'false'; }
    $(panel).hidden = !open; $(tab).ariaExpanded = String(open);
  };
}

// Obturador: toque fotografa ou grava; segurar no modo Foto faz sequência.
let holdTimer, held = false;
$('shutter').onpointerdown = () => {
  held = false; clearTimeout(holdTimer);
  if (S.mode === 'foto' && !busy) holdTimer = setTimeout(() => { held = true; burst(); }, 400);
};
const release = () => { clearTimeout(holdTimer); bursting = false; };
addEventListener('pointerup', release);
addEventListener('pointercancel', release);
$('shutter').oncontextmenu = e => e.preventDefault();
$('shutter').onclick = () => {
  if (held) { held = false; return; }
  pressShutter();
};
function pressShutter() {
  if (rec) endRecording();
  else if (hasSound()) { if (!busy) startVideo(); }
  else if (S.mode === 'lapso') { if (!busy) startLapse(); }
  else takePhoto();
}

// Controle Bluetooth: funciona quando ele age como teclado (Enter, espaço...).
// O iOS não entrega os botões de volume a páginas web; os nomes ficam aqui para navegadores que entregam.
const REMOTE = new Set(['Enter', ' ', 'AudioVolumeUp', 'AudioVolumeDown', 'VolumeUp', 'VolumeDown', 'Camera', 'MediaPlayPause', 'PageUp', 'PageDown']);
let tabbing = false, lastRemote = 0; // quem navega com Tab continua acionando o botão em foco
addEventListener('pointerdown', () => { tabbing = false; }, true);
for (const type of ['keydown', 'keyup']) addEventListener(type, e => {
  if (e.key === 'Tab') tabbing = true;
  if (learning) {
    if (e.key === 'Tab') return;
    e.preventDefault();
    if (type === 'keydown') endLearning(e);
    return;
  }
  const mine = S.remote && S.remote === keyId(e);
  if (!mine && (!REMOTE.has(e.key) || tabbing)) return;
  if (!$('settings').hidden || !$('gallery').hidden || !$('error').hidden) return;
  e.preventDefault(); // não aciona também o último botão tocado
  if (type === 'keyup' || e.repeat || e.timeStamp - lastRemote < 500) return; // alguns controles mandam dois sinais por toque
  lastRemote = e.timeStamp;
  pressShutter();
}, true);

/* ---------- Configurações: espelho ---------- */
function mirrorUi() {
  document.querySelectorAll('[data-mirror]').forEach(b => b.setAttribute('aria-pressed', S[b.dataset.mirror] === (b.value === 'on')));
}
document.querySelectorAll('[data-mirror]').forEach(b => { b.onclick = () => { S[b.dataset.mirror] = b.value === 'on'; persist(); mirrorUi(); }; });

/* ---------- Configurações: vídeo e áudio ---------- */
function videoUi() {
  document.querySelectorAll('[data-codec]').forEach(b => b.setAttribute('aria-pressed', b.dataset.codec === S.codec));
  document.querySelectorAll('[data-fps]').forEach(b => b.setAttribute('aria-pressed', Number(b.dataset.fps) === S.fps));
  const hevc = [...tested].filter(([t]) => isHevc(t)), ok = hevc.filter(x => x[1]).map(x => x[0]);
  $('c-status').textContent = S.codec === 'h264' ? 'H.264: arquivo maior, abre em qualquer aparelho.'
    : !HAS_HEVC ? 'O Safari deste aparelho não grava em HEVC. Os vídeos continuam em H.264. Atualizar o iOS pode liberar.'
    : ok.length ? 'HEVC funcionando neste aparelho: mesma qualidade com arquivo menor.'
      + (S.audio === 'pcm' && LOSSLESS && !ok.some(t => /pcm|alac/.test(t)) && hevc.some(([t]) => !/pcm|alac/.test(t)) ? ' Com HEVC, o som sai em AAC; para PCM, escolha H.264.' : '')
    : hevc.length ? 'O HEVC falhou no teste deste aparelho. Os vídeos saem em H.264.'
    : 'A app faz um teste rápido do HEVC ao abrir o modo Vídeo ou Cinema. Se falhar, grava em H.264.';
}
const recheck = () => { videoUi(); if (hasSound() && ready) checkCodec(); };
document.querySelectorAll('[data-codec]').forEach(b => { b.onclick = () => { S.codec = b.dataset.codec; persist(); recheck(); }; });
document.querySelectorAll('[data-fps]').forEach(b => {
  b.onclick = () => { S.fps = Number(b.dataset.fps); persist(); ui(); videoUi(); if (S.mode === 'video') openCamera(); };
});
function audioUi() {
  document.querySelectorAll('[data-audio]').forEach(b => b.setAttribute('aria-pressed', b.dataset.audio === S.audio));
  document.querySelectorAll('[data-voice]').forEach(b => b.setAttribute('aria-pressed', (b.dataset.voice === 'on') === S.voice));
  $('a-status').textContent = S.audio === 'aac' ? 'AAC em alta qualidade (até 256 kbps). Arquivo menor, abre em qualquer app.'
    : !LOSSLESS ? 'Este aparelho não grava PCM em vídeo pelo Safari. Os vídeos continuam em AAC de alta qualidade. Atualizar o iOS pode liberar.'
    : /alac/.test(LOSSLESS) ? 'Este aparelho não oferece PCM em vídeo. Será usado ALAC, também sem perdas: o som é idêntico ao PCM.'
    : 'PCM linear, sem compressão. Arquivo maior; alguns apps podem não tocar o som.';
}
document.querySelectorAll('[data-audio]').forEach(b => { b.onclick = () => { S.audio = b.dataset.audio; persist(); audioUi(); recheck(); }; });
document.querySelectorAll('[data-voice]').forEach(b => {
  b.onclick = () => { S.voice = b.dataset.voice === 'on'; persist(); audioUi(); stopMicTest(); if (hasSound()) openCamera(); };
});

/* ---------- Configurações: escolher e testar o microfone ---------- */
let micTest = null;
function micUi() {
  const names = [...new Set(mics.map(m => m.label))];
  if (S.mic && !names.includes(S.mic)) names.push(S.mic);
  $('m-list').replaceChildren(...[null, ...names].map(n => {
    const b = document.createElement('button');
    b.textContent = n === null ? 'Automático (externo primeiro)' : mics.some(m => m.label === n) || !mics.length ? n : `${n} (desligado)`;
    b.setAttribute('aria-pressed', S.mic === n);
    b.onclick = async () => {
      S.mic = n; micRefused = ''; persist(); micUi();
      const again = !!micTest; stopMicTest();
      if (hasSound()) await openCamera();
      if (again) startMicTest();
    };
    return b;
  }));
}
function stopMicTest() {
  if (!micTest) return;
  clearInterval(micTest.timer); micTest.nodes?.forEach(n => n.disconnect());
  micTest.own?.getTracks().forEach(t => t.stop());
  micTest = null;
  $('m-level').hidden = true; $('m-test').textContent = 'Testar microfone'; $('m-status').textContent = '';
}
async function startMicTest() {
  const me = micTest = {};
  audioCtx ??= new AudioContext(); // precisa nascer de um toque no iOS
  audioCtx.resume();
  $('m-test').textContent = 'Parar teste'; $('m-status').textContent = 'Abrindo o microfone…';
  try {
    let s = stream;
    if (!hasSound() || !s?.getAudioTracks().length) {
      s = await navigator.mediaDevices.getUserMedia({ audio: soundRules() });
      if (micTest !== me) { s.getTracks().forEach(t => t.stop()); return; }
      me.own = s;
      await useBestMic(s, () => micTest === me);
      if (micTest !== me) { s.getTracks().forEach(t => t.stop()); return; }
    } else { await settling; await checking; await listMics(); if (micTest !== me) return; }
    micUi();
    const want = wantedMic();
    if (want && isExternal(want.label) && !usesMic(s.getAudioTracks()[0], want) && !(await connectMic(me, s, want.label))) return;
    const track = s.getAudioTracks()[0], src = audioCtx.createMediaStreamSource(new MediaStream([track])), an = audioCtx.createAnalyser();
    an.fftSize = 2048; src.connect(an);
    me.nodes = [src, an];
    const data = new Float32Array(an.fftSize), name = track.label || 'microfone sem nome';
    const external = mics.some(m => isExternal(m.label));
    let peak = 0, ticks = 0;
    $('m-level').hidden = false;
    me.timer = setInterval(() => {
      an.getFloatTimeDomainData(data);
      let top = 0; for (const x of data) top = Math.max(top, Math.abs(x));
      peak = Math.max(peak, top); ticks++;
      $('m-level').firstElementChild.style.transform = `scaleX(${clamp(1 + Math.log10(top + 1e-6) / 2.5, 0, 1).toFixed(2)})`;
      $('m-status').textContent = track.readyState === 'ended' ? 'O microfone foi desligado. Pare e teste de novo.'
        : `Em uso: ${name}. ` + (peak < 0.0005 && ticks > 20 ? 'Nenhum som está chegando. Confira se o microfone está ligado e sem mudo; se continuar, troque o Filtro de voz e teste de novo.'
        : !isExternal(name) && !external ? 'O Safari não está mostrando nenhum microfone externo.'
        : !isExternal(name) && !OWN_MIC.test(S.mic ?? '') ? 'O Safari mostra um microfone externo, mas continua entregando o do iPhone. Tire e ligue o receptor, troque o Filtro de voz e teste de novo.'
        : !isExternal(name) ? 'Você escolheu o microfone do iPhone.'
        : 'Afaste o iPhone e fale perto do microfone externo: a barra deve subir.');
    }, 100);
  } catch (e) {
    console.error(e);
    if (micTest === me) { stopMicTest(); $('m-status').textContent = 'Não foi possível abrir o microfone. Confira a permissão em Ajustes › Apps › Safari › Microfone.'; }
  }
}
// Percorre todos os caminhos com a câmera ligada, como numa gravação, e mostra o resultado de cada um.
async function connectMic(me, s, label) {
  const log = [], ways = Object.keys(WAYS), valid = () => micTest === me && (s === stream || s === me.own);
  let found = null;
  for (const way of ways) {
    $('m-status').textContent = `Tentando conectar ${label}… ${log.length + 1} de ${ways.length}`;
    const r = await tryWay(s, way, label, valid);
    if (!valid()) return false;
    log.push(`${log.length + 1}. ${way}: ${r.note}`);
    if (r.ok) { found = way; break; }
  }
  S.micWay = found; micRefused = found ? '' : label; persist(); layout();
  if (found) return true;
  stopMicTest();
  const v = navigator.userAgent.match(/Version\/([\d.]+)/)?.[1];
  $('m-status').textContent = `O iOS não liberou o ${label} para o Safari. Os vídeos saem com o som do iPhone.\n\nMande um print disto:\n${log.join('\n')}${v ? `\nSafari ${v}` : ''}`;
  return false;
}
$('m-test').onclick = () => micTest ? stopMicTest() : startMicTest();

/* ---------- Configurações: aprender o botão do controle ---------- */
let learning = null;
const keyId = e => `${e.key}|${e.code}|${e.keyCode}`;
function remoteUi(text, waiting = false) {
  $('r-status').textContent = text ?? (S.remote ? 'Controle configurado. Volte à câmera e aperte o botão para fotografar.' : 'Nenhum botão ensinado ainda.');
  $('r-status').classList.toggle('wait', waiting);
  $('r-learn').textContent = waiting ? 'Cancelar' : S.remote ? 'Ensinar outro botão' : 'Ensinar botão do controle';
  $('r-forget').hidden = waiting || !S.remote;
}
function stopLearning() { clearInterval(learning); learning = null; $('r-catch').blur(); }
function startLearning() {
  let left = 15;
  const show = () => remoteUi(`Aperte agora o botão do controle… ${left}`, true);
  $('r-catch').focus(); // garante que o iOS mande as teclas para a página
  learning = setInterval(() => {
    if (--left > 0) return show();
    stopLearning();
    remoteUi('Nenhum sinal chegou à app. Se o volume mudou quando você apertou, esse botão só controla o volume e não pode tirar fotos aqui. Tente outro botão do controle ou use a Palma.');
  }, 1000);
  show();
}
function endLearning(e) {
  stopLearning();
  S.remote = keyId(e); lastRemote = e.timeStamp;
  persist(); remoteUi();
}
$('open-settings').onclick = () => { if (rec || busy) return; mirrorUi(); remoteUi(); audioUi(); videoUi(); listMics().then(micUi, micUi); $('settings').hidden = false; };
$('s-close').onclick = () => { if (learning) stopLearning(); stopMicTest(); $('settings').hidden = true; };
$('r-learn').onclick = () => { if (learning) { stopLearning(); remoteUi(); } else startLearning(); };
$('r-forget').onclick = () => { S.remote = null; persist(); remoteUi(); };

// Pinça para zoom
const fingers = new Map(); let pinch = null;
const spread = () => { const [a, b] = [...fingers.values()]; return Math.hypot(a.x - b.x, a.y - b.y); };
stage.addEventListener('pointerdown', e => {
  fingers.set(e.pointerId, { x: e.clientX, y: e.clientY });
  if (fingers.size === 2) pinch = { d: spread(), z: S.zoom };
});
addEventListener('pointermove', e => {
  if (!fingers.has(e.pointerId)) return;
  fingers.set(e.pointerId, { x: e.clientX, y: e.clientY });
  if (pinch && fingers.size === 2) setZoom(pinch.z * spread() / pinch.d);
});
for (const t of ['pointerup', 'pointercancel']) addEventListener(t, e => { fingers.delete(e.pointerId); if (fingers.size < 2) pinch = null; });
document.addEventListener('gesturestart', e => e.preventDefault()); // zoom de página do Safari

// Toque simples na imagem: troca o foco no Cinema (não conta pinça, arrasto nem os botões de zoom)
let tap = null;
stage.addEventListener('pointerdown', e => {
  tap = fingers.size === 1 && !e.target.closest('button') ? { x: e.clientX, y: e.clientY, t: e.timeStamp } : null;
});
stage.addEventListener('pointerup', e => {
  if (tap && e.timeStamp - tap.t < 400 && Math.hypot(e.clientX - tap.x, e.clientY - tap.y) < 12) switchFocus();
  tap = null;
});

video.addEventListener('resize', layout);
new ResizeObserver(layout).observe(stage);

// Ao sair da app: encerra a gravação e solta a câmera. Ao voltar, reabre.
document.addEventListener('visibilitychange', async () => {
  if (document.hidden) {
    bursting = false; cancelTimer?.(); stopMicTest();
    const saving = endRecording();
    const token = ++openToken;
    await Promise.race([saving, wait(1500)]);
    if (token === openToken && document.hidden) stopStream();
  } else if ($('gallery').hidden) openCamera();
});

initGallery({
  onOpen: () => { ++openToken; stopStream(); },
  onClose: () => openCamera(),
});
ui();
eachFrame(onFrame);
openCamera();
refreshThumb().catch(() => toast('A galeria não está disponível em navegação privada.'));
navigator.storage?.persist?.();
if ('serviceWorker' in navigator && isSecureContext) navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' }).catch(() => {});
