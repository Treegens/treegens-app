// Pulls the words out of an uploaded PDF so documents can be found by what they say, not just by their subject.
// Best effort: scanned pages have no text, and a document that cannot be read simply is not searchable.

import { probePdf } from './pdfprobe.ts';

const MAX_CHARS = 300_000;

// The words of each page, in page order. A page that is only a picture (a scan, a photo) comes back as ''. Reading
// stops at the size limit, so a very long document gives fewer entries than it has pages: the rest are unknown, not
// empty. A file that cannot be read at all, or takes too long, gives no entries.
export async function extractPages(bytes: Uint8Array): Promise<string[]> {
  // Read in a worker with limits on memory, time and how much the file unpacks to (pdfprobe.ts). A file over a limit
  // gives no entries here; the upload refuses it in its own words.
  try {
    const p = await probePdf(bytes, { text: true });
    return p.refused ? [] : p.pages || [];
  } catch {
    return [];
  }
}

/** The pages as one searchable text. */
export const textOf = (pages: string[]): string => pages.map((p) => `${p}\n`).join('').slice(0, MAX_CHARS);

export async function extractText(bytes: Uint8Array): Promise<string> {
  return textOf(await extractPages(bytes));
}
