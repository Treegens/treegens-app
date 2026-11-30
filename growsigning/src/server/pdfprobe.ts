// Reads a PDF that someone else supplied (an upload by a sender, a signer, a paper scan, an import) away from the one
// server thread, with hard limits, before anything else in the server opens it.
//
// Why: a PDF can be small on the wire and huge once its compressed parts are unpacked. A 400 KB file can unpack to
// hundreds of MB, and the PDF libraries (pdf-lib for the pages, pdf.js for the words) would unpack it in full on the
// thread that also answers every other request. So every PDF from outside goes through probePdf first:
//
//   1. Every compressed part that the libraries unpack (page contents, forms, fonts, object streams) is unpacked here
//      with a cap and only counted. A part above PART_MAX, a page whose contents add up to more than PART_MAX, or a
//      file whose parts add up to more than TOTAL_MAX is refused in plain words. Pictures are not counted: neither
//      library unpacks them when it reads the pages or the words. A part that calls itself a picture but is used as
//      the contents of a page is counted all the same.
//   2. The words are read with pdf.js. A page that takes longer than PAGE_MS to read is refused: no ordinary page
//      takes more than a fraction of a second, and the same file would later be read again on the main thread (to
//      place fields by their words, to find the foot of each page).
//   3. All of it runs in a worker thread with its own memory limit (WORKER_HEAP_MB) and a time limit (PROBE_MS).
//      Over either, the worker is stopped and its memory goes with it. At most PROBE_PARALLEL run at once.
//
// After a file has passed, the main thread opens it knowing that no part unpacks to more than PART_MAX.
import { Worker } from 'node:worker_threads';
import { HttpError } from './util.ts';

export const PART_MAX = 8 * 1024 * 1024;
export const TOTAL_MAX = 64 * 1024 * 1024;
export const PAGE_MS = 4_000;
const PROBE_MS = 30_000;
const WORKER_HEAP_MB = 512;
const PROBE_PARALLEL = 2;
const QUEUE_MAX = 20;
const TEXT_MAX = 300_000;

export type Probe = {
  /** Why the file is refused, in words for the person who sent it. Null when it passed. */
  refused: string | null;
  /** The words of each page, read until TEXT_MAX characters or the time limit. Null when not read. */
  pages: string[] | null;
};

// ---- What runs inside the worker. Self-contained: it is sent to the worker as text. --------------------------------

// Its tools come in as `deps`, made by the text around it, so that no bundler rewrites how they are loaded.
async function measureInWorker(input: { bytes: Uint8Array; text: boolean; lim: { part: number; total: number; pageMs: number; textMax: number } }, deps: { zlib: any; req: any; load: (u: string) => Promise<any>; fileUrl: (p: string) => string }) {
  const { zlib, req } = deps;
  const { bytes, lim } = input;
  const OVER = { over: true };
  const s = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('latin1');
  const big = (what: string) => ({ refused: what, pages: null });
  const tooBig = big(`This PDF unpacks to far more than it looks: a part of it is larger than ${Math.round(lim.part / 1048576)} MB once unpacked. Save or print it to PDF again, then upload the new file.`);

  const inflate = (buf: Buffer, cap: number): Promise<Buffer> =>
    new Promise((resolve, reject) => {
      const z = zlib.createInflate({ finishFlush: zlib.constants.Z_SYNC_FLUSH });
      const out: Buffer[] = [];
      let n = 0;
      let done = false;
      z.on('data', (d: Buffer) => {
        if (done) return;
        n += d.length;
        if (n > cap) {
          done = true;
          z.destroy();
          reject(OVER);
          return;
        }
        out.push(d);
      });
      // A damaged stream is read by the libraries up to the damage, and so it is counted up to there.
      z.on('error', () => { if (!done) { done = true; resolve(Buffer.concat(out)); } });
      z.on('end', () => { if (!done) { done = true; resolve(Buffer.concat(out)); } });
      z.end(buf);
    });
  const lzw = (buf: Buffer, cap: number, early: number): Buffer => {
    const out = Buffer.alloc(Math.min(cap, Math.max(1024, buf.length * 4)));
    let o = out, len = 0;
    const put = (b: Buffer | number[]) => {
      if (len + b.length > cap) throw OVER;
      if (len + b.length > o.length) {
        const g = Buffer.alloc(Math.min(cap, Math.max(o.length * 2, len + b.length)));
        o.copy(g, 0, 0, len);
        o = g;
      }
      for (let i = 0; i < b.length; i++) o[len++] = b[i];
    };
    let dict: number[][] = [];
    const reset = () => { dict = []; for (let i = 0; i < 256; i++) dict.push([i]); dict.push([], []); };
    reset();
    let bits = 9, acc = 0, nacc = 0, prev: number[] | null = null;
    for (let i = 0; i < buf.length; i++) {
      acc = (acc << 8) | buf[i];
      nacc += 8;
      while (nacc >= bits) {
        const code = (acc >> (nacc - bits)) & ((1 << bits) - 1);
        nacc -= bits;
        acc &= (1 << nacc) - 1;
        if (code === 256) { reset(); bits = 9; prev = null; continue; }
        if (code === 257) return o.subarray(0, len);
        let entry: number[];
        if (code < dict.length && dict[code].length) entry = dict[code];
        else if (prev) entry = [...prev, prev[0]];
        else return o.subarray(0, len);
        put(entry);
        if (prev && dict.length < 4096) dict.push([...prev, entry[0]]);
        prev = entry;
        const n = dict.length + early;
        bits = n >= 2048 ? 12 : n >= 1024 ? 11 : n >= 512 ? 10 : 9;
      }
    }
    return o.subarray(0, len);
  };
  const runLength = (buf: Buffer, cap: number): Buffer => {
    const out: Buffer[] = [];
    let n = 0;
    for (let i = 0; i < buf.length;) {
      const c = buf[i++];
      if (c === 128) break;
      const b = c < 128 ? buf.subarray(i, i + c + 1) : Buffer.alloc(257 - c, buf[i] ?? 0);
      i += c < 128 ? c + 1 : 1;
      n += b.length;
      if (n > cap) throw OVER;
      out.push(b);
    }
    return Buffer.concat(out);
  };
  const hex = (buf: Buffer) => Buffer.from(buf.toString('latin1').replace(/>[\s\S]*$/, '').replace(/[^0-9a-fA-F]/g, ''), 'hex');
  const a85 = (buf: Buffer, cap: number): Buffer => {
    const t = buf.toString('latin1').replace(/~>[\s\S]*$/, '').replace(/^<~/, '').replace(/\s+/g, '');
    const out: number[] = [];
    let grp: number[] = [];
    const flush = (k: number) => {
      while (grp.length < 5) grp.push(84);
      let v = 0;
      for (const d of grp) v = v * 85 + d;
      for (let j = 3; j >= 4 - k; j--) out.push((v >>> (j * 8)) & 255);
      grp = [];
    };
    for (const ch of t) {
      if (ch === 'z' && !grp.length) out.push(0, 0, 0, 0);
      else { const d = ch.charCodeAt(0) - 33; if (d < 0 || d > 84) continue; grp.push(d); if (grp.length === 5) flush(4); }
      if (out.length > cap) throw OVER;
    }
    if (grp.length > 1) flush(grp.length - 1);
    return Buffer.from(out);
  };
  const IMAGE_CODECS = /^(DCTDecode|DCT|JPXDecode|JBIG2Decode|CCITTFaxDecode|CCF|Crypt)$/;
  const unpack = async (raw: Buffer, filters: string[], parms: string, cap: number): Promise<number> => {
    let buf = raw;
    for (const f of filters) {
      if (f === 'FlateDecode' || f === 'Fl') buf = await inflate(buf, cap);
      else if (f === 'LZWDecode' || f === 'LZW') buf = lzw(buf, cap, /\/EarlyChange\s+0/.test(parms) ? 0 : 1);
      else if (f === 'RunLengthDecode' || f === 'RL') buf = runLength(buf, cap);
      else if (f === 'ASCIIHexDecode' || f === 'AHx') buf = hex(buf);
      else if (f === 'ASCII85Decode' || f === 'A85') buf = a85(buf, cap);
      // A picture codec on a part that is read as words or objects: never made by a real program. Counted at its
      // size, since it is not unpacked any further here.
      else if (IMAGE_CODECS.test(f)) break;
      else break;
      if (buf.length > cap) throw OVER;
    }
    return buf.length;
  };

  // Lengths given as a reference to another object ("/Length 12 0 R"), read from "12 0 obj 3456 endobj".
  const lengths = new Map<string, number>();
  for (const m of s.matchAll(/(\d+)\s+(\d+)\s+obj\s*(\d+)\s*endobj/g)) lengths.set(`${m[1]} ${m[2]}`, Number(m[3]));
  type Part = { num: number | null; start: number; end: number; filters: string[]; parms: string };
  const pictures = new Map<number, Part>();
  const sizes = new Map<number, number>();
  let total = 0;
  const re = /stream(?:\r\n|\n|\r)/g;
  let parts = 0;
  for (let m = re.exec(s); m; m = re.exec(s)) {
    if (m.index >= 3 && s.slice(m.index - 3, m.index) === 'end') continue;
    if (++parts > 200_000) return big('This PDF has far more parts than any document needs. Save or print it to PDF again, then upload the new file.');
    const start = m.index + m[0].length;
    const win = s.slice(Math.max(0, m.index - 20_000), m.index);
    let head: RegExpExecArray | null = null;
    for (const h of win.matchAll(/(\d+)\s+(\d+)\s+obj\b/g)) head = h as any;
    const num = head ? Number(head[1]) : null;
    const dict = head ? win.slice(head.index! + head[0].length) : win.slice(-2000);
    const lm = /\/Length\s+(\d+)(?:\s+(\d+)\s+R)?/.exec(dict);
    let len = lm ? (lm[2] != null ? lengths.get(`${lm[1]} ${lm[2]}`) ?? -1 : Number(lm[1])) : -1;
    let end: number;
    const after = len >= 0 ? s.slice(start + len, start + len + 40).replace(/^\s+/, '') : '';
    if (len >= 0 && start + len <= s.length && after.startsWith('endstream')) end = start + len;
    else {
      end = s.indexOf('endstream', start);
      if (end < 0) end = s.length;
    }
    re.lastIndex = Math.max(end, start);
    const fm = /\/Filter\s*(\[[^\]]*\]|\/[A-Za-z0-9]+)/.exec(dict);
    const filters = fm ? (fm[1].match(/\/[A-Za-z0-9]+/g) || []).map((x) => x.slice(1)) : [];
    const part: Part = { num, start, end, filters, parms: dict };
    const picture = /\/Subtype\s*\/Image\b/.test(dict) && !/\/Type\s*\/(ObjStm|XRef)\b/.test(dict);
    if (picture) {
      if (num != null) pictures.set(num, part);
      continue;
    }
    try {
      const n = await unpack(Buffer.from(bytes.buffer, bytes.byteOffset + start, end - start), filters, dict, lim.part);
      if (num != null) sizes.set(num, (sizes.get(num) || 0) + n);
      total += n;
    } catch (e) {
      if (e === OVER) return tooBig;
      throw e;
    }
    if (total > lim.total) return big(`This PDF unpacks to more than ${Math.round(lim.total / 1048576)} MB of page contents, far more than its size suggests. Save or print it to PDF again, then upload the new file.`);
  }

  // The contents of each page, whatever they call themselves, and how much they add up to.
  let doc: any = null;
  try {
    const { PDFDocument, PDFName, PDFArray, PDFRef } = req('pdf-lib');
    doc = await PDFDocument.load(bytes, { updateMetadata: false, ignoreEncryption: true, throwOnInvalidObject: false });
    for (const page of doc.getPages()) {
      const c = page.node.get(PDFName.of('Contents'));
      const refs = c instanceof PDFRef ? [c] : c instanceof PDFArray ? c.asArray().filter((x: any) => x instanceof PDFRef) : [];
      let onPage = 0;
      for (const r of refs) {
        const num = r.objectNumber;
        if (!sizes.has(num) && pictures.has(num)) {
          const p = pictures.get(num)!;
          pictures.delete(num);
          try {
            const n = await unpack(Buffer.from(bytes.buffer, bytes.byteOffset + p.start, p.end - p.start), p.filters, p.parms, lim.part);
            sizes.set(num, n);
            total += n;
          } catch (e) {
            if (e === OVER) return tooBig;
            throw e;
          }
        }
        onPage += sizes.get(num) || 0;
      }
      if (onPage > lim.part) return tooBig;
      if (total > lim.total) return big(`This PDF unpacks to more than ${Math.round(lim.total / 1048576)} MB of page contents, far more than its size suggests. Save or print it to PDF again, then upload the new file.`);
    }
  } catch {
    // A file pdf-lib cannot open is refused by the upload itself in its own words, after this.
  }
  doc = null;

  // The words, page by page. A page that takes far too long to read is refused.
  let pages: string[] | null = null;
  try {
    const pdfjs: any = await deps.load(deps.fileUrl(req.resolve('pdfjs-dist/legacy/build/pdf.mjs')));
    const d = await pdfjs.getDocument({ data: new Uint8Array(bytes), verbosity: 0, isEvalSupported: false, disableFontFace: true, useSystemFonts: false }).promise;
    pages = [];
    let chars = 0;
    try {
      const began = Date.now();
      // A long document that is slow only because it is long is read as far as 20 seconds go; the rest of its words
      // are unknown, as for one longer than TEXT_MAX.
      for (let i = 1; i <= d.numPages && Date.now() - began < 20_000; i++) {
        const t0 = Date.now();
        let words = '';
        try {
          const content = await (await d.getPage(i)).getTextContent();
          words = content.items.map((x: any) => x.str || '').join(' ').replace(/[ \t]+/g, ' ');
        } catch {
          words = '';
        }
        if (Date.now() - t0 > lim.pageMs) return big(`Page ${i} of this PDF takes far too long to read. Save or print it to PDF again, then upload the new file.`);
        if (input.text && chars < lim.textMax) {
          pages.push(words.slice(0, lim.textMax - chars));
          chars += pages[pages.length - 1].length + 1;
        }
      }
    } finally {
      await d.destroy().catch(() => {});
    }
  } catch {
    pages = null;
  }
  return { refused: null, pages: input.text ? pages : null };
}

const WORKER_CODE = `
const { parentPort, workerData } = process.getBuiltinModule('node:worker_threads');
const deps = {
  zlib: process.getBuiltinModule('node:zlib'),
  req: process.getBuiltinModule('node:module').createRequire(process.cwd() + '/'),
  load: (u) => import(u),
  fileUrl: (p) => process.getBuiltinModule('node:url').pathToFileURL(p).href,
};
const run = ${measureInWorker.toString()};
run(workerData, deps).then((r) => parentPort.postMessage(r), (e) => parentPort.postMessage({ error: String(e && e.message || e) }));
`;

// ---- The main thread side ------------------------------------------------------------------------------------------

const g = globalThis as any;
const state: { running: number; waiting: (() => void)[] } = (g.__sgprobe ??= { running: 0, waiting: [] });

async function slot(): Promise<() => void> {
  if (state.running >= PROBE_PARALLEL) {
    if (state.waiting.length >= QUEUE_MAX) throw new HttpError(503, 'Many documents are being read right now. Please try the upload again in a minute.');
    await new Promise<void>((resolve) => state.waiting.push(resolve));
  }
  state.running++;
  return () => {
    state.running--;
    state.waiting.shift()?.();
  };
}

/** The limits, for tests that need to see a file refused without making one of hundreds of MB. */
export const probeLimits = { part: PART_MAX, total: TOTAL_MAX, pageMs: PAGE_MS, textMax: TEXT_MAX, ms: PROBE_MS };

/**
 * Checks a PDF from outside and, with `text`, reads its words. Never throws for the file itself: a refusal comes back
 * in `refused`. A worker that runs out of memory or time also gives a refusal, since an ordinary document needs
 * neither that much memory nor that much time.
 */
export async function probePdf(bytes: Uint8Array, opts: { text: boolean }): Promise<Probe> {
  const done = await slot();
  try {
    return await new Promise<Probe>((resolve) => {
      const w = new Worker(WORKER_CODE, {
        eval: true,
        workerData: { bytes, text: opts.text, lim: { part: probeLimits.part, total: probeLimits.total, pageMs: probeLimits.pageMs, textMax: probeLimits.textMax } },
        resourceLimits: { maxOldGenerationSizeMb: WORKER_HEAP_MB, maxYoungGenerationSizeMb: 64 },
      });
      let settled = false;
      const end = (p: Probe) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        w.terminate().catch(() => {});
        resolve(p);
      };
      const slow: Probe = { refused: 'This PDF takes far too long to read. Save or print it to PDF again, then upload the new file.', pages: null };
      const timer = setTimeout(() => end(slow), probeLimits.ms);
      w.on('message', (m: any) => end(m?.error ? { refused: null, pages: null } : m));
      w.on('error', (e: any) => end(e?.code === 'ERR_WORKER_OUT_OF_MEMORY' ? { refused: 'This PDF needs far more memory to read than any document should. Save or print it to PDF again, then upload the new file.', pages: null } : { refused: null, pages: null }));
      w.on('exit', () => end({ refused: null, pages: null }));
    });
  } finally {
    done();
  }
}

/** probePdf, and a refusal as the 422 the upload answers with. */
export async function assertSafePdf(bytes: Uint8Array, opts: { text: boolean }): Promise<string[] | null> {
  const p = await probePdf(bytes, opts);
  if (p.refused) throw new HttpError(422, p.refused, { code: 'pdf_too_heavy' });
  return p.pages;
}
