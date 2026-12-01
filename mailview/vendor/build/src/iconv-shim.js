// Browser stand-in for iconv-lite, used only by @kenjiuno/msgreader's
// DataStream. Decoding goes through the platform TextDecoder; encoding is
// only needed when msgreader re-builds an embedded .msg (Burner), which
// writes UTF-16LE or single-byte strings.
function label(enc) {
  const e = String(enc || 'utf-8').toLowerCase().replace(/[^a-z0-9]/g, '');
  if (e === 'ucs2' || e === 'utf16le' || e === 'utf16') return 'utf-16le';
  if (e === 'binary' || e === 'latin1') return 'windows-1252';
  if (e.startsWith('cp') && /^\d+$/.test(e.slice(2))) return 'windows-' + e.slice(2);
  if (/^\d+$/.test(e)) return 'windows-' + e;
  return enc;
}
export function decode(bytes, enc) {
  let lab = label(enc);
  try { return new TextDecoder(lab).decode(bytes); }
  catch (_) { return new TextDecoder('windows-1252').decode(bytes); }
}
export function encode(str, enc) {
  const lab = label(enc);
  const s = String(str);
  if (lab === 'utf-16le') {
    const out = new Uint8Array(s.length * 2);
    for (let i = 0; i < s.length; i++) { const c = s.charCodeAt(i); out[i * 2] = c & 0xff; out[i * 2 + 1] = c >> 8; }
    return out;
  }
  if (/^utf-?8$/i.test(lab)) return new TextEncoder().encode(s);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) { const c = s.charCodeAt(i); out[i] = c < 256 ? c : 63; }
  return out;
}
export function encodingExists(enc) {
  try { new TextDecoder(label(enc)); return true; } catch (_) { return false; }
}
export default { decode, encode, encodingExists };
