import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { beforeEach, describe, expect, it, vi } from "vitest";

// ---------------------------------------------------------------------
// Phase 4 - linking existing Expense transactions to a cycle.
//
// Pure helpers of paymentLinking.ts, plus the repository's REAL candidate
// and transaction-facts SQL run on a scratch in-memory database built from
// every registered migration plus 059 (never the app's DB), plus the
// payment figures those facts produce. Linking itself is done by the Rust
// command (src-tauri/src/recurring_expenses.rs, tested there); the last
// block here proves the TypeScript protected-loan list cannot silently
// drift from that command's list.
// ---------------------------------------------------------------------

let db: DatabaseSync;

const fakeProvider = {
    async execute(sql: string, binds: unknown[] = []) {
        db.prepare(sql).run(...(binds as never[]));
    },
    async select(sql: string, binds: unknown[] = []) {
        return db.prepare(sql).all(...(binds as never[]));
    },
};

vi.mock("@/core/database/engine/SQLiteProvider", () => ({
    SQLiteProvider: { getInstance: () => fakeProvider },
}));

import { migrations } from "@/core/database/migrations/registry";
import { RecurringExpensesMigration } from "@/core/database/migrations/059_recurring_expenses";

import { RecurringExpensePaymentLinkRepository } from "../repositories/RecurringExpensePaymentLinkRepository";
import type { LinkedTransactionFacts, PaymentLinkCandidate, RecurringExpensePaymentLink } from "../types";

import { computeOccurrencePayment } from "./occurrencePayment";
import {
    AROUND_DUE_DAYS,
    CANDIDATE_LIMIT,
    candidateAccounts,
    candidateWindowRange,
    canLinkToCycle,
    DEFAULT_CANDIDATE_FILTERS,
    exclusionReasonText,
    filterCandidates,
    LINE_STATE_LABELS,
    linePaymentState,
    LOAN_ASSOCIATION_LABELS,
    matchesCandidateSearch,
    PROTECTED_LOAN_LINKS,
    unlinkedHistory,
} from "./paymentLinking";

// ----------------------------- scratch DB -----------------------------

function statements(sql: string): string[] {
    return sql
        .split(";")
        .map(part => part.trim())
        .filter(part => part.length > 0 && !/^PRAGMA\s+foreign_keys\s*=\s*ON\s*$/i.test(part));
}

function freshDb(): DatabaseSync {
    const database = new DatabaseSync(":memory:", { enableForeignKeyConstraints: true });

    for (const migration of [...migrations.filter(migration => migration.version < RecurringExpensesMigration.version), RecurringExpensesMigration]) {
        for (const statement of statements(migration.sql)) {
            database.exec(statement);
        }
    }

    database.exec(`
        INSERT OR IGNORE INTO currencies (id, code, name, symbol) VALUES ('INR', 'INR', 'Indian Rupee', 'R');
        INSERT OR IGNORE INTO currencies (id, code, name, symbol) VALUES ('USD', 'USD', 'US Dollar', '$');
        INSERT INTO accounts (id, currency_id, name, account_type) VALUES ('acc-hdfc', 'INR', 'HDFC Savings', 'BANK');
        INSERT INTO accounts (id, currency_id, name, account_type) VALUES ('acc-icici', 'INR', 'ICICI Current', 'BANK');
        INSERT INTO accounts (id, currency_id, name, account_type) VALUES ('acc-usd', 'USD', 'USD Wallet', 'BANK');
        INSERT INTO categories (id, name, category_type) VALUES ('cat-ins', 'Insurance', 'EXPENSE');
    `);

    return database;
}

/**
 * Inserts a row, filling any other NOT NULL column that has no default
 * with a neutral placeholder - the loan tables have many columns that are
 * irrelevant to "is this transaction recorded against a loan".
 */
function insertRow(table: string, values: Record<string, unknown>) {
    const columns = db.prepare(`PRAGMA table_info(${table})`).all() as {
        name: string;
        type: string;
        notnull: number;
        dflt_value: unknown;
        pk: number;
    }[];
    const row: Record<string, unknown> = { ...values };

    for (const column of columns) {
        if (column.name in row || !column.notnull || column.dflt_value !== null) {
            continue;
        }

        row[column.name] = /INT|REAL|NUM/i.test(column.type)
            ? 1
            : /date/i.test(column.name)
                ? "2027-01-01"
                : `${table}-${column.name}`;
    }

    const names = Object.keys(row);

    db.prepare(`INSERT INTO ${table} (${names.join(", ")}) VALUES (${names.map(() => "?").join(", ")})`).run(
        ...(Object.values(row) as never[])
    );
}

function addTransaction(id: string, amount: number, values: Record<string, unknown> = {}) {
    insertRow("transactions", {
        id,
        account_id: "acc-hdfc",
        category_id: "cat-ins",
        payee: "Star Health",
        type: "expense",
        amount,
        transaction_date: "2027-01-10",
        status: "CLEARED",
        ...values,
    });
}

/** Valid values for CHECK-constrained columns of some protected tables. */
const LOAN_ROW_EXTRAS: Record<string, Record<string, unknown>> = {
    overdraft_transaction_links: { entry_kind: "REPAYMENT" },
    loan_initial_expenses: { expense_type: "PROCESSING_FEE", settlement: "PAID_SEPARATELY" },
};

/** Records a transaction in a protected loan table, foreign keys off (only the link matters). */
function recordAgainstLoan(table: string, transactionId: string) {
    db.exec("PRAGMA foreign_keys = OFF");

    try {
        insertRow(table, { id: `${table}-${transactionId}`, transaction_id: transactionId, ...LOAN_ROW_EXTRAS[table] });
    } finally {
        db.exec("PRAGMA foreign_keys = ON");
    }
}

function addExpenseWithCycles() {
    insertRow("recurring_expenses", {
        id: "re-1",
        name: "Medical Insurance",
        expected_amount: 25_000,
        currency_id: "INR",
        finance_type: "PERSONAL",
        frequency: "YEARLY",
        interval_unit: "YEAR",
        interval_value: 1,
        first_due_date: "2027-01-15",
        schedule_anchor_date: "2027-01-15",
        schedule_anchor_sequence: 1,
        schedule_anchor_day: 15,
        reminder_enabled: 0,
    });

    for (const [id, sequence, due] of [
        ["occ-1", 1, "2027-01-15"],
        ["occ-2", 2, "2028-01-15"],
    ] as const) {
        insertRow("recurring_expense_occurrences", {
            id,
            recurring_expense_id: "re-1",
            sequence,
            scheduled_due_date: due,
            due_date: due,
            expected_amount: 25_000,
            currency_id: "INR",
        });
    }
}

function link(id: string, occurrenceId: string, transactionId: string, unlinkedAt: string | null = null) {
    db.prepare(
        `INSERT INTO recurring_expense_payment_links
           (id, recurring_expense_id, occurrence_id, transaction_id, linked_at, unlinked_at, unlink_reason)
         VALUES (?, 're-1', ?, ?, ?, ?, ?)`
    ).run(id, occurrenceId, transactionId, `2027-01-1${id.length % 10} 10:00:00`, unlinkedAt, unlinkedAt ? "USER" : null);
}

function transactionsSnapshot() {
    return db.prepare("SELECT * FROM transactions ORDER BY id").all();
}

const repo = () => new RecurringExpensePaymentLinkRepository();

const ALL_DATES = { from: null, to: null, limit: CANDIDATE_LIMIT };

async function candidateIds(params: { currencyId?: string; from?: string | null; to?: string | null; limit?: number } = {}) {
    const rows = await repo().findLinkCandidates({ ...ALL_DATES, currencyId: "INR", ...params });
    return rows.map(row => row.id);
}

beforeEach(() => {
    db = freshDb();
    addExpenseWithCycles();
});

// ------------------- candidate eligibility (real SQL) -----------------

describe("candidates offered by the picker", () => {
    it("offers live Expense transactions of the cycle's currency - cleared and pending alike", async () => {
        addTransaction("t-cleared", 25_000);
        addTransaction("t-pending", 5_000, { status: "PENDING", transaction_date: "2027-01-12" });

        expect(await candidateIds()).toEqual(["t-pending", "t-cleared"]);

        const rows = await repo().findLinkCandidates({ ...ALL_DATES, currencyId: "INR" });

        expect(rows.find(row => row.id === "t-pending")).toMatchObject({
            status: "PENDING",
            amount: 5_000,
            accountId: "acc-hdfc",
            accountName: "HDFC Savings",
            categoryName: "Insurance",
            payee: "Star Health",
        });
    });

    it("never offers Income or Transfer transactions", async () => {
        addTransaction("t-expense", 100);
        addTransaction("t-income", 100, { type: "income" });
        addTransaction("t-transfer", 100, { type: "transfer" });

        expect(await candidateIds()).toEqual(["t-expense"]);
    });

    it("offers only transactions on accounts of the cycle's currency - never converts", async () => {
        addTransaction("t-inr", 100);
        addTransaction("t-usd", 100, { account_id: "acc-usd" });

        expect(await candidateIds({ currencyId: "INR" })).toEqual(["t-inr"]);
        expect(await candidateIds({ currencyId: "USD" })).toEqual(["t-usd"]);
    });

    it("never offers soft-deleted transactions", async () => {
        addTransaction("t-live", 100);
        addTransaction("t-deleted", 100, { deleted_at: "2027-01-11 09:00:00" });

        expect(await candidateIds()).toEqual(["t-live"]);
    });

    it("never offers a transaction already paying a cycle - this one or another", async () => {
        addTransaction("t-this", 100, { transaction_date: "2027-01-03" });
        addTransaction("t-other", 100, { transaction_date: "2027-01-02" });
        addTransaction("t-free", 100, { transaction_date: "2027-01-01" });
        link("l-this", "occ-1", "t-this");
        link("l-other", "occ-2", "t-other");

        expect(await candidateIds()).toEqual(["t-free"]);
    });

    it("offers a transaction again once its link was unlinked (history kept)", async () => {
        addTransaction("t-was-linked", 100);
        link("l-old", "occ-1", "t-was-linked", "2027-01-12 10:00:00");

        expect(await candidateIds()).toEqual(["t-was-linked"]);
        expect(await repo().getLiveLinkForTransaction("t-was-linked")).toBeNull();
        expect(await repo().getByOccurrenceIds(["occ-1"])).toHaveLength(1);
    });

    it.each(PROTECTED_LOAN_LINKS.map(entry => [entry.table, entry.association] as const))(
        "never offers a transaction recorded in %s (%s)",
        async table => {
            addTransaction("t-free", 100);
            addTransaction("t-loan", 100);
            recordAgainstLoan(table, "t-loan");

            expect(await candidateIds()).toEqual(["t-free"]);
        }
    );

    it("applies the date window inclusively and orders newest first", async () => {
        const due = "2027-01-15";
        const window = candidateWindowRange("AROUND_DUE", due, "2027-01-20");

        addTransaction("t-before", 1, { transaction_date: "2026-12-15" }); // exactly 31 days before
        addTransaction("t-first", 1, { transaction_date: "2026-12-16" }); // exactly 30 days before
        addTransaction("t-mid", 1, { transaction_date: "2027-01-15 18:30:00" });
        addTransaction("t-last", 1, { transaction_date: "2027-02-14" }); // exactly 30 days after
        addTransaction("t-after", 1, { transaction_date: "2027-02-15" });

        expect(await candidateIds(window)).toEqual(["t-last", "t-mid", "t-first"]);
        expect(await candidateIds(candidateWindowRange("ANY", due, "2027-01-20"))).toHaveLength(5);
    });

    it("returns at most the limit, and amounts are always positive", async () => {
        for (let index = 0; index < 5; index++) {
            addTransaction(`t-${index}`, -250, { transaction_date: `2027-01-0${index + 1}` });
        }

        const rows = await repo().findLinkCandidates({ ...ALL_DATES, currencyId: "INR", limit: 3 });

        expect(rows.map(row => row.id)).toEqual(["t-4", "t-3", "t-2"]);
        expect(rows.every(row => row.amount === 250)).toBe(true);
    });

    it("reading candidates changes no transaction", async () => {
        addTransaction("t-1", 100);
        addTransaction("t-2", 100, { status: "PENDING" });
        const before = transactionsSnapshot();

        await candidateIds();

        expect(transactionsSnapshot()).toEqual(before);
    });
});

// -------------------------- transaction facts -------------------------

describe("current facts of linked transactions", () => {
    it.each(PROTECTED_LOAN_LINKS.map(entry => [entry.table, entry.association] as const))(
        "a transaction in %s is reported as %s",
        async (table, association) => {
            addTransaction("t-loan", 100);
            recordAgainstLoan(table, "t-loan");

            const facts = await repo().getTransactionFacts(["t-loan"]);

            expect(facts.get("t-loan")?.loanAssociation).toBe(association);
        }
    );

    it("reads deleted transactions too (listed as not counted, never hidden), and skips missing ids", async () => {
        addTransaction("t-deleted", 100, { deleted_at: "2027-01-11 09:00:00" });

        const facts = await repo().getTransactionFacts(["t-deleted", "t-missing"]);

        expect(facts.get("t-deleted")).toMatchObject({ deletedAt: "2027-01-11 09:00:00", loanAssociation: null });
        expect(facts.has("t-missing")).toBe(false);
    });

    it("reads the account currency and refunds of each transaction", async () => {
        addTransaction("t-1", 1_000);
        addTransaction("r-1", 200, { type: "income", refund_of_transaction_id: "t-1" });

        const facts = await repo().getTransactionFacts(["t-1"]);

        expect(facts.get("t-1")).toMatchObject({ accountCurrencyId: "INR", accountName: "HDFC Savings" });
        expect(facts.get("t-1")?.refunds).toEqual([
            expect.objectContaining({ id: "r-1", amount: 200, status: "CLEARED", accountCurrencyId: "INR" }),
        ]);
    });
});

// -------------------- payment figures from live facts -----------------

async function paymentOf(occurrenceId = "occ-1", today = "2027-01-20") {
    const occurrence = db
        .prepare("SELECT id, due_date AS dueDate, expected_amount AS expectedAmount, currency_id AS currencyId, resolution FROM recurring_expense_occurrences WHERE id = ?")
        .get(occurrenceId) as { id: string; dueDate: string; expectedAmount: number; currencyId: string; resolution: null };
    const links = await repo().getByOccurrenceIds([occurrenceId]);
    const transactions = await repo().getTransactionFacts(links.map(row => row.transactionId));

    return { links, payment: computeOccurrencePayment({ occurrence, links, transactions, currencyCode: "INR", today }) };
}

describe("payment figures of a cycle (25,000 expected)", () => {
    beforeEach(() => {
        addTransaction("t-cleared", 10_000, { transaction_date: "2027-01-10" });
        addTransaction("t-pending", 5_000, { status: "PENDING", transaction_date: "2027-01-12" });
        link("l-cleared", "occ-1", "t-cleared");
        link("l-pending", "occ-1", "t-pending");
    });

    it("cleared counts as paid, pending is shown separately, remaining = expected - paid", async () => {
        const { payment } = await paymentOf();

        expect(payment).toMatchObject({
            status: "PARTIALLY_PAID",
            expectedAmount: 25_000,
            paidAmount: 10_000,
            pendingAmount: 5_000,
            remainingAmount: 15_000,
            overpaidAmount: 0,
            lastPaymentDate: "2027-01-10",
        });
        expect(payment.lines.map(linePaymentState)).toEqual(["CLEARED", "PENDING"]);
    });

    it("the pending payment counts as paid the moment its transaction clears - nothing to resync", async () => {
        db.prepare("UPDATE transactions SET status = 'CLEARED' WHERE id = 't-pending'").run();
        addTransaction("t-rest", 10_000, { transaction_date: "2027-01-14" });
        link("l-rest", "occ-1", "t-rest");

        const { payment } = await paymentOf();

        expect(payment).toMatchObject({ status: "PAID", paidAmount: 25_000, pendingAmount: 0, remainingAmount: 0, paidOn: "2027-01-14" });
    });

    it.each([
        ["deleted", "UPDATE transactions SET deleted_at = '2027-01-13' WHERE id = 't-cleared'", "TRANSACTION_DELETED", "The transaction was deleted."],
        ["changed to Income", "UPDATE transactions SET type = 'income' WHERE id = 't-cleared'", "NOT_AN_EXPENSE", "It is now an Income transaction."],
        ["moved to a USD account", "UPDATE transactions SET account_id = 'acc-usd' WHERE id = 't-cleared'", "CURRENCY_MISMATCH", "Its account is now in USD; this cycle is in INR. Currencies are never converted."],
    ])("a linked transaction later %s is listed as Not counted, with the reason", async (_label, sql, reason, text) => {
        db.exec(sql);

        const { payment } = await paymentOf();
        const line = payment.lines.find(row => row.transactionId === "t-cleared");

        expect(line).toMatchObject({ counted: false, excludedReason: reason });
        expect(linePaymentState(line!)).toBe("NOT_COUNTED");
        expect(exclusionReasonText(line!.excludedReason!, line!.transaction, "INR")).toBe(text);
        expect(payment).toMatchObject({ paidAmount: 0, pendingAmount: 5_000, remainingAmount: 25_000 });
    });

    it.each(PROTECTED_LOAN_LINKS.map(entry => [entry.table, entry.association] as const))(
        "a linked transaction later recorded in %s stops counting (never counted twice)",
        async (table, association) => {
            recordAgainstLoan(table, "t-cleared");

            const { payment } = await paymentOf();
            const line = payment.lines.find(row => row.transactionId === "t-cleared")!;

            expect(line).toMatchObject({ counted: false, excludedReason: "LOAN_LINKED" });
            expect(exclusionReasonText("LOAN_LINKED", line.transaction, "INR")).toBe(
                `It is now recorded as ${LOAN_ASSOCIATION_LABELS[association]}.`
            );
            expect(payment.paidAmount).toBe(0);
        }
    );

    it("a cleared refund reduces what the linked payment paid", async () => {
        addTransaction("r-1", 4_000, { type: "income", refund_of_transaction_id: "t-cleared" });

        const { payment } = await paymentOf();

        expect(payment).toMatchObject({ paidAmount: 6_000, refundedAmount: 4_000, remainingAmount: 19_000 });
    });

    it("unlinking removes the payment from the figures but keeps the link as history; the transaction is untouched", async () => {
        const before = transactionsSnapshot();

        db.prepare("UPDATE recurring_expense_payment_links SET unlinked_at = '2027-01-16 08:00:00', unlink_reason = 'USER' WHERE id = 'l-cleared'").run();

        const { links, payment } = await paymentOf();

        expect(payment).toMatchObject({ paidAmount: 0, pendingAmount: 5_000, remainingAmount: 25_000, status: "OVERDUE" });
        expect(payment.lines.map(line => line.linkId)).toEqual(["l-pending"]);
        expect(unlinkedHistory(links)).toEqual([
            expect.objectContaining({ id: "l-cleared", transactionId: "t-cleared", unlinkReason: "USER", unlinkedAt: "2027-01-16 08:00:00" }),
        ]);
        expect(links).toHaveLength(2);
        expect(transactionsSnapshot()).toEqual(before);
        expect(await candidateIds()).toContain("t-cleared");
    });
});

// ------------------------------ pure helpers --------------------------

function candidate(overrides: Partial<PaymentLinkCandidate>): PaymentLinkCandidate {
    return {
        id: "c",
        transactionDate: "2027-01-10",
        payee: null,
        notes: null,
        referenceNumber: null,
        amount: 100,
        status: "CLEARED",
        accountId: "acc-hdfc",
        accountName: "HDFC Savings",
        categoryName: null,
        paymentMethod: null,
        ...overrides,
    };
}

const PICKER: PaymentLinkCandidate[] = [
    candidate({ id: "a", payee: "Star Health Insurance", amount: 25_000, referenceNumber: "UTR998877", paymentMethod: "NEFT" }),
    candidate({ id: "b", payee: "Star Health", amount: 2_000, status: "PENDING", notes: "Top-up premium", accountId: "acc-icici", accountName: "ICICI Current" }),
    candidate({ id: "c", payee: "Grocer", amount: 2_000.5, categoryName: "Food" }),
];

describe("search and filters", () => {
    const ids = (filters: Partial<typeof DEFAULT_CANDIDATE_FILTERS>) =>
        filterCandidates(PICKER, { ...DEFAULT_CANDIDATE_FILTERS, ...filters }).map(row => row.id);

    it("the default filters keep everything", () => {
        expect(ids({})).toEqual(["a", "b", "c"]);
        expect(matchesCandidateSearch(PICKER[0], "   ")).toBe(true);
    });

    it("every word must appear, case-insensitive, across payee / notes / reference / account / category / method", () => {
        expect(ids({ search: "star health" })).toEqual(["a", "b"]);
        expect(ids({ search: "STAR premium" })).toEqual(["b"]);
        expect(ids({ search: "utr998877" })).toEqual(["a"]);
        expect(ids({ search: "icici" })).toEqual(["b"]);
        expect(ids({ search: "food" })).toEqual(["c"]);
        expect(ids({ search: "neft" })).toEqual(["a"]);
        expect(ids({ search: "star grocer" })).toEqual([]);
    });

    it("an amount query matches the exact amount, formatted or not", () => {
        expect(ids({ search: "2,000" })).toEqual(["b"]);
        expect(ids({ search: "25000" })).toEqual(["a"]);
        expect(ids({ search: "2000.50" })).toEqual(["c"]);
    });

    it("filters by status and by account, combined with search", () => {
        expect(ids({ status: "PENDING" })).toEqual(["b"]);
        expect(ids({ status: "CLEARED" })).toEqual(["a", "c"]);
        expect(ids({ accountId: "acc-icici" })).toEqual(["b"]);
        expect(ids({ accountId: "acc-hdfc", search: "star" })).toEqual(["a"]);
        expect(ids({ status: "PENDING", accountId: "acc-hdfc" })).toEqual([]);
    });

    it("lists each candidate account once, by name", () => {
        expect(candidateAccounts(PICKER)).toEqual([
            { id: "acc-hdfc", name: "HDFC Savings" },
            { id: "acc-icici", name: "ICICI Current" },
        ]);
        expect(candidateAccounts([])).toEqual([]);
    });
});

describe("date windows", () => {
    it("around the due date is inclusive, 30 days either side, across month and year ends", () => {
        expect(AROUND_DUE_DAYS).toBe(30);
        expect(candidateWindowRange("AROUND_DUE", "2027-01-15", "2026-06-01")).toEqual({ from: "2026-12-16", to: "2027-02-14" });
        expect(candidateWindowRange("AROUND_DUE", "2028-02-29", "2026-06-01")).toEqual({ from: "2028-01-30", to: "2028-03-30" });
    });

    it("last 90 days ends today; any date is unbounded", () => {
        expect(candidateWindowRange("LAST_90_DAYS", "2027-01-15", "2027-03-31")).toEqual({ from: "2026-12-31", to: "2027-03-31" });
        expect(candidateWindowRange("ANY", "2027-01-15", "2027-03-31")).toEqual({ from: null, to: null });
    });
});

describe("cycle and line states", () => {
    it("only open cycles accept new links", () => {
        expect(canLinkToCycle(null)).toBe(true);
        expect(canLinkToCycle("SKIPPED")).toBe(false);
        expect(canLinkToCycle("SUPERSEDED")).toBe(false);
    });

    it("a counted line is Cleared or Pending (any non-cleared status is pending); an uncounted one is Not counted", () => {
        expect(linePaymentState({ counted: true, status: "CLEARED" })).toBe("CLEARED");
        expect(linePaymentState({ counted: true, status: "PENDING" })).toBe("PENDING");
        expect(linePaymentState({ counted: true, status: "RECONCILING" })).toBe("PENDING");
        expect(linePaymentState({ counted: true, status: null })).toBe("PENDING");
        expect(linePaymentState({ counted: false, status: "CLEARED" })).toBe("NOT_COUNTED");
        expect(LINE_STATE_LABELS.NOT_COUNTED).toBe("Not counted");
    });

    it("explains every exclusion reason in plain words", () => {
        const facts = (overrides: Partial<LinkedTransactionFacts>) =>
            ({ type: "expense", accountCurrencyId: "INR", loanAssociation: null, ...overrides }) as LinkedTransactionFacts;

        expect(exclusionReasonText("TRANSACTION_MISSING", null, "INR")).toBe("The transaction no longer exists.");
        expect(exclusionReasonText("TRANSACTION_DELETED", facts({}), "INR")).toBe("The transaction was deleted.");
        expect(exclusionReasonText("NOT_AN_EXPENSE", facts({ type: "transfer" }), "INR")).toBe("It is now a Transfer transaction.");
        expect(exclusionReasonText("NOT_AN_EXPENSE", facts({ type: "other" }), "INR")).toBe("It is now not an Expense transaction.");
        expect(
            exclusionReasonText("CURRENCY_MISMATCH", facts({ accountCurrencyId: "cur-usd" }), "cur-inr", id => ({ "cur-usd": "USD", "cur-inr": "INR" })[id ?? ""] ?? "?")
        ).toBe("Its account is now in USD; this cycle is in INR. Currencies are never converted.");
        expect(exclusionReasonText("CURRENCY_MISMATCH", facts({ accountCurrencyId: null }), "INR")).toContain("an unknown currency");
        expect(exclusionReasonText("LOAN_LINKED", facts({ loanAssociation: "OVERDRAFT" }), "INR")).toBe("It is now recorded as an overdraft transaction.");
        expect(exclusionReasonText("LOAN_LINKED", facts({}), "INR")).toBe("It is now recorded as a loan transaction.");
    });

    it("a transaction missing entirely is listed as Not counted, not dropped", () => {
        const payment = computeOccurrencePayment({
            occurrence: { id: "o", dueDate: "2027-01-15", expectedAmount: 100, currencyId: "INR", resolution: null },
            links: [{ id: "l", transactionId: "gone", unlinkedAt: null }],
            transactions: new Map(),
            today: "2027-01-01",
        });

        expect(payment.lines).toEqual([expect.objectContaining({ linkId: "l", counted: false, excludedReason: "TRANSACTION_MISSING" })]);
        expect(payment.remainingAmount).toBe(100);
    });
});

describe("unlink history", () => {
    const row = (id: string, unlinkedAt: string | null): RecurringExpensePaymentLink => ({
        id,
        recurringExpenseId: "re-1",
        occurrenceId: "occ-1",
        transactionId: `t-${id}`,
        linkedAt: "2027-01-01 00:00:00",
        unlinkedAt,
        unlinkReason: unlinkedAt ? "USER" : null,
    });

    it("keeps only unlinked rows, newest unlink first, ties by id - and never mutates its input", () => {
        const links = [row("a", "2027-01-02 10:00:00"), row("live", null), row("c", "2027-01-05 10:00:00"), row("b", "2027-01-05 10:00:00")];
        const copy = structuredClone(links);

        expect(unlinkedHistory(links).map(link => link.id)).toEqual(["c", "b", "a"]);
        expect(links).toEqual(copy);
    });

    it("the same transaction can be linked, unlinked and relinked - every unlink stays in history", () => {
        const links = [
            { ...row("1", "2027-01-02 10:00:00"), transactionId: "t-x" },
            { ...row("2", "2027-01-03 10:00:00"), transactionId: "t-x" },
            { ...row("3", null), transactionId: "t-x" },
        ];

        expect(unlinkedHistory(links).map(link => link.id)).toEqual(["2", "1"]);
    });
});

// --------------- TS protected-loan list == Rust validation ------------

describe("protected loan tables stay in step with the Rust link command", () => {
    const rustSource = readFileSync(
        join(__dirname, "..", "..", "..", "..", "src-tauri", "src", "recurring_expenses.rs"),
        "utf8"
    );

    function rustChecks(): { table: string; label: string }[] {
        const body = rustSource.match(/async fn loan_association\([\s\S]*?let checks[^=]*=\s*\[([\s\S]*?)\];/);

        expect(body, "loan_association() checks array not found in recurring_expenses.rs").not.toBeNull();

        return [...body![1].matchAll(/\(\s*"([a-z_]+)"\s*,\s*"([^"]+)"\s*\)/g)].map(match => ({ table: match[1], label: match[2] }));
    }

    it("lists the same tables, in the same order", () => {
        const rust = rustChecks();

        expect(rust.length).toBeGreaterThan(0);
        expect(rust.map(check => check.table)).toEqual(PROTECTED_LOAN_LINKS.map(entry => entry.table));
        expect(rustSource).toContain(`let checks: [(&str, &str); ${PROTECTED_LOAN_LINKS.length}]`);
    });

    it("names each one the same way the UI does", () => {
        expect(rustChecks().map(check => check.label)).toEqual(
            PROTECTED_LOAN_LINKS.map(entry => LOAN_ASSOCIATION_LABELS[entry.association])
        );
    });

    it("every protected table exists in the migrated schema with a transaction_id column", () => {
        for (const { table } of PROTECTED_LOAN_LINKS) {
            const columns = (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map(column => column.name);

            expect(columns, table).toContain("transaction_id");
        }
    });

    it("no other table in the schema links a transaction to a loan without being protected", () => {
        const loanTables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND (name LIKE 'loan%' OR name LIKE 'overdraft%')").all() as { name: string }[])
            .map(row => row.name)
            .filter(table => (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).some(column => column.name === "transaction_id"));

        expect(loanTables.sort()).toEqual(PROTECTED_LOAN_LINKS.map(entry => entry.table).sort());
    });
});
