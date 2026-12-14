import type { BudgetHistoryState } from "./BudgetHistory";

export type BudgetPeriodType =
    | "MONTHLY"
    | "QUARTERLY"
    | "YEARLY"
    | "CUSTOM";

export interface Budget {
    id: string;
    name: string;
    categoryId: string | null;
    businessEntityId: string | null;
    amount: number;
    periodType: BudgetPeriodType;
    startDate: string;
    endDate: string | null;
    currencyId: string;
    alertThreshold: number;
    isActive: boolean;
    /**
     * Phase A3 (D6, migration 055): a category budget also counts its
     * subcategories' spending. Absent / false - its own category only.
     */
    includeChildCategories?: boolean;
    createdAt: string;
    updatedAt: string;
    /**
     * Phase B1: the budget's live versions and change position, loaded
     * once the history tables (migration 057) exist. Absent - the row's
     * own amount / threshold / subcategory setting apply to every period
     * (the A1-A4 behaviour).
     */
    history?: BudgetHistoryState;
}
