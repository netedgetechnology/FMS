import {
    currencyFractionDigits,
    fromMinorUnits,
    toMinorUnits,
} from "@/modules/budgets/services/budgetMoney";

import type { Transaction } from "../types";

// ---------------------------------------------------------------------
// Budgets Phase A4 (D7) - the expenses an income refund can be linked
// to, for the "Refund of" picker. Pure (no I/O); TransactionService
// re-checks every rule when the link is saved (refundLink.ts).
// ---------------------------------------------------------------------

export interface RefundOption {
    id: string;
    label: string;
    /** Still refundable, leaving out the refund being edited. */
    remaining: number;
}

export interface RefundOptionsInput {
    /** Live transactions (TransactionService.getAll). */
    transactions: readonly Pick<
        Transaction,
        "id" | "type" | "amount" | "accountId" | "payee" | "transactionDate"
    >[];
    /** Live refund links (refund id -> original id). */
    links: readonly { id: string; refundOfTransactionId: string }[];
    /** account id -> currency id. */
    accountCurrencyById: ReadonlyMap<string, string | null | undefined>;
    /**
     * currency id -> currency code, for the currency's precision (JPY 0
     * decimals, INR 2, KWD 3 - budgetMoney.ts). Without it the currency
     * id itself is read as the code.
     */
    currencyCodeById?: ReadonlyMap<string, string>;
    /** The account the refund is booked on. */
    refundAccountId: string | null | undefined;
    /** The refund being edited (null while creating). */
    refundId: string | null;
    /** The currently selected original, always kept in the list. */
    selectedId: string | null | undefined;
    /** Free-text filter over date, payee and amount. */
    search: string;
    /** At most this many options (the selected one is always added). */
    limit?: number;
}

export function refundOptions(input: RefundOptionsInput): RefundOption[] {
    const refundCurrency = input.refundAccountId
        ? input.accountCurrencyById.get(input.refundAccountId) ?? null
        : null;

    // Every listed expense is in the refund's currency, so one precision
    // applies to all of them.
    const digits = currencyFractionDigits(
        refundCurrency
            ? input.currencyCodeById?.get(refundCurrency) ?? refundCurrency
            : null
    );
    const toMinor = (value: number) =>
        toMinorUnits(Math.abs(Number(value) || 0), digits);

    const amountById = new Map(input.transactions.map(t => [t.id, t.amount]));
    const refundedMinor = new Map<string, number>();

    for (const link of input.links) {
        if (link.id === input.refundId) {
            continue;
        }

        refundedMinor.set(
            link.refundOfTransactionId,
            (refundedMinor.get(link.refundOfTransactionId) ?? 0) +
                toMinor(amountById.get(link.id) ?? 0)
        );
    }

    const needle = input.search.trim().toLowerCase();

    const all = input.transactions
        .filter(
            t =>
                t.type === "expense" &&
                t.id !== input.refundId &&
                refundCurrency !== null &&
                input.accountCurrencyById.get(t.accountId) === refundCurrency
        )
        .map(t => {
            const remainingMinor = Math.max(
                0,
                toMinor(t.amount) - (refundedMinor.get(t.id) ?? 0)
            );
            const remaining = fromMinorUnits(remainingMinor, digits);
            const amount = fromMinorUnits(toMinor(t.amount), digits).toFixed(digits);
            const remainingText = remaining.toFixed(digits);

            return {
                id: t.id,
                date: t.transactionDate.slice(0, 10),
                remaining,
                label: `${t.transactionDate.slice(0, 10)} · ${t.payee || "(no payee)"} · ${amount}${
                    remainingText !== amount ? ` (refundable ${remainingText})` : ""
                }`,
            };
        })
        .sort((a, b) => b.date.localeCompare(a.date) || a.id.localeCompare(b.id));

    const selected = all.find(option => option.id === input.selectedId);

    const matching = all.filter(
        option =>
            option.id !== input.selectedId &&
            option.remaining > 0 &&
            (needle === "" || option.label.toLowerCase().includes(needle))
    );

    return [
        ...(selected ? [selected] : []),
        ...matching.slice(0, input.limit ?? 50),
    ].map(({ id, label, remaining }) => ({ id, label, remaining }));
}
