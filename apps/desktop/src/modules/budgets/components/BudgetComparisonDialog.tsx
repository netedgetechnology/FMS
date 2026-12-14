import { useMemo, useState, type ReactNode } from "react";
import { Minus, TrendingDown, TrendingUp } from "lucide-react";

import {
    Dialog,
    DialogContent,
    DialogDescription,
    DialogHeader,
    DialogTitle,
} from "@/components/ui/dialog";
import { addMonths, startOfMonth, useMoneyFormatter } from "@/core/formatting";

import {
    BUDGET_COMPARISON_MODE_LABELS,
    compareBudgetSpending,
    formatBudgetPeriodRange,
    formatPercentUsed,
    resolveBudgetComparisonSpans,
    type BudgetComparisonFigures,
    type BudgetComparisonMode,
    type BudgetComparisonResult,
    type BudgetComparisonRow,
    type BudgetStatusKey,
    type CompareBudgetSpendingInput,
} from "../services";

// ---------------------------------------------------------------------
// Phase B4 - historical comparisons. Opened from the Budgets page so the
// page itself is not crowded; it reuses the page's already-loaded
// inputs, so its figures are the page's own (see budgetComparison.ts).
// ---------------------------------------------------------------------

export interface BudgetComparisonDialogProps {
    open: boolean;
    onOpenChange: (open: boolean) => void;
    /** The month the comparison starts from (the page's selected month). */
    initialMonth: Date;
    /** The Budgets page's engine inputs, names and currencies. */
    input: Omit<CompareBudgetSpendingInput, "spans">;
}

type Breakdown = "budgets" | "categories" | "entities";

const BREAKDOWN_LABELS: Record<Breakdown, string> = {
    budgets: "Budgets",
    categories: "Categories",
    entities: "Entities",
};

const STATUS_CLASSES: Record<BudgetStatusKey, string> = {
    over: "bg-red-50 text-red-700",
    approaching: "bg-amber-50 text-amber-700",
    "on-track": "bg-emerald-50 text-emerald-700",
    "no-spending": "bg-slate-100 text-slate-500",
};

/** "YYYY-MM" for a month input. */
function monthValue(date: Date): string {
    return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}`;
}

/** A month input's value back to the first of that month (null if empty). */
function parseMonth(value: string): Date | null {
    const match = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(value);

    return match ? new Date(Number(match[1]), Number(match[2]) - 1, 1) : null;
}

function ToggleGroup<T extends string>({
    label,
    value,
    options,
    onChange,
}: {
    label: string;
    value: T;
    options: Record<T, string>;
    onChange: (value: T) => void;
}) {
    return (
        <div role="group" aria-label={label} className="inline-flex flex-wrap items-center rounded-lg border border-slate-200 bg-white p-0.5">
            {(Object.keys(options) as T[]).map(option => (
                <button
                    key={option}
                    type="button"
                    aria-pressed={value === option}
                    onClick={() => onChange(option)}
                    className={
                        "h-8 rounded-md px-3 text-sm font-medium transition-colors " +
                        (value === option ? "bg-slate-900 text-white" : "text-slate-600 hover:bg-slate-50 hover:text-slate-900")
                    }
                >
                    {options[option]}
                </button>
            ))}
        </div>
    );
}

function MonthInput({ label, value, onChange }: { label: string; value: Date; onChange: (value: Date) => void }) {
    return (
        <label className="flex items-center gap-2 text-xs font-medium text-slate-500">
            {label}
            <input
                type="month"
                value={monthValue(value)}
                onChange={event => {
                    const next = parseMonth(event.target.value);

                    if (next) {
                        onChange(next);
                    }
                }}
                className="h-9 rounded-lg border border-slate-300 bg-white px-2 text-sm text-slate-700 outline-none focus:border-slate-500"
            />
        </label>
    );
}

function Th({ children, align = "left" }: { children: ReactNode; align?: "left" | "right" }) {
    return (
        <th className={"px-3 py-2.5 text-xs font-semibold uppercase tracking-wide text-slate-500 " + (align === "right" ? "text-right" : "text-left")}>
            {children}
        </th>
    );
}

/** Spending up is shown as unfavourable, down as favourable. */
function Performance({ row }: { row: BudgetComparisonRow }) {
    if (row.performance === "none") {
        return <span className="text-xs text-slate-400">—</span>;
    }

    const Icon = row.performance === "better" ? TrendingDown : row.performance === "worse" ? TrendingUp : Minus;
    const tone =
        row.performance === "better" ? "text-emerald-700" : row.performance === "worse" ? "text-red-700" : "text-slate-500";
    const text = row.performance === "better" ? "Better" : row.performance === "worse" ? "Worse" : "No change";

    return (
        <span className={"inline-flex items-center gap-1 text-xs font-medium " + tone} data-performance={row.performance}>
            <Icon size={14} />
            {text}
        </span>
    );
}

function ComparisonTable({
    rows,
    result,
    money,
    nameHeading,
}: {
    rows: BudgetComparisonRow[];
    result: BudgetComparisonResult;
    money: (value: number) => string;
    nameHeading: string;
}) {
    const signedMoney = (value: number) => (value > 0 ? `+${money(value)}` : value < 0 ? `−${money(-value)}` : money(0));
    const side = (figures: BudgetComparisonFigures | null) =>
        figures ? (
            <>
                <td className="px-3 py-3 text-right tabular-nums text-slate-700">{money(figures.budgetAmount)}</td>
                <td className="px-3 py-3 text-right tabular-nums text-slate-900">{money(figures.actualAmount)}</td>
                <td className="px-3 py-3 text-right tabular-nums text-slate-500">
                    {formatPercentUsed(figures.percentageUsed, figures.budgetAmount)}
                </td>
            </>
        ) : (
            <td colSpan={3} className="px-3 py-3 text-center text-xs text-slate-400">
                No period
            </td>
        );

    return (
        <div className="overflow-x-auto rounded-xl border border-slate-100">
            <table className="w-full min-w-[980px] text-sm">
                <thead>
                    <tr className="border-b border-slate-100 bg-slate-50/70">
                        <Th>{nameHeading}</Th>
                        <th colSpan={3} className="px-3 pt-2.5 text-center text-xs font-semibold text-slate-700">
                            {result.spans.previous.label}
                        </th>
                        <th colSpan={3} className="px-3 pt-2.5 text-center text-xs font-semibold text-slate-700">
                            {result.spans.current.label}
                        </th>
                        <th colSpan={4} />
                    </tr>
                    <tr className="border-b border-slate-100 bg-slate-50/70">
                        <Th> </Th>
                        <Th align="right">Budgeted</Th>
                        <Th align="right">Actual</Th>
                        <Th align="right">Used</Th>
                        <Th align="right">Budgeted</Th>
                        <Th align="right">Actual</Th>
                        <Th align="right">Used</Th>
                        <Th align="right">Change</Th>
                        <Th align="right">Remaining</Th>
                        <Th>Status</Th>
                        <Th>Trend</Th>
                    </tr>
                </thead>

                <tbody>
                    {rows.map(row => (
                        <tr
                            key={row.key}
                            data-comparison-row={row.kind}
                            className={"border-b border-slate-100 last:border-0 " + (row.kind === "total" ? "bg-slate-50/50 font-medium" : "")}
                        >
                            <td className="px-3 py-3 align-top">
                                <div className="font-medium text-slate-900">
                                    {row.label}
                                    {!row.isActive && (
                                        <span className="ml-2 rounded-full bg-slate-100 px-2 py-0.5 text-[11px] font-medium text-slate-500">
                                            Inactive
                                        </span>
                                    )}
                                </div>
                                {row.detail && <div className="text-xs text-slate-400">{row.detail}</div>}
                                {row.kind === "budget" && row.current?.periodStart && (row.current.periodCount ?? 0) > 0 && (
                                    <div className="text-xs text-slate-400">
                                        {formatBudgetPeriodRange({ start: row.current.periodStart, end: row.current.periodEnd })}
                                    </div>
                                )}
                            </td>
                            {side(row.previous)}
                            {side(row.current)}
                            <td className="px-3 py-3 text-right tabular-nums">
                                {row.actualChange === null ? (
                                    <span className="text-slate-400">—</span>
                                ) : (
                                    <>
                                        <div className={row.actualChange > 0 ? "text-red-700" : row.actualChange < 0 ? "text-emerald-700" : "text-slate-600"}>
                                            {signedMoney(row.actualChange)}
                                        </div>
                                        <div className="text-xs text-slate-400">
                                            {row.actualChangePercent === null
                                                ? "—"
                                                : `${row.actualChangePercent > 0 ? "+" : ""}${row.actualChangePercent.toFixed(1)}%`}
                                        </div>
                                    </>
                                )}
                            </td>
                            <td className="px-3 py-3 text-right tabular-nums">
                                {row.current ? (
                                    <span className={row.current.remainingAmount < 0 ? "text-red-700" : "text-slate-700"}>
                                        {money(row.current.remainingAmount)}
                                    </span>
                                ) : (
                                    <span className="text-slate-400">—</span>
                                )}
                            </td>
                            <td className="px-3 py-3">
                                {row.current?.statusKey ? (
                                    <span
                                        className={
                                            "inline-flex rounded-full px-2 py-0.5 text-xs font-medium " +
                                            (row.isActive ? STATUS_CLASSES[row.current.statusKey] : "bg-slate-100 text-slate-500")
                                        }
                                    >
                                        {row.current.statusLabel}
                                    </span>
                                ) : row.current?.overBudget ? (
                                    <span className="inline-flex rounded-full bg-red-50 px-2 py-0.5 text-xs font-medium text-red-700">Over budget</span>
                                ) : (
                                    <span className="text-xs text-slate-400">—</span>
                                )}
                            </td>
                            <td className="px-3 py-3">
                                <Performance row={row} />
                            </td>
                        </tr>
                    ))}
                </tbody>
            </table>
        </div>
    );
}

export function BudgetComparisonDialog({ open, onOpenChange, initialMonth, input }: BudgetComparisonDialogProps) {
    const formatMoney = useMoneyFormatter();

    const [mode, setMode] = useState<BudgetComparisonMode>("month-vs-previous");
    const [anchor, setAnchor] = useState<Date>(() => startOfMonth(initialMonth));
    const [breakdown, setBreakdown] = useState<Breakdown>("budgets");
    // Custom: the three months to the anchor, against the three before.
    const [custom, setCustom] = useState(() => {
        const end = startOfMonth(initialMonth);

        return {
            current: { start: addMonths(end, -2), end },
            previous: { start: addMonths(end, -5), end: addMonths(end, -3) },
        };
    });

    const spans = useMemo(
        () => resolveBudgetComparisonSpans(mode, anchor, custom),
        [mode, anchor, custom]
    );

    const results = useMemo(
        () => (open ? compareBudgetSpending({ ...input, spans }) : []),
        [open, input, spans]
    );

    return (
        <Dialog open={open} onOpenChange={onOpenChange}>
            <DialogContent
                showCloseButton
                className="flex w-[1180px] max-w-[calc(100vw-48px)] max-h-[calc(100vh-48px)] flex-col gap-0 overflow-hidden rounded-[28px] border border-slate-100 bg-white p-0 shadow-lg"
            >
                <DialogHeader className="px-7 pb-5 pt-6">
                    <DialogTitle className="text-xl font-semibold tracking-tight text-slate-900">Compare budget periods</DialogTitle>
                    <DialogDescription className="mt-1 text-sm text-slate-500">
                        Budgeted against actual for two periods. Each period uses the budget amount and alert threshold that applied to it;
                        quarterly and yearly budgets are measured over their whole periods.
                    </DialogDescription>
                </DialogHeader>

                <div className="flex flex-wrap items-center gap-3 border-t border-slate-100 px-7 py-4" data-testid="budget-comparison-controls">
                    <ToggleGroup label="Comparison" value={mode} options={BUDGET_COMPARISON_MODE_LABELS} onChange={setMode} />

                    {mode === "custom" ? (
                        <div className="flex flex-wrap items-center gap-3">
                            <MonthInput label="Period from" value={custom.current.start} onChange={start => setCustom(c => ({ ...c, current: { ...c.current, start } }))} />
                            <MonthInput label="to" value={custom.current.end} onChange={end => setCustom(c => ({ ...c, current: { ...c.current, end } }))} />
                            <MonthInput label="Compare with" value={custom.previous.start} onChange={start => setCustom(c => ({ ...c, previous: { ...c.previous, start } }))} />
                            <MonthInput label="to" value={custom.previous.end} onChange={end => setCustom(c => ({ ...c, previous: { ...c.previous, end } }))} />
                        </div>
                    ) : (
                        <MonthInput label={mode.startsWith("quarter") ? "Quarter of" : mode.startsWith("year") ? "Year of" : "Month"} value={anchor} onChange={setAnchor} />
                    )}
                </div>

                <div className="flex flex-wrap items-center justify-between gap-3 border-t border-slate-100 px-7 py-3">
                    <p className="text-sm text-slate-600" data-testid="budget-comparison-spans">
                        <span className="font-semibold text-slate-900">{spans.current.label}</span> compared with{" "}
                        <span className="font-semibold text-slate-900">{spans.previous.label}</span>
                    </p>
                    <ToggleGroup label="Breakdown" value={breakdown} options={BREAKDOWN_LABELS} onChange={setBreakdown} />
                </div>

                <div className="min-h-0 flex-1 space-y-6 overflow-y-auto border-t border-slate-100 px-7 py-6">
                    {results.length === 0 && (
                        <p className="py-8 text-center text-sm text-slate-500">No budgets have a period in either of these periods.</p>
                    )}

                    {results.map(result => {
                        const money = (value: number) => formatMoney(value, result.currencyCode ?? undefined);
                        const rows =
                            breakdown === "budgets"
                                ? result.budgets
                                : breakdown === "categories"
                                  ? result.categories
                                  : result.entities;

                        return (
                            <section key={result.currencyId} className="space-y-3">
                                {results.length > 1 && <h3 className="text-sm font-semibold text-slate-900">{result.currencyCode ?? result.currencyId}</h3>}

                                <ComparisonTable
                                    rows={[result.total, ...rows]}
                                    result={result}
                                    money={money}
                                    nameHeading={BREAKDOWN_LABELS[breakdown]}
                                />

                                <p className="text-xs text-slate-400">
                                    Totals and category / entity rows cover category budgets and count each expense once, even when a parent
                                    budget includes a subcategory that has its own budget. All-category budgets and inactive budgets are shown as
                                    budget rows only. Trend compares the share of the budget used.
                                </p>
                            </section>
                        );
                    })}
                </div>
            </DialogContent>
        </Dialog>
    );
}
