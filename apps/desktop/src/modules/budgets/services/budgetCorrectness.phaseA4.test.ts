import { DatabaseSync } from "node:sqlite";

import { beforeEach, describe, expect, it, vi } from "vitest";

import { migrations } from "@/core/database/migrations/registry";
import { computeDashboardBudgetOverview } from "@/modules/dashboard/services/DashboardService";

import type { Budget } from "../types";

import { BudgetService } from "./BudgetService";
import {
    calculateAllBudgetsSpending,
    calculateBudgetSpending,
    calculateMonthRangeBudgetSpending,
    calculateYearBudgetSpending,
    type BudgetLedgerEntry,
} from "./budgetSpending";
import {
    classifyBudgetTransaction,
    isPendingTransactionStatus,
} from "./budgetTransaction";

// ---------------------------------------------------------------------
// Phase A4 - Budgets calculation defects.
//  - A4.1 (D9): PENDING transactions are not actual spending - left out
//    of every budget figure; stored rows / statuses untouched.
//  - A4.3: credit-card bill payments stay excluded when the card they
//    reference has since been soft-deleted; purchases on cards still
//    count; a payment with no card reference is excluded only through
//    the existing transfer rules (no amount / date / text inference).
//  - A4.2 (D7): refunds are NOT inferred - documented here so a later
//    change is deliberate.
// ---------------------------------------------------------------------

const INR = "INR";
const NOV = new Date(2026, 10, 15);

function makeBudget(overrides: Partial<Budget> = {}): Budget {
    return {
        id: "food",
        name: "Food",
        categoryId: "cat-food",
        businessEntityId: null,
        amount: 10000,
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

const tx = (overrides: Partial<BudgetLedgerEntry>): BudgetLedgerEntry => ({
    type: "expense",
    amount: 100,
    transactionDate: "2026-11-10",
    categoryId: "cat-food",
    accountId: "acc-bank",
    ...overrides,
});

describe("A4.1 - pending transactions (classifier)", () => {
    it("recognises PENDING in any case; CLEARED, blank and missing are not pending", () => {
        expect(isPendingTransactionStatus("PENDING")).toBe(true);
        expect(isPendingTransactionStatus(" pending ")).toBe(true);
        expect(isPendingTransactionStatus("CLEARED")).toBe(false);
        expect(isPendingTransactionStatus("")).toBe(false);
        expect(isPendingTransactionStatus(null)).toBe(false);
        expect(isPendingTransactionStatus(undefined)).toBe(false);
    });

    it("with excludePending a pending expense is excluded (reason 'pending'); a cleared one counts", () => {
        expect(classifyBudgetTransaction(tx({ status: "PENDING" }), { excludePending: true })).toEqual({
            include: false,
            amount: 0,
            reason: "pending",
        });
        expect(classifyBudgetTransaction(tx({ status: "CLEARED" }), { excludePending: true }).include).toBe(true);
        expect(classifyBudgetTransaction(tx({}), { excludePending: true }).include).toBe(true);
    });

    it("is opt-in: without the flag (e.g. Financial Plans) a pending expense is classified as before", () => {
        expect(classifyBudgetTransaction(tx({ status: "PENDING" }))).toEqual({
            include: true,
            amount: 100,
            reason: "expense",
        });
    });

    it("a pending loan EMI payment is excluded too (its interest is not spent yet)", () => {
        const context = {
            excludePending: true,
            emiInterestByTransactionId: new Map([["emi-1", 40]]),
        };

        expect(classifyBudgetTransaction(tx({ id: "emi-1", status: "PENDING" }), context).reason).toBe("pending");
        expect(classifyBudgetTransaction(tx({ id: "emi-1", status: "CLEARED" }), context).amount).toBe(40);
    });

    it("never mutates the row", () => {
        const row = tx({ status: "PENDING" });
        const copy = { ...row };

        classifyBudgetTransaction(row, { excludePending: true });

        expect(row).toEqual(copy);
    });
});

describe("A4.1 - pending transactions are left out of every budget figure", () => {
    const budgets = [makeBudget()];
    const ledger = [
        tx({ amount: 1000, status: "CLEARED" }),
        tx({ amount: 400, status: "PENDING" }), // budgeted category
        tx({ amount: 30, categoryId: "cat-travel", status: "CLEARED" }),
        tx({ amount: 50, categoryId: "cat-travel", status: "PENDING" }), // unbudgeted
        tx({ amount: 7, categoryId: null, status: "PENDING" }), // uncategorized
        tx({ amount: 3, categoryId: null }), // no status - counts
    ];

    const expectCleared = (summary: ReturnType<typeof calculateBudgetSpending>) => {
        expect(summary.lines[0].actualAmount).toBe(1000);
        expect(summary.budgetedActual).toBe(1000);
        expect(summary.totalExpense).toBe(1033);
        expect(summary.unbudgetedSpending).toBe(33);
        expect(summary.uncategorizedSpending).toBe(3);
    };

    it("Month view", () => {
        expectCleared(calculateBudgetSpending({ budgets, transactions: ledger, month: NOV, currencyId: INR }));
    });

    it("Year, Range and All Budgets views", () => {
        expectCleared(calculateYearBudgetSpending({ budgets, transactions: ledger, month: NOV, currencyId: INR }));
        expectCleared(
            calculateMonthRangeBudgetSpending({
                budgets,
                transactions: ledger,
                range: { start: new Date(2026, 9, 1), end: new Date(2026, 11, 1) },
                currencyId: INR,
            })
        );
        expectCleared(calculateAllBudgetsSpending({ budgets, transactions: ledger, currencyId: INR, asOf: NOV }));
    });

    it("an inactive budget's line leaves pending spending out too", () => {
        const summary = calculateBudgetSpending({
            budgets: [makeBudget({ isActive: false })],
            transactions: ledger,
            month: NOV,
            currencyId: INR,
        });

        expect(summary.inactiveLines[0].actualAmount).toBe(1000);
    });

    it("a budget whose only spending is pending shows no spending yet", () => {
        const summary = calculateBudgetSpending({
            budgets,
            transactions: [tx({ amount: 400, status: "PENDING" })],
            month: NOV,
            currencyId: INR,
        });

        expect(summary.lines[0].actualAmount).toBe(0);
        expect(summary.totalExpense).toBe(0);
    });

    it("the Dashboard budget card applies the same rule", () => {
        const card = computeDashboardBudgetOverview({
            budgets,
            transactions: ledger,
            currencies: [{ id: INR, code: "INR", isDefault: true }],
            categoryNameById: new Map([["cat-food", "Food"]]),
            month: NOV,
            appDefaultCurrencyCode: "INR",
        });

        expect(card.actualSpending).toBe(1000);
        expect(card.unbudgetedSpending).toBe(33);
        expect(card.uncategorizedSpending).toBe(3);
    });
});

describe("A4.3 - credit-card bill payments", () => {
    // Two cards: one active, one soft-deleted since the payment was made.
    const allCardIds = new Set(["card-active", "card-deleted"]);
    const activeCardIdsOnly = new Set(["card-active"]);
    const transferCategoryIds = new Set(["cat-cc-payment"]);
    const budgets = [makeBudget()];

    const ledger = [
        tx({ amount: 900, accountId: "card-active" }), // purchase on the card
        tx({ amount: 800, accountId: "card-deleted" }), // purchase on the (now deleted) card
        tx({ amount: 5000, cardReference: "card-active" }), // bill payment, card referenced
        tx({ amount: 7000, cardReference: "card-deleted" }), // bill payment to the deleted card
        tx({ amount: 3000, categoryId: "cat-cc-payment" }), // bill payment, no reference, TRANSFER category
        tx({ amount: 2000, type: "transfer", transferDirection: "OUT" }), // bill payment recorded as transfer
        tx({ amount: 2000, accountId: "card-active", type: "income" }), // the payment received on the card
    ];

    const month = (creditCardAccountIds: ReadonlySet<string>) =>
        calculateBudgetSpending({
            budgets,
            transactions: ledger,
            month: NOV,
            currencyId: INR,
            creditCardAccountIds,
            transferCategoryIds,
        });

    it("with every card id (soft-deleted included) only the two purchases count", () => {
        const summary = month(allCardIds);

        expect(summary.lines[0].actualAmount).toBe(900 + 800);
        expect(summary.totalExpense).toBe(1700);
        expect(summary.unbudgetedSpending).toBe(0);
    });

    it("the defect: with only the active cards, the payment to the deleted card counted as food spending", () => {
        expect(month(activeCardIdsOnly).lines[0].actualAmount).toBe(900 + 800 + 7000);
    });

    it("purchases booked on a card are never treated as payments, even with a card reference to themselves", () => {
        const classification = classifyBudgetTransaction(
            tx({ accountId: "card-active", cardReference: "card-active" }),
            { creditCardAccountIds: allCardIds }
        );

        expect(classification.reason).toBe("expense");
    });

    it("a card reference that is not a credit-card account is not a payment", () => {
        expect(
            classifyBudgetTransaction(tx({ cardReference: "acc-savings" }), { creditCardAccountIds: allCardIds }).include
        ).toBe(true);
    });

    it("documented limitation: a payment with no card reference under an ordinary EXPENSE category still counts (no inference)", () => {
        const summary = calculateBudgetSpending({
            budgets,
            transactions: [tx({ amount: 4000 })],
            month: NOV,
            currencyId: INR,
            creditCardAccountIds: allCardIds,
            transferCategoryIds,
        });

        expect(summary.lines[0].actualAmount).toBe(4000);
    });

    it("the Dashboard card uses the same set", () => {
        const card = computeDashboardBudgetOverview({
            budgets,
            transactions: ledger,
            currencies: [{ id: INR, code: "INR", isDefault: true }],
            categoryNameById: new Map([["cat-food", "Food"]]),
            month: NOV,
            appDefaultCurrencyCode: "INR",
            creditCardAccountIds: allCardIds,
            transferCategoryIds,
        });

        expect(card.actualSpending).toBe(1700);
    });
});

describe("A4.2 - refunds are not inferred (blocked pending a data-model decision)", () => {
    it("income in an expense category neither counts nor reduces that category's spending", () => {
        const summary = calculateBudgetSpending({
            budgets: [makeBudget()],
            transactions: [tx({ amount: 1000 }), tx({ amount: 250, type: "income" })],
            month: NOV,
            currencyId: INR,
        });

        expect(summary.lines[0].actualAmount).toBe(1000);
        expect(summary.totalExpense).toBe(1000);
    });

    it("a negative expense amount is not treated as a refund (Math.abs, unchanged)", () => {
        expect(classifyBudgetTransaction(tx({ amount: -250 })).amount).toBe(250);
    });
});

// ---------------------------------------------------------------------
// BudgetService on a schema built from every migration: the card lookup
// includes soft-deleted cards and nothing else.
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

describe("BudgetService.getCreditCardAccountIds (real SQL)", () => {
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
            INSERT INTO accounts (id, name, account_type, opening_balance, currency_id) VALUES ('card-active', 'Card', 'CREDIT_CARD', 0, 'INR');
            INSERT INTO accounts (id, name, account_type, opening_balance, currency_id, deleted_at) VALUES ('card-deleted', 'Old card', 'CREDIT_CARD', 0, 'INR', '2026-10-01 00:00:00');
            INSERT INTO accounts (id, name, account_type, opening_balance, currency_id) VALUES ('acc-bank', 'Bank', 'CURRENT', 0, 'INR');
            INSERT INTO accounts (id, name, account_type, opening_balance, currency_id, deleted_at) VALUES ('acc-old-bank', 'Old bank', 'SAVINGS', 0, 'INR', '2026-10-01 00:00:00');
        `);

        sqlite.db = db;
    });

    it("returns active and soft-deleted credit cards only, and writes nothing", async () => {
        const before = sqlite.db!.prepare("SELECT * FROM accounts ORDER BY id").all();

        expect((await new BudgetService().getCreditCardAccountIds()).sort()).toEqual(["card-active", "card-deleted"]);
        expect(sqlite.db!.prepare("SELECT * FROM accounts ORDER BY id").all()).toEqual(before);
    });
});
