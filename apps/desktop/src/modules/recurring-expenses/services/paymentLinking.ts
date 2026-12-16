import { matchesAmount, parseAmountQuery } from "@/modules/transactions/search/amountSearch";

import type {
    LinkedTransactionFacts,
    LoanAssociation,
    PaymentLinkCandidate,
    RecurringExpensePaymentLink,
} from "../types";

import type { LinkExclusionReason, OccurrencePaymentLine } from "./occurrencePayment";
import { addDays } from "./recurrence";

// ---------------------------------------------------------------------
// Recurring Expenses - linking existing Expense transactions to a cycle.
// Pure: no database, no React.
//
// The transaction picker only OFFERS transactions; the user always picks
// one explicitly. Nothing here matches or links anything by itself. The
// Rust command (apply_recurring_expense_change_atomic, LINK_TRANSACTION)
// re-checks every rule when a link is made, so a transaction that
// changed after the picker was opened is still refused.
// ---------------------------------------------------------------------

/**
 * Tables that record a transaction against a loan. Same list, same order
 * as loan_association() in src-tauri/src/recurring_expenses.rs (a test
 * keeps the two in step). A transaction in any of them is never offered
 * and, if linked to a loan later, no longer counts as a payment here.
 */
export const PROTECTED_LOAN_LINKS: readonly { table: string; association: LoanAssociation }[] = [
    { table: "loan_schedule_payments", association: "LOAN_EMI" },
    { table: "loan_payment_schedule", association: "LOAN_EMI" },
    { table: "overdraft_transaction_links", association: "OVERDRAFT" },
    { table: "loan_disbursements", association: "LOAN_DISBURSEMENT" },
    { table: "loan_initial_expenses", association: "LOAN_EXPENSE" },
];

export const LOAN_ASSOCIATION_LABELS: Record<LoanAssociation, string> = {
    LOAN_EMI: "a loan EMI payment",
    OVERDRAFT: "an overdraft transaction",
    LOAN_DISBURSEMENT: "a loan disbursement",
    LOAN_EXPENSE: "a loan expense",
};

/** Why a linked transaction is listed but not counted - in plain words. */
export function exclusionReasonText(
    reason: LinkExclusionReason,
    transaction: LinkedTransactionFacts | null,
    cycleCurrency: string,
    currencyCode: (currencyId: string | null) => string = id => id ?? "an unknown currency"
): string {
    switch (reason) {
        case "TRANSACTION_MISSING":
            return "The transaction no longer exists.";
        case "TRANSACTION_DELETED":
            return "The transaction was deleted.";
        case "NOT_AN_EXPENSE":
            return `It is now ${transaction?.type === "income" ? "an Income" : transaction?.type === "transfer" ? "a Transfer" : "not an Expense"} transaction.`;
        case "CURRENCY_MISMATCH":
            return `Its account is now in ${currencyCode(transaction?.accountCurrencyId ?? null)}; this cycle is in ${currencyCode(cycleCurrency)}. Currencies are never converted.`;
        case "LOAN_LINKED":
            return `It is now recorded as ${transaction?.loanAssociation ? LOAN_ASSOCIATION_LABELS[transaction.loanAssociation] : "a loan transaction"}.`;
    }
}

export type LinePaymentState = "CLEARED" | "PENDING" | "NOT_COUNTED";

export function linePaymentState(line: Pick<OccurrencePaymentLine, "counted" | "status">): LinePaymentState {
    if (!line.counted) {
        return "NOT_COUNTED";
    }

    return line.status === "CLEARED" ? "CLEARED" : "PENDING";
}

export const LINE_STATE_LABELS: Record<LinePaymentState, string> = {
    CLEARED: "Cleared",
    PENDING: "Pending",
    NOT_COUNTED: "Not counted",
};

export const LINE_STATE_CLASSES: Record<LinePaymentState, string> = {
    CLEARED: "bg-emerald-50 text-emerald-700",
    PENDING: "bg-amber-50 text-amber-700",
    NOT_COUNTED: "bg-slate-100 text-slate-600",
};

export const TRANSACTION_STATUS_LABELS: Record<string, string> = {
    CLEARED: "Cleared",
    PENDING: "Pending",
};

export const TRANSACTION_STATUS_CLASSES: Record<string, string> = {
    CLEARED: "bg-emerald-50 text-emerald-700",
    PENDING: "bg-amber-50 text-amber-700",
};

/** Links that were removed, newest first - kept as history. */
export function unlinkedHistory(
    links: readonly RecurringExpensePaymentLink[]
): RecurringExpensePaymentLink[] {
    return links
        .filter(link => link.unlinkedAt !== null)
        .sort((a, b) => (b.unlinkedAt ?? "").localeCompare(a.unlinkedAt ?? "") || b.id.localeCompare(a.id));
}

// ----------------------------- picker --------------------------------

export type CandidateWindow = "AROUND_DUE" | "LAST_90_DAYS" | "ANY";

export const CANDIDATE_WINDOW_LABELS: Record<CandidateWindow, string> = {
    AROUND_DUE: "30 days either side of the due date",
    LAST_90_DAYS: "Last 90 days",
    ANY: "Any date",
};

export const AROUND_DUE_DAYS = 30;

/** Inclusive date bounds for a window; null = unbounded. */
export function candidateWindowRange(
    window: CandidateWindow,
    dueDate: string,
    today: string
): { from: string | null; to: string | null } {
    switch (window) {
        case "AROUND_DUE":
            return { from: addDays(dueDate, -AROUND_DUE_DAYS) ?? null, to: addDays(dueDate, AROUND_DUE_DAYS) ?? null };
        case "LAST_90_DAYS":
            return { from: addDays(today, -90) ?? null, to: today };
        case "ANY":
            return { from: null, to: null };
    }
}

export type CandidateStatusFilter = "ALL" | "CLEARED" | "PENDING";

export interface CandidateFilters {
    search: string;
    status: CandidateStatusFilter;
    /** "" = every account. */
    accountId: string;
}

export const DEFAULT_CANDIDATE_FILTERS: CandidateFilters = { search: "", status: "ALL", accountId: "" };

/**
 * Search: every word must appear in the payee, notes, reference, account
 * or category - or the query is an amount ("2,000", "₹2000.00") and the
 * transaction is exactly that amount.
 */
export function matchesCandidateSearch(candidate: PaymentLinkCandidate, search: string): boolean {
    const query = search.trim();

    if (!query) {
        return true;
    }

    const amount = parseAmountQuery(query);

    if (amount !== null && matchesAmount(candidate.amount, amount)) {
        return true;
    }

    const haystack = [
        candidate.payee,
        candidate.notes,
        candidate.referenceNumber,
        candidate.accountName,
        candidate.categoryName,
        candidate.paymentMethod,
    ]
        .filter(Boolean)
        .join(" ")
        .toLowerCase();

    return query
        .toLowerCase()
        .split(/\s+/)
        .every(word => haystack.includes(word));
}

export function filterCandidates(
    candidates: readonly PaymentLinkCandidate[],
    filters: CandidateFilters
): PaymentLinkCandidate[] {
    return candidates.filter(
        candidate =>
            (filters.status === "ALL" || candidate.status === filters.status) &&
            (!filters.accountId || candidate.accountId === filters.accountId) &&
            matchesCandidateSearch(candidate, filters.search)
    );
}

/** The accounts the candidates are on, for the account filter. */
export function candidateAccounts(
    candidates: readonly PaymentLinkCandidate[]
): { id: string; name: string }[] {
    const byId = new Map<string, string>();

    for (const candidate of candidates) {
        byId.set(candidate.accountId, candidate.accountName);
    }

    return [...byId].map(([id, name]) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name));
}

/** Whether a cycle accepts new links (the Rust command enforces the same). */
export function canLinkToCycle(resolution: string | null): boolean {
    return resolution === null;
}

/** The most candidates read at once; the user narrows with the window. */
export const CANDIDATE_LIMIT = 300;
