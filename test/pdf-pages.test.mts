// PDF pages to pictures, with the real PDFium WebAssembly: page count, size, a drawn page is not blank, the page cap,
// and a broken file says why instead of throwing.
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { decode } from 'fast-png';
import { renderPdfPages } from '../src/whatsapp/pdf-pages.ts';

const wasm = await WebAssembly.compile(readFileSync(createRequire(import.meta.url).resolve('@embedpdf/pdfium/pdfium.wasm')));

/** A minimal PDF with `n` A4 pages, each with a black box and a line of text. */
function pdf(n: number): Uint8Array {
  const objs: string[] = [];
  const kids = Array.from({ length: n }, (_, i) => `${4 + i * 2} 0 R`).join(' ');
  objs.push('<< /Type /Catalog /Pages 2 0 R >>');
  objs.push(`<< /Type /Pages /Kids [${kids}] /Count ${n} >>`);
  objs.push('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  for (let i = 0; i < n; i++) {
    const stream = `0 0 0 rg 72 600 200 100 re f BT /F1 24 Tf 72 500 Td (Page ${i + 1}) Tj ET`;
    objs.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 3 0 R >> >> /Contents ${5 + i * 2} 0 R >>`);
    objs.push(`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`);
  }
  let out = '%PDF-1.4\n';
  const at: number[] = [];
  objs.forEach((o, i) => { at.push(out.length); out += `${i + 1} 0 obj\n${o}\nendobj\n`; });
  const xref = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n` + at.map((x) => `${String(x).padStart(10, '0')} 00000 n \n`).join('');
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return new TextEncoder().encode(out);
}

let failed = 0;
const check = (name: string, ok: boolean) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}`); if (!ok) failed++; };

const two = await renderPdfPages(pdf(2), wasm);
check('a two-page PDF gives two pictures', two.ok && two.pages === 2 && two.images.length === 2);
if (two.ok) {
  const img = decode(two.images[0]);
  check('a page is 1200 wide, A4 tall', img.width === 1200 && img.height === Math.round(1200 * 842 / 595));
  let dark = 0;
  for (let i = 0; i < img.data.length; i += img.channels) if (img.data[i] < 50) dark++;
  check('the page is drawn, not blank', dark > 1000);
}
const five = await renderPdfPages(pdf(5), wasm);
check('a long PDF shows the first three pages and says how many there are', five.ok && five.pages === 5 && five.images.length === 3);
const bad = await renderPdfPages(new TextEncoder().encode('not a pdf at all'), wasm);
check('a broken file says why', !bad.ok && bad.error === 'the file is not a readable PDF');
const again = await renderPdfPages(pdf(1), wasm);
check('PDFium keeps working after a bad file', again.ok && again.images.length === 1);

console.log(failed ? `\n${failed} FAILED` : '\nall passed');
process.exit(failed ? 1 : 0);
