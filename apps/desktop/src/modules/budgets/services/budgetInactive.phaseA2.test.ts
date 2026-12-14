import { DatabaseSync } from "node:sqlite";

import { beforeEach, describe, expect, it, vi } from "vitest";

import { migrations } from "@/core/database/migrations/registry";

import type { Budget, BudgetUpdateHistoryOptions } from "../types";
import { BudgetRepository } from "../repositories";

import { BudgetService } from "./BudgetService";
import {
    budgetActiveStatusLabel,
    buildBudgetReportRows,
    DEFAULT_BUDGET_STATUS_FILTER,
    filterBudgetReportRowsByStatus,
} from "./budgetReportView";
import {
    calculateAllBudgetsSpending,
    calculateBudgetSpending,
    calculateBudgetSpendingForView,
    calculateMonthRangeBudgetSpending,
    calculateYearBudgetSpending,
    type BudgetLedgerEntry,
    type BudgetSpendingLine,
    type BudgetSpendingSummary,
} from "./budgetSpending";

// ---------------------------------------------------------------------
// Phase A2 (D2) - inactive budgets stay accessible.
//  - The engine reports applicable INACTIVE budgets as `inactiveLines`,
//    measured like active ones and excluded from every total.
//  - The Budgets page lists them (status filter, Active / Inactive
//    badge); the Dashboard does not (see DashboardService.budgetA2.test).
//  - Edit / reactivate / delete run through BudgetService and the real
//    BudgetRepository SQL on a schema built from every app migration.
// ---------------------------------------------------------------------

const sqlite = { db: null as DatabaseSync | null };

vi.mock("@/core/database/engine/SQLiteProvider", () => ({
    SQLiteProvider: {
        getInstance: () => ({
            async select(sql: string, binds: unknown[] = []) {
                return sqlite.db!.prepare(sql).all(...(binds as never[]));
            },
            async execute(sql: string, binds: unknown[] = []) {
                sqlite.db!.prepare(sql).run(...(binds as never[]));
            },
        }),
    },
}));

// ---------------------------------------------------------------------
// Phase B1: with migration 057 registered, BudgetService saves through the
// Rust command apply_budget_change_atomic (src-tauri/src/budget_history.rs),
// which cannot run under vitest. This stand-in applies the same request to
// the test database in ONE SQLite transaction, with the command's
// structural checks that matter here: history tables present, a live
// budget, an unchanged snapshot (row, copy columns, seq, live versions),
// the MIGRATED baseline, no drift, a fixed start date, identity changes
// only through IDENTITY_CORRECTION, live-only supersession, copy columns
// re-derived from the latest version, and the post-write invariants. Any
// refusal rolls everything back. Period-specific rules (EDIT period, end
// date floor, successors, undo targets) are covered by the Rust tests.
// ---------------------------------------------------------------------

vi.mock("@tauri-apps/api/core", () => ({
    invoke: async (command: string, args: { request: StandInRequest }) => {
        if (command !== "apply_budget_change_atomic") {
            throw new Error(`unexpected command ${command}`);
        }

        applyBudgetChangeStandIn(sqlite.db!, args.request);
    },
}));

interface StandInRow {
    name: string;
    categoryId: string | null;
    businessEntityId: string | null;
    currencyId: string;
    periodType: string;
    startDate: string;
    endDate: string | null;
    isActive: boolean;
}

interface StandInVersion {
    id: string;
    effectiveFrom: string;
    amount: number;
    alertThreshold: number;
    includeChildCategories: boolean;
}

interface StandInRequest {
    budgetId: string;
    create?: boolean;
    expected?: {
        row: StandInRow;
        amount: number;
        alertThreshold: number;
        includeChildCategories: boolean;
        lastSeq: number;
        liveVersionIds: string[];
    };
    baseline?: { changeId: string; versionId: string };
    change: { id: string; kind: string; effectiveFrom?: string | null; undoesChangeId?: string | null; relatedBudgetId?: string | null };
    rowAfter: StandInRow;
    supersedeVersionIds: string[];
    insertVersions: StandInVersion[];
    successor?: unknown;
}

function standInRefuse(message: string): never {
    throw new Error(`BUDGET_CHANGE_REFUSED: ${message}`);
}

function standInRow(db: DatabaseSync, id: string): (StandInRow & { amount: number; alertThreshold: number; include: boolean; deleted: boolean }) | null {
    const r = db.prepare("SELECT * FROM budgets WHERE id = ?").get(id) as Record<string, unknown> | undefined;

    if (!r) {
        return null;
    }

    return {
        name: String(r.name),
        categoryId: (r.category_id as string) || null,
        businessEntityId: (r.business_entity_id as string) || null,
        currencyId: String(r.currency_id),
        periodType: String(r.period_type),
        startDate: String(r.start_date),
        endDate: (r.end_date as string) || null,
        isActive: Boolean(r.is_active),
        amount: Number(r.amount),
        alertThreshold: Number(r.alert_threshold),
        include: Boolean(r.include_child_categories),
        deleted: r.deleted_at != null,
    };
}

function standInSnapshot(row: StandInRow): string {
    return JSON.stringify({
        name: row.name,
        categoryId: row.categoryId || null,
        businessEntityId: row.businessEntityId || null,
        currencyId: row.currencyId,
        periodType: row.periodType,
        startDate: row.startDate,
        endDate: row.endDate || null,
        isActive: Boolean(row.isActive),
    });
}

function standInLive(db: DatabaseSync, id: string) {
    return db
        .prepare("SELECT id, effective_from AS f, amount, alert_threshold AS t, include_child_categories AS i FROM budget_versions WHERE budget_id = ? AND superseded_at IS NULL ORDER BY effective_from")
        .all(id) as { id: string; f: string; amount: number; t: number; i: number }[];
}

function standInDrift(db: DatabaseSync, id: string): boolean {
    const row = standInRow(db, id)!;
    const live = standInLive(db, id);
    const latest = live[live.length - 1];

    if (!latest) {
        return false;
    }

    const snapshot = db.prepare("SELECT after_json AS j FROM budget_changes WHERE budget_id = ? ORDER BY seq DESC LIMIT 1").get(id) as { j: string } | undefined;
    const recorded = snapshot ? JSON.parse(snapshot.j) : null;

    return (
        Math.abs(latest.amount - row.amount) > 1e-9 ||
        Math.abs(latest.t - row.alertThreshold) > 1e-9 ||
        Boolean(latest.i) !== row.include ||
        (recorded !== null && standInSnapshot({ ...recorded, isActive: recorded.isActive === true || recorded.isActive === 1 }) !== standInSnapshot(row))
    );
}

function applyBudgetChangeStandIn(db: DatabaseSync, req: StandInRequest): void {
    const now = new Date().toISOString();
    const monthStart = (date: string) => `${date.slice(0, 7)}-01`;
    const insertChange = (budgetId: string, seq: number, kind: string, before: string | null, after: StandInRow) =>
        db
            .prepare("INSERT INTO budget_changes (id, budget_id, seq, kind, effective_from, undoes_change_id, related_budget_id, before_json, after_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
            .run(kind === "MIGRATED" ? req.baseline!.changeId : req.change.id, budgetId, seq, kind, kind === "MIGRATED" ? null : req.change.effectiveFrom ?? null, kind === "MIGRATED" ? null : req.change.undoesChangeId ?? null, kind === "MIGRATED" ? null : req.change.relatedBudgetId ?? null, before, standInSnapshot(after), now);
    const insertVersion = (budgetId: string, changeId: string, v: StandInVersion) => {
        if (!(v.amount >= 0) || v.alertThreshold < 0 || v.alertThreshold > 100) {
            standInRefuse("Invalid version values.");
        }

        db.prepare("INSERT INTO budget_versions (id, budget_id, effective_from, amount, alert_threshold, include_child_categories, created_by_change_id) VALUES (?, ?, ?, ?, ?, ?, ?)").run(v.id, budgetId, v.effectiveFrom, v.amount, v.alertThreshold, v.includeChildCategories ? 1 : 0, changeId);
    };
    const syncCopyColumns = (budgetId: string) => {
        const latest = standInLive(db, budgetId).slice(-1)[0];

        if (latest) {
            db.prepare("UPDATE budgets SET amount = ?, alert_threshold = ?, include_child_categories = ? WHERE id = ?").run(latest.amount, latest.t, latest.i, budgetId);
        }
    };

    const tables = db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name IN ('budget_changes', 'budget_versions')").get() as { n: number };

    if (tables.n !== 2) {
        standInRefuse("Budget history needs a database update (migration 057) that has not been applied.");
    }

    if (req.successor) {
        standInRefuse("Successor budgets are not modelled by this stand-in.");
    }

    db.exec("BEGIN");

    try {
        if (req.create) {
            if (req.change.kind !== "CREATE" || req.insertVersions.length !== 1 || req.expected || req.baseline) {
                standInRefuse("A new budget is created with exactly its first version.");
            }

            if (standInRow(db, req.budgetId)) {
                standInRefuse("A budget with this id already exists.");
            }

            const r = req.rowAfter;
            const v = req.insertVersions[0];

            if (v.effectiveFrom !== monthStart(r.startDate)) {
                standInRefuse("A new budget's first version must start in its start month.");
            }

            db.prepare("INSERT INTO budgets (id, name, category_id, business_entity_id, amount, period_type, start_date, end_date, currency_id, alert_threshold, is_active, include_child_categories, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
                req.budgetId, r.name, r.categoryId, r.businessEntityId, v.amount, r.periodType, r.startDate, r.endDate, r.currencyId, v.alertThreshold, r.isActive ? 1 : 0, v.includeChildCategories ? 1 : 0, now, now
            );
            insertChange(req.budgetId, 1, "CREATE", null, r);
            insertVersion(req.budgetId, req.change.id, v);
        } else {
            const loaded = standInRow(db, req.budgetId);
            const expected = req.expected;

            if (!loaded || loaded.deleted) {
                standInRefuse("This budget no longer exists.");
            }

            if (!expected) {
                standInRefuse("The change carries no snapshot of the budget.");
            }

            let seq = (db.prepare("SELECT COALESCE(MAX(seq), 0) AS s FROM budget_changes WHERE budget_id = ?").get(req.budgetId) as { s: number }).s;

            if (
                standInSnapshot(loaded) !== standInSnapshot(expected.row) ||
                Math.abs(loaded.amount - expected.amount) > 1e-9 ||
                Math.abs(loaded.alertThreshold - expected.alertThreshold) > 1e-9 ||
                loaded.include !== expected.includeChildCategories ||
                seq !== expected.lastSeq
            ) {
                standInRefuse("This budget was changed since it was opened. Reload it and try again.");
            }

            if (req.baseline) {
                const versions = (db.prepare("SELECT COUNT(*) AS n FROM budget_versions WHERE budget_id = ?").get(req.budgetId) as { n: number }).n;

                if (seq !== 0 || versions !== 0) {
                    standInRefuse("This budget already has history - reload it and try again.");
                }

                insertChange(req.budgetId, 1, "MIGRATED", null, loaded);
                insertVersion(req.budgetId, req.baseline.changeId, {
                    id: req.baseline.versionId,
                    effectiveFrom: monthStart(loaded.startDate),
                    amount: loaded.amount,
                    alertThreshold: loaded.alertThreshold,
                    includeChildCategories: loaded.include,
                });
                seq = 1;
            }

            const liveIds = standInLive(db, req.budgetId).map(v => v.id).sort();

            if (JSON.stringify(liveIds) !== JSON.stringify([...expected.liveVersionIds].sort())) {
                standInRefuse("This budget's history was changed since it was opened. Reload it and try again.");
            }

            const driftKind = req.change.kind.startsWith("DRIFT_");

            if (standInDrift(db, req.budgetId) !== driftKind) {
                standInRefuse(driftKind ? "This budget has no change outside its history to resolve." : "This budget was changed outside its version history. Resolve that change first.");
            }

            const after = req.rowAfter;

            if (after.startDate !== loaded.startDate) {
                standInRefuse("A budget's start date is fixed.");
            }

            const identityChanged =
                (after.categoryId || null) !== loaded.categoryId ||
                (after.businessEntityId || null) !== loaded.businessEntityId ||
                after.currencyId !== loaded.currencyId ||
                after.periodType !== loaded.periodType;

            if (identityChanged && !["IDENTITY_CORRECTION", "UNDO", "DRIFT_DISCARDED"].includes(req.change.kind)) {
                standInRefuse("Category, business entity, currency and period type change only through an identity correction or a successor budget.");
            }

            insertChange(req.budgetId, seq + 1, req.change.kind, standInSnapshot(loaded), after);

            for (const id of req.supersedeVersionIds) {
                const result = db.prepare("UPDATE budget_versions SET superseded_by_change_id = ?, superseded_at = ? WHERE id = ? AND budget_id = ? AND superseded_at IS NULL").run(req.change.id, now, id, req.budgetId);

                if (Number(result.changes) !== 1) {
                    standInRefuse("A version to replace is no longer live - reload and try again.");
                }
            }

            db.prepare("UPDATE budgets SET name = ?, category_id = ?, business_entity_id = ?, currency_id = ?, period_type = ?, start_date = ?, end_date = ?, is_active = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL").run(
                after.name, after.categoryId || null, after.businessEntityId || null, after.currencyId, after.periodType, after.startDate, after.endDate || null, after.isActive ? 1 : 0, now, req.budgetId
            );

            for (const v of req.insertVersions) {
                insertVersion(req.budgetId, req.change.id, v);
            }
        }

        syncCopyColumns(req.budgetId);

        // Post-write invariants.
        const live = standInLive(db, req.budgetId);
        const row = standInRow(db, req.budgetId)!;

        if (live.length === 0 || live[0].f !== monthStart(row.startDate)) {
            standInRefuse("The budget's first version must start in its start month.");
        }

        if (row.periodType === "CUSTOM" && live.length !== 1) {
            standInRefuse("A custom budget has one period, so it keeps exactly one version.");
        }

        if (standInDrift(db, req.budgetId)) {
            standInRefuse("The change would leave the budget out of step with its history.");
        }

        db.exec("COMMIT");
    } catch (error) {
        db.exec("ROLLBACK");
        throw error;
    }
}

const INR = "INR";

function makeBudget(overrides: Partial<Budget> = {}): Budget {
    return {
        id: "food",
        name: "Food",
        categoryId: "cat-food",
        businessEntityId: null,
        amount: 10000,
        periodType: "MONTHLY",
        startDate: "2026-01-01",
        endDate: null,
        currencyId: INR,
        alertThreshold: 80,
        isActive: true,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
        ...overrides,
    };
}

function expense(
    overrides: Partial<BudgetLedgerEntry> = {}
): BudgetLedgerEntry {
    return {
        type: "expense",
        amount: 1000,
        transactionDate: "2026-03-15",
        categoryId: "cat-food",
        ...overrides,
    };
}

function lineOf(lines: readonly BudgetSpendingLine[], id: string) {
    const line = lines.find(item => item.budgetId === id);

    if (!line) {
        throw new Error(`no line ${id}`);
    }

    return line;
}

/** Everything in a summary except which list each budget sits in. */
function totalsOf(summary: BudgetSpendingSummary) {
    const { lines: _lines, inactiveLines: _inactive, ...totals } = summary;

    return totals;
}

const march2026 = new Date(2026, 2, 1);

// =====================================================================
// Engine
// =====================================================================

describe("Phase A2 - engine: inactive budgets are listed, never counted", () => {
    const transactions = [
        expense({ amount: 1000 }),
        expense({ categoryId: "cat-travel", amount: 400 }),
    ];

    it("an inactive budget is an inactive line with its own figures, outside every total", () => {
        const summary = calculateBudgetSpending({
            budgets: [
                makeBudget(),
                makeBudget({ id: "travel", categoryId: "cat-travel", amount: 2000, isActive: false }),
            ],
            transactions,
            month: march2026,
            currencyId: INR,
        });

        expect(summary.lines.map(line => line.budgetId)).toEqual(["food"]);
        expect(summary.lines.every(line => line.isActive)).toBe(true);
        expect(summary.inactiveLines).toHaveLength(1);
        expect(lineOf(summary.inactiveLines, "travel")).toMatchObject({
            isActive: false,
            budgetAmount: 2000,
            actualAmount: 400,
            remainingAmount: 1600,
            percentageUsed: 20,
        });
        // Totals are the active budget's only.
        expect(summary.totalBudgetAmount).toBe(10000);
        expect(summary.budgetedActual).toBe(1000);
        // Travel spend is covered only by an inactive budget: unbudgeted.
        expect(summary.totalExpense).toBe(1400);
        expect(summary.unbudgetedSpending).toBe(400);
    });

    it("deactivating a budget only moves it from lines to inactiveLines - its figures are unchanged", () => {
        const budgets = [makeBudget(), makeBudget({ id: "travel", categoryId: "cat-travel", amount: 2000 })];
        const input = { transactions, month: march2026, currencyId: INR };

        const active = calculateBudgetSpending({ ...input, budgets });
        const deactivated = calculateBudgetSpending({
            ...input,
            budgets: budgets.map(b => (b.id === "travel" ? { ...b, isActive: false } : b)),
        });
        const reactivated = calculateBudgetSpending({ ...input, budgets });

        expect({ ...lineOf(deactivated.inactiveLines, "travel"), isActive: true }).toEqual(
            lineOf(active.lines, "travel")
        );
        expect(lineOf(deactivated.lines, "food")).toEqual(lineOf(active.lines, "food"));
        expect(reactivated).toEqual(active);
        expect(deactivated.inactiveLines).toHaveLength(1);
        expect(active.inactiveLines).toEqual([]);
    });

    it("an inactive overall budget never changes a total either", () => {
        const withInactive = calculateBudgetSpending({
            budgets: [makeBudget(), makeBudget({ id: "overall", categoryId: null, amount: 50000, isActive: false })],
            transactions,
            month: march2026,
            currencyId: INR,
        });
        const without = calculateBudgetSpending({
            budgets: [makeBudget()],
            transactions,
            month: march2026,
            currencyId: INR,
        });

        expect(lineOf(withInactive.inactiveLines, "overall").actualAmount).toBe(1400);
        expect(totalsOf(withInactive)).toEqual(totalsOf(without));
    });

    it("only inactive budgets in other currencies / months are left out", () => {
        const summary = calculateBudgetSpending({
            budgets: [
                makeBudget({ id: "usd", currencyId: "USD", isActive: false }),
                makeBudget({ id: "later", startDate: "2026-06-01", isActive: false }),
                makeBudget({ id: "now", isActive: false }),
            ],
            transactions,
            month: march2026,
            currencyId: INR,
        });

        expect(summary.inactiveLines.map(line => line.budgetId)).toEqual(["now"]);
        expect(summary.lines).toEqual([]);
        expect(summary.totalBudgetAmount).toBe(0);
    });
});

describe("Phase A2 - historical views keep inactive budgets", () => {
    // A monthly budget that ran January - April, later deactivated.
    const retired = makeBudget({ id: "retired", startDate: "2026-01-10", endDate: "2026-04-20", isActive: false });
    const ledger = [1, 2, 3, 4, 5].map(month =>
        expense({ amount: 1000, transactionDate: `2026-0${month}-15` })
    );

    it("a past month still shows its budget and actual", () => {
        const summary = calculateBudgetSpending({
            budgets: [retired],
            transactions: ledger,
            month: new Date(2026, 1, 1),
            currencyId: INR,
        });

        expect(lineOf(summary.inactiveLines, "retired")).toMatchObject({
            budgetAmount: 10000,
            actualAmount: 1000,
            periodCount: 1,
        });
    });

    it("the Year view shows it with its monthly allocation over the months it covered", () => {
        const summary = calculateYearBudgetSpending({
            budgets: [retired],
            transactions: ledger,
            month: march2026,
            currencyId: INR,
        });

        expect(lineOf(summary.inactiveLines, "retired")).toMatchObject({
            periodCount: 4,
            budgetAmount: 40000,
            actualAmount: 4000,
        });
        expect(summary.totalBudgetAmount).toBe(0);
        // May spend is outside the retired budget, so unbudgeted - all of it is.
        expect(summary.unbudgetedSpending).toBe(5000);
    });

    it("a Range view clips it to the range like an active budget", () => {
        const summary = calculateMonthRangeBudgetSpending({
            budgets: [retired],
            transactions: ledger,
            range: { start: new Date(2026, 2, 1), end: new Date(2026, 5, 1) },
            currencyId: INR,
        });

        expect(lineOf(summary.inactiveLines, "retired")).toMatchObject({
            periodCount: 2,
            budgetAmount: 20000,
            actualAmount: 2000,
        });
    });

    it("All Budgets shows it over its own months, even outside every active budget's period", () => {
        const summary = calculateAllBudgetsSpending({
            budgets: [retired, makeBudget({ id: "current", categoryId: "cat-rent", startDate: "2026-05-01" })],
            transactions: [...ledger, expense({ categoryId: "cat-rent", amount: 700, transactionDate: "2026-05-02" })],
            asOf: new Date(2026, 4, 20),
            currencyId: INR,
        });

        expect(lineOf(summary.inactiveLines, "retired")).toMatchObject({
            periodCount: 4,
            budgetAmount: 40000,
            actualAmount: 4000,
        });
        // Phase A3 (approved decision 7): the All Budgets ledger runs from
        // the earliest budget's start - the retired one's January - so
        // January - April spending is in the totals, as UNBUDGETED spend.
        // (Under A2 the scope was the active budget's May only: 1,700.)
        // The retired budget still never claims anything.
        expect(summary.totalExpense).toBe(5700);
        expect(summary.totalBudgetAmount).toBe(10000);
        expect(summary.budgetedActual).toBe(700);
        expect(summary.unbudgetedSpending).toBe(5000);
    });

    it("every view mode carries inactiveLines", () => {
        for (const viewMode of ["all", "year", "month", "range"] as const) {
            const summary = calculateBudgetSpendingForView({
                viewMode,
                budgets: [retired],
                transactions: ledger,
                month: march2026,
                asOf: new Date(2026, 4, 20),
                currencyId: INR,
            });

            expect(summary.inactiveLines.map(line => line.budgetId)).toEqual(["retired"]);
            expect(summary.lines).toEqual([]);
        }
    });
});

// =====================================================================
// Report rows and the status filter
// =====================================================================

describe("Phase A2 - report rows and the Active / Inactive filter", () => {
    const summary = calculateBudgetSpending({
        budgets: [
            makeBudget(),
            makeBudget({ id: "travel", name: "Travel", categoryId: "cat-travel", isActive: false }),
        ],
        transactions: [expense()],
        month: march2026,
        currencyId: INR,
    });
    const names = new Map([["cat-food", "Food"], ["cat-travel", "Travel"]]);

    it("by default rows are active only (the Dashboard's contract)", () => {
        expect(buildBudgetReportRows(summary, names).map(row => row.budgetId)).toEqual(["food"]);
    });

    it("includeInactive appends the inactive rows, marked inactive", () => {
        const rows = buildBudgetReportRows(summary, names, { includeInactive: true });

        expect(rows.map(row => [row.budgetId, row.isActive])).toEqual([
            ["food", true],
            ["travel", false],
        ]);
    });

    it("the status filter defaults to All and narrows to Active / Inactive", () => {
        const rows = buildBudgetReportRows(summary, names, { includeInactive: true });

        expect(DEFAULT_BUDGET_STATUS_FILTER).toBe("all");
        expect(filterBudgetReportRowsByStatus(rows, "all")).toHaveLength(2);
        expect(filterBudgetReportRowsByStatus(rows, "active").map(row => row.budgetId)).toEqual(["food"]);
        expect(filterBudgetReportRowsByStatus(rows, "inactive").map(row => row.budgetId)).toEqual(["travel"]);
    });

    it("labels the two statuses distinctly", () => {
        expect(budgetActiveStatusLabel(true)).toBe("Active");
        expect(budgetActiveStatusLabel(false)).toBe("Inactive");
    });
});

// =====================================================================
// Service + real repository SQL: edit, reactivate, delete
// =====================================================================

describe("Phase A2 - inactive budgets through BudgetService and BudgetRepository", () => {
    beforeEach(() => {
        const db = new DatabaseSync(":memory:", { enableForeignKeyConstraints: false });

        for (const migration of migrations) {
            for (const statement of migration.sql.split(";").map(part => part.trim()).filter(Boolean)) {
                if (!/^PRAGMA\s+foreign_keys\s*=\s*ON\s*$/i.test(statement)) {
                    db.exec(statement);
                }
            }
        }

        db.exec(`
            INSERT INTO categories (id, name, category_type) VALUES ('cat-food', 'Food', 'EXPENSE');
            INSERT INTO categories (id, name, category_type) VALUES ('cat-travel', 'Travel', 'EXPENSE');
        `);

        sqlite.db = db;
    });

    const create = (overrides: Record<string, unknown> = {}) =>
        new BudgetService().create({
            name: "Food",
            categoryId: "cat-food",
            amount: 10000,
            periodType: "MONTHLY",
            startDate: "2026-01-01",
            endDate: null,
            currencyId: INR,
            alertThreshold: 80,
            isActive: true,
            ...overrides,
        });

    // Phase B1: `historyOptions` carries the explicit choices B1 requires
    // (confirmations, Correct All History, identity mode) and a fixed
    // "today", so the scenario does not depend on the real date.
    const update = async (
        id: string,
        overrides: Partial<Budget>,
        historyOptions?: BudgetUpdateHistoryOptions
    ) => {
        const current = (await new BudgetService().getById(id))!;

        return new BudgetService().update({ ...current, ...overrides, historyOptions });
    };

    const rawRow = (id: string) =>
        sqlite.db!.prepare("SELECT * FROM budgets WHERE id = ?").get(id) as Record<string, unknown>;

    it("a deactivated budget is still loaded by getAll / getById, as inactive", async () => {
        const id = await create();

        await update(id, { isActive: false });

        const all = await new BudgetService().getAll();

        expect(all.map(b => [b.id, b.isActive])).toEqual([[id, false]]);
        expect((await new BudgetService().getById(id))?.isActive).toBe(false);
        expect(rawRow(id).deleted_at).toBeNull();
    });

    it("an inactive budget can be edited and stays inactive; nothing else changes", async () => {
        const id = await create();

        await update(id, { isActive: false });
        // B1: a rename is confirmed explicitly.
        await update(id, { name: "Food (old)", amount: 12000 }, { confirmRename: true, today: "2026-11-18" });

        const row = rawRow(id);

        expect(row).toMatchObject({
            name: "Food (old)",
            amount: 12000,
            is_active: 0,
            category_id: "cat-food",
            currency_id: INR,
            start_date: "2026-01-01",
            deleted_at: null,
        });
    });

    it("an inactive budget that overlaps an active one can be edited (inactive budgets are not duplicates)", async () => {
        const oldId = await create({ name: "Old food" });

        await update(oldId, { isActive: false });
        await create({ name: "New food" });

        await expect(update(oldId, { amount: 9000 })).resolves.toBeUndefined();
    });

    it("reactivating is refused while an overlapping active budget exists - the existing duplicate safeguard", async () => {
        const oldId = await create({ name: "Old food" });

        await update(oldId, { isActive: false });
        await create({ name: "New food" });

        await expect(update(oldId, { isActive: true })).rejects.toThrow(
            /active budget for this category already exists/
        );
        expect(rawRow(oldId).is_active).toBe(0);
    });

    it("reactivating succeeds when nothing overlaps, and the budget counts again", async () => {
        const id = await create();

        await update(id, { isActive: false });
        await update(id, { isActive: true });

        const budgets = await new BudgetService().getAll();
        const summary = calculateBudgetSpending({
            budgets,
            transactions: [expense()],
            month: march2026,
            currencyId: INR,
        });

        expect(rawRow(id).is_active).toBe(1);
        expect(summary.lines.map(line => line.budgetId)).toEqual([id]);
        expect(summary.inactiveLines).toEqual([]);
    });

    it("deleting an inactive budget soft-deletes it: gone from the app, row kept with deleted_at", async () => {
        const id = await create();
        const keepId = await create({ name: "Travel", categoryId: "cat-travel" });

        await update(id, { isActive: false });
        await new BudgetService().delete(id);

        expect((await new BudgetService().getAll()).map(b => b.id)).toEqual([keepId]);
        expect(await new BudgetService().getById(id)).toBeNull();
        expect(rawRow(id).deleted_at).not.toBeNull();
        expect(rawRow(id).is_active).toBe(0);
        expect(rawRow(keepId).deleted_at).toBeNull();
    });

    it("a deleted budget cannot be edited or reactivated", async () => {
        const id = await create();

        await update(id, { isActive: false });

        const snapshot = (await new BudgetService().getById(id))!;

        await new BudgetService().delete(id);

        await expect(
            new BudgetService().update({ ...snapshot, isActive: true })
        ).rejects.toThrow("This budget no longer exists.");
        expect(rawRow(id).is_active).toBe(0);
    });

    it("BudgetRepository keeps inactive and deleted apart", async () => {
        const active = await create({ name: "A", categoryId: "cat-food" });
        const inactive = await create({ name: "B", categoryId: "cat-travel", isActive: false });
        // Travel's only other budget is inactive, so this does not overlap.
        const deleted = await create({ name: "C", categoryId: "cat-travel" });

        await new BudgetService().delete(deleted);

        const loaded = await new BudgetRepository().getAll();

        expect(loaded.map(b => b.id).sort()).toEqual([active, inactive].sort());
        expect(loaded.find(b => b.id === inactive)?.isActive).toBeFalsy();
    });
});
