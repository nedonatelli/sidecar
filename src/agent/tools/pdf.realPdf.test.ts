import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

// Model-free smoke test for #668: the real read_pdf and index_pdf executors,
// the real PdfSource, the real pdf-parse, on a real PDF. Nothing is mocked but
// the workspace root. pdf.test.ts and pdfSource.test.ts mock the parser, which
// is how a pdf-parse major bump broke every PDF read without a failing test.
//
// Fixture: src/sources/__fixtures__/two-pages.pdf, two pages of Helvetica text,
// Info /Title "SideCar fixture".

let root = '';
vi.mock('./shared.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./shared.js')>();
  return { ...actual, getRoot: () => root };
});

import { pdfTools } from './pdf.js';
const executor = (name: string) => pdfTools.find((t) => t.definition.name === name)!.executor;

const FIXTURE = path.join(__dirname, '..', '..', 'sources', '__fixtures__', 'two-pages.pdf');

beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'sidecar-pdf-'));
  fs.copyFileSync(FIXTURE, path.join(root, 'two-pages.pdf'));
  // Not a PDF inside: the parser must fail, and the tool must say so as an error.
  fs.writeFileSync(path.join(root, 'broken.pdf'), 'this is not a pdf');
});

afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe('read_pdf on a real PDF (#668)', () => {
  it('returns the text of both pages, the page count and the title', async () => {
    const out = await executor('read_pdf')({ path: 'two-pages.pdf' });
    expect(out).toContain('# SideCar fixture');
    expect(out).toContain('Pages: 2');
    expect(out).toContain('SideCar PDF fixture page one');
    expect(out).toContain('Second page says disulfide');
    // No pdf-parse page markers leak into the text.
    expect(out).not.toMatch(/-- \d+ of \d+ --/);
  });

  it('accepts an absolute path', async () => {
    const out = await executor('read_pdf')({ path: path.join(root, 'two-pages.pdf') });
    expect(out).toContain('Second page says disulfide');
  });

  it('throws on a file that is not a valid PDF, so the call is recorded as an error', async () => {
    await expect(executor('read_pdf')({ path: 'broken.pdf' })).rejects.toThrow(/failed to parse PDF broken\.pdf/);
  });

  it('throws on a path that is not a .pdf', async () => {
    await expect(executor('read_pdf')({ path: 'notes.txt' })).rejects.toThrow(/is not a PDF file/);
  });
});

describe('index_pdf on a real PDF (#668)', () => {
  it('writes the chunks with the text and page count', async () => {
    const out = await executor('index_pdf')({ path: 'two-pages.pdf' });
    expect(out).toMatch(/^Indexed \d+ chunks? from "two-pages\.pdf"/);
    const dir = path.join(root, '.sidecar', 'literature');
    const [file] = fs.readdirSync(dir);
    const record = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf-8'));
    const text = record.chunks.map((c: { content: string }) => c.content).join('\n');
    expect(text).toContain('SideCar PDF fixture page one');
    expect(text).toContain('Second page says disulfide');
    expect(record.chunks[0].metadata.numpages).toBe(2);
  });

  it('throws on a file that is not a valid PDF', async () => {
    await expect(executor('index_pdf')({ path: 'broken.pdf' })).rejects.toThrow(/failed to parse PDF/);
  });
});
