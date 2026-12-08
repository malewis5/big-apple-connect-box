## UI SDK

This app's UI is built with ui-sdk (https://ui-sdk.dev). Before using it, follow
the ui-sdk skill if it's installed, and read
`node_modules/@ui-sdk/react/docs/llms.txt`. To build a new component, also
search `node_modules/@ui-sdk/react/docs/core.md` by heading, and read
`rendering.md` next to it.

## UI architecture

- Tailwind CSS v4 through `@tailwindcss/turbopack` (`next.config.ts`), with
  shadcn conventions: `components.json`, `@/*` path alias, `cn()` in
  `lib/utils.ts`.
- `app/globals.css` must start with `@import "@ui-sdk/core/layer.css";`, then
  `@import "tailwindcss";`. It holds the design tokens as CSS variables
  (light, and dark by `prefers-color-scheme`; there is no theme switcher),
  mapped to Tailwind colours under shadcn's names (`background`, `foreground`,
  `muted-foreground`, `border`, `sidebar`, …) plus status colours `ok`,
  `warning`, `error` (and `*-subtle` washes) and chart colours `chart`,
  `chart-track`.
- `components/ui/*` are shadcn-style wrappers. Those named after a ui-sdk
  component wrap `@ui-sdk/react/<name>` and add classes only; read that
  component's doc before changing one. `card`, `table` and `badge` are plain
  elements, since ui-sdk has none.
- `components/status-indicator.tsx` draws every state (shape + word, colour
  only for status). Use it instead of bare coloured dots or text.
- `components/control-plane-shell.tsx` is the client shell (sidebar, mobile
  drawer, top bar). Pages use it through `app/frame.tsx` (`<Frame>`), which
  passes in the cached release tag inside `<Suspense>`, so the shell stays
  static under `cacheComponents`. Don't read the store or the session in
  either: pages call `requireOperator()` inside their own Suspense'd parts.
- `app/fleet.ts` holds the data helpers and formatters (`readFleet`,
  `summarizeFleet`, `formatHour`, …). Keep presentational maths there, not
  in pages.

## Look

The look is https://vercel.com/design.md: monochrome, 1px hairlines, 6px
control radius (`rounded-md`), 8px surface radius (`rounded-lg`), no
decorative shadows, gradients or glows, no all-caps eyebrows, no em dashes in
copy. Geist Sans for text and numbers (`tabular-nums` on every figure), Geist
Mono only for hashes, version tags, UTC times and identifiers. Chart marks,
meter tracks and fills are square (`rounded-none`). Colour is only for status
and always sits beside a shape and a word. Lucide icons only as 14 to 16px
monochrome structural marks. Where ui-sdk has no component (the table, the
page frame, the empty state), use a plain element.

<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->

<!-- BEGIN:nextjs-agent-upgrade -->

## Next.js upgrade reminders

Upgrade reminders emitted by this project's installed Next.js CLI during `next dev` or `next build` are part of the `experimental.agentUpgrade` workflow. Follow these reminders' instructions while respecting user instructions declining upgrades.

<!-- END:nextjs-agent-upgrade -->
