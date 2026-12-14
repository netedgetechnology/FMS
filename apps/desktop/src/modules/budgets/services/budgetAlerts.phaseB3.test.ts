import { describe, expect, it } from "vitest";

import { computeDashboardBudgetOverview } from "@/modules/dashboard/services/DashboardService";

import type { Budget } from "../types";

import {
    budgetAlertKey,
    budgetAlertPath,
    computeBudgetAlerts,
    describeBudgetAlert,
    takeNewBudgetAlerts,
    type BudgetAlert,
    type ComputeBudgetAlertsInput,
} from "./budgetAlerts";
import { buildCategoryParentMap } from "./budgetCategoryScope";
import { describeBudgetStatus } from "./budgetReportView";
import {
    buildAccountCurrencyMap,
    buildAccountEntityMap,
    buildRefundLinkMap,
    calculateBudgetSpendingForView,
    type BudgetLedgerEntry,
} from "./budgetSpending";
import { version, versioned } from "./budgetVersionFixtures.testutil";

// ---------------------------------------------------------------------
// Phase B3 - budget alerts. An alert is the shared engine's Month-view
// line for the period containing the month, when its status is
// "Approaching limit" or "Over budget" - judged against the threshold of
// the version in force for that period.
// ---------------------------------------------------------------------

const INR = "INR";
const USD = "USD";
const JPY = "JPY";

const CURRENCIES = [
    { id: INR, code: "INR", isDefault: true },
    { id: USD, code: "USD", isDefault: false },
    { id: JPY, code: "JPY", isDefault: false },
];

const ACCOUNTS = [
    { id: "acc-personal", currencyId: INR, businessEntityId: null },
    { id: "acc-biz", currencyId: INR, businessEntityId: "ent-biz" },
    { id: "acc-usd", currencyId: USD, businessEntityId: null },
    { id: "acc-jpy", currencyId: JPY, businessEntityId: null },
];

const NOV = new Date(2026, 10, 15);

function budget(overrides: Partial<Budget> = {}): Budget {
    return {
        id: "food",
        name: "Groceries",
        categoryId: "cat-food",
        businessEntityId: null,
        amount: 10000,
        periodType: "MONTHLY",
        startDate: "2026-01-01",
        endDate: null,
        currencyId: INR,
        alertThreshold: 80,
        isActive: true,
        includeChildCategories: false,
        createdAt: "",
        updatedAt: "",
        ...overrides,
    };
}

const spend = (
    amount: number,
    transactionDate: string,
    overrides: Partial<BudgetLedgerEntry> = {}
): BudgetLedgerEntry => ({
    type: "expense",
    amount,
    transactionDate,
    categoryId: "cat-food",
    accountId: "acc-personal",
    ...overrides,
});

function input(
    budgets: Budget[],
    transactions: BudgetLedgerEntry[],
    month: Date = NOV,
    extra: Partial<ComputeBudgetAlertsInput> = {}
): ComputeBudgetAlertsInput {
    return {
        budgets,
        transactions,
        month,
        currencies: CURRENCIES,
        categoryNameById: new Map([
            ["cat-food", "Food"],
            ["cat-fuel", "Fuel"],
            ["cat-dining", "Dining"],
        ]),
        businessEntityNameById: new Map([["ent-biz", "Acme Ltd"]]),
        accountCurrencyById: buildAccountCurrencyMap(ACCOUNTS),
        accountEntityById: buildAccountEntityMap(ACCOUNTS),
        appDefaultCurrencyCode: "INR",
        ...extra,
    };
}

const alertsFor = (...args: Parameters<typeof input>) =>
    computeBudgetAlerts(input(...args));

const states = (alerts: BudgetAlert[]) =>
    alerts.map(alert => [alert.budgetId, alert.state]);

describe("B3 - alert states", () => {
    it("below the threshold there is no alert (On track)", () => {
        expect(alertsFor([budget()], [spend(7999.99, "2026-11-10")])).toEqual([]);
        expect(alertsFor([budget()], [])).toEqual([]);
    });

    it("reaching the threshold exactly is Approaching limit, with the full detail", () => {
        const [alert] = alertsFor([budget()], [spend(8000, "2026-11-10")]);

        expect(alert).toEqual({
            key: "food|2026-11-01|approaching",
            budgetId: "food",
            budgetName: "Groceries",
            categoryLabel: "Food",
            businessEntityId: null,
            businessEntityLabel: "Personal Finance",
            currencyId: INR,
            currencyCode: "INR",
            periodType: "MONTHLY",
            periodStart: "2026-11-01",
            periodEnd: "2026-11-30",
            periodLabel: "Nov 2026",
            budgetAmount: 10000,
            actualAmount: 8000,
            remainingAmount: 2000,
            percentageUsed: 80,
            alertThreshold: 80,
            state: "approaching",
            statusLabel: "Approaching limit",
        });
    });

    it("spending exactly the budget is still Approaching; one minor unit more is Over budget", () => {
        expect(states(alertsFor([budget()], [spend(10000, "2026-11-10")]))).toEqual([["food", "approaching"]]);

        const [over] = alertsFor([budget()], [spend(10000.01, "2026-11-10")]);
        expect([over.state, over.statusLabel, over.remainingAmount]).toEqual(["over", "Over budget", -0.01]);
        expect(over.key).toBe("food|2026-11-01|over");
    });

    it("one alert per budget - never both Approaching and Over", () => {
        const alerts = alertsFor([budget()], [spend(15000, "2026-11-10")]);

        expect(states(alerts)).toEqual([["food", "over"]]);
    });

    it("a zero threshold with no spending does not alert", () => {
        expect(alertsFor([budget({ alertThreshold: 0 })], [])).toEqual([]);
        expect(states(alertsFor([budget({ alertThreshold: 0 })], [spend(1, "2026-11-10")]))).toEqual([["food", "approaching"]]);
    });

    it("an inactive budget never alerts", () => {
        expect(alertsFor([budget({ isActive: false })], [spend(15000, "2026-11-10")])).toEqual([]);
    });

    it("orders Over budget first, then by percentage used", () => {
        const alerts = alertsFor(
            [
                budget({ id: "a", name: "A", categoryId: "cat-food" }),
                budget({ id: "b", name: "B", categoryId: "cat-fuel" }),
                budget({ id: "c", name: "C", categoryId: "cat-dining" }),
            ],
            [
                spend(8500, "2026-11-10"),
                spend(12000, "2026-11-10", { categoryId: "cat-fuel" }),
                spend(9500, "2026-11-10", { categoryId: "cat-dining" }),
            ]
        );

        expect(states(alerts)).toEqual([["b", "over"], ["c", "approaching"], ["a", "approaching"]]);
    });
});

describe("B3 - each period is held to its own version's threshold", () => {
    // Jan: 10,000 at 80%. Jul: 10,000 at 50%. Sep (scheduled): 20,000 at 95%.
    const history = versioned({ id: "food", name: "Groceries" }, [
        version("2026-01-01", 10000, { alertThreshold: 80 }),
        version("2026-07-01", 10000, { alertThreshold: 50 }),
        version("2026-09-01", 20000, { alertThreshold: 95 }),
    ]);
    const ledger = [spend(6000, "2026-06-10"), spend(6000, "2026-07-10"), spend(18000, "2026-09-10")];

    it("June keeps 80%, July uses 50%, September uses its own 95%", () => {
        expect(alertsFor([history], ledger, new Date(2026, 5, 15))).toEqual([]);

        const [july] = alertsFor([history], ledger, new Date(2026, 6, 15));
        expect([july.state, july.alertThreshold, july.budgetAmount]).toEqual(["approaching", 50, 10000]);

        // 18,000 of 20,000 is 90% - under September's 95%.
        expect(alertsFor([history], ledger, new Date(2026, 8, 15))).toEqual([]);
    });

    it("a later version's threshold is never applied to an earlier period", () => {
        const lowered = versioned({ id: "food" }, [
            version("2026-01-01", 10000, { alertThreshold: 80 }),
            version("2026-12-01", 10000, { alertThreshold: 10 }),
        ]);

        expect(alertsFor([lowered], [spend(6000, "2026-11-10")])).toEqual([]);
        expect(states(alertsFor([lowered], [spend(6000, "2026-12-10")], new Date(2026, 11, 15)))).toEqual([["food", "approaching"]]);
    });
});

describe("B3 - period types", () => {
    it("Quarterly: the whole anchored quarter, never split", () => {
        const quarterly = budget({ id: "q", periodType: "QUARTERLY", amount: 30000 });
        const ledger = [spend(10000, "2026-10-05"), spend(14000, "2026-11-10")];

        const [alert] = alertsFor([quarterly], ledger);
        expect([alert.periodStart, alert.periodEnd, alert.periodLabel, alert.actualAmount, alert.state]).toEqual([
            "2026-10-01",
            "2026-12-31",
            "Oct – Dec 2026",
            24000,
            "approaching",
        ]);
        // December reports the same quarter, so the same alert.
        expect(alertsFor([quarterly], ledger, new Date(2026, 11, 15))[0].key).toBe(alert.key);
    });

    it("Yearly: the budget year anchored to its start month", () => {
        const yearly = budget({ id: "y", periodType: "YEARLY", amount: 120000, startDate: "2026-04-01" });
        const [alert] = alertsFor([yearly], [spend(130000, "2026-05-10")]);

        expect([alert.periodLabel, alert.state]).toEqual(["Apr 2026 – Mar 2027", "over"]);
    });

    it("Custom: the budget's own dates", () => {
        const custom = budget({ id: "c", periodType: "CUSTOM", amount: 5000, startDate: "2026-11-05", endDate: "2026-11-20" });
        const ledger = [spend(3000, "2026-11-01"), spend(4500, "2026-11-10")];

        const [alert] = alertsFor([custom], ledger);
        expect([alert.periodLabel, alert.actualAmount, alert.state]).toEqual(["5 Nov 2026 – 20 Nov 2026", 4500, "approaching"]);
    });
});

describe("B3 - transaction rules are the engine's", () => {
    it("pending transactions are not spending", () => {
        expect(alertsFor([budget()], [spend(9000, "2026-11-10", { status: "PENDING" })])).toEqual([]);
        expect(alertsFor([budget()], [spend(9000, "2026-11-10", { status: "CLEARED" })])).toHaveLength(1);
    });

    it("a linked refund reduces spending in its own period", () => {
        const ledger = [
            spend(9000, "2026-11-05", { id: "exp" }),
            { id: "ref", type: "income", amount: 2000, transactionDate: "2026-11-12", categoryId: null, accountId: "acc-personal" },
        ];
        const links = buildRefundLinkMap([{ id: "ref", refundOfTransactionId: "exp" }]);

        expect(alertsFor([budget()], ledger)).toHaveLength(1);
        expect(alertsFor([budget()], ledger, NOV, { refundOfTransactionById: links })).toEqual([]);
    });

    it("subcategory spending counts only when the version includes subcategories", () => {
        const parents = buildCategoryParentMap([{ id: "cat-dining", parentId: "cat-food" }]);
        const ledger = [spend(9000, "2026-11-10", { categoryId: "cat-dining" })];

        expect(alertsFor([budget()], ledger, NOV, { categoryParentById: parents })).toEqual([]);
        expect(
            states(alertsFor([budget({ includeChildCategories: true })], ledger, NOV, { categoryParentById: parents }))
        ).toEqual([["food", "approaching"]]);
    });

    it("an entity budget counts only its entity's spending, and is labelled with it", () => {
        const entityBudget = budget({ id: "biz", businessEntityId: "ent-biz" });

        expect(alertsFor([entityBudget], [spend(9000, "2026-11-10")])).toEqual([]);

        const [alert] = alertsFor([entityBudget], [spend(9000, "2026-11-10", { accountId: "acc-biz" })]);
        expect([alert.businessEntityId, alert.businessEntityLabel]).toEqual(["ent-biz", "Acme Ltd"]);
    });
});

describe("B3 - currencies", () => {
    it("each currency is measured on its own accounts, never mixed", () => {
        const alerts = alertsFor(
            [budget({ id: "inr" }), budget({ id: "usd", currencyId: USD, amount: 100 })],
            [spend(9000, "2026-11-10"), spend(95, "2026-11-10", { accountId: "acc-usd" })]
        );

        expect(alerts.map(a => [a.budgetId, a.currencyCode, a.actualAmount, a.state])).toEqual([
            ["usd", "USD", 95, "approaching"],
            ["inr", "INR", 9000, "approaching"],
        ]);
    });

    it("compares in whole minor units: 57.00 of 100.00 reaches a 57% threshold", () => {
        const [alert] = alertsFor([budget({ amount: 100, alertThreshold: 57 })], [spend(57, "2026-11-10")]);

        expect(alert?.state).toBe("approaching");
    });

    it("rounds to the currency's own precision (JPY has no minor unit)", () => {
        const yen = budget({ id: "yen", currencyId: JPY, amount: 1000 });
        const inr = budget({ id: "inr", amount: 1000 });

        // 799.6 is 800 yen (80%), but 799.60 rupees (79.96%).
        expect(states(alertsFor([yen], [spend(799.6, "2026-11-10", { accountId: "acc-jpy" })]))).toEqual([["yen", "approaching"]]);
        expect(alertsFor([inr], [spend(799.6, "2026-11-10")])).toEqual([]);
    });
});

describe("B3 - Dashboard and Budgets agree", () => {
    it("every budget's alert matches the Dashboard card and the Budgets Month view", () => {
        const budgets = [
            budget({ id: "a", name: "A", categoryId: "cat-food" }),
            budget({ id: "b", name: "B", categoryId: "cat-fuel" }),
            budget({ id: "c", name: "C", categoryId: "cat-dining" }),
            budget({ id: "q", name: "Q", categoryId: null, periodType: "QUARTERLY", amount: 60000 }),
        ];
        const ledger = [
            spend(5000, "2026-11-10"),
            spend(8500, "2026-11-10", { categoryId: "cat-fuel" }),
            spend(11000, "2026-11-10", { categoryId: "cat-dining" }),
            spend(30000, "2026-10-10", { categoryId: "cat-other" }),
        ];
        const shared = input(budgets, ledger);

        const alertState = new Map(computeBudgetAlerts(shared).map(a => [a.budgetId, a.state as string]));
        const expectStatus = (budgetId: string, key: string) =>
            expect(alertState.get(budgetId) ?? "none", budgetId).toBe(
                key === "approaching" || key === "over" ? key : "none"
            );

        const card = computeDashboardBudgetOverview({
            budgets,
            transactions: ledger,
            currencies: CURRENCIES,
            categoryNameById: shared.categoryNameById,
            month: NOV,
            accountCurrencyById: shared.accountCurrencyById,
            accountEntityById: shared.accountEntityById,
            appDefaultCurrencyCode: "INR",
        });
        for (const row of card.categories) {
            expectStatus(row.budgetId, row.statusKey);
        }

        const page = calculateBudgetSpendingForView({
            viewMode: "month",
            budgets,
            transactions: ledger,
            month: NOV,
            currencyId: INR,
            accountCurrencyById: shared.accountCurrencyById,
            accountEntityById: shared.accountEntityById,
        });
        for (const line of page.lines) {
            expectStatus(line.budgetId, describeBudgetStatus(line).key);
        }

        // The overall quarterly budget: 54,500 of 60,000 in Oct - Dec (90.8%).
        expect([...alertState]).toEqual([["c", "over"], ["q", "approaching"], ["b", "approaching"]]);
        expect(card.categories).toHaveLength(4);
    });
});

describe("B3 - notifications", () => {
    const over = alertsFor([budget()], [spend(12000, "2026-11-10")]);
    const approaching = alertsFor([budget()], [spend(8500, "2026-11-10")]);

    it("notifies an alert once, however often the alerts are recomputed", () => {
        const notified = new Set<string>();

        expect(takeNewBudgetAlerts(approaching, notified)).toHaveLength(1);
        expect(takeNewBudgetAlerts(approaching, notified)).toEqual([]);
        expect(takeNewBudgetAlerts(alertsFor([budget()], [spend(8600, "2026-11-10")]), notified)).toEqual([]);
    });

    it("a change of state, or a new period, is a new alert", () => {
        const notified = new Set<string>();
        takeNewBudgetAlerts(approaching, notified);

        expect(takeNewBudgetAlerts(over, notified).map(a => a.key)).toEqual(["food|2026-11-01|over"]);

        const december = alertsFor([budget()], [spend(8500, "2026-12-10")], new Date(2026, 11, 15));
        expect(takeNewBudgetAlerts(december, notified).map(a => a.key)).toEqual(["food|2026-12-01|approaching"]);
    });

    it("the key is budget, period and state", () => {
        expect(budgetAlertKey({ budgetId: "x", periodStart: "2026-10-01", state: "over" })).toBe("x|2026-10-01|over");
    });

    it("describes the budget, period, amounts, remaining and threshold", () => {
        const money = (value: number, code?: string) => `${code} ${value.toFixed(2)}`;

        expect(describeBudgetAlert(over[0], money)).toEqual({
            title: "Groceries: Over budget",
            description: "Nov 2026 · INR 12000.00 of INR 10000.00 spent (120.0%) · INR 2000.00 over · alert at 80%",
        });
        expect(describeBudgetAlert(approaching[0], money).description).toBe(
            "Nov 2026 · INR 8500.00 of INR 10000.00 spent (85.0%) · INR 1500.00 remaining · alert at 80%"
        );
    });

    it("links to the budget in the alert's month", () => {
        expect(budgetAlertPath(over[0], NOV)).toBe("/budgets?budget=food&month=2026-11");
    });
});
