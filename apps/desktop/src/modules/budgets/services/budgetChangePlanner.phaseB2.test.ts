import { describe, expect, it } from "vitest";

import type {
    Budget,
    BudgetUpdateHistoryOptions,
    UpdateBudgetRequest,
} from "../types";

import {
    describeBudgetEffectivePeriod,
    planUpdate,
    resolveBudgetEffectivePeriod,
} from "./budgetChangePlanner";
import { currentBudgetValues } from "./budgetVersions";
import { version, versioned } from "./budgetVersionFixtures.testutil";

// ---------------------------------------------------------------------
// Phase B2 - apply a change from a selected month. The month resolves to
// the start of its anchored period (never splitting a quarter or year),
// must be the current period or a later one, and the change applies from
// there onward. Earlier periods keep their versions.
// ---------------------------------------------------------------------

const TODAY = "2026-07-15";

let counter = 0;
const ids = () => `id-${++counter}`;

/** A save of the form as Edit Budget fills it: today's values, plus `changes`. */
function edit(
    budget: Budget,
    changes: Partial<UpdateBudgetRequest>,
    historyOptions: BudgetUpdateHistoryOptions = {},
    today = TODAY
): UpdateBudgetRequest {
    const current = currentBudgetValues(budget, today);

    return {
        id: budget.id,
        name: budget.name,
        categoryId: budget.categoryId,
        businessEntityId: budget.businessEntityId,
        amount: current.amount,
        periodType: budget.periodType,
        startDate: budget.startDate,
        endDate: budget.endDate,
        currencyId: budget.currencyId,
        alertThreshold: current.alertThreshold,
        isActive: budget.isActive,
        includeChildCategories: current.includeChildCategories,
        ...changes,
        historyOptions,
    };
}

const monthly = () => versioned({}, [version("2026-01-01", 10000)]);

describe("B2 - Monthly: a change from a selected month", () => {
    it("applies from the selected month; the current and earlier months keep their version", () => {
        const plan = planUpdate(monthly(), edit(monthly(), { amount: 15000 }, { effectiveMonth: "2026-09" }), TODAY, ids);

        expect(plan.preview.kind).toBe("EDIT");
        expect(plan.preview.blockedReason).toBeNull();
        expect(plan.preview.missing).toEqual([]);
        expect(plan.preview.affectedCompletedPeriods).toEqual([]);
        expect(plan.preview.effectivePeriod).toEqual({
            selectedMonth: "2026-09",
            period: { start: "2026-09-01", end: "2026-09-30" },
            earliestMonth: "2026-07",
            latestMonth: null,
            resolvedToPeriodStart: false,
            later: true,
        });
        expect(plan.preview.effectiveSummary).toBe(
            "Applies from the Sep 2026 period (2026-09-01) onward. Earlier periods, including the current period (Jul 2026), keep their existing values."
        );
        expect(plan.request?.change.effectiveFrom).toBe("2026-09-01");
        expect(plan.request?.supersedeVersionIds).toEqual([]);
        expect(plan.request?.insertVersions).toMatchObject([{ effectiveFrom: "2026-09-01", amount: 15000, alertThreshold: 80 }]);

        // The current month keeps 10,000; September onward gets 15,000.
        expect(currentBudgetValues(plan.after, TODAY).amount).toBe(10000);
        expect(currentBudgetValues(plan.after, "2026-08-31").amount).toBe(10000);
        expect(currentBudgetValues(plan.after, "2026-09-01").amount).toBe(15000);
        expect(currentBudgetValues(plan.after, "2027-03-10").amount).toBe(15000);
    });

    it("without a selection it applies from the current month, exactly as in B1", () => {
        const plan = planUpdate(monthly(), edit(monthly(), { amount: 12000 }), TODAY, ids);

        expect(plan.preview.kind).toBe("EDIT");
        expect(plan.preview.effectivePeriod).toMatchObject({ selectedMonth: "2026-07", later: false, resolvedToPeriodStart: false });
        expect(plan.preview.effectiveSummary).toContain("Jul 2026");
        expect(plan.request?.change.effectiveFrom).toBe("2026-07-01");

        // Selecting the current month explicitly is the same change.
        const explicit = planUpdate(monthly(), edit(monthly(), { amount: 12000 }, { effectiveMonth: "2026-07" }), TODAY, ids);
        expect(explicit.request?.change.effectiveFrom).toBe("2026-07-01");
        expect(explicit.preview.effectiveSummary).toBe(plan.preview.effectiveSummary);
    });

    it("the displayed period matches the selected month", () => {
        const plan = planUpdate(monthly(), edit(monthly(), { amount: 15000 }, { effectiveMonth: "2026-09" }), TODAY, ids);
        const effective = plan.preview.effectivePeriod!;

        expect(effective.period.start).toBe(plan.request?.change.effectiveFrom);
        expect(describeBudgetEffectivePeriod(effective, "MONTHLY")).toBe(
            "The change applies from 2026-09-01, the start of the Sep 2026 month."
        );
    });

    it("a month in a completed period is refused, never moved", () => {
        const plan = planUpdate(monthly(), edit(monthly(), { amount: 15000 }, { effectiveMonth: "2026-05" }), TODAY, ids);

        expect(plan.request).toBeNull();
        expect(plan.preview.blockedReason).toBe(
            "May 2026 is in a completed period. A normal change applies from the current period (Jul 2026) or a later one, and completed periods keep their values. Use Correct All History to change completed periods."
        );
    });

    it("an invalid month is refused", () => {
        const plan = planUpdate(monthly(), edit(monthly(), { amount: 15000 }, { effectiveMonth: "2026-13" }), TODAY, ids);

        expect(plan.request).toBeNull();
        expect(plan.preview.blockedReason).toBe("Choose a valid month for the change to apply from.");
    });
});

describe("B2 - Quarterly and Yearly resolve to the anchored period start", () => {
    const quarterly = (startDate = "2026-01-01") =>
        versioned({ periodType: "QUARTERLY", startDate, amount: 30000 }, [version(`${startDate.slice(0, 7)}-01`, 30000)]);

    it("a month inside a later quarter resolves to that quarter's start, shown before saving", () => {
        const budget = quarterly();
        const plan = planUpdate(budget, edit(budget, { amount: 36000 }, { effectiveMonth: "2026-11" }, "2026-08-10"), "2026-08-10", ids);
        const effective = plan.preview.effectivePeriod!;

        expect(plan.preview.kind).toBe("EDIT");
        expect(effective).toMatchObject({
            selectedMonth: "2026-11",
            period: { start: "2026-10-01", end: "2026-12-31" },
            resolvedToPeriodStart: true,
            later: true,
        });
        expect(plan.request?.change.effectiveFrom).toBe("2026-10-01");
        expect(plan.request?.insertVersions).toMatchObject([{ effectiveFrom: "2026-10-01", amount: 36000 }]);
        expect(describeBudgetEffectivePeriod(effective, "QUARTERLY")).toBe(
            "Nov 2026 is in the Oct – Dec 2026 quarter, so the change applies from 2026-10-01, the start of that quarter. A quarter is never split."
        );
        expect(plan.preview.effectiveSummary).toContain("including the current period (Jul – Sep 2026)");
    });

    it("a later month of the current quarter resolves to the current quarter", () => {
        const budget = quarterly();
        const plan = planUpdate(budget, edit(budget, { amount: 36000 }, { effectiveMonth: "2026-09" }, "2026-08-10"), "2026-08-10", ids);

        expect(plan.preview.effectivePeriod).toMatchObject({ period: { start: "2026-07-01" }, resolvedToPeriodStart: true, later: false });
        expect(plan.request?.change.effectiveFrom).toBe("2026-07-01");
    });

    it("quarters stay anchored to the start month", () => {
        const budget = quarterly("2026-02-01");
        const plan = planUpdate(budget, edit(budget, { amount: 36000 }, { effectiveMonth: "2026-12" }, "2026-08-10"), "2026-08-10", ids);

        expect(plan.preview.effectivePeriod?.period).toEqual({ start: "2026-11-01", end: "2027-01-31" });
        expect(plan.request?.change.effectiveFrom).toBe("2026-11-01");
    });

    it("a month in a completed quarter is refused", () => {
        const budget = quarterly();
        const plan = planUpdate(budget, edit(budget, { amount: 36000 }, { effectiveMonth: "2026-06" }, "2026-08-10"), "2026-08-10", ids);

        expect(plan.request).toBeNull();
        expect(plan.preview.blockedReason).toContain("Jun 2026 is in a completed period");
    });

    it("a Yearly month resolves to the start of its anchored financial year", () => {
        const yearly = versioned({ periodType: "YEARLY", startDate: "2026-04-01", amount: 120000 }, [version("2026-04-01", 120000)]);

        const sameYear = planUpdate(yearly, edit(yearly, { amount: 150000 }, { effectiveMonth: "2027-02" }, "2026-11-17"), "2026-11-17", ids);
        expect(sameYear.preview.effectivePeriod).toMatchObject({
            period: { start: "2026-04-01", end: "2027-03-31" },
            resolvedToPeriodStart: true,
            later: false,
        });
        expect(sameYear.request?.change.effectiveFrom).toBe("2026-04-01");

        const nextYear = planUpdate(yearly, edit(yearly, { amount: 150000 }, { effectiveMonth: "2027-06" }, "2026-11-17"), "2026-11-17", ids);
        const effective = nextYear.preview.effectivePeriod!;
        expect(effective.period).toEqual({ start: "2027-04-01", end: "2028-03-31" });
        expect(nextYear.request?.change.effectiveFrom).toBe("2027-04-01");
        expect(nextYear.request?.supersedeVersionIds).toEqual([]);
        expect(describeBudgetEffectivePeriod(effective, "YEARLY")).toBe(
            "Jun 2027 is in the Apr 2027 – Mar 2028 budget year, so the change applies from 2027-04-01, the start of that budget year. A budget year is never split."
        );
    });

    it("resolveBudgetEffectivePeriod reports the selectable range", () => {
        const budget = { ...quarterly(), endDate: "2027-03-31" };

        expect(resolveBudgetEffectivePeriod(budget, "2026-08-10", undefined).effective).toMatchObject({
            earliestMonth: "2026-07",
            latestMonth: "2027-03",
        });
        expect(resolveBudgetEffectivePeriod(budget, "2026-08-10", "2027-04").blockedReason).toContain("after this budget ends");
    });
});

describe("B2 - versions: earlier ones are kept, later ones superseded only where they change", () => {
    it("never touches a version before the selected period", () => {
        const budget = versioned({}, [version("2026-01-01", 10000), version("2026-07-01", 11000)]);
        const plan = planUpdate(budget, edit(budget, { amount: 15000 }, { effectiveMonth: "2026-10" }), TODAY, ids);

        expect(plan.request?.supersedeVersionIds).toEqual([]);
        expect(plan.request?.insertVersions).toMatchObject([{ effectiveFrom: "2026-10-01", amount: 15000 }]);
        expect(plan.after.history?.versions.map(v => [v.effectiveFrom, v.amount])).toEqual([
            ["2026-01-01", 10000],
            ["2026-07-01", 11000],
            ["2026-10-01", 15000],
        ]);
    });

    it("later versions take only the changed field and keep their other values", () => {
        const budget = versioned({}, [
            version("2026-01-01", 10000),
            version("2026-10-01", 20000, { alertThreshold: 90 }),
        ]);

        // Amount from September: the October version takes the amount, keeps 90%.
        const amount = planUpdate(budget, edit(budget, { amount: 15000 }, { effectiveMonth: "2026-09" }), TODAY, ids);
        expect(amount.request?.supersedeVersionIds).toEqual(["v-2026-10-01-20000"]);
        expect(amount.request?.insertVersions).toMatchObject([
            { effectiveFrom: "2026-09-01", amount: 15000, alertThreshold: 80 },
            { effectiveFrom: "2026-10-01", amount: 15000, alertThreshold: 90 },
        ]);
        expect(amount.preview.warnings).toContain(
            "Values already scheduled from 2026-10-01 also take the new amount; their other values are kept. The replaced versions stay in history."
        );

        // Threshold from August: the scheduled October version keeps its own
        // amount AND its own 90% threshold (the approved B2/B3 rule).
        const threshold = planUpdate(budget, edit(budget, { alertThreshold: 85 }, { effectiveMonth: "2026-08" }), TODAY, ids);
        expect(threshold.request?.insertVersions).toMatchObject([
            { effectiveFrom: "2026-08-01", amount: 10000, alertThreshold: 85 },
        ]);
        expect(threshold.request?.supersedeVersionIds).toEqual([]);
    });

    it("a later version that already has the new value stays live", () => {
        const budget = versioned({}, [version("2026-01-01", 10000), version("2026-10-01", 15000)]);
        const plan = planUpdate(budget, edit(budget, { amount: 15000 }, { effectiveMonth: "2026-08" }), TODAY, ids);

        expect(plan.request?.supersedeVersionIds).toEqual([]);
        expect(plan.request?.insertVersions).toMatchObject([{ effectiveFrom: "2026-08-01", amount: 15000 }]);
        expect(plan.preview.warnings).toEqual([]);
    });

    it("values that already apply from the selected period are nothing to save", () => {
        const budget = versioned({}, [version("2026-01-01", 10000), version("2026-09-01", 15000)]);
        const plan = planUpdate(budget, edit(budget, { amount: 15000 }, { effectiveMonth: "2026-09" }), TODAY, ids);

        expect(plan.preview.kind).toBeNull();
        expect(plan.request).toBeNull();
        expect(plan.preview.effectiveSummary).toBe("These values already apply from the Sep 2026 period onward. Nothing to save.");
    });

    it("the stale-plan snapshot lists every live version", () => {
        const budget = versioned({}, [version("2026-01-01", 10000), version("2026-10-01", 20000)]);
        const plan = planUpdate(budget, edit(budget, { amount: 15000 }, { effectiveMonth: "2026-09" }), TODAY, ids);

        expect(plan.request?.expected?.liveVersionIds).toEqual(["v-2026-01-01-10000", "v-2026-10-01-20000"]);
        expect(plan.request?.expected?.lastSeq).toBe(2);
    });
});

describe("B2 - Custom, Correct All History, budgets not started", () => {
    it("a Custom budget is corrected, whatever month is selected, with confirmation once started", () => {
        const custom = versioned({ periodType: "CUSTOM", startDate: "2026-07-01", endDate: "2026-09-30", amount: 5000 }, [version("2026-07-01", 5000)]);
        const plan = planUpdate(custom, edit(custom, { amount: 6000 }, { effectiveMonth: "2026-09" }), TODAY, ids);

        expect(plan.preview.kind).toBe("PERIOD_CORRECTION");
        expect(plan.preview.effectivePeriod).toBeUndefined();
        expect(plan.preview.missing).toEqual(["customCorrection"]);
        expect(plan.request?.supersedeVersionIds).toEqual(["v-2026-07-01-5000"]);
        expect(plan.request?.insertVersions).toMatchObject([{ effectiveFrom: "2026-07-01", amount: 6000 }]);
    });

    it("Correct All History stays a separate, confirmed choice - never the default", () => {
        const budget = versioned({}, [version("2026-01-01", 10000), version("2026-07-01", 11000)]);
        const byDefault = planUpdate(budget, edit(budget, { amount: 15000 }, { effectiveMonth: "2026-09" }), TODAY, ids);
        expect(byDefault.preview.kind).toBe("EDIT");
        expect(byDefault.preview.requires).toEqual([]);

        const all = planUpdate(budget, edit(budget, { amount: 15000 }, { mode: "correctAll", effectiveMonth: "2026-09" }), TODAY, ids);
        expect(all.preview.kind).toBe("CORRECT_ALL");
        expect(all.preview.effectivePeriod).toBeUndefined();
        expect(all.preview.missing).toEqual(["historical"]);
        expect(all.preview.affectedCompletedPeriods.length).toBeGreaterThan(0);
        expect(all.request?.supersedeVersionIds).toEqual(["v-2026-01-01-10000", "v-2026-07-01-11000"]);
        expect(all.request?.change.effectiveFrom).toBeNull();
    });

    it("before the budget starts: its first period is corrected, a later month is an EDIT", () => {
        const future = versioned({ startDate: "2026-09-01" }, [version("2026-09-01", 10000)]);

        const first = planUpdate(future, edit(future, { amount: 9000 }), TODAY, ids);
        expect(first.preview.kind).toBe("PERIOD_CORRECTION");
        expect(first.preview.effectivePeriod).toMatchObject({ selectedMonth: "2026-09", earliestMonth: "2026-09", later: false });

        const later = planUpdate(future, edit(future, { amount: 9000 }, { effectiveMonth: "2026-11" }), TODAY, ids);
        expect(later.preview.kind).toBe("EDIT");
        expect(later.request?.change.effectiveFrom).toBe("2026-11-01");
        expect(later.request?.supersedeVersionIds).toEqual([]);
        expect(later.preview.effectiveSummary).toContain("including the first period (Sep 2026)");

        const before = planUpdate(future, edit(future, { amount: 9000 }, { effectiveMonth: "2026-08" }), TODAY, ids);
        expect(before.preview.blockedReason).toBe("Aug 2026 is before this budget starts. Choose Sep 2026 or a later month.");
    });
});

describe("B2 - end dates and successors keep the B1 rules", () => {
    it("a selected month after the (new) end is refused; extending the end allows it", () => {
        const ending = versioned({ endDate: "2026-09-30" }, [version("2026-01-01", 10000)]);

        const refused = planUpdate(ending, edit(ending, { amount: 15000 }, { effectiveMonth: "2026-10" }), TODAY, ids);
        expect(refused.request).toBeNull();
        expect(refused.preview.blockedReason).toContain("Oct 2026 is after this budget ends (coverage ends on 2026-09-30)");

        const extended = planUpdate(ending, edit(ending, { amount: 15000, endDate: "2026-12-31" }, { effectiveMonth: "2026-10" }), TODAY, ids);
        expect(extended.preview.kind).toBe("EDIT");
        expect(extended.request?.rowAfter.endDate).toBe("2026-12-31");
        expect(extended.request?.change.effectiveFrom).toBe("2026-10-01");
    });

    it("shortening into the current period stays blocked, with any selected month", () => {
        const plan = planUpdate(monthly(), edit(monthly(), { amount: 15000, endDate: "2026-06-30" }, { effectiveMonth: "2026-07" }), TODAY, ids);

        expect(plan.request).toBeNull();
        expect(plan.preview.blockedReason).toContain("after this budget ends");

        const endOnly = planUpdate(monthly(), edit(monthly(), { endDate: "2026-06-30" }, { effectiveMonth: "2026-09" }), TODAY, ids);
        expect(endOnly.preview.blockedReason).toBe(
            "A normal change cannot remove the current period or a completed one. Use Correct All History to end the budget earlier."
        );
    });

    it("a new end date is normalized to the end of its last anchored period", () => {
        const quarterly = versioned({ periodType: "QUARTERLY", amount: 30000 }, [version("2026-01-01", 30000)]);
        const plan = planUpdate(
            quarterly,
            edit(quarterly, { amount: 36000, endDate: "2026-11-15" }, { effectiveMonth: "2026-10" }, "2026-08-10"),
            "2026-08-10",
            ids
        );

        expect(plan.request?.rowAfter.endDate).toBe("2026-12-31");
        expect(plan.request?.change.effectiveFrom).toBe("2026-10-01");
    });

    it("a version scheduled after a shortened end is retired, kept in history", () => {
        const budget = versioned({}, [version("2026-01-01", 10000), version("2026-10-01", 20000)]);
        const plan = planUpdate(budget, edit(budget, { amount: 12000, endDate: "2026-09-30" }, { effectiveMonth: "2026-08" }), TODAY, ids);

        expect(plan.preview.kind).toBe("EDIT");
        expect(plan.request?.supersedeVersionIds).toContain("v-2026-10-01-20000");
        expect(plan.after.history?.versions.map(v => [v.effectiveFrom, v.amount])).toEqual([
            ["2026-01-01", 10000],
            ["2026-08-01", 12000],
        ]);
        expect(plan.preview.warnings).toContain("Versions that would start after the new end date are retired (kept in history).");
    });

    it("Correct All History with a shortened end never inserts a version past the end", () => {
        const budget = versioned({}, [version("2026-01-01", 10000), version("2026-10-01", 20000)]);
        const plan = planUpdate(
            budget,
            edit(budget, { amount: 12000, endDate: "2026-09-30" }, { mode: "correctAll", confirmHistoricalChange: true }),
            TODAY,
            ids
        );

        expect(plan.preview.kind).toBe("CORRECT_ALL");
        expect(plan.request?.insertVersions.map(v => v.effectiveFrom)).toEqual(["2026-01-01"]);
        expect(plan.request?.supersedeVersionIds).toEqual(["v-2026-01-01-10000", "v-2026-10-01-20000"]);
    });

    it("a successor starts with the next period by default; the current period needs a warned confirmation", () => {
        const next = planUpdate(monthly(), edit(monthly(), { categoryId: "cat-dining" }, { identityMode: "successor", effectiveMonth: "2026-10" }), TODAY, ids);
        expect(next.preview.kind).toBe("ENDED_FOR_SUCCESSOR");
        expect(next.preview.effectivePeriod).toBeUndefined();
        expect(next.preview.successor).toEqual({ name: "Groceries", startDate: "2026-08-01", endsOldOn: "2026-07-31" });
        expect(next.preview.requires).toEqual([]);

        const current = planUpdate(monthly(), edit(monthly(), { categoryId: "cat-dining" }, { identityMode: "successor", successorStart: "current" }), TODAY, ids);
        expect(current.preview.successor?.startDate).toBe("2026-07-01");
        expect(current.preview.missing).toEqual(["currentPeriodSuccessor"]);
        expect(current.preview.warnings[0]).toContain("The current period (Jul 2026) moves");
    });
});

describe("B2/B3 - a later scheduled version keeps its own alert threshold", () => {
    // Jan: 10,000 at 80%. Oct (scheduled): 20,000 at 90%. Dec (scheduled): 25,000 at 80%.
    const scheduled = () =>
        versioned({}, [
            version("2026-01-01", 10000),
            version("2026-10-01", 20000, { alertThreshold: 90 }),
            version("2026-12-01", 25000, { alertThreshold: 80 }),
        ]);
    const live = (plan: ReturnType<typeof planUpdate>) =>
        plan.after.history?.versions.map(v => [v.effectiveFrom, v.amount, v.alertThreshold]);

    it("a threshold change applies from the selected period only; later versions are not superseded", () => {
        const budget = scheduled();
        const plan = planUpdate(budget, edit(budget, { alertThreshold: 60 }, { effectiveMonth: "2026-09" }), TODAY, ids);

        expect(plan.preview.kind).toBe("EDIT");
        expect(plan.request?.change.effectiveFrom).toBe("2026-09-01");
        expect(plan.request?.supersedeVersionIds).toEqual([]);
        expect(plan.request?.insertVersions).toMatchObject([{ effectiveFrom: "2026-09-01", amount: 10000, alertThreshold: 60 }]);
        expect(live(plan)).toEqual([
            ["2026-01-01", 10000, 80],
            ["2026-09-01", 10000, 60],
            ["2026-10-01", 20000, 90],
            // Even a later version whose threshold equals the old one keeps it.
            ["2026-12-01", 25000, 80],
        ]);
        expect(plan.preview.warnings).toEqual([
            "Values already scheduled from 2026-10-01, 2026-12-01 keep their own alert threshold.",
        ]);
    });

    it("with an amount change too, later versions take the amount and keep their threshold", () => {
        const budget = scheduled();
        const plan = planUpdate(
            budget,
            edit(budget, { amount: 15000, alertThreshold: 70 }, { effectiveMonth: "2026-09" }),
            TODAY,
            ids
        );

        expect(plan.request?.supersedeVersionIds).toEqual(["v-2026-10-01-20000", "v-2026-12-01-25000"]);
        expect(live(plan)).toEqual([
            ["2026-01-01", 10000, 80],
            ["2026-09-01", 15000, 70],
            ["2026-10-01", 15000, 90],
            ["2026-12-01", 15000, 80],
        ]);
        expect(plan.preview.warnings).toEqual([
            "Values already scheduled from 2026-10-01, 2026-12-01 also take the new amount; their other values are kept. The replaced versions stay in history.",
            "Values already scheduled from 2026-10-01, 2026-12-01 keep their own alert threshold.",
        ]);
    });

    it("a change from an existing scheduled slot replaces only that slot's threshold", () => {
        const budget = scheduled();
        const plan = planUpdate(budget, edit(budget, { alertThreshold: 95 }, { effectiveMonth: "2026-10" }), TODAY, ids);

        expect(plan.request?.supersedeVersionIds).toEqual(["v-2026-10-01-20000"]);
        expect(live(plan)).toEqual([
            ["2026-01-01", 10000, 80],
            ["2026-10-01", 20000, 95],
            ["2026-12-01", 25000, 80],
        ]);
    });

    it("the subcategories setting still follows the B2 onward behaviour", () => {
        const budget = scheduled();
        const plan = planUpdate(
            budget,
            edit(budget, { includeChildCategories: true }, { effectiveMonth: "2026-09" }),
            TODAY,
            ids
        );

        expect(plan.after.history?.versions.map(v => [v.effectiveFrom, v.includeChildCategories, v.alertThreshold])).toEqual([
            ["2026-01-01", false, 80],
            ["2026-09-01", true, 80],
            ["2026-10-01", true, 90],
            ["2026-12-01", true, 80],
        ]);
    });

    it("Correct All History is unchanged: every version takes the threshold", () => {
        const budget = scheduled();
        const plan = planUpdate(
            budget,
            edit(budget, { alertThreshold: 60 }, { mode: "correctAll", confirmHistoricalChange: true }),
            TODAY,
            ids
        );

        expect(plan.preview.kind).toBe("CORRECT_ALL");
        expect(live(plan)).toEqual([
            ["2026-01-01", 10000, 60],
            ["2026-10-01", 20000, 60],
            ["2026-12-01", 25000, 60],
        ]);
    });
});
