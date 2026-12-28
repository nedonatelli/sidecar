/**
 * PdfSource.
 *
 * Extracts text from PDF files using `pdf-parse` and emits one
 * `SourceDocument` per chunk. Chunk boundaries follow a sliding-window
 * strategy: 500-token target size, 50-token overlap, split on paragraph
 * boundaries where possible.
 *
 * No VS Code imports — keeps this testable without the extension host.
 */

import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { Source, SourceDocument } from './types.js';

type PdfParseFn = (buf: Buffer) => Promise<{ text: string; numpages: number; info: Record<string, unknown> }>;

/** The slice of pdf-parse 2.x's `PDFParse` class this file uses. */
interface PdfParseClass {
  new (options: { data: Uint8Array }): {
    getText(params?: { pageJoiner?: string }): Promise<{ text: string; total: number }>;
    getInfo(): Promise<{ total: number; info?: Record<string, unknown> }>;
    destroy(): Promise<void>;
  };
}

/**
 * Overridable for unit tests via _setPdfParser — pdfSource.test.ts tests the
 * chunking logic, not pdf-parse. pdfSource.realPdf.test.ts parses a real PDF
 * through the real package, so a broken loader can't hide behind the mock.
 */
let _parserOverride: PdfParseFn | null = null;

/** Inject a mock parser — used exclusively by pdfSource.test.ts. */
export function _setPdfParser(fn: PdfParseFn | null): void {
  _parserOverride = fn;
}

/**
 * pdf.js reads `DOMMatrix` (and checks `ImageData`, `Path2D`) at module load,
 * and gets them from the native `@napi-rs/canvas` package when it can. The
 * packaged extension ships no node_modules, so that package is missing and
 * loading pdf-parse threw `DOMMatrix is not defined` (#668). Text extraction
 * renders nothing, so empty classes are enough. Installed only where the
 * globals are absent; they're absent in every Node host, so tests and the
 * installed extension take the same path.
 */
function installCanvasStubs(): void {
  const g = globalThis as Record<string, unknown>;
  for (const name of ['DOMMatrix', 'ImageData', 'Path2D']) {
    if (g[name] === undefined) g[name] = class {};
  }
}

/**
 * Parse with pdf-parse 2.x, which exports a `PDFParse` class (1.x exported a
 * function; loading it the 1.x way made every parse throw, #668). Required
 * lazily so the bundle is NOT loaded at module import time.
 */
export async function parsePdf(
  buffer: Buffer,
): Promise<{ text: string; numpages: number; info: Record<string, unknown> }> {
  if (_parserOverride) return _parserOverride(buffer);
  installCanvasStubs();
  const { PDFParse } = require('pdf-parse') as { PDFParse: PdfParseClass };
  // pdf.js may detach the buffer it is given: hand it a copy.
  const parser = new PDFParse({ data: new Uint8Array(buffer) });
  try {
    // Empty pageJoiner: no "-- 1 of 2 --" markers in the text.
    const text = await parser.getText({ pageJoiner: '' });
    const info = await parser.getInfo();
    return { text: text.text, numpages: info.total ?? text.total, info: info.info ?? {} };
  } finally {
    await parser.destroy();
  }
}

/** Approximate tokens — 1 token ≈ 4 chars for Latin text. */
function approxTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

const CHUNK_TARGET_TOKENS = 500;
const CHUNK_OVERLAP_TOKENS = 50;

/**
 * Split `text` into overlapping chunks of ~CHUNK_TARGET_TOKENS tokens,
 * preferring paragraph boundaries (double newline) as split points.
 */
export function chunkText(text: string): string[] {
  const targetChars = CHUNK_TARGET_TOKENS * 4;
  const overlapChars = CHUNK_OVERLAP_TOKENS * 4;

  const paragraphs = text.split(/\n\s*\n/).filter((p) => p.trim().length > 0);
  const chunks: string[] = [];
  let current = '';

  for (const para of paragraphs) {
    const candidate = current ? current + '\n\n' + para : para;
    if (approxTokens(candidate) <= CHUNK_TARGET_TOKENS || current === '') {
      current = candidate;
    } else {
      chunks.push(current.trim());
      // Carry overlap: last overlapChars of the previous chunk
      const overlap = current.slice(-overlapChars);
      current = overlap + '\n\n' + para;
    }
  }
  if (current.trim()) chunks.push(current.trim());

  // Fall back to hard splits if a single paragraph exceeds the target
  const result: string[] = [];
  for (const chunk of chunks) {
    if (approxTokens(chunk) <= CHUNK_TARGET_TOKENS * 2) {
      result.push(chunk);
    } else {
      for (let i = 0; i < chunk.length; i += targetChars - overlapChars) {
        result.push(chunk.slice(i, i + targetChars).trim());
      }
    }
  }
  return result.filter((c) => c.length > 0);
}

export class PdfSource implements Source {
  readonly sourceType = 'pdf' as const;

  canHandle(uri: string): boolean {
    return uri.toLowerCase().endsWith('.pdf');
  }

  async *extract(uri: string, signal?: AbortSignal): AsyncGenerator<SourceDocument> {
    const buffer = await fs.readFile(uri);
    if (signal?.aborted) return;

    const parsed = await parsePdf(buffer);
    if (signal?.aborted) return;

    const title = (parsed.info?.['Title'] as string | undefined) || path.basename(uri, '.pdf');
    const chunks = chunkText(parsed.text);

    for (let i = 0; i < chunks.length; i++) {
      if (signal?.aborted) return;
      yield {
        id: `pdf:${uri}:${i}`,
        title,
        content: chunks[i],
        metadata: {
          ...parsed.info,
          numpages: parsed.numpages,
          chunkIndex: i,
          totalChunks: chunks.length,
          filePath: uri,
        },
        sourceType: 'pdf',
        uri,
        chunkIndex: i,
      };
    }
  }
}
