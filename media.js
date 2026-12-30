// Lê do próprio MP4 os dados reais de vídeo e áudio (codec, frequência, canais e taxa medida).
const CODECS = { avc1: 'H.264', avc3: 'H.264', hvc1: 'HEVC', hev1: 'HEVC', av01: 'AV1', vp09: 'VP9', mp4a: 'AAC', Opus: 'Opus', alac: 'ALAC (sem perdas)' };
const PCM = ['lpcm', 'ipcm', 'fpcm', 'sowt', 'twos', 'in24', 'in32', 'fl32', 'raw '];
const name = (v, at) => String.fromCharCode(v.getUint8(at), v.getUint8(at + 1), v.getUint8(at + 2), v.getUint8(at + 3));

// Caixas dentro de [from, to): { type, at (início do conteúdo), end }
function boxes(v, from, to) {
  const out = [];
  while (from + 8 <= to) {
    let size = v.getUint32(from), head = 8;
    if (size === 1) { size = Number(v.getBigUint64(from + 8)); head = 16; }
    if (size === 0) size = to - from;
    if (size < head || from + size > to) break;
    out.push({ type: name(v, from + 4), at: from + head, end: from + size });
    from += size;
  }
  return out;
}
const inside = (v, box, type) => boxes(v, box.at, box.end).find(b => b.type === type);

function readTrack(v, trak) {
  const mdia = inside(v, trak, 'mdia'), hdlr = inside(v, mdia, 'hdlr'), mdhd = inside(v, mdia, 'mdhd');
  const stbl = inside(v, inside(v, mdia, 'minf'), 'stbl'), stsd = inside(v, stbl, 'stsd'), stsz = inside(v, stbl, 'stsz');
  const tkhd = inside(v, trak, 'tkhd'), long = v.getUint8(mdhd.at) === 1;
  const entry = boxes(v, stsd.at + 8, stsd.end)[0];
  if (!entry) return null;
  const t = {
    id: v.getUint32(tkhd.at + (v.getUint8(tkhd.at) === 1 ? 20 : 12)),
    kind: name(v, hdlr.at + 8), codec: CODECS[entry.type] ?? entry.type,
    scale: v.getUint32(mdhd.at + (long ? 20 : 12)),
    units: long ? Number(v.getBigUint64(mdhd.at + 24)) : v.getUint32(mdhd.at + 16),
    bytes: 0, defDur: 0, defSize: 0, durs: [], // durs: duração de cada quadro
  };
  if (t.kind === 'soun') {
    const e = entry.at;
    if (v.getUint16(e + 8) === 2) { // descrição de som QuickTime versão 2
      t.rate = v.getFloat64(e + 32); t.channels = v.getUint32(e + 40); t.bits = v.getUint32(e + 48);
    } else { t.channels = v.getUint16(e + 16); t.bits = v.getUint16(e + 18); t.rate = v.getUint16(e + 24); }
    t.pcm = PCM.includes(entry.type);
    if (t.pcm) t.codec = 'PCM linear (sem perdas)';
    if (entry.type === 'in24') t.bits = 24;
    if (entry.type === 'in32' || entry.type === 'fl32') t.bits = 32;
    if (!t.pcm && entry.type !== 'alac') t.bits = 0; // só faz sentido nos formatos sem perdas
  }
  const fixed = v.getUint32(stsz.at + 4), count = v.getUint32(stsz.at + 8);
  if (fixed) t.bytes = fixed * count;
  else for (let i = 0; i < count; i++) t.bytes += v.getUint32(stsz.at + 12 + i * 4);
  const stts = t.kind === 'vide' && inside(v, stbl, 'stts');
  if (stts) for (let i = 0, n = v.getUint32(stts.at + 4); i < n; i++) {
    const p = stts.at + 8 + i * 8, d = v.getUint32(p + 4);
    for (let k = v.getUint32(p); k > 0; k--) t.durs.push(d);
  }
  return t;
}

// MP4 fragmentado: tamanhos e durações ficam espalhados nos blocos moof.
function addFragment(v, moof, tracks) {
  for (const traf of boxes(v, moof.at, moof.end).filter(b => b.type === 'traf')) {
    const tfhd = inside(v, traf, 'tfhd'), flags = v.getUint32(tfhd.at) & 0xffffff;
    const t = tracks.find(x => x.id === v.getUint32(tfhd.at + 4));
    if (!t) continue;
    let p = tfhd.at + 8, dur = t.defDur, size = t.defSize;
    if (flags & 1) p += 8;
    if (flags & 2) p += 4;
    if (flags & 8) { dur = v.getUint32(p); p += 4; }
    if (flags & 16) size = v.getUint32(p);
    for (const trun of boxes(v, traf.at, traf.end).filter(b => b.type === 'trun')) {
      const f = v.getUint32(trun.at) & 0xffffff, n = v.getUint32(trun.at + 4);
      let q = trun.at + 8 + (f & 1 ? 4 : 0) + (f & 4 ? 4 : 0);
      for (let i = 0; i < n; i++) {
        const d = f & 0x100 ? v.getUint32(q) : dur;
        if (f & 0x100) q += 4;
        t.fragUnits += d;
        if (t.kind === 'vide') t.durs.push(d);
        if (f & 0x200) { t.bytes += v.getUint32(q); q += 4; } else t.bytes += size;
        if (f & 0x400) q += 4;
        if (f & 0x800) q += 4;
      }
    }
  }
}

export async function readMovie(blob) {
  const load = async (from, to) => new DataView(await blob.slice(from, to).arrayBuffer());
  let moov = null; const frags = [];
  for (let at = 0; at + 8 <= blob.size;) {
    const h = await load(at, at + 16);
    let size = h.getUint32(0);
    if (size === 1) size = Number(h.getBigUint64(8));
    if (size === 0) size = blob.size - at;
    if (size < 8) break;
    const type = name(h, 4);
    if (type === 'moov') moov = await load(at, at + size);
    if (type === 'moof') frags.push(await load(at, at + size));
    at += size;
  }
  if (!moov) return null;
  const root = boxes(moov, 0, moov.byteLength)[0];
  const tracks = boxes(moov, root.at, root.end).filter(b => b.type === 'trak').map(b => readTrack(moov, b)).filter(Boolean);
  const mvex = inside(moov, root, 'mvex');
  for (const x of mvex ? boxes(moov, mvex.at, mvex.end).filter(b => b.type === 'trex') : []) {
    const t = tracks.find(k => k.id === moov.getUint32(x.at + 4));
    if (t) { t.defDur = moov.getUint32(x.at + 12); t.defSize = moov.getUint32(x.at + 16); }
  }
  for (const t of tracks) t.fragUnits = 0;
  for (const v of frags) addFragment(v, boxes(v, 0, v.byteLength)[0], tracks);
  const info = t => {
    if (!t) return null;
    const secs = (t.fragUnits || t.units) / t.scale;
    const durs = t.durs.slice(0, -1); // a duração do último quadro costuma ser só um acerto do fim
    const sum = durs.reduce((a, b) => a + b, 0);
    return { fps: sum ? durs.length * t.scale / sum : 0, pause: durs.reduce((a, b) => Math.max(a, b), 0) * 1000 / t.scale,
      secs, lastAt: sum / t.scale, // lastAt: momento do último quadro
      codec: t.codec, rate: t.rate, channels: t.channels, bits: t.bits,
      kbps: t.pcm ? Math.round(t.rate * t.channels * t.bits / 1000) : secs > 0 ? Math.round(t.bytes * 8 / secs / 1000) : 0 };
  };
  return { video: info(tracks.find(t => t.kind === 'vide')), audio: info(tracks.find(t => t.kind === 'soun')) };
}
