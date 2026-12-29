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
in vec2 p; out vec2 uv; uniform bool flipY, mirror; uniform vec4 crop;
void main() {
  vec2 t = p * .5 + .5;
  if (flipY) t.y = 1. - t.y;
  if (mirror) t.x = 1. - t.x;
  uv = crop.xy + t * crop.zw;
  gl_Position = vec4(p, 0, 1);
}`;
const FS = `#version 300 es
precision highp float;
in vec2 uv; out vec4 o; uniform sampler2D tex; uniform float ev, contrast, sat, temp, gamma;
void main() {
  vec3 c = texture(tex, uv).rgb;
  if (ev != 0.) c = pow(pow(c, vec3(2.2)) * exp2(ev), vec3(1. / 2.2));
  c = clamp(pow(c, vec3(gamma)), 0., 1.);
  c = clamp(c * vec3(1. + temp, 1., 1. - temp), 0., 1.);
  c = contrast >= 0. ? mix(c, c * c * (3. - 2. * c), contrast) : mix(c, vec3(.5), -contrast);
  c = mix(vec3(dot(c, vec3(.2126, .7152, .0722))), c, sat);
  o = vec4(clamp(c, 0., 1.), 1);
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
    const prog = gl.createProgram();
    for (const [type, src] of [[gl.VERTEX_SHADER, VS], [gl.FRAGMENT_SHADER, FS]]) {
      const s = gl.createShader(type);
      gl.shaderSource(s, src); gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
      gl.attachShader(prog, s);
    }
    gl.linkProgram(prog); gl.useProgram(prog);
    this.u = {};
    for (const n of ['flipY', 'mirror', 'crop', 'ev', 'contrast', 'sat', 'temp', 'gamma']) this.u[n] = gl.getUniformLocation(prog, n);
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    const loc = gl.getAttribLocation(prog, 'p');
    gl.enableVertexAttribArray(loc);
    gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
    this.tex = this.texture();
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

  pass(w, h, { crop = FULL, mirror = false, flipY = true, look = NEUTRAL }) {
    const gl = this.gl, l = { ...NEUTRAL, ...look };
    gl.viewport(0, 0, w, h);
    gl.uniform1i(this.u.flipY, flipY ? 1 : 0);
    gl.uniform1i(this.u.mirror, mirror ? 1 : 0);
    gl.uniform4f(this.u.crop, crop.x, crop.y, crop.w, crop.h);
    for (const n of ['ev', 'contrast', 'sat', 'temp', 'gamma']) gl.uniform1f(this.u[n], l[n]);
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
