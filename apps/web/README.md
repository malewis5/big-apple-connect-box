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
one language and no locale in its addresses, so every page stays static and
no cookie is set. [`AGENTS.md`](AGENTS.md) has the rules for writing them, and
`i18n/request.ts` explains how to add a language.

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
