import { defineConfig } from "vite";
import { devtools } from "@tanstack/devtools-vite";
import tsconfigPaths from "vite-tsconfig-paths";

import { tanstackStart } from "@tanstack/react-start/plugin/vite";

import viteReact from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { nitro } from "nitro/vite";
// import { viteStaticCopy } from "vite-plugin-static-copy";

const config = defineConfig({
  plugins: [
    // viteStaticCopy({
    //   targets: [
    //     { src: "node_modules/@ricky0123/vad-web/dist/*.onnx", dest: "." },
    //   ],
    // }),
    devtools(),
    nitro({ rollupConfig: { external: [/^@sentry\//] } }),
    tsconfigPaths({ projects: ["./tsconfig.json"] }),
    tailwindcss(),
    tanstackStart(),
    viteReact(),
  ],
});

export default config;
