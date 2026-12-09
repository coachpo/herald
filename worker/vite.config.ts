import { URL, fileURLToPath } from "node:url";
import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite";

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));

export default defineConfig({
  plugins: [cloudflare({ remoteBindings: false })],
  publicDir: here("../frontend/public/"),
  server: {
    fs: {
      allow: [here("./"), here("../frontend/src/"), here("../frontend/node_modules/")],
      deny: [
        ".env", ".env.*", "*.{crt,pem,key,p12,pfx,cer,der}", ".npmrc", ".yarnrc.yml", "**/.git/**",
        ".dev.vars", ".dev.vars.*", "**/.cloudflare/state/**",
      ],
    },
  },
});
