import { defineConfig } from "vitest/config";
import { fileURLToPath } from "node:url";

export default defineConfig({
    // src/pool/index.js imports the Workers runtime's DurableObject; tests get a stand-in.
    resolve: { alias: { "cloudflare:workers": fileURLToPath(new URL("./src/testing/cloudflare-workers.js", import.meta.url)) } },
});
