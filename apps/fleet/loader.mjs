import { registerHooks } from "node:module";

// The Next bundler resolves these subpaths without the suffix; Node ESM requires it.
registerHooks({ resolve(specifier, context, next) {
  return next(/^next\/[a-z-]+$/.test(specifier) ? `${specifier}.js` : specifier, context);
} });
