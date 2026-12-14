import type { Budget } from "../types";

import type {
    BudgetSpendingLine,
    BudgetSpendingSummary,
} from "./budgetSpending";

// ---------------------------------------------------------------------
// Phase 3 - Budget-vs-Actual view logic
//
// Pure transforms that turn a Phase 2 BudgetSpendingSummary into the
// shape the Budgets screen renders. NONE of this recalculates spending,
// remaining, or percentages - every number here is read straight off
// the engine's `lines` / totals. It only adds display labels, status
// wording, ordering and text filtering.
// ---------------------------------------------------------------------

export type BudgetStatusKey =
    | "no-spending"
    | "on-track"
    | "approaching"
    | "over";

export interface BudgetStatusDescriptor {
    key: BudgetStatusKey;
    label: string;
}

// Reads the engine's own verdict (overBudget / thresholdState) and picks
// a label. "No spending" and "On track" are both the engine's "ok"
// state - split here only so the screen can show the two sub-cases the
// UI spec asks for; they carry the same (calm) visual weight.
export function describeBudgetStatus(
    line: Pick<
        BudgetSpendingLine,
        "thresholdState" | "overBudget" | "actualAmount"
    >
): BudgetStatusDescriptor {
    if (
        line.overBudget ||
        line.thresholdState === "over"
    ) {
        return { key: "over", label: "Over budget" };
    }

    if (line.thresholdState === "approaching") {
        return {
            key: "approaching",
            label: "Approaching limit",
        };
    }

    if (line.actualAmount === 0) {
        return {
            key: "no-spending",
            label: "No spending",
        };
    }

    return { key: "on-track", label: "On track" };
}

export interface BudgetReportRow {
    budgetId: string;
    budgetName: string;
    /** Category name, or the overall-budget label for a null category. */
    categoryLabel: string;
    /** True when this is a null-category ("overall") budget. */
    isOverallBudget: boolean;
    budgetAmount: number;
    actualAmount: number;
    /** NOT clamped - may be negative. Straight from the engine line. */
    remainingAmount: number;
    /** NOT clamped - may exceed 100. Straight from the engine line. */
    percentageUsed: number;
    overBudget: boolean;
    status: BudgetStatusDescriptor;
    /**
     * Active / Inactive (Phase A2). Inactive rows are shown for reference
     * and are excluded from every total.
     */
    isActive: boolean;
    /** Phase A3 (D4) - the whole periods the line measures. */
    periodType: string;
    periodStart: string;
    periodEnd: string | null;
    periodCount: number;
    /** Phase A3 (D6) - the line also counts the category's subcategories. */
    includeChildCategories: boolean;
    /** Phase A3 (D5) - the budget's business entity id (null: Personal Finance). */
    businessEntityId: string | null;
    /**
     * The entity's display name: PERSONAL_FINANCE_LABEL for no entity,
     * UNKNOWN_ENTITY_LABEL for one that no longer resolves. null when the
     * caller passed no entity names (e.g. the Dashboard card).
     */
    businessEntityLabel: string | null;
}

export const OVERALL_BUDGET_LABEL = "All categories";
export const UNKNOWN_CATEGORY_LABEL = "Unknown category";
/** A budget with no business entity - the same wording as the Budget form. */
export const PERSONAL_FINANCE_LABEL = "Personal Finance";
/** An entity id that no longer resolves (deleted / hidden entity). */
export const UNKNOWN_ENTITY_LABEL = "Unknown entity";
/** Appended to a category label when the budget includes subcategories. */
export const INCLUDES_SUBCATEGORIES_LABEL = "incl. subcategories";

/**
 * The label for a budget's business entity (Phase A3, D5): its name,
 * "Personal Finance" for none, or "Unknown entity" when the id no
 * longer resolves.
 */
export function resolveBudgetEntityLabel(
    businessEntityId: string | null | undefined,
    businessEntityNameById: ReadonlyMap<string, string>
): string {
    if (!businessEntityId) {
        return PERSONAL_FINANCE_LABEL;
    }

    return (
        businessEntityNameById.get(businessEntityId) ??
        UNKNOWN_ENTITY_LABEL
    );
}

// The label to show for a budget's category. `null` returns undefined so
// the caller can render its own overall-budget wording; a categoryId
// that no longer resolves (deleted / hidden category) is shown as
// "Unknown category" rather than being mistaken for an overall budget.
export function resolveBudgetCategoryLabel(
    categoryId: string | null,
    categoryNameById: ReadonlyMap<string, string>
): string | undefined {
    if (categoryId === null) {
        return undefined;
    }

    return (
        categoryNameById.get(categoryId) ??
        UNKNOWN_CATEGORY_LABEL
    );
}

// One display row per engine line, in the engine's order. A category
// budget whose category can't be resolved (e.g. a deleted category -
// handled properly in a later phase) is labelled "Unknown category"
// rather than being conflated with an overall budget.
//
// Phase A2: only the summary's active `lines` by default - the Dashboard
// relies on that. `includeInactive` appends the `inactiveLines` after
// them for the Budgets page.
export function buildBudgetReportRows(
    summary: BudgetSpendingSummary,
    categoryNameById: ReadonlyMap<string, string>,
    options: {
        includeInactive?: boolean;
        /** entity id -> name; enables `businessEntityLabel` (Phase A3). */
        businessEntityNameById?: ReadonlyMap<string, string>;
    } = {}
): BudgetReportRow[] {
    const lines = options.includeInactive
        ? [...summary.lines, ...(summary.inactiveLines ?? [])]
        : summary.lines;

    return lines.map(line => {
        const isOverallBudget = line.categoryId === null;

        const categoryLabel = isOverallBudget
            ? OVERALL_BUDGET_LABEL
            : categoryNameById.get(line.categoryId as string) ??
              UNKNOWN_CATEGORY_LABEL;

        return {
            budgetId: line.budgetId,
            budgetName: line.budgetName,
            categoryLabel,
            isOverallBudget,
            budgetAmount: line.budgetAmount,
            actualAmount: line.actualAmount,
            remainingAmount: line.remainingAmount,
            percentageUsed: line.percentageUsed,
            overBudget: line.overBudget,
            status: describeBudgetStatus(line),
            isActive: line.isActive !== false,
            periodType: line.periodType,
            periodStart: line.periodStart,
            periodEnd: line.periodEnd,
            periodCount: line.periodCount,
            includeChildCategories: Boolean(
                line.includeChildCategories
            ),
            businessEntityId: line.businessEntityId ?? null,
            businessEntityLabel: options.businessEntityNameById
                ? resolveBudgetEntityLabel(
                      line.businessEntityId,
                      options.businessEntityNameById
                  )
                : null,
        };
    });
}

// ---------------------------------------------------------------------
// Phase A2 - Active / Inactive status filter
// ---------------------------------------------------------------------

export type BudgetStatusFilter = "all" | "active" | "inactive";

/**
 * "all" by default, so deactivating a budget never hides it - the row
 * stays, marked Inactive.
 */
export const DEFAULT_BUDGET_STATUS_FILTER: BudgetStatusFilter = "all";

export const BUDGET_STATUS_FILTER_LABELS: Record<
    BudgetStatusFilter,
    string
> = {
    all: "All",
    active: "Active",
    inactive: "Inactive",
};

export function budgetActiveStatusLabel(isActive: boolean): string {
    return isActive ? "Active" : "Inactive";
}

export function filterBudgetReportRowsByStatus(
    rows: readonly BudgetReportRow[],
    filter: BudgetStatusFilter
): BudgetReportRow[] {
    switch (filter) {
        case "all":
            return [...rows];
        case "active":
            return rows.filter(row => row.isActive);
        case "inactive":
            return rows.filter(row => !row.isActive);
    }
}

// Text filter over the rendered rows (budget name + category label +
// entity label when present). Mirrors the existing Budgets page search
// behaviour.
export function filterBudgetReportRows(
    rows: readonly BudgetReportRow[],
    query: string
): BudgetReportRow[] {
    const normalized = query.trim().toLowerCase();

    if (!normalized) {
        return [...rows];
    }

    return rows.filter(row =>
        `${row.budgetName} ${row.categoryLabel} ${row.businessEntityLabel ?? ""}`
            .toLowerCase()
            .includes(normalized)
    );
}

// A percent string to 1 decimal place, or "—" when there is no budget
// to measure against (avoids a misleading "0%").
export function formatPercentUsed(
    percentageUsed: number,
    budgetAmount: number
): string {
    if (
        budgetAmount <= 0 ||
        !Number.isFinite(percentageUsed)
    ) {
        return "—";
    }

    return `${percentageUsed.toFixed(1)}%`;
}

export interface CurrencyScopeOption {
    id: string;
    code: string;
    isDefault: boolean;
}

// The distinct currencies to render a Budget-vs-Actual section for: one
// per currency that has an applicable budget this month (default
// currency first, then alphabetical by code). When nothing applies,
// falls back to the single default currency so a spending-only view
// still has a scope to report in. Never merges currencies.
//
// `appDefaultCurrencyCode` (optional) is the app's actual configured
// default currency - see useDisplaySettings' defaultCurrency, sourced
// from app_settings (general.default_currency), which is what every
// other module already treats as "the" default. It is preferred over
// each currency's own `isDefault` column whenever provided: that
// column lives on the currencies table and can drift out of sync with
// the real app-wide setting (a real production case - is_default was
// left set on USD from initial seeding while general.default_currency
// had since been changed to INR), which is exactly what made the
// zero-budget fallback pick "$" while every other page correctly
// showed "₹". Omitting it (existing callers) preserves the previous,
// isDefault-only behavior exactly.
export function resolveBudgetCurrencyScopes(
    applicableBudgets: readonly Pick<Budget, "currencyId">[],
    currencies: readonly CurrencyScopeOption[],
    appDefaultCurrencyCode?: string
): string[] {
    const byId = new Map(
        currencies.map(currency => [currency.id, currency])
    );

    const isAppDefault = (
        currency: CurrencyScopeOption | undefined
    ): boolean =>
        appDefaultCurrencyCode
            ? currency?.code === appDefaultCurrencyCode
            : Boolean(currency?.isDefault);

    const distinct = Array.from(
        new Set(
            applicableBudgets.map(
                budget => budget.currencyId
            )
        )
    );

    if (distinct.length === 0) {
        const fallback =
            currencies.find(currency =>
                isAppDefault(currency)
            ) ??
            currencies.find(
                currency => currency.isDefault
            ) ??
            currencies[0];

        return fallback ? [fallback.id] : [];
    }

    return distinct.sort((a, b) => {
        const left = byId.get(a);
        const right = byId.get(b);

        const leftIsDefault = isAppDefault(left);
        const rightIsDefault = isAppDefault(right);

        if (leftIsDefault && !rightIsDefault) {
            return -1;
        }

        if (rightIsDefault && !leftIsDefault) {
            return 1;
        }

        return (left?.code ?? a).localeCompare(
            right?.code ?? b
        );
    });
}

// ---------------------------------------------------------------------
// Phase A3 (D4) - period caption
// ---------------------------------------------------------------------

const PERIOD_TYPE_LABELS: Record<string, string> = {
    MONTHLY: "Monthly",
    QUARTERLY: "Quarterly",
    YEARLY: "Yearly",
    CUSTOM: "Custom",
};

const PERIOD_UNIT_LABELS: Record<string, [string, string]> = {
    QUARTERLY: ["quarter", "quarters"],
    YEARLY: ["year", "years"],
};

/** YYYY-MM-DD -> local-midnight Date (no UTC shift). */
function localDate(value: string): Date {
    const [year, month, day] = value
        .slice(0, 10)
        .split("-")
        .map(Number);

    return new Date(year, month - 1, day);
}

/**
 * The caption under a non-Monthly row: its period type and the exact
 * dates its budget and actual cover, e.g. "Quarterly · 01/10/2026 -
 * 31/12/2026". A Quarterly / Yearly period is never split, so in a Month
 * view this shows the whole period the figures belong to. Monthly rows
 * get none - their period is the view's own months. `formatDate` is the
 * app's date formatter (useDateFormatter).
 */
export function describeBudgetRowPeriod(
    row: Pick<
        BudgetReportRow,
        "periodType" | "periodStart" | "periodEnd" | "periodCount"
    >,
    formatDate: (value: Date) => string
): string | null {
    const type = (row.periodType ?? "").toUpperCase();

    if (type === "MONTHLY") {
        return null;
    }

    const label = PERIOD_TYPE_LABELS[type] ?? row.periodType;
    const start = formatDate(localDate(row.periodStart));
    const end = row.periodEnd
        ? formatDate(localDate(row.periodEnd))
        : "open-ended";

    const units = PERIOD_UNIT_LABELS[type];
    const count =
        units && row.periodCount > 1
            ? ` (${row.periodCount} ${units[1]})`
            : "";

    return `${label} · ${start} – ${end}${count}`;
}
