import { describe, expect, it } from "vitest";

import type { PlanCalcResult } from "@/modules/financial-plans/services/planActuals";
import type { FinancialPlan } from "@/modules/financial-plans/types";
import type { OverdraftPosition } from "@/modules/loans/services/overdraftPosition";
import { LoanKind, type Loan, type LoanPaymentSchedule } from "@/modules/loans/types";

import {
    MIXED_ENTITY_KEY,
    PERSONAL_ENTITY_KEY,
    UNASSIGNED_ENTITY_KEY,
    UNCLASSIFIED_ENTITY_KEY,
    buildFinancialCommitments,
    formatCommitmentPercent,
    planEntity,
    resolveCommitmentPeriod,
    type FinancialCommitmentsInput,
} from "./financialCommitments";

// Pure engine tests (vitest runs in node; no component rendering).
const TODAY = "2026-12-13";

function loan(overrides: Partial<Loan> = {}): Loan {
    return {
        id: "L1",
        accountId: "acc-netedge",
        loanAccountId: null,
        lenderInstitutionId: null,
        loanType: "Term Loan",
        loanKind: LoanKind.TERM_LOAN,
        name: "HDFC Term Loan",
        principalAmount: 1_000_000,
        interestRate: 10,
        interestType: "REDUCING",
        tenureMonths: 24,
        emiAmount: 46_000,
        startDate: "2026-01-01",
        maturityDate: null,
        outstandingPrincipal: 600_000,
        outstandingInterest: 0,
        currencyId: "INR",
        status: "ACTIVE",
        notes: null,
        paidInstallments: 0,
        ...overrides,
    } as Loan;
}

function emi(
    n: number,
    dueDate: string,
    status: "PAID" | "PARTIAL" | "UPCOMING",
    paidAmount: number | null,
    total = 46_000,
    interest = 6_000
): LoanPaymentSchedule {
    return {
        id: `s${n}`,
        loanId: "L1",
        installmentNumber: n,
        dueDate,
        principalAmount: total - interest,
        interestAmount: interest,
        totalAmount: total,
        outstandingPrincipal: 0,
        status,
        paidDate: paidAmount ? dueDate : null,
        paidAmount,
        transactionId: null,
    } as LoanPaymentSchedule;
}

function plan(overrides: Partial<FinancialPlan> = {}): FinancialPlan {
    return {
        id: "P1",
        name: "Office renovation",
        planType: "EXPENSE_PLAN",
        planCategory: "x",
        planSubcategory: "y",
        periodType: "ONE_TIME",
        startDate: "2026-11-01",
        endDate: "2027-01-31",
        currencyId: "INR",
        targetAmount: 200_000,
        goalId: null,
        financeType: null,
        businessEntityId: null,
        notes: null,
        status: "ACTIVE",
        createdAt: "",
        updatedAt: "",
        ...overrides,
    };
}

function result(planId: string, lifetimeOutflow: number | null, currentPeriodOutflow: number | null = lifetimeOutflow, target: number | null = 200_000): PlanCalcResult {
    return {
        planId,
        planType: "EXPENSE_PLAN",
        periodType: "ONE_TIME",
        currencyId: "INR",
        asOf: TODAY,
        window: { start: "2026-11-01", end: TODAY, openEnded: false },
        currentPeriod: { start: "2026-12-01", end: "2026-12-31", label: "Dec 2026" },
        status: "COMPLETE",
        warnings: [],
        components: [],
        totals: {
            planTarget: target,
            isPerPeriodTarget: false,
            positionValue: null,
            currentPeriodInflow: null,
            currentPeriodOutflow,
            currentPeriodNet: null,
            lifetimeInflow: null,
            lifetimeOutflow,
            lifetimeNet: null,
            activeComponentCount: 1,
            unavailableComponentCount: 0,
        },
    };
}

function odPosition(used: number, limit = 500_000): OverdraftPosition {
    return {
        limit,
        drawingPower: null,
        used,
        available: limit - used,
        overLimitBy: 0,
        overDrawingPowerBy: 0,
        utilizationPercent: Math.round((used / limit) * 10000) / 100,
        totalDrawdowns: 0,
        totalRepayments: 0,
        totalInterestCharges: 0,
        status: "PARTLY_USED",
        reviewReasons: [],
    } as OverdraftPosition;
}

function input(overrides: Partial<FinancialCommitmentsInput> = {}): FinancialCommitmentsInput {
    return {
        today: TODAY,
        scopeCurrencyId: "INR",
        loans: [],
        schedulesByLoanId: new Map(),
        overdraftPositions: new Map(),
        plans: [],
        planResults: new Map(),
        accountEntityById: new Map<string, string | null>([
            ["acc-netedge", "ent-netedge"],
            ["acc-kelika", "ent-kelika"],
            ["acc-personal", null],
        ]),
        entityNameById: new Map([
            ["ent-netedge", "Netedge Technology"],
            ["ent-kelika", "Kelika Sports"],
        ]),
        ...overrides,
    };
}

const SCHEDULE = [
    emi(1, "2026-10-05", "PAID", 46_000),
    emi(2, "2026-11-05", "PARTIAL", 20_000), // overdue, 26,000 unpaid
    emi(3, "2026-12-05", "UPCOMING", null), // overdue, 46,000 unpaid
    emi(4, "2026-12-20", "UPCOMING", null),
    emi(5, "2027-01-05", "UPCOMING", null),
];

describe("resolveCommitmentPeriod", () => {
    it("resolves month, calendar quarter, Indian FY and all time", () => {
        expect(resolveCommitmentPeriod("MONTH", "2026-02-10")).toMatchObject({ start: "2026-02-01", end: "2026-02-28" });
        expect(resolveCommitmentPeriod("QUARTER", TODAY)).toMatchObject({ start: "2026-10-01", end: "2026-12-31" });
        expect(resolveCommitmentPeriod("FY", TODAY)).toMatchObject({ start: "2026-04-01", end: "2027-03-31" });
        expect(resolveCommitmentPeriod("FY", "2027-02-01")).toMatchObject({ start: "2026-04-01", end: "2027-03-31" });
        expect(resolveCommitmentPeriod("ALL", TODAY)).toMatchObject({ start: null, end: null });
    });
});

describe("formatCommitmentPercent", () => {
    it("never shows a small non-zero share as 0.0%", () => {
        expect(formatCommitmentPercent(null)).toBe("—");
        expect(formatCommitmentPercent(0)).toBe("0.0%");
        expect(formatCommitmentPercent(0.0117)).toBe("<0.1%");
        expect(formatCommitmentPercent(42.857)).toBe("42.9%");
    });
});

describe("buildFinancialCommitments - empty data", () => {
    it("returns zeros, no rows and null percentages", () => {
        const view = buildFinancialCommitments(input(), "ALL");
        expect(view.isEmpty).toBe(true);
        expect(view.kpis).toMatchObject({ totalCommitment: 0, totalPaid: 0, totalPending: 0, overdueAmount: 0, overdueEmiCount: 0, paidPercent: null });
        expect(view.entityDebt).toEqual({ rows: [], termOutstanding: 0, overdraftUsed: 0, total: 0, unavailableOverdrafts: 0 });
        expect(view.entityCommitments).toEqual({ rows: [], target: 0, spent: 0, remaining: 0, uncountedPlans: 0 });
        expect(view.insights.repaymentPercent).toBeNull();
    });
});

describe("buildFinancialCommitments - term loans", () => {
    const base = input({ loans: [loan()], schedulesByLoanId: new Map([["L1", SCHEDULE]]) });

    it("All Time: original / principal repaid / outstanding principal from the loan balance", () => {
        const view = buildFinancialCommitments(base, "ALL");
        expect(view.debtRows).toHaveLength(1);
        expect(view.debtRows[0]).toMatchObject({ total: 1_000_000, paid: 400_000, pending: 600_000, progressPercent: 40 });
        expect(view.kpis).toMatchObject({ totalCommitment: 1_000_000, totalPaid: 400_000, totalPending: 600_000, paidPercent: 40 });
    });

    it("keeps interest paid separate and out of every total (no principal+interest double count)", () => {
        const view = buildFinancialCommitments(base, "ALL");
        // 6,000 (full EMI 1) + 6,000 (interest-first on the 20,000 partial)
        expect(view.debtRows[0].interestPaid).toBe(12_000);
        expect(view.insights.interestPaid).toBe(12_000);
        expect(view.kpis.totalPaid).toBe(400_000);
    });

    it("overdue is as of today, from unpaid past-due instalments, whatever the period", () => {
        for (const key of ["ALL", "MONTH", "QUARTER", "FY"] as const) {
            const view = buildFinancialCommitments(base, key);
            expect(view.kpis.overdueAmount).toBe(26_000 + 46_000);
            expect(view.kpis.overdueEmiCount).toBe(2);
        }
    });

    it("a dated period uses the instalments due in it: due, paid against them, unpaid", () => {
        const month = buildFinancialCommitments(base, "MONTH"); // EMIs 3 and 4
        expect(month.debtRows[0]).toMatchObject({ total: 92_000, paid: 0, pending: 92_000, instalmentsInPeriod: 2 });

        const quarter = buildFinancialCommitments(base, "QUARTER"); // EMIs 1-4
        expect(quarter.debtRows[0]).toMatchObject({ total: 184_000, paid: 66_000, pending: 118_000 });
    });

    it("a PAID instalment without a paid amount (settled before FinWea) counts as fully paid", () => {
        const view = buildFinancialCommitments(
            input({ loans: [loan()], schedulesByLoanId: new Map([["L1", [emi(1, "2026-12-01", "PAID", null)]]]) }),
            "MONTH"
        );
        expect(view.debtRows[0]).toMatchObject({ total: 46_000, paid: 46_000, pending: 0 });
        expect(view.kpis.overdueAmount).toBe(0);
    });

    it("hides loans with nothing due in a dated period, and ignores non-active loans", () => {
        const view = buildFinancialCommitments(
            input({
                loans: [loan(), loan({ id: "L2", status: "CLOSED" })],
                schedulesByLoanId: new Map([["L1", [emi(1, "2027-06-05", "UPCOMING", null)]]]),
            }),
            "MONTH"
        );
        expect(view.debtRows).toEqual([]);
        expect(view.kpis.totalCommitment).toBe(0);
    });
});

describe("buildFinancialCommitments - overdrafts", () => {
    it("shows limit / used / available as current balances, never in commitment, paid or pending", () => {
        const od = loan({ id: "OD1", name: "SBI OD", loanKind: LoanKind.OVERDRAFT, accountId: "acc-kelika", principalAmount: 0, outstandingPrincipal: 0 });
        const view = buildFinancialCommitments(
            input({ loans: [loan(), od], schedulesByLoanId: new Map([["L1", []]]), overdraftPositions: new Map([["OD1", odPosition(150_000)]]) }),
            "ALL"
        );
        expect(view.overdraftRows[0]).toMatchObject({ limit: 500_000, used: 150_000, available: 350_000, utilizationPercent: 30, unavailable: false });
        expect(view.kpis).toMatchObject({ totalCommitment: 1_000_000, totalPaid: 400_000, totalPending: 600_000 });
        expect(view.insights).toMatchObject({ termOutstanding: 600_000, overdraftUsed: 150_000, outstandingDebt: 750_000 });
        // Overdraft used is debt (by entity), never a commitment.
        expect(view.entityDebt.rows.find(e => e.key === "ent-kelika")).toMatchObject({ termOutstanding: 0, overdraftUsed: 150_000, total: 150_000, overdraftCount: 1 });
        expect(view.entityCommitments.rows).toEqual([]);
    });

    it("an overdraft without a derivable position is marked unavailable, not zero-used", () => {
        const od = loan({ id: "OD1", loanKind: LoanKind.OVERDRAFT, creditLimit: 300_000 });
        const view = buildFinancialCommitments(input({ loans: [od], overdraftPositions: new Map([["OD1", null]]) }), "ALL");
        expect(view.overdraftRows[0]).toMatchObject({ unavailable: true, limit: 300_000 });
    });
});

describe("buildFinancialCommitments - expense plans", () => {
    function withPlans(plans: FinancialPlan[], results: PlanCalcResult[]) {
        return input({
            plans,
            planResults: new Map(results.map(r => [r.planId, r])),
        });
    }

    it("derives Paid / Partially paid / Pending / Overdue / No target / Unavailable", () => {
        const plans = [
            plan({ id: "paid" }),
            plan({ id: "partial" }),
            plan({ id: "pending" }),
            plan({ id: "overdue", endDate: "2026-12-01" }),
            plan({ id: "notarget", targetAmount: null }),
            plan({ id: "unavailable" }),
        ];
        const view = buildFinancialCommitments(
            withPlans(plans, [
                result("paid", 200_000),
                result("partial", 50_000),
                result("pending", 0),
                result("overdue", 120_000),
                result("notarget", 10_000, 10_000, null),
            ]),
            "ALL"
        );
        const status = Object.fromEntries(view.expenseRows.map(row => [row.planId, row.status]));
        expect(status).toEqual({ paid: "PAID", partial: "PARTIAL", pending: "PENDING", overdue: "OVERDUE", notarget: "NO_TARGET", unavailable: "UNAVAILABLE" });

        // Only rows with a target and a computable actual are totalled.
        expect(view.expenseTotals).toEqual({ total: 800_000, paid: 370_000, pending: 430_000 });
        expect(view.kpis.overdueAmount).toBe(80_000);
        expect(view.kpis.overduePlanCount).toBe(1);
        expect(view.insights.otherPending).toBe(430_000);
    });

    it("recurring plans use the current plan period's spending; one-time plans use spending since start", () => {
        const view = buildFinancialCommitments(
            withPlans(
                [plan({ id: "monthly", periodType: "MONTHLY", targetAmount: 30_000, endDate: null }), plan({ id: "once" })],
                [result("monthly", 999_999, 12_000, 30_000), result("once", 150_000, 1)]
            ),
            "ALL"
        );
        expect(view.expenseRows.find(r => r.planId === "monthly")).toMatchObject({ paid: 12_000, pending: 18_000, basisLabel: "Dec 2026" });
        expect(view.expenseRows.find(r => r.planId === "once")).toMatchObject({ paid: 150_000, pending: 50_000, basisLabel: "Since 01 Nov 2026" });
    });

    it("reads only ACTIVE Expense Plans (Debt Payoff plans would double count loans)", () => {
        const view = buildFinancialCommitments(
            withPlans(
                [plan({ id: "debt", planType: "DEBT_PAYOFF" }), plan({ id: "archived", status: "ARCHIVED" })],
                [result("debt", 1), result("archived", 1)]
            ),
            "ALL"
        );
        expect(view.expenseRows).toEqual([]);
    });

    it("filters plans to those overlapping a dated period", () => {
        const view = buildFinancialCommitments(
            withPlans([plan({ id: "later", startDate: "2027-02-01", endDate: "2027-03-01" }), plan({ id: "now" })], [result("later", 0), result("now", 0)]),
            "MONTH"
        );
        expect(view.expenseRows.map(r => r.planId)).toEqual(["now"]);
    });
});

describe("buildFinancialCommitments - entities and currency", () => {
    it("entity-wise outstanding debt = term outstanding + overdraft used, each counted once, reconciling with Key Insights", () => {
        const view = buildFinancialCommitments(
            input({
                loans: [
                    loan({ outstandingPrincipal: 13_973_045.65 }), // Netedge
                    loan({ id: "L2", name: "Car", accountId: "acc-personal", principalAmount: 500_000, outstandingPrincipal: 200_000 }),
                    loan({ id: "L3", name: "No account", accountId: null, outstandingPrincipal: 50_000 }),
                    loan({ id: "OD1", name: "Netedge OD", loanKind: LoanKind.OVERDRAFT, accountId: "acc-netedge", linkedAccountIds: ["acc-netedge"] }),
                    loan({ id: "OD2", name: "Kelika OD", loanKind: LoanKind.OVERDRAFT, accountId: null, linkedAccountIds: ["acc-kelika"] }),
                ],
                schedulesByLoanId: new Map([["L1", []], ["L2", []], ["L3", []]]),
                overdraftPositions: new Map([["OD1", odPosition(10_812_000, 20_000_000)], ["OD2", odPosition(300_000)]]),
            }),
            "MONTH" // a dated period must not change current balances
        );
        const byKey = Object.fromEntries(view.entityDebt.rows.map(e => [e.key, e]));
        expect(byKey["ent-netedge"]).toMatchObject({ name: "Netedge Technology", termOutstanding: 13_973_045.65, overdraftUsed: 10_812_000, total: 24_785_045.65, termLoanCount: 1, overdraftCount: 1 });
        expect(byKey["ent-kelika"]).toMatchObject({ termOutstanding: 0, overdraftUsed: 300_000, total: 300_000 });
        expect(byKey[PERSONAL_ENTITY_KEY]).toMatchObject({ name: "Personal", total: 200_000 });
        expect(byKey[UNASSIGNED_ENTITY_KEY]).toMatchObject({ name: "Unassigned", total: 50_000 });

        expect(view.entityDebt.total).toBe(view.insights.outstandingDebt);
        expect(view.entityDebt.total).toBe(13_973_045.65 + 10_812_000 + 300_000 + 200_000 + 50_000);
        expect(view.entityDebt.overdraftUsed).toBe(view.insights.overdraftUsed);
        expect(view.entityDebt.termOutstanding).toBe(view.insights.termOutstanding);
        const sumRows = view.entityDebt.rows.reduce((t, r) => t + r.total, 0);
        expect(sumRows).toBeCloseTo(view.entityDebt.total, 2);
        expect(view.entityDebt.rows[0].key).toBe("ent-netedge");
        // overdraft used is never principal repaid
        // L1 0 (outstanding above original) + L2 300,000 + L3 950,000; the ODs add nothing.
        expect(view.insights.principalRepaid).toBe(1_250_000);
    });

    it("an overdraft takes the entity of its accounts: agreeing, mixed or none (Unassigned, not Personal)", () => {
        const make = (accountId: string | null, linked: string[]) =>
            buildFinancialCommitments(
                input({
                    loans: [loan({ id: "OD", loanKind: LoanKind.OVERDRAFT, accountId, linkedAccountIds: linked })],
                    overdraftPositions: new Map([["OD", odPosition(1_000)]]),
                }),
                "ALL"
            ).overdraftRows[0].entity.key;
        expect(make("acc-kelika", ["acc-kelika"])).toBe("ent-kelika");
        expect(make(null, ["acc-personal"])).toBe(PERSONAL_ENTITY_KEY);
        expect(make("acc-netedge", ["acc-kelika"])).toBe(MIXED_ENTITY_KEY);
        expect(make(null, [])).toBe(UNASSIGNED_ENTITY_KEY);
        expect(make("acc-missing", [])).toBe(UNASSIGNED_ENTITY_KEY);
    });

    it("counts an overdraft with an unavailable position, without inventing a used amount", () => {
        const view = buildFinancialCommitments(
            input({ loans: [loan({ id: "OD", loanKind: LoanKind.OVERDRAFT })], overdraftPositions: new Map([["OD", null]]) }),
            "ALL"
        );
        expect(view.entityDebt.unavailableOverdrafts).toBe(1);
        expect(view.entityDebt.total).toBe(0);
    });

    it("entity-wise pending commitments come only from Expense Plans: target, spent, remaining, share", () => {
        const view = buildFinancialCommitments(
            input({
                loans: [loan()],
                schedulesByLoanId: new Map([["L1", []]]),
                // Entity = the plan's explicit ownership (finance_type +
                // business_entity_id), never its components.
                plans: [
                    plan({ id: "k1", financeType: "BUSINESS", businessEntityId: "ent-kelika" }),
                    plan({ id: "k2", targetAmount: 100_000, financeType: "BUSINESS", businessEntityId: "ent-kelika" }),
                    plan({ id: "home", financeType: "PERSONAL" }),
                    plan({ id: "none" }),
                    plan({ id: "nt", targetAmount: null, financeType: "PERSONAL" }),
                ],
                planResults: new Map([
                    ["k1", result("k1", 50_000)],
                    ["k2", result("k2", 100_000, 100_000, 100_000)],
                    ["home", result("home", 0)],
                    ["none", result("none", 0)],
                    ["nt", result("nt", 5_000, 5_000, null)],
                ]),
            }),
            "ALL"
        );
        const byKey = Object.fromEntries(view.entityCommitments.rows.map(e => [e.key, e]));
        expect(byKey["ent-kelika"]).toMatchObject({ target: 300_000, spent: 150_000, remaining: 150_000, planCount: 2 });
        expect(byKey[PERSONAL_ENTITY_KEY]).toMatchObject({ name: "Personal", remaining: 200_000, planCount: 1 }); // no-target "nt" not totalled
        expect(byKey[UNCLASSIFIED_ENTITY_KEY]).toMatchObject({ name: "Unclassified", remaining: 200_000 });
        expect(byKey[MIXED_ENTITY_KEY]).toBeUndefined();
        expect(byKey[UNASSIGNED_ENTITY_KEY]).toBeUndefined();
        expect(view.entityCommitments).toMatchObject({ target: 700_000, spent: 150_000, remaining: 550_000, uncountedPlans: 1 });
        expect(view.entityCommitments.remaining).toBe(view.insights.otherPending);
        expect(byKey["ent-kelika"].percent).toBeCloseTo(27.27, 1);
        // the loan's debt never appears among commitments, and plans never among debt
        expect(view.entityDebt.rows.map(r => r.key)).toEqual(["ent-netedge"]);
        expect(view.entityDebt.total).toBe(600_000);
    });

    it("a loan with no repayment account is Unassigned, never guessed", () => {
        const view = buildFinancialCommitments(input({ loans: [loan({ accountId: null })], schedulesByLoanId: new Map([["L1", []]]) }), "ALL");
        expect(view.debtRows[0].entity.key).toBe(UNASSIGNED_ENTITY_KEY);
    });

    it("never sums other currencies into the totals", () => {
        const view = buildFinancialCommitments(
            input({
                loans: [loan(), loan({ id: "USD1", currencyId: "USD", principalAmount: 9_999_999 })],
                schedulesByLoanId: new Map([["L1", []]]),
                plans: [plan({ id: "usd", currencyId: "USD" })],
                planResults: new Map([["usd", result("usd", 0)]]),
            }),
            "ALL"
        );
        expect(view.kpis.totalCommitment).toBe(1_000_000);
        expect(view.excluded).toEqual({ otherCurrencyLoans: 1, otherCurrencyPlans: 1 });
    });

    it("handles long Indian-scale amounts without loss", () => {
        const view = buildFinancialCommitments(
            input({ loans: [loan({ principalAmount: 123_456_789_012.55, outstandingPrincipal: 119_876_543_210.99 })], schedulesByLoanId: new Map([["L1", []]]) }),
            "ALL"
        );
        expect(view.kpis).toMatchObject({ totalCommitment: 123_456_789_012.55, totalPending: 119_876_543_210.99, totalPaid: 3_580_245_801.56 });
    });
});

describe("planEntity - explicit plan ownership is authoritative", () => {
    const names = new Map([
        ["ent-netedge", "Netedge Technology"],
        ["ent-kelika", "Kelika Sports"],
    ]);

    it("Personal -> Personal, Business -> its entity, none -> Unclassified (never guessed)", () => {
        expect(planEntity({ financeType: "PERSONAL", businessEntityId: null }, names)).toEqual({
            key: PERSONAL_ENTITY_KEY,
            name: "Personal",
        });
        expect(planEntity({ financeType: "BUSINESS", businessEntityId: "ent-kelika" }, names)).toEqual({
            key: "ent-kelika",
            name: "Kelika Sports",
        });
        expect(planEntity({ financeType: null, businessEntityId: null }, names)).toEqual({
            key: UNCLASSIFIED_ENTITY_KEY,
            name: "Unclassified",
        });
    });

    it("a Business plan whose entity is gone stays attributed to that id, never re-guessed", () => {
        expect(planEntity({ financeType: "BUSINESS", businessEntityId: "ent-gone" }, names)).toEqual({
            key: "ent-gone",
            name: "Unknown entity",
        });
        // A Business plan without an entity cannot be attributed - Unclassified.
        expect(planEntity({ financeType: "BUSINESS", businessEntityId: null }, names).key).toBe(UNCLASSIFIED_ENTITY_KEY);
    });
});
