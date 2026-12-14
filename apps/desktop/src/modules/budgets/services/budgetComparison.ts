import {
    addMonths,
    formatQuarterLabel,
    MONTH_LABELS,
    startOfMonth,
    startOfQuarter,
} from "@/core/formatting";

import type { Budget } from "../types";

import { currencyFractionDigits, toMinorUnits, fromMinorUnits } from "./budgetMoney";
import {
    monthRangeBounds,
    normalizeMonthRange,
    selectBudgetsForMonthRange,
    yearMonthRange,
    type BudgetMonthRange,
} from "./budgetPeriod";
import {
    describeBudgetStatus,
    OVERALL_BUDGET_LABEL,
    resolveBudgetCurrencyScopes,
    resolveBudgetEntityLabel,
    UNKNOWN_CATEGORY_LABEL,
    type BudgetStatusKey,
    type CurrencyScopeOption,
} from "./budgetReportView";
import {
    calculateMonthRangeBudgetSpending,
    type BudgetSpendingLine,
    type BudgetSpendingSummary,
    type CalculateBudgetSpendingInput,
} from "./budgetSpending";

// ---------------------------------------------------------------------
// Phase B4 - Historical comparisons
//
// Two spans of whole calendar months - the "current" one and the one it
// is compared with - each measured by the shared engine's Range view
// (calculateMonthRangeBudgetSpending). Nothing here measures spending or
// prices a period, so every rule is the engine's own:
//
//  - Each budget line covers its whole periods that overlap the span: a
//    MONTHLY budget's months, its anchored QUARTERLY / YEARLY periods
//    (never split, shown whole), a CUSTOM budget's own dates (A3, D4).
//  - Each period is priced, and judged against its alert threshold, by
//    the budget version in force for it (B1). Today's amount or
//    threshold is never applied to an earlier period, a B2 selected-month
//    change only affects periods from that month, and Correct All History
//    and Undo change a comparison exactly as they change the engine's
//    lines.
//  - Transaction inclusion (pending, refunds, transfers, card payments,
//    EMI principal), category / subcategory, entity and currency scope
//    and currency precision are the engine's.
//  - Totals are the engine's distinct totals: an expense covered by two
//    budgets (a parent that includes subcategories next to a
//    subcategory's own budget) counts once. Category and entity group
//    figures are the same totals over that group's budgets alone, so a
//    group never double-counts either. Overall (all-category) budgets are
//    budget rows only, as they are outside every category total.
//  - Inactive budgets are rows marked inactive, never in a total or a
//    group; deleted budgets are never loaded.
//
// Variances are worked out in the currency's minor units, so they are
// exact at its precision.
// ---------------------------------------------------------------------

export type BudgetComparisonMode =
    | "month-vs-previous"
    | "month-vs-last-year"
    | "quarter-vs-previous"
    | "year-vs-previous"
    | "custom";

export const BUDGET_COMPARISON_MODE_LABELS: Record<BudgetComparisonMode, string> = {
    "month-vs-previous": "Month vs previous month",
    "month-vs-last-year": "Month vs same month last year",
    "quarter-vs-previous": "Quarter vs previous quarter",
    "year-vs-previous": "Year vs previous year",
    custom: "Custom ranges",
};

export interface BudgetComparisonSpan {
    range: BudgetMonthRange;
    /** Inclusive YYYY-MM-DD bounds of the span's months. */
    start: string;
    end: string;
    /** "Nov 2026", "Q4 2026", "2026", "Mar – May 2026". */
    label: string;
}

export interface BudgetComparisonSpans {
    current: BudgetComparisonSpan;
    previous: BudgetComparisonSpan;
}

function monthLabel(date: Date): string {
    return `${MONTH_LABELS[date.getMonth()].slice(0, 3)} ${date.getFullYear()}`;
}

function rangeLabel(range: BudgetMonthRange): string {
    const { start, end } = normalizeMonthRange(range.start, range.end);

    if (start.getTime() === end.getTime()) {
        return monthLabel(start);
    }

    return start.getFullYear() === end.getFullYear()
        ? `${MONTH_LABELS[start.getMonth()].slice(0, 3)} – ${monthLabel(end)}`
        : `${monthLabel(start)} – ${monthLabel(end)}`;
}

function span(range: BudgetMonthRange, label?: string): BudgetComparisonSpan {
    const normalized = normalizeMonthRange(range.start, range.end);

    return {
        range: normalized,
        ...monthRangeBounds(normalized),
        label: label ?? rangeLabel(normalized),
    };
}

function months(start: Date, count: number): BudgetMonthRange {
    return { start, end: addMonths(start, count - 1) };
}

/**
 * The two spans a comparison measures. Month spans are calendar months;
 * quarters are calendar quarters (Jan – Mar, ...) and years calendar
 * years - the same spans as the Budgets page's own Month / Range / Year
 * views. A budget's anchored quarters / years are still measured whole
 * inside them (the engine never splits a period).
 *
 * `custom` takes both ranges as given (each any span of whole months).
 */
export function resolveBudgetComparisonSpans(
    mode: BudgetComparisonMode,
    anchor: Date,
    custom?: { current: BudgetMonthRange; previous: BudgetMonthRange }
): BudgetComparisonSpans {
    const month = startOfMonth(anchor);

    switch (mode) {
        case "month-vs-previous":
            return {
                current: span(months(month, 1)),
                previous: span(months(addMonths(month, -1), 1)),
            };
        case "month-vs-last-year":
            return {
                current: span(months(month, 1)),
                previous: span(months(addMonths(month, -12), 1)),
            };
        case "quarter-vs-previous": {
            const quarter = startOfQuarter(month);
            const before = addMonths(quarter, -3);

            return {
                current: span(months(quarter, 3), `${formatQuarterLabel(quarter)} (${rangeLabel(months(quarter, 3))})`),
                previous: span(months(before, 3), `${formatQuarterLabel(before)} (${rangeLabel(months(before, 3))})`),
            };
        }
        case "year-vs-previous":
            return {
                current: span(yearMonthRange(month.getFullYear()), String(month.getFullYear())),
                previous: span(yearMonthRange(month.getFullYear() - 1), String(month.getFullYear() - 1)),
            };
        case "custom": {
            if (!custom) {
                throw new Error("A custom comparison needs both ranges.");
            }

            return { current: span(custom.current), previous: span(custom.previous) };
        }
    }
}

// ---------------------------------------------------------------------
// Comparison rows
// ---------------------------------------------------------------------

/** One side of a comparison row: a budget's or group's figures in one span. */
export interface BudgetComparisonFigures {
    budgetAmount: number;
    actualAmount: number;
    /** NOT clamped: negative when over budget. */
    remainingAmount: number;
    /** Utilization: actual / budget x 100 (0 when there is no budget). */
    percentageUsed: number;
    overBudget: boolean;
    /** Budget rows only: the engine's status for the span. */
    statusKey: BudgetStatusKey | null;
    statusLabel: string | null;
    /** Budget rows only: the whole periods measured, and how many. */
    periodStart: string | null;
    periodEnd: string | null;
    periodCount: number | null;
}

/** better: spending used less of the budget than before. */
export type BudgetComparisonPerformance = "better" | "worse" | "same" | "none";

export interface BudgetComparisonRow {
    key: string;
    kind: "total" | "budget" | "category" | "entity";
    label: string;
    /** Category / entity / period-type detail for a budget row. */
    detail: string | null;
    budgetId: string | null;
    isActive: boolean;
    /** null when the budget (or group) has no period in that span. */
    current: BudgetComparisonFigures | null;
    previous: BudgetComparisonFigures | null;
    /** current - previous actual spending; null unless both sides exist. */
    actualChange: number | null;
    /** actualChange / previous actual x 100; null when previous is 0. */
    actualChangePercent: number | null;
    /** current - previous budget amount; null unless both sides exist. */
    budgetChange: number | null;
    /** current - previous utilization, in percentage points. */
    utilizationChange: number | null;
    performance: BudgetComparisonPerformance;
}

export interface BudgetComparisonResult {
    currencyId: string;
    currencyCode: string | null;
    fractionDigits: number;
    spans: BudgetComparisonSpans;
    /** The category budgets' distinct totals (the page's headline). */
    total: BudgetComparisonRow;
    budgets: BudgetComparisonRow[];
    categories: BudgetComparisonRow[];
    entities: BudgetComparisonRow[];
}

export interface CompareBudgetSpendingInput
    extends Omit<CalculateBudgetSpendingInput, "month" | "currencyId" | "fractionDigits"> {
    spans: BudgetComparisonSpans;
    currencies: readonly CurrencyScopeOption[];
    appDefaultCurrencyCode?: string;
    categoryNameById: ReadonlyMap<string, string>;
    /** entity id -> name; entity rows are labelled with it. */
    businessEntityNameById?: ReadonlyMap<string, string>;
}

function lineFigures(line: BudgetSpendingLine): BudgetComparisonFigures {
    const status = describeBudgetStatus(line);

    return {
        budgetAmount: line.budgetAmount,
        actualAmount: line.actualAmount,
        remainingAmount: line.remainingAmount,
        percentageUsed: line.percentageUsed,
        overBudget: line.overBudget,
        statusKey: status.key,
        statusLabel: status.label,
        periodStart: line.periodStart,
        periodEnd: line.periodEnd,
        periodCount: line.periodCount,
    };
}

function totalFigures(summary: BudgetSpendingSummary): BudgetComparisonFigures {
    return {
        budgetAmount: summary.totalBudgetAmount,
        actualAmount: summary.budgetedActual,
        remainingAmount: summary.totalRemaining,
        percentageUsed: summary.totalPercentageUsed,
        overBudget: summary.totalOverBudget,
        statusKey: null,
        statusLabel: null,
        periodStart: null,
        periodEnd: null,
        periodCount: null,
    };
}

function compareRow(
    base: Pick<BudgetComparisonRow, "key" | "kind" | "label" | "detail" | "budgetId" | "isActive">,
    current: BudgetComparisonFigures | null,
    previous: BudgetComparisonFigures | null,
    fractionDigits: number
): BudgetComparisonRow {
    const minor = (value: number) => toMinorUnits(value, fractionDigits);
    const back = (value: number) => fromMinorUnits(value, fractionDigits);

    if (!current || !previous) {
        return {
            ...base,
            current,
            previous,
            actualChange: null,
            actualChangePercent: null,
            budgetChange: null,
            utilizationChange: null,
            performance: "none",
        };
    }

    const actualChangeMinor = minor(current.actualAmount) - minor(previous.actualAmount);
    const previousActualMinor = minor(previous.actualAmount);
    const bothBudgeted = minor(current.budgetAmount) > 0 && minor(previous.budgetAmount) > 0;
    const utilizationChange = bothBudgeted ? current.percentageUsed - previous.percentageUsed : null;

    // Utilization decides when both spans have a budget (spending
    // against what was allowed); otherwise the spending itself.
    const signal = utilizationChange ?? actualChangeMinor;
    const performance: BudgetComparisonPerformance =
        Math.abs(signal) < 1e-9 ? "same" : signal < 0 ? "better" : "worse";

    return {
        ...base,
        current,
        previous,
        actualChange: back(actualChangeMinor),
        actualChangePercent:
            previousActualMinor !== 0 ? (actualChangeMinor * 100) / Math.abs(previousActualMinor) : null,
        budgetChange: back(minor(current.budgetAmount) - minor(previous.budgetAmount)),
        utilizationChange,
        performance,
    };
}

/**
 * Compare the two spans, one result per currency (default currency
 * first; currencies are never mixed or converted). Currencies are those
 * of the budgets with a period in either span, as on the Budgets page.
 */
export function compareBudgetSpending(
    input: CompareBudgetSpendingInput
): BudgetComparisonResult[] {
    const {
        spans,
        currencies,
        appDefaultCurrencyCode,
        categoryNameById,
        businessEntityNameById,
        ...engineInput
    } = input;

    const applicable = [
        ...selectBudgetsForMonthRange(input.budgets, spans.current.range),
        ...selectBudgetsForMonthRange(input.budgets, spans.previous.range),
    ];

    if (applicable.length === 0) {
        return [];
    }

    return resolveBudgetCurrencyScopes(applicable, currencies, appDefaultCurrencyCode).map(currencyId => {
        const currencyCode = currencies.find(currency => currency.id === currencyId)?.code ?? null;
        const fractionDigits = currencyFractionDigits(currencyCode);

        const measure = (budgets: readonly Budget[], range: BudgetMonthRange) =>
            calculateMonthRangeBudgetSpending({
                ...engineInput,
                budgets,
                range,
                currencyId,
                fractionDigits,
            });

        const current = measure(input.budgets, spans.current.range);
        const previous = measure(input.budgets, spans.previous.range);

        const categoryLabel = (categoryId: string | null) =>
            categoryId === null
                ? OVERALL_BUDGET_LABEL
                : categoryNameById.get(categoryId) ?? UNKNOWN_CATEGORY_LABEL;
        const entityLabel = (entityId: string | null) =>
            resolveBudgetEntityLabel(entityId, businessEntityNameById ?? new Map());

        // --- budget rows: every line of either span, active first ---
        const byBudget = new Map<string, { line: BudgetSpendingLine; current?: BudgetSpendingLine; previous?: BudgetSpendingLine }>();
        const collect = (lines: readonly BudgetSpendingLine[], side: "current" | "previous") => {
            for (const line of lines) {
                const entry = byBudget.get(line.budgetId) ?? { line };
                entry[side] = line;
                byBudget.set(line.budgetId, entry);
            }
        };
        collect([...current.lines, ...current.inactiveLines], "current");
        collect([...previous.lines, ...previous.inactiveLines], "previous");

        const budgetRows = [...byBudget.values()]
            .map(({ line, current: now, previous: before }) =>
                compareRow(
                    {
                        key: `budget:${line.budgetId}`,
                        kind: "budget",
                        label: line.budgetName,
                        detail: [
                            categoryLabel(line.categoryId),
                            businessEntityNameById ? entityLabel(line.businessEntityId) : null,
                        ]
                            .filter(Boolean)
                            .join(" · "),
                        budgetId: line.budgetId,
                        isActive: line.isActive !== false,
                    },
                    now ? lineFigures(now) : null,
                    before ? lineFigures(before) : null,
                    fractionDigits
                )
            )
            .sort((a, b) => Number(b.isActive) - Number(a.isActive) || a.label.localeCompare(b.label));

        // --- groups: the engine's distinct totals over the group's budgets ---
        const inCurrency = input.budgets.filter(
            budget => budget.currencyId === currencyId && budget.isActive && budget.categoryId !== null
        );
        const groupRows = (
            kind: "category" | "entity",
            keyOf: (budget: Budget) => string,
            labelOf: (budget: Budget) => string
        ): BudgetComparisonRow[] => {
            const groups = new Map<string, Budget[]>();

            for (const budget of inCurrency) {
                groups.set(keyOf(budget), [...(groups.get(keyOf(budget)) ?? []), budget]);
            }

            return [...groups.entries()]
                .map(([key, budgets]) => {
                    const side = (range: BudgetMonthRange) => {
                        const summary = measure(budgets, range);

                        return summary.lines.length > 0 ? totalFigures(summary) : null;
                    };

                    return compareRow(
                        {
                            key: `${kind}:${key}`,
                            kind,
                            label: labelOf(budgets[0]),
                            detail: `${budgets.length} budget${budgets.length === 1 ? "" : "s"}`,
                            budgetId: null,
                            isActive: true,
                        },
                        side(spans.current.range),
                        side(spans.previous.range),
                        fractionDigits
                    );
                })
                .filter(row => row.current || row.previous)
                .sort((a, b) => a.label.localeCompare(b.label));
        };

        return {
            currencyId,
            currencyCode,
            fractionDigits,
            spans,
            total: compareRow(
                {
                    key: "total",
                    kind: "total",
                    label: "Category budgets",
                    detail: null,
                    budgetId: null,
                    isActive: true,
                },
                totalFigures(current),
                totalFigures(previous),
                fractionDigits
            ),
            budgets: budgetRows,
            categories: groupRows(
                "category",
                budget => budget.categoryId as string,
                budget => categoryLabel(budget.categoryId)
            ),
            entities: groupRows(
                "entity",
                budget => budget.businessEntityId ?? "personal",
                budget => entityLabel(budget.businessEntityId ?? null)
            ),
        };
    });
}
