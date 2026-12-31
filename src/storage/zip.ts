/** Just enough of the zip format for song files: entries stored as they are, without compression. */

const TABLE = new Uint32Array(256).map((_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c;
});

/** Pass the previous result to carry on from it. */
export function crc32(data: Uint8Array, before = 0): number {
  let c = ~before;
  for (let i = 0; i < data.length; i++) c = TABLE[(c ^ data[i]) & 255] ^ (c >>> 8);
  return ~c >>> 0;
}

export interface ZipEntry {
  name: string;
  size: number;
  crc: number;
  /** Where its header is. */
  at: number;
}

const UTF8_NAMES = 0x800;
const LOCAL = 30;
const CENTRAL = 46;
const END = 22;

/** The fields that the local header and the closing list have in common. */
function common(v: DataView, at: number, e: ZipEntry, nameLength: number, now: Date): void {
  v.setUint16(at, 20, true);
  v.setUint16(at + 2, UTF8_NAMES, true);
  v.setUint16(at + 6, (now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1), true);
  v.setUint16(at + 8, ((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate(), true);
  v.setUint32(at + 10, e.crc, true);
  v.setUint32(at + 14, e.size, true);
  v.setUint32(at + 18, e.size, true);
  v.setUint16(at + 22, nameLength, true);
}

export const headerSize = (name: string) => LOCAL + new TextEncoder().encode(name).length;

/** Goes at `e.at`, straight before the entry's contents. */
export function zipHeader(e: ZipEntry, now = new Date()): Uint8Array<ArrayBuffer> {
  const name = new TextEncoder().encode(e.name);
  const out = new Uint8Array(LOCAL + name.length);
  const v = new DataView(out.buffer);
  v.setUint32(0, 0x04034b50, true);
  common(v, 4, e, name.length, now);
  out.set(name, LOCAL);
  return out;
}

/** Closes the file. Goes at `at`, after the last entry. */
export function zipEnd(entries: ZipEntry[], at: number, now = new Date()): Uint8Array<ArrayBuffer> {
  const names = entries.map((e) => new TextEncoder().encode(e.name));
  const listed = names.reduce((n, name) => n + CENTRAL + name.length, 0);
  const out = new Uint8Array(listed + END);
  const v = new DataView(out.buffer);
  let to = 0;
  entries.forEach((e, i) => {
    v.setUint32(to, 0x02014b50, true);
    v.setUint16(to + 4, 20, true);
    common(v, to + 6, e, names[i].length, now);
    v.setUint32(to + 42, e.at, true);
    out.set(names[i], to + CENTRAL);
    to += CENTRAL + names[i].length;
  });
  v.setUint32(to, 0x06054b50, true);
  v.setUint16(to + 8, entries.length, true);
  v.setUint16(to + 10, entries.length, true);
  v.setUint32(to + 12, listed, true);
  v.setUint32(to + 16, at, true);
  return out;
}

const bytes = async (b: Blob) => new Uint8Array(await b.arrayBuffer());

/**
 * Lists what a zip holds, each entry as a slice of the file. Returns null if it is not a zip, is
 * damaged, or is one this app could not have made.
 */
export async function readZip(file: Blob): Promise<Map<string, { data: Blob; crc: number }> | null> {
  const tail = await bytes(file.slice(Math.max(0, file.size - END - 65535)));
  const v = new DataView(tail.buffer);
  let end = tail.length - END;
  while (end >= 0 && v.getUint32(end, true) !== 0x06054b50) end--;
  if (end < 0) return null;
  const count = v.getUint16(end + 10, true);
  const from = v.getUint32(end + 16, true);
  const size = v.getUint32(end + 12, true);
  if (count > 50 || size > 65535 || from + size > file.size) return null;
  const list = await bytes(file.slice(from, from + size));
  const l = new DataView(list.buffer);
  const out = new Map<string, { data: Blob; crc: number }>();
  for (let i = 0, at = 0; i < count; i++) {
    if (at + CENTRAL > list.length || l.getUint32(at, true) !== 0x02014b50) return null;
    const stored = l.getUint16(at + 10, true) === 0 && (l.getUint16(at + 8, true) & 1) === 0;
    const length = l.getUint32(at + 24, true);
    const nameLength = l.getUint16(at + 28, true);
    const header = l.getUint32(at + 42, true);
    const name = new TextDecoder().decode(list.subarray(at + CENTRAL, at + CENTRAL + nameLength));
    if (!stored || header + LOCAL > file.size) return null;
    // The header's own lengths decide where the contents begin.
    const h = new DataView(await file.slice(header, header + LOCAL).arrayBuffer());
    if (h.getUint32(0, true) !== 0x04034b50) return null;
    const start = header + LOCAL + h.getUint16(26, true) + h.getUint16(28, true);
    if (start + length > file.size) return null;
    out.set(name, { data: file.slice(start, start + length), crc: l.getUint32(at + 16, true) });
    at += CENTRAL + nameLength + l.getUint16(at + 30, true) + l.getUint16(at + 32, true);
  }
  return out;
}
