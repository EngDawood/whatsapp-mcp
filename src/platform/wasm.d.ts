/** A .wasm import is a compiled module in the Workers runtime (the CompiledWasm rule in wrangler.jsonc). */
declare module '*.wasm' {
  const module: WebAssembly.Module;
  export default module;
}
