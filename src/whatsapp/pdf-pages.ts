/**
 * The first pages of a PDF as PNG pictures, so an assistant can see a short document (an invoice, a quote) where its
 * chat app refuses the PDF itself. PDFium (Chrome's PDF engine) runs as WebAssembly inside this Worker, so the file
 * stays on Cloudflare. Nothing is kept: the PDF and the pictures live only for the call.
 *
 * The WebAssembly module is passed in: the Worker imports it as a compiled module (pdfium-wasm.ts), the tests
 * compile it from the package.
 */
import { init, type WrappedPdfiumModule } from '@embedpdf/pdfium';
import { encode } from 'fast-png';

/** Wide enough to read small print, small enough that a page stays well under an assistant's picture limits. */
const WIDTH = 1200;
/** A long receipt is scaled down rather than sent as a very tall picture. */
const MAX_HEIGHT = 3000;
export const PDF_PAGES = 3;

export type PdfPages = { ok: true; pages: number; images: Uint8Array[] } | { ok: false; error: string };

/** PDFium's memory, read fresh each time: it is replaced when the heap grows. */
const heapOf = (lib: WrappedPdfiumModule) => (lib.pdfium as unknown as { HEAPU8: Uint8Array }).HEAPU8;

let ready: Promise<WrappedPdfiumModule> | null = null;
let readyFor: WebAssembly.Module | null = null;

function pdfium(wasm: WebAssembly.Module): Promise<WrappedPdfiumModule> {
  if (ready && readyFor === wasm) return ready;
  readyFor = wasm;
  ready = init({
    instantiateWasm: (imports: WebAssembly.Imports, done: (i: WebAssembly.Instance, m: WebAssembly.Module) => void) => {
      void WebAssembly.instantiate(wasm, imports).then((instance) => done(instance, wasm));
      return {};
    },
  } as any).then((lib) => {
    lib.PDFiumExt_Init();
    return lib;
  });
  ready.catch(() => { ready = null; readyFor = null; });
  return ready;
}

/** PDFium's reasons a document won't open, in words. */
const LOAD_ERRORS: Record<number, string> = { 2: 'the file is not there', 3: 'the file is not a readable PDF', 4: 'the PDF is password-protected', 5: 'the PDF uses unsupported security' };

/** Render up to `maxPages` pages, each `WIDTH` wide (scaled down if very tall). */
export async function renderPdfPages(bytes: Uint8Array, wasm: WebAssembly.Module, maxPages = PDF_PAGES): Promise<PdfPages> {
  const lib = await pdfium(wasm);
  const mem = lib.pdfium;
  const ptr = mem.wasmExports.malloc(bytes.length);
  heapOf(lib).set(bytes, ptr);
  const doc = lib.FPDF_LoadMemDocument(ptr, bytes.length, '');
  try {
    if (!doc) return { ok: false, error: LOAD_ERRORS[lib.FPDF_GetLastError()] ?? 'the PDF could not be opened' };
    const pages = lib.FPDF_GetPageCount(doc);
    const images: Uint8Array[] = [];
    for (let i = 0; i < Math.min(pages, maxPages); i++) {
      const page = lib.FPDF_LoadPage(doc, i);
      if (!page) continue;
      try {
        const w = lib.FPDF_GetPageWidthF(page), h = lib.FPDF_GetPageHeightF(page);
        if (!(w > 0 && h > 0)) continue;
        const scale = Math.min(WIDTH / w, MAX_HEIGHT / h);
        const W = Math.max(1, Math.round(w * scale)), H = Math.max(1, Math.round(h * scale));
        images.push(renderPage(lib, page, W, H));
      } finally {
        lib.FPDF_ClosePage(page);
      }
    }
    return images.length ? { ok: true, pages, images } : { ok: false, error: 'the PDF has no pages that could be drawn' };
  } finally {
    if (doc) lib.FPDF_CloseDocument(doc);
    mem.wasmExports.free(ptr);
  }
}

const FPDF_ANNOT = 0x01; // draw form fields and stamps too
const FPDF_LCD_TEXT = 0x02;

function renderPage(lib: WrappedPdfiumModule, page: number, W: number, H: number): Uint8Array {
  const bmp = lib.FPDFBitmap_Create(W, H, 0);
  if (!bmp) throw new Error('out of memory drawing the page');
  try {
    lib.FPDFBitmap_FillRect(bmp, 0, 0, W, H, 0xffffffff);
    lib.FPDF_RenderPageBitmap(bmp, page, 0, 0, W, H, 0, FPDF_ANNOT | FPDF_LCD_TEXT);
    const at = lib.FPDFBitmap_GetBuffer(bmp);
    const stride = lib.FPDFBitmap_GetStride(bmp);
    const heap = heapOf(lib);
    // PDFium draws BGRA; PNG wants RGB
    const rgb = new Uint8Array(W * H * 3);
    for (let y = 0, j = 0; y < H; y++) {
      for (let x = 0, i = at + y * stride; x < W; x++, i += 4, j += 3) {
        rgb[j] = heap[i + 2]; rgb[j + 1] = heap[i + 1]; rgb[j + 2] = heap[i];
      }
    }
    return encode({ width: W, height: H, data: rgb, channels: 3, depth: 8 });
  } finally {
    lib.FPDFBitmap_Destroy(bmp);
  }
}
