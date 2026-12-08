import { DsqlSigner } from "@aws-sdk/dsql-signer";
import { awsCredentialsProvider } from "@vercel/oidc-aws-credentials-provider";
import pg from "pg";
import type { Pool } from "./dsql-store.ts";

// No secret is kept for the database, and none is read from the environment.
// Vercel gives each deployment a short-lived OIDC token. AWS trusts it, and
// gives a role in exchange. The role signs a login token for Aurora DSQL that
// is good for a few minutes, and that token is the password of one connection.
//
// The environment has three settings, none of them secret:
//   AWS_ROLE_ARN           the role that Vercel's token may assume
//   AWS_REGION             the region of the cluster (set it in the project:
//                          Vercel's own value follows the function)
//   DSQL_CLUSTER_ENDPOINT  the cluster's host name

const need = (name: string) => {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
};

function dsqlPool(): Pool {
  const hostname = need("DSQL_CLUSTER_ENDPOINT");
  const region = need("AWS_REGION");
  const signer = new DsqlSigner({
    hostname,
    region,
    credentials: awsCredentialsProvider({ roleArn: need("AWS_ROLE_ARN"), clientConfig: { region } }),
  });
  return new pg.Pool({
    host: hostname,
    port: 5432,
    user: "admin",
    database: "postgres",
    ssl: true,
    // A function the pool calls for each new connection, so no password lives
    // longer than the login token it is.
    password: () => signer.getDbConnectAdminAuthToken(),
    max: 5,
    // A connection is let go before a function instance is frozen with it.
    idleTimeoutMillis: 10_000,
  }) as unknown as Pool;
}

// The one pool of the process, for the fleet's store and for sign-in. A
// global lets it outlive a hot reload.
const kept = globalThis as { dsqlPool?: Pool };
export const getDsqlPool = () => (kept.dsqlPool ??= dsqlPool());
