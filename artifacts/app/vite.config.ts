import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import path from "path";
import fs from "fs";
import javascriptObfuscator from "vite-plugin-javascript-obfuscator";
import { compression } from "vite-plugin-compression2";

const rawPort = process.env.PORT || "5173";

const port = Number(rawPort);

if (Number.isNaN(port) || port <= 0) {
  throw new Error(`Invalid PORT value: "${rawPort}"`);
}

const basePath = process.env.BASE_PATH || "/";

const isProd = process.env.NODE_ENV === "production";

// Transport assets that live in node_modules but must be served from the app
// root. `vite-plugin-static-copy` preserves the source directory structure, so
// these landed at `epoxy/node_modules/@mercuryworkshop/epoxy-transport/dist/…`
// instead of `epoxy/index.mjs` — the exact path the app imports — so the Epoxy
// transport 404ed in production. Copy them explicitly instead.
const transportAssets: Array<{ from: string; to: string }> = [
  {
    from: path.resolve(
      import.meta.dirname,
      "node_modules",
      "@mercuryworkshop",
      "epoxy-transport",
      "dist",
      "index.mjs"
    ),
    to: "epoxy/index.mjs",
  },
];

function transportAssetsPlugin(): Plugin {
  return {
    name: "transport-assets",
    // Dev: serve the same URLs so the transports work without a build.
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const url = (req.url || "").split("?")[0];
        const asset = transportAssets.find((a) => `/${a.to}` === url);
        if (!asset) return next();
        res.setHeader("Content-Type", asset.to.endsWith(".wasm") ? "application/wasm" : "text/javascript");
        fs.createReadStream(asset.from)
          .on("error", () => next())
          .pipe(res);
      });
    },
    // Build: write them into the output next to the files copied from public/.
    writeBundle(options) {
      const outDir = options.dir || path.resolve(import.meta.dirname, "dist/public");
      for (const asset of transportAssets) {
        const dest = path.join(outDir, asset.to);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.copyFileSync(asset.from, dest);
      }
    },
  };
}

// Middleware to prevent SPA fallback for font files
function fontFallbackMiddleware() {
  return {
    name: "font-fallback-prevention",
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const url = req.url || "";
        if (url.startsWith("/unstable-obf.")) {
          // Return 404 for missing font files instead of SPA fallback
          res.statusCode = 404;
          res.setHeader("Content-Type", "text/plain");
          res.end("Font not found");
          return;
        }
        next();
      });
    },
  };
}

export default defineConfig({
  base: basePath,
  envDir: path.resolve(import.meta.dirname, "..", ".."),
  plugins: [
    react(),
    tailwindcss(),
    transportAssetsPlugin(),
    fontFallbackMiddleware(),
    ...(isProd ? [javascriptObfuscator({
      include: [/\.js$/],
      exclude: [/node_modules/, /epoxy/, /libcurl/, /baremux/, /three/, /drift/, /\.(woff2?|ttf|wasm)$/],
      options: {
        compact: true,
        controlFlowFlattening: true,
        controlFlowFlatteningThreshold: 0.75,
        deadCodeInjection: true,
        deadCodeInjectionThreshold: 0.4,
        disableConsoleOutput: true,
        identifierNamesGenerator: "hexadecimal",
        renameGlobals: false,
        rotateStringArray: true,
        shuffleStringArray: true,
        splitStrings: true,
        splitStringsChunkLength: 10,
        stringArray: true,
        stringArrayEncoding: ["base64"],
        stringArrayThreshold: 0.75,
        transformObjectKeys: true,
        unicodeEscapeSequence: false,
      },
    }),
    // Pre-compress all JS/CSS/HTML/wasm assets at build time.
    // Fastify serves the .br/.gz sidecars directly, saving per-request CPU.
    compression({ algorithm: "brotliCompress", exclude: [/\.(br|gz)$/] }),
    compression({ algorithm: "gzip", exclude: [/\.(br|gz)$/] }),
    ] : []),
  ],
  resolve: {
    alias: {
      "@": path.resolve(import.meta.dirname, "src"),
      "@assets": path.resolve(import.meta.dirname, "..", "..", "attached_assets"),
    },
    dedupe: ["react", "react-dom"],
  },
  root: path.resolve(import.meta.dirname),
  build: {
    outDir: path.resolve(import.meta.dirname, "dist/public"),
    emptyOutDir: true,
    rollupOptions: {
      output: {
        // Split chunks so the browser can cache vendor libs independently of app code.
        // A deploy only busts the chunks that actually changed.
        manualChunks(id) {
          if (id.includes("node_modules/three")) return "vendor-3d";
          if (id.includes("node_modules/framer-motion")) return "vendor-motion";
          if (id.includes("node_modules/@supabase")) return "vendor-supabase";
          // React, Radix, and everything else stays in one vendor chunk
          // to avoid circular init ordering — splitting React out causes
          // "Cannot read properties of undefined (reading 'forwardRef')" crashes
          if (id.includes("node_modules")) return "vendor";
        },
      },
    },
  },
  server: {
    port,
    host: "0.0.0.0",
    allowedHosts: true,
    proxy: {
      "/api": {
        target: "http://localhost:3001",
        changeOrigin: true,
        ws: true,
      },
      "/service": {
        target: "http://localhost:3001",
        changeOrigin: true,
      },
      "/y": {
        target: "http://localhost:3001",
        changeOrigin: true,
      },
      "/ham": {
        target: "http://localhost:3001",
        changeOrigin: true,
        ws: true,
      },
      "/x": {
        target: "http://localhost:3001",
        changeOrigin: true,
        ws: true,
      },
      "/return": {
        target: "http://localhost:3001",
        changeOrigin: true,
      },
    },
    fs: {
      strict: true,
      deny: ["**/.*"],
    },
  },
  preview: {
    port,
    host: "0.0.0.0",
    allowedHosts: true,
  },
});
