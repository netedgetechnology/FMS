import { describe, expect, it } from "vitest";

import type {
    Budget,
    BudgetChange,
    BudgetHistory,
    BudgetUpdateHistoryOptions,
    BudgetVersion,
    UpdateBudgetRequest,
} from "../types";

import {
    findUndoTarget,
    planCreate,
    planDriftResolution,
    planUndo,
    planUpdate,
    summarizeBudgetHistory,
} from "./budgetChangePlanner";
import { rowSnapshotOf } from "./budgetVersions";
import { version, versioned } from "./budgetVersionFixtures.testutil";

// ---------------------------------------------------------------------
// Phase B1 - change planning: which change a save becomes, where it
// applies, what it must not touch and what needs confirming.
// ---------------------------------------------------------------------

const TODAY = "2026-07-15";

let counter = 0;
const ids = () => `id-${++counter}`;

function edit(
    budget: Budget,
    changes: Partial<UpdateBudgetRequest>,
    historyOptions: BudgetUpdateHistoryOptions = {}
): UpdateBudgetRequest {
    return {
        id: budget.id,
        name: budget.name,
        categoryId: budget.categoryId,
        businessEntityId: budget.businessEntityId,
        amount: budget.amount,
        periodType: budget.periodType,
        startDate: budget.startDate,
        endDate: budget.endDate,
        currencyId: budget.currencyId,
        alertThreshold: budget.alertThreshold,
        isActive: budget.isActive,
        includeChildCategories: budget.includeChildCategories,
        ...changes,
        historyOptions,
    };
}

const monthly = () => versioned({}, [version("2026-01-01", 10000)]);

describe("B1 - default edits apply from the current anchored period", () => {
    it("a Monthly amount change adds a version from the current month only", () => {
        const plan = planUpdate(monthly(), edit(monthly(), { amount: 12000 }), TODAY, ids);

        expect(plan.preview.kind).toBe("EDIT");
        expect(plan.preview.blockedReason).toBeNull();
        expect(plan.preview.effectiveSummary).toContain("Jul 2026");
        expect(plan.preview.affectedCompletedPeriods).toEqual([]);
        expect(plan.preview.missing).toEqual([]);
        expect(plan.request?.change.effectiveFrom).toBe("2026-07-01");
        expect(plan.request?.supersedeVersionIds).toEqual([]);
        expect(plan.request?.insertVersions).toMatchObject([
            { effectiveFrom: "2026-07-01", amount: 12000, alertThreshold: 80 },
        ]);
        expect(plan.request?.expected?.liveVersionIds).toEqual(["v-2026-01-01-10000"]);
    });

    it("a second edit in the same period supersedes that period's version", () => {
        const budget = versioned({}, [version("2026-01-01", 10000), version("2026-07-01", 12000)]);
        const plan = planUpdate(budget, edit(budget, { amount: 11000 }), TODAY, ids);

        expect(plan.preview.kind).toBe("EDIT");
        expect(plan.request?.supersedeVersionIds).toEqual(["v-2026-07-01-12000"]);
        expect(plan.request?.insertVersions).toMatchObject([{ effectiveFrom: "2026-07-01", amount: 11000 }]);
    });

    it("Quarterly and Yearly edits start at the current anchored period", () => {
        const quarterly = versioned({ periodType: "QUARTERLY", amount: 30000 }, [version("2026-01-01", 30000)]);
        const q = planUpdate(quarterly, edit(quarterly, { amount: 36000 }), "2026-08-10", ids);
        expect(q.request?.change.effectiveFrom).toBe("2026-07-01");
        expect(q.preview.effectiveSummary).toContain("Jul – Sep 2026");

        const yearly = versioned({ periodType: "YEARLY", startDate: "2026-04-01", amount: 120000 }, [version("2026-04-01", 120000)]);
        const y = planUpdate(yearly, edit(yearly, { alertThreshold: 90 }), "2026-11-17", ids);
        expect(y.request?.change.effectiveFrom).toBe("2026-04-01");
        expect(y.preview.effectiveSummary).toContain("Apr 2026 – Mar 2027");
        expect(y.request?.supersedeVersionIds).toEqual(["v-2026-04-01-120000"]);
    });

    it("a budget that has not started is corrected from its first period", () => {
        const future = versioned({ startDate: "2026-09-01" }, [version("2026-09-01", 10000)]);
        const plan = planUpdate(future, edit(future, { amount: 9000 }), TODAY, ids);

        expect(plan.preview.kind).toBe("PERIOD_CORRECTION");
        expect(plan.preview.requires).toEqual([]);
        expect(plan.request?.insertVersions).toMatchObject([{ effectiveFrom: "2026-09-01", amount: 9000 }]);
    });

    it("a started Custom budget is corrected in place, with confirmation", () => {
        const custom = versioned({ periodType: "CUSTOM", startDate: "2026-07-01", endDate: "2026-07-31", amount: 5000 }, [version("2026-07-01", 5000)]);
        const plan = planUpdate(custom, edit(custom, { amount: 6000 }), TODAY, ids);

        expect(plan.preview.kind).toBe("PERIOD_CORRECTION");
        expect(plan.preview.missing).toEqual(["customCorrection"]);

        const confirmed = planUpdate(custom, edit(custom, { amount: 6000 }, { confirmCustomCorrection: true }), TODAY, ids);
        expect(confirmed.preview.missing).toEqual([]);
        expect(confirmed.request?.supersedeVersionIds).toEqual(["v-2026-07-01-5000"]);
    });

    it("an unchanged save is nothing", () => {
        const plan = planUpdate(monthly(), edit(monthly(), {}), TODAY, ids);

        expect(plan.preview.kind).toBeNull();
        expect(plan.request).toBeNull();
    });

    it("the start date is fixed", () => {
        const plan = planUpdate(monthly(), edit(monthly(), { startDate: "2026-02-01" }), TODAY, ids);

        expect(plan.preview.blockedReason).toContain("start date is fixed");
    });

    it("a budget with no history gets a baseline in the same request", () => {
        const fresh = versioned({}, []);
        const plan = planUpdate(fresh, edit(fresh, { amount: 12000 }), TODAY, ids);

        expect(plan.request?.baseline).toBeDefined();
        expect(plan.request?.expected?.liveVersionIds).toEqual([plan.request?.baseline?.versionId]);
        expect(plan.request?.insertVersions).toMatchObject([{ effectiveFrom: "2026-07-01", amount: 12000 }]);
    });
});

describe("B1 - Correct All History", () => {
    it("is required for an ended budget, never the default", () => {
        const ended = versioned({ endDate: "2026-03-31" }, [version("2026-01-01", 10000)]);

        expect(planUpdate(ended, edit(ended, { amount: 8000 }), TODAY, ids).preview.blockedReason).toContain("Correct All History");

        const plan = planUpdate(ended, edit(ended, { amount: 8000 }, { mode: "correctAll" }), TODAY, ids);
        expect(plan.preview.kind).toBe("CORRECT_ALL");
        expect(plan.preview.missing).toEqual(["historical"]);
        expect(plan.preview.affectedCompletedPeriods.map(p => p.start)).toEqual(["2026-01-01", "2026-02-01", "2026-03-01"]);
    });

    it("applies only the changed field to every version", () => {
        const budget = versioned({}, [version("2026-01-01", 10000), version("2026-07-01", 12000)]);
        const plan = planUpdate(budget, edit(budget, { alertThreshold: 60 }, { mode: "correctAll", confirmHistoricalChange: true }), TODAY, ids);

        expect(plan.preview.missing).toEqual([]);
        expect(plan.request?.supersedeVersionIds).toHaveLength(2);
        expect(plan.request?.insertVersions.map(v => [v.effectiveFrom, v.amount, v.alertThreshold])).toEqual([
            ["2026-01-01", 10000, 60],
            ["2026-07-01", 12000, 60],
        ]);
    });
});

describe("B1 - end dates", () => {
    it("normal shortening cannot remove completed periods or the current one", () => {
        const intoHistory = planUpdate(monthly(), edit(monthly(), { endDate: "2026-04-30" }), TODAY, ids);
        expect(intoHistory.preview.blockedReason).toContain("Correct All History");

        const currentOnly = planUpdate(monthly(), edit(monthly(), { endDate: "2026-07-10" }), TODAY, ids);
        expect(currentOnly.preview.kind).toBe("END_DATE");
        expect(currentOnly.request?.rowAfter.endDate).toBe("2026-07-31");
        expect(currentOnly.preview.effectiveSummary).toContain("2026-07-31");
    });

    it("a Quarterly end is normalized to its quarter end and the period is kept whole", () => {
        const quarterly = versioned({ periodType: "QUARTERLY" }, [version("2026-01-01", 30000)]);
        const plan = planUpdate(quarterly, edit(quarterly, { endDate: "2026-08-05" }), TODAY, ids);

        expect(plan.preview.blockedReason).toBeNull();
        expect(plan.request?.rowAfter.endDate).toBe("2026-09-30");
        expect(plan.preview.effectiveSummary).toContain("Jul – Sep 2026");
    });

    it("Correct All History may end earlier, retiring later versions", () => {
        const budget = versioned({}, [version("2026-01-01", 10000), version("2026-07-01", 12000)]);
        const plan = planUpdate(budget, edit(budget, { endDate: "2026-05-31" }, { mode: "correctAll", confirmHistoricalChange: true }), TODAY, ids);

        expect(plan.preview.kind).toBe("CORRECT_ALL");
        expect(plan.preview.affectedCompletedPeriods.map(p => p.start)).toEqual(["2026-06-01"]);
        expect(plan.request?.supersedeVersionIds).toEqual(["v-2026-07-01-12000"]);
    });

    it("lengthening an ended budget into completed periods needs Correct All History", () => {
        const ended = versioned({ endDate: "2026-03-31" }, [version("2026-01-01", 10000)]);

        expect(planUpdate(ended, edit(ended, { endDate: null }), TODAY, ids).preview.blockedReason).toContain("Correct All History");
        // Ended in June: extending only adds the current period.
        const recent = versioned({ endDate: "2026-06-30" }, [version("2026-01-01", 10000)]);
        expect(planUpdate(recent, edit(recent, { endDate: "2026-12-31" }), TODAY, ids).preview.kind).toBe("END_DATE");
    });
});

describe("B1 - renames, status and identity", () => {
    it("a rename is logged with a light confirmation", () => {
        const plan = planUpdate(monthly(), edit(monthly(), { name: "Food" }), TODAY, ids);

        expect(plan.preview.kind).toBe("RENAME");
        expect(plan.preview.missing).toEqual(["rename"]);
    });

    it("deactivating keeps the A2 behaviour and needs no confirmation", () => {
        const plan = planUpdate(monthly(), edit(monthly(), { isActive: false }), TODAY, ids);

        expect(plan.preview.kind).toBe("STATUS");
        expect(plan.preview.requires).toEqual([]);
        expect(plan.preview.affectedCompletedPeriods).toEqual([]);
    });

    it("an identity change waits for an explicit choice", () => {
        const plan = planUpdate(monthly(), edit(monthly(), { categoryId: "cat-dining" }), TODAY, ids);

        expect(plan.preview.needsIdentityChoice).toBe(true);
        expect(plan.preview.successorAvailable).toBe(true);
        expect(plan.request).toBeNull();
    });

    it("correcting the identity changes every period, with a strong confirmation", () => {
        const plan = planUpdate(monthly(), edit(monthly(), { currencyId: "USD" }, { identityMode: "correct" }), TODAY, ids);

        expect(plan.preview.kind).toBe("IDENTITY_CORRECTION");
        expect(plan.preview.missing).toEqual(["historical"]);
        expect(plan.preview.affectedCompletedPeriods).toHaveLength(6);
        expect(plan.preview.warnings.join(" ")).toContain("No exchange conversion");
    });

    it("a period type correction must fit every version", () => {
        const budget = versioned({}, [version("2026-01-01", 10000), version("2026-06-01", 11000)]);
        const plan = planUpdate(budget, edit(budget, { periodType: "QUARTERLY" }, { identityMode: "correct", confirmHistoricalChange: true }), TODAY, ids);

        expect(plan.preview.blockedReason).toContain("2026-06-01");
    });
});

describe("B1 - successor budgets", () => {
    it("by default the successor starts with the next period", () => {
        const plan = planUpdate(monthly(), edit(monthly(), { categoryId: "cat-dining", name: "Dining", amount: 8000 }, { identityMode: "successor" }), TODAY, ids);

        expect(plan.preview.kind).toBe("ENDED_FOR_SUCCESSOR");
        expect(plan.preview.missing).toEqual([]);
        expect(plan.request?.rowAfter.endDate).toBe("2026-07-31");
        expect(plan.request?.rowAfter.categoryId).toBe("cat-food");
        expect(plan.request?.successor?.row).toMatchObject({ startDate: "2026-08-01", categoryId: "cat-dining", name: "Dining" });
        expect(plan.request?.successor?.version).toMatchObject({ effectiveFrom: "2026-08-01", amount: 8000 });
        expect(plan.preview.affectedCompletedPeriods).toEqual([]);
    });

    it("starting from the current period is an explicit, warned alternative", () => {
        const budget = versioned({}, [version("2026-01-01", 10000), version("2026-07-01", 12000)]);
        const plan = planUpdate(budget, edit(budget, { categoryId: "cat-dining" }, { identityMode: "successor", successorStart: "current" }), TODAY, ids);

        expect(plan.preview.missing).toEqual(["currentPeriodSuccessor"]);
        expect(plan.preview.warnings[0]).toContain("Jul 2026");
        expect(plan.request?.rowAfter.endDate).toBe("2026-06-30");
        expect(plan.request?.supersedeVersionIds).toEqual(["v-2026-07-01-12000"]);
    });

    it("a Custom budget cannot hand over to a successor", () => {
        const custom = versioned({ periodType: "CUSTOM", startDate: "2026-07-01", endDate: "2026-07-31" }, [version("2026-07-01", 5000)]);

        expect(planUpdate(custom, edit(custom, { categoryId: "cat-dining" }, { identityMode: "successor" }), TODAY, ids).preview.blockedReason).toContain("custom");
    });
});

// --- undo ---

function change(id: string, seq: number, kind: BudgetChange["kind"], extra: Partial<BudgetChange> = {}): BudgetChange {
    return {
        id,
        budgetId: "b",
        seq,
        kind,
        effectiveFrom: null,
        undoesChangeId: null,
        relatedBudgetId: null,
        before: null,
        after: null,
        reason: null,
        createdAt: `2026-07-${String(seq).padStart(2, "0")}`,
        ...extra,
    };
}

function withHistory(versions: BudgetVersion[], overrides: Partial<Budget> = {}): Budget {
    return versioned(overrides, versions.filter(v => !v.supersededAt));
}

describe("B1 - Undo Last Change", () => {
    const base = version("2026-01-01", 10000, { id: "v0", createdByChangeId: "m0" });

    it("reverses the latest edit by a new compensating change", () => {
        const v1 = version("2026-07-01", 12000, { id: "v1", createdByChangeId: "e1" });
        const history: BudgetHistory = { changes: [change("m0", 1, "MIGRATED"), change("e1", 2, "EDIT")], versions: [base, v1] };
        const plan = planUndo(withHistory(history.versions), history, TODAY, {}, ids);

        expect(plan.target?.id).toBe("e1");
        expect(plan.preview.kind).toBe("UNDO");
        expect(plan.preview.missing).toEqual([]);
        expect(plan.request?.change).toMatchObject({ kind: "UNDO", undoesChangeId: "e1" });
        expect(plan.request?.supersedeVersionIds).toEqual(["v1"]);
        expect(plan.request?.insertVersions).toEqual([]);
        expect(plan.after.amount).toBe(10000);
    });

    it("walks back through repeated edits, restoring copies - nothing is deleted", () => {
        const v1 = version("2026-07-01", 12000, { id: "v1", createdByChangeId: "e1", supersededByChangeId: "e2", supersededAt: "x" });
        const v2 = version("2026-07-01", 11000, { id: "v2", createdByChangeId: "e2" });
        const history: BudgetHistory = {
            changes: [change("m0", 1, "MIGRATED"), change("e1", 2, "EDIT"), change("e2", 3, "EDIT")],
            versions: [base, v1, v2],
        };

        const first = planUndo(withHistory(history.versions), history, TODAY, {}, ids);
        expect(first.target?.id).toBe("e2");
        expect(first.request?.supersedeVersionIds).toEqual(["v2"]);
        expect(first.request?.insertVersions).toMatchObject([{ effectiveFrom: "2026-07-01", amount: 12000 }]);

        // After that undo: v2 superseded by u1, a copy of v1 live.
        const copy = version("2026-07-01", 12000, { id: "v1-copy", createdByChangeId: "u1" });
        const after: BudgetHistory = {
            changes: [...history.changes, change("u1", 4, "UNDO", { undoesChangeId: "e2" })],
            versions: [base, v1, { ...v2, supersededByChangeId: "u1", supersededAt: "y" }, copy],
        };

        const second = planUndo(withHistory(after.versions), after, TODAY, {}, ids);
        expect(second.target?.id).toBe("e1");
        expect(second.request?.supersedeVersionIds).toEqual(["v1-copy"]);
        expect(second.request?.insertVersions).toEqual([]);

        // Nothing left to undo after that.
        const done: BudgetHistory = {
            changes: [...after.changes, change("u2", 5, "UNDO", { undoesChangeId: "e1" })],
            versions: [base, v1, { ...v2, supersededAt: "y" }, { ...copy, supersededByChangeId: "u2", supersededAt: "z" }],
        };
        expect(findUndoTarget(done)).toBeNull();
        expect(planUndo(withHistory(done.versions), done, TODAY, {}, ids).preview.blockedReason).toContain("no change to undo");
    });

    it("refuses when the slot was changed again since", () => {
        const v1 = version("2026-07-01", 12000, { id: "v1", createdByChangeId: "e1", supersededByChangeId: "x1", supersededAt: "x" });
        const other = version("2026-07-01", 13000, { id: "v9", createdByChangeId: "x1" });
        const history: BudgetHistory = {
            changes: [change("m0", 1, "MIGRATED"), change("e1", 2, "EDIT"), change("x1", 3, "DRIFT_DISCARDED")],
            versions: [base, v1, other],
        };

        expect(planUndo(withHistory(history.versions), history, TODAY, {}, ids).preview.blockedReason).toContain("changed again");
    });

    it("needs a strong confirmation when completed periods change", () => {
        const corrected = version("2026-01-01", 9000, { id: "vc", createdByChangeId: "ca" });
        const history: BudgetHistory = {
            changes: [change("m0", 1, "MIGRATED"), change("ca", 2, "CORRECT_ALL")],
            versions: [{ ...base, supersededByChangeId: "ca", supersededAt: "x" }, corrected],
        };
        const plan = planUndo(withHistory(history.versions), history, TODAY, {}, ids);

        expect(plan.preview.missing).toEqual(["historical"]);
        expect(plan.preview.affectedCompletedPeriods).toHaveLength(6);
        expect(plan.request?.insertVersions).toMatchObject([{ effectiveFrom: "2026-01-01", amount: 10000 }]);
    });

    it("restores the fixed fields a change altered", () => {
        const budget = withHistory([base], { name: "Food" });
        const before = { ...rowSnapshotOf(budget), name: "Groceries" };
        const after = rowSnapshotOf(budget);
        const history: BudgetHistory = {
            changes: [change("m0", 1, "MIGRATED"), change("r1", 2, "RENAME", { before, after })],
            versions: [base],
        };
        const plan = planUndo(budget, history, TODAY, {}, ids);

        expect(plan.request?.rowAfter.name).toBe("Groceries");
        expect(plan.preview.requires).toEqual([]);
    });

    it("cannot undo ending a budget while its successor exists", () => {
        const history: BudgetHistory = {
            changes: [change("m0", 1, "MIGRATED"), change("s1", 2, "ENDED_FOR_SUCCESSOR", { relatedBudgetId: "succ" })],
            versions: [base],
        };

        expect(planUndo(withHistory([base]), history, TODAY, { liveBudgetIds: new Set(["succ"]) }, ids).preview.blockedReason).toContain("successor");
    });

    it("summarizes the history newest first, marking undone changes", () => {
        const v1 = version("2026-07-01", 12000, { id: "v1", createdByChangeId: "e1", supersededByChangeId: "u1", supersededAt: "x" });
        const summary = summarizeBudgetHistory({
            changes: [change("m0", 1, "MIGRATED"), change("e1", 2, "EDIT"), change("u1", 3, "UNDO", { undoesChangeId: "e1" })],
            versions: [base, v1],
        });

        expect(summary.map(s => [s.change.id, s.undone])).toEqual([["u1", false], ["e1", true], ["m0", false]]);
        expect(summary[1].versionChanges).toEqual([
            { effectiveFrom: "2026-07-01", before: null, after: { amount: 12000, alertThreshold: 80, includeChildCategories: false } },
        ]);
        expect(summary[0].versionChanges[0]).toMatchObject({ before: { amount: 12000 }, after: null });
    });
});

describe("B1 - drift resolution is always an explicit choice", () => {
    const drifted = () => versioned({ amount: 15000 }, [version("2026-01-01", 10000)]);

    it("blocks ordinary edits until resolved", () => {
        expect(planUpdate(drifted(), edit(drifted(), { name: "x" }), TODAY, ids).preview.blockedReason).toContain("outside its version history");
    });

    it("apply from the current period keeps earlier periods", () => {
        const plan = planDriftResolution(drifted(), "applyFromCurrent", TODAY, {}, ids);

        expect(plan.preview.kind).toBe("DRIFT_APPLIED");
        expect(plan.preview.affectedCompletedPeriods).toEqual([]);
        expect(plan.request?.insertVersions).toMatchObject([{ effectiveFrom: "2026-07-01", amount: 15000 }]);
        expect(plan.request?.supersedeVersionIds).toEqual([]);
    });

    it("correct all history applies the outside value everywhere, confirmed", () => {
        const plan = planDriftResolution(drifted(), "correctAll", TODAY, {}, ids);

        expect(plan.preview.kind).toBe("DRIFT_CORRECTED");
        expect(plan.preview.missing).toEqual(["historical"]);
        expect(plan.request?.insertVersions).toMatchObject([{ effectiveFrom: "2026-01-01", amount: 15000 }]);
    });

    it("discard restores the recorded state and writes no version", () => {
        const renamed = { ...drifted(), name: "Changed elsewhere" };
        const plan = planDriftResolution(renamed, "discard", TODAY, {}, ids);

        expect(plan.preview.kind).toBe("DRIFT_DISCARDED");
        expect(plan.request?.rowAfter.name).toBe("Groceries");
        expect(plan.request?.insertVersions).toEqual([]);
        expect(plan.request?.supersedeVersionIds).toEqual([]);
    });

    it("an ended budget has no current period to apply from", () => {
        const ended = versioned({ amount: 15000, endDate: "2026-03-31" }, [version("2026-01-01", 10000)]);

        expect(planDriftResolution(ended, "applyFromCurrent", TODAY, {}, ids).preview.blockedReason).toContain("ended");
    });

    it("needs drift to resolve", () => {
        expect(planDriftResolution(monthly(), "discard", TODAY, {}, ids).preview.blockedReason).toContain("no change");
    });
});

describe("B1 - create", () => {
    it("writes the first version from the start month and normalizes a recurring end", () => {
        const request = planCreate(
            { name: " Fuel ", categoryId: "", amount: 3000, periodType: "QUARTERLY", startDate: "2026-02-10", endDate: "2026-12-15", currencyId: "INR" },
            "new",
            ids
        );

        expect(request.create).toBe(true);
        expect(request.rowAfter).toMatchObject({ name: "Fuel", categoryId: null, endDate: "2027-01-31" });
        expect(request.insertVersions).toMatchObject([{ effectiveFrom: "2026-02-01", amount: 3000, alertThreshold: 80, includeChildCategories: false }]);
    });
});
