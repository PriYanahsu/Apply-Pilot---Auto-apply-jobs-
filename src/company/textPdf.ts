/**
 * FILE: company/textPdf.ts
 * WHAT: Turns plain text (your cover letter) into a simple one-or-more-page PDF, as a data: URL, so it can go into a
 *       "Cover letter" FILE upload. A4, Helvetica 11 pt, wrapped lines. No library: a PDF this plain is a few objects.
 * CALLED BY: steps/company/fillCompanyPage.ts (cover-letter upload)
 */

const PAGE_WIDTH = 595;
const PAGE_HEIGHT = 842;
const MARGIN = 56;
const FONT_SIZE = 11;
const LINE_HEIGHT = 15;
const CHARS_PER_LINE = 92; // Helvetica 11 pt averages ~5.2 pt per character over the 483 pt text width
const LINES_PER_PAGE = Math.floor((PAGE_HEIGHT - 2 * MARGIN) / LINE_HEIGHT);

/** Smart quotes and dashes to plain ones; anything else outside Latin-1 cannot be shown by the built-in font. */
function toLatin1(text: string): string {
  return text
    .replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/[–—]/g, '-').replace(/…/g, '...')
    .replace(/[^\n\x20-\x7E\xA0-\xFF]/g, '');
}

export function wrapLines(text: string, width = CHARS_PER_LINE): string[] {
  const lines: string[] = [];
  for (const paragraph of toLatin1(text).split('\n')) {
    let line = '';
    for (const word of paragraph.split(/\s+/).filter(Boolean)) {
      const next = line ? `${line} ${word}` : word;
      if (next.length <= width) {
        line = next;
        continue;
      }
      if (line) lines.push(line);
      line = word.length > width ? word.slice(0, width) : word;
    }
    lines.push(line);
  }
  return lines;
}

function escapePdfText(line: string): string {
  return line.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
}

/** The PDF file as a Latin-1 string (one character = one byte). */
export function textToPdf(text: string): string {
  const lines = wrapLines(text);
  const pages: string[][] = [];
  for (let start = 0; start < Math.max(lines.length, 1); start += LINES_PER_PAGE) pages.push(lines.slice(start, start + LINES_PER_PAGE));

  // Objects: 1 catalog, 2 page tree, 3 font, then for each page: its page object and its content stream.
  const objects: string[] = [];
  const pageIds = pages.map((_, index) => 4 + index * 2);
  objects[1] = '<< /Type /Catalog /Pages 2 0 R >>';
  objects[2] = `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pages.length} >>`;
  objects[3] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>';
  pages.forEach((pageLines, index) => {
    const stream = [
      'BT', `/F1 ${FONT_SIZE} Tf`, `${LINE_HEIGHT} TL`, `${MARGIN} ${PAGE_HEIGHT - MARGIN} Td`,
      ...pageLines.map((line) => `(${escapePdfText(line)}) Tj T*`), 'ET',
    ].join('\n');
    objects[pageIds[index] as number] = `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PAGE_WIDTH} ${PAGE_HEIGHT}] /Resources << /Font << /F1 3 0 R >> >> /Contents ${(pageIds[index] as number) + 1} 0 R >>`;
    objects[(pageIds[index] as number) + 1] = `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`;
  });

  let pdf = '%PDF-1.4\n';
  const offsets: number[] = [];
  for (let id = 1; id < objects.length; id += 1) {
    offsets[id] = pdf.length;
    pdf += `${id} 0 obj\n${objects[id]}\nendobj\n`;
  }
  const xref = pdf.length;
  pdf += `xref\n0 ${objects.length}\n0000000000 65535 f \n`;
  for (let id = 1; id < objects.length; id += 1) pdf += `${String(offsets[id]).padStart(10, '0')} 00000 n \n`;
  pdf += `trailer\n<< /Size ${objects.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return pdf;
}

export function textToPdfDataUrl(text: string): string {
  return `data:application/pdf;base64,${btoa(textToPdf(text))}`;
}
