import { useCallback, useEffect, useMemo, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { AlertTriangle, CalendarClock, Pause, Plus, Repeat, Search, X } from "lucide-react";

import { EmptyState, PageHeader } from "@/components/common";
import { useMoneyFormatter } from "@/core/formatting";
import { useDisplaySettings } from "@/core/formatting/useDisplaySettings";
import { useAccounts } from "@/modules/accounts/hooks/useAccounts";
import { useBusinessEntities } from "@/modules/business-entities/hooks";
import { useCategories } from "@/modules/categories/hooks";
import { useCurrencies } from "@/modules/currencies/hooks/useCurrencies";

import { ChangeScheduleDialog } from "../components/ChangeScheduleDialog";
import { OccurrencePaymentsDialog } from "../components/OccurrencePaymentsDialog";
import { RecurringExpenseActionDialog, type PendingAction } from "../components/RecurringExpenseActionDialog";
import { RecurringExpenseDetailsDialog } from "../components/RecurringExpenseDetailsDialog";
import { RecurringExpenseFormDialog } from "../components/RecurringExpenseFormDialog";
import { RecurringExpenseTable, type RowAction } from "../components/RecurringExpenseTable";
import { ResumeRecurringExpenseDialog } from "../components/ResumeRecurringExpenseDialog";
import { useRecurringExpenses } from "../hooks/useRecurringExpenses";
import { RECURRENCE_FREQUENCIES } from "../services/recurrence";
import {
    ALL_ENTITIES,
    countRecurringExpenses,
    DEFAULT_RECURRING_EXPENSE_FILTERS,
    DUE_FILTER_LABELS,
    filterRecurringExpenses,
    matchesOwnership,
    RECURRING_EXPENSE_STATUS_LABELS,
    RECURRING_EXPENSE_STATUSES,
    RECURRING_FREQUENCY_LABELS,
    sortRecurringExpenses,
    type DueFilter,
    type FrequencyFilter,
    type OwnershipScope,
    type RecurringExpenseFilters,
    type RecurringExpenseListRow,
    type StatusFilter,
} from "../services/recurringExpenseView";

const SCOPES: { value: OwnershipScope; label: string }[] = [
    { value: "ALL", label: "All" },
    { value: "PERSONAL", label: "Personal" },
    { value: "BUSINESS", label: "Business" },
];

const FILTER_SELECT_CLASS =
    "h-10 rounded-xl border border-slate-200 bg-white px-3 text-sm text-slate-700 outline-none focus:border-slate-400";

function SummaryCard({ label, value, icon, tone, testId }: { label: string; value: number; icon: React.ReactNode; tone: string; testId: string }) {
    return (
        <div className="flex items-center gap-4 rounded-2xl border border-slate-200 bg-white p-5" data-testid={testId}>
            <span className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-xl ${tone}`}>{icon}</span>
            <div>
                <p className="text-sm text-slate-500">{label}</p>
                <p className="text-2xl font-bold text-slate-900">{value}</p>
            </div>
        </div>
    );
}

export default function RecurringExpensesPage() {
    const { currencies } = useCurrencies();
    const { categories, refresh: refreshCategories } = useCategories();
    const { businessEntities, refresh: refreshEntities } = useBusinessEntities();
    const { accounts, refresh: refreshAccounts } = useAccounts();
    const { defaultCurrency } = useDisplaySettings();
    const formatMoney = useMoneyFormatter();

    const currencyById = useMemo(() => new Map(currencies.map(currency => [currency.id, currency])), [currencies]);
    const currencyCode = useCallback((id: string) => currencyById.get(id)?.code ?? null, [currencyById]);

    const { service, available, rows, today, loading, error, refresh: refreshExpenses } = useRecurringExpenses(currencyCode);

    // After a save: the expenses, and the names they show (may have changed elsewhere).
    const refresh = useCallback(async () => {
        await Promise.all([refreshExpenses(), refreshCategories(), refreshEntities(), refreshAccounts()]);
    }, [refreshExpenses, refreshCategories, refreshEntities, refreshAccounts]);

    const categoryName = useMemo(() => {
        const names = new Map(categories.map(category => [category.id, category.name]));
        return (id: string | null) => (id ? names.get(id) ?? null : null);
    }, [categories]);
    const entityName = useMemo(() => {
        const names = new Map(businessEntities.map(entity => [entity.id, entity.name]));
        return (id: string | null) => (id ? names.get(id) ?? null : null);
    }, [businessEntities]);
    const accountName = useMemo(() => {
        const names = new Map(accounts.map(account => [account.id, account.name]));
        return (id: string | null) => (id ? names.get(id) ?? null : null);
    }, [accounts]);

    const formatAmount = useCallback(
        (amount: number, currencyId: string) => formatMoney(amount, currencyCode(currencyId) ?? undefined),
        [formatMoney, currencyCode]
    );

    // Settings > General default currency (a code) - never currencies[0].
    const defaultCurrencyId = currencies.find(currency => currency.code === defaultCurrency)?.id ?? "";

    // Fresh filters every time the page opens.
    const [filters, setFilters] = useState<RecurringExpenseFilters>(DEFAULT_RECURRING_EXPENSE_FILTERS);
    const setFilter = <K extends keyof RecurringExpenseFilters>(key: K, value: RecurringExpenseFilters[K]) =>
        setFilters(current => ({ ...current, [key]: value }));

    const [formOpen, setFormOpen] = useState(false);
    const [editing, setEditing] = useState<RecurringExpenseListRow | null>(null);
    const [viewingId, setViewingId] = useState<string | null>(null);
    const [paymentsOccurrenceId, setPaymentsOccurrenceId] = useState<string | null>(null);
    const [schedulingId, setSchedulingId] = useState<string | null>(null);
    const [resumingId, setResumingId] = useState<string | null>(null);
    const [pending, setPending] = useState<PendingAction | null>(null);

    // A reminder in the bell links here (?expense=&occurrence=): open that
    // expense, and the cycle's payments, once the rows are loaded.
    const [searchParams, setSearchParams] = useSearchParams();
    useEffect(() => {
        const expenseId = searchParams.get("expense");

        if (!expenseId || loading) {
            return;
        }

        if (rows.some(row => row.expense.id === expenseId)) {
            setViewingId(expenseId);
            setPaymentsOccurrenceId(searchParams.get("occurrence"));
        }

        setSearchParams({}, { replace: true });
    }, [searchParams, setSearchParams, rows, loading]);

    // Dialogs follow the freshest row after a refresh.
    const rowById = (id: string | null) => (id ? rows.find(row => row.expense.id === id) ?? null : null);

    const lookups = useMemo(
        () => ({ categoryName, entityName, accountName, currencyCode }),
        [categoryName, entityName, accountName, currencyCode]
    );

    const ownershipRows = useMemo(() => rows.filter(row => matchesOwnership(row.expense, filters)), [rows, filters]);
    const counts = useMemo(() => countRecurringExpenses(ownershipRows, today), [ownershipRows, today]);
    const visibleRows = useMemo(
        () => sortRecurringExpenses(filterRecurringExpenses(rows, filters, lookups, today)),
        [rows, filters, lookups, today]
    );

    const entityOptions = useMemo(() => {
        const used = new Set(rows.map(row => row.expense.businessEntityId).filter(Boolean));
        return businessEntities
            .filter(entity => entity.isActive || used.has(entity.id))
            .sort((a, b) => a.name.localeCompare(b.name));
    }, [businessEntities, rows]);

    const filtersActive =
        filters.status !== "ALL" || filters.frequency !== "ALL" || filters.due !== "ALL" || filters.search.trim() !== "";

    function handleAction(action: RowAction, row: RecurringExpenseListRow) {
        switch (action) {
            case "VIEW":
                setViewingId(row.expense.id);
                break;
            case "EDIT":
                setEditing(row);
                setFormOpen(true);
                break;
            case "CHANGE_SCHEDULE":
                setSchedulingId(row.expense.id);
                break;
            case "RESUME":
                setResumingId(row.expense.id);
                break;
            case "PAUSE":
            case "COMPLETE":
            case "DISCONTINUE":
            case "DELETE":
                setPending({ action, row });
                break;
        }
    }

    const isBusinessScope = filters.scope === "BUSINESS";

    return (
        <div className="min-h-full bg-white">
            <div className="mx-auto w-full max-w-[1400px] px-4 py-6 sm:px-6 lg:px-8 lg:py-8">
                <PageHeader
                    title="Recurring Expenses"
                    subtitle="Expected payments that repeat - insurance, rent, subscriptions and fees - and each cycle's due date."
                    actions={
                        <button
                            type="button"
                            disabled={available !== true}
                            onClick={() => {
                                setEditing(null);
                                setFormOpen(true);
                            }}
                            data-testid="add-recurring-expense"
                            className="inline-flex h-9 items-center gap-2 whitespace-nowrap rounded-lg bg-slate-900 px-4 text-sm font-medium text-white shadow-sm transition-colors hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-50"
                        >
                            <Plus size={16} />
                            Add Recurring Expense
                        </button>
                    }
                />

                {loading && (
                    <div className="flex min-h-[240px] items-center justify-center">
                        <p className="text-sm text-slate-400">Loading recurring expenses...</p>
                    </div>
                )}

                {!loading && error && (
                    <div className="flex min-h-[240px] items-center justify-center">
                        <p className="text-sm text-red-500">{error}</p>
                    </div>
                )}

                {!loading && !error && available === false && (
                    <div className="rounded-2xl border border-dashed border-slate-200 bg-slate-50/50 px-6 py-12" data-testid="recurring-expenses-unavailable">
                        <EmptyState
                            title="Recurring Expenses isn't set up yet"
                            description="This database doesn't have the recurring expense tables yet. They arrive with a database update that hasn't been applied, so nothing can be added here for now."
                        />
                    </div>
                )}

                {!loading && !error && available === true && (
                    <div className="space-y-6">
                        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4" data-testid="recurring-expense-summary">
                            <SummaryCard label="Active" value={counts.active} icon={<Repeat size={18} />} tone="bg-emerald-50 text-emerald-700" testId="count-active" />
                            <SummaryCard label="Due in next 30 days" value={counts.dueNext30Days} icon={<CalendarClock size={18} />} tone="bg-blue-50 text-blue-700" testId="count-due-30" />
                            <SummaryCard label="Overdue cycles" value={counts.overdueCycles} icon={<AlertTriangle size={18} />} tone="bg-red-50 text-red-700" testId="count-overdue" />
                            <SummaryCard label="Paused" value={counts.paused} icon={<Pause size={18} />} tone="bg-amber-50 text-amber-700" testId="count-paused" />
                        </div>

                        {/* Filters */}
                        <div className="flex flex-wrap items-center justify-between gap-3" data-testid="recurring-expense-filters">
                            <div className="flex flex-wrap items-center gap-3">
                                <div role="tablist" aria-label="Ownership" className="inline-flex rounded-xl border border-slate-200 bg-slate-50 p-1">
                                    {SCOPES.map(scope => {
                                        const selected = filters.scope === scope.value;
                                        return (
                                            <button
                                                key={scope.value}
                                                type="button"
                                                role="tab"
                                                aria-selected={selected}
                                                data-scope={scope.value}
                                                onClick={() => setFilters(current => ({ ...current, scope: scope.value, entityId: ALL_ENTITIES }))}
                                                className={`h-8 rounded-lg px-4 text-sm font-medium transition-colors ${
                                                    selected ? "bg-white text-slate-900 shadow-sm" : "text-slate-500 hover:text-slate-800"
                                                }`}
                                            >
                                                {scope.label}
                                            </button>
                                        );
                                    })}
                                </div>

                                {isBusinessScope && (
                                    <select
                                        aria-label="Business Entity"
                                        data-testid="re-entity-filter"
                                        value={filters.entityId}
                                        onChange={event => setFilter("entityId", event.target.value)}
                                        className={`${FILTER_SELECT_CLASS} min-w-[200px]`}
                                    >
                                        <option value={ALL_ENTITIES}>All Business Entities</option>
                                        {entityOptions.map(entity => (
                                            <option key={entity.id} value={entity.id}>
                                                {entity.isActive ? entity.name : `${entity.name} (inactive)`}
                                            </option>
                                        ))}
                                    </select>
                                )}

                                <select
                                    aria-label="Status"
                                    data-testid="re-status-filter"
                                    value={filters.status}
                                    onChange={event => setFilter("status", event.target.value as StatusFilter)}
                                    className={FILTER_SELECT_CLASS}
                                >
                                    <option value="ALL">All statuses</option>
                                    {RECURRING_EXPENSE_STATUSES.map(status => (
                                        <option key={status} value={status}>
                                            {RECURRING_EXPENSE_STATUS_LABELS[status]}
                                        </option>
                                    ))}
                                </select>

                                <select
                                    aria-label="Frequency"
                                    data-testid="re-frequency-filter"
                                    value={filters.frequency}
                                    onChange={event => setFilter("frequency", event.target.value as FrequencyFilter)}
                                    className={FILTER_SELECT_CLASS}
                                >
                                    <option value="ALL">All frequencies</option>
                                    {RECURRENCE_FREQUENCIES.map(frequency => (
                                        <option key={frequency} value={frequency}>
                                            {RECURRING_FREQUENCY_LABELS[frequency]}
                                        </option>
                                    ))}
                                </select>

                                <select
                                    aria-label="Due"
                                    data-testid="re-due-filter"
                                    value={filters.due}
                                    onChange={event => setFilter("due", event.target.value as DueFilter)}
                                    className={FILTER_SELECT_CLASS}
                                >
                                    {(Object.keys(DUE_FILTER_LABELS) as DueFilter[]).map(due => (
                                        <option key={due} value={due}>
                                            {DUE_FILTER_LABELS[due]}
                                        </option>
                                    ))}
                                </select>
                            </div>

                            <div className="flex h-10 w-full items-center gap-2 rounded-xl border border-slate-200 bg-slate-50 px-3 transition-all focus-within:border-slate-300 focus-within:bg-white focus-within:shadow-sm sm:w-[300px]">
                                <Search size={16} className="shrink-0 text-slate-400" />
                                <input
                                    type="search"
                                    aria-label="Search recurring expenses"
                                    data-testid="re-search"
                                    value={filters.search}
                                    onChange={event => setFilter("search", event.target.value)}
                                    placeholder="Search recurring expenses..."
                                    className="w-full bg-transparent text-sm text-slate-700 outline-none placeholder:text-slate-400"
                                />
                            </div>
                        </div>

                        {rows.length === 0 ? (
                            <div className="rounded-2xl border border-dashed border-slate-200 bg-slate-50/50 px-6 py-12" data-testid="recurring-expenses-empty">
                                <EmptyState
                                    title="No recurring expenses yet"
                                    description="Add the payments you make on a schedule - insurance premiums, rent, subscriptions - to see what is due and when."
                                />
                            </div>
                        ) : visibleRows.length === 0 ? (
                            <div className="rounded-2xl border border-dashed border-slate-200 px-6 py-10 text-center" data-testid="recurring-expenses-no-match">
                                <p className="text-sm text-slate-500">No recurring expenses match these filters.</p>
                                <button
                                    type="button"
                                    onClick={() => setFilters(DEFAULT_RECURRING_EXPENSE_FILTERS)}
                                    className="mt-3 inline-flex items-center gap-1.5 text-sm font-medium text-slate-700 underline underline-offset-2 hover:text-slate-900"
                                >
                                    <X size={14} /> Clear filters
                                </button>
                            </div>
                        ) : (
                            <>
                                <RecurringExpenseTable
                                    rows={visibleRows}
                                    today={today}
                                    formatAmount={formatAmount}
                                    categoryName={categoryName}
                                    entityName={entityName}
                                    onAction={handleAction}
                                />
                                <p className="text-xs text-slate-500" data-testid="re-showing">
                                    Showing {visibleRows.length} of {rows.length} recurring {rows.length === 1 ? "expense" : "expenses"}
                                    {filtersActive || filters.scope !== "ALL" ? " (filtered)" : ""}.
                                </p>
                            </>
                        )}
                    </div>
                )}
            </div>

            <RecurringExpenseFormDialog
                editing={editing}
                open={formOpen}
                service={service}
                currencies={currencies}
                defaultCurrencyId={defaultCurrencyId}
                today={today}
                onOpenChange={setFormOpen}
                onSaved={refresh}
                onChangeSchedule={row => {
                    setFormOpen(false);
                    setSchedulingId(row.expense.id);
                }}
            />

            <RecurringExpenseDetailsDialog
                row={rowById(viewingId)}
                today={today}
                formatAmount={formatAmount}
                names={{ category: categoryName, entity: entityName, account: accountName }}
                onOpenChange={open => {
                    if (!open) {
                        setViewingId(null);
                        setPaymentsOccurrenceId(null);
                    }
                }}
                onOpenPayments={occurrenceId => setPaymentsOccurrenceId(occurrenceId)}
            />

            <OccurrencePaymentsDialog
                target={(() => {
                    const viewing = rowById(viewingId);
                    return viewing && paymentsOccurrenceId ? { expense: viewing.expense, occurrenceId: paymentsOccurrenceId } : null;
                })()}
                service={service}
                today={today}
                formatAmount={formatAmount}
                currencyCode={currencyCode}
                onOpenChange={open => !open && setPaymentsOccurrenceId(null)}
                onChanged={refresh}
            />

            <ChangeScheduleDialog
                row={rowById(schedulingId)}
                service={service}
                today={today}
                formatAmount={formatAmount}
                onOpenChange={open => !open && setSchedulingId(null)}
                onSaved={refresh}
            />

            <ResumeRecurringExpenseDialog
                row={rowById(resumingId)}
                service={service}
                today={today}
                onOpenChange={open => !open && setResumingId(null)}
                onSaved={refresh}
            />

            <RecurringExpenseActionDialog
                pending={pending}
                service={service}
                today={today}
                onOpenChange={open => !open && setPending(null)}
                onDone={refresh}
            />
        </div>
    );
}
