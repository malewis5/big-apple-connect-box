// The four tables Better Auth keeps, made the way Aurora DSQL takes them:
// plain text and TIMESTAMPTZ columns, and no FOREIGN KEY, which DSQL does not
// have. The column names are Better Auth's own (camelCase, so they are quoted).
// Better Auth gives each row a text id of its own.
//
// Nothing here is unique but the id. With sign-up off, the one way to make a
// user is scripts/create-operator.ts, which refuses an email that is taken,
// and a session's token is 32 random characters. The tables hold one operator,
// so a lookup is a scan of a few rows.
//
// The tests check these against what Better Auth asks for (auth.test.ts).
export const AUTH_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS "user" (
    id text PRIMARY KEY, name text NOT NULL, email text NOT NULL, "emailVerified" boolean NOT NULL,
    image text, "createdAt" timestamptz NOT NULL, "updatedAt" timestamptz NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS session (
    id text PRIMARY KEY, "expiresAt" timestamptz NOT NULL, token text NOT NULL, "createdAt" timestamptz NOT NULL,
    "updatedAt" timestamptz NOT NULL, "ipAddress" text, "userAgent" text, "userId" text NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS account (
    id text PRIMARY KEY, "accountId" text NOT NULL, "providerId" text NOT NULL, "userId" text NOT NULL,
    "accessToken" text, "refreshToken" text, "idToken" text, "accessTokenExpiresAt" timestamptz,
    "refreshTokenExpiresAt" timestamptz, scope text, password text, "createdAt" timestamptz NOT NULL,
    "updatedAt" timestamptz NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS verification (
    id text PRIMARY KEY, identifier text NOT NULL, value text NOT NULL, "expiresAt" timestamptz NOT NULL,
    "createdAt" timestamptz NOT NULL, "updatedAt" timestamptz NOT NULL)`,
];
