import { DsqlSigner } from "@aws-sdk/dsql-signer";
import { awsCredentialsProvider } from "@vercel/oidc-aws-credentials-provider";
import pg from "pg";
import type { Pool } from "./dsql-store.ts";

// No secret is kept for the database, and none is read from the environment.
// Vercel gives each deployment a short-lived OIDC token. AWS trusts it, and
// gives a role in exchange. The role signs a login token for Aurora DSQL that
// is good for a few minutes, and that token is the password of one connection.
//
// The environment has these settings, none of them secret. Vercel's Aurora DSQL
// integration injects the first four and the PG ones; the cluster's host name
// is PGHOST there, and DSQL_CLUSTER_ENDPOINT, if it is set, wins over it:
//   AWS_ROLE_ARN           the role that Vercel's token may assume
//   AWS_REGION             the region of the cluster
//   DSQL_CLUSTER_ENDPOINT  the cluster's host name, or else PGHOST
//   PGUSER, PGDATABASE, PGPORT   "admin", "postgres" and 5432 if they are not set

const need = (name: string) => {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
};

// The host name of the cluster, if there is one: the setting of this app, or
// the one Vercel's integration makes. Without it the app is in local work.
type Env = Record<string, string | undefined>;
export const dsqlHost = (env: Env = process.env) => env.DSQL_CLUSTER_ENDPOINT || env.PGHOST || undefined;
export const DSQL_HOST_MISSING = "DSQL_CLUSTER_ENDPOINT (or PGHOST) is not set";

export function dsqlConnection(env: Env = process.env) {
  const host = dsqlHost(env);
  if (!host) throw new Error(DSQL_HOST_MISSING);
  return {
    host,
    port: Number(env.PGPORT) || 5432,
    user: env.PGUSER || "admin",
    database: env.PGDATABASE || "postgres",
  };
}

function dsqlPool(): Pool {
  const connection = dsqlConnection();
  const hostname = connection.host;
  const region = need("AWS_REGION");
  const signer = new DsqlSigner({
    hostname,
    region,
    credentials: awsCredentialsProvider({ roleArn: need("AWS_ROLE_ARN"), clientConfig: { region } }),
  });
  return new pg.Pool({
    ...connection,
    ssl: true,
    // A function the pool calls for each new connection, so no password lives
    // longer than the login token it is.
    password: () => (connection.user === "admin" ? signer.getDbConnectAdminAuthToken() : signer.getDbConnectAuthToken()),
    max: 5,
    // A connection is let go before a function instance is frozen with it.
    idleTimeoutMillis: 10_000,
  }) as unknown as Pool;
}

// The one pool of the process, for the fleet's store and for sign-in. A
// global lets it outlive a hot reload.
const kept = globalThis as { dsqlPool?: Pool };
export const getDsqlPool = () => (kept.dsqlPool ??= dsqlPool());
