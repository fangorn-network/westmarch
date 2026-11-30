// The indexer as a Worker's main module: wrangler's `main` points here. Only the handler is exported, because the
// Workers runtime reads every export of the main module as an entrypoint (index.js also exports helpers).
import worker from "./index.js";

export default worker;
