/**
 * Browsers record WebM without a duration (they write the header before they know it), so a player shows an
 * unknown length and cannot seek well. Once the recording ends, the duration is written into the header: the
 * Segment's Info element gets a Duration (or has it overwritten). Only the head of the file changes.
 *
 * The rest of the file is never moved relative to the Segment unless no SeekHead points into it (Chrome and
 * Firefox recordings have none before Info): when one exists, the header is left as it was.
 */

const EBML = 0x1a45dfa3;
const SEGMENT = 0x18538067;
const SEEK_HEAD = 0x114d9b74;
const INFO = 0x1549a966;
const CLUSTER = 0x1f43b675;
const TIMECODE_SCALE = 0x2ad7b1;
const DURATION = 0x4489;

type Vint = { value: number; length: number; unknown: boolean };

function readVint(buf: Buffer, pos: number, keepMarker: boolean): Vint | null {
  if (pos >= buf.length) return null;
  const first = buf[pos]!;
  let length = 1;
  while (length <= 8 && !(first & (0x80 >> (length - 1)))) length++;
  if (length > 8 || pos + length > buf.length) return null;
  let value = keepMarker ? first : first & (0xff >> length);
  let allOnes = (first & (0xff >> length)) === 0xff >> length;
  for (let i = 1; i < length; i++) {
    const byte = buf[pos + i]!;
    value = value * 256 + byte;
    if (byte !== 0xff) allOnes = false;
  }
  return { value, length, unknown: !keepMarker && allOnes };
}

type Element = { id: number; start: number; sizeAt: number; sizeLength: number; dataAt: number; size: number | null };

function readElement(buf: Buffer, pos: number): Element | null {
  const id = readVint(buf, pos, true);
  if (!id) return null;
  const size = readVint(buf, pos + id.length, false);
  if (!size) return null;
  return {
    id: id.value,
    start: pos,
    sizeAt: pos + id.length,
    sizeLength: size.length,
    dataAt: pos + id.length + size.length,
    size: size.unknown ? null : size.value,
  };
}

/** An 8-byte EBML size: always long enough for the grown Info element. */
function size8(value: number): Buffer {
  const out = Buffer.alloc(8);
  out[0] = 0x01;
  let v = value;
  for (let i = 7; i >= 1; i--) {
    out[i] = v % 256;
    v = Math.floor(v / 256);
  }
  return out;
}

/**
 * Returns the head with the duration written in, or null when the header is not one this function can safely
 * change (then the file is kept as recorded). `head` must contain the whole Info element.
 */
export function setWebmDuration(head: Buffer, durationMs: number): Buffer | null {
  if (!(durationMs > 0) || !Number.isFinite(durationMs)) return null;
  const ebml = readElement(head, 0);
  if (!ebml || ebml.id !== EBML || ebml.size === null) return null;
  const segment = readElement(head, ebml.dataAt + ebml.size);
  if (!segment || segment.id !== SEGMENT) return null;
  let pos = segment.dataAt;
  while (pos < head.length) {
    const el = readElement(head, pos);
    if (!el || el.size === null) return null;
    if (el.id === SEEK_HEAD || el.id === CLUSTER) return null;
    if (el.id !== INFO) {
      pos = el.dataAt + el.size;
      continue;
    }
    const infoEnd = el.dataAt + el.size;
    if (infoEnd > head.length) return null;
    let scale = 1_000_000;
    let duration: Element | null = null;
    for (let p = el.dataAt; p < infoEnd; ) {
      const child = readElement(head, p);
      if (!child || child.size === null || child.dataAt + child.size > infoEnd) return null;
      if (child.id === TIMECODE_SCALE) scale = head.readUIntBE(child.dataAt, Math.min(6, child.size)) || scale;
      if (child.id === DURATION) duration = child;
      p = child.dataAt + child.size;
    }
    const value = (durationMs * 1_000_000) / scale;
    if (duration) {
      const out = Buffer.from(head);
      if (duration.size === 8) out.writeDoubleBE(value, duration.dataAt);
      else if (duration.size === 4) out.writeFloatBE(value, duration.dataAt);
      else return null;
      return out;
    }
    const element = Buffer.alloc(11);
    element[0] = 0x44;
    element[1] = 0x89;
    element[2] = 0x88;
    element.writeDoubleBE(value, 3);
    return Buffer.concat([
      head.subarray(0, el.sizeAt),
      size8(el.size + element.length),
      head.subarray(el.dataAt, infoEnd),
      element,
      head.subarray(infoEnd),
    ]);
  }
  return null;
}

/** Duration written in the header, in milliseconds (null when there is none). For tests and checks. */
export function webmDuration(head: Buffer): number | null {
  const ebml = readElement(head, 0);
  if (!ebml || ebml.size === null) return null;
  const segment = readElement(head, ebml.dataAt + ebml.size);
  if (!segment) return null;
  for (let pos = segment.dataAt; pos < head.length; ) {
    const el = readElement(head, pos);
    if (!el || el.size === null) return null;
    if (el.id === INFO) {
      let scale = 1_000_000;
      let raw: number | null = null;
      for (let p = el.dataAt; p < el.dataAt + el.size; ) {
        const child = readElement(head, p);
        if (!child || child.size === null) return null;
        if (child.id === TIMECODE_SCALE) scale = head.readUIntBE(child.dataAt, Math.min(6, child.size));
        if (child.id === DURATION) raw = child.size === 8 ? head.readDoubleBE(child.dataAt) : head.readFloatBE(child.dataAt);
        p = child.dataAt + child.size;
      }
      return raw === null ? null : (raw * scale) / 1_000_000;
    }
    pos = el.dataAt + el.size;
  }
  return null;
}
