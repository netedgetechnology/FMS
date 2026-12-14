import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";

import { TransactionRefundLinkMigration as migration } from "./056_transaction_refund_link";
import { migrations } from "./registry";

function run(db: DatabaseSync, sql: string): void {
    for (const statement of sql.split(";").map(part => part.trim()).filter(Boolean)) {
        if (!/^PRAGMA\s+foreign_keys\s*=\s*ON\s*$/i.test(statement)) db.exec(statement);
    }
}

// In-memory only: this never opens a file, let alone the live database.
// Built from the registry (schema 55) - foreign keys ON, as in the app.
function databaseBefore(): DatabaseSync {
    const db = new DatabaseSync(":memory:", { enableForeignKeyConstraints: false });
    for (const item of migrations) {
        if (item.version < migration.version) run(db, item.sql);
    }
    db.exec("PRAGMA foreign_keys = ON");
    db.exec(`
        INSERT INTO accounts (id, name, account_type, opening_balance, currency_id) VALUES ('acc-1', 'Synthetic Bank', 'CURRENT', 0, 'INR');
        INSERT INTO transactions (id, account_id, payee, type, amount, transaction_date, status, is_imported, external_transaction_id)
            VALUES ('exp-1', 'acc-1', 'Shop', 'expense', 10000, '2026-11-05', 'CLEARED', 1, 'EXT-1');
        INSERT INTO transactions (id, account_id, payee, type, amount, transaction_date)
            VALUES ('inc-1', 'acc-1', 'Salary', 'income', 50000, '2026-11-30');
        INSERT INTO transactions (id, account_id, payee, type, amount, transaction_date, deleted_at)
            VALUES ('del-1', 'acc-1', 'Old', 'expense', 5, '2026-01-01', '2026-02-01');
    `);
    return db;
}

const columns = (db: DatabaseSync) =>
    db.prepare("SELECT name, type, \"notnull\", dflt_value, pk FROM pragma_table_info('transactions') ORDER BY cid").all();

describe("migration 056 - transactions.refund_of_transaction_id", () => {
    it("is registered once, right after 055 and before 057 (approved 2026-11-17)", () => {
        expect(migrations.filter(item => item.version === migration.version)).toEqual([migration]);
        const index = migrations.indexOf(migration);
        expect(migrations[index - 1]!.version).toBe(55);
        expect(migrations[index + 1]!.version).toBe(57);
    });

    it("is two statements the migration engine can run (no ';' inside one)", () => {
        const statements = migration.sql.split(";").map(part => part.trim()).filter(Boolean);
        expect(statements).toEqual([
            "ALTER TABLE transactions\nADD COLUMN refund_of_transaction_id TEXT REFERENCES transactions(id)",
            "CREATE INDEX IF NOT EXISTS idx_transactions_refund_of\nON transactions(refund_of_transaction_id)",
        ]);
    });

    it("adds one nullable column at the end, leaves every other column, and gives every existing row NULL", () => {
        const db = databaseBefore();
        const before = columns(db);
        const rowsBefore = db.prepare("SELECT * FROM transactions ORDER BY id").all();

        run(db, migration.sql);

        const after = columns(db);
        expect(after.slice(0, before.length)).toEqual(before);
        expect(after.slice(before.length)).toEqual([
            { name: "refund_of_transaction_id", type: "TEXT", notnull: 0, dflt_value: null, pk: 0 },
        ]);
        const rowsAfter = db.prepare("SELECT * FROM transactions ORDER BY id").all() as Array<Record<string, unknown>>;
        expect(rowsAfter.map(({ refund_of_transaction_id: _link, ...rest }) => rest)).toEqual(rowsBefore);
        expect(rowsAfter.every(row => row.refund_of_transaction_id === null)).toBe(true);
    });

    it("adds only its own index; every other table, index and the transactions DDL prefix are unchanged", () => {
        const db = databaseBefore();
        const others = () => db.prepare("SELECT type, name, sql FROM sqlite_master WHERE name NOT IN ('transactions', 'idx_transactions_refund_of') ORDER BY type, name").all();
        const before = others();

        run(db, migration.sql);

        expect(others()).toEqual(before);
        expect(db.prepare("SELECT name FROM sqlite_master WHERE name = 'idx_transactions_refund_of'").all()).toHaveLength(1);
        expect((db.prepare("SELECT * FROM pragma_foreign_key_list('transactions') WHERE \"from\" = 'refund_of_transaction_id'").get() as { table: string }).table).toBe("transactions");
    });

    it("accepts a link to an existing transaction, NULL, and refuses a link to a missing one (foreign keys ON)", () => {
        const db = databaseBefore();
        run(db, migration.sql);

        db.exec("UPDATE transactions SET refund_of_transaction_id = 'exp-1' WHERE id = 'inc-1'");
        expect(db.prepare("SELECT refund_of_transaction_id AS link FROM transactions WHERE id = 'inc-1'").get()).toEqual({ link: "exp-1" });
        db.exec("UPDATE transactions SET refund_of_transaction_id = NULL WHERE id = 'inc-1'");
        expect(() => db.exec("UPDATE transactions SET refund_of_transaction_id = 'no-such-txn' WHERE id = 'inc-1'")).toThrow(/FOREIGN KEY/);
    });

    it("soft-deleting a linked expense is unaffected (only an UPDATE of deleted_at)", () => {
        const db = databaseBefore();
        run(db, migration.sql);
        db.exec("UPDATE transactions SET refund_of_transaction_id = 'exp-1' WHERE id = 'inc-1'");

        expect(() => db.exec("UPDATE transactions SET deleted_at = '2026-12-01' WHERE id = 'exp-1'")).not.toThrow();
    });

    it("can be rolled back - DROP INDEX then DROP COLUMN restores the original columns and data", () => {
        const db = databaseBefore();
        const columnsBefore = columns(db);
        const rowsBefore = db.prepare("SELECT * FROM transactions ORDER BY id").all();
        const ddlBefore = db.prepare("SELECT sql FROM sqlite_master WHERE name = 'transactions'").get();

        run(db, migration.sql);
        db.exec("UPDATE transactions SET refund_of_transaction_id = 'exp-1' WHERE id = 'inc-1'");
        db.exec("DROP INDEX IF EXISTS idx_transactions_refund_of");
        db.exec("ALTER TABLE transactions DROP COLUMN refund_of_transaction_id");

        expect(columns(db)).toEqual(columnsBefore);
        expect(db.prepare("SELECT * FROM transactions ORDER BY id").all()).toEqual(rowsBefore);
        expect(db.prepare("SELECT sql FROM sqlite_master WHERE name = 'transactions'").get()).toEqual(ddlBefore);
    });
});
