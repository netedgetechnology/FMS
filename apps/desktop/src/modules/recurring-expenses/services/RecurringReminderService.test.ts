import { DatabaseSync } from "node:sqlite";
import { beforeEach, describe, expect, it, vi } from "vitest";

// ---------------------------------------------------------------------
// Phase 5 - RecurringReminderService end to end on a scratch in-memory
// database built from every registered migration plus 059 and 060 (never
// the app's DB). The real repositories and the real live payment
// calculation run against it through a node:sqlite fake of SQLiteProvider.
//
// The Rust command is replaced by `applyChanges` below: a test-only
// stand-in running the SAME guarded statements as
// src-tauri/src/notifications.rs (whose own tests cover it there).
// ---------------------------------------------------------------------

let db: DatabaseSync;

const fakeProvider = {
    async execute(sql: string, binds: unknown[] = []) {
        db.prepare(sql).run(...(binds as never[]));
    },
    async select(sql: string, binds: unknown[] = []) {
        // Yield first, so two checks really interleave (concurrency test).
        await new Promise(resolve => setTimeout(resolve, 0));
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
import { NotificationsMigration } from "@/core/database/migrations/060_notifications";
import { NotificationRepository } from "@/modules/notifications/repositories/NotificationRepository";
import type { NotificationChange, NotificationOutcome } from "@/modules/notifications/types";

import type { RecurringExpenseOperation } from "../repositories/recurringExpenseAtomic";

import { RecurringExpenseService } from "./RecurringExpenseService";
import { RecurringReminderService } from "./RecurringReminderService";

function statements(sql: string): string[] {
    return sql
        .split(";")
        .map(part => part.trim())
        .filter(part => part.length > 0 && !/^PRAGMA\s+foreign_keys\s*=\s*ON\s*$/i.test(part));
}

function freshDb(withNotifications = true): DatabaseSync {
    const database = new DatabaseSync(":memory:", { enableForeignKeyConstraints: true });

    for (const migration of [...migrations.filter(migration => migration.version < RecurringExpensesMigration.version), RecurringExpensesMigration, ...(withNotifications ? [NotificationsMigration] : [])]) {
        for (const statement of statements(migration.sql)) {
            database.exec(statement);
        }
    }

    database.exec(`
        INSERT OR IGNORE INTO currencies (id, code, name, symbol) VALUES ('INR', 'INR', 'Indian Rupee', 'R');
        INSERT INTO accounts (id, currency_id, name, account_type) VALUES ('acc-inr', 'INR', 'Bank', 'BANK');
    `);

    return database;
}

let clock = 0;
const now = () => `2027-01-01T00:00:${String(++clock).padStart(2, "0")}.000Z`;

/** Test-only stand-in for apply_notification_changes_atomic (same guarded SQL). */
async function applyChanges(changes: readonly NotificationChange[]): Promise<NotificationOutcome> {
    const out: NotificationOutcome = { created: [], reactivated: [], updated: 0, resolved: 0, read: 0 };
    const t = now();
    const event = (id: string, kind: string, reason: string | null = null) =>
        db.prepare("INSERT INTO notification_events (notification_id, event, reason, occurred_at) VALUES (?, ?, ?, ?)").run(id, kind, reason, t);
    const idOf = (key: string) => (db.prepare("SELECT id FROM notifications WHERE dedup_key = ?").get(key) as { id: string }).id;

    db.exec("BEGIN");
    try {
        for (const c of changes) {
            switch (c.op) {
                case "CREATE": {
                    const r = db.prepare(
                        `INSERT INTO notifications (id, source, kind, dedup_key, severity, title, message, entity_type, entity_id, group_id,
                           link_path, condition_date, payload, activation_count, first_triggered_at, last_triggered_at, created_at, updated_at)
                         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?) ON CONFLICT(dedup_key) DO NOTHING`
                    ).run(c.id, c.source, c.kind, c.dedupKey, c.severity, c.title, c.message, c.entityType, c.entityId, c.groupId, c.linkPath, c.conditionDate, c.payload, t, t, t, t);
                    if (Number(r.changes) === 1) {
                        event(c.id, "CREATED");
                        out.created.push(c.id);
                    }
                    break;
                }
                case "REACTIVATE": {
                    const r = db.prepare(
                        `UPDATE notifications SET kind = ?, severity = ?, title = ?, message = ?, link_path = ?, condition_date = ?, payload = ?,
                           resolved_at = NULL, resolution_reason = NULL, read_at = NULL, activation_count = activation_count + 1,
                           last_triggered_at = ?, updated_at = ? WHERE dedup_key = ? AND resolved_at IS NOT NULL`
                    ).run(c.kind, c.severity, c.title, c.message, c.linkPath, c.conditionDate, c.payload, t, t, c.dedupKey);
                    if (Number(r.changes) === 1) {
                        const id = idOf(c.dedupKey);
                        event(id, "REACTIVATED");
                        out.reactivated.push(id);
                    }
                    break;
                }
                case "UPDATE_CONTENT": {
                    const r = db.prepare(
                        `UPDATE notifications SET severity = ?, title = ?, message = ?, link_path = ?, condition_date = ?, payload = ?, updated_at = ?
                         WHERE dedup_key = ? AND resolved_at IS NULL AND (severity IS NOT ? OR title IS NOT ? OR message IS NOT ?
                           OR link_path IS NOT ? OR condition_date IS NOT ? OR payload IS NOT ?)`
                    ).run(c.severity, c.title, c.message, c.linkPath, c.conditionDate, c.payload, t, c.dedupKey, c.severity, c.title, c.message, c.linkPath, c.conditionDate, c.payload);
                    out.updated += Number(r.changes);
                    break;
                }
                case "RESOLVE": {
                    const r = db.prepare("UPDATE notifications SET resolved_at = ?, resolution_reason = ?, updated_at = ? WHERE dedup_key = ? AND resolved_at IS NULL").run(t, c.reason, t, c.dedupKey);
                    if (Number(r.changes) === 1) {
                        event(idOf(c.dedupKey), "RESOLVED", c.reason);
                        out.resolved += 1;
                    }
                    break;
                }
                case "MARK_READ": {
                    const r = db.prepare("UPDATE notifications SET read_at = ?, updated_at = ? WHERE id = ? AND read_at IS NULL").run(t, t, c.id);
                    if (Number(r.changes) === 1) {
                        event(c.id, "READ");
                        out.read += 1;
                    }
                    break;
                }
                case "MARK_ALL_READ": {
                    db.prepare("INSERT INTO notification_events (notification_id, event, reason, occurred_at) SELECT id, 'READ', 'ALL', ? FROM notifications WHERE read_at IS NULL").run(t);
                    out.read += Number(db.prepare("UPDATE notifications SET read_at = ?, updated_at = ? WHERE read_at IS NULL").run(t, t).changes);
                    break;
                }
            }
        }
        db.exec("COMMIT");
    } catch (error) {
        db.exec("ROLLBACK");
        throw error;
    }

    return out;
}

const applied: (readonly NotificationChange[])[] = [];
/** Test hook: throw on these (1-based) apply calls - an interrupted run. */
const failOnCalls = new Set<number>();
let applyCalls = 0;

async function recordingApply(changes: readonly NotificationChange[]) {
    applyCalls += 1;
    // The command's own limit (notifications.rs MAX_CHANGES).
    if (changes.length > 5_000) {
        throw new Error("NOTIFICATIONS_REFUSED: At most 5000 notification changes at once.");
    }
    if (failOnCalls.has(applyCalls)) {
        throw new Error("injected failure");
    }
    applied.push(changes);
    return await applyChanges(changes);
}

/** Generation stand-in (the expenses here already have the cycles they need). */
async function recurringApply(operation: RecurringExpenseOperation) {
    if (operation.kind === "GENERATE_OCCURRENCES") {
        for (const row of operation.occurrences) {
            db.prepare(
                `INSERT INTO recurring_expense_occurrences (id, recurring_expense_id, sequence, scheduled_due_date, due_date, expected_amount, currency_id)
                 VALUES (?, ?, ?, ?, ?, ?, ?)`
            ).run(row.id, operation.expenseId, row.sequence, row.scheduledDueDate, row.scheduledDueDate, row.expectedAmount, row.currencyId);
        }
        return { insertedOccurrences: operation.occurrences.length, supersededOccurrences: 0, stale: false };
    }
    throw new Error(`unexpected ${operation.kind}`);
}

let ids = 0;

function reminders(today: string) {
    const generationIds = () => `gen-${++ids}`;

    return new RecurringReminderService({
        expenses: new RecurringExpenseService({ apply: recurringApply, today: () => today, newId: generationIds, onChanged: () => undefined }),
        notifications: new NotificationRepository(),
        apply: recordingApply,
        currencyCodes: async () => new Map([["INR", "INR"]]),
        newId: () => `note-${++ids}`,
        today: () => today,
    });
}

function addExpense(id: string, name: string, values: Record<string, unknown> = {}) {
    const row: Record<string, unknown> = {
        id, name, expected_amount: 18_000, currency_id: "INR", finance_type: "PERSONAL", frequency: "YEARLY", interval_unit: "YEAR",
        interval_value: 1, first_due_date: "2027-01-15", schedule_anchor_date: "2027-01-15", schedule_anchor_sequence: 1,
        schedule_anchor_day: 15, reminder_enabled: 1, reminder_days_before: 7, ...values,
    };
    const columns = Object.keys(row);
    db.prepare(`INSERT INTO recurring_expenses (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`).run(...(Object.values(row) as never[]));
}

function addCycle(id: string, expenseId: string, sequence: number, due: string, expected = 18_000) {
    db.prepare(
        `INSERT INTO recurring_expense_occurrences (id, recurring_expense_id, sequence, scheduled_due_date, due_date, expected_amount, currency_id)
         VALUES (?, ?, ?, ?, ?, ?, 'INR')`
    ).run(id, expenseId, sequence, due, due, expected);
}

function addTransaction(id: string, amount: number, values: Record<string, unknown> = {}) {
    const row = { account_id: "acc-inr", payee: "Insurer", type: "expense", amount, transaction_date: "2027-01-10", status: "CLEARED", ...values };
    const columns = Object.keys(row);
    db.prepare(`INSERT INTO transactions (id, ${columns.join(", ")}) VALUES (?, ${columns.map(() => "?").join(", ")})`).run(id, ...(Object.values(row) as never[]));
}

function link(id: string, occurrenceId: string, transactionId: string, expenseId = "re-car") {
    db.prepare("INSERT INTO recurring_expense_payment_links (id, recurring_expense_id, occurrence_id, transaction_id) VALUES (?, ?, ?, ?)").run(id, expenseId, occurrenceId, transactionId);
}

function rows() {
    return db.prepare("SELECT entity_id, kind, severity, read_at, resolved_at, resolution_reason, activation_count FROM notifications ORDER BY first_triggered_at, id").all() as {
        entity_id: string; kind: string; severity: string; read_at: string | null; resolved_at: string | null; resolution_reason: string | null; activation_count: number;
    }[];
}

const activeKinds = () => rows().filter(r => r.resolved_at === null).map(r => `${r.entity_id}:${r.kind}`).sort();
const txSnapshot = () => JSON.stringify(db.prepare("SELECT * FROM transactions ORDER BY id").all());

beforeEach(() => {
    db = freshDb();
    applied.length = 0;
    failOnCalls.clear();
    applyCalls = 0;
    addExpense("re-car", "Car Insurance");
    addCycle("occ-car", "re-car", 1, "2027-01-15");
});

describe("reminders from live occurrence and transaction state", () => {
    it("1-3, 5. upcoming -> due today -> overdue across days, one row per condition, history kept", async () => {
        await reminders("2027-01-07").sync();
        expect(rows()).toHaveLength(0);

        const upcoming = await reminders("2027-01-08").sync();
        expect(upcoming.created).toHaveLength(1);
        expect(activeKinds()).toEqual(["occ-car:UPCOMING"]);

        await reminders("2027-01-15").sync();
        expect(activeKinds()).toEqual(["occ-car:DUE_TODAY"]);

        await reminders("2027-01-16").sync();
        expect(activeKinds()).toEqual(["occ-car:OVERDUE"]);
        expect(rows().map(r => `${r.kind}:${r.resolution_reason ?? "-"}:${r.severity}`)).toEqual([
            "UPCOMING:CONDITION_CHANGED:INFO",
            "DUE_TODAY:CONDITION_CHANGED:WARNING",
            "OVERDUE:-:CRITICAL",
        ]);
    });

    it("4, 9. a cleared partial payment makes it Partially Paid; a pending one never counts", async () => {
        addTransaction("t-pend", 18_000, { status: "PENDING" });
        link("l-pend", "occ-car", "t-pend");

        await reminders("2027-01-16").sync();
        expect(activeKinds()).toEqual(["occ-car:OVERDUE"]);

        addTransaction("t-part", 10_000);
        link("l-part", "occ-car", "t-part");
        await reminders("2027-01-16").sync();

        expect(activeKinds()).toEqual(["occ-car:PARTIALLY_PAID"]);
        const payload = JSON.parse((db.prepare("SELECT payload FROM notifications WHERE kind = 'PARTIALLY_PAID'").get() as { payload: string }).payload);
        expect(payload).toMatchObject({ paidAmount: 10_000, pendingAmount: 18_000, remainingAmount: 8_000 });
    });

    it("6, 8. paid resolves; deleting the payment reactivates; a refund reactivates - never a duplicate", async () => {
        await reminders("2027-01-16").sync();
        db.prepare("UPDATE notifications SET read_at = 'r'").run();

        addTransaction("t-full", 18_000);
        link("l-full", "occ-car", "t-full");
        await reminders("2027-01-16").sync();
        expect(rows()).toEqual([expect.objectContaining({ kind: "OVERDUE", resolution_reason: "PAID" })]);

        // The linked transaction is soft-deleted: unpaid again.
        db.prepare("UPDATE transactions SET deleted_at = '2027-01-17' WHERE id = 't-full'").run();
        const back = await reminders("2027-01-17").sync();
        expect(back.reactivated).toHaveLength(1);
        expect(rows()).toEqual([expect.objectContaining({ kind: "OVERDUE", resolved_at: null, read_at: null, activation_count: 2 })]);

        // Paid again by another transaction, then fully refunded.
        addTransaction("t-again", 18_000);
        link("l-again", "occ-car", "t-again");
        await reminders("2027-01-18").sync();
        expect(activeKinds()).toEqual([]);

        addTransaction("r-refund", 18_000, { type: "income", refund_of_transaction_id: "t-again" });
        await reminders("2027-01-19").sync();
        expect(activeKinds()).toEqual(["occ-car:OVERDUE"]);
        expect(rows()).toHaveLength(1);
        expect(rows()[0].activation_count).toBe(3);
    });

    it("6. skipping resolves as SKIPPED", async () => {
        await reminders("2027-01-16").sync();
        db.prepare("UPDATE recurring_expense_occurrences SET resolution = 'SKIPPED', resolved_at = '2027-01-16' WHERE id = 'occ-car'").run();
        await reminders("2027-01-16").sync();

        expect(rows()).toEqual([expect.objectContaining({ resolution_reason: "SKIPPED" })]);
    });

    it("7. paused / completed / discontinued / deleted expenses: resolved, nothing new raised", async () => {
        const cases: [string, string][] = [
            ["UPDATE recurring_expenses SET status = 'PAUSED', paused_at = '2027-01-16'", "PAUSED"],
            ["UPDATE recurring_expenses SET status = 'COMPLETED'", "ENDED"],
            ["UPDATE recurring_expenses SET status = 'DISCONTINUED'", "ENDED"],
            ["UPDATE recurring_expenses SET deleted_at = '2027-01-16'", "DELETED"],
        ];

        for (const [sql, reason] of cases) {
            db = freshDb();
            addExpense("re-car", "Car Insurance");
            addCycle("occ-car", "re-car", 1, "2027-01-15");

            await reminders("2027-01-16").sync();
            db.prepare(sql).run();
            await reminders("2027-01-20").sync();
            await reminders("2027-02-20").sync();

            expect(rows(), reason).toEqual([expect.objectContaining({ kind: "OVERDUE", resolution_reason: reason })]);
        }
    });

    it("12. repeated checks and restarts never duplicate, and write nothing when nothing changed", async () => {
        await reminders("2027-01-16").sync();
        const before = db.prepare("SELECT * FROM notifications").all();
        applied.length = 0;

        for (let restart = 0; restart < 3; restart++) {
            await reminders("2027-01-16").sync(); // a fresh service each time = an app restart
        }

        expect(applied.every(batch => batch.length === 0)).toBe(true);
        expect(db.prepare("SELECT * FROM notifications").all()).toEqual(before);
        expect((db.prepare("SELECT COUNT(*) n FROM notification_events").get() as { n: number }).n).toBe(1);
    });

    it("17. concurrent checks create each reminder once", async () => {
        addExpense("re-rent", "Rent", { reminder_days_before: 3 });
        addCycle("occ-rent", "re-rent", 1, "2027-01-15");

        const outcomes = await Promise.all([reminders("2027-01-16").sync(), reminders("2027-01-16").sync(), reminders("2027-01-16").sync()]);

        expect(outcomes.flatMap(o => o.created)).toHaveLength(2);
        expect(activeKinds()).toEqual(["occ-car:OVERDUE", "occ-rent:OVERDUE"]);
        expect(rows()).toHaveLength(2);
    });

    it("13. multiple expenses and cycles", async () => {
        addExpense("re-net", "Internet", { frequency: "MONTHLY", interval_unit: "MONTH", first_due_date: "2026-11-05", schedule_anchor_date: "2026-11-05", schedule_anchor_day: 5, reminder_days_before: 3, expected_amount: 999 });
        addCycle("net-1", "re-net", 1, "2026-11-05", 999);
        addCycle("net-2", "re-net", 2, "2026-12-05", 999);
        addCycle("net-3", "re-net", 3, "2027-01-05", 999);
        addTransaction("t-net1", 999);
        link("l-net1", "net-1", "t-net1", "re-net");

        await reminders("2027-01-10").sync();

        // net-1 paid; net-2, net-3 overdue (catch-up: no stale UPCOMING); car upcoming; net-4 (Feb 5) generated but outside its 3-day window.
        expect(activeKinds()).toEqual(["net-2:OVERDUE", "net-3:OVERDUE", "occ-car:UPCOMING"]);
    });

    it("never modifies a transaction or an existing recurring-expense row (only due cycles are generated, as the page does)", async () => {
        addTransaction("t-part", 10_000);
        link("l-part", "occ-car", "t-part");
        const tx = txSnapshot();
        const existing = () => JSON.stringify([
            db.prepare("SELECT * FROM recurring_expenses").all(),
            db.prepare("SELECT * FROM recurring_expense_occurrences WHERE id NOT LIKE 'gen-%'").all(),
            db.prepare("SELECT * FROM recurring_expense_payment_links").all(),
        ]);
        const before = existing();

        await reminders("2027-01-16").sync();
        await reminders("2027-01-17").sync();

        expect(txSnapshot()).toBe(tx);
        expect(existing()).toBe(before);
        // The next yearly cycle came due for generation (Phase 1 rules) - once.
        expect(db.prepare("SELECT sequence, due_date FROM recurring_expense_occurrences WHERE id LIKE 'gen-%'").all()).toEqual([
            { sequence: 2, due_date: "2028-01-15" },
        ]);
    });

    it("does nothing at all on a database without migration 060", async () => {
        db = freshDb(false);
        addExpense("re-car", "Car Insurance");
        addCycle("occ-car", "re-car", 1, "2027-01-15");

        const outcome = await reminders("2027-01-16").sync();

        expect(outcome.created).toEqual([]);
        expect(applied).toEqual([]);
    });
});

describe("Enable Reminders switch (live state)", () => {
    const setReminders = (on: boolean) =>
        db.prepare("UPDATE recurring_expenses SET reminder_enabled = ?, reminder_days_before = ? WHERE id = 're-car'").run(on ? 1 : 0, on ? 7 : null);

    it.each([
        ["UPCOMING", "2027-01-10", false],
        ["DUE_TODAY", "2027-01-15", false],
        ["OVERDUE", "2027-01-20", false],
        ["PARTIALLY_PAID", "2027-01-20", true],
    ] as const)("disabled while %s: resolved 'REMINDERS_DISABLED', history kept, nothing new; re-enabled: same row back", async (kind, today, partial) => {
        if (partial) {
            addTransaction("t-part", 5_000);
            link("l-part", "occ-car", "t-part");
        }

        await reminders(today).sync();
        expect(activeKinds()).toEqual([`occ-car:${kind}`]);

        setReminders(false);
        await reminders(today).sync();
        await reminders(today).sync();
        expect(rows()).toEqual([expect.objectContaining({ kind, resolution_reason: "REMINDERS_DISABLED", activation_count: 1 })]);
        const events = (db.prepare("SELECT event, reason FROM notification_events ORDER BY id").all() as { event: string; reason: string | null }[]).map(e => `${e.event}:${e.reason ?? ""}`);
        expect(events).toEqual(["CREATED:", "RESOLVED:REMINDERS_DISABLED"]);

        setReminders(true);
        const back = await reminders(today).sync();
        expect(back.reactivated).toHaveLength(1);
        expect(back.created).toEqual([]);
        expect(rows()).toEqual([expect.objectContaining({ kind, resolved_at: null, read_at: null, activation_count: 2 })]);
    });
});

describe("10, 11. read state persists", () => {
    it("mark read and mark all read survive a re-check and a restart; a resolved row keeps its read state", async () => {
        addExpense("re-rent", "Rent", { reminder_days_before: 3 });
        addCycle("occ-rent", "re-rent", 1, "2027-01-15");
        await reminders("2027-01-16").sync();

        const [first] = db.prepare("SELECT id FROM notifications ORDER BY id").all() as { id: string }[];
        await applyChanges([{ op: "MARK_READ", id: first.id }]);
        await reminders("2027-01-16").sync();

        const repo = new NotificationRepository();
        expect(await repo.getUnreadActiveCount()).toBe(1);

        await applyChanges([{ op: "MARK_ALL_READ" }]);
        await reminders("2027-01-17").sync();
        expect(await repo.getUnreadActiveCount()).toBe(0);
        expect((await repo.getActive()).every(row => row.readAt !== null)).toBe(true);
    });
});

// ---------------------------------------------------------------------
// H1 - a backlog above the command's 5,000-change limit
// ---------------------------------------------------------------------

describe("H1. a large overdue backlog", () => {
    const TODAY = "2027-01-20";
    const BACKLOG = 6_000;

    /** A daily expense whose 6,000 cycles up to yesterday are all unpaid. */
    function addDailyBacklog() {
        const start = new Date(Date.UTC(2027, 0, 20) - BACKLOG * 86_400_000).toISOString().slice(0, 10);
        addExpense("re-daily", "Daily Parking", {
            expected_amount: 100, frequency: "CUSTOM", interval_unit: "DAY", interval_value: 1,
            first_due_date: start, schedule_anchor_date: start, schedule_anchor_day: null,
        });
        const insert = db.prepare(
            `INSERT INTO recurring_expense_occurrences (id, recurring_expense_id, sequence, scheduled_due_date, due_date, expected_amount, currency_id)
             VALUES (?, 're-daily', ?, ?, ?, 100, 'INR')`
        );
        db.exec("BEGIN");
        for (let sequence = 1; sequence <= BACKLOG; sequence += 1) {
            const due = new Date(Date.parse(`${start}T00:00:00Z`) + (sequence - 1) * 86_400_000).toISOString().slice(0, 10);
            insert.run(`d-${sequence}`, sequence, due, due);
        }
        db.exec("COMMIT");
    }

    const keys = () => (db.prepare("SELECT dedup_key FROM notifications").all() as { dedup_key: string }[]).map(r => r.dedup_key);

    async function drain(service = reminders(TODAY), limit = 20) {
        const results = [];
        for (let check = 0; check < limit; check += 1) {
            const result = await service.sync();
            results.push(result);
            if (result.remaining === 0 && result.failedBatches === 0) {
                break;
            }
        }
        return results;
    }

    it("is written in bounded batches over repeated checks - every eligible reminder, once", async () => {
        addDailyBacklog();
        const results = await drain();

        // Every batch stays far below the command's limit; each check writes at most 2,500.
        expect(Math.max(...applied.map(batch => batch.length))).toBeLessThanOrEqual(500);
        expect(results[0].created).toHaveLength(2_500);
        expect(results[0].remaining).toBeGreaterThan(3_000);
        expect(results[results.length - 1]).toMatchObject({ remaining: 0, failedBatches: 0 });

        // All eligible reminders exist: 6,000 overdue daily cycles, the daily cycles
        // generated through the 7-day window, and Car Insurance - each exactly once.
        const all = keys();
        expect(new Set(all).size).toBe(all.length);
        expect(all.filter(key => key.endsWith(":OVERDUE")).length).toBe(BACKLOG + 1);
        expect(all.filter(key => key.endsWith(":DUE_TODAY")).length).toBe(1);
        expect(all.filter(key => key.endsWith(":UPCOMING")).length).toBe(7);
        expect(results.reduce((sum, result) => sum + result.created.length, 0)).toBe(all.length);

        // Settled: a further check writes nothing.
        const before = applied.length;
        expect(await reminders(TODAY).sync()).toMatchObject({ created: [], reactivated: [], updated: 0, resolved: 0, remaining: 0 });
        expect(applied.length).toBe(before);
    }, 120_000);

    it("never holds back another expense: its reminder is written in the first check", async () => {
        addDailyBacklog();
        addExpense("re-rent", "Rent", { reminder_days_before: 3 });
        addCycle("occ-rent", "re-rent", 1, TODAY);

        const first = await reminders(TODAY).sync();

        expect(first.remaining).toBeGreaterThan(0);
        expect(activeKinds()).toEqual(expect.arrayContaining(["occ-car:OVERDUE", "occ-rent:DUE_TODAY"]));
        // The backlog's newest conditions come first.
        expect(activeKinds()).toEqual(expect.arrayContaining([`d-${BACKLOG}:OVERDUE`]));
        expect(activeKinds()).not.toContain("d-1:OVERDUE");
    }, 120_000);

    it("an interrupted run resumes safely: a failed batch is retried, the batches after it still run, no duplicates", async () => {
        addDailyBacklog();
        failOnCalls.add(2); // the second batch of the first check fails

        const results = await drain();

        expect(results[0].failedBatches).toBe(1);
        expect(results[0].created).toHaveLength(2_000); // batches 1, 3, 4, 5
        expect(results[results.length - 1]).toMatchObject({ remaining: 0, failedBatches: 0 });
        const all = keys();
        expect(new Set(all).size).toBe(all.length);
        expect(all.length).toBe(BACKLOG + 1 + 1 + 7);
    }, 120_000);

    it("resolving the backlog (expense paused) is batched too, and keeps the history", async () => {
        addDailyBacklog();
        await drain();
        db.prepare("UPDATE recurring_expenses SET status = 'PAUSED', paused_at = ? WHERE id = 're-daily'").run(TODAY);

        const results = await drain();

        expect(Math.max(...applied.map(batch => batch.length))).toBeLessThanOrEqual(500);
        expect(results.reduce((sum, result) => sum + result.resolved, 0)).toBe(BACKLOG + 1 + 7);
        expect(db.prepare("SELECT COUNT(*) AS n FROM notifications WHERE resolution_reason = 'PAUSED'").get()).toEqual({ n: BACKLOG + 1 + 7 });
        expect(activeKinds()).toEqual(["occ-car:OVERDUE"]);
    }, 120_000);

    it("two checks at once share one run (no concurrent writes)", async () => {
        const service = reminders(TODAY);
        const [a, b] = [service.sync(), service.sync()];

        expect(a).toBe(b);
        await a;
        expect(applied).toHaveLength(1);
    });
});
