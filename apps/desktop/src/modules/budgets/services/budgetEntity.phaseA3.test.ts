import { DatabaseSync } from "node:sqlite";

import { beforeEach, describe, expect, it, vi } from "vitest";

import { migrations } from "@/core/database/migrations/registry";

import type { Budget, BudgetUpdateHistoryOptions } from "../types";

import { BudgetService } from "./BudgetService";
import {
    buildAccountCurrencyMap,
    buildAccountEntityMap,
    calculateAllBudgetsSpending,
    calculateBudgetSpending,
    calculateYearBudgetSpending,
    type BudgetLedgerEntry,
    type BudgetSpendingSummary,
} from "./budgetSpending";

// ---------------------------------------------------------------------
// Phase A3 (D5) - business entity scope.
//  - A transaction's entity is its ACCOUNT's entity (accounts.
//    business_entity_id) - never inferred from its category.
//  - An entity budget claims only spending on that entity's accounts; a
//    Personal Finance budget (no entity) only spending on accounts with
//    no entity. Each transaction has exactly one scope, so it can never
//    count against two entity budgets.
//  - A transaction whose account is unknown is claimed by no budget; it
//    stays in the ledger totals as unbudgeted spending.
// Also: (D4) editing a budget through the real service keeps its end
// date.
// ---------------------------------------------------------------------

const INR = "INR";
const USD = "USD";
const NOV = new Date(2026, 10, 15);

const accounts = [
    { id: "acc-personal", currencyId: INR, businessEntityId: null },
    { id: "acc-netedge", currencyId: INR, businessEntityId: "ent-netedge" },
    { id: "acc-netedge-card", currencyId: INR, businessEntityId: "ent-netedge" },
    { id: "acc-acme", currencyId: INR, businessEntityId: "ent-acme" },
    // The account still points at an entity that has since been deleted.
    { id: "acc-old-entity", currencyId: INR, businessEntityId: "ent-deleted" },
    // A blank stored entity id is "no entity".
    { id: "acc-blank-entity", currencyId: INR, businessEntityId: "" },
    { id: "acc-netedge-usd", currencyId: USD, businessEntityId: "ent-netedge" },
];

const accountEntityById = buildAccountEntityMap(accounts);
const accountCurrencyById = buildAccountCurrencyMap(accounts);

function makeBudget(overrides: Partial<Budget> = {}): Budget {
    return {
        id: "b",
        name: "Budget",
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
    accountId: string | undefined,
    amount: number,
    categoryId: string | null = "cat-food",
    transactionDate = "2026-11-10"
): BudgetLedgerEntry {
    return { type: "expense", amount, transactionDate, categoryId, accountId };
}

const personalFood = makeBudget({ id: "personal-food", name: "Personal food" });
const netedgeFood = makeBudget({
    id: "netedge-food",
    name: "Netedge food",
    businessEntityId: "ent-netedge",
});
const acmeFood = makeBudget({ id: "acme-food", name: "Acme food", businessEntityId: "ent-acme" });

const ledger = [
    expense("acc-personal", 100),
    expense("acc-netedge", 200),
    expense("acc-netedge-card", 300),
    expense("acc-acme", 400),
    expense("acc-old-entity", 800),
    expense("acc-blank-entity", 1600),
    expense("acc-missing", 3200), // account not in the map
    expense("acc-netedge-usd", 6400), // other currency
];

const actualOf = (summary: BudgetSpendingSummary, id: string) =>
    [...summary.lines, ...summary.inactiveLines].find(line => line.budgetId === id)?.actualAmount;

describe("entity-scoped budgets (Phase A3, D5)", () => {
    const run = (budgets: Budget[], transactions = ledger) =>
        calculateBudgetSpending({
            budgets,
            transactions,
            month: NOV,
            currencyId: INR,
            accountCurrencyById,
            accountEntityById,
        });

    it("each budget claims only its own entity's accounts; Personal Finance claims accounts with no entity", () => {
        const summary = run([personalFood, netedgeFood, acmeFood]);

        expect(actualOf(summary, "personal-food")).toBe(1700); // 100 + blank-entity 1600
        expect(actualOf(summary, "netedge-food")).toBe(500); // bank 200 + card 300
        expect(actualOf(summary, "acme-food")).toBe(400);
    });

    it("never counts one transaction against two entity budgets: line actuals add up to the budgeted total", () => {
        const summary = run([personalFood, netedgeFood, acmeFood]);
        const sumOfLines = summary.lines.reduce((sum, line) => sum + line.actualAmount, 0);

        expect(sumOfLines).toBe(2600);
        expect(summary.budgetedActual).toBe(2600);
        expect(summary.totalBudgetAmount).toBe(30000);
    });

    it("spending of an entity with no budget, of a deleted entity and of an unknown account is unbudgeted", () => {
        const summary = run([personalFood, netedgeFood, acmeFood]);

        // INR ledger: 100+200+300+400+800+1600 = 3400. acc-missing has no
        // known currency, so the currency map already leaves it out.
        expect(summary.totalExpense).toBe(3400);
        expect(summary.unbudgetedSpending).toBe(800);
    });

    it("a budget for a since-deleted entity still claims that entity's accounts (no re-attribution)", () => {
        const oldEntityFood = makeBudget({ id: "old", businessEntityId: "ent-deleted" });
        const summary = run([personalFood, oldEntityFood]);

        expect(actualOf(summary, "old")).toBe(800);
        expect(actualOf(summary, "personal-food")).toBe(1700);
    });

    it("an unknown account is claimed by no budget, even with no currency map", () => {
        const summary = calculateBudgetSpending({
            budgets: [personalFood, netedgeFood],
            transactions: [expense("acc-missing", 3200), expense(undefined, 50), expense("acc-personal", 100)],
            month: NOV,
            currencyId: INR,
            accountEntityById,
        });

        expect(actualOf(summary, "personal-food")).toBe(100);
        expect(actualOf(summary, "netedge-food")).toBe(0);
        expect(summary.totalExpense).toBe(3350);
        expect(summary.unbudgetedSpending).toBe(3250);
    });

    it("an overall (no-category) Personal budget covers only personal spending, of every category", () => {
        const personalOverall = makeBudget({ id: "personal-all", categoryId: null });
        const summary = run([personalOverall], [
            expense("acc-personal", 100, "cat-food"),
            expense("acc-personal", 50, "cat-travel"),
            expense("acc-personal", 25, null),
            expense("acc-netedge", 1000, "cat-travel"),
        ]);

        expect(actualOf(summary, "personal-all")).toBe(175);
    });

    it("other-currency spending of the same entity stays in its own currency", () => {
        const usdNetedge = makeBudget({ id: "usd", currencyId: USD, businessEntityId: "ent-netedge" });
        const summary = calculateBudgetSpending({
            budgets: [usdNetedge],
            transactions: ledger,
            month: NOV,
            currencyId: USD,
            accountCurrencyById,
            accountEntityById,
        });

        expect(actualOf(summary, "usd")).toBe(6400);
        expect(summary.totalExpense).toBe(6400);
    });

    it("inactive entity budgets are scoped the same way (A2)", () => {
        const summary = run([{ ...netedgeFood, isActive: false }]);

        expect(actualOf(summary, "netedge-food")).toBe(500);
        expect(summary.budgetedActual).toBe(0);
    });

    it("applies in Year and All Budgets views too, with QUARTERLY periods", () => {
        const quarterlyAcme = makeBudget({
            id: "acme-q",
            businessEntityId: "ent-acme",
            periodType: "QUARTERLY",
            amount: 3000,
            startDate: "2026-11-01",
        });
        const transactions = [
            expense("acc-acme", 400, "cat-food", "2026-11-10"),
            expense("acc-acme", 500, "cat-food", "2027-01-31"),
            expense("acc-netedge", 9000, "cat-food", "2026-12-01"),
        ];
        const common = { budgets: [quarterlyAcme], transactions, currencyId: INR, accountCurrencyById, accountEntityById };

        expect(actualOf(calculateYearBudgetSpending({ ...common, month: NOV }), "acme-q")).toBe(900);
        // All Budgets counts through today (16 Nov) only: the 2027-01-31
        // expense is future-dated and left out (Phase A3 cutoff).
        expect(
            actualOf(calculateAllBudgetsSpending({ ...common, asOf: new Date(2026, 10, 16) }), "acme-q")
        ).toBe(400);
    });

    it("without an entity map, entities are ignored (pre-A3 behaviour for hand-built callers)", () => {
        const summary = calculateBudgetSpending({
            budgets: [netedgeFood],
            transactions: [expense("acc-personal", 100), expense("acc-acme", 400)],
            month: NOV,
            currencyId: INR,
        });

        expect(actualOf(summary, "netedge-food")).toBe(500);
    });

    it("buildAccountEntityMap keeps every account, null for no / blank entity", () => {
        expect(accountEntityById.get("acc-personal")).toBeNull();
        expect(accountEntityById.get("acc-blank-entity")).toBeNull();
        expect(accountEntityById.get("acc-old-entity")).toBe("ent-deleted");
        expect(accountEntityById.has("acc-missing")).toBe(false);
    });
});

// ---------------------------------------------------------------------
// BudgetService on a schema built from every app migration: edits keep
// end dates (D4), and duplicates respect entity scope (D5).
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

describe("BudgetService (real SQL)", () => {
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
            INSERT INTO business_entities (id, name, currency_id) VALUES ('ent-netedge', 'Netedge', 'INR');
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

    const endDateOf = (id: string) =>
        (sqlite.db!.prepare("SELECT end_date FROM budgets WHERE id = ?").get(id) as { end_date: string | null })
            .end_date;

    it.each(["MONTHLY", "QUARTERLY", "YEARLY"] as const)(
        "a %s budget with an end date keeps it through an unrelated edit",
        async periodType => {
            const id = await create({ periodType, endDate: "2026-09-10" });

            // B1: the budget ended on 2026-09-10, so changing its amount
            // rewrites completed periods - Correct All History, confirmed,
            // plus the rename confirmation.
            await update(
                id,
                { name: "Food (renamed)", amount: 12000 },
                { mode: "correctAll", confirmHistoricalChange: true, confirmRename: true, today: "2026-11-18" }
            );

            expect(endDateOf(id)).toBe("2026-09-10");
        }
    );

    it("changing CUSTOM to MONTHLY keeps the end date", async () => {
        const id = await create({ periodType: "CUSTOM", endDate: "2026-03-31" });

        // B1: a period type change is an identity correction, chosen and
        // confirmed explicitly.
        await update(
            id,
            { periodType: "MONTHLY" },
            { identityMode: "correct", confirmHistoricalChange: true, today: "2026-11-18" }
        );

        expect(endDateOf(id)).toBe("2026-03-31");
    });

    it("a Personal Finance and an entity budget for one category can coexist (disjoint spending)", async () => {
        await create({ name: "Personal food" });

        await expect(create({ name: "Netedge food", businessEntityId: "ent-netedge" })).resolves.toBeTruthy();
    });

    it("a quarterly budget's whole last quarter blocks an overlapping monthly duplicate", async () => {
        await create({ name: "Quarterly food", periodType: "QUARTERLY", startDate: "2026-01-15", endDate: "2026-05-10" });

        await expect(create({ name: "June food", startDate: "2026-06-01" })).rejects.toThrow(/overlapping period/);
        await expect(create({ name: "July food", startDate: "2026-07-01" })).resolves.toBeTruthy();
    });
});
