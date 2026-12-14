import { describe, expect, it } from "vitest";

import type { Budget } from "../types";

import { version, versioned } from "./budgetVersionFixtures.testutil";

import {
    budgetPeriodStatus,
    budgetSegments,
    completedPeriodChanges,
    currentBudgetValues,
    detectBudgetDrift,
    effectiveValuesAt,
    formatBudgetPeriodRange,
    isBudgetPeriodBoundary,
    normalizeBudgetEndDate,
    rowSnapshotOf,
    summarizeBudgetPeriods,
} from "./budgetVersions";

// ---------------------------------------------------------------------
// Phase B1 - effective-dated versions: segments, periods, drift.
// ---------------------------------------------------------------------

describe("B1 - version segments", () => {
    it("a budget without history is one segment: itself", () => {
        const budget = versioned({}, []);
        const plain = { ...budget, history: undefined };

        expect(budgetSegments(plain)).toEqual([plain]);
        expect(budgetSegments(budget)).toEqual([budget]);
    });

    it("splits the budget at each live version, never at a superseded one", () => {
        const budget = versioned({}, [
            version("2026-01-01", 10000),
            version("2026-04-01", 99999, { supersededAt: "x", supersededByChangeId: "c2" }),
            version("2026-07-01", 12000),
        ]);

        const segments = budgetSegments(budget);

        expect(segments.map(s => [s.startDate, s.endDate, s.amount])).toEqual([
            ["2026-01-01", "2026-06-30", 10000],
            ["2026-07-01", null, 12000],
        ]);
        expect(segments.every(s => s.history === undefined)).toBe(true);
    });

    it("keeps the budget's own start date and end on the outer segments", () => {
        const budget = versioned(
            { startDate: "2026-01-19", endDate: "2026-12-31" },
            [version("2026-01-01", 1), version("2026-10-01", 2)]
        );

        expect(budgetSegments(budget).map(s => [s.startDate, s.endDate])).toEqual([
            ["2026-01-19", "2026-09-30"],
            ["2026-10-01", "2026-12-31"],
        ]);
    });

    it("ignores versions after the budget ends, and a Custom budget has one", () => {
        const ended = versioned({ endDate: "2026-06-30" }, [
            version("2026-01-01", 1),
            version("2026-08-01", 2),
        ]);
        expect(budgetSegments(ended)).toHaveLength(1);

        const custom = versioned(
            { periodType: "CUSTOM", startDate: "2026-10-01", endDate: "2026-10-31" },
            [version("2026-10-01", 50000)]
        );
        expect(budgetSegments(custom).map(s => s.amount)).toEqual([50000]);
    });

    it("effectiveValuesAt reads the version in force on a date", () => {
        const budget = versioned({}, [
            version("2026-01-01", 10000),
            version("2026-07-01", 12000, { alertThreshold: 90, includeChildCategories: true }),
        ]);

        expect(effectiveValuesAt(budget, "2026-06-30")).toEqual({
            amount: 10000,
            alertThreshold: 80,
            includeChildCategories: false,
        });
        expect(effectiveValuesAt(budget, "2026-07-01")).toEqual({
            amount: 12000,
            alertThreshold: 90,
            includeChildCategories: true,
        });
    });
});

describe("B1 - periods and today", () => {
    it("finds the current anchored period for each period type", () => {
        const monthly = versioned({}, []);
        expect(budgetPeriodStatus(monthly, "2026-07-15").current).toEqual({
            start: "2026-07-01",
            end: "2026-07-31",
        });

        const quarterly = versioned({ periodType: "QUARTERLY", startDate: "2026-02-10" }, []);
        expect(budgetPeriodStatus(quarterly, "2026-08-10").current).toEqual({
            start: "2026-08-01",
            end: "2026-10-31",
        });

        const yearly = versioned({ periodType: "YEARLY", startDate: "2026-04-01" }, []);
        expect(budgetPeriodStatus(yearly, "2026-11-17").current).toEqual({
            start: "2026-04-01",
            end: "2027-03-31",
        });
        expect(budgetPeriodStatus(yearly, "2026-03-31").status).toBe("notStarted");

        const custom = versioned(
            { periodType: "CUSTOM", startDate: "2026-10-01", endDate: "2026-10-31" },
            []
        );
        expect(budgetPeriodStatus(custom, "2026-11-01").status).toBe("ended");
        expect(budgetPeriodStatus(custom, "2026-10-31").status).toBe("inProgress");
    });

    it("normalizes an end date to the end of the last whole anchored period", () => {
        expect(normalizeBudgetEndDate({ startDate: "2026-01-01", periodType: "QUARTERLY" } as Budget, "2026-08-15")).toBe("2026-09-30");
        expect(normalizeBudgetEndDate({ startDate: "2026-04-01", periodType: "YEARLY" } as Budget, "2026-05-01")).toBe("2027-03-31");
        expect(normalizeBudgetEndDate({ startDate: "2026-01-01", periodType: "MONTHLY" } as Budget, "2026-02-03")).toBe("2026-02-28");
        expect(normalizeBudgetEndDate({ startDate: "2026-10-01", periodType: "CUSTOM" } as Budget, "2026-10-20")).toBe("2026-10-20");
    });

    it("knows the period boundaries a version may start on", () => {
        const quarterly = { startDate: "2026-02-01", periodType: "QUARTERLY" } as Budget;

        expect(isBudgetPeriodBoundary(quarterly, "2026-05-01")).toBe(true);
        expect(isBudgetPeriodBoundary(quarterly, "2026-06-01")).toBe(false);
        expect(isBudgetPeriodBoundary(quarterly, "2026-01-01")).toBe(false);
        expect(isBudgetPeriodBoundary({ startDate: "2026-10-01", periodType: "CUSTOM" } as Budget, "2026-11-01")).toBe(false);
    });

    it("currentBudgetValues follows today through the budget's life", () => {
        const budget = versioned({ endDate: "2026-12-31" }, [
            version("2026-01-01", 10000),
            version("2026-07-01", 12000),
        ]);

        expect(currentBudgetValues(budget, "2026-03-15").amount).toBe(10000);
        expect(currentBudgetValues(budget, "2026-07-15").amount).toBe(12000);
        expect(currentBudgetValues(budget, "2027-02-01").amount).toBe(12000);
        expect(currentBudgetValues(budget, "2025-12-01").amount).toBe(10000);
    });
});

describe("B1 - completed-period changes", () => {
    const before = versioned({}, [version("2026-01-01", 10000)]);

    it("a change from the current period leaves every completed period untouched", () => {
        const after = versioned({}, [version("2026-01-01", 10000), version("2026-07-01", 12000)]);

        expect(completedPeriodChanges(before, after, "2026-07-15")).toEqual([]);
    });

    it("lists each completed period whose figures change", () => {
        const after = versioned({}, [
            version("2026-01-01", 10000),
            version("2026-03-01", 11000),
            version("2026-05-01", 10000),
        ]);

        expect(completedPeriodChanges(before, after, "2026-07-15")).toEqual([
            { start: "2026-03-01", end: "2026-03-31" },
            { start: "2026-04-01", end: "2026-04-30" },
        ]);
    });

    it("counts removed and added completed periods, and identity changes, but never status or name", () => {
        const shortened = versioned({ endDate: "2026-04-30" }, [version("2026-01-01", 10000)]);
        expect(completedPeriodChanges(before, shortened, "2026-07-15").map(p => p.start)).toEqual([
            "2026-05-01",
            "2026-06-01",
        ]);

        const recategorized = versioned({ categoryId: "cat-dining" }, [version("2026-01-01", 10000)]);
        expect(completedPeriodChanges(before, recategorized, "2026-07-15")).toHaveLength(6);

        const inactive = versioned({ isActive: false, name: "Other" }, [version("2026-01-01", 10000)]);
        expect(completedPeriodChanges(before, inactive, "2026-07-15")).toEqual([]);
    });
});

describe("B1 - drift (a change made outside version history)", () => {
    it("is detected when the copy columns differ from the latest version", () => {
        const budget = versioned({ amount: 15000 }, [version("2026-01-01", 10000)]);
        const drift = detectBudgetDrift(budget);

        expect(drift?.versionFields).toEqual(["amount"]);
        expect(drift?.externalValues.amount).toBe(15000);
        expect(drift?.recordedValues.amount).toBe(10000);
    });

    it("is detected when the row differs from the latest change's snapshot", () => {
        const budget = versioned({}, [version("2026-01-01", 10000)]);
        const renamed: Budget = { ...budget, name: "Renamed elsewhere", isActive: false };
        const drift = detectBudgetDrift(renamed);

        expect(drift?.rowFields).toEqual(["name", "isActive"]);
        expect(drift?.versionFields).toEqual([]);
    });

    it("is never reported without history, or when everything matches", () => {
        expect(detectBudgetDrift(versioned({}, []))).toBeNull();
        expect(detectBudgetDrift({ ...versioned({}, []), history: undefined })).toBeNull();
        expect(detectBudgetDrift(versioned({}, [version("2026-01-01", 10000)]))).toBeNull();
    });

    it("treats empty strings, 0/1 and booleans alike", () => {
        const budget = versioned({}, [version("2026-01-01", 10000)]);
        const snapshot = { ...rowSnapshotOf(budget), businessEntityId: "" as unknown as null, isActive: 1 as unknown as boolean };

        expect(
            detectBudgetDrift({
                ...budget,
                history: { ...budget.history!, latestSnapshot: snapshot },
            })
        ).toBeNull();
    });
});

describe("B1 - period labels", () => {
    it("labels months, quarters, years and exact days", () => {
        expect(formatBudgetPeriodRange({ start: "2026-03-01", end: "2026-03-31" })).toBe("Mar 2026");
        expect(formatBudgetPeriodRange({ start: "2026-07-01", end: "2026-09-30" })).toBe("Jul – Sep 2026");
        expect(formatBudgetPeriodRange({ start: "2026-04-01", end: "2027-03-31" })).toBe("Apr 2026 – Mar 2027");
        expect(formatBudgetPeriodRange({ start: "2026-10-01", end: "2026-10-20" })).toBe("1 Oct 2026 – 20 Oct 2026");
        expect(
            summarizeBudgetPeriods(
                Array.from({ length: 8 }, (_, i) => ({
                    start: `2025-${String(i + 1).padStart(2, "0")}-01`,
                    end: `2025-${String(i + 1).padStart(2, "0")}-28`,
                })),
                2
            )
        ).toContain("and 6 more");
    });
});
