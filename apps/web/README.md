# The website

The site at [bigappleconnect.com](https://www.bigappleconnect.com), in
[Next.js](https://nextjs.org). The home page shows NYCHA residents how the
box works in three illustrated steps. It links to the City’s internet program,
invites partners to help plan a pilot and offers project updates by email.
For the project as a whole, start with the [main README](../../README.md).

From the repository root:

```sh
pnpm install
pnpm dev      # run the website at http://localhost:3000
```

## Words

Everything people read is in [`messages/en.json`](messages/en.json), loaded
through [next-intl](https://next-intl.dev) by `app/content.ts`. The site has
one language and no locale in its addresses. [`AGENTS.md`](AGENTS.md) has the
rules for writing them, and `i18n/request.ts` explains how to add a language.

## Layouts

`app/layout.tsx` provides the document, fonts and global styles. The route
folders in parentheses do not appear in URLs:

- `(marketing)` wraps the homepage, information pages and newsletter confirmation
  in the public banner, navigation and footer. The navigation never shows Sign in or
  Dashboard, even for signed-in visitors.
- `(dashboard)` uses UI SDK for the combined sign-in and sign-up form at
  `/sign-in` and the Sign out button. `/dashboard` checks the session on the
  server and shows a Coming Soon message beneath the wordmark and Sign out.
  Neither page includes the City banner, marketing links or footer.

QR reports under `/b/` keep their existing access and do not use account sign-in.

## Shared links and tokens

`app/ui.ts` holds the design tokens as Tailwind class strings: page shells and
titles, cards and panels, buttons, field controls and link styles. `app/link.tsx`
exports the shared `Link` that renders a UI SDK button link: an internal path
uses Next's `Link`, and a fragment or external URL uses a native anchor, so a
fragment keeps the next Tab's starting point and off-site links never route
client-side. `TrackedLink` records clicks and `NavLink` marks the current page.
Disclosure panels render natively before hydration, so their content stays reachable with JavaScript off.

## PostgreSQL migrations

The schema lives in [db/schema](db/schema). Use [Drizzle Kit](https://orm.drizzle.team/docs/drizzle-kit-generate)
to generate migrations. Review and commit the SQL, snapshot and journal together.

```sh
pnpm --filter web db:generate --name describe_the_change
pnpm --filter web db:check
BAC_TEST_POSTGRES_BIN="$(pg_config --bindir)" pnpm --filter web test
```

CI checks the migration history, checks for missing generated changes and runs
the CLI and app against disposable PostgreSQL databases. It does not need
production credentials. To migrate a local or self-hosted database, export
`DATABASE_URL` and run `pnpm --filter web db:migrate`.

### Production rollout

Use `apps/web` as the Vercel root and `main` as the production branch. Enable
system environment variables and scope the live `DATABASE_URL` to Production, with
permission to create and change tables in `public`. Use separate databases for
other environments. Keep [Vercel's Git branch queue](https://vercel.com/docs/builds/build-queues)
enabled (at most one build per branch). Don't run a second migrator in parallel.

After a successful Next.js build, [vercel.json](vercel.json) runs
[`drizzle-kit migrate`](https://orm.drizzle.team/docs/drizzle-kit-migrate) before
publishing the production app and ingest API. If it fails, the deployment fails.
Local builds skip migrations. Never promote a prebuilt preview: that skips the
production build and its migrations. Deploy from `main` instead.

The baseline adopts existing v1 and Better Auth tables and creates missing
ones without replacing rows. Back up the database first. A pre-v1 or manually
modified schema needs review: `IF NOT EXISTS` does not reconcile schema drift.
Drizzle owns `public.__drizzle_migrations`. Never edit applied SQL or use
`push` in production. Rollbacks do not undo SQL, so keep changes compatible
with the previous app and ship corrections as new migrations.

### Vercel previews

Connect a separate, disposable Neon project to Preview only. Keep all of its
integration variables scoped to Preview, not just `DATABASE_URL`. Set
`PREVIEW_NEON_PROJECT_ID` in Preview independently to that project's ID. Never
copy the live database. Give Preview its own `BETTER_AUTH_SECRET`,
`SIGNUP_SECRET` and `PROVISION_API_KEY`. Keep `RESEND_API_KEY` and
`RESEND_SEGMENT_ID` in Production only. Preview disables sign-in, newsletter
mail and contact changes, even if someone adds a mail key by mistake.

After the build, `pnpm run db:seed --preview` checks the project and direct host,
then uses Drizzle's migrator and the same journal as production. All PRs share
this **preview** database. A PostgreSQL session lock on `DATABASE_URL_UNPOOLED`
serializes setup across branches, but incompatible schema changes on different
PRs can still conflict. Don't run the local reset command against this database.

Open these paths on a new preview to try synthetic data:

- `/b/demo_online_view_token_01` — recent measurements and simulated interruptions
- `/b/demo_offline_view_token_01` — last upload four hours before the build
- `/b/demo_waiting_view_token_01` — provisioned without measurements

Each build refreshes the sample times without deleting boxes. Status ages normally
after the build. Changing Vercel variables requires a fresh deployment; old URLs
keep their original bindings.

## Account sign-in

`/sign-in` uses Better Auth and Resend. The same form creates an account on
first verification or signs in a returning user. The single-use link expires
in 10 minutes. The link opens `/dashboard` for the current session.
This does not subscribe the user to updates or change box access.

1. Set up [PostgreSQL migrations](#postgresql-migrations) for the site.
2. Set `DATABASE_URL`, `BETTER_AUTH_SECRET` (generate a dedicated secret with
   `openssl rand -base64 32`) and `RESEND_API_KEY`. Reuse the verified sender
   `SIGNUP_FROM` below. Do not reuse the newsletter's `SIGNUP_SECRET`.
3. Leave `BETTER_AUTH_URL` unset on Vercel. Sign-in is disabled on previews.
   Production defaults
   to `https://www.bigappleconnect.com`, development to `http://localhost:3000`.
   Set `BETTER_AUTH_URL` to override with one fixed origin for self-hosting.
   Use separate databases and secrets for development, previews and production.

The React client uses Better Auth's `/api/auth/[...all]` handler. Better Auth
uses the Drizzle adapter with the existing `auth_*` tables and shares per-IP
limits through `auth_rate_limit` in PostgreSQL.
The Resend callback also caps deliveries to one inbox per server instance.

Unlike newsletter confirmation, account links are never printed in development.
Use a test inbox. Disable email click tracking for these one-time links.
The PostgreSQL tests use `BAC_TEST_POSTGRES_BIN` as above. For just the auth
and store contract suites you can instead supply `TEST_DATABASE_URL` for a
disposable test database. Tests never use the app's `DATABASE_URL`.

## Email updates

The home page's signup uses double opt-in through [Resend](https://resend.com):
the form emails a link to `/confirm#<code>`, and the address is added to
Resend only when the person opens it and presses "Confirm my email" (which
also emails `hello@bigappleconnect.com` with the subscriber's address and
role). Nothing is stored before that; the code carries the address, signed. The
code is in `app/signup/`.

Set these in Vercel (Production and Preview):

| Variable | What it is |
|---|---|
| `RESEND_API_KEY` | A Resend API key with sending and contacts access |
| `SIGNUP_SECRET` | Any long random string, such as `openssl rand -base64 32`. Changing it breaks links already sent |
| `RESEND_SEGMENT_ID` | Optional. The segment new contacts join |
| `SIGNUP_FROM` | Optional. The From line. Defaults to `Big Apple Connect Box <hello@bigappleconnect.com>` |

Under `pnpm dev` without `RESEND_API_KEY`, nothing is sent: the confirmation
link is printed in the terminal, and confirming prints what would be saved.
In production without it, the form says signups aren't working and points to
the email address.

In Resend, once:

1. Add and verify the domain `bigappleconnect.com`. Resend gives a DKIM
   record (`resend._domainkey`) and MX and SPF records on the `send`
   subdomain; add them in Vercel DNS. They don't clash with Google's.
2. Under Audience, Properties, create a property named `role` of type string.
   It holds the answer to "I am a...": `resident`, `advocate`, `government`,
   `press` or `other`.
3. Optionally create a segment, such as "Updates", and set `RESEND_SEGMENT_ID`.

Send updates as Resend Broadcasts; they add the unsubscribe link themselves.

## Analytics events

Besides page views, the site records these custom events in Vercel Web
Analytics (Pro or Enterprise plans only; on Hobby they record nothing):
`Get updates clicked`, `How it works clicked`, `Partner clicked`, `Partner email clicked` and
`GitHub clicked` (each with a `place`). The server records `Signup requested`
and `Signup confirmed` (each with a `role`).
