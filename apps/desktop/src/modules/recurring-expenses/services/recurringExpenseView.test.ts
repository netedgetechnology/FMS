import { describe, expect, it } from "vitest";

import type {
    LinkedTransactionFacts,
    RecurringExpense,
    RecurringExpenseOccurrence,
    RecurringExpensePaymentLink,
} from "../types";

import { computeOccurrencePayment } from "./occurrencePayment";
import type { OccurrenceWithPayment } from "./RecurringExpenseService";
import {
    countRecurringExpenses,
    currencyChangeImpact,
    currencyChangeToSend,
    DEFAULT_RECURRING_EXPENSE_FILTERS,
    dueCountdownLabel,
    filterRecurringExpenses,
    historyCycles,
    planResume,
    planScheduleChange,
    recurrenceLabel,
    recurringExpenseActions,
    sortRecurringExpenses,
    summarizeCycles,
    upcomingOpenCycles,
    type RecurringExpenseListRow,
    type RecurringExpenseLookups,
} from "./recurringExpenseView";

const TODAY = "2027-03-05";

function expense(overrides: Partial<RecurringExpense> = {}): RecurringExpense {
    return {
        id: "re-1",
        name: "Health insurance",
        description: null,
        categoryId: null,
        subcategoryId: null,
        expectedAmount: 2000,
        currencyId: "INR",
        financeType: "PERSONAL",
        businessEntityId: null,
        paymentAccountId: null,
        notes: null,
        frequency: "MONTHLY",
        intervalUnit: "MONTH",
        intervalValue: 1,
        firstDueDate: "2027-01-10",
        scheduleAnchorDate: "2027-01-10",
        scheduleAnchorSequence: 1,
        scheduleAnchorDay: null,
        endDate: null,
        status: "ACTIVE",
        pausedAt: null,
        reminderEnabled: true,
        reminderDaysBefore: 7,
        createdAt: "",
        updatedAt: "",
        ...overrides,
    };
}

interface CycleSpec {
    sequence: number;
    due: string;
    scheduled?: string;
    amount?: number;
    resolution?: RecurringExpenseOccurrence["resolution"];
    /** A cleared expense of this amount linked to the cycle. */
    paid?: number;
    currencyId?: string;
}

function cycle(spec: CycleSpec, expenseId = "re-1"): OccurrenceWithPayment {
    const occurrence: RecurringExpenseOccurrence = {
        id: `${expenseId}-occ-${spec.sequence}`,
        recurringExpenseId: expenseId,
        sequence: spec.sequence,
        scheduledDueDate: spec.scheduled ?? spec.due,
        dueDate: spec.due,
        expectedAmount: spec.amount ?? 2000,
        currencyId: spec.currencyId ?? "INR",
        resolution: spec.resolution ?? null,
        resolvedAt: spec.resolution ? "2027-03-01 00:00:00" : null,
        notes: null,
        createdAt: "",
        updatedAt: "",
    };

    const links: RecurringExpensePaymentLink[] = [];
    const transactions = new Map<string, LinkedTransactionFacts>();

    if (spec.paid !== undefined) {
        const transactionId = `t-${occurrence.id}`;
        links.push({
            id: `l-${occurrence.id}`,
            recurringExpenseId: expenseId,
            occurrenceId: occurrence.id,
            transactionId,
            linkedAt: "2027-01-01 00:00:00",
            unlinkedAt: null,
            unlinkReason: null,
        });
        transactions.set(transactionId, {
            id: transactionId,
            type: "expense",
            amount: spec.paid,
            status: "CLEARED",
            transactionDate: spec.due,
            payee: "Insurer",
            deletedAt: null,
            accountCurrencyId: occurrence.currencyId,
            refunds: [],
        });
    }

    return {
        occurrence,
        links,
        payment: computeOccurrencePayment({ occurrence, links, transactions, today: TODAY }),
    };
}

/** Jan paid, Feb overdue, Mar 10 upcoming, Apr 10 upcoming. */
const MONTHLY_CYCLES = [
    cycle({ sequence: 1, due: "2027-01-10", paid: 2000 }),
    cycle({ sequence: 2, due: "2027-02-10" }),
    cycle({ sequence: 3, due: "2027-03-10" }),
    cycle({ sequence: 4, due: "2027-04-10" }),
];

function row(e: RecurringExpense, cycles: OccurrenceWithPayment[]): RecurringExpenseListRow {
    return { expense: e, cycles, summary: summarizeCycles(cycles, TODAY) };
}

const LOOKUPS: RecurringExpenseLookups = {
    categoryName: id => ({ "cat-ins": "Insurance", "cat-rent": "Rent" })[id ?? ""] ?? null,
    entityName: id => ({ "ent-a": "Acme Traders", "ent-b": "Beta Labs" })[id ?? ""] ?? null,
    accountName: id => ({ "acc-1": "HDFC Savings" })[id ?? ""] ?? null,
    currencyCode: id => id,
};

describe("summarizeCycles", () => {
    it("finds the next unpaid cycle due today or later and every overdue one", () => {
        const summary = summarizeCycles(MONTHLY_CYCLES, TODAY);

        expect(summary.nextDue?.occurrence.sequence).toBe(3);
        expect(summary.overdue.map(c => c.occurrence.sequence)).toEqual([2]);
        expect(summary.overdueRemainingByCurrency.get("INR")).toBe(2000);
        expect(summary.cycleCount).toBe(4);
        expect(summary.paidCount).toBe(1);
        expect(summary.replacedCount).toBe(0);
    });

    it("counts a partly paid past cycle as overdue with only what is left", () => {
        const summary = summarizeCycles([cycle({ sequence: 1, due: "2027-02-10", paid: 500 })], TODAY);

        expect(summary.overdue).toHaveLength(1);
        expect(summary.overdueRemainingByCurrency.get("INR")).toBe(1500);
    });

    it("sums overdue amounts in minor units (no 0.1 + 0.2 drift)", () => {
        const summary = summarizeCycles(
            [
                cycle({ sequence: 1, due: "2027-01-10", amount: 0.1 }),
                cycle({ sequence: 2, due: "2027-02-10", amount: 0.2 }),
            ],
            TODAY
        );

        expect(summary.overdueRemainingByCurrency.get("INR")).toBe(0.3);
    });

    it("keeps currencies apart and ignores replaced and skipped cycles", () => {
        const summary = summarizeCycles(
            [
                cycle({ sequence: 1, due: "2027-01-10", currencyId: "USD", amount: 30 }),
                cycle({ sequence: 2, due: "2027-02-10" }),
                cycle({ sequence: 3, due: "2027-02-20", resolution: "SKIPPED" }),
                cycle({ sequence: 4, due: "2027-03-10", resolution: "SUPERSEDED" }),
            ],
            TODAY
        );

        expect(Object.fromEntries(summary.overdueRemainingByCurrency)).toEqual({ USD: 30, INR: 2000 });
        expect(summary.nextDue).toBeNull();
        expect(summary.cycleCount).toBe(3);
        expect(summary.replacedCount).toBe(1);
    });

    it("uses the moved due date, not the scheduled one", () => {
        const summary = summarizeCycles([cycle({ sequence: 1, due: "2027-03-08", scheduled: "2027-03-01" })], TODAY);

        expect(summary.overdue).toHaveLength(0);
        expect(summary.nextDue?.occurrence.dueDate).toBe("2027-03-08");
    });
});

describe("historyCycles", () => {
    const cycles = [...MONTHLY_CYCLES, cycle({ sequence: 5, due: "2027-05-10", resolution: "SUPERSEDED" })];

    it("lists newest first and hides replaced cycles unless asked", () => {
        expect(historyCycles(cycles, false).map(c => c.occurrence.sequence)).toEqual([4, 3, 2, 1]);
        expect(historyCycles(cycles, true).map(c => c.occurrence.sequence)).toEqual([5, 4, 3, 2, 1]);
    });
});

describe("labels", () => {
    it("describes the recurrence and the countdown", () => {
        expect(recurrenceLabel(expense({ frequency: "CUSTOM", intervalUnit: "DAY", intervalValue: 45 }))).toBe("Every 45 days");
        expect(recurrenceLabel(expense({ frequency: "HALF_YEARLY", intervalValue: 6 }))).toBe("Half-yearly");
        expect(dueCountdownLabel("2027-03-05", TODAY)).toBe("Due today");
        expect(dueCountdownLabel("2027-03-06", TODAY)).toBe("Due tomorrow");
        expect(dueCountdownLabel("2027-03-15", TODAY)).toBe("Due in 10 days");
        expect(dueCountdownLabel("2027-03-04", TODAY)).toBe("1 day overdue");
        expect(dueCountdownLabel("2027-02-10", TODAY)).toBe("23 days overdue");
    });
});

describe("filters, search and order", () => {
    const personal = row(expense({ id: "p", name: "Health insurance", categoryId: "cat-ins" }), MONTHLY_CYCLES);
    const businessA = row(
        expense({ id: "a", name: "Office rent", financeType: "BUSINESS", businessEntityId: "ent-a", frequency: "QUARTERLY", intervalValue: 3, categoryId: "cat-rent" }),
        [cycle({ sequence: 1, due: "2027-03-20" }, "a")]
    );
    const businessB = row(
        expense({ id: "b", name: "Software", financeType: "BUSINESS", businessEntityId: "ent-b", status: "PAUSED", pausedAt: "2027-02-01", notes: "Annual seat licence" }),
        [cycle({ sequence: 1, due: "2027-06-01" }, "b")]
    );
    const ended = row(expense({ id: "e", name: "Gym", status: "DISCONTINUED" }), []);
    const rows = [personal, businessA, businessB, ended];
    const ids = (filters: Partial<typeof DEFAULT_RECURRING_EXPENSE_FILTERS>) =>
        filterRecurringExpenses(rows, { ...DEFAULT_RECURRING_EXPENSE_FILTERS, ...filters }, LOOKUPS, TODAY).map(r => r.expense.id);

    it("filters by ownership and Business Entity", () => {
        expect(ids({})).toEqual(["p", "a", "b", "e"]);
        expect(ids({ scope: "PERSONAL" })).toEqual(["p", "e"]);
        expect(ids({ scope: "BUSINESS" })).toEqual(["a", "b"]);
        expect(ids({ scope: "BUSINESS", entityId: "ent-b" })).toEqual(["b"]);
    });

    it("filters by status, frequency and due window", () => {
        expect(ids({ status: "PAUSED" })).toEqual(["b"]);
        expect(ids({ frequency: "QUARTERLY" })).toEqual(["a"]);
        expect(ids({ due: "OVERDUE" })).toEqual(["p"]);
        expect(ids({ due: "NEXT_7_DAYS" })).toEqual(["p"]);
        expect(ids({ due: "NEXT_30_DAYS" })).toEqual(["p", "a"]);
    });

    it("searches name, notes, category, entity and status, case-insensitively", () => {
        expect(ids({ search: "RENT" })).toEqual(["a"]);
        expect(ids({ search: "licence" })).toEqual(["b"]);
        expect(ids({ search: "insurance" })).toEqual(["p"]);
        expect(ids({ search: "acme" })).toEqual(["a"]);
        expect(ids({ search: "discontinued" })).toEqual(["e"]);
        expect(ids({ search: "  " })).toEqual(["p", "a", "b", "e"]);
        expect(ids({ search: "nothing like this" })).toEqual([]);
    });

    it("orders overdue first, then by next due date, ended last", () => {
        expect(sortRecurringExpenses([ended, businessB, businessA, personal]).map(r => r.expense.id)).toEqual(["p", "a", "b", "e"]);
    });

    it("counts by status and due window", () => {
        expect(countRecurringExpenses(rows, TODAY)).toEqual({
            active: 2,
            paused: 1,
            ended: 1,
            overdueCycles: 1,
            dueNext30Days: 2,
        });
    });
});

describe("recurringExpenseActions", () => {
    it("offers only what the command accepts for each status", () => {
        expect(recurringExpenseActions({ status: "ACTIVE" })).toEqual({
            edit: true, pause: true, resume: false, changeSchedule: true, complete: true, discontinue: true, delete: true,
        });
        expect(recurringExpenseActions({ status: "PAUSED" })).toEqual({
            edit: true, pause: false, resume: true, changeSchedule: false, complete: true, discontinue: true, delete: true,
        });
        for (const status of ["COMPLETED", "DISCONTINUED"] as const) {
            expect(recurringExpenseActions({ status })).toEqual({
                edit: true, pause: false, resume: false, changeSchedule: false, complete: false, discontinue: false, delete: true,
            });
        }
    });
});

describe("planScheduleChange (the rescheduling decision)", () => {
    it("keeps paid and overdue cycles and replaces from the next open one due today or later", () => {
        const plan = planScheduleChange(MONTHLY_CYCLES, TODAY);

        expect(plan.fromSequence).toBe(3);
        expect(plan.kept.map(c => c.occurrence.sequence)).toEqual([1, 2]);
        expect(plan.replaced.map(c => c.occurrence.sequence)).toEqual([3, 4]);
        expect(plan.lastKeptScheduledDate).toBe("2027-02-10");
        expect(plan.blockedBy).toBeNull();
    });

    it("also replaces a skipped later cycle, never an earlier replaced one", () => {
        const plan = planScheduleChange(
            [
                cycle({ sequence: 1, due: "2027-01-10", resolution: "SUPERSEDED" }),
                cycle({ sequence: 2, due: "2027-03-10" }),
                cycle({ sequence: 3, due: "2027-04-10", resolution: "SKIPPED" }),
            ],
            TODAY
        );

        expect(plan.fromSequence).toBe(2);
        expect(plan.kept).toEqual([]);
        expect(plan.replaced.map(c => c.occurrence.sequence)).toEqual([2, 3]);
        expect(plan.lastKeptScheduledDate).toBeNull();
    });

    it("is blocked by a later cycle that already has a payment", () => {
        const plan = planScheduleChange(
            [cycle({ sequence: 1, due: "2027-03-10" }), cycle({ sequence: 2, due: "2027-04-10", paid: 2000 })],
            TODAY
        );

        expect(plan.fromSequence).toBe(1);
        expect(plan.blockedBy?.occurrence.sequence).toBe(2);
    });

    it("continues after every recorded cycle when none is open in the future", () => {
        const plan = planScheduleChange([cycle({ sequence: 1, due: "2027-01-10", paid: 2000 }), cycle({ sequence: 2, due: "2027-02-10" })], TODAY);

        expect(plan.fromSequence).toBe(3);
        expect(plan.replaced).toEqual([]);
        expect(plan.kept.map(c => c.occurrence.sequence)).toEqual([1, 2]);
    });

    it("judges the kept date by the scheduled date, as the command does", () => {
        const plan = planScheduleChange(
            [cycle({ sequence: 1, due: "2027-02-25", scheduled: "2027-02-10" }), cycle({ sequence: 2, due: "2027-03-10" })],
            TODAY
        );

        expect(plan.lastKeptScheduledDate).toBe("2027-02-10");
    });
});

describe("upcomingOpenCycles (what an amount edit updates)", () => {
    it("is the open, unlinked cycles from the next one due today or later - never overdue or paid ones", () => {
        expect(upcomingOpenCycles(MONTHLY_CYCLES, TODAY).map(c => c.occurrence.sequence)).toEqual([3, 4]);
    });
});

describe("planResume", () => {
    it("continues on the original cadence after the recorded cycles", () => {
        const paused = expense({ status: "PAUSED", pausedAt: "2027-01-20" });
        const plan = planResume(paused, MONTHLY_CYCLES.slice(0, 2), TODAY);

        // Cycles 1-2 are recorded; the 10 Mar cycle (3) is the next on or after today.
        expect(plan.nextDueDate).toBe("2027-03-10");
        expect(plan.lastKeptScheduledDate).toBe("2027-02-10");
    });

    it("has no next date once the end date has passed", () => {
        const plan = planResume(expense({ status: "PAUSED", endDate: "2027-02-28" }), MONTHLY_CYCLES.slice(0, 2), TODAY);

        expect(plan.nextDueDate).toBeNull();
    });
});

describe("M2. a currency change and the existing cycles", () => {
    // On 5 Mar: Jan paid (linked), Feb part-paid (linked), Feb 20 overdue and
    // unpaid, a skipped and a replaced cycle, then Mar 10 and Apr 10 upcoming.
    const cycles = [
        cycle({ sequence: 1, due: "2027-01-10", paid: 2000 }),
        cycle({ sequence: 2, due: "2027-02-10", paid: 500 }),
        cycle({ sequence: 3, due: "2027-02-20" }),
        cycle({ sequence: 4, due: "2027-02-25", resolution: "SKIPPED" }),
        cycle({ sequence: 5, due: "2027-02-28", resolution: "SUPERSEDED" }),
        cycle({ sequence: 6, due: "2027-03-10" }),
        cycle({ sequence: 7, due: "2027-04-10" }),
    ];

    it("counts what a currency change can move, and what it never touches", () => {
        expect(currencyChangeImpact(cycles, TODAY)).toEqual({ upcoming: 2, overdue: 1, linked: 2 });
    });

    it("overdue unpaid cycles need the user's explicit choice", () => {
        const impact = currencyChangeImpact(cycles, TODAY);

        expect(currencyChangeToSend(impact, "")).toBeUndefined();
        expect(currencyChangeToSend(impact, "UPCOMING_ONLY")).toBe("UPCOMING_ONLY");
        expect(currencyChangeToSend(impact, "ALL_OPEN")).toBe("ALL_OPEN");
    });

    it("nothing to decide when only upcoming cycles are unpaid, or none are", () => {
        const onlyUpcoming = currencyChangeImpact([cycles[0], cycles[5], cycles[6]], TODAY);
        expect(onlyUpcoming).toEqual({ upcoming: 2, overdue: 0, linked: 1 });
        expect(currencyChangeToSend(onlyUpcoming, "")).toBe("ALL_OPEN");

        const allPaid = currencyChangeImpact([cycles[0], cycles[3], cycles[4]], TODAY);
        expect(allPaid).toEqual({ upcoming: 0, overdue: 0, linked: 1 });
        expect(currencyChangeToSend(allPaid, "")).toBeNull();
    });
});
