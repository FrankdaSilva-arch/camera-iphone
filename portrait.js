// Reconhece a pessoa na imagem (MediaPipe, roda no próprio aparelho; nenhuma foto é enviada).
const LIB = 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@1.5.0';
const MODEL = 'https://storage.googleapis.com/mediapipe-models/image_segmenter/selfie_segmenter/float16/1/selfie_segmenter.tflite';
const N = 256; // tamanho de entrada do modelo

let loading = null, segmenter = null, input = null;

export const portraitReady = () => !!segmenter;
export function loadPortrait() {
  return loading ??= (async () => {
    const { FilesetResolver, ImageSegmenter } = await import(`${LIB}/vision_bundle.mjs`);
    const files = await FilesetResolver.forVisionTasks(`${LIB}/wasm`);
    segmenter = await ImageSegmenter.createFromOptions(files, {
      baseOptions: { modelAssetPath: MODEL, delegate: 'CPU' },
      runningMode: 'IMAGE', outputConfidenceMasks: true, outputCategoryMask: false,
    });
  })().catch(e => { loading = null; throw e; });
}

// Devolve { data, w, h, cover }: máscara 0–255 do recorte e a fração da imagem ocupada por pessoas.
export function personMask(source, sw, sh, crop, previous) {
  if (!input) {
    const c = document.createElement('canvas'); c.width = c.height = N;
    input = c.getContext('2d', { willReadFrequently: true });
  }
  input.drawImage(source, crop.x * sw, crop.y * sh, crop.w * sw, crop.h * sh, 0, 0, N, N);
  const result = segmenter.segment(input.canvas);
  try {
    const mask = result.confidenceMasks[result.confidenceMasks.length - 1];
    const f = mask.getAsFloat32Array(), w = mask.width, h = mask.height;
    const data = new Uint8Array(f.length);
    const old = previous?.data.length === f.length ? previous.data : null; // suaviza o tremor na visualização
    let sum = 0;
    for (let i = 0; i < f.length; i++) {
      sum += f[i];
      data[i] = old ? (f[i] * 255 + old[i]) / 2 : f[i] * 255;
    }
    return { data, w, h, cover: sum / f.length };
  } finally { result.close(); }
}

/* ---------- Recorte preciso, só para a foto salva ---------- */
// Modelo mais detalhado (16 MB). Analisa a foto inteira e depois de perto, em partes, ao longo do contorno da pessoa.
const FINE = 'https://storage.googleapis.com/mediapipe-models/image_segmenter/selfie_multiclass_256x256/float32/1/selfie_multiclass_256x256.tflite';
const BUDGET = 6000; // ms: num aparelho lento, fica com as partes já analisadas
let fineLoading = null, fine = null, fineInput = null;

export const fineReady = () => !!fine;
export function loadFine() {
  return fineLoading ??= (async () => {
    const { FilesetResolver, ImageSegmenter } = await import(`${LIB}/vision_bundle.mjs`);
    fine = await ImageSegmenter.createFromOptions(await FilesetResolver.forVisionTasks(`${LIB}/wasm`), {
      baseOptions: { modelAssetPath: FINE, delegate: 'CPU' },
      runningMode: 'IMAGE', outputConfidenceMasks: true, outputCategoryMask: false,
    });
  })().catch(e => { fineLoading = null; throw e; });
}

const step = (v, a, b) => { v = Math.min(1, Math.max(0, (v - a) / (b - a))); return v * v * (3 - 2 * v); };
// Valor de um mapa quadrado N×N no ponto (u, v), em pontos do mapa.
function sample(f, u, v) {
  u = Math.min(N - 1.001, Math.max(0, u)); v = Math.min(N - 1.001, Math.max(0, v));
  const x = u | 0, y = v | 0, a = u - x, b = v - y, i = y * N + x;
  return (f[i] * (1 - a) + f[i + 1] * a) * (1 - b) + (f[i + N] * (1 - a) + f[i + N + 1] * a) * b;
}
// Pessoa = tudo que não é fundo. "Objetos" só contam quando o outro modelo também vê pessoa ali (chapéu, óculos).
function analyse(source, x, y, w, h, trust) {
  if (!fineInput) {
    const c = document.createElement('canvas'); c.width = c.height = N;
    fineInput = c.getContext('2d', { willReadFrequently: true });
  }
  fineInput.drawImage(source, x, y, w, h, 0, 0, N, N);
  const r = fine.segment(fineInput.canvas);
  try {
    const back = r.confidenceMasks[0].getAsFloat32Array(), thing = r.confidenceMasks[5].getAsFloat32Array(), out = new Float32Array(N * N);
    for (let j = 0, i = 0; j < N; j++) for (let k = 0; k < N; k++, i++) {
      const t = thing[i] > 0.05 ? trust(x + (k + 0.5) * w / N, y + (j + 0.5) * h / N) : 1;
      out[i] = Math.max(0, 1 - back[i] - thing[i] * (1 - t));
    }
    return out;
  } finally { r.close(); }
}
// Média numa janela quadrada de raio R.
function soften(f, R) {
  let src = f;
  for (const [a, b] of [[1, N], [N, 1]]) {
    const out = new Float32Array(N * N);
    for (let l = 0; l < N; l++) for (let i = 0; i < N; i++) {
      let s = 0;
      for (let d = -R; d <= R; d++) s += src[l * b + Math.min(N - 1, Math.max(0, i + d)) * a];
      out[l * b + i * a] = s / (2 * R + 1);
    }
    src = out;
  }
  return src;
}

// quick = máscara de personMask da mesma imagem. Devolve { data, w, h, exact, parts }.
export async function fineMask(source, sw, sh, quick) {
  const t0 = performance.now(), pause = () => new Promise(r => setTimeout(r));
  const q = Float32Array.from(quick.data, v => v / 255);
  const trust = (x, y) => step(sample(q, x / sw * N - 0.5, y / sh * N - 0.5), 0.6, 0.9);
  const whole = analyse(source, 0, 0, sw, sh, trust);
  // Onde o outro modelo não vê ninguém nem por perto, é objeto ou fundo parecido com roupa (balde, móvel).
  const gate = soften(q, 3).map(v => step(v, 0.1, 0.4));
  for (let i = 0; i < N * N; i++) whole[i] *= gate[i];
  const wide = soften(whole, 5); // entre 0 e 1 só perto do contorno

  // Caixa em volta da pessoa
  let x0 = N, y0 = N, x1 = -1, y1 = -1;
  for (let i = 0; i < N * N; i++) if (whole[i] > 0.5) { const x = i % N, y = i / N | 0; x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y); }
  if (x1 < 0) return null;
  const px = sw / N, py = sh / N, bx = x0 * px, by = y0 * py, bw = (x1 - x0 + 1) * px, bh = (y1 - y0 + 1) * py;

  // Partes: quadrados que se sobrepõem, cobrindo a caixa; só interessam os que têm contorno dentro.
  const side = Math.min(Math.max(bw, bh) * 0.55, Math.min(sw, sh)), pad = side * 0.12;
  const spread = (from, size, limit) => {
    const a = Math.max(0, from - pad), b = Math.min(limit, from + size + pad), n = Math.max(1, Math.ceil((b - a - side) / (side * 0.65)) + 1);
    return Array.from({ length: n }, (_, i) => Math.max(0, Math.min(limit - side, n === 1 ? (a + b - side) / 2 : a + (b - a - side) * i / (n - 1))));
  };
  const parts = [];
  for (const y of spread(by, bh, sh)) for (const x of spread(bx, bw, sw)) {
    let edge = 0;
    for (let j = Math.floor(y / py); j < Math.min(N, (y + side) / py); j++) for (let i = Math.floor(x / px); i < Math.min(N, (x + side) / px); i++) if (Math.abs(whole[j * N + i] - 0.5) < 0.4) edge++;
    if (edge > 8) parts.push({ x, y, edge });
  }
  parts.sort((a, b) => b.edge - a.edge);
  // Antes, um quadro médio em cada ponta do corpo: vê mais em volta e evita confusão nas partes de perto.
  const mid = Math.min(sw, sh, Math.max(bw, bh) * 0.9);
  if (mid > side * 1.2) {
    const cx = Math.max(0, Math.min(sw - mid, bx + bw / 2 - mid / 2)), cy = Math.max(0, Math.min(sh - mid, by + bh / 2 - mid / 2));
    const ends = bh > bw ? [[cx, Math.max(0, by - pad)], [cx, Math.min(sh, by + bh + pad) - mid]] : [[Math.max(0, bx - pad), cy], [Math.min(sw, bx + bw + pad) - mid, cy]];
    parts.unshift(...ends.map(([x, y]) => ({ x: Math.max(0, Math.min(sw - mid, x)), y: Math.max(0, Math.min(sh - mid, y)), side: mid })));
  }

  const k = Math.min(1, 1280 / Math.max(sw, sh)), w = Math.round(sw * k), h = Math.round(sh * k);
  const sum = new Float32Array(w * h), weight = new Float32Array(w * h);
  let done = 0;
  for (const p of parts.slice(0, 10)) {
    if (performance.now() - t0 > BUDGET) break;
    await pause(); // deixa a tela responder entre uma parte e outra
    const f = analyse(source, p.x, p.y, p.side ?? side, p.side ?? side, trust), z = (p.side ?? side) * k, ox = p.x * k, oy = p.y * k;
    for (let j = Math.ceil(oy); j < Math.min(h, oy + z); j++) for (let i = Math.ceil(ox); i < Math.min(w, ox + z); i++) {
      const u = i - ox, v = j - oy;
      // O meio da parte vale mais; na borda da foto não há vizinho, então conta inteiro.
      const near = Math.min(ox < 1 ? z : u, oy < 1 ? z : v, ox + z > w - 1 ? z : z - u, oy + z > h - 1 ? z : z - v);
      const g = Math.max(0.01, Math.min(1, near / (z * 0.2)));
      sum[j * w + i] += sample(f, (u + 0.5) * N / z - 0.5, (v + 0.5) * N / z - 0.5) * g; weight[j * w + i] += g;
    }
    done++;
  }

  const data = new Uint8Array(w * h);
  for (let j = 0, o = 0; j < h; j++) for (let i = 0; i < w; i++, o++) {
    const u = (i + 0.5) * N / w - 0.5, v = (j + 0.5) * N / h - 0.5, a = sample(whole, u, v), m = sample(wide, u, v);
    // Longe do contorno vale a foto inteira; as partes só acertam a borda.
    const band = weight[o] ? step(m, 0.02, 0.12) * (1 - step(m, 0.93, 0.995)) : 0;
    const value = (weight[o] ? a + (sum[o] / weight[o] - a) * band : a) * (m < 0.93 ? sample(gate, u, v) : 1);
    data[o] = 255 * step(value, 0.45, 0.9);
  }
  return { data, w, h, exact: true, parts: done };
}
