import type { BudgetPeriodType } from "./Budget";

export interface UpdateBudgetRequest {
    id: string;
    name: string;
    categoryId?: string | null;
    businessEntityId?: string | null;
    amount: number;
    periodType: BudgetPeriodType;
    startDate: string;
    endDate?: string | null;
    currencyId: string;
    alertThreshold?: number;
    isActive?: boolean;
    /** Phase A3 (D6). Ignored (stored false) for an overall budget. */
    includeChildCategories?: boolean;
    /**
     * Phase B1 choices, used only once budget history (migration 057) is
     * available. See services/budgetChangePlanner.ts.
     */
    historyOptions?: BudgetUpdateHistoryOptions;
}

export interface BudgetUpdateHistoryOptions {
    /**
     * "default" - versioned values change from the start of the current
     * anchored period; completed periods are never touched.
     * "correctAll" - Correct All History: changed values apply to every
     * period (needs confirmHistoricalChange).
     */
    mode?: "default" | "correctAll";
    /**
     * Phase B2: the month (YYYY-MM) a default edit of the versioned values
     * applies from. It resolves to the start of the anchored period that
     * contains it; it must be the current period or a later one within the
     * budget's coverage. Omitted - the current period (B1 behaviour).
     * Ignored for Correct All History, identity changes and Custom budgets.
     */
    effectiveMonth?: string;
    /**
     * When a category / entity / currency / period type changes:
     * "correct" - correct the budget's identity across all history;
     * "successor" - end this budget and create a new one.
     */
    identityMode?: "correct" | "successor";
    /** Successor budget start: the next period (default) or the current one. */
    successorStart?: "next" | "current";
    /** Explicit confirmation that completed periods will change. */
    confirmHistoricalChange?: boolean;
    /** Light confirmation of a rename. */
    confirmRename?: boolean;
    /** Confirmation of a Custom budget correction after its period started. */
    confirmCustomCorrection?: boolean;
    /** Acknowledges the current-period successor warning. */
    confirmCurrentPeriodSuccessor?: boolean;
    /** "today" - injectable for tests; defaults to the local date. */
    today?: string;
}
