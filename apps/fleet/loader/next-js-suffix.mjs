export function resolve(specifier, context, next) {
  return next(/^next\/[a-z-]+$/.test(specifier) ? `${specifier}.js` : specifier, context);
}
