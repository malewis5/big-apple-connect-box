import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  foreignKey,
  index,
  integer,
  pgTable,
  text,
  timestamp,
  unique,
  uuid,
} from "drizzle-orm/pg-core";

export const auth_user = pgTable("auth_user", {
  id: uuid().defaultRandom().primaryKey(),
  name: text().notNull(),
  email: text().notNull(),
  emailVerified: boolean().notNull(),
  image: text(),
  createdAt: timestamp({ withTimezone: true }).default(sql`CURRENT_TIMESTAMP`).notNull(),
  updatedAt: timestamp({ withTimezone: true }).default(sql`CURRENT_TIMESTAMP`).notNull(),
}, (table) => [
  unique("auth_user_email_key").on(table.email),
]);

export const auth_session = pgTable("auth_session", {
  id: uuid().defaultRandom().primaryKey(),
  expiresAt: timestamp({ withTimezone: true }).notNull(),
  token: text().notNull(),
  createdAt: timestamp({ withTimezone: true }).default(sql`CURRENT_TIMESTAMP`).notNull(),
  updatedAt: timestamp({ withTimezone: true }).notNull(),
  ipAddress: text(),
  userAgent: text(),
  userId: uuid().notNull(),
}, (table) => [
  index("auth_session_userId_idx").on(table.userId),
  foreignKey({ name: "auth_session_userId_fkey", columns: [table.userId], foreignColumns: [auth_user.id] }).onDelete("cascade"),
  unique("auth_session_token_key").on(table.token),
]);

export const auth_account = pgTable("auth_account", {
  id: uuid().defaultRandom().primaryKey(),
  accountId: text().notNull(),
  providerId: text().notNull(),
  userId: uuid().notNull(),
  accessToken: text(),
  refreshToken: text(),
  idToken: text(),
  accessTokenExpiresAt: timestamp({ withTimezone: true }),
  refreshTokenExpiresAt: timestamp({ withTimezone: true }),
  scope: text(),
  password: text(),
  createdAt: timestamp({ withTimezone: true }).default(sql`CURRENT_TIMESTAMP`).notNull(),
  updatedAt: timestamp({ withTimezone: true }).notNull(),
}, (table) => [
  index("auth_account_userId_idx").on(table.userId),
  foreignKey({ name: "auth_account_userId_fkey", columns: [table.userId], foreignColumns: [auth_user.id] }).onDelete("cascade"),
]);

export const auth_verification = pgTable("auth_verification", {
  id: uuid().defaultRandom().primaryKey(),
  identifier: text().notNull(),
  value: text().notNull(),
  expiresAt: timestamp({ withTimezone: true }).notNull(),
  createdAt: timestamp({ withTimezone: true }).default(sql`CURRENT_TIMESTAMP`).notNull(),
  updatedAt: timestamp({ withTimezone: true }).default(sql`CURRENT_TIMESTAMP`).notNull(),
}, (table) => [
  index("auth_verification_identifier_idx").on(table.identifier),
]);

export const auth_rate_limit = pgTable("auth_rate_limit", {
  id: uuid().defaultRandom().primaryKey(),
  key: text().notNull(),
  count: integer().notNull(),
  lastRequest: bigint({ mode: "number" }).notNull(),
}, (table) => [
  unique("auth_rate_limit_key_key").on(table.key),
]);
