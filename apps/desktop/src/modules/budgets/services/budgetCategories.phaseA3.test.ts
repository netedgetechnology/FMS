import { DatabaseSync } from "node:sqlite";

import { beforeEach, describe, expect, it, vi } from "vitest";

import { migrations } from "@/core/database/migrations/registry";

import { budgetSubcategoryNames } from "../components/BudgetForm";
import type { Budget } from "../types";

import { BudgetService } from "./BudgetService";
import {
    budgetCategoryIds,
    buildCategoryParentMap,
    descendantCategoryIds,
} from "./budgetCategoryScope";
import {
    buildBudgetReportRows,
    filterBudgetReportRows,
    PERSONAL_FINANCE_LABEL,
    UNKNOWN_ENTITY_LABEL,
} from "./budgetReportView";
import {
    buildAccountEntityMap,
    calculateAllBudgetsSpending,
    calculateBudgetSpending,
    calculateBudgetSpendingForView,
    calculateYearBudgetSpending,
    type BudgetLedgerEntry,
    type BudgetSpendingSummary,
} from "./budgetSpending";
import {
    budgetIdentitiesConflict,
    findConflictingBudget,
    type BudgetConflictIdentity,
} from "./budgetValidation";

// ---------------------------------------------------------------------
// Phase A3 (D6) - parent / child categories, plus the All Budgets
// ledger-scope fix and the entity label on report rows.
//
// Hierarchy used throughout (categories.parent_id):
//
//   Travel ─┬─ Flights ── Lounges
//           ├─ Hotels
//           └─ Old Taxi      (soft-deleted subcategory)
//   Food    (no children)
// ---------------------------------------------------------------------

const INR = "INR";
const USD = "USD";
const NOV = new Date(2026, 10, 15);

const categoryLinks = [
    { id: "cat-travel", parentId: null },
    { id: "cat-flights", parentId: "cat-travel" },
    { id: "cat-lounges", parentId: "cat-flights" },
    { id: "cat-hotels", parentId: "cat-travel" },
    { id: "cat-old-taxi", parentId: "cat-travel" },
    { id: "cat-food", parentId: null },
];

const categoryParentById = buildCategoryParentMap(categoryLinks);

function makeBudget(overrides: Partial<Budget> = {}): Budget {
    return {
        id: "b",
        name: "Budget",
        categoryId: "cat-travel",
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
    categoryId: string | null,
    amount: number,
    transactionDate = "2026-11-10",
    accountId?: string
): BudgetLedgerEntry {
    return { type: "expense", amount, transactionDate, categoryId, accountId };
}

const ledger = [
    expense("cat-travel", 1000),
    expense("cat-flights", 200),
    expense("cat-lounges", 30),
    expense("cat-hotels", 4000),
    expense("cat-old-taxi", 5),
    expense("cat-food", 60000),
    expense(null, 7),
];
const LEDGER_TOTAL = 1000 + 200 + 30 + 4000 + 5 + 60000 + 7;

const lineOf = (summary: BudgetSpendingSummary, id: string) => {
    const line = [...summary.lines, ...summary.inactiveLines].find(item => item.budgetId === id);

    if (!line) {
        throw new Error(`no line ${id}`);
    }

    return line;
};

describe("D6 - category scope helpers", () => {
    it("descendants are found at any depth, including soft-deleted subcategories", () => {
        expect([...descendantCategoryIds("cat-travel", categoryParentById)].sort()).toEqual([
            "cat-flights",
            "cat-hotels",
            "cat-lounges",
            "cat-old-taxi",
        ]);
        expect([...descendantCategoryIds("cat-flights", categoryParentById)]).toEqual(["cat-lounges"]);
        expect(descendantCategoryIds("cat-food", categoryParentById).size).toBe(0);
    });

    it("a budget's categories: its own only by default; its subtree when it includes subcategories; null for overall", () => {
        expect([...budgetCategoryIds({ categoryId: "cat-travel" }, categoryParentById)!]).toEqual(["cat-travel"]);
        expect([...budgetCategoryIds({ categoryId: "cat-travel", includeChildCategories: false }, categoryParentById)!]).toEqual(["cat-travel"]);
        expect([...budgetCategoryIds({ categoryId: "cat-travel", includeChildCategories: true }, categoryParentById)!].sort()).toEqual([
            "cat-flights",
            "cat-hotels",
            "cat-lounges",
            "cat-old-taxi",
            "cat-travel",
        ]);
        expect(budgetCategoryIds({ categoryId: null, includeChildCategories: true }, categoryParentById)).toBeNull();
    });

    it("without a hierarchy map, an including budget falls back to its own category", () => {
        expect([...budgetCategoryIds({ categoryId: "cat-travel", includeChildCategories: true })!]).toEqual(["cat-travel"]);
    });

    it("a cyclic hierarchy is walked safely (each category once)", () => {
        const cyclic = buildCategoryParentMap([
            { id: "a", parentId: "c" },
            { id: "b", parentId: "a" },
            { id: "c", parentId: "b" },
        ]);

        expect([...descendantCategoryIds("a", cyclic)].sort()).toEqual(["b", "c"]);
        expect([...budgetCategoryIds({ categoryId: "a", includeChildCategories: true }, cyclic)!].sort()).toEqual(["a", "b", "c"]);
    });

    it("blank parent ids are top-level", () => {
        const map = buildCategoryParentMap([{ id: "x", parentId: "" }, { id: "y", parentId: undefined }]);

        expect(map.get("x")).toBeNull();
        expect(map.get("y")).toBeNull();
    });
});

describe("D6 - spending engine", () => {
    const month = (budgets: Budget[], extra: Partial<Parameters<typeof calculateBudgetSpending>[0]> = {}) =>
        calculateBudgetSpending({ budgets, transactions: ledger, month: NOV, currencyId: INR, categoryParentById, ...extra });

    it("default (direct category only) is unchanged: subcategory spending is unbudgeted", () => {
        const summary = month([makeBudget({ id: "travel" })]);

        expect(lineOf(summary, "travel").actualAmount).toBe(1000);
        expect(lineOf(summary, "travel").includeChildCategories).toBe(false);
        expect(summary.budgetedActual).toBe(1000);
        expect(summary.unbudgetedSpending).toBe(LEDGER_TOTAL - 1000);
    });

    it("including subcategories counts children, grandchildren and soft-deleted subcategories", () => {
        const summary = month([makeBudget({ id: "travel", includeChildCategories: true })]);

        expect(lineOf(summary, "travel").actualAmount).toBe(1000 + 200 + 30 + 4000 + 5);
        expect(lineOf(summary, "travel").includeChildCategories).toBe(true);
        expect(summary.budgetedActual).toBe(5235);
        expect(summary.unbudgetedSpending).toBe(LEDGER_TOTAL - 5235);
        expect(summary.totalExpense).toBe(LEDGER_TOTAL);
    });

    it("a mid-level budget including subcategories counts only its own subtree", () => {
        const summary = month([makeBudget({ id: "flights", categoryId: "cat-flights", includeChildCategories: true })]);

        expect(lineOf(summary, "flights").actualAmount).toBe(230);
    });

    it("without categoryParentById an including budget counts its own category only (safe fallback)", () => {
        const summary = month([makeBudget({ id: "travel", includeChildCategories: true })], { categoryParentById: undefined });

        expect(lineOf(summary, "travel").actualAmount).toBe(1000);
    });

    it("a parent-with-children and a child budget side by side never double-count in the totals", () => {
        // Duplicate detection blocks this pair when both are active; it can
        // still arise from data written before the rule, or when the
        // hierarchy changes after both exist. Each line shows its own
        // view; the totals count every expense once.
        const summary = month([
            makeBudget({ id: "travel", includeChildCategories: true, amount: 10000 }),
            makeBudget({ id: "hotels", categoryId: "cat-hotels", amount: 5000 }),
        ]);

        expect(lineOf(summary, "travel").actualAmount).toBe(5235);
        expect(lineOf(summary, "hotels").actualAmount).toBe(4000);
        expect(summary.totalBudgetAmount).toBe(15000);
        expect(summary.budgetedActual).toBe(5235);
        expect(summary.unbudgetedSpending).toBe(LEDGER_TOTAL - 5235);
    });

    it("an overall budget ignores the flag (it already covers every category)", () => {
        const summary = month([makeBudget({ id: "overall", categoryId: null, includeChildCategories: true })]);

        expect(lineOf(summary, "overall").includeChildCategories).toBe(false);
        expect(lineOf(summary, "overall").actualAmount).toBe(LEDGER_TOTAL);
    });

    it("subcategory spending still respects the entity scope (D5)", () => {
        const accountEntityById = buildAccountEntityMap([
            { id: "acc-personal", businessEntityId: null },
            { id: "acc-biz", businessEntityId: "ent-biz" },
        ]);
        const summary = calculateBudgetSpending({
            budgets: [makeBudget({ id: "biz-travel", businessEntityId: "ent-biz", includeChildCategories: true })],
            transactions: [
                expense("cat-flights", 200, "2026-11-10", "acc-biz"),
                expense("cat-hotels", 4000, "2026-11-10", "acc-personal"),
            ],
            month: NOV,
            currencyId: INR,
            accountEntityById,
            categoryParentById,
        });

        expect(lineOf(summary, "biz-travel").actualAmount).toBe(200);
        expect(summary.unbudgetedSpending).toBe(4000);
    });

    it("Month, Year and All Budgets views apply the same subtree", () => {
        const budgets = [makeBudget({ id: "travel", startDate: "2026-11-01", includeChildCategories: true })];
        const input = { budgets, transactions: ledger, month: NOV, currencyId: INR, categoryParentById, asOf: NOV };

        for (const viewMode of ["month", "year", "range", "all"] as const) {
            const summary = calculateBudgetSpendingForView({ ...input, viewMode });

            expect(lineOf(summary, "travel").actualAmount).toBe(5235);
        }

        expect(calculateYearBudgetSpending(input).budgetedActual).toBe(5235);
    });

    it("an inactive including budget is measured the same way but never counted", () => {
        const summary = month([makeBudget({ id: "travel", includeChildCategories: true, isActive: false })]);

        expect(summary.lines).toHaveLength(0);
        expect(lineOf(summary, "travel").actualAmount).toBe(5235);
        expect(summary.budgetedActual).toBe(0);
        expect(summary.unbudgetedSpending).toBe(LEDGER_TOTAL);
    });
});

describe("D6 - duplicate detection", () => {
    const identity = (overrides: Partial<BudgetConflictIdentity> = {}): BudgetConflictIdentity => ({
        categoryId: "cat-travel",
        currencyId: INR,
        businessEntityId: null,
        startDate: "2026-01-01",
        endDate: null,
        periodType: "MONTHLY",
        ...overrides,
    });

    const parentAll = identity({ includeChildCategories: true });
    const parentOnly = identity();
    const hotels = identity({ categoryId: "cat-hotels" });
    const lounges = identity({ categoryId: "cat-lounges" });
    const food = identity({ categoryId: "cat-food", includeChildCategories: true });

    it("a parent budget including subcategories conflicts with a budget on any subcategory, at any depth", () => {
        expect(budgetIdentitiesConflict(parentAll, hotels, categoryParentById)).toBe(true);
        expect(budgetIdentitiesConflict(hotels, parentAll, categoryParentById)).toBe(true);
        expect(budgetIdentitiesConflict(parentAll, lounges, categoryParentById)).toBe(true);
        expect(budgetIdentitiesConflict(identity({ categoryId: "cat-old-taxi" }), parentAll, categoryParentById)).toBe(true);
    });

    it("a direct-only parent budget and a subcategory budget are disjoint and may coexist", () => {
        expect(budgetIdentitiesConflict(parentOnly, hotels, categoryParentById)).toBe(false);
    });

    it("the same category conflicts whether or not either includes subcategories", () => {
        expect(budgetIdentitiesConflict(parentAll, parentOnly, categoryParentById)).toBe(true);
        expect(budgetIdentitiesConflict(parentOnly, parentOnly, categoryParentById)).toBe(true);
    });

    it("siblings and unrelated trees never conflict", () => {
        expect(budgetIdentitiesConflict(hotels, identity({ categoryId: "cat-flights", includeChildCategories: true }), categoryParentById)).toBe(false);
        expect(budgetIdentitiesConflict(parentAll, food, categoryParentById)).toBe(false);
    });

    it("a hierarchy overlap still needs the same currency, entity and overlapping months", () => {
        expect(budgetIdentitiesConflict(parentAll, { ...hotels, currencyId: USD }, categoryParentById)).toBe(false);
        expect(budgetIdentitiesConflict(parentAll, { ...hotels, businessEntityId: "ent-biz" }, categoryParentById)).toBe(false);
        expect(
            budgetIdentitiesConflict(
                { ...parentAll, endDate: "2026-03-31" },
                { ...hotels, startDate: "2026-04-01" },
                categoryParentById
            )
        ).toBe(false);
        // A quarterly parent's whole last quarter still overlaps (D4).
        expect(
            budgetIdentitiesConflict(
                { ...parentAll, periodType: "QUARTERLY", endDate: "2026-02-10" },
                { ...hotels, startDate: "2026-03-01" },
                categoryParentById
            )
        ).toBe(true);
    });

    it("overall budgets keep the original rule", () => {
        const overall = identity({ categoryId: null, includeChildCategories: true });

        expect(budgetIdentitiesConflict(overall, identity({ categoryId: null }), categoryParentById)).toBe(true);
        expect(budgetIdentitiesConflict(overall, parentAll, categoryParentById)).toBe(false);
    });

    it("without the hierarchy map only identical categories conflict (pre-D6 rule)", () => {
        expect(budgetIdentitiesConflict(parentAll, hotels)).toBe(false);
        expect(budgetIdentitiesConflict(parentAll, parentOnly)).toBe(true);
    });

    it("findConflictingBudget skips inactive budgets and the budget itself", () => {
        const existing = [
            makeBudget({ id: "hotels-old", categoryId: "cat-hotels", isActive: false }),
            makeBudget({ id: "self", includeChildCategories: true }),
        ];

        expect(findConflictingBudget({ ...parentAll, id: "self" }, existing, categoryParentById)).toBeNull();
        expect(findConflictingBudget(parentAll, existing, categoryParentById)?.id).toBe("self");
        expect(findConflictingBudget(hotels, existing, categoryParentById)?.id).toBe("self");
    });
});

describe("All Budgets ledger scope (approved decision 7)", () => {
    const all = (budgets: Budget[], transactions: BudgetLedgerEntry[]) =>
        calculateAllBudgetsSpending({ budgets, transactions, currencyId: INR, asOf: NOV });

    it("a currency whose budgets are all inactive shows its spending as unbudgeted (was 0)", () => {
        const summary = all(
            [makeBudget({ id: "parked", categoryId: "cat-food", startDate: "2026-11-01", isActive: false })],
            [expense("cat-food", 20, "2026-11-09")]
        );

        expect(summary.lines).toHaveLength(0);
        expect(lineOf(summary, "parked").actualAmount).toBe(20);
        expect(summary.totalExpense).toBe(20);
        expect(summary.unbudgetedSpending).toBe(20);
        expect(summary.budgetedActual).toBe(0);
    });

    it("the ledger starts at the earliest budget's first period - active or inactive - and spending before it stays out", () => {
        const summary = all(
            [
                makeBudget({ id: "old", categoryId: "cat-hotels", startDate: "2026-03-15", endDate: "2026-04-30", isActive: false }),
                makeBudget({ id: "now", categoryId: "cat-food", startDate: "2026-09-01" }),
            ],
            [
                expense("cat-food", 1, "2026-02-28"),
                expense("cat-food", 10, "2026-03-01"),
                expense("cat-hotels", 100, "2026-06-15"),
                expense("cat-food", 1000, "2026-10-05"),
            ]
        );

        // March 1st: the inactive Monthly budget's first period starts on
        // the first of its start month.
        expect(summary.totalExpense).toBe(1110);
        expect(summary.budgetedActual).toBe(1000);
        // March's food and June's gap spending are unbudgeted.
        expect(summary.unbudgetedSpending).toBe(110);
    });

    it("a Quarterly budget that starts mid-month opens the ledger on the 1st of that month", () => {
        const summary = all(
            [makeBudget({ id: "q", periodType: "QUARTERLY", categoryId: "cat-food", startDate: "2026-07-20" })],
            [expense("cat-food", 5, "2026-07-02"), expense("cat-food", 50, "2026-06-30")]
        );

        expect(summary.totalExpense).toBe(5);
    });

    it("no budget in the currency - no ledger scope, as before", () => {
        const summary = all([], [expense("cat-food", 20)]);

        expect(summary.totalExpense).toBe(0);
        expect(summary.unbudgetedSpending).toBe(0);
    });

    it("the Month view is unchanged: still the calendar month", () => {
        const summary = calculateBudgetSpending({
            budgets: [makeBudget({ id: "parked", categoryId: "cat-food", isActive: false })],
            transactions: [expense("cat-food", 20, "2026-11-09"), expense("cat-food", 300, "2026-10-09")],
            month: NOV,
            currencyId: INR,
        });

        expect(summary.totalExpense).toBe(20);
        expect(summary.unbudgetedSpending).toBe(20);
    });
});

describe("Report rows - business entity label and subcategory flag", () => {
    const summary = calculateBudgetSpending({
        budgets: [
            makeBudget({ id: "personal", name: "Personal travel", includeChildCategories: true }),
            makeBudget({ id: "biz", name: "Biz food", categoryId: "cat-food", businessEntityId: "ent-biz" }),
            makeBudget({ id: "gone", name: "Old entity food", categoryId: "cat-food", businessEntityId: "ent-gone" }),
        ],
        transactions: ledger,
        month: NOV,
        currencyId: INR,
        categoryParentById,
    });
    const names = new Map([
        ["cat-travel", "Travel"],
        ["cat-food", "Food"],
    ]);
    const entities = new Map([["ent-biz", "Biz Pvt Ltd"]]);

    it("each row names its entity: the entity, Personal Finance, or Unknown entity", () => {
        const rows = buildBudgetReportRows(summary, names, { businessEntityNameById: entities });
        const byId = new Map(rows.map(row => [row.budgetId, row]));

        expect(byId.get("personal")!.businessEntityLabel).toBe(PERSONAL_FINANCE_LABEL);
        expect(byId.get("biz")!.businessEntityLabel).toBe("Biz Pvt Ltd");
        expect(byId.get("gone")!.businessEntityLabel).toBe(UNKNOWN_ENTITY_LABEL);
        expect(byId.get("personal")!.includeChildCategories).toBe(true);
        expect(byId.get("biz")!.includeChildCategories).toBe(false);
    });

    it("without entity names (Dashboard) the label is null", () => {
        expect(buildBudgetReportRows(summary, names).every(row => row.businessEntityLabel === null)).toBe(true);
    });

    it("search matches the entity name", () => {
        const rows = buildBudgetReportRows(summary, names, { businessEntityNameById: entities });

        expect(filterBudgetReportRows(rows, "biz pvt").map(row => row.budgetId)).toEqual(["biz"]);
        expect(filterBudgetReportRows(rows, "personal finance").map(row => row.budgetId)).toEqual(["personal"]);
    });
});

describe("BudgetForm - subcategory names", () => {
    const categories = [
        { id: "cat-travel", parentId: null, name: "Travel" },
        { id: "cat-hotels", parentId: "cat-travel", name: "Hotels" },
        { id: "cat-flights", parentId: "cat-travel", name: "Flights" },
        { id: "cat-lounges", parentId: "cat-flights", name: "Lounges" },
        { id: "cat-food", parentId: null, name: "Food" },
    ];

    it("lists every category below the selected one, sorted", () => {
        expect(budgetSubcategoryNames("cat-travel", categories)).toEqual(["Flights", "Hotels", "Lounges"]);
        expect(budgetSubcategoryNames("cat-food", categories)).toEqual([]);
        expect(budgetSubcategoryNames("", categories)).toEqual([]);
        expect(budgetSubcategoryNames(null, categories)).toEqual([]);
    });
});

// ---------------------------------------------------------------------
// BudgetService on a schema built from every app migration (incl. 055).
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

describe("BudgetService (real SQL) - include_child_categories", () => {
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
            INSERT INTO categories (id, name, category_type) VALUES ('cat-travel', 'Travel', 'EXPENSE');
            INSERT INTO categories (id, name, category_type, parent_id) VALUES ('cat-hotels', 'Hotels', 'EXPENSE', 'cat-travel');
            INSERT INTO categories (id, name, category_type, parent_id, deleted_at) VALUES ('cat-old-taxi', 'Old Taxi', 'EXPENSE', 'cat-travel', '2026-05-01 00:00:00');
            INSERT INTO categories (id, name, category_type) VALUES ('cat-food', 'Food', 'EXPENSE');
        `);

        sqlite.db = db;
    });

    const create = (overrides: Record<string, unknown> = {}) =>
        new BudgetService().create({
            name: "Travel",
            categoryId: "cat-travel",
            amount: 10000,
            periodType: "MONTHLY",
            startDate: "2026-01-01",
            endDate: null,
            currencyId: INR,
            alertThreshold: 80,
            isActive: true,
            ...overrides,
        });

    const storedFlag = (id: string) =>
        (sqlite.db!.prepare("SELECT include_child_categories AS flag FROM budgets WHERE id = ?").get(id) as { flag: number }).flag;

    it("a budget created without the option stores 0; with it, 1 - and reads back as a boolean", async () => {
        const plain = await create({ name: "Food", categoryId: "cat-food" });
        const withChildren = await create({ includeChildCategories: true });

        expect(storedFlag(plain)).toBe(0);
        expect(storedFlag(withChildren)).toBe(1);
        expect((await new BudgetService().getById(withChildren))!.includeChildCategories).toBe(true);
        expect((await new BudgetService().getAll()).find(budget => budget.id === plain)!.includeChildCategories).toBe(false);
    });

    it("an overall budget never stores the option", async () => {
        const id = await create({ categoryId: null, includeChildCategories: true });

        expect(storedFlag(id)).toBe(0);
    });

    it("an edit that does not send the option keeps it; an explicit false clears it", async () => {
        const id = await create({ includeChildCategories: true });
        const service = new BudgetService();
        const { includeChildCategories: _flag, ...rest } = (await service.getById(id))!;

        // B1: each save renames the budget, which is confirmed explicitly.
        const historyOptions = { confirmRename: true, today: "2026-11-18" };

        await service.update({ ...rest, name: "Travel (renamed)", historyOptions });
        expect(storedFlag(id)).toBe(1);

        await service.update({ ...rest, includeChildCategories: false, historyOptions });
        expect(storedFlag(id)).toBe(0);
    });

    it("a parent budget including subcategories cannot overlap an active subcategory budget - either way round", async () => {
        await create({ name: "Hotels", categoryId: "cat-hotels" });

        await expect(create({ includeChildCategories: true })).rejects.toThrow(/parent category or subcategory/);
        await expect(create({ name: "Travel direct" })).resolves.toBeTruthy();
    });

    it("a subcategory budget cannot be added under an active parent budget that includes it", async () => {
        await create({ includeChildCategories: true });

        await expect(create({ name: "Hotels", categoryId: "cat-hotels" })).rejects.toThrow(/parent category or subcategory/);
        await expect(create({ name: "Food", categoryId: "cat-food" })).resolves.toBeTruthy();
    });

    it("an older active budget on a since-deleted subcategory still blocks a parent budget that includes it", async () => {
        sqlite.db!.exec(`
            INSERT INTO budgets (id, name, category_id, amount, period_type, start_date, currency_id, alert_threshold, is_active, created_at, updated_at)
            VALUES ('taxi', 'Taxi (historical)', 'cat-old-taxi', 500, 'MONTHLY', '2026-01-01', 'INR', 80, 1, 'x', 'x')
        `);

        await expect(create({ includeChildCategories: true })).rejects.toThrow(/parent category or subcategory/);
    });

    it("turning the option on in an edit is checked too", async () => {
        await create({ name: "Hotels", categoryId: "cat-hotels" });
        const id = await create({ name: "Travel direct" });
        const service = new BudgetService();

        await expect(service.update({ ...(await service.getById(id))!, includeChildCategories: true })).rejects.toThrow(
            /parent category or subcategory/
        );
        expect(storedFlag(id)).toBe(0);
    });

    it("non-overlapping months, an inactive subcategory budget or another entity do not block", async () => {
        sqlite.db!.exec("INSERT INTO business_entities (id, name, currency_id) VALUES ('ent-biz', 'Biz', 'INR')");
        await create({ name: "Hotels Jan-Mar", categoryId: "cat-hotels", endDate: "2026-03-31", startDate: "2026-01-01" });
        await create({ name: "Hotels parked", categoryId: "cat-hotels", startDate: "2026-04-01", isActive: false });
        await create({ name: "Biz hotels", categoryId: "cat-hotels", startDate: "2026-04-01", businessEntityId: "ent-biz" });

        await expect(create({ includeChildCategories: true, startDate: "2026-04-01" })).resolves.toBeTruthy();
    });

    it("the same category keeps the original duplicate message", async () => {
        await create({ name: "Food", categoryId: "cat-food" });

        await expect(create({ name: "Food 2", categoryId: "cat-food" })).rejects.toThrow(
            /An active budget for this category already exists/
        );
    });

    it("category parent links include soft-deleted categories", async () => {
        const links = await new BudgetService().getCategoryParentLinks();

        expect(links.find(link => link.id === "cat-old-taxi")).toEqual({ id: "cat-old-taxi", parentId: "cat-travel" });
    });
});
