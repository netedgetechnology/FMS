import { useEffect, useMemo, useState } from "react";

import { Input } from "@/components/ui/input";
import { FormField } from "@/components/forms";
import type { Account } from "@/modules/accounts/types";
import { useCurrencies } from "@/modules/currencies/hooks";

import { TransactionService } from "../services";
import type { Transaction } from "../types";

import { refundOptions } from "./refundOptions";

// ---------------------------------------------------------------------
// Budgets Phase A4 (D7) - "Refund of" on an INCOME transaction: pick the
// original expense it refunds, or leave it as ordinary income (the
// default). Shown only once the database has the refund column
// (migration 056). Nothing is linked automatically; the service checks
// every rule when the transaction is saved.
// ---------------------------------------------------------------------

interface RefundData {
    available: boolean;
    transactions: Transaction[];
    links: { id: string; refundOfTransactionId: string }[];
}

export function RefundOfField({
    value,
    onChange,
    accountId,
    accounts,
    refundId,
}: {
    value: string | null | undefined;
    onChange: (value: string | null) => void;
    accountId: string | null | undefined;
    accounts: readonly Account[];
    refundId: string | null;
}) {
    const [data, setData] = useState<RefundData | null>(null);
    const [search, setSearch] = useState("");

    useEffect(() => {
        let cancelled = false;
        const service = new TransactionService();

        Promise.all([
            service.refundLinksAvailable(),
            service.getAll(),
            service.getRefundLinkRows(),
        ])
            .then(([available, transactions, links]) => {
                if (!cancelled) {
                    setData({ available, transactions, links });
                }
            })
            .catch(error => {
                console.error("Failed to load refund options:", error);
            });

        return () => {
            cancelled = true;
        };
    }, []);

    const accountCurrencyById = useMemo(
        () => new Map(accounts.map(account => [account.id, account.currencyId])),
        [accounts]
    );

    // currency id -> code, so "refundable" amounts use the currency's own
    // precision (JPY 0 decimals, KWD 3).
    const { currencies } = useCurrencies();
    const currencyCodeById = useMemo(
        () => new Map(currencies.map(currency => [currency.id, currency.code])),
        [currencies]
    );

    const options = useMemo(
        () =>
            data
                ? refundOptions({
                      transactions: data.transactions,
                      links: data.links,
                      accountCurrencyById,
                      currencyCodeById,
                      refundAccountId: accountId,
                      refundId,
                      selectedId: value,
                      search,
                  })
                : [],
        [data, accountCurrencyById, currencyCodeById, accountId, refundId, value, search]
    );

    if (!data?.available) {
        return null;
    }

    return (
        <FormField label="Refund of (optional)" htmlFor="refundOfTransactionId">
            <div className="space-y-2" data-refund-of>
                <Input
                    placeholder="Search expenses by date, payee or amount"
                    value={search}
                    onChange={event => setSearch(event.target.value)}
                />

                <select
                    id="refundOfTransactionId"
                    name="refundOfTransactionId"
                    value={value ?? ""}
                    onChange={event => onChange(event.target.value || null)}
                    className="h-10 w-full rounded-lg border border-slate-300 bg-white px-3 text-sm text-slate-800 outline-none focus:border-slate-500"
                >
                    <option value="">Not a refund (ordinary income)</option>
                    {options.map(option => (
                        <option key={option.id} value={option.id}>
                            {option.label}
                        </option>
                    ))}
                </select>

                <p className="text-xs text-slate-500">
                    A refund reduces spending in the original expense's category, in the month of this refund. Only expenses in this account's currency are listed.
                </p>
            </div>
        </FormField>
    );
}
