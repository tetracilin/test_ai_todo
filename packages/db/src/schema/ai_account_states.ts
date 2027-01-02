import { sql } from "drizzle-orm";
import { check, index, integer, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { companies } from "./companies.js";
import { companySecrets } from "./company_secrets.js";

export const AI_ACCOUNT_AUTH_TYPES = ["cli_login", "api_key", "custom_endpoint"] as const;
export const AI_ACCOUNT_STATES = ["works", "login_refused", "limit_reached", "not_reachable"] as const;

/**
 * Last known state of one AI provider account of a company. One row per checked
 * subject: either a stored secret (secret_id) or a provider-managed home
 * (managed_home_key), never both and never neither.
 */
export const aiAccountStates = pgTable(
  "ai_account_states",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
    secretId: uuid("secret_id").references(() => companySecrets.id, { onDelete: "cascade" }),
    managedHomeKey: text("managed_home_key"),
    providerKey: text("provider_key").notNull(),
    authType: text("auth_type").notNull(),
    baseUrl: text("base_url"),
    state: text("state").notNull(),
    reasonCode: text("reason_code"),
    checkedVersion: integer("checked_version"),
    lastCheckedAt: timestamp("last_checked_at", { withTimezone: true }).notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    companyIdx: index("ai_account_states_company_idx").on(table.companyId),
    secretUq: uniqueIndex("ai_account_states_secret_uq").on(table.secretId),
    companyHomeUq: uniqueIndex("ai_account_states_company_home_uq").on(table.companyId, table.managedHomeKey),
    authTypeCheck: check(
      "ai_account_states_auth_type_check",
      sql`${table.authType} in ('cli_login', 'api_key', 'custom_endpoint')`,
    ),
    stateCheck: check(
      "ai_account_states_state_check",
      sql`${table.state} in ('works', 'login_refused', 'limit_reached', 'not_reachable')`,
    ),
    subjectCheck: check(
      "ai_account_states_subject_check",
      sql`(${table.secretId} is null) <> (${table.managedHomeKey} is null)`,
    ),
  }),
);
