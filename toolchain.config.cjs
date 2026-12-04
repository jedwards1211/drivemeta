module.exports = {
  cjsBabelEnv: { targets: { node: 16 } },
  esmBabelEnv: { targets: { node: 16 } },
  // outputCjs: false, // disables CJS output (default: true)
  // outputEsm: false, // disables ESM output (default: true)
  buildIgnore: [],
  hasTypeScriptSources: true,
  // esWrapper: true, // outputs ES module wrappers for CJS modules (default: false)
  // sourceMaps: false, // default is true (outputs .map files, also accepts 'inline' or 'both')
  scripts: {
    dev: 'node src/cli.ts',
    'build:sea':
      // CJS deps bundled into ESM output need a real `require` for Node builtins,
      // otherwise esbuild's shim throws "Dynamic require of ... is not supported"
      'mkdir -p dist/bundle && esbuild dist/cli.js --bundle --platform=node --format=esm --outfile=dist/bundle/cli.js' +
      ` --banner:js="import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);"` +
      ' && node --build-sea sea-config.json && chmod +x dist/drivemeta && codesign --sign - -f dist/drivemeta',
  },
}
