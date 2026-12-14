import { IMigration } from "../types/IMigration";

// ---------------------------------------------------------------------
// Financial Plans - Personal / Business ownership
//
// Registered and applied to the live database 2026-12-14 with the user's
// explicit approval (app closed, verified backup in
// pre-migration-058-backups).
//
// Adds the authoritative ownership of a plan:
//   finance_type        PERSONAL | BUSINESS, or NULL = Unclassified
//   business_entity_id  the owning Business Entity (BUSINESS only)
//
// ALTER-only, no table rebuild and NO backfill: every existing row -
// including soft-deleted ones - stays NULL / NULL, i.e. Unclassified /
// Needs Review, until the user assigns it explicitly. Ownership is never
// inferred from linked accounts, categories, goals, transactions or the
// plan name.
//
// The CHECK on business_entity_id enforces the pairing at the database
// level: a Business plan needs an entity, a Personal or Unclassified plan
// must not have one. It uses IS rather than = so a NULL finance_type can
// never make the whole CHECK evaluate to NULL (which SQLite treats as a
// pass). (No semicolons in these comments: the migration
// engine splits the SQL on them.)
// ---------------------------------------------------------------------
export const FinancialPlanOwnershipMigration: IMigration = {
    version: 58,
    name: "Financial Plan Ownership",
    sql: `
ALTER TABLE financial_plans
ADD COLUMN finance_type TEXT
    CHECK (finance_type IS NULL OR finance_type IN ('PERSONAL', 'BUSINESS'));

ALTER TABLE financial_plans
ADD COLUMN business_entity_id TEXT
    REFERENCES business_entities(id)
    CHECK (
        (finance_type IS 'BUSINESS' AND business_entity_id IS NOT NULL)
        OR (
            (finance_type IS NULL OR finance_type IS 'PERSONAL')
            AND business_entity_id IS NULL
        )
    );

CREATE INDEX IF NOT EXISTS idx_financial_plans_ownership
ON financial_plans(finance_type, business_entity_id);
`,
};
