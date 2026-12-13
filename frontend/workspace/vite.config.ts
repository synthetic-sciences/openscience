import { realpathSync } from "node:fs"
import { join } from "node:path"
import { defineConfig, searchForWorkspaceRoot } from "vite"
import desktopPlugin from "./vite"

const MOLSTAR_PACKAGE_ROOT = "/node_modules/molstar/"

export function workspaceServerAllow(cwd = process.cwd()): string[] {
  const workspace = searchForWorkspaceRoot(cwd)
  try {
    // Worktrees commonly share one Bun install through a node_modules symlink.
    // Vite resolves those imports to the real dependency directory, so include
    // that exact directory without broadening access to the sibling worktree.
    return [workspace, realpathSync(join(workspace, "node_modules"))]
  } catch {
    return [workspace]
  }
}

export function workspaceManualChunks(id: string): string | undefined {
  const normalized = id.replaceAll("\\", "/")
  if (normalized.startsWith("node_modules/molstar/") || normalized.includes(MOLSTAR_PACKAGE_ROOT)) {
    return "molstar"
  }
}

export default defineConfig(({ command }) => ({
  plugins: [desktopPlugin] as any,
  // The embedded server mounts this same bundle at any --base-path. It can
  // adjust the HTML entry points, while module and CSS imports travel together.
  experimental: {
    renderBuiltUrl: (_, context) => ({ relative: context.hostType !== "html" }),
  },
  // A production bundle is embedded into the CLI and served by whichever
  // OpenScience server the user runs, so it must never bake a server address
  // from a local `.env.local` (the e2e harness writes one with its throwaway
  // port and credentials). Real environment variables still apply for a
  // deliberately separately hosted build; the dev server keeps reading env files.
  envDir: command === "build" ? false : undefined,
  // @pierre/diffs and @synsci/ui both depend on Shiki. Resolve them to one
  // runtime so Vite emits each language/theme chunk once instead of twice.
  // dedupe resolves from this package, so the workspace must keep declaring
  // shiki even though no workspace source imports it directly.
  resolve: {
    dedupe: ["shiki"],
  },
  // Vite's dependency scanner does not traverse module workers. Without an
  // explicit include, the first RDKit render discovers and optimizes the
  // Emscripten bundle on demand, which can exceed the worker's timeout on a
  // cold checkout. Pre-bundle it while the dev server starts instead.
  optimizeDeps: {
    include: ["@rdkit/rdkit"],
  },
  server: {
    host: "0.0.0.0",
    allowedHosts: true,
    port: 3000,
    fs: {
      allow: workspaceServerAllow(),
    },
  },
  build: {
    target: "esnext",
    rollupOptions: {
      output: {
        // Molstar has circular re-exports throughout its package. Its three
        // lazy entry imports must share one chunk or Rollup can split those
        // cycles across chunks and produce an unsafe execution order. Keep
        // dependency merging explicit so this does not pull Molstar into the
        // application entry or absorb unrelated packages into its chunk.
        onlyExplicitManualChunks: true,
        manualChunks: workspaceManualChunks,
      },
    },
    // sourcemap: true,
    // Never inline audio (notification sounds) as base64 — sound.ts imports ~45
    // alert clips, and inlining the small ones baked ~58KB gzip of base64 into
    // the entry chunk for sounds that (a) are off by default and (b) only ever
    // play on an event, never at first paint. As separate assets they're fetched
    // on demand when a sound actually plays.
    assetsInlineLimit(filePath) {
      if (/\.(aac|mp3|wav|ogg|m4a)$/.test(filePath)) return false
      return undefined
    },
  },
}))
