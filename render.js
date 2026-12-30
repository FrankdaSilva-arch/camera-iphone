// Processamento de imagem em WebGL2: recorte, espelho, luz, estilos e média de quadros.
// (O Safari não tem ctx.filter confiável, por isso os estilos são feitos em shader.)

export const STYLES = {
  padrao:    { nome: 'Padrão',    contrast: 0,    sat: 1,    temp: 0 },
  contraste: { nome: 'Contraste', contrast: 0.55, sat: 1.05, temp: 0 },
  vibrante:  { nome: 'Vibrante',  contrast: 0.25, sat: 1.4,  temp: 0 },
  quente:    { nome: 'Quente',    contrast: 0.1,  sat: 1.08, temp: 0.09 },
  frio:      { nome: 'Frio',      contrast: 0.1,  sat: 1.02, temp: -0.09 },
  suave:     { nome: 'Suave',     contrast: -0.2, sat: 0.85, temp: 0.03 },
  mono:      { nome: 'Mono',      contrast: 0.1,  sat: 0,    temp: 0 },
  noir:      { nome: 'Noir',      contrast: 0.9,  sat: 0,    temp: 0 },
};

const VS = `#version 300 es
in vec2 p; out vec2 uv, tc; uniform bool flipY, mirror; uniform vec4 crop;
void main() {
  vec2 t = p * .5 + .5;
  if (flipY) t.y = 1. - t.y;
  if (mirror) t.x = 1. - t.x;
  tc = t;
  uv = crop.xy + t * crop.zw;
  gl_Position = vec4(p, 0, 1);
}`;
const HEAD = `#version 300 es
precision highp float;
in vec2 uv, tc; out vec4 o; uniform sampler2D tex;
`;
const GRADE = `uniform float ev, contrast, sat, temp, gamma;
vec4 grade(vec3 c) {
  if (ev != 0.) c = pow(pow(c, vec3(2.2)) * exp2(ev), vec3(1. / 2.2));
  c = clamp(pow(c, vec3(gamma)), 0., 1.);
  c = clamp(c * vec3(1. + temp, 1., 1. - temp), 0., 1.);
  c = contrast >= 0. ? mix(c, c * c * (3. - 2. * c), contrast) : mix(c, vec3(.5), -contrast);
  c = mix(vec3(dot(c, vec3(.2126, .7152, .0722))), c, sat);
  return vec4(clamp(c, 0., 1.), 1);
}
`;
const FS = HEAD + GRADE + `void main() { o = grade(texture(tex, uv).rgb); }`;

// Retrato 1: ajusta a máscara às bordas da imagem (peso por semelhança de cor). Sai cor + máscara.
const FS_EDGE = HEAD + `uniform sampler2D mask; uniform vec2 px;
void main() {
  vec3 c = texture(tex, uv).rgb;
  float s = 0., n = 0.;
  for (int y = -3; y <= 3; y++) for (int x = -3; x <= 3; x++) {
    vec2 d = vec2(x, y) * px;
    vec3 k = texture(tex, uv + d * crop.zw).rgb - c;
    float w = exp(-dot(k, k) * 60. - float(x * x + y * y) * .08);
    s += texture(mask, tc + d).r * w; n += w;
  }
  o = vec4(c, smoothstep(.25, .75, s / n));
}`.replace('uniform vec2 px;', 'uniform vec2 px; uniform vec4 crop;');
// Retrato 1, com a máscara precisa: usa como veio, sem procurar borda pela cor (que gruda pedaços do fundo na pessoa).
const FS_EXACT = HEAD + `uniform sampler2D mask;
void main() { o = vec4(texture(tex, uv).rgb, texture(mask, tc).r); }`;
// Retrato 2: desfoque em disco só com o fundo, para a pessoa não vazar em volta de si mesma.
const FS_BLUR = HEAD + `uniform float radius, ratio, side;
void main() {
  vec3 s = texture(tex, tc).rgb * .001; float n = .001;
  for (int i = 0; i < 72; i++) {
    float f = float(i), r = sqrt((f + .5) / 72.) * radius, a = f * 2.399963;
    vec4 t = texture(tex, tc + r * vec2(cos(a) / ratio, sin(a)));
    float l = dot(t.rgb, vec3(.2126, .7152, .0722));
    float w = mix(1. - t.a, mix(.15, 1., t.a), side) * (1. + 3. * l * l * l); // luzes do fundo viram discos claros
    s += t.rgb * w; n += w;
  }
  o = vec4(s / n, 1);
}`;
// Retrato 3: pessoa nítida sobre o fundo desfocado.
const FS_JOIN = HEAD + GRADE + `uniform sampler2D mask, back; uniform float side, amount;
void main() {
  float a = texture(mask, tc).a, sharp = mix(1., mix(a, 1. - a, side), amount);
  o = grade(mix(texture(back, tc).rgb, texture(tex, uv).rgb, sharp));
}`;

const FULL = { x: 0, y: 0, w: 1, h: 1 };
const NEUTRAL = { ev: 0, gamma: 1, contrast: 0, sat: 1, temp: 0 };

export class Renderer {
  constructor(canvas) {
    this.canvas = canvas;
    const gl = this.gl = canvas.getContext('webgl2', { alpha: false, antialias: false, preserveDrawingBuffer: true });
    if (!gl) throw new Error('WebGL2 indisponível');
    canvas.addEventListener('webglcontextlost', e => { e.preventDefault(); this.lost = true; });
    canvas.addEventListener('webglcontextrestored', () => { this.lost = false; this.setup(); });
    this.setup();
  }

  setup() {
    const gl = this.gl;
    gl.getExtension('EXT_color_buffer_float');
    gl.getExtension('EXT_color_buffer_half_float');
    this.low = null; this.maskTex = null;
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    this.main = this.program(FS);
    this.extra = null; // programas do Retrato, criados no primeiro uso
    this.tex = this.texture();
  }

  program(fs) {
    const gl = this.gl, prog = gl.createProgram();
    for (const [type, src] of [[gl.VERTEX_SHADER, VS], [gl.FRAGMENT_SHADER, fs]]) {
      const s = gl.createShader(type);
      gl.shaderSource(s, src); gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
      gl.attachShader(prog, s);
    }
    gl.bindAttribLocation(prog, 0, 'p');
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(prog));
    gl.useProgram(prog);
    const u = {};
    for (let i = 0; i < gl.getProgramParameter(prog, gl.ACTIVE_UNIFORMS); i++) {
      const { name } = gl.getActiveUniform(prog, i);
      u[name] = gl.getUniformLocation(prog, name);
    }
    // Unidades de textura fixas: 0 = imagem, 1 = máscara, 2 = fundo
    gl.uniform1i(u.tex, 0);
    if (u.mask) gl.uniform1i(u.mask, 1);
    if (u.back) gl.uniform1i(u.back, 2);
    return { prog, u };
  }

  texture() {
    const gl = this.gl, t = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return t;
  }

  pass(w, h, { crop = FULL, mirror = false, flipY = true, look = NEUTRAL, with: p = this.main, set = {} }) {
    const gl = this.gl, u = p.u, l = { ...NEUTRAL, ...look };
    gl.useProgram(p.prog);
    gl.viewport(0, 0, w, h);
    gl.uniform1i(u.flipY, flipY ? 1 : 0);
    gl.uniform1i(u.mirror, mirror ? 1 : 0);
    gl.uniform4f(u.crop, crop.x, crop.y, crop.w, crop.h);
    for (const n of ['ev', 'contrast', 'sat', 'temp', 'gamma']) if (u[n]) gl.uniform1f(u[n], l[n]);
    for (const n in set) Array.isArray(set[n]) ? gl.uniform2fv(u[n], set[n]) : gl.uniform1f(u[n], set[n]);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }

  upload(source) {
    const gl = this.gl;
    gl.bindTexture(gl.TEXTURE_2D, this.tex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source);
  }

  size(w, h) {
    if (this.canvas.width !== w) this.canvas.width = w;
    if (this.canvas.height !== h) this.canvas.height = h;
  }

  draw(source, w, h, opts) {
    if (this.lost) return;
    this.size(w, h);
    this.upload(source);
    this.pass(w, h, opts);
  }

  bind(unit, tex) {
    const gl = this.gl;
    gl.activeTexture(gl.TEXTURE0 + unit);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.activeTexture(gl.TEXTURE0);
  }

  target(w, h) {
    const gl = this.gl, tex = this.texture(), fbo = gl.createFramebuffer();
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    return { tex, fbo };
  }

  // Imagem com desfoque. mask = { data, w, h } do mesmo recorte; blur de 0 a 1.
  // side: 0 desfoca o fundo, 1 desfoca a pessoa. detail: lado maior da imagem usada no desfoque.
  drawPortrait(source, w, h, { crop, mirror, look }, mask, blur, { side = 0, detail = 1280 } = {}) {
    if (this.lost) return;
    const gl = this.gl;
    this.extra ??= { edge: this.program(FS_EDGE), blur: this.program(FS_BLUR), join: this.program(FS_JOIN) };
    this.size(w, h);
    const k = Math.min(1, detail / Math.max(w, h)), lw = Math.round(w * k), lh = Math.round(h * k);
    if (this.low?.w !== lw || this.low?.h !== lh) {
      for (const t of this.low ? [this.low.a, this.low.b] : []) { gl.deleteFramebuffer(t.fbo); gl.deleteTexture(t.tex); }
      this.low = { w: lw, h: lh, a: this.target(lw, lh), b: this.target(lw, lh) };
    }
    this.maskTex ??= this.texture();
    gl.bindTexture(gl.TEXTURE_2D, this.maskTex);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, mask.w, mask.h, 0, gl.RED, gl.UNSIGNED_BYTE, mask.data);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
    this.upload(source);

    const { a, b } = this.low, step = Math.max(lw, lh) / 480;
    this.bind(2, null);
    this.bind(1, this.maskTex);
    gl.bindFramebuffer(gl.FRAMEBUFFER, a.fbo);
    if (mask.exact) this.pass(lw, lh, { crop, flipY: false, with: this.extra.exact ??= this.program(FS_EXACT) });
    else this.pass(lw, lh, { crop, flipY: false, with: this.extra.edge, set: { px: [step / lw, step / lh] } });
    this.bind(1, null);
    this.bind(0, a.tex);
    gl.bindFramebuffer(gl.FRAMEBUFFER, b.fbo);
    this.pass(lw, lh, { flipY: false, with: this.extra.blur, set: { radius: blur * 0.06 * Math.min(1, lw / lh), ratio: lw / lh, side } });
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    this.bind(0, this.tex); this.bind(1, a.tex); this.bind(2, b.tex);
    this.pass(w, h, { crop, mirror, look, with: this.extra.join, set: { side, amount: Math.min(1, blur * 12) } }); // perto de zero, volta à imagem nítida
    this.bind(1, null); this.bind(2, null);
  }

  // Média de N quadros (reduz o ruído em pouca luz). nextFrame() espera um quadro novo.
  async stack(source, w, h, crop, look, n, nextFrame, onProgress) {
    const gl = this.gl;
    this.size(w, h);
    const acc = this.texture(), fbo = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, w, h, 0, gl.RGBA, gl.HALF_FLOAT, null);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, acc, 0);
    if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    }
    try {
      const limit = performance.now() + 2500; // não prende a pessoa parada se o aparelho for lento
      for (let i = 1; i <= n && (i <= 4 || performance.now() < limit); i++) {
        await nextFrame();
        if (this.lost) throw new Error('O iPhone ficou sem memória gráfica');
        this.upload(source);
        gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
        gl.enable(gl.BLEND);
        gl.blendColor(0, 0, 0, 1 / i);
        gl.blendFunc(gl.CONSTANT_ALPHA, gl.ONE_MINUS_CONSTANT_ALPHA);
        this.pass(w, h, { crop });
        gl.disable(gl.BLEND);
        onProgress?.(i / n);
      }
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.bindTexture(gl.TEXTURE_2D, acc);
      this.pass(w, h, { flipY: false, look }); // a textura do FBO já está de cabeça para cima
    } finally {
      gl.disable(gl.BLEND);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.deleteFramebuffer(fbo);
      gl.deleteTexture(acc);
    }
  }
}
