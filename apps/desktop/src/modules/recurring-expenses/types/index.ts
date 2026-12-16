import type {
    RecurrenceFrequency,
    RecurrenceIntervalUnit,
} from "../services/recurrence";

// ---------------------------------------------------------------------
// Recurring Expenses - stored shapes (migration 059) and the facts the
// payment calculation reads from linked transactions.
// ---------------------------------------------------------------------

export type RecurringExpenseStatus =
    | "ACTIVE"
    | "PAUSED"
    | "COMPLETED"
    | "DISCONTINUED";

export type RecurringExpenseFinanceType = "PERSONAL" | "BUSINESS";

/** The definition: an expected obligation, never a transaction. */
export interface RecurringExpense {
    id: string;
    name: string;
    description: string | null;
    categoryId: string | null;
    subcategoryId: string | null;
    expectedAmount: number;
    currencyId: string;
    financeType: RecurringExpenseFinanceType;
    /** Required for BUSINESS, always null for PERSONAL. */
    businessEntityId: string | null;
    paymentAccountId: string | null;
    notes: string | null;
    frequency: RecurrenceFrequency;
    intervalUnit: RecurrenceIntervalUnit;
    intervalValue: number;
    firstDueDate: string;
    /** The schedule's anchor (see services/recurrence.ts). */
    scheduleAnchorDate: string;
    scheduleAnchorSequence: number;
    scheduleAnchorDay: number | null;
    endDate: string | null;
    status: RecurringExpenseStatus;
    pausedAt: string | null;
    reminderEnabled: boolean;
    reminderDaysBefore: number | null;
    createdAt: string;
    updatedAt: string;
}

/**
 * SKIPPED: the user decided this cycle needs no payment.
 * SUPERSEDED: replaced by a schedule change (kept for history, hidden).
 */
export type OccurrenceResolution = "SKIPPED" | "SUPERSEDED";

/** One due cycle - a schedule record, never a transaction. */
export interface RecurringExpenseOccurrence {
    id: string;
    recurringExpenseId: string;
    sequence: number;
    /** The date the schedule gave it - never changed. */
    scheduledDueDate: string;
    /** The date in effect - the user may move it for this cycle only. */
    dueDate: string;
    /** Copied when the cycle is created - later edits never rewrite it. */
    expectedAmount: number;
    currencyId: string;
    resolution: OccurrenceResolution | null;
    resolvedAt: string | null;
    notes: string | null;
    createdAt: string;
    updatedAt: string;
}

export interface RecurringExpensePaymentLink {
    id: string;
    recurringExpenseId: string;
    occurrenceId: string;
    transactionId: string;
    linkedAt: string;
    /** Set when unlinked; the row itself is kept as history. */
    unlinkedAt: string | null;
    unlinkReason: "USER" | null;
}

/** A refund (income linked by refund_of_transaction_id) of a linked expense. */
export interface LinkedRefundFacts {
    id: string;
    amount: number;
    status: string;
    transactionDate: string;
    deletedAt: string | null;
    /** Currency of the account the refund is booked on. */
    accountCurrencyId: string | null;
}

/**
 * The CURRENT state of a linked transaction, read live every time - the
 * source of truth for what was actually paid.
 */
export interface LinkedTransactionFacts {
    id: string;
    type: string;
    amount: number;
    status: string;
    transactionDate: string;
    payee: string | null;
    deletedAt: string | null;
    /** Currency of the transaction's account (transactions have none). */
    accountCurrencyId: string | null;
    refunds: LinkedRefundFacts[];
    /**
     * The loan record this transaction is now recorded against (an EMI
     * payment, an overdraft transaction, a disbursement or a loan
     * expense), or null. Linked after it already paid a recurring cycle,
     * it stops counting here so the same money is never counted twice.
     * Absent = not read (treated as none).
     */
    loanAssociation?: LoanAssociation | null;
    /** Display only - never used in the payment figures. */
    accountId?: string | null;
    accountName?: string | null;
    categoryName?: string | null;
    notes?: string | null;
    referenceNumber?: string | null;
}

export type LoanAssociation =
    | "LOAN_EMI"
    | "OVERDRAFT"
    | "LOAN_DISBURSEMENT"
    | "LOAN_EXPENSE";

/**
 * An Expense transaction the user may link to a cycle - read only for the
 * transaction picker. The Rust command re-checks every rule on link.
 */
export interface PaymentLinkCandidate {
    id: string;
    transactionDate: string;
    payee: string | null;
    notes: string | null;
    referenceNumber: string | null;
    amount: number;
    status: string;
    accountId: string;
    accountName: string;
    categoryName: string | null;
    paymentMethod: string | null;
}
