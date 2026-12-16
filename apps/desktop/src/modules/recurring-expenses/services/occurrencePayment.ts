import {
    currencyFractionDigits,
    fromMinorUnits,
    toMinorUnits,
} from "@/modules/budgets/services/budgetMoney";

import type {
    LinkedTransactionFacts,
    RecurringExpenseOccurrence,
    RecurringExpensePaymentLink,
} from "../types";

import { daysUntilDue } from "./recurrence";

// ---------------------------------------------------------------------
// Recurring Expenses - what an occurrence has actually been paid.
//
// Pure. Nothing here is stored: the result is worked out from the CURRENT
// state of the linked transactions every time, so editing a transaction's
// amount or date, switching it between Pending and Cleared, refunding it,
// soft-deleting it or unlinking it is reflected the next time the
// occurrence is read - there is no synchronisation step that could be
// missed. The transactions themselves are never changed.
//
// Rules:
//  - Only live links count (an unlinked link is history).
//  - A linked transaction counts only while it is live (not soft-deleted),
//    an Expense, and booked in the occurrence's currency (on an account of
//    that currency - transactions carry no currency of their own). Any
//    other is listed with the reason it is not counted. Currencies are
//    never converted. A transaction later recorded against a loan (EMI,
//    overdraft, disbursement or loan expense) stops counting too, so the
//    same money is never counted twice; its link is kept, not removed.
//  - CLEARED transactions are payments. PENDING ones are shown
//    separately and never count as paid.
//  - Refunds: live CLEARED refunds of a linked transaction (income linked
//    to it through refund_of_transaction_id, in the same currency) reduce
//    what it paid, never below zero - so a refunded or reversed payment
//    never overstates the amount paid. Pending refunds are shown
//    separately and do not reduce it until they clear (symmetric with
//    pending payments).
//  - Paid = net cleared amount covers the expected amount. Anything above
//    it is an overpayment, reported separately and never discarded.
//  - Amounts are compared in whole minor units of the occurrence's
//    currency (as the Budgets engine and the refund rules do), so
//    0.1 + 0.2 never misses a total by a fraction of a paisa.
// ---------------------------------------------------------------------

export type OccurrencePaymentStatus =
    | "UPCOMING"
    | "DUE"
    | "OVERDUE"
    | "PARTIALLY_PAID"
    | "PAID"
    | "SKIPPED"
    | "SUPERSEDED";

export type LinkExclusionReason =
    | "TRANSACTION_MISSING"
    | "TRANSACTION_DELETED"
    | "NOT_AN_EXPENSE"
    | "CURRENCY_MISMATCH"
    | "LOAN_LINKED";

export interface OccurrencePaymentLine {
    linkId: string;
    transactionId: string;
    /** Null only when the transaction row no longer exists at all. */
    transaction: LinkedTransactionFacts | null;
    /** "CLEARED" | "PENDING" (or another stored status, counted as pending). */
    status: string | null;
    amount: number;
    /** Live cleared refunds of this transaction (same currency). */
    refundedAmount: number;
    /** Live pending refunds of this transaction (same currency). */
    pendingRefundAmount: number;
    /** amount - refundedAmount, never below 0. */
    netAmount: number;
    counted: boolean;
    excludedReason: LinkExclusionReason | null;
}

export interface OccurrencePayment {
    occurrenceId: string;
    status: OccurrencePaymentStatus;
    /** Past its due date and not paid / skipped / superseded. */
    isOverdue: boolean;
    /** 0 = due today, negative = days overdue. */
    daysUntilDue: number;
    expectedAmount: number;
    /** Net cleared payments that count. */
    paidAmount: number;
    /** Net pending payments that count - shown, never paid. */
    pendingAmount: number;
    /** Cleared refunds already deducted from paidAmount. */
    refundedAmount: number;
    /** Pending refunds - not deducted until they clear. */
    pendingRefundAmount: number;
    /** expected - paid, never below 0 (0 when skipped / superseded). */
    remainingAmount: number;
    /** paid - expected when above 0. */
    overpaidAmount: number;
    /** The date of the cleared payment that completed it (PAID only). */
    paidOn: string | null;
    /** The latest counted cleared payment date. */
    lastPaymentDate: string | null;
    lines: OccurrencePaymentLine[];
}

export interface OccurrencePaymentInput {
    occurrence: Pick<
        RecurringExpenseOccurrence,
        "id" | "dueDate" | "expectedAmount" | "currencyId" | "resolution"
    >;
    /** Every link of the occurrence (unlinked ones are ignored). */
    links: readonly Pick<
        RecurringExpensePaymentLink,
        "id" | "transactionId" | "unlinkedAt"
    >[];
    /** Live facts per transaction id; a missing entry = row not found. */
    transactions: ReadonlyMap<string, LinkedTransactionFacts>;
    /** The occurrence currency's code (for its precision); id if unknown. */
    currencyCode?: string | null;
    /** Local calendar date, YYYY-MM-DD. */
    today: string;
}

function exclusionReason(
    transaction: LinkedTransactionFacts | null,
    currencyId: string
): LinkExclusionReason | null {
    if (transaction === null) {
        return "TRANSACTION_MISSING";
    }

    if (transaction.deletedAt !== null) {
        return "TRANSACTION_DELETED";
    }

    if (transaction.type !== "expense") {
        return "NOT_AN_EXPENSE";
    }

    if (transaction.accountCurrencyId !== currencyId) {
        return "CURRENCY_MISMATCH";
    }

    if ((transaction.loanAssociation ?? null) !== null) {
        return "LOAN_LINKED";
    }

    return null;
}

export function computeOccurrencePayment(
    input: OccurrencePaymentInput
): OccurrencePayment {
    const { occurrence, today } = input;
    const digits = currencyFractionDigits(
        input.currencyCode ?? occurrence.currencyId
    );
    const minor = (value: number) => toMinorUnits(Math.abs(Number(value) || 0), digits);
    const money = (value: number) => fromMinorUnits(value, digits);

    let paidMinor = 0;
    let pendingMinor = 0;
    let refundedMinor = 0;
    let pendingRefundMinor = 0;

    const lines: OccurrencePaymentLine[] = [];
    const clearedForCompletion: { date: string; id: string; net: number }[] = [];

    for (const link of input.links) {
        if (link.unlinkedAt !== null) {
            continue;
        }

        const transaction = input.transactions.get(link.transactionId) ?? null;
        const excludedReason = exclusionReason(transaction, occurrence.currencyId);
        const amountMinor = transaction ? minor(transaction.amount) : 0;

        let lineRefundMinor = 0;
        let linePendingRefundMinor = 0;

        for (const refund of transaction?.refunds ?? []) {
            if (refund.deletedAt !== null || refund.accountCurrencyId !== occurrence.currencyId) {
                continue;
            }

            if (refund.status === "CLEARED") {
                lineRefundMinor += minor(refund.amount);
            } else {
                linePendingRefundMinor += minor(refund.amount);
            }
        }

        lineRefundMinor = Math.min(lineRefundMinor, amountMinor);

        const netMinor = amountMinor - lineRefundMinor;
        const counted = excludedReason === null;
        const status = transaction?.status ?? null;

        if (counted && transaction) {
            if (status === "CLEARED") {
                paidMinor += netMinor;
                refundedMinor += lineRefundMinor;
                clearedForCompletion.push({
                    date: transaction.transactionDate.slice(0, 10),
                    id: transaction.id,
                    net: netMinor,
                });
            } else {
                pendingMinor += netMinor;
            }

            pendingRefundMinor += linePendingRefundMinor;
        }

        lines.push({
            linkId: link.id,
            transactionId: link.transactionId,
            transaction,
            status,
            amount: money(amountMinor),
            refundedAmount: money(lineRefundMinor),
            pendingRefundAmount: money(linePendingRefundMinor),
            netAmount: money(netMinor),
            counted,
            excludedReason,
        });
    }

    const expectedMinor = minor(occurrence.expectedAmount);
    const isPaid = expectedMinor > 0 && paidMinor >= expectedMinor;

    let paidOn: string | null = null;

    if (isPaid) {
        let running = 0;

        for (const payment of [...clearedForCompletion].sort(
            (a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id)
        )) {
            running += payment.net;

            if (running >= expectedMinor) {
                paidOn = payment.date;
                break;
            }
        }
    }

    const lastPaymentDate =
        clearedForCompletion
            .filter(payment => payment.net > 0)
            .map(payment => payment.date)
            .sort()
            .pop() ?? null;

    const daysLeft = daysUntilDue(occurrence.dueDate, today);
    const resolved = occurrence.resolution !== null;

    let status: OccurrencePaymentStatus;

    if (occurrence.resolution === "SUPERSEDED") {
        status = "SUPERSEDED";
    } else if (occurrence.resolution === "SKIPPED") {
        status = "SKIPPED";
    } else if (isPaid) {
        status = "PAID";
    } else if (paidMinor > 0) {
        status = "PARTIALLY_PAID";
    } else if (daysLeft < 0) {
        status = "OVERDUE";
    } else if (daysLeft === 0) {
        status = "DUE";
    } else {
        status = "UPCOMING";
    }

    return {
        occurrenceId: occurrence.id,
        status,
        isOverdue: !resolved && !isPaid && daysLeft < 0,
        daysUntilDue: daysLeft,
        expectedAmount: money(expectedMinor),
        paidAmount: money(paidMinor),
        pendingAmount: money(pendingMinor),
        refundedAmount: money(refundedMinor),
        pendingRefundAmount: money(pendingRefundMinor),
        remainingAmount: resolved ? 0 : money(Math.max(0, expectedMinor - paidMinor)),
        overpaidAmount: money(Math.max(0, paidMinor - expectedMinor)),
        paidOn,
        lastPaymentDate,
        lines,
    };
}
