import { describe, expect, it } from "vitest";

import type { LinkedTransactionFacts } from "../types";

import { computeOccurrencePayment, type OccurrencePaymentInput } from "./occurrencePayment";

// ---------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------

const OCCURRENCE = {
    id: "occ-1",
    dueDate: "2027-01-15",
    expectedAmount: 25_000,
    currencyId: "INR",
    resolution: null,
} as const;

function txn(id: string, overrides: Partial<LinkedTransactionFacts> = {}): LinkedTransactionFacts {
    return {
        id,
        type: "expense",
        amount: 10_000,
        status: "CLEARED",
        transactionDate: "2027-01-10",
        payee: "Insurer",
        deletedAt: null,
        accountCurrencyId: "INR",
        refunds: [],
        ...overrides,
    };
}

function compute(
    transactions: LinkedTransactionFacts[],
    overrides: Partial<OccurrencePaymentInput> = {}
) {
    return computeOccurrencePayment({
        occurrence: OCCURRENCE,
        links: transactions.map((transaction, index) => ({
            id: `link-${index + 1}`,
            transactionId: transaction.id,
            unlinkedAt: null,
        })),
        transactions: new Map(transactions.map(transaction => [transaction.id, transaction])),
        today: "2027-01-05",
        ...overrides,
    });
}

// ---------------------------------------------------------------------
// Status from date alone
// ---------------------------------------------------------------------

describe("unpaid occurrences", () => {
    it("is Upcoming before, Due on, and Overdue after the due date", () => {
        expect(compute([], { today: "2027-01-14" })).toMatchObject({ status: "UPCOMING", isOverdue: false, daysUntilDue: 1 });
        expect(compute([], { today: "2027-01-15" })).toMatchObject({ status: "DUE", isOverdue: false, daysUntilDue: 0 });
        expect(compute([], { today: "2027-01-20" })).toMatchObject({ status: "OVERDUE", isOverdue: true, daysUntilDue: -5 });
    });

    it("has the whole expected amount remaining and nothing paid", () => {
        expect(compute([])).toMatchObject({
            expectedAmount: 25_000,
            paidAmount: 0,
            pendingAmount: 0,
            remainingAmount: 25_000,
            overpaidAmount: 0,
            paidOn: null,
            lastPaymentDate: null,
            lines: [],
        });
    });
});

// ---------------------------------------------------------------------
// The payment synchronisation scenario (Phase 2 acceptance), step by step
// ---------------------------------------------------------------------

describe("payment synchronisation scenario - yearly insurance of 25,000", () => {
    const first = txn("t-1", { amount: 10_000, transactionDate: "2027-01-08" });
    const second = txn("t-2", { amount: 15_000, transactionDate: "2027-01-12" });

    it("1. a cleared 10,000 link -> Partially Paid, 15,000 remaining", () => {
        expect(compute([first])).toMatchObject({
            status: "PARTIALLY_PAID",
            paidAmount: 10_000,
            remainingAmount: 15_000,
            lastPaymentDate: "2027-01-08",
            paidOn: null,
        });
    });

    it("2. another cleared 15,000 -> Paid, on the date the second payment completed it", () => {
        expect(compute([first, second])).toMatchObject({
            status: "PAID",
            paidAmount: 25_000,
            remainingAmount: 0,
            overpaidAmount: 0,
            paidOn: "2027-01-12",
        });
    });

    it("3. the second edited to 12,000 -> Partially Paid, 3,000 remaining", () => {
        expect(compute([first, { ...second, amount: 12_000 }])).toMatchObject({
            status: "PARTIALLY_PAID",
            paidAmount: 22_000,
            remainingAmount: 3_000,
            paidOn: null,
        });
    });

    it("4. the second soft-deleted -> Partially Paid, 15,000 remaining, listed as not counted", () => {
        const result = compute([first, { ...second, amount: 12_000, deletedAt: "2027-01-13 10:00:00" }]);

        expect(result).toMatchObject({ status: "PARTIALLY_PAID", paidAmount: 10_000, remainingAmount: 15_000 });
        expect(result.lines[1]).toMatchObject({ counted: false, excludedReason: "TRANSACTION_DELETED" });
    });

    it("5. the first unlinked -> unpaid (Upcoming before the due date)", () => {
        const result = computeOccurrencePayment({
            occurrence: OCCURRENCE,
            links: [
                { id: "link-1", transactionId: "t-1", unlinkedAt: "2027-01-14 09:00:00" },
                { id: "link-2", transactionId: "t-2", unlinkedAt: null },
            ],
            transactions: new Map([
                ["t-1", first],
                ["t-2", { ...second, amount: 12_000, deletedAt: "2027-01-13 10:00:00" }],
            ]),
            today: "2027-01-05",
        });

        expect(result).toMatchObject({ status: "UPCOMING", paidAmount: 0, remainingAmount: 25_000 });
        expect(result.lines.map(line => line.linkId)).toEqual(["link-2"]);
    });
});

// ---------------------------------------------------------------------
// Pending, multiple, overpayment
// ---------------------------------------------------------------------

describe("pending, multiple and overpaid", () => {
    it("never counts a pending transaction as paid, but shows it", () => {
        const result = compute([txn("t-1", { amount: 25_000, status: "PENDING" })], { today: "2027-01-20" });

        expect(result).toMatchObject({
            status: "OVERDUE",
            paidAmount: 0,
            pendingAmount: 25_000,
            remainingAmount: 25_000,
            isOverdue: true,
        });
        expect(result.lines[0]).toMatchObject({ counted: true, status: "PENDING" });
    });

    it("counts only the cleared part of a cleared + pending mix", () => {
        expect(compute([
            txn("t-1", { amount: 10_000 }),
            txn("t-2", { amount: 15_000, status: "PENDING" }),
        ])).toMatchObject({ status: "PARTIALLY_PAID", paidAmount: 10_000, pendingAmount: 15_000, remainingAmount: 15_000 });
    });

    it("becomes Paid when a pending payment clears", () => {
        expect(compute([
            txn("t-1", { amount: 10_000 }),
            txn("t-2", { amount: 15_000, status: "CLEARED" }),
        ]).status).toBe("PAID");
    });

    it("adds up many payments (car insurance 10,000 + 8,000 = 18,000)", () => {
        expect(compute(
            [txn("t-1", { amount: 10_000 }), txn("t-2", { amount: 8_000 })],
            { occurrence: { ...OCCURRENCE, expectedAmount: 18_000 } }
        )).toMatchObject({ status: "PAID", paidAmount: 18_000, remainingAmount: 0 });
    });

    it("reports an overpayment separately instead of discarding it", () => {
        expect(compute([txn("t-1", { amount: 20_000 }), txn("t-2", { amount: 7_500 })])).toMatchObject({
            status: "PAID",
            paidAmount: 27_500,
            remainingAmount: 0,
            overpaidAmount: 2_500,
        });
    });

    it("is still Partially Paid (and overdue) when part is paid after the due date", () => {
        expect(compute([txn("t-1")], { today: "2027-02-01" })).toMatchObject({
            status: "PARTIALLY_PAID",
            isOverdue: true,
            remainingAmount: 15_000,
        });
    });

    it("compares in minor units - 0.1 + 0.2 pays 0.3 exactly", () => {
        expect(compute(
            [txn("t-1", { amount: 0.1 }), txn("t-2", { amount: 0.2 })],
            { occurrence: { ...OCCURRENCE, expectedAmount: 0.3 } }
        )).toMatchObject({ status: "PAID", paidAmount: 0.3, remainingAmount: 0, overpaidAmount: 0 });
    });

    it("uses the currency's precision (JPY has no minor unit)", () => {
        expect(compute(
            [txn("t-1", { amount: 999.6, accountCurrencyId: "JPY" })],
            { occurrence: { ...OCCURRENCE, currencyId: "JPY", expectedAmount: 1_000 }, currencyCode: "JPY" }
        )).toMatchObject({ status: "PAID", paidAmount: 1_000 });
    });

    it("picks the completing payment by date, whatever the link order", () => {
        expect(compute([
            txn("t-late", { amount: 20_000, transactionDate: "2027-01-14" }),
            txn("t-early", { amount: 5_000, transactionDate: "2027-01-02" }),
        ])).toMatchObject({ paidOn: "2027-01-14", lastPaymentDate: "2027-01-14" });
    });
});

// ---------------------------------------------------------------------
// Refunds and reversals
// ---------------------------------------------------------------------

describe("refunds and reversals", () => {
    const refund = (id: string, amount: number, overrides: Partial<LinkedTransactionFacts["refunds"][number]> = {}) => ({
        id,
        amount,
        status: "CLEARED",
        transactionDate: "2027-01-20",
        deletedAt: null,
        accountCurrencyId: "INR",
        ...overrides,
    });

    it("deducts a cleared refund so a refunded payment is never overstated", () => {
        const result = compute([txn("t-1", { amount: 25_000, refunds: [refund("r-1", 5_000)] })]);

        expect(result).toMatchObject({ status: "PARTIALLY_PAID", paidAmount: 20_000, refundedAmount: 5_000, remainingAmount: 5_000 });
        expect(result.lines[0]).toMatchObject({ amount: 25_000, refundedAmount: 5_000, netAmount: 20_000 });
    });

    it("treats a full refund as a reversal - nothing paid", () => {
        expect(compute([txn("t-1", { amount: 25_000, refunds: [refund("r-1", 25_000)] })], { today: "2027-01-20" }))
            .toMatchObject({ status: "OVERDUE", paidAmount: 0, refundedAmount: 25_000 });
    });

    it("never lets refunds take a payment below zero", () => {
        expect(compute([
            txn("t-1", { amount: 10_000, refunds: [refund("r-1", 8_000), refund("r-2", 8_000)] }),
            txn("t-2", { amount: 5_000 }),
        ])).toMatchObject({ paidAmount: 5_000, refundedAmount: 10_000 });
    });

    it("shows a pending refund without deducting it until it clears", () => {
        expect(compute([txn("t-1", { amount: 25_000, refunds: [refund("r-1", 5_000, { status: "PENDING" })] })]))
            .toMatchObject({ status: "PAID", paidAmount: 25_000, pendingRefundAmount: 5_000 });
    });

    it("ignores a deleted refund (the payment counts in full again)", () => {
        expect(compute([txn("t-1", { amount: 25_000, refunds: [refund("r-1", 5_000, { deletedAt: "2027-01-21" })] })]))
            .toMatchObject({ status: "PAID", paidAmount: 25_000, refundedAmount: 0 });
    });

    it("ignores a refund in another currency (never converted)", () => {
        expect(compute([txn("t-1", { amount: 25_000, refunds: [refund("r-1", 50, { accountCurrencyId: "USD" })] })]))
            .toMatchObject({ status: "PAID", paidAmount: 25_000 });
    });

    it("reverses a Paid occurrence when its transaction goes back to Pending", () => {
        expect(compute([txn("t-1", { amount: 25_000, status: "PENDING" })]).status).toBe("UPCOMING");
    });
});

// ---------------------------------------------------------------------
// Transactions that do not count
// ---------------------------------------------------------------------

describe("links that are listed but not counted", () => {
    it("excludes a transaction moved to an account in another currency", () => {
        const result = compute([txn("t-1", { amount: 25_000, accountCurrencyId: "USD" })]);

        expect(result).toMatchObject({ status: "UPCOMING", paidAmount: 0 });
        expect(result.lines[0]).toMatchObject({ counted: false, excludedReason: "CURRENCY_MISMATCH" });
    });

    it("excludes a transaction no longer an Expense", () => {
        expect(compute([txn("t-1", { amount: 25_000, type: "income" })]).lines[0]).toMatchObject({
            counted: false,
            excludedReason: "NOT_AN_EXPENSE",
        });
    });

    it("lists a link whose transaction row no longer exists", () => {
        const result = computeOccurrencePayment({
            occurrence: OCCURRENCE,
            links: [{ id: "link-1", transactionId: "gone", unlinkedAt: null }],
            transactions: new Map(),
            today: "2027-01-05",
        });

        expect(result.lines[0]).toMatchObject({ counted: false, excludedReason: "TRANSACTION_MISSING", amount: 0 });
        expect(result.paidAmount).toBe(0);
    });

    it("does not count a pending amount from an excluded transaction either", () => {
        expect(compute([txn("t-1", { status: "PENDING", deletedAt: "2027-01-02" })]).pendingAmount).toBe(0);
    });
});

// ---------------------------------------------------------------------
// Skipped and superseded
// ---------------------------------------------------------------------

describe("skipped and superseded occurrences", () => {
    it("is Skipped with nothing remaining and never overdue", () => {
        expect(compute([], { occurrence: { ...OCCURRENCE, resolution: "SKIPPED" }, today: "2027-03-01" })).toMatchObject({
            status: "SKIPPED",
            isOverdue: false,
            remainingAmount: 0,
        });
    });

    it("is Superseded with nothing remaining", () => {
        expect(compute([], { occurrence: { ...OCCURRENCE, resolution: "SUPERSEDED" } })).toMatchObject({
            status: "SUPERSEDED",
            remainingAmount: 0,
        });
    });
});
