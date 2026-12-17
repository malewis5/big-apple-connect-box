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

The Vercel project root is `apps/web`. Keep the Git production branch set to
`main`, system environment variables enabled, and `DATABASE_URL` set in
Production to the intended PostgreSQL database. The role needs permission to
create and change the app's tables in `public`. Use Node 24 or newer. Keep
Production credentials out of Preview, Development and GitHub Actions.

When Vercel builds `main` for Production, [vercel.json](vercel.json) runs
`pnpm run build` first, then `node db/run-migrations.ts --vercel` before
publishing the website and ingest API. This step is outside the Turbo cache.
Preview and development builds skip it. Local `pnpm build` and request handlers
never run migrations. Promote changes through a production **build** of `main`;
promoting a prebuilt preview does not rerun its build command.

The first deployment creates missing tables or adopts the existing v1
measurement and Better Auth tables without replacing rows. The runner checks
baseline columns and constraint names. An incompatible pre-v1 database requires
separate review, not an automatic reset. The journal is
`public.__drizzle_migrations`. Deploys serialize on a PostgreSQL transaction
lock. Pending SQL and journal entries commit together. A migration failure
blocks deployment; check the Vercel build log and enable failed-deployment
notifications for the project. A failed production build leaves the previous
deployment serving traffic.

For local setup or self-hosting, export `DATABASE_URL` for that environment and
run `pnpm --filter web db:migrate` from the repository root. Direct database
provisioning expects an initialized database. `db:seed` prepares its demo
database first; it is not part of deployment.

For a schema change:

1. Edit [db/schema](db/schema) and run `pnpm --filter web db:generate --name describe_the_change`.
2. Review the SQL and commit it with its snapshot and journal. Don't edit
   applied migrations. Use additive changes that work with the previous app
   and box versions. Backfill separately before retiring old columns. Don't
   include transaction control or nontransactional DDL in a migration.
3. Run `pnpm --filter web db:check` and
   `BAC_TEST_POSTGRES_BIN="$(pg_config --bindir)" pnpm --filter web test`.
   CI checks for missing migrations and runs the tests on isolated databases.

Rolling back application code does not reverse committed SQL. Restore a known
working deployment or ship a forward fix. A build with edited or missing
migration history is refused. Never use `drizzle-kit push` on production.

## Account sign-in

`/sign-in` uses Better Auth and Resend. The same form creates an account on
first verification or signs in a returning user. The single-use link expires
in 10 minutes. The link opens `/dashboard` for the current session.
This does not subscribe the user to updates or change box access.

1. Set up [PostgreSQL migrations](#postgresql-migrations) for the site.
2. Set `DATABASE_URL`, `BETTER_AUTH_SECRET` (generate a dedicated secret with
   `openssl rand -base64 32`) and `RESEND_API_KEY`. Reuse the verified sender
   `SIGNUP_FROM` below. Do not reuse the newsletter's `SIGNUP_SECRET`.
3. Leave `BETTER_AUTH_URL` unset on Vercel previews. Better Auth uses the
   deployment and branch domains (`VERCEL_URL` and `VERCEL_BRANCH_URL`) and
   sends links back to the domain where sign-in started. Production defaults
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
