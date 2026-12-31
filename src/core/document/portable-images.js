// Imported before the image library. On Linux, Electron loads the desktop's GLib and
// the native image library brings another; sharing a process corrupts both. The
// WebAssembly build has no such conflict, so use that instead.
import { registerHooks } from 'node:module';

if (process.platform === 'linux' && process.versions.electron) {
  registerHooks({
    resolve: (name, context, next) => next(/^@img\/sharp-linux(musl)?-\w+\/sharp\.node$/.test(name) ? '@img/sharp-wasm32/sharp.node' : name, context),
  });
}
