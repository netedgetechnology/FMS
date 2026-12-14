import type { Budget } from "../types";

import { currencyFractionDigits } from "./budgetMoney";
import { selectBudgetsForMonth } from "./budgetPeriod";
import {
    describeBudgetStatus,
    formatPercentUsed,
    OVERALL_BUDGET_LABEL,
    resolveBudgetCurrencyScopes,
    resolveBudgetEntityLabel,
    UNKNOWN_CATEGORY_LABEL,
    type CurrencyScopeOption,
} from "./budgetReportView";
import {
    calculateBudgetSpending,
    type BudgetSpendingLine,
    type CalculateBudgetSpendingInput,
} from "./budgetSpending";
import { formatBudgetPeriodRange } from "./budgetVersions";

// ---------------------------------------------------------------------
// Phase B3 - Budget alerts
//
// An alert is a budget line whose status is "Approaching limit" or
// "Over budget" for its current period. Nothing here measures spending
// or judges a threshold: every alert is a line of the shared engine's
// Month view (calculateBudgetSpending) for the month of `month`, and its
// state is describeBudgetStatus - the same verdict the Budgets page and
// the Dashboard card show. So:
//
//  - Each budget is measured over the period that contains `month` (a
//    MONTHLY budget's month, the whole QUARTERLY / YEARLY period, a
//    CUSTOM budget's own dates), never split (Phase A3, D4).
//  - That period is held to the threshold of the budget version in
//    force for it (Phase B1). A later version - including one scheduled
//    from a selected month (Phase B2) - never re-judges an earlier
//    period, and Correct All History / Undo change the alert exactly as
//    they change the engine's line.
//  - Transaction inclusion (pending, refunds, transfers, card payments,
//    EMI principal), category / subcategory, entity and currency scope
//    are the engine's own.
//  - Only ACTIVE budgets alert (an inactive budget's status is for
//    reference only - Phase A2).
//
// Alerts are derived, never stored: there is no notification table.
// `key` identifies one alert (budget, period, state) so a caller can
// avoid repeating the same notification (takeNewBudgetAlerts); a change
// of state (approaching -> over) or a new period is a new alert.
// ---------------------------------------------------------------------

export type BudgetAlertState = "approaching" | "over";

export interface BudgetAlert {
    /** budgetId|periodStart|state - one alert per budget, period and state. */
    key: string;
    budgetId: string;
    budgetName: string;
    /** The category's name, "All categories", or "Unknown category". */
    categoryLabel: string;
    businessEntityId: string | null;
    /** Entity name / "Personal Finance"; null without entity names. */
    businessEntityLabel: string | null;
    currencyId: string;
    currencyCode: string | null;
    periodType: string;
    /** Inclusive bounds of the measured period (the engine line's). */
    periodStart: string;
    periodEnd: string | null;
    /** "Nov 2026", "Oct – Dec 2026", "1 Oct 2026 – 20 Oct 2026". */
    periodLabel: string;
    /** Straight from the engine line - rounded to the currency's precision. */
    budgetAmount: number;
    actualAmount: number;
    /** NOT clamped: negative when over budget. */
    remainingAmount: number;
    percentageUsed: number;
    /** The alert threshold (%) of the version in force for the period. */
    alertThreshold: number;
    state: BudgetAlertState;
    /** "Approaching limit" / "Over budget" (describeBudgetStatus). */
    statusLabel: string;
}

export interface ComputeBudgetAlertsInput
    extends Omit<CalculateBudgetSpendingInput, "currencyId" | "fractionDigits"> {
    /** Every currency (id, code, isDefault) - see resolveBudgetCurrencyScopes. */
    currencies: readonly CurrencyScopeOption[];
    categoryNameById: ReadonlyMap<string, string>;
    /** entity id -> name; enables `businessEntityLabel`. */
    businessEntityNameById?: ReadonlyMap<string, string>;
    /** The app's configured default currency code - orders the currencies. */
    appDefaultCurrencyCode?: string;
}

export function budgetAlertKey(
    alert: Pick<BudgetAlert, "budgetId" | "periodStart" | "state">
): string {
    return `${alert.budgetId}|${alert.periodStart}|${alert.state}`;
}

function alertFromLine(
    line: BudgetSpendingLine,
    state: BudgetAlertState,
    statusLabel: string,
    currency: { id: string; code: string | null },
    input: ComputeBudgetAlertsInput
): BudgetAlert {
    return {
        key: budgetAlertKey({
            budgetId: line.budgetId,
            periodStart: line.periodStart,
            state,
        }),
        budgetId: line.budgetId,
        budgetName: line.budgetName,
        categoryLabel:
            line.categoryId === null
                ? OVERALL_BUDGET_LABEL
                : input.categoryNameById.get(line.categoryId) ??
                  UNKNOWN_CATEGORY_LABEL,
        businessEntityId: line.businessEntityId ?? null,
        businessEntityLabel: input.businessEntityNameById
            ? resolveBudgetEntityLabel(
                  line.businessEntityId,
                  input.businessEntityNameById
              )
            : null,
        currencyId: currency.id,
        currencyCode: currency.code,
        periodType: line.periodType,
        periodStart: line.periodStart,
        periodEnd: line.periodEnd,
        periodLabel: formatBudgetPeriodRange({
            start: line.periodStart,
            end: line.periodEnd,
        }),
        budgetAmount: line.budgetAmount,
        actualAmount: line.actualAmount,
        remainingAmount: line.remainingAmount,
        percentageUsed: line.percentageUsed,
        alertThreshold: line.alertThreshold,
        state,
        statusLabel,
    };
}

/**
 * The budget alerts for the periods containing `month` (today's month
 * for current alerts), one per active budget that is approaching its
 * threshold or over budget. Over-budget alerts come first, then by
 * percentage used; currencies are never mixed or converted.
 */
export function computeBudgetAlerts(
    input: ComputeBudgetAlertsInput
): BudgetAlert[] {
    const {
        currencies,
        categoryNameById: _categoryNameById,
        businessEntityNameById: _businessEntityNameById,
        appDefaultCurrencyCode,
        ...engineInput
    } = input;

    // Active budgets with a period in the month decide the currencies -
    // the same applicability and scope rule as the Dashboard card.
    const applicable = selectBudgetsForMonth(
        input.budgets,
        input.month
    ).filter((budget: Budget) => Boolean(budget.isActive));

    if (applicable.length === 0) {
        return [];
    }

    const alerts: BudgetAlert[] = [];

    for (const currencyId of resolveBudgetCurrencyScopes(
        applicable,
        currencies,
        appDefaultCurrencyCode
    )) {
        const code =
            currencies.find(currency => currency.id === currencyId)?.code ??
            null;

        const summary = calculateBudgetSpending({
            ...engineInput,
            currencyId,
            fractionDigits: currencyFractionDigits(code),
        });

        // `lines` are the active budgets only (inactiveLines never alert).
        for (const line of summary.lines) {
            const status = describeBudgetStatus(line);

            if (status.key === "approaching" || status.key === "over") {
                alerts.push(
                    alertFromLine(
                        line,
                        status.key,
                        status.label,
                        { id: currencyId, code },
                        input
                    )
                );
            }
        }
    }

    return alerts.sort(
        (a, b) =>
            Number(b.state === "over") - Number(a.state === "over") ||
            b.percentageUsed - a.percentageUsed ||
            a.budgetName.localeCompare(b.budgetName)
    );
}

/**
 * The alerts in `alerts` not yet in `notified`, which are added to it -
 * so the same alert (budget, period, state) is notified once however
 * often the alerts are recomputed. `notified` is the caller's (the
 * header keeps one per app session; nothing is persisted).
 */
export function takeNewBudgetAlerts(
    alerts: readonly BudgetAlert[],
    notified: Set<string>
): BudgetAlert[] {
    const fresh = alerts.filter(alert => !notified.has(alert.key));

    for (const alert of fresh) {
        notified.add(alert.key);
    }

    return fresh;
}

/** The Budgets page link for an alert: the alert's month, its budget open. */
export function budgetAlertPath(
    alert: Pick<BudgetAlert, "budgetId" | "periodStart">,
    month: Date
): string {
    const monthValue = `${month.getFullYear()}-${String(month.getMonth() + 1).padStart(2, "0")}`;

    return `/budgets?budget=${encodeURIComponent(alert.budgetId)}&month=${monthValue}`;
}

/**
 * A notification's wording. `money` formats an amount in the alert's
 * currency (useMoneyFormatter).
 */
export function describeBudgetAlert(
    alert: BudgetAlert,
    money: (value: number, currencyCode?: string) => string
): { title: string; description: string } {
    const amount = (value: number) =>
        money(value, alert.currencyCode ?? undefined);

    const percent = formatPercentUsed(alert.percentageUsed, alert.budgetAmount);

    const remaining =
        alert.remainingAmount < 0
            ? `${amount(-alert.remainingAmount)} over`
            : `${amount(alert.remainingAmount)} remaining`;

    return {
        title: `${alert.budgetName}: ${alert.statusLabel}`,
        description:
            `${alert.periodLabel} · ${amount(alert.actualAmount)} of ${amount(alert.budgetAmount)} spent (${percent}) · ` +
            `${remaining} · alert at ${alert.alertThreshold}%`,
    };
}
