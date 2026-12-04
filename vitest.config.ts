import { createRequire } from "node:module";
import { defineConfig, type Plugin } from "vitest/config";

// Babel and its presets are CJS packages without bundled types. Load them at
// runtime through createRequire (not a static import) so the config bundler
// does not try to bundle them, and give each a minimal explicit type surface
// instead of an ambient `any`.
const requireModule = createRequire(import.meta.url);

interface BabelSourceMap {
  readonly version: number;
  [key: string]: unknown;
}
interface BabelTransformResult {
  readonly code: string | null;
  readonly map: BabelSourceMap | null;
}
interface BabelCore {
  transformAsync(
    code: string,
    options: {
      readonly filename: string;
      readonly sourceMaps?: boolean;
      readonly babelrc?: boolean;
      readonly configFile?: boolean;
      readonly presets?: readonly unknown[];
    },
  ): Promise<BabelTransformResult | null>;
}

const babel = requireModule("@babel/core") as BabelCore;
// Presets are opaque CJS values consumed by Babel; keep them untyped here.
const babelPresetSolid = requireModule("babel-preset-solid") as unknown;
const presetTypescript = requireModule("@babel/preset-typescript") as unknown;

/** Strip any Vite query suffix (`?import`, `?v=…`) from a module id. */
function barePath(id: string): string {
  const q = id.indexOf("?");
  return q === -1 ? id : id.slice(0, q);
}

/**
 * Pre-transform the repo's own `.tsx` files with Babel: the Solid preset
 * (universal generation targeting `@opentui/solid`'s JSX runtime) followed by
 * the TypeScript preset (Babel runs presets in reverse, so TS strips types
 * first, then Solid compiles the JSX). Node modules are left to Vite.
 */
function solidTsxTransform(): Plugin {
  return {
    name: "system-resources:solid-tsx",
    enforce: "pre",
    async transform(code, id) {
      const file = barePath(id);
      if (!file.endsWith(".tsx")) return null;
      if (file.includes("node_modules")) return null;
      const result = await babel.transformAsync(code, {
        filename: file,
        sourceMaps: true,
        babelrc: false,
        configFile: false,
        presets: [
          [babelPresetSolid, { generate: "universal", moduleName: "@opentui/solid" }],
          [presetTypescript, { isTSX: true, allExtensions: true }],
        ],
      });
      if (result === null || result.code === null) return null;
      // Hand Vite the map as a JSON string: a valid SourceMapInput without
      // duplicating Babel's source-map shape here.
      return {
        code: result.code,
        map: result.map === null ? undefined : JSON.stringify(result.map),
      };
    },
  };
}

export default defineConfig({
  plugins: [solidTsxTransform()],
  resolve: {
    // Force the explicit client Solid build (the path OpenTUI's Node runtime
    // already imports); without this, Node resolves solid-js to its SSR build
    // and the reactive graph is split across two runtime instances.
    //
    // `solid-js/store` needs the same treatment: under the `node` export
    // condition it resolves to a self-contained SSR store bundle with its own
    // reactivity runtime, so stores created by tests would never be tracked
    // by the client runtime that renders the plugin. Map it to the client
    // store build, which imports the bare `solid-js` specifier (aliased to
    // the same client core above).
    alias: [
      { find: /^solid-js$/, replacement: "solid-js/dist/solid.js" },
      { find: /^solid-js\/store$/, replacement: "solid-js/store/dist/store.js" },
    ],
  },
  test: {
    include: ["tests/**/*.test.ts", "tests/**/*.test.tsx"],
    // The aliased client store build must go through Vite (not native Node):
    // only then is its internal `import "solid-js"` rewritten through the
    // alias to the shared client core. The core itself stays externalized,
    // so every module in the graph loads exactly one runtime instance.
    server: {
      deps: {
        inline: ["solid-js/store"],
      },
    },
    coverage: {
      provider: "v8",
      include: ["src/**"],
    },
  },
});
