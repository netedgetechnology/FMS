export type FinancialPlanStatus =
    | "ACTIVE"
    | "COMPLETED"
    | "ARCHIVED";

/**
 * Strategy archetype - how a plan's actual position is derived and
 * projected (Phase 2). Distinct from the category/subcategory taxonomy
 * (which describes the "life area").
 */
export type PlanType =
    | "ACCUMULATION"
    | "DEBT_PAYOFF"
    | "EXPENSE_PLAN"
    | "CASHFLOW_TARGET"
    | "PORTFOLIO_GROWTH";

/**
 * The calendar cadence a plan is measured / reported at. Not the plan's
 * horizon (that is start_date / end_date). `ONE_TIME` requires an
 * end_date.
 */
export type PlanPeriodType =
    | "MONTHLY"
    | "QUARTERLY"
    | "YEARLY"
    | "ONE_TIME";

/**
 * Who owns a plan - the AUTHORITATIVE source of plan ownership everywhere
 * (Financial Plans page, Dashboard commitments). `null` on a plan means
 * Unclassified / Needs Review: a legacy plan whose ownership was never
 * assigned. Never inferred from accounts, categories, goals,
 * transactions or the plan name.
 */
export type PlanFinanceType =
    | "PERSONAL"
    | "BUSINESS";

export interface FinancialPlan {
    id: string;
    name: string;
    planType: PlanType;
    planCategory: string;
    planSubcategory: string;
    periodType: PlanPeriodType;
    startDate: string;
    endDate: string | null;
    currencyId: string;
    /**
     * User-controlled target. Cumulative for ACCUMULATION / DEBT_PAYOFF /
     * EXPENSE_PLAN / PORTFOLIO_GROWTH; per-period net surplus for
     * CASHFLOW_TARGET. Never derived and never synced from a linked Goal:
     * the plan form may PREFILL it from the linked Goal's targetAmount
     * when the user selects a goal (any plan type - see
     * components/planGoalTargetPrefill.ts), but whatever the field shows
     * is saved as the plan's own value, and a saved plan is never updated
     * when its goal changes later. (endDate is prefilled the same way from
     * the Goal's targetDate.)
     */
    targetAmount: number | null;
    /**
     * Optional 1:1 link to a Goal (Plan -> Goal only). The linked Goal
     * must use the same currency. No Goal figure is stored on the plan
     * (only this id; see targetAmount for the form-level prefill).
     */
    goalId: string | null;
    /** PERSONAL | BUSINESS, or null = Unclassified / Needs Review. */
    financeType: PlanFinanceType | null;
    /** The owning Business Entity - set only when financeType is BUSINESS. */
    businessEntityId: string | null;
    notes: string | null;
    status: FinancialPlanStatus;
    createdAt: string;
    updatedAt: string;
}
