import type { BudgetPeriodType } from "./Budget";

export interface CreateBudgetRequest {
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
}
