import type { FinancialPlan } from "../types";

// ---------------------------------------------------------------------
// Financial Plans - manual display order (pure, no I/O).
//
// A plan's order is display-only and lives per ORDER SECTION:
//   PERSONAL            - every Personal plan
//   BUSINESS:<entityId> - every Business plan of ONE Business Entity
// Unclassified plans have no section and are never manually ordered.
//
// Each section's order is stored as the COMPLETE list of its plan ids
// (app_settings, one row per section), never a partial / visible-only
// list. Reading tolerates stale data: ids that no longer belong to the
// section are ignored, and plans missing from the saved list keep their
// default relative order after the saved ones. Ordering never touches
// finance_type / business_entity_id or any other plan field.
// ---------------------------------------------------------------------

export const PLAN_ORDER_SETTING_PREFIX = "financial_plans.display_order.";

export type PlanOrderSection = string;

export const PERSONAL_ORDER_SECTION: PlanOrderSection = "PERSONAL";

export function businessOrderSection(entityId: string): PlanOrderSection {
    return `BUSINESS:${entityId}`;
}

/** The plan's order section, or null for an Unclassified plan. */
export function planOrderSection(
    plan: Pick<FinancialPlan, "financeType" | "businessEntityId">
): PlanOrderSection | null {
    if (plan.financeType === "PERSONAL") return PERSONAL_ORDER_SECTION;
    if (plan.financeType === "BUSINESS" && plan.businessEntityId) {
        return businessOrderSection(plan.businessEntityId);
    }
    return null;
}

export function planOrderSettingKey(section: PlanOrderSection): string {
    if (section === PERSONAL_ORDER_SECTION) return `${PLAN_ORDER_SETTING_PREFIX}personal`;
    if (section.startsWith("BUSINESS:")) {
        return `${PLAN_ORDER_SETTING_PREFIX}business.${section.slice("BUSINESS:".length)}`;
    }
    throw new Error(`Unknown plan order section: ${section}`);
}

export function sectionFromSettingKey(key: string): PlanOrderSection | null {
    if (!key.startsWith(PLAN_ORDER_SETTING_PREFIX)) return null;
    const rest = key.slice(PLAN_ORDER_SETTING_PREFIX.length);
    if (rest === "personal") return PERSONAL_ORDER_SECTION;
    if (rest.startsWith("business.") && rest.length > "business.".length) {
        return businessOrderSection(rest.slice("business.".length));
    }
    return null;
}

/** A stored value -> list of ids. Corrupt / unexpected values read as "no saved order". */
export function parseSavedPlanOrder(value: string | null | undefined): string[] {
    if (!value) return [];
    try {
        const parsed: unknown = JSON.parse(value);
        if (!Array.isArray(parsed)) return [];
        const seen = new Set<string>();
        const ids: string[] = [];
        for (const id of parsed) {
            if (typeof id === "string" && id && !seen.has(id)) {
                seen.add(id);
                ids.push(id);
            }
        }
        return ids;
    } catch {
        return [];
    }
}

/**
 * Plans in their saved order: saved ids first (only those present), then
 * every plan without a saved position in its incoming (default) order.
 * Never drops or duplicates a plan.
 */
export function applySavedPlanOrder<TPlan extends { id: string }>(
    plans: readonly TPlan[],
    savedIds: readonly string[] | undefined
): TPlan[] {
    if (!savedIds || savedIds.length === 0) return [...plans];
    const byId = new Map(plans.map(plan => [plan.id, plan]));
    const ordered: TPlan[] = [];
    const placed = new Set<string>();
    for (const id of savedIds) {
        const plan = byId.get(id);
        if (plan && !placed.has(id)) {
            ordered.push(plan);
            placed.add(id);
        }
    }
    for (const plan of plans) {
        if (!placed.has(plan.id)) ordered.push(plan);
    }
    return ordered;
}

/** The ids with the plan at `fromIndex` moved to `toIndex` (both clamped). */
export function movePlanId(ids: readonly string[], fromIndex: number, toIndex: number): string[] {
    const next = [...ids];
    if (fromIndex < 0 || fromIndex >= next.length) return next;
    const target = Math.max(0, Math.min(next.length - 1, toIndex));
    const [moved] = next.splice(fromIndex, 1);
    next.splice(target, 0, moved);
    return next;
}

/**
 * Validates a complete section order before it is saved: exactly the
 * section's current plans, each once. Returns an error message or null.
 * This is what stops a plan being "moved" into another entity or into
 * Personal: a list containing a plan of another section is refused.
 */
export function validateSectionOrder(
    section: PlanOrderSection,
    orderedIds: readonly string[],
    plans: readonly Pick<FinancialPlan, "id" | "financeType" | "businessEntityId">[]
): string | null {
    if (section !== PERSONAL_ORDER_SECTION && !section.startsWith("BUSINESS:")) {
        return "Unclassified plans can't be reordered. Assign their ownership first.";
    }
    const members = plans.filter(plan => planOrderSection(plan) === section).map(plan => plan.id);
    const memberSet = new Set(members);
    const seen = new Set<string>();
    for (const id of orderedIds) {
        if (seen.has(id)) return "The new order lists a plan twice. Nothing was saved.";
        seen.add(id);
        if (!memberSet.has(id)) {
            return "A plan can only be reordered within its own section. Nothing was saved.";
        }
    }
    if (seen.size !== memberSet.size) {
        return "The plan list changed while reordering. Refresh and try again. Nothing was saved.";
    }
    return null;
}
