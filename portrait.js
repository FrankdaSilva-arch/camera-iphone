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
