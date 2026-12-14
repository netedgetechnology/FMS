import type { Budget, BudgetVersion } from "../types";

import { rowSnapshotOf } from "./budgetVersions";

// Phase B1 test fixtures: a budget with effective-dated versions. Shared
// by the *.phaseB1.test.ts files (a test file must not import another).

export function version(
    effectiveFrom: string,
    amount: number,
    overrides: Partial<BudgetVersion> = {}
): BudgetVersion {
    return {
        id: `v-${effectiveFrom}-${amount}`,
        budgetId: "b",
        effectiveFrom,
        amount,
        alertThreshold: 80,
        includeChildCategories: false,
        createdByChangeId: `c-${effectiveFrom}`,
        supersededByChangeId: null,
        supersededAt: null,
        ...overrides,
    };
}

export function versioned(
    overrides: Partial<Budget>,
    versions: BudgetVersion[]
): Budget {
    const budget: Budget = {
        id: "b",
        name: "Groceries",
        categoryId: "cat-food",
        businessEntityId: null,
        amount: 10000,
        periodType: "MONTHLY",
        startDate: "2026-01-01",
        endDate: null,
        currencyId: "INR",
        alertThreshold: 80,
        isActive: true,
        includeChildCategories: false,
        createdAt: "",
        updatedAt: "",
        ...overrides,
    };

    const live = versions.filter(v => !v.supersededAt);
    const latest = live[live.length - 1];

    return {
        ...budget,
        amount: overrides.amount ?? latest?.amount ?? budget.amount,
        alertThreshold: overrides.alertThreshold ?? latest?.alertThreshold ?? budget.alertThreshold,
        includeChildCategories:
            overrides.includeChildCategories ?? latest?.includeChildCategories ?? false,
        history: {
            versions,
            lastSeq: versions.length,
            latestSnapshot: rowSnapshotOf(budget),
        },
    };
}
