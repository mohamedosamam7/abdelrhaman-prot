/**
 * Hover previews for videos that have no separate preview clip.
 *
 * A <video> pointed at the full file decides on its own how far ahead to
 * download, and pausing it or setting preload="none" does not bound that
 * (measured: 4–17 MB for a 4.5 s look at a 17 MB file). So the card never
 * gives the full URL to a video element. Instead this module reads the start
 * of the file itself, with exact byte ranges:
 *
 *   1. The first 64 KB show the MP4's layout. The index (`moov`) holds the
 *      sample tables; files saved with the index at the end (phone and
 *      screen recordings) get one more ranged request for just the index.
 *   2. The sample tables give the exact byte where the segment ends, so only
 *      the segment is requested and the server stops there.
 *   3. The segment is ~4 s, shorter for heavy files (so a preview starts
 *      quickly), never under 2.5 s and never over MAX_PREVIEW_BYTES.
 *   4. Those bytes become a local blob URL. For an index-at-end file the
 *      index is moved to the front and its chunk offsets shifted, so the
 *      truncated copy is a normal "fast start" MP4.
 *
 * The clip plays from memory: looping it or hovering the card again costs no
 * network. Anything this cannot handle (WebM, fragmented MP4, an index too
 * large, a bit rate that would not fit 2.5 s under the cap) answers
 * "unsupported", and the card keeps its poster.
 */

/** Longest preview segment, in seconds. */
export const PREVIEW_SECONDS = 4;
/** A preview shorter than this is not worth showing. */
const MIN_SECONDS = 2.5;
/** Segments aim at this size: heavy files get a shorter loop rather than a slow start. */
const TARGET_BYTES = 3 * 1024 * 1024;
/** Hard ceiling on what one preview may download, headers included. */
export const MAX_PREVIEW_BYTES = 6 * 1024 * 1024;
/** Video read past the loop point, so frames shown before it can be decoded (B-frames). */
const DECODE_LEAD_SECONDS = 0.3;
/** When the sample tables cannot be read: extra average-rate media past the segment. */
const MARGIN_SECONDS = 1.5;
/** Largest index (or other box before the media) that will be read. */
const MAX_INDEX_BYTES = 1024 * 1024;
/** Clips kept in memory for repeat hovers (each at most MAX_PREVIEW_BYTES). */
const CACHE_SIZE = 3;

export interface PreviewClip {
  url: string;
  /** Where the loop restarts, in seconds. */
  loopAt: number;
  /** Bytes held by the blob. */
  bytes: number;
}

const cache = new Map<string, PreviewClip>();
/** Sources that cannot be previewed (or were too slow): not retried this session. */
const refused = new Set<string>();

export const previewRefused = (src: string) => refused.has(src);
export const refusePreview = (src: string) => void refused.add(src);

class Unsupported extends Error {}

/** First bytes read to find the file's layout. */
const PROBE_BYTES = 64 * 1024;

/**
 * Part of a remote file from `base`, fetched with exact byte ranges, so the
 * server stops sending where the clip does: no open-ended request is ever
 * made, and aborting is not relied on to bound the transfer.
 */
class Ranged {
  buf = new Uint8Array(PROBE_BYTES);
  len = 0;
  done = false;
  constructor(
    private src: string,
    private base: number,
    private signal: AbortSignal,
    /** performance.now() by which the clip must be in hand. */
    private deadline = Infinity,
  ) {}

  /** Called with the bytes held so far while a range arrives. */
  onBytes?: (held: number) => void;

  /** Holds at least `n` bytes (fetching max(n, len + slack)), unless the file ends first. */
  async ensure(n: number, slack = 0) {
    if (this.len >= n || this.done) return this.len >= n;
    const want = Math.max(n, this.len + slack);
    const start = this.base + this.len;
    const res = await fetch(this.src, { headers: { Range: `bytes=${start}-${this.base + want - 1}` }, signal: this.signal });
    if (res.status === 416) {
      this.done = true;
      return false;
    }
    if (res.status !== 206) {
      // A server that ignores ranges would send the whole file: stop at once.
      res.body?.cancel().catch(() => {});
      throw new Unsupported(`status ${res.status}`);
    }
    // Read as it arrives; if the link is clearly too slow to finish before
    // the deadline, give up now instead of spending bytes on a clip that
    // would be dropped anyway.
    const size = want - this.len;
    if (this.len + size > this.buf.length) {
      const next = new Uint8Array(this.len + size);
      next.set(this.buf.subarray(0, this.len));
      this.buf = next;
    }
    const reader = res.body!.getReader();
    const t0 = performance.now();
    let got = 0;
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      const take = Math.min(value.length, size - got);
      this.buf.set(value.subarray(0, take), this.len + got);
      got += take;
      this.onBytes?.(this.len + got);
      if (got >= size) break;
      const now = performance.now();
      if (now - t0 > 300 && now + ((now - t0) / got) * (size - got) > this.deadline) {
        reader.cancel().catch(() => {});
        throw new Unsupported("too slow");
      }
    }
    reader.cancel().catch(() => {});
    if (got < size) this.done = true;
    this.len += got;
    return this.len >= n;
  }
}

interface Box {
  type: string;
  /** Total size including the header; Infinity for "to the end of the file". */
  size: number;
  header: number;
}

function box(b: Uint8Array, off: number): Box {
  const v = new DataView(b.buffer, b.byteOffset + off);
  let size = v.getUint32(0);
  const type = String.fromCharCode(b[off + 4], b[off + 5], b[off + 6], b[off + 7]);
  let header = 8;
  if (size === 1) {
    size = Number(v.getBigUint64(8));
    header = 16;
  } else if (size === 0) size = Infinity;
  if (size < header) throw new Unsupported("bad box");
  return { type, size, header };
}

/** Child boxes of a container box held in `b` at [start, end). */
function* children(b: Uint8Array, start: number, end: number) {
  let off = start;
  while (off + 8 <= end) {
    const bx = box(b, off);
    if (!Number.isFinite(bx.size) || off + bx.size > end) return;
    yield { ...bx, off };
    off += bx.size;
  }
}

const find = (b: Uint8Array, start: number, end: number, type: string) => {
  for (const c of children(b, start, end)) if (c.type === type) return c;
  return null;
};

/** Running time from the movie header, in seconds (0 if unreadable). */
function movieSeconds(moov: Uint8Array) {
  const mvhd = find(moov, 8, moov.length, "mvhd");
  if (!mvhd) return 0;
  const v = new DataView(moov.buffer, moov.byteOffset + mvhd.off + mvhd.header);
  const version = v.getUint8(0);
  const scale = version === 1 ? v.getUint32(20) : v.getUint32(12);
  const units = version === 1 ? Number(v.getBigUint64(24)) : v.getUint32(16);
  return scale ? units / scale : 0;
}

/** Shifts every chunk offset (stco/co64) in the index by `delta`, in place. */
function shiftChunkOffsets(moov: Uint8Array, delta: number) {
  const walk = (start: number, end: number) => {
    for (const c of children(moov, start, end)) {
      const body = c.off + c.header;
      if (c.type === "trak" || c.type === "mdia" || c.type === "minf" || c.type === "stbl") walk(body, c.off + c.size);
      else if (c.type === "stco" || c.type === "co64") {
        const v = new DataView(moov.buffer, moov.byteOffset + body);
        const count = v.getUint32(4);
        for (let i = 0; i < count; i++) {
          if (c.type === "stco") {
            const o = v.getUint32(8 + i * 4) + delta;
            if (o > 0xffffffff) throw new Unsupported("offset overflow");
            v.setUint32(8 + i * 4, o);
          } else v.setBigUint64(8 + i * 8, v.getBigUint64(8 + i * 8) + BigInt(delta));
        }
      }
    }
  };
  walk(8, moov.length);
}

/** Reads the top-level boxes from `stream` until `stop` returns true for one. */
/**
 * File offset where every track's samples up to `seconds` (video: plus the
 * decode lead) have ended, from the index's sample tables. 0 if unreadable.
 *
 * With `trim`, the tables are also cut to those samples, in place, so the
 * clip is a genuinely short MP4: a browser that decodes ahead (Firefox) then
 * meets a normal end of stream instead of samples beyond the file.
 */
function segmentEnd(moov: Uint8Array, seconds: number, trim = false) {
  let end = 0;
  for (const trak of children(moov, 8, moov.length)) {
    if (trak.type !== "trak") continue;
    const mdia = find(moov, trak.off + trak.header, trak.off + trak.size, "mdia");
    if (!mdia) return 0;
    const mEnd = mdia.off + mdia.size;
    const mdhd = find(moov, mdia.off + mdia.header, mEnd, "mdhd");
    const hdlr = find(moov, mdia.off + mdia.header, mEnd, "hdlr");
    const minf = find(moov, mdia.off + mdia.header, mEnd, "minf");
    const stbl = minf && find(moov, minf.off + minf.header, minf.off + minf.size, "stbl");
    if (!mdhd || !hdlr || !stbl) return 0;
    const at = (b: { off: number; header: number }) => new DataView(moov.buffer, moov.byteOffset + b.off + b.header);
    const md = at(mdhd);
    const scale = md.getUint8(0) === 1 ? md.getUint32(20) : md.getUint32(12);
    const h = hdlr.off + hdlr.header + 8;
    const handler = String.fromCharCode(moov[h], moov[h + 1], moov[h + 2], moov[h + 3]);
    if (handler !== "vide" && handler !== "soun") continue;
    const s0 = stbl.off + stbl.header;
    const sEnd = stbl.off + stbl.size;
    const stts = find(moov, s0, sEnd, "stts");
    const stsc = find(moov, s0, sEnd, "stsc");
    const stsz = find(moov, s0, sEnd, "stsz");
    const stco = find(moov, s0, sEnd, "stco") ?? find(moov, s0, sEnd, "co64");
    if (!scale || !stts || !stsc || !stsz || !stco) return 0;

    // How many samples decode before the limit.
    const limit = (seconds + (handler === "vide" ? DECODE_LEAD_SECONDS : 0)) * scale;
    const tt = at(stts);
    let count = 0;
    let time = 0;
    for (let i = 0, n = tt.getUint32(4); i < n && time < limit; i++) {
      const runs = tt.getUint32(8 + i * 8);
      const delta = tt.getUint32(12 + i * 8);
      const take = delta ? Math.min(runs, Math.ceil((limit - time) / delta)) : runs;
      count += take;
      time += take * delta;
    }
    if (!count) continue;
    const last = count - 1;

    // The chunk holding that last sample (stsc), then where it ends in the file (stsz).
    const sc = at(stsc);
    const sz = at(stsz);
    const co = at(stco);
    const fixed = sz.getUint32(4);
    const size = (i: number) => (fixed ? fixed : sz.getUint32(12 + i * 4));
    const chunkOffset = (c: number) => (stco.type === "co64" ? Number(co.getBigUint64(8 + c * 8)) : co.getUint32(8 + c * 4));
    const entries = sc.getUint32(4);
    let sample = 0;
    for (let e = 0; e < entries; e++) {
      const first = sc.getUint32(8 + e * 12) - 1;
      const perChunk = sc.getUint32(12 + e * 12);
      const chunks = e + 1 < entries ? sc.getUint32(20 + e * 12) - 1 - first : Infinity;
      if (perChunk && last < sample + chunks * perChunk) {
        // Keep that sample's whole chunk, so the trimmed index stays consistent
        // (chunk table, sample counts and bytes all end at the same place).
        const chunk = first + Math.floor((last - sample) / perChunk);
        const chunkFirst = sample + (chunk - first) * perChunk;
        const keep = Math.min(chunkFirst + perChunk, sz.getUint32(8));
        let off = chunkOffset(chunk);
        for (let i = chunkFirst; i < keep; i++) off += size(i);
        end = Math.max(end, off);
        if (trim) trimTables(moov, s0, sEnd, keep, chunk + 1);
        break;
      }
      sample += chunks * perChunk;
    }
  }
  return end;
}

/** Cuts one track's sample tables to its first `samples` samples in `chunks` chunks. */
function trimTables(moov: Uint8Array, start: number, end: number, samples: number, chunks: number) {
  const view = (type: string) => {
    const b = find(moov, start, end, type);
    return b ? new DataView(moov.buffer, moov.byteOffset + b.off + b.header) : null;
  };
  // Run-length tables (stts: durations, ctts: composition offsets): shorten the last run used.
  for (const type of ["stts", "ctts"]) {
    const v = view(type);
    if (!v) continue;
    let total = 0;
    for (let i = 0, n = v.getUint32(4); i < n; i++) {
      const run = v.getUint32(8 + i * 8);
      if (total + run >= samples) {
        v.setUint32(8 + i * 8, samples - total);
        v.setUint32(4, i + 1);
        break;
      }
      total += run;
    }
  }
  view("stsz")?.setUint32(8, samples);
  (view("stco") ?? view("co64"))?.setUint32(4, chunks);
  const sc = view("stsc");
  if (sc) {
    let n = sc.getUint32(4);
    while (n > 1 && sc.getUint32(8 + (n - 1) * 12) > chunks) n--;
    sc.setUint32(4, n);
  }
  const ss = view("stss");
  if (ss) {
    let n = 0;
    const all = ss.getUint32(4);
    while (n < all && ss.getUint32(8 + n * 4) <= samples) n++;
    ss.setUint32(4, Math.max(1, n));
  }
}

async function walkTop(stream: Ranged, stop: (b: Box, off: number) => boolean) {
  let off = 0;
  for (;;) {
    if (!(await stream.ensure(off + 16, PROBE_BYTES)) && stream.len < off + 8) throw new Unsupported("eof");
    const b = box(stream.buf, off);
    if (stop(b, off)) return { ...b, off };
    if (b.type === "moof" || !Number.isFinite(b.size)) throw new Unsupported(b.type);
    if (b.size > MAX_INDEX_BYTES) throw new Unsupported(`large ${b.type}`);
    off += b.size;
  }
}

async function build(
  src: string,
  durationHint: number | undefined,
  signal: AbortSignal,
  deadline: number,
  onProgress?: (fraction: number) => void,
): Promise<PreviewClip> {
  const head = new Ranged(src, 0, signal, deadline);
  await head.ensure(16, PROBE_BYTES);
  if (head.len < 16 || box(head.buf, 0).type !== "ftyp") throw new Unsupported("not mp4");

  // Stop at the media box; an index that came before it is already held.
  const mdat = await walkTop(head, (b) => b.type === "mdat");
  if (!Number.isFinite(mdat.size)) throw new Unsupported("open mdat");
  let moov: Uint8Array | null = null;
  let moovAt = 0;
  for (const c of children(head.buf, 0, mdat.off))
    if (c.type === "moov") {
      moov = head.buf.slice(c.off, c.off + c.size);
      moovAt = c.off;
    }
  const moovFirst = moov !== null;

  if (!moov) {
    // Index after the media: ranged requests for the tail, stopped at the end of the index.
    const tail = new Ranged(src, mdat.off + mdat.size, signal);
    const at = await walkTop(tail, (b) => b.type === "moov");
    if (at.size > MAX_INDEX_BYTES) throw new Unsupported("large moov");
    if (!(await tail.ensure(at.off + at.size))) throw new Unsupported("short moov");
    moov = tail.buf.slice(at.off, at.off + at.size);
  }
  const index: Uint8Array = moov;

  const total = movieSeconds(index) || durationHint || 0;
  if (!total) throw new Unsupported("no duration");
  const dataStart = mdat.off + mdat.header;
  const rate = (mdat.size - mdat.header) / total;
  const extra = moovFirst ? 0 : index.length;

  // Heavy files get a shorter loop (down to MIN_SECONDS) so the preview starts quickly.
  let seconds = Math.min(PREVIEW_SECONDS, total, Math.max(MIN_SECONDS, TARGET_BYTES / rate));
  const cut = (s: number) => segmentEnd(index, s) || Math.ceil(dataStart + rate * (s + MARGIN_SECONDS));
  let want = cut(seconds);
  if (want + extra > MAX_PREVIEW_BYTES) {
    seconds = Math.min(seconds, MIN_SECONDS, total);
    want = cut(seconds);
    if (want + extra > MAX_PREVIEW_BYTES) throw new Unsupported("bit rate too high");
  }
  want = Math.min(want, mdat.off + mdat.size);
  segmentEnd(index, seconds, true);
  if (onProgress) head.onBytes = (held) => onProgress(Math.min(1, held / want));
  await head.ensure(want);
  const media = head.buf.subarray(0, Math.min(want, head.len));
  // The media box now ends where the clip does. Left at the full file's size,
  // Firefox waits for the missing bytes and the preview stalls.
  const kept = media.length - mdat.off;
  const mv = new DataView(media.buffer, media.byteOffset + mdat.off);
  if (mdat.header === 16) mv.setBigUint64(8, BigInt(kept));
  else mv.setUint32(0, kept);

  let parts: Uint8Array[];
  if (moovFirst) {
    media.set(index, moovAt); // the trimmed index, in place of the full one
    parts = [media];
  }
  else {
    // Move the index in front of the media; every sample now sits index.length later.
    shiftChunkOffsets(index, index.length);
    parts = [media.subarray(0, mdat.off), index, media.subarray(mdat.off)];
  }
  const blob = new Blob(parts as BlobPart[], { type: "video/mp4" });
  return { url: URL.createObjectURL(blob), loopAt: Math.max(1, seconds - 0.15), bytes: blob.size };
}

/**
 * A short in-memory clip of `src` for a hover preview. Rejects with
 * "unsupported" (and remembers it) when the file cannot be previewed within
 * the budget, or clearly cannot arrive by `deadline` (performance.now()); rejects with the abort reason when `signal` aborts.
 */
export async function loadPreviewClip(
  src: string,
  durationHint: number | undefined,
  signal: AbortSignal,
  deadline = Infinity,
  /** Share of the segment downloaded so far (0–1), for a loading indicator. */
  onProgress?: (fraction: number) => void,
): Promise<PreviewClip> {
  const hit = cache.get(src);
  if (hit) {
    cache.delete(src);
    cache.set(src, hit);
    return hit;
  }
  if (refused.has(src)) throw new Error("unsupported");
  let clip: PreviewClip;
  try {
    clip = await build(src, durationHint, signal, deadline, onProgress);
  } catch (e) {
    if (e instanceof Unsupported || e instanceof RangeError) {
      refused.add(src);
      throw new Error("unsupported");
    }
    throw e;
  }
  if (signal.aborted) {
    URL.revokeObjectURL(clip.url);
    throw signal.reason ?? new Error("aborted");
  }
  cache.set(src, clip);
  while (cache.size > CACHE_SIZE) {
    const [oldest, old] = cache.entries().next().value as [string, PreviewClip];
    cache.delete(oldest);
    URL.revokeObjectURL(old.url);
  }
  return clip;
}
