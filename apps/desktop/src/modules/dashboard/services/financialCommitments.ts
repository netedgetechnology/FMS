import type { FinancialPlan } from "@/modules/financial-plans/types";
import type { PlanCalcResult } from "@/modules/financial-plans/services/planActuals";
import { paidInterestPortion } from "@/modules/loans/services/loanPaymentAllocation";
import { isScheduleOverdue } from "@/modules/loans/services/loanScheduleOverdue";
import type { OverdraftPosition } from "@/modules/loans/services/overdraftPosition";
import { isOverdraft, type Loan, type LoanPaymentSchedule } from "@/modules/loans/types";

// ---------------------------------------------------------------------
// Dashboard - Financial Commitments Overview (pure engine)
//
// Display-level aggregation over figures FinWea already keeps. Nothing
// here is stored, and no new financial record is created. Sources:
//
//   Term loans (ACTIVE)   loans.principal_amount (original),
//                         loans.outstanding_principal (current balance,
//                         maintained by LoanPaymentService) and the
//                         loan_payment_schedule rows (due / paid / overdue,
//                         interest allocated by paidInterestPortion - the
//                         same rule LoanDashboardService uses).
//   Overdrafts (ACTIVE)   OverdraftPosition (limit / used / available),
//                         a CURRENT balance only. Never turned into a
//                         "repaid" figure, never added to commitment,
//                         paid or pending totals.
//   Expense Plans         ACTIVE financial plans of type EXPENSE_PLAN:
//                         target (plan) vs actual spending from the
//                         existing pull-based plan-actuals engine. A plan
//                         is planned spending: its unpaid part is
//                         "pending", never counted as expenditure.
//
// No double counting:
//   - A loan contributes principal OR instalments (never both): the
//     All-time view uses principal (original / repaid / outstanding);
//     a dated period uses the instalments due in it (principal +
//     interest, each instalment once). Interest paid is reported
//     separately and is never added to commitment totals.
//   - Debt Payoff / Accumulation / other plan types are not read at all
//     (a Debt Payoff plan tracks the same loans already listed here).
//   - Transactions are not summed directly; they reach this section only
//     through the loan schedule and the plan-actuals engine.
//
// Currency: amounts in different currencies are never summed. Only items
// in the scope currency (the display default currency) are aggregated;
// the rest are counted in `excluded`.
// ---------------------------------------------------------------------

export type CommitmentPeriodKey = "MONTH" | "QUARTER" | "FY" | "ALL";

export const COMMITMENT_PERIOD_OPTIONS: readonly {
    key: CommitmentPeriodKey;
    label: string;
}[] = [
    { key: "MONTH", label: "This Month" },
    { key: "QUARTER", label: "This Quarter" },
    { key: "FY", label: "This FY" },
    { key: "ALL", label: "All Time" },
];

export interface CommitmentPeriod {
    key: CommitmentPeriodKey;
    label: string;
    /** Inclusive YYYY-MM-DD bounds; null for All Time. */
    start: string | null;
    end: string | null;
}

export const PERSONAL_ENTITY_KEY = "__personal__";
export const UNASSIGNED_ENTITY_KEY = "__unassigned__";
export const MIXED_ENTITY_KEY = "__mixed__";
/** Expense plans whose Finance Type was never assigned (needs review). */
export const UNCLASSIFIED_ENTITY_KEY = "__unclassified__";

export interface CommitmentEntityRef {
    key: string;
    name: string;
}

export interface DebtRow {
    loanId: string;
    name: string;
    loanType: string;
    entity: CommitmentEntityRef;
    /** All Time: original principal. Period: instalments due in the period. */
    total: number;
    /** All Time: principal repaid. Period: paid against those instalments. */
    paid: number;
    /** All Time: outstanding principal. Period: unpaid part of those instalments. */
    pending: number;
    /** paid / total x 100, null when total is 0. */
    progressPercent: number | null;
    /** Lifetime interest paid on recorded instalments (never in totals). */
    interestPaid: number;
    /** As of today, whatever the period. */
    overdueAmount: number;
    overdueCount: number;
    /** Period view only: number of instalments due in the period. */
    instalmentsInPeriod: number;
}

export interface OverdraftRow {
    loanId: string;
    name: string;
    entity: CommitmentEntityRef;
    /** Sanctioned limit. */
    limit: number;
    /** Drawing power when set below the limit; null otherwise. */
    drawingPower: number | null;
    used: number;
    available: number;
    utilizationPercent: number | null;
    /** True when no position could be derived for this overdraft. */
    unavailable: boolean;
}

export type ExpenseStatus =
    | "PAID"
    | "PARTIAL"
    | "PENDING"
    | "OVERDUE"
    | "NO_TARGET"
    | "UNAVAILABLE";

export interface ExpenseRow {
    planId: string;
    name: string;
    entity: CommitmentEntityRef;
    /** Plan target; null when the plan has none. */
    total: number | null;
    /** Actual spending (current plan period for recurring plans, since start for one-time); null when not computable. */
    paid: number | null;
    pending: number | null;
    status: ExpenseStatus;
    /** What `paid` covers, e.g. "Dec 2026" or "Since 01 Apr 2026". */
    basisLabel: string;
    endDate: string | null;
}

export interface CommitmentTotals {
    total: number;
    paid: number;
    pending: number;
}

/**
 * One entity's CURRENT outstanding debt: term-loan outstanding principal
 * plus overdraft amount used (each overdraft counted once, under its own
 * entity). Period-independent - a balance, not a period figure.
 */
export interface EntityDebtRow extends CommitmentEntityRef {
    termOutstanding: number;
    overdraftUsed: number;
    /** termOutstanding + overdraftUsed. */
    total: number;
    /** Share of total outstanding debt, 0-100; null when there is none. */
    percent: number | null;
    termLoanCount: number;
    overdraftCount: number;
}

/**
 * One entity's PLANNED commitments: active Expense Plans only (target vs
 * actual spending). Never debt; never a budget allowance.
 */
export interface EntityCommitmentRow extends CommitmentEntityRef {
    target: number;
    spent: number;
    /** target - spent per plan, never negative. */
    remaining: number;
    /** Share of total remaining planned commitments, 0-100; null when none remain. */
    percent: number | null;
    planCount: number;
}

export interface FinancialCommitmentsView {
    period: CommitmentPeriod;
    today: string;
    kpis: {
        totalCommitment: number;
        totalPaid: number;
        totalPending: number;
        /** As of today, independent of the period. */
        overdueAmount: number;
        overdueEmiCount: number;
        overduePlanCount: number;
        paidPercent: number | null;
    };
    debtRows: DebtRow[];
    debtTotals: CommitmentTotals;
    overdraftRows: OverdraftRow[];
    expenseRows: ExpenseRow[];
    expenseTotals: CommitmentTotals;
    /** Current outstanding debt by entity; totals reconcile with insights.outstandingDebt. */
    entityDebt: {
        rows: EntityDebtRow[];
        termOutstanding: number;
        overdraftUsed: number;
        total: number;
        /** Overdrafts whose position could not be derived (their used amount is unknown, counted as 0). */
        unavailableOverdrafts: number;
    };
    /** Remaining planned Expense Plan commitments by entity (selected period's plans). */
    entityCommitments: {
        rows: EntityCommitmentRow[];
        target: number;
        spent: number;
        remaining: number;
        /** Plans shown but not totalled (no target or actuals unavailable). */
        uncountedPlans: number;
    };
    insights: {
        /** Lifetime principal repaid on active term loans. */
        principalRepaid: number;
        /** principalRepaid / original principal x 100. */
        repaymentPercent: number | null;
        /** Lifetime interest paid on active term loans' recorded instalments. */
        interestPaid: number;
        /** Current: term-loan outstanding principal. */
        termOutstanding: number;
        /** Current: overdraft amount used. */
        overdraftUsed: number;
        /** termOutstanding + overdraftUsed. */
        outstandingDebt: number;
        /** Pending on expense plans in the selected period. */
        otherPending: number;
        overdueAmount: number;
        overdueEmiCount: number;
    };
    excluded: {
        otherCurrencyLoans: number;
        otherCurrencyPlans: number;
    };
    isEmpty: boolean;
}

export interface FinancialCommitmentsInput {
    /** YYYY-MM-DD local date. */
    today: string;
    /** Currency id totals are aggregated in; null aggregates nothing. */
    scopeCurrencyId: string | null;
    loans: readonly Loan[];
    schedulesByLoanId: ReadonlyMap<string, readonly LoanPaymentSchedule[]>;
    overdraftPositions: ReadonlyMap<string, OverdraftPosition | null>;
    plans: readonly FinancialPlan[];
    planResults: ReadonlyMap<string, PlanCalcResult>;
    accountEntityById: ReadonlyMap<string, string | null>;
    entityNameById: ReadonlyMap<string, string>;
}

// -------------------- helpers --------------------

function round2(value: number): number {
    return Math.round((value + Number.EPSILON) * 100) / 100;
}

function num(value: unknown): number {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : 0;
}

function pad(value: number): string {
    return String(value).padStart(2, "0");
}

function lastDayOfMonth(year: number, month1: number): number {
    return new Date(year, month1, 0).getDate();
}

function dateOnly(value: string | null | undefined): string {
    return (value ?? "").slice(0, 10);
}

function percent(part: number, whole: number): number | null {
    if (!(whole > 0)) return null;
    // Kept to 4 decimals so a small non-zero share can be shown as
    // "<0.1%" rather than rounded to a misleading 0.0%.
    return Math.round((part / whole) * 1_000_000) / 10_000;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** A percentage for display: "—" when unknown, "<0.1%" for a small non-zero share, else one decimal. */
export function formatCommitmentPercent(value: number | null): string {
    if (value === null) return "—";
    if (value > 0 && value < 0.05) return "<0.1%";
    return `${value.toFixed(1)}%`;
}

/** "05 Jan 2027" from YYYY-MM-DD, read by its calendar parts (no UTC shift). */
export function formatCommitmentDate(value: string): string {
    const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(value);
    if (!match) return value;
    const month = Number(match[2]);
    if (month < 1 || month > 12) return value;
    return `${match[3]} ${MONTHS[month - 1]} ${match[1]}`;
}

/**
 * The selected period's inclusive bounds around `today`. The financial
 * year is the Indian FY (1 Apr - 31 Mar).
 */
export function resolveCommitmentPeriod(
    key: CommitmentPeriodKey,
    today: string
): CommitmentPeriod {
    const [year, month] = today.split("-").map(Number);
    const label = COMMITMENT_PERIOD_OPTIONS.find(option => option.key === key)?.label ?? key;

    switch (key) {
        case "MONTH":
            return {
                key,
                label,
                start: `${year}-${pad(month)}-01`,
                end: `${year}-${pad(month)}-${pad(lastDayOfMonth(year, month))}`,
            };
        case "QUARTER": {
            const first = Math.floor((month - 1) / 3) * 3 + 1;
            const last = first + 2;
            return {
                key,
                label,
                start: `${year}-${pad(first)}-01`,
                end: `${year}-${pad(last)}-${pad(lastDayOfMonth(year, last))}`,
            };
        }
        case "FY": {
            const fyStart = month >= 4 ? year : year - 1;
            return {
                key,
                label,
                start: `${fyStart}-04-01`,
                end: `${fyStart + 1}-03-31`,
            };
        }
        case "ALL":
        default:
            return { key: "ALL", label, start: null, end: null };
    }
}

function inPeriod(date: string, period: CommitmentPeriod): boolean {
    if (period.start === null || period.end === null) return true;
    const day = dateOnly(date);
    return day >= period.start && day <= period.end;
}

function entityFromId(
    entityId: string | null | undefined,
    names: ReadonlyMap<string, string>
): CommitmentEntityRef {
    if (!entityId) return { key: PERSONAL_ENTITY_KEY, name: "Personal" };
    return { key: entityId, name: names.get(entityId) ?? "Unknown entity" };
}

const UNASSIGNED: CommitmentEntityRef = { key: UNASSIGNED_ENTITY_KEY, name: "Unassigned" };

/**
 * A loan's entity: the Business Entity of its repayment account
 * (loans.account_id). An account with no entity is Personal; a loan with
 * no (known) account is Unassigned - never guessed.
 */
export function loanEntity(
    loan: Pick<Loan, "accountId">,
    accountEntityById: ReadonlyMap<string, string | null>,
    names: ReadonlyMap<string, string>
): CommitmentEntityRef {
    if (!loan.accountId || !accountEntityById.has(loan.accountId)) return UNASSIGNED;
    return entityFromId(accountEntityById.get(loan.accountId), names);
}

/**
 * An overdraft's entity: the Business Entities of its account_id and of
 * every linked account (overdraft_accounts). One entity (or Personal)
 * when they all agree, "Multiple entities" when they differ, Unassigned
 * when it has no known account - never assumed to be Personal.
 */
export function overdraftEntity(
    loan: Pick<Loan, "accountId" | "linkedAccountIds">,
    accountEntityById: ReadonlyMap<string, string | null>,
    names: ReadonlyMap<string, string>
): CommitmentEntityRef {
    const accountIds = new Set<string>([
        ...(loan.accountId ? [loan.accountId] : []),
        ...(loan.linkedAccountIds ?? []),
    ]);
    const keys = new Set<string>();
    for (const accountId of accountIds) {
        if (!accountEntityById.has(accountId)) continue;
        keys.add(accountEntityById.get(accountId) ?? PERSONAL_ENTITY_KEY);
    }
    if (keys.size === 0) return UNASSIGNED;
    if (keys.size > 1) return { key: MIXED_ENTITY_KEY, name: "Multiple entities" };
    const only = [...keys][0];
    return only === PERSONAL_ENTITY_KEY ? entityFromId(null, names) : entityFromId(only, names);
}

const UNCLASSIFIED: CommitmentEntityRef = { key: UNCLASSIFIED_ENTITY_KEY, name: "Unclassified" };

/**
 * An expense plan's entity, from the plan's OWN explicit ownership
 * (finance_type + business_entity_id) - the same authoritative source as
 * the Financial Plans page. Personal -> Personal, Business -> its entity,
 * no finance type -> Unclassified. Never derived from the plan's
 * components, accounts or categories.
 */
export function planEntity(
    plan: Pick<FinancialPlan, "financeType" | "businessEntityId">,
    names: ReadonlyMap<string, string>
): CommitmentEntityRef {
    if (plan.financeType === "PERSONAL") return entityFromId(null, names);
    if (plan.financeType === "BUSINESS" && plan.businessEntityId) {
        return entityFromId(plan.businessEntityId, names);
    }
    return UNCLASSIFIED;
}

/** The amount paid against one instalment: its paidAmount, or the full instalment for a PAID row without one (e.g. settled before FinWea). */
function instalmentPaid(row: LoanPaymentSchedule): number {
    const total = Math.max(0, num(row.totalAmount));
    if (row.paidAmount !== null && row.paidAmount !== undefined) {
        return Math.min(total, Math.max(0, num(row.paidAmount)));
    }
    return row.status === "PAID" ? total : 0;
}

function localDate(today: string): Date {
    const [y, m, d] = today.split("-").map(Number);
    return new Date(y, (m || 1) - 1, d || 1);
}

// -------------------- engine --------------------

export function buildFinancialCommitments(
    input: FinancialCommitmentsInput,
    periodKey: CommitmentPeriodKey
): FinancialCommitmentsView {
    const period = resolveCommitmentPeriod(periodKey, input.today);
    const asOf = localDate(input.today);
    const names = input.entityNameById;

    let otherCurrencyLoans = 0;
    let otherCurrencyPlans = 0;

    const debtRows: DebtRow[] = [];
    const overdraftRows: OverdraftRow[] = [];
    let principalOriginal = 0;
    let principalRepaid = 0;
    let interestPaidTotal = 0;
    let termOutstandingTotal = 0;
    let overdueAmount = 0;
    let overdueEmiCount = 0;
    // Current term-loan balances by entity (period-independent).
    const termBalances: { entity: CommitmentEntityRef; outstanding: number }[] = [];

    for (const loan of input.loans) {
        if (loan.status !== "ACTIVE") continue;
        if (input.scopeCurrencyId === null || loan.currencyId !== input.scopeCurrencyId) {
            otherCurrencyLoans += 1;
            continue;
        }
        if (isOverdraft(loan)) {
            const entity = overdraftEntity(loan, input.accountEntityById, names);
            const position = input.overdraftPositions.get(loan.id) ?? null;
            overdraftRows.push({
                loanId: loan.id,
                name: loan.name,
                entity,
                limit: position ? round2(position.limit) : round2(num(loan.creditLimit)),
                drawingPower: position ? position.drawingPower : null,
                used: position ? round2(position.used) : 0,
                available: position ? round2(position.available) : 0,
                utilizationPercent: position ? position.utilizationPercent : null,
                unavailable: position === null,
            });
            continue;
        }

        const entity = loanEntity(loan, input.accountEntityById, names);
        const schedule = input.schedulesByLoanId.get(loan.id) ?? [];
        const original = Math.max(0, num(loan.principalAmount));
        const outstanding = Math.max(0, num(loan.outstandingPrincipal));
        const repaid = Math.max(0, original - outstanding);

        let interestPaid = 0;
        let loanOverdue = 0;
        let loanOverdueCount = 0;
        let dueInPeriod = 0;
        let paidInPeriod = 0;
        let instalmentsInPeriod = 0;

        for (const row of schedule) {
            const paid = instalmentPaid(row);
            interestPaid += paidInterestPortion(row, paid);
            if (isScheduleOverdue({ dueDate: dateOnly(row.dueDate), status: row.status }, asOf)) {
                const unpaid = Math.max(0, num(row.totalAmount) - paid);
                if (unpaid > 0) {
                    loanOverdue += unpaid;
                    loanOverdueCount += 1;
                }
            }
            if (period.start !== null && inPeriod(row.dueDate, period)) {
                instalmentsInPeriod += 1;
                dueInPeriod += Math.max(0, num(row.totalAmount));
                paidInPeriod += paid;
            }
        }

        const total = period.start === null ? original : dueInPeriod;
        const paid = period.start === null ? repaid : paidInPeriod;
        const pending = period.start === null ? outstanding : Math.max(0, dueInPeriod - paidInPeriod);

        principalOriginal += original;
        principalRepaid += repaid;
        termOutstandingTotal += outstanding;
        termBalances.push({ entity, outstanding });
        interestPaidTotal += interestPaid;
        overdueAmount += loanOverdue;
        overdueEmiCount += loanOverdueCount;

        debtRows.push({
            loanId: loan.id,
            name: loan.name,
            loanType: loan.loanType,
            entity,
            total: round2(total),
            paid: round2(paid),
            pending: round2(pending),
            progressPercent: percent(paid, total),
            interestPaid: round2(interestPaid),
            overdueAmount: round2(loanOverdue),
            overdueCount: loanOverdueCount,
            instalmentsInPeriod,
        });
    }

    // In a dated period, a loan with nothing due is not a commitment of it.
    const shownDebtRows =
        period.start === null ? debtRows : debtRows.filter(row => row.instalmentsInPeriod > 0);

    const expenseRows: ExpenseRow[] = [];
    let overduePlanCount = 0;
    let overduePlanAmount = 0;

    for (const plan of input.plans) {
        if (plan.planType !== "EXPENSE_PLAN" || plan.status !== "ACTIVE") continue;
        if (input.scopeCurrencyId === null || plan.currencyId !== input.scopeCurrencyId) {
            otherCurrencyPlans += 1;
            continue;
        }

        const result = input.planResults.get(plan.id) ?? null;
        const entity = planEntity(plan, names);
        const recurring = plan.periodType !== "ONE_TIME";
        const target = result?.totals.planTarget ?? plan.targetAmount ?? null;
        const flow = result
            ? recurring
                ? result.totals.currentPeriodOutflow
                : result.totals.lifetimeOutflow
            : null;
        const basisLabel = recurring
            ? result?.currentPeriod.label ?? "Current period"
            : `Since ${formatCommitmentDate(dateOnly(plan.startDate))}`;
        const endDate = plan.endDate ? dateOnly(plan.endDate) : null;
        const ended = endDate !== null && endDate < input.today;

        let status: ExpenseStatus;
        let paid: number | null = flow === null ? null : round2(Math.max(0, num(flow)));
        let pending: number | null = null;
        if (result === null || paid === null) {
            status = "UNAVAILABLE";
            paid = null;
        } else if (target === null || !(target > 0)) {
            status = "NO_TARGET";
        } else {
            pending = round2(Math.max(0, target - paid));
            if (pending === 0) status = "PAID";
            else if (ended) status = "OVERDUE";
            else if (paid > 0) status = "PARTIAL";
            else status = "PENDING";
        }

        // Overdue is "as of today", independent of the period filter.
        if (status === "OVERDUE" && pending !== null) {
            overduePlanCount += 1;
            overduePlanAmount += pending;
        }

        const overlaps =
            period.start === null ||
            (dateOnly(plan.startDate) <= (period.end as string) &&
                (endDate === null || endDate >= period.start));
        if (!overlaps) continue;

        expenseRows.push({
            planId: plan.id,
            name: plan.name,
            entity,
            total: target === null ? null : round2(target),
            paid,
            pending,
            status,
            basisLabel,
            endDate,
        });
    }

    const sum = <T,>(rows: readonly T[], pick: (row: T) => number | null): number =>
        round2(rows.reduce((total, row) => total + (pick(row) ?? 0), 0));

    const debtTotals: CommitmentTotals = {
        total: sum(shownDebtRows, row => row.total),
        paid: sum(shownDebtRows, row => row.paid),
        pending: sum(shownDebtRows, row => row.pending),
    };

    // Only rows with a target and a computable actual enter the totals.
    const countedExpenses = expenseRows.filter(row => row.total !== null && row.paid !== null && row.pending !== null);
    const expenseTotals: CommitmentTotals = {
        total: sum(countedExpenses, row => row.total),
        paid: sum(countedExpenses, row => row.paid),
        pending: sum(countedExpenses, row => row.pending),
    };

    const totalCommitment = round2(debtTotals.total + expenseTotals.total);
    const totalPaid = round2(debtTotals.paid + expenseTotals.paid);
    const totalPending = round2(debtTotals.pending + expenseTotals.pending);

    const termOutstanding = round2(termOutstandingTotal);
    const overdraftUsed = round2(overdraftRows.reduce((total, row) => total + Math.max(0, row.used), 0));
    const totalOverdue = round2(overdueAmount + overduePlanAmount);
    const outstandingDebt = round2(termOutstanding + overdraftUsed);

    // Entity-wise outstanding debt: the same term balances and overdraft
    // rows that make up insights.outstandingDebt - each counted once.
    const debtByEntity = new Map<string, EntityDebtRow>();
    const debtRowFor = (entity: CommitmentEntityRef): EntityDebtRow => {
        let row = debtByEntity.get(entity.key);
        if (!row) {
            row = { ...entity, termOutstanding: 0, overdraftUsed: 0, total: 0, percent: null, termLoanCount: 0, overdraftCount: 0 };
            debtByEntity.set(entity.key, row);
        }
        return row;
    };
    for (const balance of termBalances) {
        const row = debtRowFor(balance.entity);
        row.termOutstanding = round2(row.termOutstanding + balance.outstanding);
        row.termLoanCount += 1;
    }
    for (const od of overdraftRows) {
        const row = debtRowFor(od.entity);
        row.overdraftUsed = round2(row.overdraftUsed + Math.max(0, od.used));
        row.overdraftCount += 1;
    }
    const entityDebtRows = [...debtByEntity.values()]
        .map(row => {
            const total = round2(row.termOutstanding + row.overdraftUsed);
            return { ...row, total, percent: percent(total, outstandingDebt) };
        })
        .sort((a, b) => b.total - a.total || a.name.localeCompare(b.name));

    // Entity-wise planned commitments: counted Expense Plans only.
    const commitmentsByEntity = new Map<string, EntityCommitmentRow>();
    for (const row of countedExpenses) {
        let entry = commitmentsByEntity.get(row.entity.key);
        if (!entry) {
            entry = { ...row.entity, target: 0, spent: 0, remaining: 0, percent: null, planCount: 0 };
            commitmentsByEntity.set(row.entity.key, entry);
        }
        entry.target = round2(entry.target + (row.total ?? 0));
        entry.spent = round2(entry.spent + (row.paid ?? 0));
        entry.remaining = round2(entry.remaining + (row.pending ?? 0));
        entry.planCount += 1;
    }
    const entityCommitmentRows = [...commitmentsByEntity.values()]
        .map(row => ({ ...row, percent: percent(row.remaining, expenseTotals.pending) }))
        .sort((a, b) => b.remaining - a.remaining || b.target - a.target || a.name.localeCompare(b.name));

    return {
        period,
        today: input.today,
        kpis: {
            totalCommitment,
            totalPaid,
            totalPending,
            overdueAmount: totalOverdue,
            overdueEmiCount,
            overduePlanCount,
            paidPercent: percent(totalPaid, totalCommitment),
        },
        debtRows: shownDebtRows,
        debtTotals,
        overdraftRows,
        expenseRows,
        expenseTotals,
        entityDebt: {
            rows: entityDebtRows,
            termOutstanding,
            overdraftUsed,
            total: outstandingDebt,
            unavailableOverdrafts: overdraftRows.filter(row => row.unavailable).length,
        },
        entityCommitments: {
            rows: entityCommitmentRows,
            target: expenseTotals.total,
            spent: expenseTotals.paid,
            remaining: expenseTotals.pending,
            uncountedPlans: expenseRows.length - countedExpenses.length,
        },
        insights: {
            principalRepaid: round2(principalRepaid),
            repaymentPercent: percent(principalRepaid, principalOriginal),
            interestPaid: round2(interestPaidTotal),
            termOutstanding,
            overdraftUsed,
            outstandingDebt,
            otherPending: expenseTotals.pending,
            overdueAmount: totalOverdue,
            overdueEmiCount,
        },
        excluded: { otherCurrencyLoans, otherCurrencyPlans },
        isEmpty: debtRows.length === 0 && overdraftRows.length === 0 && expenseRows.length === 0,
    };
}
