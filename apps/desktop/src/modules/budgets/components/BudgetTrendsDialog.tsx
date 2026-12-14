import { useMemo, useState, type ReactNode } from "react";
import {
    Bar,
    BarChart,
    CartesianGrid,
    ComposedChart,
    Line,
    ResponsiveContainer,
    Tooltip,
    XAxis,
    YAxis,
} from "recharts";

import {
    Dialog,
    DialogContent,
    DialogDescription,
    DialogHeader,
    DialogTitle,
} from "@/components/ui/dialog";
import { startOfMonth, useMoneyFormatter } from "@/core/formatting";

import {
    computeBudgetPeriodTrend,
    computeMonthlySpendingTrend,
    filterBudgetsForTrend,
    formatPercentUsed,
    PERSONAL_FINANCE_LABEL,
    resolveBudgetCurrencyScopes,
    resolveBudgetEntityLabel,
    UNKNOWN_CATEGORY_LABEL,
    type BudgetStatusKey,
    type CompareBudgetSpendingInput,
} from "../services";

// ---------------------------------------------------------------------
// Phase B5 - budget trends and charts. Opened from the Budgets page; it
// reuses the page's already-loaded inputs, and every figure comes from
// the shared engine (see budgetTrends.ts). Read-only.
//
// Colours: categorical slots validated for both charts (blue / orange /
// aqua - see the dataviz palette check); status keeps the page's own
// status chips, always with a text label.
// ---------------------------------------------------------------------

export interface BudgetTrendsDialogProps {
    open: boolean;
    onOpenChange: (open: boolean) => void;
    /** The month the window ends with (the page's selected month). */
    initialMonth: Date;
    /** The Budgets page's engine inputs, names and currencies. */
    input: Omit<CompareBudgetSpendingInput, "spans">;
}

const SERIES = {
    budgeted: "#2a78d6",
    actual: "#eb6834",
    notCovered: "#1baf7a",
    alert: "#475569",
};

const WINDOW_OPTIONS = { 6: "6 months", 12: "12 months", 24: "24 months" } as const;
type WindowMonths = keyof typeof WINDOW_OPTIONS;

const STATUS_CLASSES: Record<BudgetStatusKey, string> = {
    over: "bg-red-50 text-red-700",
    approaching: "bg-amber-50 text-amber-700",
    "on-track": "bg-emerald-50 text-emerald-700",
    "no-spending": "bg-slate-100 text-slate-500",
};

const TOOLTIP_STYLE = {
    border: "1px solid #E2E8F0",
    borderRadius: 12,
    boxShadow: "0 12px 30px rgba(15,23,42,.08)",
    background: "#FFFFFF",
};

function monthValue(date: Date): string {
    return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}`;
}

function Select({
    label,
    value,
    options,
    onChange,
}: {
    label: string;
    value: string;
    options: { value: string; label: string }[];
    onChange: (value: string) => void;
}) {
    return (
        <label className="flex items-center gap-2 text-xs font-medium text-slate-500">
            {label}
            <select
                value={value}
                onChange={event => onChange(event.target.value)}
                className="h-9 max-w-[220px] rounded-lg border border-slate-300 bg-white px-2 text-sm text-slate-700 outline-none focus:border-slate-500"
            >
                {options.map(option => (
                    <option key={option.value} value={option.value}>
                        {option.label}
                    </option>
                ))}
            </select>
        </label>
    );
}

function LegendItem({ color, label, line = false }: { color: string; label: string; line?: boolean }) {
    return (
        <span className="flex items-center gap-2 text-xs text-slate-600">
            {line ? (
                <span className="h-0 w-4 border-t-2 border-dashed" style={{ borderColor: color }} />
            ) : (
                <span className="h-2.5 w-2.5 rounded-sm" style={{ backgroundColor: color }} />
            )}
            {label}
        </span>
    );
}

function Section({ title, description, legend, children }: { title: string; description: string; legend: ReactNode; children: ReactNode }) {
    return (
        <section className="space-y-3 rounded-2xl border border-slate-100 p-5">
            <div className="flex flex-wrap items-start justify-between gap-3">
                <div>
                    <h3 className="text-sm font-semibold text-slate-900">{title}</h3>
                    <p className="mt-0.5 text-xs text-slate-500">{description}</p>
                </div>
                <div className="flex flex-wrap items-center gap-4">{legend}</div>
            </div>
            {children}
        </section>
    );
}

function Td({ children, align = "right" }: { children: ReactNode; align?: "left" | "right" }) {
    return <td className={"px-3 py-2 tabular-nums " + (align === "right" ? "text-right" : "text-left")}>{children}</td>;
}

function Th({ children, align = "right" }: { children: ReactNode; align?: "left" | "right" }) {
    return (
        <th className={"px-3 py-2 text-xs font-semibold uppercase tracking-wide text-slate-500 " + (align === "right" ? "text-right" : "text-left")}>
            {children}
        </th>
    );
}

export function BudgetTrendsDialog({ open, onOpenChange, initialMonth, input }: BudgetTrendsDialogProps) {
    const formatMoney = useMoneyFormatter();

    // Currencies of the budgets (default currency first); never mixed.
    const currencyIds = useMemo(
        () => (input.budgets.length > 0 ? resolveBudgetCurrencyScopes(input.budgets, input.currencies, input.appDefaultCurrencyCode) : []),
        [input.budgets, input.currencies, input.appDefaultCurrencyCode]
    );

    const [currencyId, setCurrencyId] = useState<string>(() => currencyIds[0] ?? "");
    const [entity, setEntity] = useState("all");
    const [categoryId, setCategoryId] = useState("all");
    const [months, setMonths] = useState<WindowMonths>(12);
    const [endMonth, setEndMonth] = useState<Date>(() => startOfMonth(initialMonth));
    const [budgetId, setBudgetId] = useState<string>("");

    const currencyCode = input.currencies.find(currency => currency.id === currencyId)?.code ?? null;
    const money = (value: number) => formatMoney(value, currencyCode ?? undefined);
    const axisMoney = (value: number) => (value === 0 ? money(0) : `${formatMoney(value / 1000, currencyCode ?? undefined)}k`);

    const inCurrency = useMemo(() => input.budgets.filter(budget => budget.currencyId === currencyId), [input.budgets, currencyId]);

    const entityOptions = useMemo(() => {
        const ids = [...new Set(inCurrency.map(budget => budget.businessEntityId ?? null))];

        return [
            { value: "all", label: "All entities" },
            ...ids
                .map(id => ({
                    value: id ?? "personal",
                    label: id ? resolveBudgetEntityLabel(id, input.businessEntityNameById ?? new Map()) : PERSONAL_FINANCE_LABEL,
                }))
                .sort((a, b) => a.label.localeCompare(b.label)),
        ];
    }, [inCurrency, input.businessEntityNameById]);

    const categoryOptions = useMemo(() => {
        const ids = [...new Set(inCurrency.map(budget => budget.categoryId).filter((id): id is string => id !== null))];

        return [
            { value: "all", label: "All categories" },
            ...ids
                .map(id => ({ value: id, label: input.categoryNameById.get(id) ?? UNKNOWN_CATEGORY_LABEL }))
                .sort((a, b) => a.label.localeCompare(b.label)),
        ];
    }, [inCurrency, input.categoryNameById]);

    const scoped = useMemo(
        () => filterBudgetsForTrend(input.budgets, { currencyId, entity, categoryId }),
        [input.budgets, currencyId, entity, categoryId]
    );
    const filtered = entity !== "all" || categoryId !== "all";

    const budgetOptions = useMemo(
        () =>
            [...scoped]
                .sort((a, b) => Number(b.isActive) - Number(a.isActive) || a.name.localeCompare(b.name))
                .map(budget => ({ value: budget.id, label: budget.isActive ? budget.name : `${budget.name} (inactive)` })),
        [scoped]
    );
    const selectedBudgetId = budgetOptions.some(option => option.value === budgetId) ? budgetId : budgetOptions[0]?.value ?? "";

    const { budgets: _budgets, currencies: _currencies, appDefaultCurrencyCode: _default, categoryNameById: _names, businessEntityNameById: _entities, ...engine } =
        input;

    const spending = useMemo(
        () =>
            open && currencyId
                ? computeMonthlySpendingTrend({ ...engine, budgets: scoped, currencyId, currencyCode, endMonth, months })
                : [],
        // `engine` is a fresh object each render; its parts are `input`'s.
        // eslint-disable-next-line react-hooks/exhaustive-deps
        [open, input, scoped, currencyId, currencyCode, endMonth, months]
    );

    const periods = useMemo(
        () =>
            open && selectedBudgetId
                ? computeBudgetPeriodTrend({ ...engine, budgets: input.budgets, budgetId: selectedBudgetId, endMonth, months, currencyCode })
                : [],
        // eslint-disable-next-line react-hooks/exhaustive-deps
        [open, input, selectedBudgetId, endMonth, months, currencyCode]
    );

    const coveredLabel = filtered ? "Covered by the selected budgets" : "Covered by budgets";
    const notCoveredLabel = filtered ? "Other spending" : "Not covered by a budget";

    return (
        <Dialog open={open} onOpenChange={onOpenChange}>
            <DialogContent
                showCloseButton
                className="flex w-[1100px] max-w-[calc(100vw-48px)] max-h-[calc(100vh-48px)] flex-col gap-0 overflow-hidden rounded-[28px] border border-slate-100 bg-white p-0 shadow-lg"
            >
                <DialogHeader className="px-7 pb-5 pt-6">
                    <DialogTitle className="text-xl font-semibold tracking-tight text-slate-900">Budget trends</DialogTitle>
                    <DialogDescription className="mt-1 text-sm text-slate-500">
                        Spending and budget performance over time. Each period uses the budget amount and alert threshold that applied to it.
                    </DialogDescription>
                </DialogHeader>

                {/* One filter row scopes both charts. */}
                <div className="flex flex-wrap items-center gap-3 border-t border-slate-100 px-7 py-4" data-testid="budget-trends-filters">
                    {currencyIds.length > 1 && (
                        <Select
                            label="Currency"
                            value={currencyId}
                            options={currencyIds.map(id => ({ value: id, label: input.currencies.find(c => c.id === id)?.code ?? id }))}
                            onChange={value => {
                                setCurrencyId(value);
                                setEntity("all");
                                setCategoryId("all");
                            }}
                        />
                    )}
                    <Select label="Entity" value={entity} options={entityOptions} onChange={setEntity} />
                    <Select label="Category" value={categoryId} options={categoryOptions} onChange={setCategoryId} />
                    <Select
                        label="Show"
                        value={String(months)}
                        options={Object.entries(WINDOW_OPTIONS).map(([value, label]) => ({ value, label }))}
                        onChange={value => setMonths(Number(value) as WindowMonths)}
                    />
                    <label className="flex items-center gap-2 text-xs font-medium text-slate-500">
                        Ending
                        <input
                            type="month"
                            value={monthValue(endMonth)}
                            onChange={event => {
                                const match = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(event.target.value);

                                if (match) {
                                    setEndMonth(new Date(Number(match[1]), Number(match[2]) - 1, 1));
                                }
                            }}
                            className="h-9 rounded-lg border border-slate-300 bg-white px-2 text-sm text-slate-700 outline-none focus:border-slate-500"
                        />
                    </label>
                </div>

                <div className="min-h-0 flex-1 space-y-6 overflow-y-auto border-t border-slate-100 px-7 py-6">
                    {!currencyId ? (
                        <p className="py-8 text-center text-sm text-slate-500">There are no budgets to chart yet.</p>
                    ) : (
                        <>
                            <Section
                                title="Monthly spending"
                                description="Each month's spending, and how much of it the category budgets cover. An expense covered by two budgets counts once."
                                legend={
                                    <>
                                        <LegendItem color={SERIES.actual} label={coveredLabel} />
                                        <LegendItem color={SERIES.notCovered} label={notCoveredLabel} />
                                    </>
                                }
                            >
                                <div className="h-[260px]" data-testid="budget-trends-spending-chart">
                                    <ResponsiveContainer width="100%" height="100%">
                                        <BarChart data={spending} margin={{ top: 8, left: 4, right: 8, bottom: 0 }}>
                                            <CartesianGrid stroke="#F1F5F9" vertical={false} />
                                            <XAxis dataKey="label" axisLine={false} tickLine={false} tickMargin={10} tick={{ fill: "#94A3B8", fontSize: 11 }} />
                                            <YAxis axisLine={false} tickLine={false} width={64} tickFormatter={axisMoney} tick={{ fill: "#94A3B8", fontSize: 11 }} />
                                            <Tooltip cursor={{ fill: "#F8FAFC" }} contentStyle={TOOLTIP_STYLE} formatter={value => money(Number(value ?? 0))} />
                                            <Bar dataKey="covered" name={coveredLabel} stackId="spend" fill={SERIES.actual} stroke="#FFFFFF" strokeWidth={2} maxBarSize={24} />
                                            <Bar dataKey="notCovered" name={notCoveredLabel} stackId="spend" fill={SERIES.notCovered} stroke="#FFFFFF" strokeWidth={2} maxBarSize={24} radius={[4, 4, 0, 0]} />
                                        </BarChart>
                                    </ResponsiveContainer>
                                </div>

                                <details className="text-sm">
                                    <summary className="cursor-pointer text-xs font-medium text-slate-500 hover:text-slate-900">Show as table</summary>
                                    <table className="mt-2 w-full">
                                        <thead>
                                            <tr className="border-b border-slate-100">
                                                <Th align="left">Month</Th>
                                                <Th>{coveredLabel}</Th>
                                                <Th>{notCoveredLabel}</Th>
                                                <Th>Total</Th>
                                            </tr>
                                        </thead>
                                        <tbody>
                                            {spending.map(point => (
                                                <tr key={point.month} className="border-b border-slate-50 last:border-0">
                                                    <Td align="left">{point.label}</Td>
                                                    <Td>{money(point.covered)}</Td>
                                                    <Td>{money(point.notCovered)}</Td>
                                                    <Td>{money(point.total)}</Td>
                                                </tr>
                                            ))}
                                        </tbody>
                                    </table>
                                </details>
                            </Section>

                            <Section
                                title="Budget performance"
                                description="Budgeted against actual for each of the budget's periods - months, its quarters or years, or its own dates - with the alert level that applied."
                                legend={
                                    <>
                                        <LegendItem color={SERIES.budgeted} label="Budgeted" />
                                        <LegendItem color={SERIES.actual} label="Actual" />
                                        <LegendItem color={SERIES.alert} label="Alert level" line />
                                    </>
                                }
                            >
                                {budgetOptions.length === 0 ? (
                                    <p className="py-6 text-center text-sm text-slate-500">No budgets match these filters.</p>
                                ) : (
                                    <>
                                        <Select label="Budget" value={selectedBudgetId} options={budgetOptions} onChange={setBudgetId} />

                                        {periods.length === 0 ? (
                                            <p className="py-6 text-center text-sm text-slate-500">This budget has no period in the selected months.</p>
                                        ) : (
                                            <>
                                                <div className="h-[260px]" data-testid="budget-trends-performance-chart">
                                                    <ResponsiveContainer width="100%" height="100%">
                                                        <ComposedChart data={periods} margin={{ top: 8, left: 4, right: 8, bottom: 0 }} barGap={2}>
                                                            <CartesianGrid stroke="#F1F5F9" vertical={false} />
                                                            <XAxis dataKey="label" axisLine={false} tickLine={false} tickMargin={10} tick={{ fill: "#94A3B8", fontSize: 11 }} />
                                                            <YAxis axisLine={false} tickLine={false} width={64} tickFormatter={axisMoney} tick={{ fill: "#94A3B8", fontSize: 11 }} />
                                                            <Tooltip cursor={{ fill: "#F8FAFC" }} contentStyle={TOOLTIP_STYLE} formatter={value => money(Number(value ?? 0))} />
                                                            <Bar dataKey="budgetAmount" name="Budgeted" fill={SERIES.budgeted} maxBarSize={24} radius={[4, 4, 0, 0]} />
                                                            <Bar dataKey="actualAmount" name="Actual" fill={SERIES.actual} maxBarSize={24} radius={[4, 4, 0, 0]} />
                                                            <Line
                                                                dataKey="alertAmount"
                                                                name="Alert level"
                                                                type="stepAfter"
                                                                stroke={SERIES.alert}
                                                                strokeWidth={2}
                                                                strokeDasharray="4 4"
                                                                dot={{ r: 4, fill: "#FFFFFF", stroke: SERIES.alert, strokeWidth: 2 }}
                                                            />
                                                        </ComposedChart>
                                                    </ResponsiveContainer>
                                                </div>

                                                <table className="w-full text-sm">
                                                    <thead>
                                                        <tr className="border-b border-slate-100">
                                                            <Th align="left">Period</Th>
                                                            <Th>Budgeted</Th>
                                                            <Th>Actual</Th>
                                                            <Th>Remaining</Th>
                                                            <Th>Used</Th>
                                                            <Th>Alert at</Th>
                                                            <Th align="left">Status</Th>
                                                        </tr>
                                                    </thead>
                                                    <tbody>
                                                        {periods.map(point => (
                                                            <tr key={point.periodStart} className="border-b border-slate-50 last:border-0">
                                                                <Td align="left">{point.label}</Td>
                                                                <Td>{money(point.budgetAmount)}</Td>
                                                                <Td>{money(point.actualAmount)}</Td>
                                                                <Td>
                                                                    <span className={point.remainingAmount < 0 ? "text-red-700" : ""}>{money(point.remainingAmount)}</span>
                                                                </Td>
                                                                <Td>{formatPercentUsed(point.percentageUsed, point.budgetAmount)}</Td>
                                                                <Td>{`${point.alertThreshold}%`}</Td>
                                                                <Td align="left">
                                                                    <span className={"inline-flex rounded-full px-2 py-0.5 text-xs font-medium " + STATUS_CLASSES[point.statusKey]}>
                                                                        {point.statusLabel}
                                                                    </span>
                                                                </Td>
                                                            </tr>
                                                        ))}
                                                    </tbody>
                                                </table>
                                            </>
                                        )}
                                    </>
                                )}
                            </Section>
                        </>
                    )}
                </div>
            </DialogContent>
        </Dialog>
    );
}
