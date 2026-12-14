import { readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { AccountType } from "@/modules/accounts/types";

import type { Transaction } from "../types";

import {
    ALL_ACCOUNTS,
    ALL_MAPPING_NAMES,
    computeAccountFilterOptions,
    computeFilteredTotals,
    filterTransactionsForList,
    noMatchesMessage,
    paginateTransactions,
    showsFilteredTotals,
    type TransactionListFilter,
} from "./TransactionsPage";

// ---------------------------------------------------------------------
// Transactions page Account filter, through the same pure helpers the
// page uses for the list, the totals and pagination. Synthetic rows only.
// ---------------------------------------------------------------------

function transaction(id: string, overrides: Partial<Transaction> = {}): Transaction {
    return {
        id,
        accountId: "acc-a",
        categoryId: null,
        subcategoryId: null,
        payee: "Synthetic Payee",
        counterparty: null,
        branch: null,
        type: "expense",
        transferDirection: null,
        amount: 100,
        transactionDate: "2026-08-01",
        referenceNumber: null,
        notes: null,
        tags: null,
        status: "CLEARED",
        paymentMethod: null,
        upiReference: null,
        bankTransactionReference: null,
        cardReference: null,
        transactionType: null,
        reconciled: false,
        reconciledAt: null,
        isImported: false,
        sourceStatement: null,
        externalTransactionId: null,
        originalNarration: null,
        createdAt: "2026-08-01T00:00:00.000Z",
        updatedAt: "2026-08-01T00:00:00.000Z",
        ...overrides,
    };
}

const accountMap = new Map([
    ["acc-a", "Alpha Savings"],
    ["acc-b", "Beta Current"],
    ["acc-empty", "Empty Wallet"],
]);
const categoryMap = new Map<string, string>();

const rows: Transaction[] = [
    transaction("a-salary", { accountId: "acc-a", type: "income", amount: 5000, payee: "Salary", sourceStatement: "AlphaMap", transactionDate: "2026-08-01" }),
    transaction("a-rent", { accountId: "acc-a", type: "expense", amount: 1200, payee: "Rent", sourceStatement: "AlphaMap", transactionDate: "2026-08-05" }),
    transaction("a-coffee", { accountId: "acc-a", type: "expense", amount: 300, payee: "Coffee", sourceStatement: null, transactionDate: "2026-09-02" }),
    transaction("b-refund", { accountId: "acc-b", type: "income", amount: 700, payee: "Refund", sourceStatement: "BetaMap", transactionDate: "2026-08-03" }),
    transaction("b-grocery", { accountId: "acc-b", type: "expense", amount: 450, payee: "Grocery", sourceStatement: "BetaMap", transactionDate: "2026-09-10" }),
    // One ₹2,000 transfer A → B: one row per side, each on its own account.
    transaction("xfer-out", { accountId: "acc-a", type: "transfer", transferDirection: "OUT", amount: 2000, payee: "To Beta", transactionDate: "2026-08-10" }),
    transaction("xfer-in", { accountId: "acc-b", type: "transfer", transferDirection: "IN", amount: 2000, payee: "From Alpha", transactionDate: "2026-08-10" }),
];

function filter(overrides: Partial<TransactionListFilter> = {}): Transaction[] {
    return filterTransactionsForList(
        rows,
        { search: "", mappingName: ALL_MAPPING_NAMES, dateRange: null, accountId: ALL_ACCOUNTS, ...overrides },
        accountMap,
        categoryMap
    );
}

const ids = (list: Transaction[]) => list.map(item => item.id);

describe("Account filter - list", () => {
    it("1. All Accounts displays every transaction, in the existing order", () => {
        expect(ids(filter())).toEqual(ids(rows));
        // An absent accountId (pre-existing callers) is the same as All.
        expect(ids(filterTransactionsForList(rows, { search: "", mappingName: ALL_MAPPING_NAMES }, accountMap, categoryMap))).toEqual(ids(rows));
    });

    it("2. selecting one account displays only its transactions, order preserved", () => {
        expect(ids(filter({ accountId: "acc-a" }))).toEqual(["a-salary", "a-rent", "a-coffee", "xfer-out"]);
    });

    it("3. selecting another account updates the results", () => {
        expect(ids(filter({ accountId: "acc-b" }))).toEqual(["b-refund", "b-grocery", "xfer-in"]);
    });
});

describe("Account filter - totals", () => {
    it("4. Total Debit / Total Credit / Balance follow the selected account", () => {
        expect(computeFilteredTotals(filter())).toEqual({ totalDebit: 1200 + 300 + 450 + 2000, totalCredit: 5000 + 700 + 2000, balance: 7700 - 3950 });
        expect(computeFilteredTotals(filter({ accountId: "acc-a" }))).toEqual({ totalDebit: 1200 + 300 + 2000, totalCredit: 5000, balance: 5000 - 3500 });
        expect(computeFilteredTotals(filter({ accountId: "acc-b" }))).toEqual({ totalDebit: 450, totalCredit: 700 + 2000, balance: 2700 - 450 });
    });

    it("the totals boxes appear for a selected account or a date range, not otherwise", () => {
        expect(showsFilteredTotals(null, ALL_ACCOUNTS)).toBe(false);
        expect(showsFilteredTotals(null, "acc-a")).toBe(true);
        expect(showsFilteredTotals({ start: "2026-08-01", end: "2026-08-31" }, ALL_ACCOUNTS)).toBe(true);
    });
});

describe("Account filter - combined with other filters", () => {
    it("5. works together with Mapping Name (AND)", () => {
        expect(ids(filter({ accountId: "acc-a", mappingName: "AlphaMap" }))).toEqual(["a-salary", "a-rent"]);
        // Mapping Name from a different account: nothing - neither filter overrides the other.
        expect(filter({ accountId: "acc-a", mappingName: "BetaMap" })).toEqual([]);
    });

    it("6. works together with search and the date range (AND)", () => {
        expect(ids(filter({ accountId: "acc-a", search: "rent" }))).toEqual(["a-rent"]);
        expect(ids(filter({ accountId: "acc-b", search: "salary" }))).toEqual([]);
        expect(ids(filter({ accountId: "acc-a", dateRange: { start: "2026-09-01", end: "2026-09-30" } }))).toEqual(["a-coffee"]);
        expect(ids(filter({ accountId: "acc-b", search: "450", dateRange: { start: "2026-09-01", end: "2026-09-30" } }))).toEqual(["b-grocery"]);
        // Search by account name still works within the selection.
        expect(ids(filter({ accountId: "acc-b", search: "beta" }))).toEqual(["b-refund", "b-grocery", "xfer-in"]);
    });
});

describe("Account filter - pagination", () => {
    const many = Array.from({ length: 120 }, (_, index) =>
        transaction(`t${index}`, { accountId: index % 3 === 0 ? "acc-b" : "acc-a" })
    );
    const list = (accountId: string) =>
        filterTransactionsForList(many, { search: "", mappingName: ALL_MAPPING_NAMES, accountId }, accountMap, categoryMap);

    it("7. page 1 after a change of account shows that account's first rows", () => {
        const accountA = list("acc-a");
        expect(accountA).toHaveLength(80);
        expect(ids(paginateTransactions(accountA, 2, 50))[0]).toBe("t76");

        // The page resets to 1 on an account change (page effect keyed on accountFilter).
        const accountB = list("acc-b");
        expect(accountB).toHaveLength(40);
        expect(ids(paginateTransactions(accountB, 1, 50))).toEqual(ids(accountB));
        expect(ids(paginateTransactions(accountB, 1, 10))[0]).toBe("t0");
    });

    it("the page resets whenever the Account filter changes", () => {
        const source = readFileSync(path.resolve(__dirname, "TransactionsPage.tsx"), "utf8");
        expect(source).toMatch(
            /setCurrentPage\(1\);\s*\}, \[search, rowsPerPage, mappingNameFilter, appliedDateRange, accountFilter\]\);/
        );
    });
});

describe("Account filter - transfers", () => {
    it("8. each account shows only its own side of a transfer, counted once in its totals", () => {
        const a = filter({ accountId: "acc-a" });
        const b = filter({ accountId: "acc-b" });

        expect(ids(a).filter(id => id.startsWith("xfer"))).toEqual(["xfer-out"]);
        expect(ids(b).filter(id => id.startsWith("xfer"))).toEqual(["xfer-in"]);

        // OUT is a debit on A, IN a credit on B.
        expect(computeFilteredTotals(a.filter(row => row.type === "transfer"))).toEqual({ totalDebit: 2000, totalCredit: 0, balance: -2000 });
        expect(computeFilteredTotals(b.filter(row => row.type === "transfer"))).toEqual({ totalDebit: 0, totalCredit: 2000, balance: 2000 });

        // No omission or duplication across accounts: the per-account lists partition All.
        const union = [...a, ...b];
        expect(union).toHaveLength(rows.length);
        expect(new Set(ids(union))).toEqual(new Set(ids(rows)));
    });
});

describe("Account filter - empty account", () => {
    it("9. an account with no transactions yields an empty list with an account-specific message", () => {
        expect(filter({ accountId: "acc-empty" })).toEqual([]);
        expect(computeFilteredTotals(filter({ accountId: "acc-empty" }))).toEqual({ totalDebit: 0, totalCredit: 0, balance: 0 });
        expect(noMatchesMessage("acc-empty", "Empty Wallet", false)).toBe("No transactions in Empty Wallet yet.");
        expect(noMatchesMessage("acc-a", "Alpha Savings", true)).toBe("No transactions in Alpha Savings match your search and filters.");
        expect(noMatchesMessage(ALL_ACCOUNTS, undefined, true)).toBe("No transactions match your search.");
    });
});

describe("computeAccountFilterOptions", () => {
    const account = (id: string, name: string, type: AccountType, institutionName?: string, accountNumber?: string) => ({
        id,
        name,
        type,
        institutionName,
        accountNumber,
    });

    it("lists every loaded account by name, in the given order", () => {
        expect(
            computeAccountFilterOptions([
                account("1", "Alpha", AccountType.SAVINGS, "HDFC"),
                account("2", "Beta", AccountType.CURRENT),
            ])
        ).toEqual([
            { id: "1", label: "Alpha" },
            { id: "2", label: "Beta" },
        ]);
    });

    it("disambiguates shared names by institution, else account type, else account-number tail", () => {
        expect(
            computeAccountFilterOptions([
                account("1", "Salary", AccountType.SAVINGS, "HDFC Bank"),
                account("2", "salary ", AccountType.CREDIT_CARD),
                account("3", "Main", AccountType.SAVINGS, "SBI", "1234567890"),
                account("4", "Main", AccountType.CURRENT, "SBI", "0000004321"),
            ])
        ).toEqual([
            { id: "1", label: "Salary — HDFC Bank" },
            { id: "2", label: "salary — Credit Card" },
            { id: "3", label: "Main — SBI ••7890" },
            { id: "4", label: "Main — SBI ••4321" },
        ]);
    });
});
