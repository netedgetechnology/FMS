import {
    currencyFractionDigits,
    DEFAULT_CURRENCY_FRACTION_DIGITS,
    fromMinorUnits,
    toMinorUnits,
} from "@/modules/budgets/services/budgetMoney";

import type { RefundOriginalFacts } from "../repositories/TransactionRefundLinkRepository";

// ---------------------------------------------------------------------
// Budgets Phase A4 (D7) - the rules for linking an income refund to its
// original expense. Pure; TransactionService applies them before saving
// a link, and refuses the save with the returned message.
//
//  - Only an INCOME transaction can be a refund, and only of a live
//    EXPENSE (not itself, not a deleted one).
//  - The refund is received in the original expense's currency (the
//    Budgets engine applies it in that currency; there is no exchange
//    rate model, so a different currency is refused rather than mixed).
//  - Partial and multiple refunds are allowed, but all live refunds of
//    one expense together may never exceed the expense's amount.
//  - Nothing here ever changes the original expense.
//
// Precision: amounts are compared in whole minor units of the ORIGINAL
// expense's currency - the same currency-specific precision the Budgets
// engine uses (budgets/services/budgetMoney.ts: INR / USD 2 decimals,
// JPY 0, KWD 3) - so a refund can never exceed the original by even the
// currency's smallest unit, and 0.1 + 0.2 never trips the limit.
// ---------------------------------------------------------------------

export interface RefundLinkCandidate {
    /** The refund's id - null while it is being created. */
    id: string | null;
    type: string;
    amount: number;
    /** Currency of the account the refund is booked on. */
    currencyId: string | null;
}

const toMinor = (value: number, fractionDigits: number) =>
    toMinorUnits(Math.abs(Number(value) || 0), fractionDigits);

const formatAmount = (minor: number, fractionDigits: number) =>
    fromMinorUnits(minor, fractionDigits).toFixed(fractionDigits);

const sumMinor = (amounts: readonly number[], fractionDigits: number) =>
    amounts.reduce((sum, amount) => sum + toMinor(amount, fractionDigits), 0);

/**
 * The minor-unit exponent of the original expense's currency: its code
 * (from the currencies table) when known, else its currency id.
 */
export function refundFractionDigits(
    original: Pick<RefundOriginalFacts, "currencyId"> & { currencyCode?: string | null }
): number {
    return currencyFractionDigits(original.currencyCode ?? original.currencyId);
}

/** The amount still refundable on an expense (never below 0). */
export function remainingRefundable(
    originalAmount: number,
    alreadyRefunded: readonly number[],
    fractionDigits: number = DEFAULT_CURRENCY_FRACTION_DIGITS
): number {
    const remaining =
        toMinor(originalAmount, fractionDigits) -
        sumMinor(alreadyRefunded, fractionDigits);

    return fromMinorUnits(Math.max(0, remaining), fractionDigits);
}

/**
 * Why `refund` cannot be linked to `original`, or null when it can.
 * `alreadyRefunded` - the amounts of the expense's OTHER live refunds.
 */
export function refundLinkError(
    refund: RefundLinkCandidate,
    original: (RefundOriginalFacts & { currencyCode?: string | null }) | null,
    alreadyRefunded: readonly number[]
): string | null {
    if (refund.type !== "income") {
        return "Only an income transaction can be recorded as a refund.";
    }

    if (!original || original.deletedAt) {
        return "The original expense for this refund no longer exists.";
    }

    if (refund.id !== null && original.id === refund.id) {
        return "A transaction cannot be a refund of itself.";
    }

    if (original.type !== "expense") {
        return "A refund can only be linked to an expense transaction.";
    }

    if (
        !refund.currencyId ||
        !original.currencyId ||
        refund.currencyId !== original.currencyId
    ) {
        return `A refund must be received in the original expense's currency (${original.currencyId ?? "unknown"}).`;
    }

    const digits = refundFractionDigits(original);
    const originalMinor = toMinor(original.amount, digits);
    const refundedMinor = sumMinor(alreadyRefunded, digits);
    const refundMinor = toMinor(refund.amount, digits);

    if (refundMinor <= 0) {
        return "A refund amount must be more than zero.";
    }

    if (refundedMinor + refundMinor > originalMinor) {
        return `Refunds of this expense would total ${formatAmount(refundedMinor + refundMinor, digits)}, more than the original ${formatAmount(originalMinor, digits)}. At most ${formatAmount(Math.max(0, originalMinor - refundedMinor), digits)} can still be refunded.`;
    }

    return null;
}

/**
 * Why an ORIGINAL expense cannot be saved at `newAmount`, or null. Its
 * live linked refunds (`refundAmounts`) may never add up to more than
 * the expense, so it can't be edited below their total. The refunds
 * themselves are never reduced, unlinked or changed. `fractionDigits`
 * is the expense's currency precision (refundFractionDigits).
 */
export function originalExpenseAmountError(
    newAmount: number,
    refundAmounts: readonly number[],
    fractionDigits: number = DEFAULT_CURRENCY_FRACTION_DIGITS
): string | null {
    const refundedMinor = sumMinor(refundAmounts, fractionDigits);

    if (refundedMinor > 0 && toMinor(newAmount, fractionDigits) < refundedMinor) {
        const total = formatAmount(refundedMinor, fractionDigits);

        return `This expense has refunds linked to it totalling ${total}, so its amount cannot be less than ${total}. Unlink or edit the refunds first.`;
    }

    return null;
}
