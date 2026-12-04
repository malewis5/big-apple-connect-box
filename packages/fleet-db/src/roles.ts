import {
  executeSqlScript,
  MIGRATIONS_TABLE,
  type SqlExecutor,
} from "./migrations.js";

export const DEFAULT_ADMIN_ROLE = "bac_fleet_admin";
export const DEFAULT_CHECKIN_ROLE = "bac_checkin";

export const ALL_DOMAIN_TABLES = [
  "enrollment_windows",
  "pending_enrollments",
  "releases",
  "channels",
  "devices",
  "rollouts",
  "update_attempts",
  "device_runtime",
  "device_events",
  "checkins",
  "alerts",
  "audit_log",
] as const;

export type DomainTableName = (typeof ALL_DOMAIN_TABLES)[number];

export const IDENTITY_TABLES = [
  "device_events",
  "checkins",
  "audit_log",
] as const;

export const CHECKIN_IDENTITY_TABLES = ["device_events", "checkins"] as const;

/**
 * Least-privilege table-level grant matrix for the restricted `apps/checkin` role.
 *
 * Explicitly omitted (no privileges at all): `alerts`, `audit_log`, `_fleet_db_migrations`.
 * Explicitly no `DELETE` on any table (including `pending_enrollments`).
 */
export const CHECKIN_ROLE_GRANTS = {
  selectOnly: [
    "enrollment_windows",
    "devices",
    "releases",
    "channels",
    "rollouts",
  ] as const,
  selectInsert: [
    "pending_enrollments",
    "checkins",
    "device_events",
  ] as const,
  selectInsertUpdate: ["device_runtime", "update_attempts"] as const,
  noAccess: ["alerts", "audit_log"] as const,
} as const;

export interface RoleSetupOptions {
  /** Role used by `apps/fleet` (full CRUD on all 12 domain tables). Defaults to `bac_fleet_admin`. */
  adminRole?: string;
  /** Optional login password for the admin role (omit for in-process `SET ROLE` tests). */
  adminPassword?: string;
  /** Restricted role used by `apps/checkin`. Defaults to `bac_checkin`. */
  checkinRole?: string;
  /** Optional login password for the checkin role (omit for in-process `SET ROLE` tests). */
  checkinPassword?: string;
  /** Schema holding the fleet tables. Defaults to `public`. */
  schemaName?: string;
  /** Set to false if `apps/fleet` connects as the Neon database owner and does not need a separate admin role created. */
  provisionAdminRole?: boolean;
}

const PG_IDENTIFIER_RE = /^[a-z_][a-z0-9_]{0,62}$/;

export function assertValidPgIdentifier(name: string, label: string): string {
  if (!PG_IDENTIFIER_RE.test(name)) {
    throw new Error(
      `Invalid PostgreSQL identifier for ${label}: ${JSON.stringify(name)} (must match ${PG_IDENTIFIER_RE.source})`,
    );
  }
  return name;
}

function quoteLiteral(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

function quoteIdent(ident: string): string {
  return `"${ident.replace(/"/g, '""')}"`;
}

function qualTable(schema: string, table: string): string {
  return `${quoteIdent(schema)}.${quoteIdent(table)}`;
}

function renderEnsureRoleBlock(roleName: string, password?: string): string {
  const safeRole = assertValidPgIdentifier(roleName, "role");
  const lines = [
    `DO $$`,
    `BEGIN`,
    `  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = ${quoteLiteral(safeRole)}) THEN`,
    `    CREATE ROLE ${quoteIdent(safeRole)} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION;`,
    `  END IF;`,
    `END`,
    `$$;`,
  ];

  if (password !== undefined) {
    if (password.length === 0) {
      throw new Error(`Password for role ${safeRole} must not be empty`);
    }
    lines.push(
      `ALTER ROLE ${quoteIdent(safeRole)} WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION PASSWORD ${quoteLiteral(password)};`,
    );
  }

  return lines.join("\n");
}

function renderGrantIdentitySequencesBlock(
  schemaName: string,
  roleName: string,
  tables: readonly string[],
): string {
  const tableLiterals = tables.map((t) => quoteLiteral(`${schemaName}.${t}`)).join(", ");
  return [
    `DO $$`,
    `DECLARE`,
    `  tbl TEXT;`,
    `  seq_name TEXT;`,
    `BEGIN`,
    `  FOREACH tbl IN ARRAY ARRAY[${tableLiterals}] LOOP`,
    `    seq_name := pg_get_serial_sequence(tbl, 'id');`,
    `    IF seq_name IS NOT NULL THEN`,
    `      EXECUTE format('GRANT USAGE, SELECT ON SEQUENCE %s TO %I', seq_name, ${quoteLiteral(roleName)});`,
    `    END IF;`,
    `  END LOOP;`,
    `END`,
    `$$;`,
  ].join("\n");
}

function renderRevokeIdentitySequencesBlock(
  schemaName: string,
  roleName: string,
  tables: readonly string[],
): string {
  const tableLiterals = tables.map((t) => quoteLiteral(`${schemaName}.${t}`)).join(", ");
  return [
    `DO $$`,
    `DECLARE`,
    `  tbl TEXT;`,
    `  seq_name TEXT;`,
    `BEGIN`,
    `  FOREACH tbl IN ARRAY ARRAY[${tableLiterals}] LOOP`,
    `    seq_name := pg_get_serial_sequence(tbl, 'id');`,
    `    IF seq_name IS NOT NULL THEN`,
    `      EXECUTE format('REVOKE ALL ON SEQUENCE %s FROM %I', seq_name, ${quoteLiteral(roleName)});`,
    `    END IF;`,
    `  END LOOP;`,
    `END`,
    `$$;`,
  ].join("\n");
}

/**
 * Renders idempotent SQL that creates the fleet roles (via SQL `CREATE ROLE`,
 * never Neon Console/API) and applies exact table-level least-privilege grants.
 */
export function renderRoleSetupSql(options: RoleSetupOptions = {}): string {
  const schemaName = assertValidPgIdentifier(
    options.schemaName ?? "public",
    "schemaName",
  );
  const adminRole = assertValidPgIdentifier(
    options.adminRole ?? DEFAULT_ADMIN_ROLE,
    "adminRole",
  );
  const checkinRole = assertValidPgIdentifier(
    options.checkinRole ?? DEFAULT_CHECKIN_ROLE,
    "checkinRole",
  );
  const provisionAdminRole = options.provisionAdminRole ?? true;

  if (provisionAdminRole && adminRole === checkinRole) {
    throw new Error("adminRole and checkinRole must be distinct roles");
  }

  const allTablesList = ALL_DOMAIN_TABLES.map((t) =>
    qualTable(schemaName, t),
  ).join(", ");
  const adminDeletableTablesList = ALL_DOMAIN_TABLES.filter(
    (t) => t !== "pending_enrollments",
  )
    .map((t) => qualTable(schemaName, t))
    .join(", ");
  const selectOnlyList = CHECKIN_ROLE_GRANTS.selectOnly
    .map((t) => qualTable(schemaName, t))
    .join(", ");
  const selectInsertList = CHECKIN_ROLE_GRANTS.selectInsert
    .map((t) => qualTable(schemaName, t))
    .join(", ");
  const selectInsertUpdateList = CHECKIN_ROLE_GRANTS.selectInsertUpdate
    .map((t) => qualTable(schemaName, t))
    .join(", ");

  const blocks: string[] = [
    "-- Revoke any default PUBLIC table privileges on fleet domain tables.",
    `REVOKE ALL ON TABLE ${allTablesList} FROM PUBLIC;`,
    `DO $$`,
    `BEGIN`,
    `  IF to_regclass(${quoteLiteral(`${schemaName}.${MIGRATIONS_TABLE}`)}) IS NOT NULL THEN`,
    `    EXECUTE format('REVOKE ALL ON TABLE %I.%I FROM PUBLIC', ${quoteLiteral(schemaName)}, ${quoteLiteral(MIGRATIONS_TABLE)});`,
    `  END IF;`,
    `END`,
    `$$;`,
  ];

  if (provisionAdminRole) {
    blocks.push(
      `-- Provision apps/fleet admin role (${adminRole})`,
      `-- pending_enrollments omits DELETE so approving/rejecting always transitions status and never frees UNIQUE(window_id).`,
      renderEnsureRoleBlock(adminRole, options.adminPassword),
      `GRANT USAGE ON SCHEMA ${quoteIdent(schemaName)} TO ${quoteIdent(adminRole)};`,
      `REVOKE ALL ON TABLE ${allTablesList} FROM ${quoteIdent(adminRole)};`,
      `GRANT SELECT, INSERT, UPDATE ON TABLE ${allTablesList} TO ${quoteIdent(adminRole)};`,
      `GRANT DELETE ON TABLE ${adminDeletableTablesList} TO ${quoteIdent(adminRole)};`,
      renderGrantIdentitySequencesBlock(schemaName, adminRole, IDENTITY_TABLES),
      `DO $$`,
      `BEGIN`,
      `  IF to_regclass(${quoteLiteral(`${schemaName}.${MIGRATIONS_TABLE}`)}) IS NOT NULL THEN`,
      `    EXECUTE format('GRANT SELECT ON TABLE %I.%I TO %I', ${quoteLiteral(schemaName)}, ${quoteLiteral(MIGRATIONS_TABLE)}, ${quoteLiteral(adminRole)});`,
      `  END IF;`,
      `END`,
      `$$;`,
    );
  }

  blocks.push(
    `-- Provision restricted apps/checkin role (${checkinRole})`,
    renderEnsureRoleBlock(checkinRole, options.checkinPassword),
    `GRANT USAGE ON SCHEMA ${quoteIdent(schemaName)} TO ${quoteIdent(checkinRole)};`,
    `REVOKE ALL ON TABLE ${allTablesList} FROM ${quoteIdent(checkinRole)};`,
    renderRevokeIdentitySequencesBlock(schemaName, checkinRole, IDENTITY_TABLES),
    `DO $$`,
    `BEGIN`,
    `  IF to_regclass(${quoteLiteral(`${schemaName}.${MIGRATIONS_TABLE}`)}) IS NOT NULL THEN`,
    `    EXECUTE format('REVOKE ALL ON TABLE %I.%I FROM %I', ${quoteLiteral(schemaName)}, ${quoteLiteral(MIGRATIONS_TABLE)}, ${quoteLiteral(checkinRole)});`,
    `  END IF;`,
    `END`,
    `$$;`,
    `GRANT SELECT ON TABLE ${selectOnlyList} TO ${quoteIdent(checkinRole)};`,
    `GRANT SELECT, INSERT ON TABLE ${selectInsertList} TO ${quoteIdent(checkinRole)};`,
    `GRANT SELECT, INSERT, UPDATE ON TABLE ${selectInsertUpdateList} TO ${quoteIdent(checkinRole)};`,
    renderGrantIdentitySequencesBlock(
      schemaName,
      checkinRole,
      CHECKIN_IDENTITY_TABLES,
    ),
  );

  return `${blocks.join("\n\n")}\n`;
}

export async function applyRoleSetup(
  executor: SqlExecutor,
  options: RoleSetupOptions = {},
): Promise<void> {
  const sql = renderRoleSetupSql(options);
  await executeSqlScript(executor, sql);
}
