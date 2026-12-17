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
  in the public banner, navigation and footer. Only the account link streams in
  based on the presence of the session cookie. It does not query the database.
  The homepage shows Dashboard for returning sessions but never a Sign in link.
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
client-side. `TrackedLink` (`app/tracked-link.tsx`), `NavLink`
(`app/nav-link.tsx`) and `AccountLink` (`app/(marketing)/account-link.tsx`) keep
their specialized roles on top of it. `globals.css` reveals mounted UI SDK
disclosure panels under `@media (scripting: none)`, so accordion and collapsible
content stays reachable with JavaScript off.

## Account sign-in

`/sign-in` uses Better Auth and Resend. The same form creates an account on
first verification or signs in a returning user. The single-use link expires
in 10 minutes. The link opens `/dashboard` for the current session.
This does not subscribe the user to updates or change box access.

1. Apply the separate auth tables to the site's PostgreSQL database before
   enabling sign-in: `psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f apps/web/db/auth.sql`.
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
shares per-IP limits through `auth_rate_limit` in PostgreSQL. If you already
applied an earlier revision of `db/auth.sql`, rerun it to add that table.
The Resend callback also caps deliveries to one inbox per server instance.

Unlike newsletter confirmation, account links are never printed in development.
Use a test inbox. Disable email click tracking for these one-time links.
Run `pnpm --filter web test` with `DATABASE_URL` pointing to a disposable test
DB to exercise sign-up, link reuse, sign-out and return sign-in without sending mail.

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
