import type { FinancialPlan } from "../types";

import {
    PERSONAL_ORDER_SECTION,
    applySavedPlanOrder,
    businessOrderSection,
} from "./planDisplayOrder";

// ---------------------------------------------------------------------
// Financial Plans - Personal / Business overview (pure, no I/O).
//
// Ownership comes ONLY from finance_type + business_entity_id. A plan
// without a finance type is Unclassified / Needs Review and is never
// counted in a Personal, Business or overall total - it is reported
// separately. Applying a filter only selects what is shown; it never
// changes or reclassifies a plan.
//
// Target amounts are grouped by currency and NEVER summed across
// currencies or converted.
// ---------------------------------------------------------------------

export type PlanOwnershipKind = "PERSONAL" | "BUSINESS" | "UNCLASSIFIED";

export type PlanOwnershipScope = "ALL" | "PERSONAL" | "BUSINESS";

/** "ALL" or one Business Entity id (only meaningful with scope BUSINESS). */
export type PlanEntityFilter = string;

export const ALL_BUSINESS_ENTITIES: PlanEntityFilter = "ALL";

export interface PlanOwnershipFilter {
    scope: PlanOwnershipScope;
    entityId: PlanEntityFilter;
}

/** The page always opens on All Plans. */
export const DEFAULT_PLAN_OWNERSHIP_FILTER: PlanOwnershipFilter = {
    scope: "ALL",
    entityId: ALL_BUSINESS_ENTITIES,
};

export const PLAN_OWNERSHIP_SCOPES: readonly {
    value: PlanOwnershipScope;
    label: string;
}[] = [
    { value: "ALL", label: "All Plans" },
    { value: "PERSONAL", label: "Personal" },
    { value: "BUSINESS", label: "Business" },
];

type OwnedPlan = Pick<
    FinancialPlan,
    | "id"
    | "status"
    | "currencyId"
    | "targetAmount"
    | "financeType"
    | "businessEntityId"
>;

export function planOwnershipKind(
    plan: Pick<FinancialPlan, "financeType" | "businessEntityId">
): PlanOwnershipKind {
    if (plan.financeType === "PERSONAL") {
        return "PERSONAL";
    }
    // A Business plan without an entity can't be attributed to anyone
    // (the database CHECK prevents it) - it needs review, never a guess.
    if (plan.financeType === "BUSINESS" && plan.businessEntityId) {
        return "BUSINESS";
    }
    return "UNCLASSIFIED";
}

export interface PlanEntityRef {
    id: string;
    name: string;
    isActive: boolean;
}

export interface PlanCurrencyRef {
    id: string;
    code: string;
}

export interface CurrencyTargetTotal {
    currencyId: string;
    /** Currency code for display; the id when the currency is unknown. */
    code: string;
    amount: number;
    /** Plans contributing a target in this currency. */
    planCount: number;
}

export interface PlanGroupSummary {
    total: number;
    active: number;
    needsAttention: number;
    completed: number;
    archived: number;
    /** One line per currency - never added together. */
    targetsByCurrency: CurrencyTargetTotal[];
    /** Plans with no target amount (not part of any currency total). */
    plansWithoutTarget: number;
}

export interface PlanOwnershipSummaryContext {
    /** Non-archived plans that need attention (incomplete / integrity). */
    attentionPlanIds: ReadonlySet<string>;
    currencies: readonly PlanCurrencyRef[];
    /** Settings > General default currency code - listed first. */
    defaultCurrencyCode?: string | null;
}

function round2(value: number): number {
    return Math.round((value + Number.EPSILON) * 100) / 100;
}

/**
 * Counts and per-currency target totals for a group of plans. Status
 * semantics are the page's existing ones: Total counts every
 * (non-deleted) plan including archived, Needs Attention excludes
 * archived plans, and the target total covers every plan in the group.
 */
export function summarizePlanGroup(
    plans: readonly OwnedPlan[],
    context: PlanOwnershipSummaryContext
): PlanGroupSummary {
    const byCurrency = new Map<string, { amount: number; planCount: number }>();
    let active = 0;
    let completed = 0;
    let archived = 0;
    let needsAttention = 0;
    let plansWithoutTarget = 0;

    for (const plan of plans) {
        if (plan.status === "ACTIVE") active += 1;
        if (plan.status === "COMPLETED") completed += 1;
        if (plan.status === "ARCHIVED") archived += 1;
        if (
            plan.status !== "ARCHIVED" &&
            context.attentionPlanIds.has(plan.id)
        ) {
            needsAttention += 1;
        }

        const target = plan.targetAmount;
        if (target === null || target === undefined || !Number.isFinite(Number(target))) {
            plansWithoutTarget += 1;
            continue;
        }
        const entry = byCurrency.get(plan.currencyId) ?? { amount: 0, planCount: 0 };
        entry.amount += Number(target);
        entry.planCount += 1;
        byCurrency.set(plan.currencyId, entry);
    }

    const codeById = new Map(context.currencies.map(currency => [currency.id, currency.code]));
    const defaultCode = context.defaultCurrencyCode ?? null;

    const targetsByCurrency = [...byCurrency.entries()]
        .map(([currencyId, entry]) => ({
            currencyId,
            code: codeById.get(currencyId) ?? currencyId,
            amount: round2(entry.amount),
            planCount: entry.planCount,
        }))
        .sort((a, b) => {
            const aDefault = defaultCode !== null && (a.code === defaultCode || a.currencyId === defaultCode);
            const bDefault = defaultCode !== null && (b.code === defaultCode || b.currencyId === defaultCode);
            if (aDefault !== bDefault) return aDefault ? -1 : 1;
            return a.code.localeCompare(b.code);
        });

    return {
        total: plans.length,
        active,
        needsAttention,
        completed,
        archived,
        targetsByCurrency,
        plansWithoutTarget,
    };
}

export interface PlanGroup<TPlan> {
    plans: TPlan[];
    summary: PlanGroupSummary;
}

export interface BusinessEntityPlanGroup<TPlan> extends PlanGroup<TPlan> {
    entityId: string;
    name: string;
    /** The entity is deactivated (its plans are still shown). */
    inactive: boolean;
    /** The entity no longer exists (soft-deleted) - shown, never dropped. */
    missing: boolean;
}

export interface PlanOwnershipView<TPlan> {
    filter: PlanOwnershipFilter;
    /** All Plans only: Personal + Business combined (never Unclassified). */
    overall: PlanGroupSummary | null;
    /** Unclassified plans in the database, whatever the filter. */
    unclassifiedCount: number;
    personal: PlanGroup<TPlan> | null;
    business: {
        /** Business-wide summary - null when one entity is selected. */
        summary: PlanGroupSummary | null;
        entities: BusinessEntityPlanGroup<TPlan>[];
    } | null;
    unclassified: PlanGroup<TPlan> | null;
}

/**
 * Splits plans by authoritative ownership and summarizes what the filter
 * shows:
 *  - All Plans: overall (Personal + Business), Personal, Business entity
 *    groups and Unclassified;
 *  - Personal: Personal only;
 *  - Business: Business summary + every entity group;
 *  - one entity: only that entity's group (shown even with no plans).
 * Entity groups are ordered by name; entity names come from `entities`
 * (loaded dynamically - nothing hardcoded).
 */
export function buildPlanOwnershipView<TPlan extends OwnedPlan>(
    plans: readonly TPlan[],
    filter: PlanOwnershipFilter,
    entities: readonly PlanEntityRef[],
    context: PlanOwnershipSummaryContext,
    /** Saved manual order per order section (display only). */
    savedOrder?: ReadonlyMap<string, readonly string[]>
): PlanOwnershipView<TPlan> {
    let personal: TPlan[] = [];
    const business: TPlan[] = [];
    const unclassified: TPlan[] = [];

    for (const plan of plans) {
        const kind = planOwnershipKind(plan);
        if (kind === "PERSONAL") personal.push(plan);
        else if (kind === "BUSINESS") business.push(plan);
        else unclassified.push(plan);
    }

    // Manual display order: Personal as one section, each Business
    // Entity as its own. Unclassified keeps the default order.
    personal = applySavedPlanOrder(personal, savedOrder?.get(PERSONAL_ORDER_SECTION));

    const entityById = new Map(entities.map(entity => [entity.id, entity]));

    const byEntity = new Map<string, TPlan[]>();
    for (const plan of business) {
        const id = plan.businessEntityId as string;
        const list = byEntity.get(id) ?? [];
        list.push(plan);
        byEntity.set(id, list);
    }

    const selectedEntity =
        filter.scope === "BUSINESS" && filter.entityId !== ALL_BUSINESS_ENTITIES
            ? filter.entityId
            : null;

    if (selectedEntity !== null && !byEntity.has(selectedEntity)) {
        byEntity.set(selectedEntity, []);
    }

    const entityGroups: BusinessEntityPlanGroup<TPlan>[] = [...byEntity.entries()]
        .filter(([entityId]) => selectedEntity === null || entityId === selectedEntity)
        .map(([entityId, entityPlans]) => {
            const entity = entityById.get(entityId);
            return {
                entityId,
                name: entity?.name ?? "Unknown business entity",
                inactive: entity ? !entity.isActive : false,
                missing: !entity,
                plans: applySavedPlanOrder(entityPlans, savedOrder?.get(businessOrderSection(entityId))),
                summary: summarizePlanGroup(entityPlans, context),
            };
        })
        .sort((a, b) => a.name.localeCompare(b.name) || a.entityId.localeCompare(b.entityId));

    const showAll = filter.scope === "ALL";
    const showPersonal = showAll || filter.scope === "PERSONAL";
    const showBusiness = showAll || filter.scope === "BUSINESS";

    return {
        filter,
        overall: showAll ? summarizePlanGroup([...personal, ...business], context) : null,
        unclassifiedCount: unclassified.length,
        personal: showPersonal ? { plans: personal, summary: summarizePlanGroup(personal, context) } : null,
        business: showBusiness
            ? {
                  summary: selectedEntity === null ? summarizePlanGroup(business, context) : null,
                  entities: entityGroups,
              }
            : null,
        unclassified: showAll ? { plans: unclassified, summary: summarizePlanGroup(unclassified, context) } : null,
    };
}

/**
 * The Business Entity filter's choices: every active entity plus any
 * entity a plan still references (inactive / deleted), by name.
 */
export function planEntityFilterOptions(
    plans: readonly Pick<FinancialPlan, "financeType" | "businessEntityId">[],
    entities: readonly PlanEntityRef[]
): { id: string; label: string }[] {
    const referenced = new Set(
        plans
            .filter(plan => planOwnershipKind(plan) === "BUSINESS")
            .map(plan => plan.businessEntityId as string)
    );
    const byId = new Map(entities.map(entity => [entity.id, entity]));
    const ids = new Set<string>([
        ...entities.filter(entity => entity.isActive).map(entity => entity.id),
        ...referenced,
    ]);

    return [...ids]
        .map(id => {
            const entity = byId.get(id);
            return {
                id,
                label: !entity
                    ? "Unknown business entity"
                    : entity.isActive
                      ? entity.name
                      : `${entity.name} (inactive)`,
            };
        })
        .sort((a, b) => a.label.localeCompare(b.label));
}

/** Read-out of a plan's ownership, e.g. "Business — <entity name>". */
export function describePlanOwnership(
    plan: Pick<FinancialPlan, "financeType" | "businessEntityId">,
    entityNameById: ReadonlyMap<string, string>
): string {
    const kind = planOwnershipKind(plan);
    if (kind === "PERSONAL") return "Personal";
    if (kind === "BUSINESS") {
        return `Business — ${entityNameById.get(plan.businessEntityId as string) ?? "Unknown business entity"}`;
    }
    return "Unclassified — needs review";
}
