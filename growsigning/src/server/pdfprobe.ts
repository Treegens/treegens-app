// Reads a PDF that someone else supplied (an upload by a sender, a signer, a paper scan, an import, a file dropped on
// /verify) away from the one server thread, with hard limits, before anything else in the server opens it.
//
// Why: a PDF can be small on the wire and huge once its compressed parts are unpacked. A 400 KB file can unpack to
// hundreds of MB, and the PDF libraries (pdf-lib for the pages, pdf.js for the words) would unpack it in full on the
// thread that also answers every other request. So every PDF from outside goes through probePdf first.
//
// The gate is the same parser the main thread uses, not a guess at what it will do. Inside a worker thread:
//
//   1. The file is opened with pdf-lib exactly as the main thread later opens it (PDFDocument.load, the same library
//      and the same parse; every option the server passes changes only what happens after the parse). pdf-lib's own
//      decoders are given a byte cap while it does: a part that unpacks to more than PART_MAX, or parts that add up
//      to more than TOTAL_MAX, stop the reading and the file is refused in plain words. That covers what pdf-lib
//      unpacks while it opens a file (object streams, cross-reference streams), however their /Filter is written: an
//      indirect reference, a name with #-escapes, an array with indirect members, a dictionary of any length.
//      Parsing costs time even when nothing is unpacked: a file can be built of millions of small values (a page
//      list of two million references, a million empty objects) that pdf-lib parses one by one on the thread that
//      opens it. So while it parses, every object and every value it reads is counted. More than OBJECTS_MAX objects
//      or ELEMENTS_MAX values, or longer than LOAD_MS to open the file and walk its pages, stops the parse at once
//      and refuses the file. This is what bounds the main thread's own opening of the file afterwards (inspectPdf,
//      and every later PDFDocument.load of the stored file): it parses the same objects with the same library.
//   2. Then every stream pdf-lib parsed is unpacked with those same capped decoders and counted: page contents,
//      forms, fonts, object streams, object streams inside object streams. Pictures are not counted, since neither
//      library unpacks them when it reads the pages or the words; a part that calls itself a picture but is used as
//      the contents of a page is counted all the same. A page whose contents add up to more than PART_MAX is refused.
//   3. When the server will open part of the file on its own (the part a seal covers, on /verify), that part is
//      opened here the same way too (`cuts`).
//   4. The words are read with pdf.js. Opening the file, or reading any one page, in longer than PAGE_MS is refused: no ordinary page
//      takes more than a fraction of a second, and the same file would later be read again on the main thread (to
//      place fields by their words, to find the foot of each page).
//   5. All of it runs in a worker thread with its own memory limit (WORKER_HEAP_MB) and a time limit (PROBE_MS).
//      Over either, the worker is stopped and its memory goes with it, and the file is refused. A worker that fails
//      in any other way also refuses the file: only a file that was read to the end passes.
//
// Fairness: at most PROBE_PARALLEL readings run at once and QUEUE_MAX wait. One sender (an account, or a connection
// for the routes that need no sign-in) has at most PER_SENDER readings running or waiting, of which one runs at a
// time; more is answered 429. So one sender with slow files cannot keep everyone else's uploads waiting.
//
// After a file has passed, the main thread opens it knowing that no part unpacks to more than PART_MAX and that
// pdf-lib parsed all of it, and walked its pages, in under LOAD_MS here. That is a bound, not nothing: the main thread
// may spend about that long opening such a file, on hardware like the worker's.
import { Worker } from 'node:worker_threads';
import { HttpError } from './util.ts';

export const PART_MAX = 8 * 1024 * 1024;
export const TOTAL_MAX = 64 * 1024 * 1024;
export const PAGE_MS = 1_500;
// Opening a file (parsing every object in it and walking its pages) may take at most LOAD_MS, and the file may hold
// at most OBJECTS_MAX objects and ELEMENTS_MAX values in all (each number, name, reference and so on inside them).
// Unpacking is not the only thing that costs: pdf-lib parses every object of a file on the thread that opens it, and
// a file can be small to unpack and still be built to take seconds to parse, such as a page list of two million
// references or a million empty objects. The main thread opens a file that passed here again, so what this allows is
// what one file can hold the main thread up for. An ordinary document of 500 pages opens in under a tenth of that.
export const LOAD_MS = 1_500;
export const OBJECTS_MAX = 75_000;
export const ELEMENTS_MAX = 500_000;
const PROBE_MS = 30_000;
const WORKER_HEAP_MB = 512;
const PROBE_PARALLEL = 2;
const QUEUE_MAX = 20;
const PER_SENDER = 2;
const TEXT_MAX = 300_000;

export type Probe = {
  /** Why the file is refused, in words for the person who sent it. Null when it passed. */
  refused: string | null;
  /** The words of each page, read until TEXT_MAX characters or the time limit. Null when not read. */
  pages: string[] | null;
};

type Lim = { part: number; total: number; pageMs: number; textMax: number; loadMs: number; objects: number; elements: number; holdMs: number };

// ---- What runs inside the worker. Self-contained: it is sent to the worker as text. --------------------------------

// Its tools come in as `deps`, made by the text around it, so that no bundler rewrites how they are loaded.
async function measureInWorker(input: { bytes: Uint8Array; text: boolean; cuts: number[]; lim: Lim }, deps: { req: any; load: (u: string) => Promise<any>; fileUrl: (p: string) => string }) {
  const { req } = deps;
  const { bytes, lim } = input;
  const big = (what: string) => ({ refused: what, pages: null });
  const MB = (n: number) => Math.round(n / 1048576);
  const tooBig = () => big(`This PDF unpacks to far more than it looks: a part of it is larger than ${MB(lim.part)} MB once unpacked. Save or print it to PDF again, then upload the new file.`);
  const tooMuch = () => big(`This PDF unpacks to more than ${MB(lim.total)} MB of page contents, far more than its size suggests. Save or print it to PDF again, then upload the new file.`);
  const tooSlow = () => big('This PDF takes far too long to open. Save or print it to PDF again, then upload the new file.');
  const tooBuilt = () => big('This PDF is built from far more parts than any document needs. Save or print it to PDF again, then upload the new file.');
  if (lim.holdMs > 0) await new Promise((r) => setTimeout(r, lim.holdMs));

  const lib = req('pdf-lib');
  const { PDFDocument, PDFName, PDFArray, PDFRef, PDFRawStream, decodePDFRawStream } = lib;
  // pdf-lib's own decoders (Flate, LZW, ASCII85, ASCIIHex, RunLength) all grow their output through
  // DecodeStream.ensureBuffer. A cap there is a cap on everything pdf-lib unpacks, wherever it does it, whatever the
  // file says its filters are. Once over, the meter stays over: pdf-lib passes over a part it cannot read and goes
  // on, so the meter, not an error reaching this code, says what happened.
  const DS = req('pdf-lib/cjs/core/streams/DecodeStream').default;
  const meter = { over: '' as '' | 'part' | 'total' | 'slow' | 'built', sum: 0 };
  const STOP = new Error('stopped: unpacks to too much');
  const grow = DS.prototype.ensureBuffer;
  DS.prototype.ensureBuffer = function (requested: number) {
    if (meter.over) throw STOP;
    const had = this.__sgSeen || 0;
    if (requested > had) {
      if (requested > lim.part) {
        meter.over = 'part';
        throw STOP;
      }
      meter.sum += requested - had;
      this.__sgSeen = requested;
      if (meter.sum > lim.total) {
        meter.over = 'total';
        throw STOP;
      }
    }
    return grow.call(this, requested);
  };
  const overAnswer = () => (meter.over === 'part' ? tooBig() : meter.over === 'slow' ? tooSlow() : meter.over === 'built' ? tooBuilt() : tooMuch());

  // What parsing costs, counted while pdf-lib parses: every object it keeps (PDFContext.assign, also for the objects
  // inside object streams) and every value it reads (PDFObjectParser.parseObject, called for each member of an array
  // and each value of a dictionary, however deep). Over a limit, or over LOAD_MS, the parse is stopped there and then,
  // so a file built to take a minute to parse is refused in LOAD_MS, not after the minute.
  const { default: Ctx } = req('pdf-lib/cjs/core/PDFContext');
  const { default: ObjParser } = req('pdf-lib/cjs/core/parser/PDFObjectParser');
  const parse = { on: false, t0: 0, objects: 0, elements: 0 };
  const stop = (why: 'slow' | 'built') => {
    meter.over = why;
    throw STOP;
  };
  const assign = Ctx.prototype.assign;
  Ctx.prototype.assign = function (...a: any[]) {
    if (parse.on) {
      if (meter.over) throw STOP;
      if (++parse.objects > lim.objects) stop('built');
      if ((parse.objects & 255) === 0 && Date.now() - parse.t0 > lim.loadMs) stop('slow');
    }
    return assign.apply(this, a);
  };
  const parseObject = ObjParser.prototype.parseObject;
  ObjParser.prototype.parseObject = function (...a: any[]) {
    if (parse.on) {
      if (meter.over) throw STOP;
      if (++parse.elements > lim.elements) stop('built');
      if ((parse.elements & 4095) === 0 && Date.now() - parse.t0 > lim.loadMs) stop('slow');
    }
    return parseObject.apply(this, a);
  };

  // Opening, as the main thread opens it. The options the server passes elsewhere (ignoreEncryption, updateMetadata)
  // only change what pdf-lib does after it has parsed the whole file, so this parse is the one the server's is.
  const open = async (b: Uint8Array) => {
    const t0 = Date.now();
    let d: any = null;
    // pdf-lib says on the console each object it passes over; a crafted file has thousands of them.
    const say = console.log;
    const warn = console.warn;
    console.log = () => {};
    console.warn = () => {};
    Object.assign(parse, { on: true, t0, objects: 0, elements: 0 });
    try {
      d = await PDFDocument.load(b, { updateMetadata: false, ignoreEncryption: true, throwOnInvalidObject: false });
      // The main thread walks the pages right after opening (inspectPdf in pdf.ts): that is part of opening too.
      try {
        d.getPages();
      } catch {
        // A page tree pdf-lib cannot walk: the main thread cannot either, and refuses the file in its own words.
      }
    } catch {
      d = null; // A file pdf-lib cannot open is refused by the upload itself in its own words, after this.
    } finally {
      parse.on = false;
      console.log = say;
      console.warn = warn;
    }
    return { d, slow: Date.now() - t0 > lim.loadMs };
  };

  for (const cut of input.cuts) {
    if (!(cut > 0 && cut < bytes.length)) continue;
    const o = await open(bytes.subarray(0, cut));
    if (meter.over) return overAnswer();
    if (o.slow) return tooSlow();
  }
  const { d: doc, slow } = await open(bytes);
  if (meter.over) return overAnswer();
  if (slow) return tooSlow();

  if (doc) {
    // Which streams are the contents of a page, whatever they call themselves.
    const pageParts: string[][] = [];
    const contents = new Set<string>();
    try {
      for (const page of doc.getPages()) {
        const c = page.node.get(PDFName.of('Contents'));
        const refs = c instanceof PDFRef ? [c] : c instanceof PDFArray ? c.asArray().filter((x: any) => x instanceof PDFRef) : [];
        const keys = refs.map((r: any) => `${r.objectNumber} ${r.generationNumber}`);
        keys.forEach((k: string) => contents.add(k));
        pageParts.push(keys);
      }
    } catch {
      // A page tree pdf-lib cannot walk: the main thread cannot either, and refuses the file in its own words.
    }
    // Every stream pdf-lib parsed, unpacked again from the start with the same capped decoders. Counted from zero:
    // what opening the file unpacked is in here too.
    meter.sum = 0;
    const sizes = new Map<string, number>();
    const IMAGE = PDFName.of('Image');
    const NOT_PICTURE = new Set([PDFName.of('ObjStm'), PDFName.of('XRef')]);
    let parts = 0;
    let total = 0;
    for (const [ref, obj] of doc.context.enumerateIndirectObjects()) {
      if (!(obj instanceof PDFRawStream)) continue;
      if (++parts > 200_000) return big('This PDF has far more parts than any document needs. Save or print it to PDF again, then upload the new file.');
      const key = `${ref.objectNumber} ${ref.generationNumber}`;
      let picture = false;
      try {
        picture = obj.dict.lookup(PDFName.of('Subtype')) === IMAGE && !NOT_PICTURE.has(obj.dict.lookup(PDFName.of('Type')));
      } catch {
        picture = false;
      }
      if (picture && !contents.has(key)) continue;
      let n: number;
      try {
        n = decodePDFRawStream(obj).decode().length;
      } catch {
        if (meter.over) return overAnswer();
        // A filter pdf-lib does not unpack (a picture codec, a broken one): counted at its size, as pdf-lib keeps it.
        n = obj.contents.length;
      }
      if (meter.over) return overAnswer();
      sizes.set(key, n);
      total += n;
      if (total > lim.total) return tooMuch();
    }
    for (const keys of pageParts) {
      let onPage = 0;
      for (const k of keys) onPage += sizes.get(k) || 0;
      if (onPage > lim.part) return tooBig();
    }
  }

  // The words, page by page. A page that takes far too long to read is refused.
  let pages: string[] | null = null;
  try {
    const pdfjs: any = await deps.load(deps.fileUrl(req.resolve('pdfjs-dist/legacy/build/pdf.mjs')));
    const opened = Date.now();
    const d = await pdfjs.getDocument({ data: new Uint8Array(bytes), verbosity: 0, isEvalSupported: false, disableFontFace: true, useSystemFonts: false }).promise;
    // The main thread opens it with pdf.js too (to place fields by their words, to find the foot of each page).
    if (Date.now() - opened > lim.pageMs) {
      await d.destroy().catch(() => {});
      return tooSlow();
    }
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
  req: process.getBuiltinModule('node:module').createRequire(process.cwd() + '/'),
  load: (u) => import(u),
  fileUrl: (p) => process.getBuiltinModule('node:url').pathToFileURL(p).href,
};
const run = ${measureInWorker.toString()};
run(workerData, deps).then((r) => parentPort.postMessage(r), (e) => parentPort.postMessage({ error: String(e && e.message || e) }));
`;

// ---- The main thread side ------------------------------------------------------------------------------------------

type Waiter = { who: string; go: () => void };
const g = globalThis as any;
const state: { running: number; waiting: Waiter[]; senders: Map<string, { running: number; held: number }> } = (g.__sgprobe2 ??= { running: 0, waiting: [], senders: new Map() });

const BUSY_SENDER = 'Your earlier documents are still being read. Wait until they are done, then send this one again.';
const BUSY_ALL = 'Many documents are being read right now. Please try the upload again in a minute.';

function canRun(who: string) {
  return state.running < PROBE_PARALLEL && (!who || (state.senders.get(who)?.running || 0) < 1);
}
function start(who: string) {
  state.running++;
  if (who) state.senders.get(who)!.running++;
}
function pump() {
  for (let i = 0; i < state.waiting.length && state.running < PROBE_PARALLEL; ) {
    const w = state.waiting[i];
    if (canRun(w.who)) {
      state.waiting.splice(i, 1);
      start(w.who);
      w.go();
    } else i++;
  }
}

async function slot(who: string): Promise<() => void> {
  if (who) {
    const s = state.senders.get(who) || { running: 0, held: 0 };
    if (s.held >= PER_SENDER) throw new HttpError(429, BUSY_SENDER, { code: 'pdf_reading_busy' });
    if (!canRun(who) && state.waiting.length >= QUEUE_MAX) throw new HttpError(503, BUSY_ALL);
    s.held++;
    state.senders.set(who, s);
  } else if (!canRun(who) && state.waiting.length >= QUEUE_MAX) throw new HttpError(503, BUSY_ALL);
  if (canRun(who)) start(who);
  else await new Promise<void>((go) => state.waiting.push({ who, go }));
  return () => {
    state.running--;
    if (who) {
      const s = state.senders.get(who)!;
      s.running--;
      if (--s.held <= 0) state.senders.delete(who);
    }
    pump();
  };
}

/** How many readings run and wait now, for tests. */
export const probeState = () => ({ running: state.running, waiting: state.waiting.length, senders: state.senders.size });

/** The limits, for tests that need to see a file refused without making one of hundreds of MB. `holdMs` makes every
 *  reading wait that long first, so a test can show what happens while readings are slow; it is 0 otherwise. */
export const probeLimits = { part: PART_MAX, total: TOTAL_MAX, pageMs: PAGE_MS, textMax: TEXT_MAX, loadMs: LOAD_MS, objects: OBJECTS_MAX, elements: ELEMENTS_MAX, ms: PROBE_MS, holdMs: 0 };

/** Who is sending, for the fairness limit: the account when there is one, else the connection. */
export const senderKey = (c: { account?: { id?: string } | null; ip?: string } | null | undefined, accountId?: string | null): string =>
  c?.account?.id ? `acct:${c.account.id}` : c?.ip ? `ip:${c.ip}` : accountId ? `acct:${accountId}` : '';

export type ProbeOpts = {
  text: boolean;
  /** Who sent the file (senderKey). Empty only for work the server does on its own, such as a queued text reading. */
  who?: string;
  /** Lengths of the leading parts of the file the server will also open on their own (the part a seal covers). */
  cuts?: number[];
};

/**
 * Checks a PDF from outside and, with `text`, reads its words. Never throws for the file itself: a refusal comes back
 * in `refused`. A worker that runs out of memory or time, or fails in any other way, also gives a refusal. Throws
 * 429 when this sender already has as many readings as one may, and 503 when the queue is full.
 */
export async function probePdf(bytes: Uint8Array, opts: ProbeOpts): Promise<Probe> {
  const done = await slot(opts.who || '');
  try {
    return await new Promise<Probe>((resolve) => {
      const lim: Lim = { part: probeLimits.part, total: probeLimits.total, pageMs: probeLimits.pageMs, textMax: probeLimits.textMax, loadMs: probeLimits.loadMs, objects: probeLimits.objects, elements: probeLimits.elements, holdMs: probeLimits.holdMs };
      const w = new Worker(WORKER_CODE, {
        eval: true,
        workerData: { bytes, text: opts.text, cuts: (opts.cuts || []).filter((n) => Number.isInteger(n)).slice(0, 4), lim },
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
      const refuse = (why: string): Probe => ({ refused: why, pages: null });
      const timer = setTimeout(() => end(refuse('This PDF takes far too long to read. Save or print it to PDF again, then upload the new file.')), probeLimits.ms);
      w.on('message', (m: any) => end(m && !m.error && 'refused' in m ? m : refuse('This PDF could not be read to the end safely. Save or print it to PDF again, then upload the new file.')));
      w.on('error', (e: any) => end(refuse(e?.code === 'ERR_WORKER_OUT_OF_MEMORY' ? 'This PDF needs far more memory to read than any document should. Save or print it to PDF again, then upload the new file.' : 'This PDF could not be read to the end safely. Save or print it to PDF again, then upload the new file.')));
      w.on('exit', () => end(refuse('This PDF could not be read to the end safely. Save or print it to PDF again, then upload the new file.')));
    });
  } finally {
    done();
  }
}

/** probePdf, and a refusal as the 422 the upload answers with. */
export async function assertSafePdf(bytes: Uint8Array, opts: ProbeOpts): Promise<string[] | null> {
  const p = await probePdf(bytes, opts);
  if (p.refused) throw new HttpError(422, p.refused, { code: 'pdf_too_heavy' });
  return p.pages;
}
