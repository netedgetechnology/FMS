import { IMigration } from "../types/IMigration";

// ---------------------------------------------------------------------
// Budgets Phase A4 (D7) - refund links.
//
// transactions.refund_of_transaction_id: on an INCOME transaction that
// is a refund, the id of the original EXPENSE it refunds. NULL for every
// other transaction - ordinary income is never a refund without this
// explicit link, and nothing sets it automatically (imports never do).
//
// Additive only: one nullable column (every existing row gets NULL, so
// nothing changes for existing data) and one index for looking up the
// refunds of an expense. No existing column, row, index or table is
// changed. Transactions are only ever soft-deleted, so the REFERENCES
// clause can never block an existing workflow.
//
// The rules (income only, linked to a live expense in the same currency,
// cumulative refunds never above the original amount) are enforced by
// TransactionService (transactions/services/refundLink.ts); the Budgets
// engine applies a refund to the original's category / entity /
// currency in the period of the refund's own date.
//
// Registered 2026-11-17 after the user approved the live migration. The
// refund-link code still checks that the column exists, so a database
// that has not run 056 keeps working with the feature off.
//
// Rollback (app closed, SQLite >= 3.35):
//   DROP INDEX IF EXISTS idx_transactions_refund_of
//   ALTER TABLE transactions DROP COLUMN refund_of_transaction_id
//   DELETE FROM schema_version WHERE version = 56
// and remove this migration from registry.ts.
// ---------------------------------------------------------------------

export const TransactionRefundLinkMigration: IMigration = {
    version: 56,
    name: "transaction_refund_link",
    sql: `
ALTER TABLE transactions
ADD COLUMN refund_of_transaction_id TEXT REFERENCES transactions(id);

CREATE INDEX IF NOT EXISTS idx_transactions_refund_of
ON transactions(refund_of_transaction_id)
`,
};
