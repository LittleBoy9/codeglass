import * as esbuild from 'esbuild';

const production = process.argv.includes('--production');
const watch = process.argv.includes('--watch');

/**
 * The Anthropic SDK is most of the bundle but only the Anthropic API provider uses it.
 * Build it as its own file and point the provider's dynamic import() at it, so
 * activation loads ~100 KB instead of ~600 KB.
 */
const SDK_FILE = './anthropic-sdk.js';
const splitAnthropicSdk = {
  name: 'split-anthropic-sdk',
  setup(build) {
    build.onResolve({ filter: /^@anthropic-ai\/sdk$/ }, (args) => (args.kind === 'dynamic-import' ? { path: SDK_FILE, external: true } : undefined));
  },
};

/** @type {esbuild.BuildOptions[]} */
const configs = [
  {
    // Extension host (Node)
    entryPoints: ['src/extension.ts'],
    outfile: 'dist/extension.js',
    platform: 'node',
    format: 'cjs',
    target: 'node20',
    external: ['vscode'],
    plugins: [splitAnthropicSdk],
    // Compile import() to require() with esbuild's interop, so `default` is the SDK class.
    // A native import() of a CommonJS file would hand back the whole module.exports.
    supported: { 'dynamic-import': false },
  },
  {
    // Anthropic SDK, loaded on first use of the Anthropic API provider
    stdin: { contents: "export * from '@anthropic-ai/sdk'; export { default } from '@anthropic-ai/sdk';", resolveDir: '.', loader: 'js' },
    outfile: 'dist/anthropic-sdk.js',
    platform: 'node',
    format: 'cjs',
    target: 'node20',
  },
  {
    // Webview (browser)
    entryPoints: ['src/webview/main.ts'],
    outfile: 'dist/webview.js',
    platform: 'browser',
    format: 'iife',
    target: 'es2022',
  },
  {
    // Sidebar chat (browser)
    entryPoints: ['src/webview/chat.ts'],
    outfile: 'dist/chat.js',
    platform: 'browser',
    format: 'iife',
    target: 'es2022',
  },
];

const contexts = await Promise.all(
  configs.map((c) =>
    esbuild.context({
      ...c,
      bundle: true,
      minify: production,
      sourcemap: !production,
      logLevel: 'info',
    }),
  ),
);

if (watch) {
  await Promise.all(contexts.map((c) => c.watch()));
} else {
  await Promise.all(contexts.map((c) => c.rebuild()));
  await Promise.all(contexts.map((c) => c.dispose()));
}
