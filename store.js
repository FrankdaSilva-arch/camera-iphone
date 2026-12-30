// Galeria guardada no próprio aparelho (IndexedDB). Nada é enviado para a internet.
let dbp;
function db() {
  return dbp ??= new Promise((ok, err) => {
    const r = indexedDB.open('camera', 1);
    r.onupgradeneeded = () => {
      r.result.createObjectStore('meta', { keyPath: 'id' }); // miniatura e dados
      r.result.createObjectStore('files');                   // arquivo inteiro
    };
    r.onsuccess = () => ok(r.result);
    r.onerror = () => { dbp = null; err(r.error); };
  });
}
async function tx(mode, fn) {
  const t = (await db()).transaction(['meta', 'files'], mode);
  const req = fn(t.objectStore('meta'), t.objectStore('files'));
  return new Promise((ok, err) => {
    t.oncomplete = () => ok(req?.result);
    t.onerror = t.onabort = () => err(t.error);
  });
}

export const save = (meta, blob) => tx('readwrite', (m, f) => { m.put(meta); f.put(blob, meta.id); });
export const list = async () => (await tx('readonly', m => m.getAll())).sort((a, b) => b.date - a.date);
export const file = id => tx('readonly', (m, f) => f.get(id));
export const remove = ids => tx('readwrite', (m, f) => { for (const id of ids) { m.delete(id); f.delete(id); } });

const two = n => String(n).padStart(2, '0');
export function fileName(meta) {
  const d = new Date(meta.date);
  const ext = meta.type.includes('png') ? 'png' : meta.type.includes('jpeg') ? 'jpg' : meta.type.includes('webm') ? 'webm' : meta.type.includes('quicktime') ? 'mov' : 'mp4';
  return `CAM_${d.getFullYear()}${two(d.getMonth() + 1)}${two(d.getDate())}_${two(d.getHours())}${two(d.getMinutes())}${two(d.getSeconds())}_${two(Math.floor(d.getMilliseconds() / 10))}.${ext}`;
}

// Grava a data da captura no PNG (bloco eXIf), para o app Fotos poder ordenar certo mesmo se a foto for salva dias depois.
function exifDate(date) {
  const d = new Date(date);
  const text = `${d.getFullYear()}:${two(d.getMonth() + 1)}:${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}\0`;
  const b = new Uint8Array(96), v = new DataView(b.buffer);
  b.set([0x49, 0x49, 42, 0, 8, 0, 0, 0]);                 // TIFF little-endian
  const entry = (at, tag, type, count, value) => {
    v.setUint16(at, tag, true); v.setUint16(at + 2, type, true);
    v.setUint32(at + 4, count, true); v.setUint32(at + 8, value, true);
  };
  v.setUint16(8, 2, true);
  entry(10, 0x0132, 2, 20, 56);                            // DateTime
  entry(22, 0x8769, 4, 1, 38);                             // ponteiro para o bloco Exif
  v.setUint16(38, 1, true);
  entry(40, 0x9003, 2, 20, 76);                            // DateTimeOriginal
  const chars = new TextEncoder().encode(text);
  b.set(chars, 56); b.set(chars, 76);
  return b;
}
function crc32(bytes) {
  let c = ~0;
  for (const x of bytes) { c ^= x; for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0); }
  return ~c >>> 0;
}
export function withDate(png, date) {
  const data = exifDate(date), b = new Uint8Array(data.length + 12), v = new DataView(b.buffer);
  v.setUint32(0, data.length);
  b.set([0x65, 0x58, 0x49, 0x66], 4);                      // "eXIf"
  b.set(data, 8);
  v.setUint32(8 + data.length, crc32(b.subarray(4, 8 + data.length)));
  return new Blob([png.slice(0, 33), b, png.slice(33)], { type: 'image/png' }); // logo após o cabeçalho
}
