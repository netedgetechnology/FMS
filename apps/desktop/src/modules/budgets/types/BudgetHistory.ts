// ---------------------------------------------------------------------
// Phase B1 - budget versioning and effective-dated history.
//
// A budget's amount, alert threshold and include-subcategories setting
// are VERSIONED: each live version applies from its `effectiveFrom`
// (always the first day of a period of the budget's recurrence) until
// the next live version starts. Everything else on the budget - name,
// category, business entity, currency, period type, start / end date and
// active state - is fixed for the whole budget (its "row").
//
// Nothing is ever edited in place: a change adds a `budget_changes` row
// and only marks the versions it replaces as superseded. See
// core/database/migrations/057_budget_history.ts for the tables and
// services/budgetVersions.ts for the rules.
// ---------------------------------------------------------------------

export type BudgetChangeKind =
    | "MIGRATED"
    | "CREATE"
    | "EDIT"
    | "PERIOD_CORRECTION"
    | "CORRECT_ALL"
    | "END_DATE"
    | "IDENTITY_CORRECTION"
    | "RENAME"
    | "STATUS"
    | "ENDED_FOR_SUCCESSOR"
    | "UNDO"
    | "DRIFT_APPLIED"
    | "DRIFT_CORRECTED"
    | "DRIFT_DISCARDED";

/** One effective-dated set of a budget's versioned values. */
export interface BudgetVersion {
    id: string;
    budgetId: string;
    /** YYYY-MM-01 - the first day of the period it applies from. */
    effectiveFrom: string;
    amount: number;
    alertThreshold: number;
    includeChildCategories: boolean;
    createdByChangeId: string;
    supersededByChangeId: string | null;
    supersededAt: string | null;
}

/** The versioned values alone. */
export type BudgetVersionValues = Pick<
    BudgetVersion,
    "amount" | "alertThreshold" | "includeChildCategories"
>;

/**
 * The budget's fixed ("row") fields, as recorded with every change.
 * The drift check compares the live row with the latest change's
 * snapshot, so a change made outside version history is detected.
 */
export interface BudgetRowSnapshot {
    name: string;
    categoryId: string | null;
    businessEntityId: string | null;
    currencyId: string;
    periodType: string;
    startDate: string;
    endDate: string | null;
    isActive: boolean;
}

export interface BudgetChange {
    id: string;
    budgetId: string;
    seq: number;
    kind: BudgetChangeKind;
    effectiveFrom: string | null;
    undoesChangeId: string | null;
    relatedBudgetId: string | null;
    before: BudgetRowSnapshot | null;
    after: BudgetRowSnapshot | null;
    reason: string | null;
    createdAt: string;
}

/**
 * What the app loads with each budget once the history tables exist.
 * Absent on a budget (or everywhere, before migration 057) - the
 * budget's own row is its only version, exactly the A1-A4 behaviour.
 */
export interface BudgetHistoryState {
    /** Live versions, ordered by effectiveFrom. Empty - no history yet. */
    versions: BudgetVersion[];
    /** Highest change seq; 0 when the budget has no change rows. */
    lastSeq: number;
    /** The latest change's row snapshot, null when there is none. */
    latestSnapshot: BudgetRowSnapshot | null;
}

/** Every change and every version (live and superseded) of a budget. */
export interface BudgetHistory {
    changes: BudgetChange[];
    versions: BudgetVersion[];
}
