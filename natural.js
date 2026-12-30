// Filtro "Natural" (AudioWorklet): reduz ruído constante e o rastro do eco sem cortar os agudos nem apertar o volume.
// O som é analisado em faixas de frequência; cada faixa baixa no máximo 12 dB, para a voz não ficar metálica.
const FLOOR = 0.25;       // redução máxima: -12 dB
const TAIL = 0.05;        // quanto do som de 50 ms atrás é tratado como eco da sala
const LOW_CUT = 60;       // Hz: vento e batidas no aparelho

class Natural extends AudioWorkletProcessor {
  constructor() {
    super();
    const N = this.N = sampleRate >= 32000 ? 1024 : 512, bins = N / 2 + 1;
    this.hop = N / 4;
    this.win = Float32Array.from({ length: N }, (_, i) => Math.sin(Math.PI * i / N)); // raiz de Hann, na ida e na volta
    this.cos = Float32Array.from({ length: N / 2 }, (_, i) => Math.cos(2 * Math.PI * i / N));
    this.sin = Float32Array.from({ length: N / 2 }, (_, i) => -Math.sin(2 * Math.PI * i / N));
    this.rev = new Uint16Array(N);
    for (let i = 0, b = Math.log2(N); i < N; i++) for (let k = 0; k < b; k++) if (i & (1 << k)) this.rev[i] |= 1 << (b - 1 - k);
    this.ch = [0, 1].map(() => ({ in: new Float32Array(N), out: new Float32Array(N), re: new Float32Array(N), im: new Float32Array(N) }));
    this.fill = 0;
    const f = () => new Float32Array(bins);
    this.smooth = f(); this.noise = f(); this.minNow = f().fill(Infinity); this.minOld = f().fill(Infinity);
    this.clean = f(); this.gain = f().fill(1); this.raw = f(); this.pow = f();
    const perSec = sampleRate / this.hop;
    this.past = Array.from({ length: Math.max(1, Math.round(0.05 * perSec)) }, f);
    this.span = Math.round(0.8 * perSec); // o ruído é o nível mais baixo dos últimos 0,8 a 1,6 s
    this.frame = 0;
    this.cut = Float32Array.from({ length: bins }, (_, k) => Math.min(1, (k * sampleRate / N / LOW_CUT) ** 2));
  }

  fft(re, im) {
    const { N, rev, cos, sin } = this;
    for (let i = 0; i < N; i++) { const j = rev[i]; if (j > i) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; } }
    for (let size = 2; size <= N; size *= 2) {
      const half = size / 2, step = N / size;
      for (let i = 0; i < N; i += size) for (let j = 0; j < half; j++) {
        const c = cos[j * step], s = sin[j * step], a = i + j, b = a + half;
        const x = re[b] * c - im[b] * s, y = re[b] * s + im[b] * c;
        re[b] = re[a] - x; im[b] = im[a] - y; re[a] += x; im[a] += y;
      }
    }
  }

  gains(channels) {
    const { pow, smooth, noise, minNow, minOld, clean, gain, raw, cut } = this, bins = pow.length;
    pow.fill(0);
    for (let c = 0; c < channels; c++) { const { re, im } = this.ch[c]; for (let k = 0; k < bins; k++) pow[k] += (re[k] * re[k] + im[k] * im[k]) / channels; }
    const late = this.past[this.frame % this.past.length];
    for (let k = 0; k < bins; k++) {
      smooth[k] = this.frame ? 0.85 * smooth[k] + 0.15 * pow[k] : pow[k];
      if (smooth[k] < minNow[k]) minNow[k] = smooth[k];
      noise[k] = 2.2 * Math.min(minNow[k], minOld[k]); // o mínimo fica abaixo da média do ruído
      const bad = noise[k] + TAIL * late[k] + 1e-12, post = pow[k] / bad;
      const prior = 0.96 * clean[k] / bad + 0.04 * Math.max(post - 1, 0);
      raw[k] = Math.max(FLOOR, Math.sqrt(prior / (1 + prior)));
      clean[k] = raw[k] * raw[k] * pow[k];
      late[k] = smooth[k];
    }
    // Vizinhos com ganhos parecidos: evita o "chiado de água" das reduções fortes.
    for (let k = 0; k < bins; k++) {
      const g = (raw[Math.max(0, k - 1)] + 2 * raw[k] + raw[Math.min(bins - 1, k + 1)]) / 4;
      gain[k] = (g > gain[k] ? 0.3 * gain[k] + 0.7 * g : 0.8 * gain[k] + 0.2 * g); // abre rápido, fecha devagar
    }
    if (++this.frame % this.span === 0) { minOld.set(minNow); minNow.set(smooth); }
    return cut;
  }

  block(channels) {
    const { N, hop, win } = this;
    for (let c = 0; c < channels; c++) {
      const x = this.ch[c];
      for (let i = 0; i < N; i++) { x.re[i] = x.in[i] * win[i]; x.im[i] = 0; }
      this.fft(x.re, x.im);
    }
    const cut = this.gains(channels);
    for (let c = 0; c < channels; c++) {
      const x = this.ch[c];
      for (let k = 0; k <= N / 2; k++) {
        const g = this.gain[k] * cut[k];
        x.re[k] *= g; x.im[k] *= -g; // conjugado: a mesma FFT serve para a volta
        if (k && k < N / 2) { x.re[N - k] = x.re[k]; x.im[N - k] = -x.im[k]; }
      }
      this.fft(x.re, x.im);
      x.out.copyWithin(0, hop); x.out.fill(0, N - hop);
      for (let i = 0; i < N; i++) x.out[i] += x.re[i] * win[i] / (2 * N);
      x.in.copyWithin(0, hop);
    }
  }

  process([input], [output]) {
    if (!input.length) return true;
    const { N, hop } = this, channels = Math.min(2, input.length, output.length), len = input[0].length;
    for (let i = 0; i < len; i++) {
      for (let c = 0; c < channels; c++) {
        const x = this.ch[c];
        output[c][i] = x.out[this.fill];
        x.in[N - hop + this.fill] = input[c][i];
      }
      if (++this.fill === hop) { this.fill = 0; this.block(channels); }
    }
    for (let c = channels; c < output.length; c++) output[c].set(output[0]);
    return true;
  }
}
registerProcessor('natural', Natural);
