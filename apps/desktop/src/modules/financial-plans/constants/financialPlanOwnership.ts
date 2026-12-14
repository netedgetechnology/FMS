import type { PlanFinanceType } from "../types/FinancialPlan";

// ---------------------------------------------------------------------
// Financial Plans - Personal / Business ownership (migration 058).
//
// finance_type + business_entity_id are the AUTHORITATIVE ownership of a
// plan. A plan with no finance_type is Unclassified / Needs Review - it is
// never counted as Personal or Business anywhere.
// ---------------------------------------------------------------------

export const PLAN_FINANCE_TYPES = [
    "PERSONAL",
    "BUSINESS",
] as const satisfies readonly PlanFinanceType[];

export const PLAN_FINANCE_TYPE_LABELS: Record<PlanFinanceType, string> = {
    PERSONAL: "Personal",
    BUSINESS: "Business",
};

export const PLAN_FINANCE_TYPE_DESCRIPTIONS: Record<PlanFinanceType, string> = {
    PERSONAL: "Your own or your household's plan.",
    BUSINESS: "A plan owned by one of your Business Entities.",
};

export const UNCLASSIFIED_PLAN_LABEL = "Unclassified";

export function isPlanFinanceType(value: unknown): value is PlanFinanceType {
    return value === "PERSONAL" || value === "BUSINESS";
}

/**
 * Shown when the database does not have the ownership columns yet
 * (migration 058 not applied). Reads still work - every plan is then
 * Unclassified - but ownership cannot be saved.
 */
export const PLAN_OWNERSHIP_SCHEMA_MISSING_MESSAGE =
    "Personal / Business classification needs a database update (migration 058) that has not been applied yet. The plan was not saved.";
