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
  const ext = meta.type.includes('jpeg') ? 'jpg' : meta.type.includes('webm') ? 'webm' : 'mp4';
  return `CAM_${d.getFullYear()}${two(d.getMonth() + 1)}${two(d.getDate())}_${two(d.getHours())}${two(d.getMinutes())}${two(d.getSeconds())}_${two(Math.floor(d.getMilliseconds() / 10))}.${ext}`;
}

// Grava a data da captura no EXIF, para o app Fotos ordenar certo mesmo se a foto for salva dias depois.
export async function withExifDate(jpeg, date) {
  const d = new Date(date);
  const text = `${d.getFullYear()}:${two(d.getMonth() + 1)}:${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}\0`;
  const b = new Uint8Array(10 + 96), v = new DataView(b.buffer), T = 10;
  v.setUint16(0, 0xffe1); v.setUint16(2, b.length - 2);
  b.set([0x45, 0x78, 0x69, 0x66, 0, 0], 4);               // "Exif"
  b.set([0x49, 0x49, 42, 0, 8, 0, 0, 0], T);              // TIFF little-endian
  const entry = (at, tag, type, count, value) => {
    v.setUint16(T + at, tag, true); v.setUint16(T + at + 2, type, true);
    v.setUint32(T + at + 4, count, true); v.setUint32(T + at + 8, value, true);
  };
  v.setUint16(T + 8, 2, true);
  entry(10, 0x0132, 2, 20, 56);                            // DateTime
  entry(22, 0x8769, 4, 1, 38);                             // ponteiro para o bloco Exif
  v.setUint16(T + 38, 1, true);
  entry(40, 0x9003, 2, 20, 76);                            // DateTimeOriginal
  const chars = new TextEncoder().encode(text);
  b.set(chars, T + 56); b.set(chars, T + 76);
  return new Blob([jpeg.slice(0, 2), b, jpeg.slice(2)], { type: 'image/jpeg' });
}
