import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { beforeEach, describe, expect, it, vi } from "vitest";

import { TransactionRefundLinkMigration } from "@/core/database/migrations/056_transaction_refund_link";
import { migrations } from "@/core/database/migrations/registry";
import { computeDashboardBudgetOverview } from "@/modules/dashboard/services/DashboardService";

import type { Budget } from "../types";

import { BudgetService } from "./BudgetService";
import { buildCategoryParentMap } from "./budgetCategoryScope";
import {
    buildAccountCurrencyMap,
    buildAccountEntityMap,
    buildRefundLinkMap,
    calculateAllBudgetsSpending,
    calculateBudgetSpending,
    calculateMonthRangeBudgetSpending,
    calculateYearBudgetSpending,
    type BudgetLedgerEntry,
    type BudgetSpendingSummary,
} from "./budgetSpending";
import { classifyBudgetTransaction } from "./budgetTransaction";

// ---------------------------------------------------------------------
// Phase A4 (D7) - refunds. Only an income transaction EXPLICITLY linked
// to an expense is a refund. It reduces spending in the period of its
// own date, under the original expense's category, business entity and
// currency; the original's own period is unchanged.
// ---------------------------------------------------------------------

const INR = "INR";
const USD = "USD";
const NOV = new Date(2026, 10, 15);
const DEC = new Date(2026, 11, 15);

const accounts = [
    { id: "acc-personal", currencyId: INR, businessEntityId: null },
    { id: "acc-biz", currencyId: INR, businessEntityId: "ent-biz" },
    { id: "acc-usd", currencyId: USD, businessEntityId: null },
];
const maps = {
    accountCurrencyById: buildAccountCurrencyMap(accounts),
    accountEntityById: buildAccountEntityMap(accounts),
};

function makeBudget(overrides: Partial<Budget> = {}): Budget {
    return {
        id: "gadgets",
        name: "Gadgets",
        categoryId: "cat-gadgets",
        businessEntityId: null,
        amount: 20000,
        periodType: "MONTHLY",
        startDate: "2026-11-01",
        endDate: null,
        currencyId: INR,
        alertThreshold: 80,
        isActive: true,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
        ...overrides,
    };
}

const expense = (id: string, amount: number, date: string, overrides: Partial<BudgetLedgerEntry> = {}): BudgetLedgerEntry => ({
    id,
    type: "expense",
    amount,
    transactionDate: date,
    categoryId: "cat-gadgets",
    accountId: "acc-personal",
    ...overrides,
});

// A refund's own category / account are deliberately different from the
// original's - only the original's count.
const refund = (id: string, amount: number, date: string, overrides: Partial<BudgetLedgerEntry> = {}): BudgetLedgerEntry => ({
    id,
    type: "income",
    amount,
    transactionDate: date,
    categoryId: "cat-refunds-received",
    accountId: "acc-personal",
    ...overrides,
});

// The approved example: ₹10,000 in November, refunds ₹2,000 + ₹1,000 in December.
const ledger: BudgetLedgerEntry[] = [
    expense("exp-laptop", 10000, "2026-11-05"),
    expense("exp-dec", 4000, "2026-12-08"),
    refund("ref-1", 2000, "2026-12-03"),
    refund("ref-2", 1000, "2026-12-20"),
];
const links = buildRefundLinkMap([
    { id: "ref-1", refundOfTransactionId: "exp-laptop" },
    { id: "ref-2", refundOfTransactionId: "exp-laptop" },
]);

const month = (when: Date, transactions = ledger, refundOfTransactionById: ReadonlyMap<string, string> | undefined = links, budgets = [makeBudget()]) =>
    calculateBudgetSpending({ budgets, transactions, month: when, currencyId: INR, ...maps, refundOfTransactionById });

const actual = (summary: BudgetSpendingSummary, id = "gadgets") =>
    [...summary.lines, ...summary.inactiveLines].find(line => line.budgetId === id)!.actualAmount;

describe("D7 - the approved example", () => {
    it("November keeps the full 10,000; December spending is reduced by 3,000", () => {
        const nov = month(NOV);
        const dec = month(DEC);

        expect(actual(nov)).toBe(10000);
        expect(nov.totalExpense).toBe(10000);
        expect(actual(dec)).toBe(4000 - 3000);
        expect(dec.totalExpense).toBe(1000);
        expect(dec.budgetedActual).toBe(1000);
        expect(dec.unbudgetedSpending).toBe(0);
    });

    it("a refund alone can take a period's spending below zero (December with no other gadget spend)", () => {
        expect(actual(month(DEC, ledger.filter(entry => entry.id !== "exp-dec")))).toBe(-3000);
    });

    it("Year, Range and All Budgets net the refunds: 10,000 + 4,000 - 3,000", () => {
        const input = { budgets: [makeBudget()], transactions: ledger, currencyId: INR, ...maps, refundOfTransactionById: links };

        expect(calculateYearBudgetSpending({ ...input, month: NOV }).budgetedActual).toBe(11000);
        expect(
            calculateMonthRangeBudgetSpending({ ...input, range: { start: new Date(2026, 10, 1), end: new Date(2026, 11, 1) } }).totalExpense
        ).toBe(11000);
        expect(calculateAllBudgetsSpending({ ...input, asOf: new Date(2026, 11, 31) }).budgetedActual).toBe(11000);
    });

    it("All Budgets counts only refunds dated through today", () => {
        const all = calculateAllBudgetsSpending({
            budgets: [makeBudget()],
            transactions: ledger,
            currencyId: INR,
            ...maps,
            refundOfTransactionById: links,
            asOf: new Date(2026, 11, 10),
        });

        // 10,000 + 4,000 - 2,000 (ref-2 on 20 Dec is future-dated)
        expect(all.budgetedActual).toBe(12000);
    });
});

describe("D7 - partial, multiple and over-refunds", () => {
    it("a partial refund reduces by its own amount only", () => {
        const ledgerOne = [expense("exp-laptop", 10000, "2026-11-05"), refund("ref-1", 2500, "2026-11-20")];

        expect(actual(month(NOV, ledgerOne, buildRefundLinkMap([{ id: "ref-1", refundOfTransactionId: "exp-laptop" }])))).toBe(7500);
    });

    it("refunds beyond the original amount (e.g. the original was edited down later) are capped, in date order", () => {
        const over = [
            expense("exp-laptop", 3000, "2026-11-05"),
            refund("ref-1", 2000, "2026-12-03"),
            refund("ref-2", 2000, "2026-12-20"),
        ];
        const dec = month(DEC, over);

        // only 1,000 of ref-2 is still refundable
        expect(dec.totalExpense).toBe(-3000);
        expect(actual(dec)).toBe(-3000);
    });
});

describe("D7 - the original's category, entity and currency", () => {
    it("category: the refund reduces the ORIGINAL's category budget, not its own category", () => {
        const dec = month(DEC, ledger, links, [
            makeBudget(),
            makeBudget({ id: "refunds", categoryId: "cat-refunds-received" }),
        ]);

        expect(actual(dec)).toBe(1000);
        expect(actual(dec, "refunds")).toBe(0);
    });

    it("category: a refund of an uncategorized expense reduces uncategorized spending", () => {
        const dec = month(DEC, [expense("exp-x", 500, "2026-11-01", { categoryId: null }), refund("ref-x", 200, "2026-12-01")], buildRefundLinkMap([{ id: "ref-x", refundOfTransactionId: "exp-x" }]));

        expect(dec.uncategorizedSpending).toBe(-200);
        expect(dec.unbudgetedSpending).toBe(-200);
    });

    it("category: a parent budget including subcategories is reduced by a refund of a subcategory expense", () => {
        const dec = calculateBudgetSpending({
            budgets: [makeBudget({ id: "tech", categoryId: "cat-tech", includeChildCategories: true })],
            transactions: [expense("exp-laptop", 10000, "2026-12-01"), refund("ref-1", 2000, "2026-12-03")],
            month: DEC,
            currencyId: INR,
            ...maps,
            categoryParentById: buildCategoryParentMap([{ id: "cat-tech", parentId: null }, { id: "cat-gadgets", parentId: "cat-tech" }]),
            refundOfTransactionById: buildRefundLinkMap([{ id: "ref-1", refundOfTransactionId: "exp-laptop" }]),
        });

        expect(actual(dec, "tech")).toBe(8000);
    });

    it("entity: a business expense refunded into a personal account reduces the BUSINESS budget", () => {
        const dec = month(
            DEC,
            [expense("exp-biz", 10000, "2026-11-05", { accountId: "acc-biz" }), refund("ref-1", 2000, "2026-12-03", { accountId: "acc-personal" })],
            buildRefundLinkMap([{ id: "ref-1", refundOfTransactionId: "exp-biz" }]),
            [makeBudget({ id: "biz", businessEntityId: "ent-biz" }), makeBudget({ id: "personal" })]
        );

        expect(actual(dec, "biz")).toBe(-2000);
        expect(actual(dec, "personal")).toBe(0);
    });

    it("currency: a USD expense's refund appears only in the USD summary", () => {
        const usdLedger = [expense("exp-usd", 100, "2026-11-05", { accountId: "acc-usd" }), refund("ref-usd", 40, "2026-12-03", { accountId: "acc-usd" })];
        const usdLinks = buildRefundLinkMap([{ id: "ref-usd", refundOfTransactionId: "exp-usd" }]);

        const inr = month(DEC, usdLedger, usdLinks);
        const usd = calculateBudgetSpending({
            budgets: [makeBudget({ currencyId: USD, amount: 500 })],
            transactions: usdLedger,
            month: DEC,
            currencyId: USD,
            ...maps,
            refundOfTransactionById: usdLinks,
        });

        expect(inr.totalExpense).toBe(0);
        expect(usd.totalExpense).toBe(-40);
        expect(actual(usd)).toBe(-40);
    });
});

describe("D7 - what is NOT a refund", () => {
    it("ordinary income is never a refund without an explicit link, whatever its category", () => {
        const dec = month(DEC, [
            ...ledger,
            refund("salary", 50000, "2026-12-01", { categoryId: "cat-gadgets" }),
            refund("cashback", 300, "2026-12-02", { categoryId: "cat-refunds-received" }),
        ]);

        expect(actual(dec)).toBe(1000);
    });

    it("without refund links (e.g. before migration 056) nothing changes", () => {
        expect(
            actual(calculateBudgetSpending({ budgets: [makeBudget()], transactions: ledger, month: DEC, currencyId: INR, ...maps }))
        ).toBe(4000);
        expect(actual(month(DEC, ledger, new Map()))).toBe(4000);
    });

    it("a pending refund is excluded (it reduces nothing until cleared)", () => {
        const pending = ledger.map(entry => (entry.id === "ref-2" ? { ...entry, status: "PENDING" } : entry));

        expect(actual(month(DEC, pending))).toBe(4000 - 2000);
    });

    it("a refund of a pending, deleted or non-spending original is ignored", () => {
        const pendingOriginal = ledger.map(entry => (entry.id === "exp-laptop" ? { ...entry, status: "PENDING" } : entry));
        const deletedOriginal = ledger.filter(entry => entry.id !== "exp-laptop");
        const transferOriginal = ledger.map(entry =>
            entry.id === "exp-laptop" ? { ...entry, categoryId: "cat-self-transfer" } : entry
        );

        expect(actual(month(DEC, pendingOriginal))).toBe(4000);
        expect(actual(month(DEC, deletedOriginal))).toBe(4000);
        expect(
            actual(
                calculateBudgetSpending({
                    budgets: [makeBudget()],
                    transactions: transferOriginal,
                    month: DEC,
                    currencyId: INR,
                    ...maps,
                    refundOfTransactionById: links,
                    transferCategoryIds: new Set(["cat-self-transfer"]),
                })
            )
        ).toBe(4000);
    });

    it("a linked row whose type is no longer income is treated as what it is now (an expense counts as spending)", () => {
        const flipped = ledger.map(entry => (entry.id === "ref-1" ? { ...entry, type: "expense", categoryId: "cat-gadgets" } : entry));

        // ref-1 now a 2,000 expense; ref-2 still a 1,000 refund
        expect(actual(month(DEC, flipped))).toBe(4000 + 2000 - 1000);
    });

    it("the shared classifier is unchanged - Financial Plans never sees a refund", () => {
        expect(classifyBudgetTransaction(refund("ref-1", 2000, "2026-12-03"))).toMatchObject({ include: false, reason: "not-an-expense" });
    });

    it("Financial Plans has no refund adjustment: its sources never read refund links", () => {
        const dir = resolve(__dirname, "../../financial-plans");
        const sources = readdirSync(dir, { recursive: true, encoding: "utf8" })
            .filter(file => /\.tsx?$/.test(file) && !/\.test\.tsx?$/.test(file))
            .map(file => readFileSync(join(dir, file), "utf8"));

        expect(sources.length).toBeGreaterThan(0);
        expect(sources.some(source => /refund/i.test(source))).toBe(false);
    });
});

describe("D7 - Dashboard budget card", () => {
    it("applies refunds exactly like the Budgets Month view", () => {
        const card = computeDashboardBudgetOverview({
            budgets: [makeBudget()],
            transactions: ledger,
            currencies: [{ id: INR, code: "INR", isDefault: true }],
            categoryNameById: new Map([["cat-gadgets", "Gadgets"]]),
            month: DEC,
            appDefaultCurrencyCode: "INR",
            ...maps,
            refundOfTransactionById: links,
        });

        expect(card.actualSpending).toBe(month(DEC).budgetedActual);
        expect(card.actualSpending).toBe(1000);
    });
});

// ---------------------------------------------------------------------
// BudgetService.getRefundLinks on a real schema.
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

function buildDb(withMigration056: boolean): DatabaseSync {
    const db = new DatabaseSync(":memory:", { enableForeignKeyConstraints: false });

    for (const migration of withMigration056 ? migrations : migrations.filter(item => item.version < TransactionRefundLinkMigration.version)) {
        for (const statement of migration.sql.split(";").map(part => part.trim()).filter(Boolean)) {
            if (!/^PRAGMA\s+foreign_keys\s*=\s*ON\s*$/i.test(statement)) {
                db.exec(statement);
            }
        }
    }

    db.exec(`
        INSERT INTO accounts (id, name, account_type, opening_balance, currency_id) VALUES ('acc', 'Bank', 'CURRENT', 0, 'INR');
        INSERT INTO transactions (id, account_id, payee, type, amount, transaction_date) VALUES ('exp', 'acc', 'Shop', 'expense', 100, '2026-11-01');
        INSERT INTO transactions (id, account_id, payee, type, amount, transaction_date) VALUES ('ref', 'acc', 'Shop', 'income', 40, '2026-12-01');
        INSERT INTO transactions (id, account_id, payee, type, amount, transaction_date, deleted_at) VALUES ('ref-del', 'acc', 'Shop', 'income', 10, '2026-12-02', '2026-12-05');
    `);

    if (withMigration056) {
        db.exec("UPDATE transactions SET refund_of_transaction_id = 'exp' WHERE id IN ('ref', 'ref-del')");
    }

    return db;
}

describe("BudgetService.getRefundLinks (real SQL)", () => {
    beforeEach(() => {
        sqlite.db = null;
    });

    it("returns live links only once migration 056 is applied", async () => {
        sqlite.db = buildDb(true);

        expect(await new BudgetService().getRefundLinks()).toEqual([{ id: "ref", refundOfTransactionId: "exp" }]);
    });

    it("returns nothing on a schema-55 database (migration 056 not applied)", async () => {
        sqlite.db = buildDb(false);

        expect(await new BudgetService().getRefundLinks()).toEqual([]);
    });
});
