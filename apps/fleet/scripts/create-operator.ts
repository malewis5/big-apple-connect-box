// Makes the account the owner signs in to the fleet with. Run it once, from
// this folder, against the real database:
//
//   vercel env pull .env.local --environment production
//   node --env-file=.env.local scripts/create-operator.ts you@example.com "Your Name"
//
// It asks for a password of at least 12 characters, and does not show it.
// It makes Better Auth's tables and indexes first if they are not there, and refuses an
// email that is an operator already. Sign-up on the site is off, so this is the
// only way in.
//
// In local work, outside production, it can make one in a local PostgreSQL
// instead, from DATABASE_URL in .env.local (scripts/seed-local.ts makes one too):
//
//   node --env-file=.env.local scripts/create-operator.ts you@example.com
import { authSchemaFor } from "../lib/auth-schema.ts";
import { createOperator, getAuth } from "../lib/auth.ts";
import { DSQL_HOST_MISSING, dsqlHost, getDsqlPool, localDatabaseUrl, retryConflicts } from "../app/dsql.ts";

// A line from the terminal, with nothing echoed. Piped in, it is the first line.
async function secret(question: string) {
  process.stdout.write(question);
  if (!process.stdin.isTTY) {
    for await (const chunk of process.stdin) return String(chunk).split("\n")[0];
    return "";
  }
  process.stdin.setRawMode(true);
  process.stdin.resume();
  let typed = "";
  for await (const chunk of process.stdin) {
    for (const key of String(chunk)) {
      if (key === "\r" || key === "\n") {
        process.stdin.setRawMode(false);
        process.stdout.write("\n");
        return typed;
      }
      if (key === "\u0003") process.exit(130);
      typed = key === "\u007f" ? typed.slice(0, -1) : typed + key;
    }
  }
  return typed;
}

const [email, name = "Operator"] = process.argv.slice(2);
if (!email) {
  console.error('Usage: node --env-file=.env.local scripts/create-operator.ts <email> ["Name"]');
  process.exit(2);
}
if (!dsqlHost() && !localDatabaseUrl()) {
  console.error(`${DSQL_HOST_MISSING}. This makes the operator in the real database; see the README.`);
  process.exit(2);
}

try {
  // DSQL asks for a statement to be tried again when an index it has made is
  // marked ready under it.
  for (const statement of authSchemaFor(dsqlHost() ? "dsql" : "postgres"))
    await retryConflicts(() => getDsqlPool().query(statement));
  const user = await createOperator(getAuth(), { email, name, password: await secret("Password: ") });
  console.log(`Made the operator ${user.email}. Sign in at /sign-in.`);
  process.exit(0);
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
}
