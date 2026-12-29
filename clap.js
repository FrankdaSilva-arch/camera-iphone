// Detector de palma (AudioWorklet). O som é analisado na hora e descartado: nada é gravado nem enviado.
// Palma = subida muito rápida, som agudo e queda rápida. Voz e música sobem devagar ou continuam soando.
class Clap extends AudioWorkletProcessor {
  constructor() {
    super();
    this.size = Math.round(sampleRate * 0.005); // blocos de 5 ms
    this.k = 1 - Math.exp(-2 * Math.PI * 1000 / sampleRate); // separa os agudos (acima de ~1 kHz)
    this.low = this.sumHigh = this.sumAll = this.n = 0;
    this.floor = 0.01;       // ruído do ambiente
    this.past = [0, 0, 0, 0];
    this.hit = null;         // possível palma em análise
    this.rest = 60;          // blocos de espera (300 ms ao ligar)
  }

  block(high, all) {
    const before = Math.min(...this.past);
    this.past.push(high); this.past.shift();
    if (this.rest > 0) { this.rest--; this.track(high); return; }
    if (this.hit) {
      const h = this.hit;
      h.age++;
      if (h.age <= 4 && high > h.peak) { h.peak = high; h.ratio = high / (all + 1e-9); }
      if (h.age > 16) h.tail += high;
      if (h.age === 24) {
        const ok = h.ratio > 0.5 && h.tail / 8 < h.peak * 0.35;
        this.hit = null;
        this.rest = ok ? 100 : 30;
        if (ok) this.port.postMessage('clap');
      }
      return;
    }
    if (high > Math.max(0.02, this.floor * 8) && high > before * 4) this.hit = { age: 0, peak: high, ratio: high / (all + 1e-9), tail: 0 };
    else this.track(high);
  }
  track(v) { this.floor += (v - this.floor) * (v > this.floor ? 0.01 : 0.05); }

  process(inputs) {
    const x = inputs[0][0];
    if (x) for (const s of x) {
      this.low += (s - this.low) * this.k;
      const h = s - this.low;
      this.sumHigh += h * h; this.sumAll += s * s;
      if (++this.n === this.size) {
        this.block(Math.sqrt(this.sumHigh / this.n), Math.sqrt(this.sumAll / this.n));
        this.sumHigh = this.sumAll = this.n = 0;
      }
    }
    return true;
  }
}
registerProcessor('clap', Clap);
