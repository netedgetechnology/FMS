import type {
    FinancialPlanStatus,
    PlanFinanceType,
    PlanPeriodType,
    PlanType,
} from "./FinancialPlan";

export interface UpdateFinancialPlanRequest {
    id: string;
    name: string;
    planType: PlanType;
    planCategory: string;
    planSubcategory: string;
    periodType: PlanPeriodType;
    startDate: string;
    endDate?: string | null;
    currencyId: string;
    targetAmount?: number | null;
    goalId?: string | null;
    /**
     * PERSONAL | BUSINESS. Required for a new plan. On update an empty
     * value is accepted only while the stored plan is still Unclassified
     * (it then stays Unclassified - never reverted once assigned).
     */
    financeType?: PlanFinanceType | "" | null;
    /** Required (an active entity) when financeType is BUSINESS. */
    businessEntityId?: string | null;
    notes?: string | null;
    status: FinancialPlanStatus;
}
