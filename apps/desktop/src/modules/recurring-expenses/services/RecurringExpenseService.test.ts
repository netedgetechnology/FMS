import { DatabaseSync } from "node:sqlite";
import { beforeEach, describe, expect, it, vi } from "vitest";

// ---------------------------------------------------------------------
// RecurringExpenseService on a scratch in-memory database built from every
// registered migration plus 059 (never the app's DB). The repositories'
// real SQL runs against it through a node:sqlite fake of SQLiteProvider.
//
// The Rust command is replaced by `fakeApply` below - a deliberately small
// stand-in that writes the rows of the operations these tests use, with
// the generation staleness rule. The command's own rules are tested in
// src-tauri/src/recurring_expenses_tests.rs; here the subject is the
// service's planning and its live reading of payment state.
// ---------------------------------------------------------------------

let db: DatabaseSync;

const fakeProvider = {
    async execute(sql: string, binds: unknown[] = []) {
        db.prepare(sql).run(...(binds as never[]));
    },
    async select(sql: string, binds: unknown[] = []) {
        return db.prepare(sql).all(...(binds as never[]));
    },
};

vi.mock("@/core/database/engine/SQLiteProvider", () => ({
    SQLiteProvider: { getInstance: () => fakeProvider },
}));

vi.mock("@tauri-apps/api/core", () => ({
    invoke: () => {
        throw new Error("The Rust command is not available in unit tests.");
    },
}));

import { migrations } from "@/core/database/migrations/registry";
import { RecurringExpensesMigration } from "@/core/database/migrations/059_recurring_expenses";

import type {
    RecurringExpenseChangeOutcome,
    RecurringExpenseOperation,
} from "../repositories/recurringExpenseAtomic";

import {
    expenseFieldsError,
    RecurringExpenseService,
    RecurringGenerationError,
    recurringExpenseInputError,
    type RecurringExpenseInput,
} from "./RecurringExpenseService";

function statements(sql: string): string[] {
    return sql
        .split(";")
        .map(part => part.trim())
        .filter(part => part.length > 0 && !/^PRAGMA\s+foreign_keys\s*=\s*ON\s*$/i.test(part));
}

function freshDb(): DatabaseSync {
    const database = new DatabaseSync(":memory:", { enableForeignKeyConstraints: true });

    for (const migration of [...migrations.filter(migration => migration.version < RecurringExpensesMigration.version), RecurringExpensesMigration]) {
        for (const statement of statements(migration.sql)) {
            database.exec(statement);
        }
    }

    database.exec(`
        INSERT OR IGNORE INTO currencies (id, code, name, symbol) VALUES ('INR', 'INR', 'Indian Rupee', 'R');
        INSERT OR IGNORE INTO currencies (id, code, name, symbol) VALUES ('USD', 'USD', 'US Dollar', '$');
        INSERT INTO business_entities (id, name, currency_id) VALUES ('ent-a', 'Entity A', 'INR');
        INSERT INTO accounts (id, currency_id, name, account_type) VALUES ('acc-inr', 'INR', 'Bank', 'BANK');
    `);

    return database;
}

let operations: RecurringExpenseOperation[] = [];

/** Test-only stand-in for apply_recurring_expense_change_atomic. */
async function fakeApply(operation: RecurringExpenseOperation): Promise<RecurringExpenseChangeOutcome> {
    operations.push(operation);

    const insertOccurrences = (expenseId: string, rows: { id: string; sequence: number; scheduledDueDate: string; expectedAmount: number; currencyId: string }[]) => {
        for (const row of rows) {
            db.prepare(
                `INSERT INTO recurring_expense_occurrences
                   (id, recurring_expense_id, sequence, scheduled_due_date, due_date, expected_amount, currency_id)
                 VALUES (?, ?, ?, ?, ?, ?, ?)`
            ).run(row.id, expenseId, row.sequence, row.scheduledDueDate, row.scheduledDueDate, row.expectedAmount, row.currencyId);
        }

        return rows.length;
    };

    switch (operation.kind) {
        case "CREATE_EXPENSE": {
            const { fields, schedule } = operation;

            db.prepare(
                `INSERT INTO recurring_expenses
                   (id, name, description, category_id, subcategory_id, expected_amount, currency_id,
                    finance_type, business_entity_id, payment_account_id, notes, frequency, interval_unit,
                    interval_value, first_due_date, schedule_anchor_date, schedule_anchor_sequence,
                    schedule_anchor_day, end_date, reminder_enabled, reminder_days_before)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
            ).run(
                operation.expenseId, fields.name, fields.description, fields.categoryId, fields.subcategoryId,
                fields.expectedAmount, fields.currencyId, fields.financeType, fields.businessEntityId,
                fields.paymentAccountId, fields.notes, schedule.frequency, schedule.intervalUnit,
                schedule.intervalValue, operation.firstDueDate, schedule.scheduleAnchorDate,
                schedule.scheduleAnchorSequence, schedule.scheduleAnchorDay, schedule.endDate,
                fields.reminderEnabled ? 1 : 0, fields.reminderDaysBefore
            );

            return { insertedOccurrences: insertOccurrences(operation.expenseId, operation.occurrences), supersededOccurrences: 0, stale: false };
        }
        case "GENERATE_OCCURRENCES": {
            const last = db
                .prepare("SELECT MAX(sequence) AS n FROM recurring_expense_occurrences WHERE recurring_expense_id = ?")
                .get(operation.expenseId) as { n: number | null };

            if ((last.n ?? null) !== operation.expectedLastSequence) {
                return { insertedOccurrences: 0, supersededOccurrences: 0, stale: true };
            }

            return { insertedOccurrences: insertOccurrences(operation.expenseId, operation.occurrences), supersededOccurrences: 0, stale: false };
        }
        case "PAUSE":
            db.prepare("UPDATE recurring_expenses SET status = 'PAUSED', paused_at = ? WHERE id = ?").run(operation.pausedAt, operation.expenseId);
            return { insertedOccurrences: 0, supersededOccurrences: 0, stale: false };
        case "LINK_TRANSACTION": {
            const occurrence = db
                .prepare("SELECT recurring_expense_id FROM recurring_expense_occurrences WHERE id = ?")
                .get(operation.occurrenceId) as { recurring_expense_id: string };

            db.prepare(
                "INSERT INTO recurring_expense_payment_links (id, recurring_expense_id, occurrence_id, transaction_id) VALUES (?, ?, ?, ?)"
            ).run(operation.linkId, occurrence.recurring_expense_id, operation.occurrenceId, operation.transactionId);

            return { insertedOccurrences: 0, supersededOccurrences: 0, stale: false };
        }
        case "UNLINK_TRANSACTION":
            db.prepare(
                "UPDATE recurring_expense_payment_links SET unlinked_at = CURRENT_TIMESTAMP, unlink_reason = 'USER' WHERE id = ? AND unlinked_at IS NULL"
            ).run(operation.linkId);
            return { insertedOccurrences: 0, supersededOccurrences: 0, stale: false };
        default:
            // CHANGE_SCHEDULE / RESUME / ... are only captured here.
            return { insertedOccurrences: 0, supersededOccurrences: 0, stale: false };
    }
}

let idCounter = 0;

function service(today: string, apply = fakeApply): RecurringExpenseService {
    return new RecurringExpenseService({
        apply,
        newId: () => `id-${++idCounter}`,
        today: () => today,
    });
}

const INSURANCE: RecurringExpenseInput = {
    name: "  Medical Insurance  ",
    expectedAmount: 25_000,
    currencyId: "INR",
    financeType: "PERSONAL",
    frequency: "YEARLY",
    firstDueDate: "2027-01-15",
    reminderEnabled: true,
    reminderDaysBefore: 7,
};

function occurrenceRows(expenseId: string) {
    return db
        .prepare("SELECT sequence, scheduled_due_date AS due FROM recurring_expense_occurrences WHERE recurring_expense_id = ? ORDER BY sequence")
        .all(expenseId);
}

function addTransaction(id: string, amount: number, values: Record<string, unknown> = {}) {
    const row = {
        account_id: "acc-inr",
        payee: "Insurer",
        type: "expense",
        amount,
        transaction_date: "2027-01-10",
        status: "CLEARED",
        ...values,
    };
    const columns = Object.keys(row);

    db.prepare(
        `INSERT INTO transactions (id, ${columns.join(", ")}) VALUES (?, ${columns.map(() => "?").join(", ")})`
    ).run(id, ...(Object.values(row) as never[]));
}

beforeEach(() => {
    db = freshDb();
    operations = [];
    idCounter = 0;
});

// ---------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------

describe("validation", () => {
    it.each([
        ["a blank name", { name: "  " }, /name/],
        ["a zero amount", { expectedAmount: 0 }, /greater than zero/],
        ["Business without an entity", { financeType: "BUSINESS", businessEntityId: null }, /Business Entity/],
        ["Personal with an entity", { financeType: "PERSONAL", businessEntityId: "ent-a" }, /Personal expense/],
        ["no ownership", { financeType: "" }, /Personal or Business/],
        ["a reminder without a lead time", { reminderDaysBefore: null }, /reminded/],
        ["a reminder lead time of 0", { reminderDaysBefore: 0 }, /between 1 and 365/],
        ["a custom frequency without an interval", { frequency: "CUSTOM" }, /interval/],
        ["an impossible first due date", { firstDueDate: "2027-02-29" }, /first due date/],
        ["an end date before the first", { endDate: "2027-01-01" }, /end date/],
    ])("refuses %s and writes nothing", async (_label, values, message) => {
        const input = { ...INSURANCE, ...values } as RecurringExpenseInput;

        expect(recurringExpenseInputError(input)).toMatch(message);
        await expect(service("2026-12-15").create(input)).rejects.toThrow(message);
        expect(operations).toEqual([]);
    });

    it("accepts a Business expense with an entity, and a disabled reminder", () => {
        expect(expenseFieldsError({ ...INSURANCE, financeType: "BUSINESS", businessEntityId: "ent-a" })).toBeNull();
        expect(expenseFieldsError({ ...INSURANCE, reminderEnabled: false, reminderDaysBefore: null })).toBeNull();
    });
});

// ---------------------------------------------------------------------
// Create and generation
// ---------------------------------------------------------------------

describe("create", () => {
    it("sends one atomic CREATE with normalised fields and the next due cycle", async () => {
        const id = await service("2026-12-15").create({ ...INSURANCE, businessEntityId: "  " });

        expect(operations).toHaveLength(1);
        expect(operations[0]).toMatchObject({
            kind: "CREATE_EXPENSE",
            expenseId: id,
            firstDueDate: "2027-01-15",
            fields: { name: "Medical Insurance", financeType: "PERSONAL", businessEntityId: null, description: null },
            schedule: {
                frequency: "YEARLY",
                intervalUnit: "YEAR",
                intervalValue: 1,
                scheduleAnchorDate: "2027-01-15",
                scheduleAnchorSequence: 1,
                scheduleAnchorDay: null,
                endDate: null,
            },
            occurrences: [{ sequence: 1, scheduledDueDate: "2027-01-15", expectedAmount: 25_000, currencyId: "INR" }],
        });
    });

    it("creates every cycle already due (Option A) for a start date in the past", async () => {
        const id = await service("2027-04-20").create({
            ...INSURANCE,
            frequency: "MONTHLY",
            firstDueDate: "2027-01-31",
            reminderEnabled: false,
            reminderDaysBefore: null,
        });

        expect(occurrenceRows(id)).toEqual([
            { sequence: 1, due: "2027-01-31" },
            { sequence: 2, due: "2027-02-28" },
            { sequence: 3, due: "2027-03-31" },
            { sequence: 4, due: "2027-04-30" },
        ]);
    });
});

describe("generation across restarts", () => {
    it("never duplicates a cycle however often it runs, and keeps unpaid cycles", async () => {
        const id = await service("2026-12-15").create({ ...INSURANCE, frequency: "MONTHLY", firstDueDate: "2027-01-10" });

        // Many "app starts" (a new service each time), several passes per day.
        for (const today of ["2026-12-15", "2026-12-16", "2027-01-03", "2027-01-03", "2027-02-02", "2027-03-05", "2027-03-05"]) {
            await service(today).generateAll();
            await service(today).generateAll();
        }

        expect(occurrenceRows(id)).toEqual([
            { sequence: 1, due: "2027-01-10" },
            { sequence: 2, due: "2027-02-10" },
            { sequence: 3, due: "2027-03-10" },
            { sequence: 4, due: "2027-04-10" },
        ]);
    });

    it("re-plans after a stale outcome instead of writing twice", async () => {
        const id = await service("2026-12-15").create(INSURANCE);
        let calls = 0;

        // The first GENERATE answers stale (another pass won); the retry is planned afresh.
        const racing = async (operation: RecurringExpenseOperation) => {
            if (operation.kind === "GENERATE_OCCURRENCES" && calls++ === 0) {
                return { insertedOccurrences: 0, supersededOccurrences: 0, stale: true };
            }

            return await fakeApply(operation);
        };

        const inserted = await service("2027-01-15", racing).generateForExpense(id);

        expect(inserted).toBe(1);
        expect(occurrenceRows(id)).toEqual([
            { sequence: 1, due: "2027-01-15" },
            { sequence: 2, due: "2028-01-15" },
        ]);
    });

    it("generates nothing for a paused expense", async () => {
        const id = await service("2026-12-15").create({ ...INSURANCE, frequency: "MONTHLY" });

        await service("2026-12-15").pause(id);
        await service("2027-06-01").generateAll();

        expect(occurrenceRows(id)).toHaveLength(1);
    });
});

// ---------------------------------------------------------------------
// The payment synchronisation scenario, reading live state
// ---------------------------------------------------------------------

describe("payment synchronisation scenario (live reads over the real repositories)", () => {
    it("always reflects the current linked transactions", async () => {
        const today = "2027-01-05";
        const svc = service(today);
        const expenseId = await svc.create(INSURANCE);
        const [{ occurrence }] = await svc.getOccurrencesWithPayments(expenseId);
        const status = async () => (await svc.getOccurrencesWithPayments(expenseId))[0].payment;

        addTransaction("t-1", 10_000, { transaction_date: "2027-01-08" });
        addTransaction("t-2", 15_000, { transaction_date: "2027-01-12" });
        const snapshot = () => db.prepare("SELECT * FROM transactions ORDER BY id").all();

        const link1 = await svc.linkTransaction(occurrence.id, "t-1");
        expect(await status()).toMatchObject({ status: "PARTIALLY_PAID", paidAmount: 10_000, remainingAmount: 15_000 });

        const before = snapshot();
        await svc.linkTransaction(occurrence.id, "t-2");
        expect(snapshot()).toEqual(before); // linking never changes a transaction
        expect(await status()).toMatchObject({ status: "PAID", paidAmount: 25_000, remainingAmount: 0, paidOn: "2027-01-12" });

        db.exec("UPDATE transactions SET amount = 12000 WHERE id = 't-2'");
        expect(await status()).toMatchObject({ status: "PARTIALLY_PAID", paidAmount: 22_000, remainingAmount: 3_000 });

        db.exec("UPDATE transactions SET deleted_at = CURRENT_TIMESTAMP WHERE id = 't-2'");
        const afterDelete = await status();
        expect(afterDelete).toMatchObject({ status: "PARTIALLY_PAID", paidAmount: 10_000, remainingAmount: 15_000 });
        expect(afterDelete.lines.find(line => line.transactionId === "t-2")).toMatchObject({ counted: false, excludedReason: "TRANSACTION_DELETED" });

        await svc.unlinkTransaction(link1);
        expect(await status()).toMatchObject({ status: "UPCOMING", paidAmount: 0, remainingAmount: 25_000 });

        // Link history is kept: both links still listed, the first marked unlinked.
        const [row] = await svc.getOccurrencesWithPayments(expenseId);
        expect(row.links.map(link => [link.transactionId, link.unlinkedAt !== null])).toEqual([["t-1", true], ["t-2", false]]);

        // "Restart": a fresh service generating again creates nothing new.
        await service(today).generateAll();
        expect(occurrenceRows(expenseId)).toEqual([{ sequence: 1, due: "2027-01-15" }]);
    });

    it("counts a pending payment only once it clears, and deducts a cleared refund", async () => {
        const svc = service("2027-01-05");
        const expenseId = await svc.create(INSURANCE);
        const [{ occurrence }] = await svc.getOccurrencesWithPayments(expenseId);
        const status = async () => (await svc.getOccurrencesWithPayments(expenseId))[0].payment;

        addTransaction("t-1", 25_000, { status: "PENDING" });
        await svc.linkTransaction(occurrence.id, "t-1");
        expect(await status()).toMatchObject({ status: "UPCOMING", paidAmount: 0, pendingAmount: 25_000 });

        db.exec("UPDATE transactions SET status = 'CLEARED' WHERE id = 't-1'");
        expect(await status()).toMatchObject({ status: "PAID", paidAmount: 25_000, pendingAmount: 0 });

        addTransaction("r-1", 25_000, { type: "income", refund_of_transaction_id: "t-1", transaction_date: "2027-01-20" });
        expect(await status()).toMatchObject({ status: "UPCOMING", paidAmount: 0, refundedAmount: 25_000 });

        db.exec("UPDATE transactions SET deleted_at = CURRENT_TIMESTAMP WHERE id = 'r-1'");
        expect((await status()).status).toBe("PAID");
    });
});

// ---------------------------------------------------------------------
// Planning of schedule changes, resume and occurrence edits
// ---------------------------------------------------------------------

describe("schedule change planning", () => {
    it("reschedules from the next open cycle due today or later - overdue cycles are kept", async () => {
        const svc = service("2027-03-05");
        const expenseId = await svc.create({ ...INSURANCE, frequency: "MONTHLY", firstDueDate: "2027-01-10", reminderEnabled: false, reminderDaysBefore: null });
        const rows = await svc.getOccurrencesWithPayments(expenseId);

        addTransaction("t-1", 25_000);
        await svc.linkTransaction(rows[0].occurrence.id, "t-1"); // January paid

        operations = [];
        await svc.changeSchedule(expenseId, { dueDate: "2027-03-20", frequency: "QUARTERLY", expectedAmount: 30_000 });

        expect(operations).toHaveLength(1);
        expect(operations[0]).toMatchObject({
            kind: "CHANGE_SCHEDULE",
            // 10 Feb is overdue and unpaid: it stays. 10 Mar is the next open one.
            fromSequence: 3,
            expectedAmount: 30_000,
            schedule: {
                frequency: "QUARTERLY",
                intervalUnit: "MONTH",
                intervalValue: 3,
                scheduleAnchorDate: "2027-03-20",
                // Jan, Feb and the next one (Mar 10) are recorded: 1-3.
                scheduleAnchorSequence: 4,
            },
            occurrences: [{ sequence: 4, scheduledDueDate: "2027-03-20", expectedAmount: 30_000 }],
        });
    });

    it("honours an explicit fromSequence (e.g. to reschedule an overdue cycle too)", async () => {
        const svc = service("2027-03-05");
        const expenseId = await svc.create({ ...INSURANCE, frequency: "MONTHLY", firstDueDate: "2027-01-10", reminderEnabled: false, reminderDaysBefore: null });

        operations = [];
        await svc.changeSchedule(expenseId, { fromSequence: 2, dueDate: "2027-03-20", frequency: "MONTHLY" });

        expect(operations[0]).toMatchObject({ kind: "CHANGE_SCHEDULE", fromSequence: 2, expectedAmount: null });
    });

    it("refuses an invalid change before calling the command", async () => {
        const svc = service("2027-01-01");
        const expenseId = await svc.create(INSURANCE);

        operations = [];
        await expect(svc.changeSchedule(expenseId, { dueDate: "2027-02-30", frequency: "YEARLY" })).rejects.toThrow(/due date/);
        await expect(svc.changeSchedule(expenseId, { dueDate: "2027-02-01", frequency: "CUSTOM" })).rejects.toThrow(/interval/);
        await expect(svc.changeSchedule(expenseId, { dueDate: "2027-02-01", frequency: "YEARLY", expectedAmount: -1 })).rejects.toThrow(/greater than zero/);
        expect(operations).toEqual([]);
    });
});

describe("resume planning", () => {
    it("continues on the original cadence from today, renumbered after the recorded cycles", async () => {
        const expenseId = await service("2027-01-20").create({ ...INSURANCE, frequency: "MONTHLY", firstDueDate: "2027-01-31", reminderEnabled: false, reminderDaysBefore: null });

        await service("2027-01-20").pause(expenseId);
        operations = [];
        await service("2027-05-10").resume(expenseId);

        expect(operations[0]).toMatchObject({
            kind: "RESUME",
            schedule: { scheduleAnchorDate: "2027-05-31", scheduleAnchorSequence: 2, scheduleAnchorDay: null },
            occurrences: [{ sequence: 2, scheduledDueDate: "2027-05-31" }],
        });
    });

    it("resumes on a chosen date", async () => {
        const expenseId = await service("2027-01-20").create({ ...INSURANCE, frequency: "MONTHLY", firstDueDate: "2027-01-31", reminderEnabled: false, reminderDaysBefore: null });

        await service("2027-01-20").pause(expenseId);
        operations = [];
        await service("2027-05-10").resume(expenseId, { dueDate: "2027-06-05" });

        expect(operations[0]).toMatchObject({
            kind: "RESUME",
            schedule: { scheduleAnchorDate: "2027-06-05", scheduleAnchorSequence: 2 },
        });
    });
});

describe("occurrence edits", () => {
    it("validates before calling the command", async () => {
        const svc = service("2027-01-01");

        await expect(svc.updateOccurrence("occ", { dueDate: "2027-02-30" })).rejects.toThrow(/due date/);
        await expect(svc.updateOccurrence("occ", { expectedAmount: 0 })).rejects.toThrow(/greater than zero/);
        expect(operations).toEqual([]);

        await svc.updateOccurrence("occ", { dueDate: "2027-02-01" });
        expect(operations[0]).toEqual({
            kind: "UPDATE_OCCURRENCE",
            occurrenceId: "occ",
            dueDate: "2027-02-01",
            expectedAmount: null,
            updateNotes: false,
            notes: null,
        });
    });
});

describe("L1. generation is isolated per expense", () => {
    it("one expense failing never stops the others; the failure is reported and retried", async () => {
        const create = (name: string, firstDueDate: string) =>
            service("2027-01-01").create({ ...INSURANCE, name, frequency: "MONTHLY", firstDueDate });
        const a = await create("Gym", "2027-01-15");
        const b = await create("Rent", "2027-01-20");
        const c = await create("Phone", "2027-01-25");
        const before = { a: occurrenceRows(a).length, b: occurrenceRows(b).length, c: occurrenceRows(c).length };

        let failFor: string | null = b;
        const flaky = async (operation: RecurringExpenseOperation): Promise<RecurringExpenseChangeOutcome> => {
            if (operation.kind === "GENERATE_OCCURRENCES" && operation.expenseId === failFor) {
                throw new Error("database is locked");
            }
            return await fakeApply(operation);
        };

        const error = await service("2027-06-01", flaky).generateAll().catch((caught: unknown) => caught);

        expect(error).toBeInstanceOf(RecurringGenerationError);
        expect((error as RecurringGenerationError).failures).toEqual([
            { expenseId: b, expenseName: "Rent", message: "database is locked" },
        ]);
        expect((error as RecurringGenerationError).message).toContain("Rent (database is locked)");
        // The others generated their cycles regardless.
        expect(occurrenceRows(a).length).toBeGreaterThan(before.a);
        expect(occurrenceRows(c).length).toBeGreaterThan(before.c);
        expect(occurrenceRows(b).length).toBe(before.b);

        // Retried on the next call.
        failFor = null;
        await expect(service("2027-06-01", flaky).generateAll()).resolves.toMatchObject({ expenses: 3 });
        expect(occurrenceRows(b).length).toBe(occurrenceRows(a).length);
    });
});

describe("M2. a currency change is sent with the user's choice", () => {
    it("passes the choice to the command, never an 'apply to upcoming' sequence with it", async () => {
        const id = await service("2027-01-01").create(INSURANCE);
        const sent: RecurringExpenseOperation[] = [];
        const capture = async (operation: RecurringExpenseOperation) => {
            sent.push(operation);
            return await fakeApply(operation);
        };

        await service("2027-01-01", capture).update(
            id,
            { ...INSURANCE, currencyId: "USD", expectedAmount: 300 },
            { currencyChange: "UPCOMING_ONLY" }
        );

        expect(sent).toEqual([expect.objectContaining({ kind: "UPDATE_EXPENSE", currencyChange: "UPCOMING_ONLY", applyToOpenFromSequence: null })]);
    });
});
