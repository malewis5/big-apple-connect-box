import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { after } from "node:test";

// Each test file gets a private cluster. No TCP listener, credentials, or
// connection to the application's DATABASE_URL, even on a developer machine.
export function temporaryPostgres(bin: string): string {
  const dir = mkdtempSync("/tmp/bac-proof.");
  const data = join(dir, "db");
  const run = (tool: string, args: string[]) =>
    execFileSync(join(bin, tool), args, {
      env: {
        HOME: dir,
        LC_ALL: "C",
        PATH: "/usr/bin:/bin",
        NODE_ENV: "test",
      },
    });
  after(() => {
    if (existsSync(join(data, "postmaster.pid")))
      run("pg_ctl", ["-D", data, "-m", "fast", "-w", "stop"]);
    rmSync(dir, { recursive: true });
  });
  run("initdb", [
    "-D",
    data,
    "-U",
    "proof",
    "--auth-local=trust",
    "--auth-host=reject",
    "--no-locale",
    "--encoding=UTF8",
    "--no-sync",
  ]);
  run("pg_ctl", [
    "-D",
    data,
    "-l",
    join(dir, "log"),
    "-o",
    `-F -c listen_addresses='' -k ${dir} -p 55432`,
    "-w",
    "start",
  ]);
  return `postgresql://proof@localhost:55432/postgres?host=${dir}`;
}

export function testDatabaseURL() {
  const bin = process.env.BAC_TEST_POSTGRES_BIN;
  return bin ? temporaryPostgres(bin) : process.env.TEST_DATABASE_URL;
}
