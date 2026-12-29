import { createHash } from 'node:crypto';
import path from 'node:path';
import { load } from 'cheerio';
import { chunkText } from './semantic-search.js';
import type { DocumentInput } from './types.js';

export const MAX_FILE_BYTES = 5 * 1024 * 1024;
const MAX_TEXT = 500_000;
const MAX_CHUNKS = 500;
async function optionalImport(name: string): Promise<unknown> { return import(name); }

export async function extractDocument(filename: string, bytes: Buffer): Promise<string> {
  if (bytes.length > MAX_FILE_BYTES) throw new Error('File exceeds 5 MiB');
  const ext = path.extname(filename).toLowerCase();
  let text: string;
  switch (ext) {
    case '.txt': case '.md': case '.csv': case '.json':
      text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      break;
    case '.html': case '.htm': {
      const $ = load(bytes.toString('utf8'));
      $('script,style,noscript').remove();
      text = $('body').text();
      break;
    }
    case '.pdf': {
      const { PDFParse } = (await optionalImport('pdf-parse')) as {
        PDFParse: new (options: { data: Buffer }) => {
          getText(): Promise<{ text: string }>; destroy(): Promise<void>;
        };
      };
      const parser = new PDFParse({ data: bytes });
      try { text = (await parser.getText()).text; } finally { await parser.destroy(); }
      break;
    }
    case '.docx': {
      const mammoth = (await optionalImport('mammoth')) as {
        extractRawText(options: { buffer: Buffer }): Promise<{ value: string }>;
      };
      text = (await mammoth.extractRawText({ buffer: bytes })).value;
      break;
    }
    case '.xlsx': {
      const { default: ExcelJS } = (await optionalImport('exceljs')) as {
        default: { Workbook: new () => {
          xlsx: { load(bytes: Buffer): Promise<unknown> };
          eachSheet(fn: (sheet: { name: string; eachRow(fn: (row: { values: unknown }) => void): void }) => void): void;
        } };
      };
      const workbook = new ExcelJS.Workbook();
      await workbook.xlsx.load(bytes);
      const lines: string[] = [];
      workbook.eachSheet((sheet) => {
        lines.push(sheet.name);
        sheet.eachRow((row) => lines.push(JSON.stringify(row.values)));
      });
      text = lines.join('\n');
      break;
    }
    case '.pptx': {
      const { default: JSZip } = (await optionalImport('jszip')) as {
        default: { loadAsync(bytes: Buffer): Promise<{ files: Record<string, { async(kind: 'string'): Promise<string> }> }> };
      };
      const zip = await JSZip.loadAsync(bytes);
      const slides = Object.keys(zip.files).filter((name) => /^ppt\/slides\/slide\d+\.xml$/.test(name))
        .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
      const lines: string[] = [];
      for (const slide of slides) {
        const xml = await zip.files[slide]!.async('string');
        const $ = load(xml, { xmlMode: true });
        lines.push($('a\\:t').map((_i, el) => $(el).text()).get().join(' '));
      }
      text = lines.join('\n');
      break;
    }
    default: throw new Error('Unsupported file format: ' + ext);
  }
  if (!text.trim()) throw new Error('No extractable text; scanned files require OCR first');
  if (text.length > MAX_TEXT) throw new Error('Extracted text exceeds 500,000 characters');
  return text;
}

export function documentChunks(filename: string, bytes: Buffer, text: string): DocumentInput[] {
  const title = path.basename(filename).slice(0, 200);
  const hash = createHash('sha256').update(bytes).digest('hex');
  const chunks = chunkText(text);
  if (!chunks.length || chunks.length > MAX_CHUNKS) throw new Error('File must produce 1–500 chunks');
  return chunks.map((body, index) => ({
    id: 'file:' + hash + ':' + index, title: title + ' [' + (index + 1) + '/' + chunks.length + ']',
    body, source: title, tags: ['file', path.extname(title).slice(1).toLowerCase()],
  }));
}
