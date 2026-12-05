/** PDFium's WebAssembly, compiled at deploy (the CompiledWasm rule in wrangler.jsonc). Worker-only: tests compile it themselves. */
import wasm from '@embedpdf/pdfium/pdfium.wasm';
export default wasm as WebAssembly.Module;
