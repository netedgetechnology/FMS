import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import {
    AlertTriangle,
    Building2,
    CheckCircle2,
    CircleDollarSign,
    Clock3,
    CreditCard,
    Handshake,
    Landmark,
    Lightbulb,
    ReceiptText,
    Percent,
    Scale,
    type LucideIcon,
} from "lucide-react";
import { Cell, Pie, PieChart, ResponsiveContainer } from "recharts";

import { useDisplaySettings, useMoneyFormatter } from "@/core/formatting";
import { LatestRequestGuard } from "@/core/async/LatestRequestGuard";
import { ViewFinancialPlanDialog } from "@/modules/financial-plans/components/ViewFinancialPlanDialog";
import type { FinancialPlan } from "@/modules/financial-plans/types";
import { ViewLoanDialog } from "@/modules/loans/components/ViewLoanDialog";
import type { Loan } from "@/modules/loans/types";

import {
    COMMITMENT_PERIOD_OPTIONS,
    MIXED_ENTITY_KEY,
    UNASSIGNED_ENTITY_KEY,
    UNCLASSIFIED_ENTITY_KEY,
    buildFinancialCommitments,
    formatCommitmentDate,
    formatCommitmentPercent,
    type CommitmentPeriodKey,
    type ExpenseStatus,
    type FinancialCommitmentsView,
} from "../../services/financialCommitments";
import {
    FinancialCommitmentsService,
    type FinancialCommitmentsData,
} from "../../services/FinancialCommitmentsService";
import { colorForIndex } from "../common/expensePalette";

// ---------------------------------------------------------------------
// Financial Commitments Overview - the last section of the Dashboard.
// Has its own period control (This Month / Quarter / FY / All Time),
// independent of the Dashboard date range, which it does not read or
// change. All figures come from buildFinancialCommitments (pure) over
// FinancialCommitmentsService (read-only); see financialCommitments.ts
// for the sources and the no-double-counting rules.
// ---------------------------------------------------------------------

const CARD =
    "rounded-3xl border border-slate-100 bg-white shadow-[0_6px_24px_rgba(15,23,42,0.05)]";

function BasisTag({ children }: { children: ReactNode }) {
    return (
        <span className="inline-flex shrink-0 items-center rounded-full bg-slate-100 px-2 py-0.5 text-[10.5px] font-semibold uppercase tracking-wide text-slate-500">
            {children}
        </span>
    );
}

function CardTitle({
    icon: Icon,
    title,
    subtitle,
    tag,
}: {
    icon: LucideIcon;
    title: string;
    subtitle?: string;
    tag?: ReactNode;
}) {
    return (
        <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="flex min-w-0 items-start gap-3">
                <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-slate-100 text-slate-600">
                    <Icon className="h-4 w-4" aria-hidden="true" />
                </div>
                <div className="min-w-0">
                    <h3 className="text-[15px] font-semibold text-slate-900">{title}</h3>
                    {subtitle && <p className="mt-0.5 text-[12px] text-slate-500">{subtitle}</p>}
                </div>
            </div>
            {tag}
        </div>
    );
}

function KpiTile({
    icon: Icon,
    label,
    value,
    caption,
    tone = "neutral",
    iconBackground,
    iconColor,
    children,
}: {
    icon: LucideIcon;
    label: string;
    value: string;
    caption: string;
    tone?: "neutral" | "warning";
    iconBackground: string;
    iconColor: string;
    children?: ReactNode;
}) {
    const warning = tone === "warning";
    return (
        <div
            className={`flex min-w-0 flex-col rounded-2xl border px-4 py-4 ${
                warning ? "border-amber-200 bg-amber-50/50" : "border-slate-100 bg-slate-50/60"
            }`}
        >
            <div className="flex items-center justify-between gap-2">
                <span className="truncate text-[12px] font-medium text-slate-500" title={label}>
                    {label}
                </span>
                <span
                    aria-hidden="true"
                    className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl"
                    style={{ backgroundColor: iconBackground, color: iconColor }}
                >
                    <Icon className="h-4 w-4" />
                </span>
            </div>
            <div
                className={`amount mt-2 whitespace-nowrap text-[19px] font-semibold leading-tight tracking-tight ${
                    warning ? "text-amber-700" : "text-slate-900"
                }`}
                title={value}
            >
                {value}
            </div>
            <div className={`mt-1 text-[11.5px] ${warning ? "text-amber-700/80" : "text-slate-400"}`}>
                {caption}
            </div>
            {children}
        </div>
    );
}

function ProgressBar({ percent, tone = "blue" }: { percent: number | null; tone?: "blue" | "green" }) {
    const width = percent === null ? 0 : Math.max(0, Math.min(100, percent));
    return (
        <div className="h-1.5 w-full overflow-hidden rounded-full bg-slate-100">
            <div
                className={`h-full rounded-full ${tone === "green" ? "bg-emerald-500" : "bg-blue-600"}`}
                style={{ width: `${width}%` }}
            />
        </div>
    );
}

const STATUS_STYLES: Record<ExpenseStatus, { label: string; className: string }> = {
    PAID: { label: "Paid", className: "border-emerald-200 bg-emerald-50 text-emerald-700" },
    PARTIAL: { label: "Partially paid", className: "border-blue-200 bg-blue-50 text-blue-700" },
    PENDING: { label: "Pending", className: "border-slate-200 bg-slate-50 text-slate-600" },
    OVERDUE: { label: "Overdue", className: "border-amber-200 bg-amber-50 text-amber-700" },
    NO_TARGET: { label: "No target", className: "border-slate-200 bg-white text-slate-500" },
    UNAVAILABLE: { label: "Unavailable", className: "border-slate-200 bg-white text-slate-500" },
};

function StatusBadge({ status }: { status: ExpenseStatus }) {
    const style = STATUS_STYLES[status];
    return (
        <span className={`inline-flex whitespace-nowrap rounded-full border px-2.5 py-0.5 text-[11.5px] font-medium ${style.className}`}>
            {style.label}
        </span>
    );
}

function rowKeyHandler(action: () => void) {
    return (event: KeyboardEvent<HTMLTableRowElement>) => {
        if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            action();
        }
    };
}

const TH = "px-4 py-2.5 text-[11px] font-semibold uppercase tracking-wide text-slate-500 whitespace-nowrap";
const TD = "px-4 py-3 text-[13px] whitespace-nowrap";

export function FinancialCommitmentsOverview() {
    const formatMoney = useMoneyFormatter();
    const { defaultCurrency } = useDisplaySettings();

    const [period, setPeriod] = useState<CommitmentPeriodKey>("ALL");
    const [data, setData] = useState<FinancialCommitmentsData | null>(null);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState<string | null>(null);
    const [viewLoan, setViewLoan] = useState<Loan | null>(null);
    const [viewPlan, setViewPlan] = useState<FinancialPlan | null>(null);
    const guard = useRef(new LatestRequestGuard());

    const load = useCallback(async () => {
        const requestId = guard.current.start();
        setError(null);
        try {
            const result = await new FinancialCommitmentsService().load(defaultCurrency);
            if (guard.current.isStale(requestId)) return;
            setData(result);
        } catch (err) {
            if (guard.current.isStale(requestId)) return;
            console.error("Failed to load financial commitments:", err);
            setData(null);
            setError(err instanceof Error ? err.message : "Failed to load financial commitments.");
        } finally {
            if (!guard.current.isStale(requestId)) setLoading(false);
        }
    }, [defaultCurrency]);

    useEffect(() => {
        void load();
    }, [load]);

    const view: FinancialCommitmentsView | null = useMemo(
        () => (data ? buildFinancialCommitments(data.input, period) : null),
        [data, period]
    );

    const loansById = useMemo(() => new Map((data?.loans ?? []).map(loan => [loan.id, loan])), [data]);
    const plansById = useMemo(() => new Map((data?.plans ?? []).map(plan => [plan.id, plan])), [data]);
    const planCurrency = useMemo(
        () => (viewPlan ? data?.currencies.find(currency => currency.id === viewPlan.currencyId) : undefined),
        [data, viewPlan]
    );

    // One colour per entity, shared by both entity summaries: debt order
    // first, then any entity that only has planned commitments.
    const entityColorMap = useMemo(() => {
        // Unassigned / Multiple entities are not real entities: neutral greys.
        const map = new Map<string, string>([
            [UNASSIGNED_ENTITY_KEY, "#94A3B8"],
            [MIXED_ENTITY_KEY, "#64748B"],
            [UNCLASSIFIED_ENTITY_KEY, "#CBD5E1"],
        ]);
        let next = 0;
        const assign = (key: string) => {
            if (!map.has(key)) map.set(key, colorForIndex(next++));
        };
        for (const row of view?.entityDebt.rows ?? []) assign(row.key);
        for (const row of view?.entityCommitments.rows ?? []) assign(row.key);
        return map;
    }, [view]);
    const entityColor = (key: string) => entityColorMap.get(key) ?? "#94A3B8";

    const money = (value: number | null) => (value === null ? "—" : formatMoney(value));
    const allTime = period === "ALL";
    const periodTag = view?.period.label ?? "";
    const periodRange =
        view && view.period.start && view.period.end
            ? `${formatCommitmentDate(view.period.start)} – ${formatCommitmentDate(view.period.end)}`
            : "Lifetime totals and current balances";

    return (
        <section
            id="financial-commitments-overview"
            aria-label="Financial Commitments Overview"
            className={`${CARD} p-5 sm:p-6`}
        >
            {/* Header */}
            <div className="flex flex-wrap items-start justify-between gap-4">
                <div className="flex min-w-0 items-start gap-3">
                    <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl bg-[#EEF4FF] text-[#2563EB]">
                        <Handshake className="h-5 w-5" aria-hidden="true" />
                    </div>
                    <div className="min-w-0">
                        <h2 className="text-[20px] font-bold text-slate-900">Financial Commitments Overview</h2>
                        <p className="mt-0.5 text-[13px] text-slate-500">
                            Loans, EMIs and planned expenses · {periodRange}
                        </p>
                    </div>
                </div>

                <div
                    role="radiogroup"
                    aria-label="Commitments period"
                    className="inline-flex flex-wrap rounded-xl border border-slate-200 bg-slate-50 p-1"
                >
                    {COMMITMENT_PERIOD_OPTIONS.map(option => {
                        const active = option.key === period;
                        return (
                            <button
                                key={option.key}
                                type="button"
                                role="radio"
                                aria-checked={active}
                                onClick={() => setPeriod(option.key)}
                                className={`rounded-lg px-3 py-1.5 text-[12.5px] font-medium transition-colors ${
                                    active
                                        ? "bg-white text-slate-900 shadow-sm"
                                        : "text-slate-500 hover:text-slate-800"
                                }`}
                            >
                                {option.label}
                            </button>
                        );
                    })}
                </div>
            </div>

            {loading && !view ? (
                <div className="mt-6 rounded-2xl border border-dashed border-slate-200 px-5 py-10 text-center text-[13px] text-slate-500">
                    Loading commitments…
                </div>
            ) : error && !view ? (
                <div className="mt-6 rounded-2xl border border-red-200 bg-red-50 px-5 py-4 text-[13px] text-red-700">
                    Unable to load financial commitments: {error}
                </div>
            ) : view ? (
                <>
                    {/* KPI strip */}
                    <div className="mt-5 grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-5">
                        <KpiTile
                            icon={CircleDollarSign}
                            label="Total Commitment"
                            value={formatMoney(view.kpis.totalCommitment)}
                            caption={allTime ? "Original principal + plan targets" : `EMIs due + plan targets · ${periodTag}`}
                            iconBackground="#EEF4FF"
                            iconColor="#2563EB"
                        />
                        <KpiTile
                            icon={CheckCircle2}
                            label="Total Paid"
                            value={formatMoney(view.kpis.totalPaid)}
                            caption={allTime ? "Principal repaid + plan spending" : `Paid against the above · ${periodTag}`}
                            iconBackground="#ECFDF3"
                            iconColor="#16A34A"
                        />
                        <KpiTile
                            icon={Clock3}
                            label="Total Pending"
                            value={formatMoney(view.kpis.totalPending)}
                            caption={allTime ? "Outstanding principal + unspent plans" : `Still unpaid · ${periodTag}`}
                            iconBackground="#FFF7ED"
                            iconColor="#EA580C"
                        />
                        <KpiTile
                            icon={AlertTriangle}
                            label="Overdue"
                            value={formatMoney(view.kpis.overdueAmount)}
                            caption={
                                view.kpis.overdueAmount > 0
                                    ? `${view.kpis.overdueEmiCount} EMI${view.kpis.overdueEmiCount === 1 ? "" : "s"}${
                                          view.kpis.overduePlanCount > 0
                                              ? ` · ${view.kpis.overduePlanCount} plan${view.kpis.overduePlanCount === 1 ? "" : "s"}`
                                              : ""
                                      } · as of today`
                                    : "Nothing overdue · as of today"
                            }
                            tone={view.kpis.overdueAmount > 0 ? "warning" : "neutral"}
                            iconBackground={view.kpis.overdueAmount > 0 ? "#FEF3C7" : "#F1F5F9"}
                            iconColor={view.kpis.overdueAmount > 0 ? "#D97706" : "#64748B"}
                        />
                        <KpiTile
                            icon={Percent}
                            label="Paid"
                            value={formatCommitmentPercent(view.kpis.paidPercent)}
                            caption="Total paid ÷ total commitment"
                            iconBackground="#F3E8FF"
                            iconColor="#7C3AED"
                        >
                            <div className="mt-2">
                                <ProgressBar percent={view.kpis.paidPercent} tone="green" />
                            </div>
                        </KpiTile>
                    </div>

                    {(view.excluded.otherCurrencyLoans > 0 || view.excluded.otherCurrencyPlans > 0) && (
                        <p className="mt-3 text-[12px] text-slate-500">
                            Not included (other currencies, never summed with {defaultCurrency}):{" "}
                            {view.excluded.otherCurrencyLoans > 0 && `${view.excluded.otherCurrencyLoans} loan(s)`}
                            {view.excluded.otherCurrencyLoans > 0 && view.excluded.otherCurrencyPlans > 0 && ", "}
                            {view.excluded.otherCurrencyPlans > 0 && `${view.excluded.otherCurrencyPlans} plan(s)`}.
                        </p>
                    )}

                    <div className="mt-5 grid grid-cols-1 gap-5 xl:grid-cols-12">
                        {/* Debt & Loan Summary */}
                        <div className={`${CARD} min-w-0 p-5 xl:col-span-12`}>
                            <CardTitle
                                icon={Landmark}
                                title="Debt & Loan Summary"
                                subtitle={
                                    allTime
                                        ? "Active term loans: original principal, principal repaid and outstanding principal"
                                        : `Active term loans: EMIs due ${periodTag.toLowerCase()} and what has been paid against them`
                                }
                                tag={<BasisTag>{allTime ? "Lifetime / current" : periodTag}</BasisTag>}
                            />

                            {view.debtRows.length === 0 ? (
                                <p className="mt-4 rounded-2xl border border-dashed border-slate-200 px-4 py-6 text-center text-[13px] text-slate-500">
                                    {allTime ? "No active term loans." : `No EMIs fall due ${periodTag.toLowerCase()}.`}
                                </p>
                            ) : (
                                <div className="mt-4 overflow-x-auto">
                                    <table className="w-full min-w-[640px] border-collapse">
                                        <thead>
                                            <tr className="border-b border-slate-100">
                                                <th className={`${TH} text-left`}>Lender / Debt</th>
                                                <th className={`${TH} text-right`}>{allTime ? "Original" : "EMIs due"}</th>
                                                <th className={`${TH} text-right`}>{allTime ? "Principal repaid" : "Paid"}</th>
                                                <th className={`${TH} text-right`}>{allTime ? "Outstanding" : "Unpaid"}</th>
                                                <th className={`${TH} w-[140px] text-left`}>Progress</th>
                                            </tr>
                                        </thead>
                                        <tbody>
                                            {view.debtRows.map(row => {
                                                const loan = loansById.get(row.loanId) ?? null;
                                                const open = () => loan && setViewLoan(loan);
                                                return (
                                                    <tr
                                                        key={row.loanId}
                                                        role="button"
                                                        tabIndex={0}
                                                        onClick={open}
                                                        onKeyDown={rowKeyHandler(open)}
                                                        className="cursor-pointer border-b border-slate-50 transition-colors hover:bg-slate-50 focus-visible:bg-slate-50 focus-visible:outline-none"
                                                        title="Open loan details"
                                                    >
                                                        <td className={`${TD} max-w-[240px]`}>
                                                            <div className="truncate font-medium text-slate-900">{row.name}</div>
                                                            <div className="truncate text-[11.5px] text-slate-500">
                                                                {row.loanType} · {row.entity.name}
                                                                {row.overdueCount > 0 && (
                                                                    <span className="ml-1 font-medium text-amber-700">
                                                                        · {row.overdueCount} overdue
                                                                    </span>
                                                                )}
                                                            </div>
                                                        </td>
                                                        <td className={`${TD} amount text-right text-slate-700`}>{formatMoney(row.total)}</td>
                                                        <td className={`${TD} amount text-right text-emerald-700`}>{formatMoney(row.paid)}</td>
                                                        <td className={`${TD} amount text-right font-semibold text-slate-900`}>{formatMoney(row.pending)}</td>
                                                        <td className={TD}>
                                                            <div className="flex items-center gap-2">
                                                                <div className="w-[80px]">
                                                                    <ProgressBar percent={row.progressPercent} />
                                                                </div>
                                                                <span className="amount text-[12px] text-slate-500">
                                                                    {formatCommitmentPercent(row.progressPercent)}
                                                                </span>
                                                            </div>
                                                        </td>
                                                    </tr>
                                                );
                                            })}
                                        </tbody>
                                        <tfoot>
                                            <tr className="bg-slate-50/80">
                                                <td className={`${TD} font-semibold text-slate-900`}>Total</td>
                                                <td className={`${TD} amount text-right font-semibold text-slate-900`}>{formatMoney(view.debtTotals.total)}</td>
                                                <td className={`${TD} amount text-right font-semibold text-emerald-700`}>{formatMoney(view.debtTotals.paid)}</td>
                                                <td className={`${TD} amount text-right font-semibold text-slate-900`}>{formatMoney(view.debtTotals.pending)}</td>
                                                <td className={TD}>
                                                    <span className="amount text-[12px] text-slate-500">
                                                        {formatCommitmentPercent(
                                                            view.debtTotals.total > 0
                                                                ? (view.debtTotals.paid / view.debtTotals.total) * 100
                                                                : null
                                                        )}
                                                    </span>
                                                </td>
                                            </tr>
                                        </tfoot>
                                    </table>
                                </div>
                            )}

                            {view.overdraftRows.length > 0 && (
                                <div className="mt-5">
                                    <div className="flex flex-wrap items-center justify-between gap-2">
                                        <h4 className="text-[13px] font-semibold text-slate-800">Overdrafts</h4>
                                        <BasisTag>Current balance</BasisTag>
                                    </div>
                                    <p className="mt-0.5 text-[11.5px] text-slate-500">
                                        Limit, amount used and available limit now. Not part of the totals above: an overdraft has no original amount or repayment schedule.
                                    </p>
                                    <div className="mt-2 overflow-x-auto">
                                        <table className="w-full min-w-[560px] border-collapse">
                                            <thead>
                                                <tr className="border-b border-slate-100">
                                                    <th className={`${TH} text-left`}>Overdraft</th>
                                                    <th className={`${TH} text-right`}>Sanctioned limit</th>
                                                    <th className={`${TH} text-right`}>Used</th>
                                                    <th className={`${TH} text-right`}>Available</th>
                                                    <th className={`${TH} w-[140px] text-left`}>Utilisation</th>
                                                </tr>
                                            </thead>
                                            <tbody>
                                                {view.overdraftRows.map(row => {
                                                    const loan = loansById.get(row.loanId) ?? null;
                                                    const open = () => loan && setViewLoan(loan);
                                                    return (
                                                        <tr
                                                            key={row.loanId}
                                                            role="button"
                                                            tabIndex={0}
                                                            onClick={open}
                                                            onKeyDown={rowKeyHandler(open)}
                                                            className="cursor-pointer border-b border-slate-50 transition-colors hover:bg-slate-50 focus-visible:bg-slate-50 focus-visible:outline-none"
                                                            title="Open overdraft details"
                                                        >
                                                            <td className={`${TD} max-w-[240px]`}>
                                                                <div className="truncate font-medium text-slate-900">{row.name}</div>
                                                                <div className="truncate text-[11.5px] text-slate-500">
                                                                    {row.entity.name}
                                                                    {row.drawingPower !== null && ` · DP ${formatMoney(row.drawingPower)}`}
                                                                </div>
                                                            </td>
                                                            <td className={`${TD} amount text-right text-slate-700`}>{formatMoney(row.limit)}</td>
                                                            <td className={`${TD} amount text-right font-semibold text-slate-900`}>
                                                                {row.unavailable ? "Unavailable" : formatMoney(row.used)}
                                                            </td>
                                                            <td className={`${TD} amount text-right text-slate-700`}>
                                                                {row.unavailable ? "—" : formatMoney(row.available)}
                                                            </td>
                                                            <td className={TD}>
                                                                <div className="flex items-center gap-2">
                                                                    <div className="w-[80px]">
                                                                        <ProgressBar percent={row.utilizationPercent} />
                                                                    </div>
                                                                    <span className="amount text-[12px] text-slate-500">
                                                                        {formatCommitmentPercent(row.utilizationPercent)}
                                                                    </span>
                                                                </div>
                                                            </td>
                                                        </tr>
                                                    );
                                                })}
                                            </tbody>
                                        </table>
                                    </div>
                                </div>
                            )}
                        </div>

                        {/* Other Expenses & Commitments */}
                        <div className={`${CARD} min-w-0 p-5 xl:col-span-12`}>
                            <CardTitle
                                icon={ReceiptText}
                                title="Other Expenses & Commitments"
                                subtitle="Active Expense Plans: plan target vs actual spending. Unspent amounts are planned, not spent."
                                tag={<BasisTag>{allTime ? "All active plans" : periodTag}</BasisTag>}
                            />

                            {view.expenseRows.length === 0 ? (
                                <p className="mt-4 rounded-2xl border border-dashed border-slate-200 px-4 py-6 text-center text-[13px] text-slate-500">
                                    No active Expense Plans{allTime ? "" : ` ${periodTag.toLowerCase()}`}. Create one under Financial Plans to track planned commitments here.
                                </p>
                            ) : (
                                <div className="mt-4 overflow-x-auto">
                                    <table className="w-full min-w-[680px] border-collapse">
                                        <thead>
                                            <tr className="border-b border-slate-100">
                                                <th className={`${TH} text-left`}>Description</th>
                                                <th className={`${TH} text-left`}>Entity</th>
                                                <th className={`${TH} text-right`}>Total</th>
                                                <th className={`${TH} text-right`}>Paid</th>
                                                <th className={`${TH} text-right`}>Pending</th>
                                                <th className={`${TH} text-left`}>Status</th>
                                            </tr>
                                        </thead>
                                        <tbody>
                                            {view.expenseRows.map(row => {
                                                const plan = plansById.get(row.planId) ?? null;
                                                const open = () => plan && setViewPlan(plan);
                                                return (
                                                    <tr
                                                        key={row.planId}
                                                        role="button"
                                                        tabIndex={0}
                                                        onClick={open}
                                                        onKeyDown={rowKeyHandler(open)}
                                                        className="cursor-pointer border-b border-slate-50 transition-colors hover:bg-slate-50 focus-visible:bg-slate-50 focus-visible:outline-none"
                                                        title="Open plan details"
                                                    >
                                                        <td className={`${TD} max-w-[220px]`}>
                                                            <div className="truncate font-medium text-slate-900">{row.name}</div>
                                                            <div className="truncate text-[11.5px] text-slate-500">
                                                                Paid: {row.basisLabel}
                                                                {row.endDate && ` · ends ${formatCommitmentDate(row.endDate)}`}
                                                            </div>
                                                        </td>
                                                        <td className={`${TD} max-w-[160px]`}>
                                                            <span className="inline-flex max-w-full items-center gap-1.5 truncate text-slate-700">
                                                                <Building2 className="h-3.5 w-3.5 shrink-0 text-slate-400" aria-hidden="true" />
                                                                <span className="truncate">{row.entity.name}</span>
                                                            </span>
                                                        </td>
                                                        <td className={`${TD} amount text-right text-slate-700`}>{money(row.total)}</td>
                                                        <td className={`${TD} amount text-right text-emerald-700`}>{money(row.paid)}</td>
                                                        <td className={`${TD} amount text-right font-semibold text-slate-900`}>{money(row.pending)}</td>
                                                        <td className={TD}>
                                                            <StatusBadge status={row.status} />
                                                        </td>
                                                    </tr>
                                                );
                                            })}
                                        </tbody>
                                        <tfoot>
                                            <tr className="bg-slate-50/80">
                                                <td className={`${TD} font-semibold text-slate-900`} colSpan={2}>Total</td>
                                                <td className={`${TD} amount text-right font-semibold text-slate-900`}>{formatMoney(view.expenseTotals.total)}</td>
                                                <td className={`${TD} amount text-right font-semibold text-emerald-700`}>{formatMoney(view.expenseTotals.paid)}</td>
                                                <td className={`${TD} amount text-right font-semibold text-slate-900`}>{formatMoney(view.expenseTotals.pending)}</td>
                                                <td className={TD} />
                                            </tr>
                                        </tfoot>
                                    </table>
                                </div>
                            )}
                        </div>

                        {/* Entity-wise Outstanding Debt (actual debt, current balances) */}
                        <div className={`${CARD} min-w-0 p-5 xl:col-span-7`}>
                            <EntityDebtSummary
                                view={view}
                                formatMoney={formatMoney}
                                colorFor={entityColor}
                            />
                        </div>

                        {/* Entity-wise Pending Commitments (planned spending, Expense Plans) */}
                        <div className={`${CARD} min-w-0 p-5 xl:col-span-5`}>
                            <EntityCommitmentsSummary
                                view={view}
                                formatMoney={formatMoney}
                                colorFor={entityColor}
                                periodTag={allTime ? "All active plans" : periodTag}
                                emptyText={`No active Expense Plans${allTime ? "" : ` ${periodTag.toLowerCase()}`}. Create one under Financial Plans to track planned commitments here.`}
                            />
                        </div>

                        {/* Key Insights */}
                        <div className={`${CARD} min-w-0 p-5 xl:col-span-12`}>
                            <CardTitle
                                icon={Lightbulb}
                                title="Key Insights"
                                subtitle="Actual debt and planned spending are shown separately and never added together."
                            />
                            <ul className="mt-4 grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3">
                                <Insight
                                    icon={CheckCircle2}
                                    iconBackground="#ECFDF3"
                                    iconColor="#16A34A"
                                    title="Principal repaid"
                                    tag="Lifetime"
                                    value={formatMoney(view.insights.principalRepaid)}
                                    detail={`${formatCommitmentPercent(view.insights.repaymentPercent)} of original term-loan principal · interest paid ${formatMoney(view.insights.interestPaid)} shown separately`}
                                />
                                <Insight
                                    icon={Landmark}
                                    iconBackground="#EEF4FF"
                                    iconColor="#2563EB"
                                    title="Outstanding term-loan principal"
                                    tag="Current"
                                    value={formatMoney(view.insights.termOutstanding)}
                                    detail="Principal still owed on active term loans"
                                />
                                <Insight
                                    icon={CreditCard}
                                    iconBackground="#EEF4FF"
                                    iconColor="#2563EB"
                                    title="Overdraft currently used"
                                    tag="Current"
                                    value={formatMoney(view.insights.overdraftUsed)}
                                    detail="Balance drawn now; not a repayment schedule"
                                />
                                <Insight
                                    icon={Scale}
                                    iconBackground="#0F172A"
                                    iconColor="#FFFFFF"
                                    title="Total outstanding debt"
                                    tag="Current"
                                    emphasis
                                    value={formatMoney(view.insights.outstandingDebt)}
                                    detail="Term-loan principal + overdraft used"
                                />
                                <Insight
                                    icon={ReceiptText}
                                    iconBackground="#F5F3FF"
                                    iconColor="#7C3AED"
                                    title="Remaining planned commitments"
                                    tag={allTime ? "Active plans" : periodTag}
                                    value={formatMoney(view.insights.otherPending)}
                                    detail="Expense Plan targets not yet spent: planned, not debt"
                                />
                                <Insight
                                    icon={AlertTriangle}
                                    iconBackground={view.insights.overdueAmount > 0 ? "#FEF3C7" : "#F1F5F9"}
                                    iconColor={view.insights.overdueAmount > 0 ? "#D97706" : "#64748B"}
                                    title="Overdue"
                                    tag="As of today"
                                    warning={view.insights.overdueAmount > 0}
                                    value={formatMoney(view.insights.overdueAmount)}
                                    detail={
                                        view.insights.overdueAmount > 0
                                            ? `${view.insights.overdueEmiCount} overdue EMI${view.insights.overdueEmiCount === 1 ? "" : "s"}${
                                                  view.kpis.overduePlanCount > 0
                                                      ? ` · ${view.kpis.overduePlanCount} ended plan${view.kpis.overduePlanCount === 1 ? "" : "s"} not fully spent`
                                                      : ""
                                              }`
                                            : "No overdue EMIs"
                                    }
                                />
                            </ul>
                        </div>
                    </div>
                </>
            ) : null}

            <ViewLoanDialog
                loan={viewLoan}
                open={viewLoan !== null}
                onOpenChange={open => {
                    if (!open) setViewLoan(null);
                }}
                onLoanChanged={() => void load()}
            />

            <ViewFinancialPlanDialog
                plan={viewPlan}
                currency={planCurrency}
                open={viewPlan !== null}
                onOpenChange={open => {
                    if (!open) setViewPlan(null);
                }}
            />
        </section>
    );
}

function Insight({
    icon: Icon,
    iconBackground,
    iconColor,
    title,
    tag,
    value,
    detail,
    warning = false,
    emphasis = false,
}: {
    icon: LucideIcon;
    iconBackground: string;
    iconColor: string;
    title: string;
    tag: string;
    value: string;
    detail: string;
    warning?: boolean;
    emphasis?: boolean;
}) {
    return (
        <li
            className={`@container flex min-w-0 items-start gap-3 rounded-2xl border px-3.5 py-3 ${
                warning
                    ? "border-amber-200 bg-amber-50/50"
                    : emphasis
                      ? "border-slate-300 bg-white ring-1 ring-slate-900/5"
                      : "border-slate-100 bg-slate-50/50"
            }`}
        >
            <span
                aria-hidden="true"
                className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl"
                style={{ backgroundColor: iconBackground, color: iconColor }}
            >
                <Icon className="h-4 w-4" />
            </span>
            <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
                    <span className="text-[12.5px] font-medium text-slate-600">{title}</span>
                    <BasisTag>{tag}</BasisTag>
                </div>
                <div
                    className={`amount mt-0.5 whitespace-nowrap font-semibold tracking-tight ${
                        emphasis ? "text-[15px] font-bold @[17rem]:text-[17px] @[20rem]:text-[19px]" : "text-[15px] @[17rem]:text-[16px]"
                    } ${
                        warning ? "text-amber-700" : "text-slate-900"
                    }`}
                >
                    {value}
                </div>
                <div className="mt-0.5 text-[11.5px] text-slate-500">{detail}</div>
            </div>
        </li>
    );
}

function SummaryHeadline({
    label,
    value,
    tone,
    children,
}: {
    label: string;
    value: string;
    tone: "debt" | "planned";
    children?: ReactNode;
}) {
    return (
        <div
            className={`@container mt-4 min-w-0 rounded-2xl border px-4 py-3.5 ${
                tone === "debt" ? "border-slate-200 bg-slate-50" : "border-violet-100 bg-violet-50/40"
            }`}
        >
            <div className="text-[12px] font-medium text-slate-500">{label}</div>
            <div
                className={`amount mt-1 whitespace-nowrap font-bold leading-tight tracking-tight text-slate-900 ${
                    tone === "debt"
                        ? "text-[19px] @[18rem]:text-[22px] @[24rem]:text-[26px]"
                        : "text-[18px] @[18rem]:text-[20px] @[24rem]:text-[22px]"
                }`}
                title={value}
            >
                {value}
            </div>
            {children && <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-[12px] text-slate-600">{children}</div>}
        </div>
    );
}

function Breakdown({ label, value, swatch }: { label: string; value: string; swatch?: string }) {
    return (
        <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
            {swatch && <span className="h-2 w-2 rounded-sm" style={{ background: swatch }} />}
            <span className="text-slate-500">{label}</span>
            <span className="amount font-semibold text-slate-800">{value}</span>
        </span>
    );
}

function EntityDebtSummary({
    view,
    formatMoney,
    colorFor,
}: {
    view: FinancialCommitmentsView;
    formatMoney: (value: number) => string;
    colorFor: (key: string) => string;
}) {
    const debt = view.entityDebt;
    return (
        <>
            <CardTitle
                icon={Scale}
                title="Entity-wise Outstanding Debt"
                subtitle="Actual debt by Business Entity: term-loan principal + overdraft used"
                tag={<BasisTag>Current balance</BasisTag>}
            />

            <SummaryHeadline label="Total outstanding debt" value={formatMoney(debt.total)} tone="debt">
                <Breakdown label="Term loans" value={formatMoney(debt.termOutstanding)} swatch="#334155" />
                <Breakdown label="Overdraft used" value={formatMoney(debt.overdraftUsed)} swatch="#94A3B8" />
            </SummaryHeadline>

            {debt.unavailableOverdrafts > 0 && (
                <p className="mt-2 text-[11.5px] text-amber-700">
                    {debt.unavailableOverdrafts} overdraft position{debt.unavailableOverdrafts === 1 ? "" : "s"} could not be derived; {debt.unavailableOverdrafts === 1 ? "its" : "their"} used amount is not included.
                </p>
            )}

            {debt.rows.length === 0 ? (
                <p className="mt-4 rounded-2xl border border-dashed border-slate-200 px-4 py-6 text-center text-[13px] text-slate-500">
                    No outstanding term-loan principal or overdraft usage.
                </p>
            ) : (
                <div className="mt-4 grid grid-cols-1 items-center gap-5 md:grid-cols-[170px_minmax(0,1fr)]">
                    <div className="relative mx-auto h-[170px] w-[170px]">
                        <ResponsiveContainer width="100%" height="100%">
                            <PieChart>
                                <Pie
                                    data={debt.rows.map(row => ({ name: row.name, value: row.total }))}
                                    dataKey="value"
                                    nameKey="name"
                                    innerRadius={56}
                                    outerRadius={80}
                                    stroke="white"
                                    strokeWidth={2}
                                    minAngle={4}
                                    isAnimationActive={false}
                                >
                                    {debt.rows.map(row => (
                                        <Cell key={row.key} fill={colorFor(row.key)} />
                                    ))}
                                </Pie>
                            </PieChart>
                        </ResponsiveContainer>
                        <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center text-center">
                            <span className="text-[10.5px] font-medium uppercase tracking-wide text-slate-500">Debt by</span>
                            <span className="text-[13px] font-bold text-slate-900">
                                {debt.rows.length} {debt.rows.length === 1 ? "entity" : "entities"}
                            </span>
                        </div>
                    </div>

                    <ul className="min-w-0 divide-y divide-slate-100">
                        {debt.rows.map(row => {
                            const color = colorFor(row.key);
                            const termShare = row.total > 0 ? (row.termOutstanding / row.total) * 100 : 0;
                            const special = row.key === UNASSIGNED_ENTITY_KEY || row.key === MIXED_ENTITY_KEY || row.key === UNCLASSIFIED_ENTITY_KEY;
                            return (
                                <li key={row.key} className="min-w-0 py-2.5 first:pt-0 last:pb-0">
                                    <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5">
                                        <span className="flex min-w-[9rem] flex-1 items-center gap-2">
                                            <span className="h-2.5 w-2.5 shrink-0 rounded-full" style={{ background: color }} />
                                            <span
                                                className={`truncate text-[13.5px] font-semibold ${special ? "italic text-slate-600" : "text-slate-900"}`}
                                                title={row.name}
                                            >
                                                {row.name}
                                            </span>
                                        </span>
                                        <span className="amount whitespace-nowrap text-[15px] font-bold text-slate-900">
                                            {formatMoney(row.total)}
                                        </span>
                                    </div>
                                    <div className="mt-1.5 flex items-center gap-2 pl-[18px]">
                                        <div
                                            className="flex h-1.5 flex-1 overflow-hidden rounded-full bg-slate-100"
                                            title={`Share of total outstanding debt: ${formatCommitmentPercent(row.percent)}`}
                                        >
                                            <div className="flex h-full" style={{ width: `${row.percent ?? 0}%` }}>
                                                <div className="h-full" style={{ width: `${termShare}%`, background: color }} />
                                                <div className="h-full flex-1" style={{ background: color, opacity: 0.45 }} />
                                            </div>
                                        </div>
                                        <span className="amount w-[52px] text-right text-[12px] font-semibold text-slate-600">
                                            {formatCommitmentPercent(row.percent)}
                                        </span>
                                    </div>
                                    <div className="mt-1 flex flex-wrap gap-x-3 gap-y-0.5 pl-[18px] text-[11.5px] text-slate-500">
                                        <span>
                                            Term loans <span className="amount font-medium text-slate-700">{formatMoney(row.termOutstanding)}</span>
                                            {row.termLoanCount > 0 && ` (${row.termLoanCount})`}
                                        </span>
                                        <span>
                                            Overdraft used <span className="amount font-medium text-slate-700">{formatMoney(row.overdraftUsed)}</span>
                                            {row.overdraftCount > 0 && ` (${row.overdraftCount})`}
                                        </span>
                                    </div>
                                </li>
                            );
                        })}
                    </ul>
                </div>
            )}
        </>
    );
}

function EntityCommitmentsSummary({
    view,
    formatMoney,
    colorFor,
    periodTag,
    emptyText,
}: {
    view: FinancialCommitmentsView;
    formatMoney: (value: number) => string;
    colorFor: (key: string) => string;
    periodTag: string;
    emptyText: string;
}) {
    const commitments = view.entityCommitments;
    return (
        <>
            <CardTitle
                icon={ReceiptText}
                title="Entity-wise Pending Commitments"
                subtitle="Planned spending from active Expense Plans: not debt, not yet spent"
                tag={<BasisTag>{periodTag}</BasisTag>}
            />

            {commitments.rows.length === 0 && commitments.uncountedPlans === 0 ? (
                <p className="mt-4 rounded-2xl border border-dashed border-slate-200 px-4 py-6 text-center text-[13px] text-slate-500">
                    {emptyText}
                </p>
            ) : (
                <>
                    <SummaryHeadline label="Remaining planned commitments" value={formatMoney(commitments.remaining)} tone="planned">
                        <Breakdown label="Target" value={formatMoney(commitments.target)} />
                        <Breakdown label="Spent" value={formatMoney(commitments.spent)} />
                    </SummaryHeadline>

                    {commitments.uncountedPlans > 0 && (
                        <p className="mt-2 text-[11.5px] text-slate-500">
                            {commitments.uncountedPlans} plan{commitments.uncountedPlans === 1 ? "" : "s"} without a target or computable spending {commitments.uncountedPlans === 1 ? "is" : "are"} listed in the table above but not totalled.
                        </p>
                    )}

                    <ul className="mt-4 min-w-0 divide-y divide-slate-100">
                        {commitments.rows.map(row => {
                            const color = colorFor(row.key);
                            const spentPercent = row.target > 0 ? Math.min(100, (row.spent / row.target) * 100) : 0;
                            const special = row.key === UNASSIGNED_ENTITY_KEY || row.key === MIXED_ENTITY_KEY || row.key === UNCLASSIFIED_ENTITY_KEY;
                            return (
                                <li key={row.key} className="min-w-0 py-2.5 first:pt-0 last:pb-0">
                                    <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5">
                                        <span className="flex min-w-[9rem] flex-1 items-center gap-2">
                                            <span className="h-2.5 w-2.5 shrink-0 rounded-full" style={{ background: color }} />
                                            <span
                                                className={`truncate text-[13.5px] font-semibold ${special ? "italic text-slate-600" : "text-slate-900"}`}
                                                title={row.name}
                                            >
                                                {row.name}
                                            </span>
                                        </span>
                                        <span className="amount whitespace-nowrap text-[15px] font-bold text-slate-900">
                                            {formatMoney(row.remaining)}
                                        </span>
                                    </div>
                                    <div className="mt-1.5 flex items-center gap-2 pl-[18px]">
                                        <div
                                            className="h-1.5 flex-1 overflow-hidden rounded-full bg-slate-100"
                                            title={`Spent ${spentPercent.toFixed(1)}% of target`}
                                        >
                                            <div className="h-full rounded-full bg-emerald-500" style={{ width: `${spentPercent}%` }} />
                                        </div>
                                        <span
                                            className="amount w-[52px] text-right text-[12px] font-semibold text-slate-600"
                                            title="Share of total remaining planned commitments"
                                        >
                                            {formatCommitmentPercent(row.percent)}
                                        </span>
                                    </div>
                                    <div className="mt-1 flex flex-wrap gap-x-3 gap-y-0.5 pl-[18px] text-[11.5px] text-slate-500">
                                        <span>
                                            Target <span className="amount font-medium text-slate-700">{formatMoney(row.target)}</span>
                                        </span>
                                        <span>
                                            Spent <span className="amount font-medium text-emerald-700">{formatMoney(row.spent)}</span>
                                        </span>
                                        <span>
                                            {row.planCount} plan{row.planCount === 1 ? "" : "s"}
                                        </span>
                                    </div>
                                </li>
                            );
                        })}
                    </ul>
                </>
            )}
        </>
    );
}
