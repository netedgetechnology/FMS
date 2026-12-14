import { useEffect, useMemo, useState } from "react";
import { ChevronLeft, ChevronRight, GitCompareArrows, Plus, TrendingUp } from "lucide-react";
import { useSearchParams } from "react-router-dom";

import { PageHeader } from "@/components/common";
import {
    currentMonth,
    useDisplaySettings,
} from "@/core/formatting";

import { useAccounts } from "@/modules/accounts/hooks";
import { AccountType } from "@/modules/accounts/types";
import { transferCategoryIdSet } from "@/core/accounting/transferClassification";
import { useCategories } from "@/modules/categories/hooks";
import { useBusinessEntities } from "@/modules/business-entities/hooks";
import { useCurrencies } from "@/modules/currencies/hooks/useCurrencies";
import { useTransactions } from "@/modules/transactions/hooks";

import {
    useBudgets,
    useEmiInterestByTransactionId,
} from "../hooks";
import {
    ALL_BUDGETS_LABEL,
    BUDGET_STATUS_FILTER_LABELS,
    buildAccountCurrencyMap,
    buildAccountEntityMap,
    buildCategoryParentMap,
    buildRefundLinkMap,
    calculateBudgetSpendingForView,
    currencyFractionDigits,
    DEFAULT_BUDGET_STATUS_FILTER,
    DEFAULT_BUDGET_VIEW_MODE,
    resolveBudgetCategoryLabel,
    resolveBudgetCurrencyScopes,
    resolveSpendingViewSelection,
    selectBudgetsForView,
    type BudgetMonthRange,
    type BudgetStatusFilter,
    type BudgetViewMode,
} from "../services";

import {
    AddBudgetDialog,
    BudgetComparisonDialog,
    BudgetMonthPicker,
    BudgetNoBudgetsOverview,
    BudgetTrendsDialog,
    BudgetMonthReport,
    formatSpendingPeriodLabel,
    BudgetRangePicker,
    BudgetYearPicker,
    formatBudgetPeriodLabel,
    selectMonthInYear,
    selectYearContext,
    stepBudgetPeriod,
    DeleteBudgetDialog,
    EditBudgetDialog,
    ViewBudgetDialog,
} from "../components";

import type { Budget } from "../types";

export default function BudgetsPage() {
    const {
        budgets,
        loading: budgetsLoading,
        error: budgetsError,
        refresh,
        categoryParentLinks,
        creditCardAccountIds: allCreditCardAccountIds,
        refundLinks,
    } = useBudgets();

    const {
        transactions,
        loading: transactionsLoading,
        error: transactionsError,
    } = useTransactions();

    const {
        emiInterestByTransactionId,
        loading: emiInterestLoading,
    } = useEmiInterestByTransactionId();

    const {
        accounts,
        loading: accountsLoading,
    } = useAccounts();

    const {
        categories,
        loading: categoriesLoading,
    } = useCategories();

    const {
        businessEntities,
        loading: businessEntitiesLoading,
    } = useBusinessEntities();

    const {
        currencies,
        loading: currenciesLoading,
    } = useCurrencies();

    // The app's actual configured default currency (app_settings'
    // general.default_currency) - the same source every other module
    // already uses. Preferred over each currency's own (separate,
    // occasionally out-of-sync) `isDefault` column when resolving
    // which currency to report in when no budget exists yet - see
    // resolveBudgetCurrencyScopes's own doc comment.
    const { defaultCurrency } = useDisplaySettings();

    const [search, setSearch] = useState("");

    // Active / Inactive row filter (Phase A2). "All" by default, so a
    // deactivated budget stays listed - marked Inactive - instead of
    // disappearing from the page and its history.
    const [statusFilter, setStatusFilter] =
        useState<BudgetStatusFilter>(
            DEFAULT_BUDGET_STATUS_FILTER
        );

    // Which view the page shows: every budget ("all", the default), the
    // selected year, one month of the selected year, or a month range.
    // Kept separate from the selections below so switching views keeps
    // each one's last choice.
    const [viewMode, setViewMode] =
        useState<BudgetViewMode>(
            DEFAULT_BUDGET_VIEW_MODE
        );

    // The selected month, held as the first day of that month at local
    // midnight (see currentMonth / addMonths). Its year is the selected
    // year - the Year view's year and the Month view's context. Starts
    // at the current calendar month.
    const [selectedMonth, setSelectedMonth] =
        useState<Date>(() => currentMonth());

    // The selected start -> end month range; null until one is picked.
    const [selectedRange, setSelectedRange] =
        useState<BudgetMonthRange | null>(null);

    const viewingAllBudgets = viewMode === "all";

    const canStep =
        viewMode === "year" || viewMode === "month";

    const showAllBudgets = () =>
        setViewMode("all");

    const showYear = (year: number) => {
        setSelectedMonth(month =>
            selectYearContext(month, year)
        );
        setViewMode("year");
    };

    const showMonth = (monthIndex: number) => {
        setSelectedMonth(month =>
            selectMonthInYear(month, monthIndex)
        );
        setViewMode("month");
    };

    const showRange = (range: BudgetMonthRange) => {
        setSelectedRange(range);
        setViewMode("range");
    };

    const goToPrevious = () =>
        setSelectedMonth(month =>
            stepBudgetPeriod(viewMode, month, -1)
        );

    const goToNext = () =>
        setSelectedMonth(month =>
            stepBudgetPeriod(viewMode, month, 1)
        );

    const stepUnit =
        viewMode === "year" ? "year" : "month";

    const monthLabel = formatBudgetPeriodLabel(
        viewMode,
        selectedMonth,
        selectedRange
    );

    const [adding, setAdding] =
        useState(false);

    // Phase B4: the historical comparison dialog.
    const [comparing, setComparing] =
        useState(false);

    // Phase B5: the trends and charts dialog.
    const [showingTrends, setShowingTrends] =
        useState(false);

    const [viewingBudgetSelection, setViewingBudget] =
        useState<Budget | null>(null);

    // Phase B1: an undo or drift resolution inside View Budget reloads the
    // budgets - show the reloaded row, not the one the dialog opened with.
    const viewingBudget = useMemo(
        () =>
            viewingBudgetSelection
                ? budgets.find(
                      budget => budget.id === viewingBudgetSelection.id
                  ) ?? viewingBudgetSelection
                : null,
        [budgets, viewingBudgetSelection]
    );

    const [editingBudget, setEditingBudget] =
        useState<Budget | null>(null);

    const [deletingBudget, setDeletingBudget] =
        useState<Budget | null>(null);

    // Phase B3: a budget alert links here with ?budget=<id>&month=YYYY-MM.
    // Show that month (so the row's status is the alert's - the Month view
    // measures the same period) and open the budget. The parameters are
    // consumed once, so a later refresh never reopens it.
    const [searchParams, setSearchParams] = useSearchParams();
    const linkedBudgetId = searchParams.get("budget");
    const linkedMonth = searchParams.get("month");

    useEffect(() => {
        if (!linkedBudgetId || budgetsLoading) {
            return;
        }

        const month = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(linkedMonth ?? "");

        if (month) {
            setSelectedMonth(new Date(Number(month[1]), Number(month[2]) - 1, 1));
            setViewMode("month");
        }

        const linked = budgets.find(budget => budget.id === linkedBudgetId);

        if (linked) {
            setViewingBudget(linked);
        }

        setSearchParams(
            params => {
                params.delete("budget");
                params.delete("month");
                return params;
            },
            { replace: true }
        );
    }, [linkedBudgetId, linkedMonth, budgets, budgetsLoading, setSearchParams]);

    const currencyMap = useMemo(
        () =>
            new Map(
                currencies.map(currency => [
                    currency.id,
                    currency,
                ])
            ),
        [currencies]
    );

    const categoryNameById = useMemo(
        () =>
            new Map(
                categories.map(category => [
                    category.id,
                    category.name,
                ])
            ),
        [categories]
    );

    const businessEntityMap = useMemo(
        () =>
            new Map(
                businessEntities.map(entity => [
                    entity.id,
                    entity.name,
                ])
            ),
        [businessEntities]
    );

    const budgetsById = useMemo(
        () =>
            new Map(
                budgets.map(budget => [
                    budget.id,
                    budget,
                ])
            ),
        [budgets]
    );

    // Every budget in All Budgets view, otherwise those whose date range
    // overlaps the selected year / month (Phase 1 rule) / month range.
    // Used only for headline counts and to decide which currency
    // sections to render - the spending engine re-applies the same
    // scoping internally.
    const applicableBudgets = useMemo(
        () =>
            selectBudgetsForView(
                budgets,
                viewMode,
                selectedMonth,
                selectedRange
            ),
        [
            budgets,
            viewMode,
            selectedMonth,
            selectedRange,
        ]
    );

    // One Budget-vs-Actual section per currency that has an applicable
    // budget this month (or the default currency when none do). Amounts
    // are never converted or summed across currencies - see Phase 2.
    const currencyScopeIds = useMemo(
        () =>
            resolveBudgetCurrencyScopes(
                applicableBudgets,
                currencies,
                defaultCurrency
            ),
        [
            applicableBudgets,
            currencies,
            defaultCurrency,
        ]
    );

    // Ids of the CREDIT_CARD accounts, so the spending engine can drop a
    // bank -> credit-card bill payment without touching card purchases
    // (Phase 5 - transaction correctness). Phase A4: soft-deleted cards
    // too (useBudgets), so a payment to a since-deleted card still never
    // counts as spending.
    const creditCardAccountIds = useMemo(
        () =>
            new Set([
                ...accounts
                    .filter(
                        account =>
                            account.type ===
                            AccountType.CREDIT_CARD
                    )
                    .map(account => account.id),
                ...allCreditCardAccountIds,
            ]),
        [accounts, allCreditCardAccountIds]
    );

    // account id -> currency id: a transaction is in its account's
    // currency, so each currency section counts only the transactions
    // booked on accounts in that currency (Phase A1, D3).
    const accountCurrencyById = useMemo(
        () => buildAccountCurrencyMap(accounts),
        [accounts]
    );

    // account id -> business entity id: a transaction belongs to its
    // account's entity, so an entity budget counts only that entity's
    // spending and a Personal Finance budget only spending on accounts
    // with no entity (Phase A3, D5).
    const accountEntityById = useMemo(
        () => buildAccountEntityMap(accounts),
        [accounts]
    );

    // category id -> parent id, so a budget that includes its
    // subcategories counts their spending too (Phase A3, D6).
    const categoryParentById = useMemo(
        () => buildCategoryParentMap(categoryParentLinks),
        [categoryParentLinks]
    );

    // refund id -> original expense id: an explicitly linked income
    // refund reduces its original's category spending (Phase A4, D7).
    const refundOfTransactionById = useMemo(
        () => buildRefundLinkMap(refundLinks),
        [refundLinks]
    );

    // TRANSFER-category ids: an expense in one of these is a transfer
    // between the user's own accounts, never budget spending.
    const transferCategoryIds = useMemo(
        () => transferCategoryIdSet(categories),
        [categories]
    );

    // No budget at all (active or inactive): the page shows the empty
    // budget overview and a transaction-based spending summary instead
    // of Budget vs Actual (Option B).
    const hasBudgets = budgets.length > 0;

    // Which view the engine measures. Unchanged when any budget exists;
    // with none, All Budgets measures every transaction month so it is
    // consistent with the Year views (see budgetNoBudgetView.ts).
    const spendingView = useMemo(
        () =>
            resolveSpendingViewSelection(
                hasBudgets,
                viewMode,
                selectedRange,
                transactions,
                new Date()
            ),
        [hasBudgets, viewMode, selectedRange, transactions]
    );

    const scopeSummaries = useMemo(
        () =>
            currencyScopeIds.map(currencyId => ({
                currencyId,
                currencyCode:
                    currencyMap.get(currencyId)?.code,
                // The whole budget list is handed over untouched - the
                // engine applies month / active / currency filtering
                // itself, so this always reflects the current
                // transactions + budgets (Phase 2 stores nothing).
                summary: calculateBudgetSpendingForView({
                    viewMode: spendingView.viewMode,
                    budgets,
                    transactions,
                    month: selectedMonth,
                    range: spendingView.range,
                    currencyId,
                    accountCurrencyById,
                    accountEntityById,
                    categoryParentById,
                    refundOfTransactionById,
                    // Amounts are rounded to this currency's own
                    // precision (Phase A1, D8).
                    fractionDigits: currencyFractionDigits(
                        currencyMap.get(currencyId)?.code
                    ),
                    emiInterestByTransactionId,
                    creditCardAccountIds,
                    transferCategoryIds,
                }),
            })),
        [
            currencyScopeIds,
            currencyMap,
            budgets,
            transactions,
            spendingView,
            selectedMonth,
            accountCurrencyById,
            accountEntityById,
            categoryParentById,
            refundOfTransactionById,
            emiInterestByTransactionId,
            creditCardAccountIds,
            transferCategoryIds,
        ]
    );

    // Phase B4: the comparison dialog measures with exactly the page's
    // inputs, so its figures are the page's own.
    const comparisonInput = useMemo(
        () => ({
            budgets,
            transactions,
            currencies,
            appDefaultCurrencyCode: defaultCurrency,
            categoryNameById,
            businessEntityNameById: businessEntityMap,
            accountCurrencyById,
            accountEntityById,
            categoryParentById,
            refundOfTransactionById,
            emiInterestByTransactionId,
            creditCardAccountIds,
            transferCategoryIds,
        }),
        [
            budgets,
            transactions,
            currencies,
            defaultCurrency,
            categoryNameById,
            businessEntityMap,
            accountCurrencyById,
            accountEntityById,
            categoryParentById,
            refundOfTransactionById,
            emiInterestByTransactionId,
            creditCardAccountIds,
            transferCategoryIds,
        ]
    );

    const loading =
        budgetsLoading ||
        transactionsLoading ||
        emiInterestLoading ||
        accountsLoading;

    const error =
        budgetsError ?? transactionsError;

    const optionsLoading =
        categoriesLoading ||
        businessEntitiesLoading ||
        currenciesLoading;

    const anySpending = scopeSummaries.some(
        scope => scope.summary.totalExpense > 0
    );

    // No budget exists: empty budget overview + transaction spending
    // (replaces the old "No budgets yet" empty state, which hid spending).
    const showNoBudgetsOverview = !hasBudgets;

    const showNoBudgetsThisMonth =
        hasBudgets &&
        applicableBudgets.length === 0 &&
        !anySpending;

    const showSections =
        hasBudgets &&
        !showNoBudgetsThisMonth;

    const spendingPeriodLabel = formatSpendingPeriodLabel(
        viewMode,
        selectedMonth,
        selectedRange,
        spendingView.viewMode === viewMode
            ? null
            : spendingView.range
    );

    const showCurrencyHeadings =
        scopeSummaries.length > 1;

    const inactiveApplicableCount =
        applicableBudgets.filter(
            budget => !budget.isActive
        ).length;

    const activeApplicableCount =
        applicableBudgets.length -
        inactiveApplicableCount;

    // The period / filter control box. With no budgets it sits BELOW the
    // Budgets and Transaction spending cards (full width); otherwise above
    // the Budget vs Actual report, as before. Same element and state either
    // way - only its position changes.
    const controlsBelowCards =
        !loading && !error && showNoBudgetsOverview;

    const renderPeriodControls = (marginClass: string) => (
        <div className={`${marginClass} flex flex-wrap items-center justify-between gap-4 rounded-2xl border border-slate-100 bg-white px-5 py-4`}>
            <div>
                <h2 className="text-sm font-semibold text-slate-900">
                    {hasBudgets
                        ? "Budget vs actual"
                        : "Budgets and spending"}
                </h2>

                <p className="mt-1 text-xs text-slate-400">
                    {!hasBudgets
                        ? "No budgets yet · spending is shown from your transactions"
                        : null}
                    {hasBudgets && (
                    <>
                    {activeApplicableCount}{" "}
                    {activeApplicableCount === 1
                        ? "active budget"
                        : "active budgets"}
                    {inactiveApplicableCount > 0
                        ? `, ${inactiveApplicableCount} inactive`
                        : ""}
                    {viewingAllBudgets
                        ? " across all periods"
                        : ` in ${monthLabel}`}
                    </>
                    )}
                </p>
            </div>

            <div className="flex flex-wrap items-center gap-1">
                <button
                    type="button"
                    onClick={showAllBudgets}
                    aria-pressed={viewingAllBudgets}
                    className={
                        "mr-2 inline-flex h-9 items-center rounded-lg border px-3 text-sm font-medium transition-colors " +
                        (viewingAllBudgets
                            ? "border-slate-900 bg-slate-900 text-white"
                            : "border-slate-200 bg-white text-slate-600 hover:bg-slate-50 hover:text-slate-900")
                    }
                >
                    {ALL_BUDGETS_LABEL}
                </button>

                <BudgetYearPicker
                    year={selectedMonth.getFullYear()}
                    viewMode={viewMode}
                    onSelectYear={showYear}
                />

                <BudgetMonthPicker
                    month={selectedMonth}
                    viewMode={viewMode}
                    onSelectMonth={showMonth}
                />

                <BudgetRangePicker
                    range={selectedRange}
                    fallbackMonth={selectedMonth}
                    viewMode={viewMode}
                    onSelectRange={showRange}
                />

                <div className="ml-2 flex items-center gap-1">
                    <button
                        type="button"
                        onClick={goToPrevious}
                        disabled={!canStep}
                        aria-label={`Previous ${stepUnit}`}
                        className="inline-flex h-9 w-9 items-center justify-center rounded-lg border border-slate-200 bg-white text-slate-600 transition-colors hover:bg-slate-50 hover:text-slate-900 disabled:opacity-40 disabled:hover:bg-white"
                    >
                        <ChevronLeft size={16} />
                    </button>

                    <button
                        type="button"
                        onClick={goToNext}
                        disabled={!canStep}
                        aria-label={`Next ${stepUnit}`}
                        className="inline-flex h-9 w-9 items-center justify-center rounded-lg border border-slate-200 bg-white text-slate-600 transition-colors hover:bg-slate-50 hover:text-slate-900 disabled:opacity-40 disabled:hover:bg-white"
                    >
                        <ChevronRight size={16} />
                    </button>
                </div>
            </div>

            {/* Budget row filters - nothing to filter without budgets. */}
            {hasBudgets && (
            <div className="flex items-center gap-3">
                <div
                    role="group"
                    aria-label="Budget status"
                    className="inline-flex items-center rounded-lg border border-slate-200 bg-white p-0.5"
                >
                    {(
                        Object.keys(
                            BUDGET_STATUS_FILTER_LABELS
                        ) as BudgetStatusFilter[]
                    ).map(filter => (
                        <button
                            key={filter}
                            type="button"
                            onClick={() =>
                                setStatusFilter(filter)
                            }
                            aria-pressed={
                                statusFilter === filter
                            }
                            className={
                                "h-8 rounded-md px-3 text-sm font-medium transition-colors " +
                                (statusFilter === filter
                                    ? "bg-slate-900 text-white"
                                    : "text-slate-600 hover:bg-slate-50 hover:text-slate-900")
                            }
                        >
                            {
                                BUDGET_STATUS_FILTER_LABELS[
                                    filter
                                ]
                            }
                        </button>
                    ))}
                </div>

                <div className="w-[280px]">
                    <input
                        type="search"
                        value={search}
                        onChange={event =>
                            setSearch(
                                event.target.value
                            )
                        }
                        placeholder="Search budgets..."
                        className="h-9 w-full rounded-lg border border-slate-300 bg-white px-3 text-sm text-slate-700 outline-none placeholder:text-slate-400 focus:border-slate-500"
                    />
                </div>
            </div>
            )}
        </div>
    );

    return (
        <div className="min-h-full bg-white">
            <div className="mx-auto w-full max-w-[1400px] px-8 py-8">

                <PageHeader
                    title="Budgets"
                    actions={
                        <div className="flex items-center gap-2">
                        <button
                            type="button"
                            onClick={() =>
                                setShowingTrends(true)
                            }
                            className="inline-flex h-9 items-center gap-2 rounded-lg border border-slate-200 bg-white px-4 text-sm font-medium text-slate-700 shadow-sm transition-colors hover:bg-slate-50 hover:text-slate-900"
                        >
                            <TrendingUp size={16} />
                            Trends
                        </button>

                        <button
                            type="button"
                            onClick={() =>
                                setComparing(true)
                            }
                            className="inline-flex h-9 items-center gap-2 rounded-lg border border-slate-200 bg-white px-4 text-sm font-medium text-slate-700 shadow-sm transition-colors hover:bg-slate-50 hover:text-slate-900"
                        >
                            <GitCompareArrows size={16} />
                            Compare periods
                        </button>

                        <button
                            type="button"
                            onClick={() =>
                                setAdding(true)
                            }
                            className="inline-flex h-9 items-center gap-2 rounded-lg bg-slate-900 px-4 text-sm font-medium text-white shadow-sm transition-colors hover:bg-slate-800"
                        >
                            <Plus size={16} />
                            Add Budget
                        </button>
                        </div>
                    }
                />

                {!controlsBelowCards &&
                    renderPeriodControls("mt-8")}

                {loading && (
                    <div className="mt-6 flex min-h-[240px] items-center justify-center rounded-2xl border border-slate-100">
                        <p className="text-sm text-slate-400">
                            Loading budgets...
                        </p>
                    </div>
                )}

                {!loading && error && (
                    <div className="mt-6 flex min-h-[240px] items-center justify-center rounded-2xl border border-slate-100">
                        <p className="text-sm text-red-500">
                            {error}
                        </p>
                    </div>
                )}

                {!loading &&
                    !error &&
                    showNoBudgetsOverview && (
                        <BudgetNoBudgetsOverview
                            scopes={scopeSummaries.map(
                                scope => ({
                                    currencyId:
                                        scope.currencyId,
                                    currencyCode:
                                        scope.currencyCode,
                                    totalExpense:
                                        scope.summary
                                            .totalExpense,
                                    uncategorizedSpending:
                                        scope.summary
                                            .uncategorizedSpending,
                                })
                            )}
                            showCurrencyHeading={
                                showCurrencyHeadings
                            }
                            periodLabel={
                                spendingPeriodLabel
                            }
                            onCreateBudget={() =>
                                setAdding(true)
                            }
                        />
                    )}

                {controlsBelowCards &&
                    renderPeriodControls("mt-6")}

                {!loading &&
                    !error &&
                    showNoBudgetsThisMonth && (
                        <div className="mt-6 flex min-h-[180px] items-center justify-center rounded-2xl border border-slate-100">
                            <p className="text-sm text-slate-400">
                                No budgets in{" "}
                                {monthLabel}.
                            </p>
                        </div>
                    )}

                {!loading &&
                    !error &&
                    showSections && (
                        <div className="mt-6 space-y-6">
                            {scopeSummaries.map(
                                scope => (
                                    <BudgetMonthReport
                                        key={
                                            scope.currencyId ||
                                            "default"
                                        }
                                        summary={
                                            scope.summary
                                        }
                                        currencyCode={
                                            scope.currencyCode
                                        }
                                        showCurrencyHeading={
                                            showCurrencyHeadings
                                        }
                                        monthLabel={
                                            monthLabel
                                        }
                                        viewMode={
                                            viewMode
                                        }
                                        categoryNameById={
                                            categoryNameById
                                        }
                                        businessEntityNameById={
                                            businessEntityMap
                                        }
                                        budgetsById={
                                            budgetsById
                                        }
                                        search={search}
                                        statusFilter={
                                            statusFilter
                                        }
                                        onView={
                                            setViewingBudget
                                        }
                                        onEdit={
                                            setEditingBudget
                                        }
                                        onDelete={
                                            setDeletingBudget
                                        }
                                        onAddBudget={() =>
                                            setAdding(
                                                true
                                            )
                                        }
                                    />
                                )
                            )}
                        </div>
                    )}

                <AddBudgetDialog
                    open={adding}
                    onOpenChange={setAdding}
                    onSuccess={refresh}
                />

                {showingTrends && (
                    <BudgetTrendsDialog
                        open={showingTrends}
                        onOpenChange={setShowingTrends}
                        initialMonth={selectedMonth}
                        input={comparisonInput}
                    />
                )}

                {comparing && (
                    <BudgetComparisonDialog
                        open={comparing}
                        onOpenChange={setComparing}
                        initialMonth={selectedMonth}
                        input={comparisonInput}
                    />
                )}

                <ViewBudgetDialog
                    budget={viewingBudget}
                    currencyCode={
                        viewingBudget
                            ? currencyMap.get(
                                  viewingBudget.currencyId
                              )?.code
                            : undefined
                    }
                    categoryName={resolveBudgetCategoryLabel(
                        viewingBudget?.categoryId ??
                            null,
                        categoryNameById
                    )}
                    businessEntityName={
                        viewingBudget?.businessEntityId
                            ? businessEntityMap.get(
                                  viewingBudget.businessEntityId
                              )
                            : undefined
                    }
                    open={
                        viewingBudget !== null
                    }
                    onOpenChange={open => {
                        if (!open) {
                            setViewingBudget(null);
                        }
                    }}
                    onChanged={refresh}
                />

                <EditBudgetDialog
                    budget={editingBudget}
                    open={
                        editingBudget !== null
                    }
                    onOpenChange={open => {
                        if (!open) {
                            setEditingBudget(null);
                        }
                    }}
                    onSuccess={refresh}
                />

                <DeleteBudgetDialog
                    budget={deletingBudget}
                    open={
                        deletingBudget !== null
                    }
                    onOpenChange={open => {
                        if (!open) {
                            setDeletingBudget(null);
                        }
                    }}
                    onSuccess={refresh}
                />

                {optionsLoading && (
                    <div className="sr-only">
                        Loading budget options
                    </div>
                )}

            </div>
        </div>
    );
}
