// The four tables Better Auth keeps, made the way Aurora DSQL takes them:
// plain text and TIMESTAMPTZ columns, and no FOREIGN KEY, which DSQL does not
// have. The column names are Better Auth's own (camelCase, so they are quoted).
// Better Auth gives each row a text id of its own.
//
// The indexes are the ones Better Auth's guide for performance recommends
// (https://www.better-auth.com/docs/guides/optimizing-for-performance): the
// email of a user, the user of an account and of a session, the token of a
// session, and the identifier of a verification. The email and the token are
// unique, as Better Auth's own schema has them, so two operators cannot have
// one email, nor two sessions one token. DSQL makes an index in the background
// and only with the word ASYNC; its name is needed for IF NOT EXISTS; it takes
// one to a statement, and not inside a transaction.
// (https://docs.aws.amazon.com/aurora-dsql/latest/userguide/create-index-syntax-support.html)
//
// The tests check all of this against what Better Auth asks for (auth.test.ts).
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
  `CREATE UNIQUE INDEX ASYNC IF NOT EXISTS user_email_idx ON "user" (email)`,
  `CREATE INDEX ASYNC IF NOT EXISTS account_user_id_idx ON account ("userId")`,
  `CREATE INDEX ASYNC IF NOT EXISTS session_user_id_idx ON session ("userId")`,
  `CREATE UNIQUE INDEX ASYNC IF NOT EXISTS session_token_idx ON session (token)`,
  `CREATE INDEX ASYNC IF NOT EXISTS verification_identifier_idx ON verification (identifier)`,
];

// The same statements for a database. DSQL takes them as they are. A plain
// PostgreSQL (local work, through DATABASE_URL) knows no ASYNC, and makes an
// index at once without it.
export const authSchemaFor = (dialect: "dsql" | "postgres") =>
  dialect === "dsql" ? AUTH_SCHEMA : AUTH_SCHEMA.map((sql) => sql.replace(" ASYNC ", " "));
