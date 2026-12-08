import { register } from "node:module";

// Next.js's own modules are imported as "next/server" and the like, which its
// bundler finds and Node's loader does not: the package has no exports map, so
// Node wants the file's own name. This adds the ".js" for the tests.
register("./next-js-suffix.mjs", import.meta.url);
