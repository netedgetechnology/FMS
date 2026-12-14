import { DatabaseSync } from "node:sqlite";

import { beforeEach, describe, expect, it, vi } from "vitest";

import { migrations } from "@/core/database/migrations/registry";
import { AccountRepository } from "@/modules/accounts/repositories/AccountRepository";
import { AccountType, type Account } from "@/modules/accounts/types";

import { TransactionRepository } from "../repositories/TransactionRepository";
import {
    RELATIONSHIPS_BY_TYPE,
    loadAccountTransactionLinks,
    relationshipsFor,
    resolveAccountTransactionIds,
    type AccountTransactionLinks,
} from "../services/accountTransactionAssociation";
import type { Transaction } from "../types";

import {
    ALL_ACCOUNTS,
    ALL_MAPPING_NAMES,
    computeAccountFilterOptions,
    computeFilteredTotals,
    filterTransactionsForList,
    noMatchesMessage,
    paginateTransactions,
    type TransactionListFilter,
} from "./TransactionsPage";

// ---------------------------------------------------------------------
// Universal Account filter: for every account type, the Transactions page
// shows the transactions genuinely associated with the selected account,
// through the relationships of that type (DIRECT account_id, a card's
// CARD_REFERENCE, a loan's LOAN_LINK tables).
//
// Everything runs through the real AccountRepository, TransactionRepository
// and AccountTransactionLinkRepository against an in-memory database built
// from every registered migration - never the production database. Only
// the Tauri SQL connection is replaced. Account ids are random per run and
// names are synthetic, so nothing depends on specific records.
// ---------------------------------------------------------------------

const sqlite = { db: null as DatabaseSync | null };

vi.mock("@/core/database/engine/SQLiteProvider", () => ({
    SQLiteProvider: {
        getInstance: () => ({
            async select(sql: string, binds: unknown[] = []) {
                return sqlite.db!.prepare(sql).all(...(binds as never[]));
            },
            async execute(sql: string, binds: unknown[] = []) {
                sqlite.db!.prepare(sql).run(...(binds as never[]));
            },
        }),
    },
}));

function db(): DatabaseSync {
    return sqlite.db!;
}

function insert(table: string, row: Record<string, unknown>) {
    const keys = Object.keys(row);
    db()
        .prepare(`INSERT INTO ${table} (${keys.join(", ")}) VALUES (${keys.map(() => "?").join(", ")})`)
        .run(...(Object.values(row) as never[]));
}

const DELETED_AT = "2026-06-01T00:00:00.000Z";

function addAccount(name: string, type: AccountType, options: { deleted?: boolean; accountNumber?: string; institution?: string } = {}): string {
    const id = crypto.randomUUID();
    let institutionId: string | null = null;
    if (options.institution) {
        institutionId = crypto.randomUUID();
        insert("institutions", { id: institutionId, name: options.institution, type: "BANK" });
    }
    insert("accounts", {
        id,
        name,
        account_type: type,
        opening_balance: 0,
        currency_id: "INR",
        institution_id: institutionId,
        account_number: options.accountNumber ?? null,
        deleted_at: options.deleted ? DELETED_AT : null,
    });
    return id;
}

let sequence = 0;

function addTransaction(
    accountId: string,
    fields: {
        type: "income" | "expense" | "transfer";
        amount: number;
        direction?: "IN" | "OUT";
        date?: string;
        payee?: string;
        cardReference?: string | null;
        sourceStatement?: string | null;
        deleted?: boolean;
    }
): string {
    const id = `tx-${++sequence}`;
    insert("transactions", {
        id,
        account_id: accountId,
        type: fields.type,
        transfer_direction: fields.direction ?? null,
        amount: fields.amount,
        transaction_date: fields.date ?? "2026-05-01",
        payee: fields.payee ?? "Synthetic payee",
        card_reference: fields.cardReference ?? null,
        source_statement: fields.sourceStatement ?? null,
        status: "CLEARED",
        created_at: `2026-05-01T00:00:${String(sequence % 60).padStart(2, "0")}.000Z`,
        updated_at: "2026-05-01T00:00:00.000Z",
        deleted_at: fields.deleted ? DELETED_AT : null,
    });
    return id;
}

function addLoan(loanAccountId: string, repaymentAccountId: string, kind: "TERM_LOAN" | "OVERDRAFT", deleted = false): string {
    const id = crypto.randomUUID();
    insert("loans", {
        id,
        account_id: repaymentAccountId,
        loan_account_id: loanAccountId,
        loan_type: kind === "OVERDRAFT" ? "Overdraft" : "Term Loan",
        loan_kind: kind,
        name: "Synthetic loan",
        principal_amount: 100_000,
        interest_rate: 10,
        tenure_months: 12,
        emi_amount: 9_000,
        start_date: "2026-01-01",
        outstanding_principal: 100_000,
        currency_id: "INR",
        status: "ACTIVE",
        deleted_at: deleted ? DELETED_AT : null,
    });
    return id;
}

function linkEmi(loanId: string, transactionId: string) {
    insert("loan_schedule_payments", {
        id: crypto.randomUUID(),
        loan_id: loanId,
        schedule_id: crypto.randomUUID(),
        transaction_id: transactionId,
        payment_date: "2026-02-05",
        amount: 9_000,
        principal_amount: 8_000,
        interest_amount: 1_000,
    });
}

function linkDisbursement(loanId: string, transactionId: string | null, accountId: string) {
    insert("loan_disbursements", {
        id: crypto.randomUUID(),
        loan_id: loanId,
        sequence: ++sequence,
        disbursement_date: "2026-01-02",
        gross_amount: 100_000,
        deductions_amount: 0,
        net_amount: 100_000,
        destination_account_id: accountId,
        transaction_id: transactionId,
    });
}

function linkInitialExpense(loanId: string, transactionId: string) {
    insert("loan_initial_expenses", {
        id: crypto.randomUUID(),
        loan_id: loanId,
        expense_type: "PROCESSING_FEE",
        expense_date: "2026-01-02",
        base_amount: 1_000,
        gst_amount: 180,
        total_amount: 1_180,
        settlement: "PAID_SEPARATELY",
        transaction_id: transactionId,
    });
}

function linkOverdraft(loanId: string, transactionId: string, entryKind: "DRAWDOWN" | "REPAYMENT") {
    insert("overdraft_transaction_links", {
        id: crypto.randomUUID(),
        loan_id: loanId,
        transaction_id: transactionId,
        entry_kind: entryKind,
        link_source: "MANUAL",
    });
}

// ---------------------------------------------------------------------
// A synthetic book covering every account type and every relationship.
// ---------------------------------------------------------------------

interface Book {
    savings: string;
    current: string;
    cash: string;
    wallet: string;
    card: string;
    loan: string;
    od: string;
    deletedAccount: string;
    deletedLoanAccount: string;
    tx: Record<string, string>;
}

function seed(): Book {
    const savings = addAccount("Synthetic Savings", AccountType.SAVINGS);
    const current = addAccount("Synthetic Current", AccountType.CURRENT);
    const cash = addAccount("Synthetic Cash", AccountType.CASH);
    const wallet = addAccount("Synthetic Wallet", AccountType.WALLET);
    // Mirrors the card regression: a card account whose bank-side payment
    // is linked only through card_reference.
    const card = addAccount("Synthetic Bank Credit Card 0001", AccountType.CREDIT_CARD, { accountNumber: "XXXX0001", institution: "Synthetic Bank" });
    // Mirrors the loan regression: a loan's LOAN account with no
    // transaction posted on it; everything is linked through loan tables.
    const loan = addAccount("Synthetic Lender Capital", AccountType.LOAN, { institution: "Synthetic Lender Capital" });
    const od = addAccount("Synthetic OD", AccountType.LOAN);
    const deletedAccount = addAccount("Synthetic Closed", AccountType.SAVINGS, { deleted: true });
    const deletedLoanAccount = addAccount("Synthetic Old Loan", AccountType.LOAN);

    const tx: Record<string, string> = {};
    tx.salary = addTransaction(savings, { type: "income", amount: 50_000, date: "2026-01-01", sourceStatement: "SavingsMap", payee: "Salary" });
    tx.rent = addTransaction(savings, { type: "expense", amount: 12_000, date: "2026-01-03", sourceStatement: "SavingsMap", payee: "Rent" });
    // Transfer savings -> current: one row per side.
    tx.xferOut = addTransaction(savings, { type: "transfer", direction: "OUT", amount: 5_000, date: "2026-01-04", payee: "To current" });
    tx.xferIn = addTransaction(current, { type: "transfer", direction: "IN", amount: 5_000, date: "2026-01-04", payee: "From savings" });
    tx.supplier = addTransaction(current, { type: "expense", amount: 2_500, date: "2026-01-05", payee: "Supplier" });
    tx.cashSpend = addTransaction(cash, { type: "expense", amount: 300, date: "2026-01-06", payee: "Tea" });
    tx.walletTopUp = addTransaction(wallet, { type: "income", amount: 1_000, date: "2026-01-07", payee: "Top up" });
    tx.walletSpend = addTransaction(wallet, { type: "expense", amount: 400, date: "2026-01-08", payee: "Cab" });

    // Card: purchases and a refund on the card; the bill paid from savings
    // (Card Reference), and the matching payment credit on the card.
    tx.cardPurchase = addTransaction(card, { type: "expense", amount: 3_000, date: "2026-02-01", payee: "Shop", sourceStatement: "CardMap" });
    tx.cardPurchase2 = addTransaction(card, { type: "expense", amount: 700, date: "2026-02-02", payee: "Fuel", sourceStatement: "CardMap" });
    tx.cardRefund = addTransaction(card, { type: "income", amount: 200, date: "2026-02-03", payee: "Refund", sourceStatement: "CardMap" });
    tx.cardBillFromBank = addTransaction(savings, { type: "expense", amount: 3_500, date: "2026-02-10", payee: "Card bill", cardReference: card });
    tx.cardPaymentCredit = addTransaction(card, { type: "transfer", direction: "IN", amount: 3_500, date: "2026-02-10", payee: "Payment received" });
    // Names the card but has no structured link: never associated.
    tx.cardNamed = addTransaction(savings, { type: "expense", amount: 99, date: "2026-02-11", payee: "Synthetic Bank Credit Card 0001" });

    // Term loan repaid from current.
    const loanId = addLoan(loan, current, "TERM_LOAN");
    tx.disbursement = addTransaction(current, { type: "transfer", direction: "IN", amount: 100_000, date: "2026-03-01", payee: "Loan credit", sourceStatement: "CurrentMap" });
    tx.fee = addTransaction(current, { type: "expense", amount: 1_180, date: "2026-03-01", payee: "Processing fee" });
    tx.emi1 = addTransaction(current, { type: "expense", amount: 9_000, date: "2026-04-05", payee: "EMI", sourceStatement: "CurrentMap" });
    tx.emi2 = addTransaction(current, { type: "expense", amount: 9_000, date: "2026-05-05", payee: "EMI", sourceStatement: "OtherMap" });
    tx.lenderNamed = addTransaction(current, { type: "expense", amount: 50, date: "2026-05-06", payee: "Synthetic Lender Capital" });
    linkDisbursement(loanId, tx.disbursement, current);
    linkDisbursement(loanId, null, current); // a recorded disbursement without a bank transaction
    linkInitialExpense(loanId, tx.fee);
    linkEmi(loanId, tx.emi1);
    linkEmi(loanId, tx.emi2);

    // Overdraft on current.
    const odId = addLoan(od, current, "OVERDRAFT");
    insert("overdraft_accounts", { id: crypto.randomUUID(), loan_id: odId, account_id: current });
    tx.odDraw = addTransaction(current, { type: "income", amount: 20_000, date: "2026-05-10", payee: "OD draw" });
    tx.odRepay = addTransaction(current, { type: "expense", amount: 8_000, date: "2026-05-20", payee: "OD repay" });
    linkOverdraft(odId, tx.odDraw, "DRAWDOWN");
    linkOverdraft(odId, tx.odRepay, "REPAYMENT");

    // Deleted parents / records.
    tx.onDeletedAccount = addTransaction(deletedAccount, { type: "expense", amount: 10, date: "2026-05-21" });
    const oldLoan = addLoan(deletedLoanAccount, current, "TERM_LOAN", true);
    tx.oldEmi = addTransaction(current, { type: "expense", amount: 9_000, date: "2026-05-22", payee: "Old EMI" });
    linkEmi(oldLoan, tx.oldEmi);
    tx.deletedEmi = addTransaction(current, { type: "expense", amount: 9_000, date: "2026-05-23", deleted: true });
    linkEmi(loanId, tx.deletedEmi);

    return { savings, current, cash, wallet, card, loan, od, deletedAccount, deletedLoanAccount, tx };
}

let book: Book;
let accounts: Account[];
let transactions: Transaction[];
let links: AccountTransactionLinks;

async function load() {
    [accounts, transactions, links] = await Promise.all([
        new AccountRepository().getAll(),
        new TransactionRepository().getAll(),
        loadAccountTransactionLinks(),
    ]);
}

beforeEach(async () => {
    const memory = new DatabaseSync(":memory:", { enableForeignKeyConstraints: false });
    for (const migration of migrations) {
        for (const statement of migration.sql.split(";").map(part => part.trim()).filter(Boolean)) {
            if (!/^PRAGMA\s+foreign_keys\s*=\s*ON\s*$/i.test(statement)) memory.exec(statement);
        }
    }
    sqlite.db = memory;
    sequence = 0;
    book = seed();
    await load();
});

/** Exactly what the page does: resolve the selected account, then filter. */
function view(accountId: string, overrides: Partial<TransactionListFilter> = {}): Transaction[] {
    const account = accountId === ALL_ACCOUNTS ? undefined : accounts.find(item => item.id === accountId);
    return filterTransactionsForList(
        transactions,
        {
            search: "",
            mappingName: ALL_MAPPING_NAMES,
            dateRange: null,
            accountId,
            accountTransactionIds: account ? resolveAccountTransactionIds(account, transactions, links) : undefined,
            ...overrides,
        },
        new Map(accounts.map(item => [item.id, item.name])),
        new Map()
    );
}

const sortedIds = (list: readonly Transaction[]) => list.map(item => item.id).sort();
const expected = (...keys: string[]) => keys.map(key => book.tx[key]).sort();

describe("Universal Account filter - account types", () => {
    it("1. savings: its own rows, including its transfer side and a card bill it paid", () => {
        expect(sortedIds(view(book.savings))).toEqual(expected("salary", "rent", "xferOut", "cardBillFromBank", "cardNamed"));
    });

    it("2. current: its own rows, including loan/OD-linked rows posted on it", () => {
        expect(sortedIds(view(book.current))).toEqual(
            expected("xferIn", "supplier", "disbursement", "fee", "emi1", "emi2", "lenderNamed", "odDraw", "odRepay", "oldEmi")
        );
    });

    it("3. credit card: purchases, refund, payment credit and the bank-side payment (Card Reference)", () => {
        expect(sortedIds(view(book.card))).toEqual(expected("cardPurchase", "cardPurchase2", "cardRefund", "cardPaymentCredit", "cardBillFromBank"));
    });

    it("4. loan: EMI payments, disbursement and initial expense linked to the loan", () => {
        expect(sortedIds(view(book.loan))).toEqual(expected("disbursement", "fee", "emi1", "emi2"));
    });

    it("5. overdraft: its linked drawdowns and repayments", () => {
        expect(sortedIds(view(book.od))).toEqual(expected("odDraw", "odRepay"));
    });

    it("6. cash and 7. wallet: their own rows", () => {
        expect(sortedIds(view(book.cash))).toEqual(expected("cashSpend"));
        expect(sortedIds(view(book.wallet))).toEqual(expected("walletTopUp", "walletSpend"));
    });

    it("every AccountType declares its relationships; all include DIRECT", () => {
        expect(Object.keys(RELATIONSHIPS_BY_TYPE).sort()).toEqual(Object.values(AccountType).sort());
        for (const type of Object.values(AccountType)) expect(relationshipsFor(type)).toContain("DIRECT");
        // An unrecognised stored type still works on its direct rows.
        expect(relationshipsFor("SOMETHING_NEW")).toEqual(["DIRECT"]);
    });
});

describe("Universal Account filter - regressions", () => {
    it("8. a credit card whose bank-side payment is linked only by Card Reference shows it", () => {
        const card = view(book.card);
        expect(card.map(item => item.id)).toContain(book.tx.cardBillFromBank);
        // The payment stays a debit, as stored on the bank account.
        expect(card.find(item => item.id === book.tx.cardBillFromBank)).toMatchObject({ accountId: book.savings, type: "expense", amount: 3_500 });
    });

    it("8b. a card with no transactions and no Card Reference shows the empty state", async () => {
        const fresh = addAccount("Synthetic New Card 9999", AccountType.CREDIT_CARD);
        await load();
        expect(view(fresh)).toEqual([]);
        expect(computeFilteredTotals(view(fresh))).toEqual({ totalDebit: 0, totalCredit: 0, balance: 0 });
        expect(noMatchesMessage(fresh, "Synthetic New Card 9999", false)).toBe("No transactions in Synthetic New Card 9999 yet.");
    });

    it("9. a loan account with no transactions posted on it is not empty", () => {
        expect(transactions.filter(item => item.accountId === book.loan)).toEqual([]);
        expect(view(book.loan)).toHaveLength(4);
    });
});

describe("Universal Account filter - relationships", () => {
    it("10. card purchases, 11. card payments + their bank debit", () => {
        expect(sortedIds(view(book.card))).toEqual(expect.arrayContaining(expected("cardPurchase", "cardPurchase2", "cardPaymentCredit", "cardBillFromBank")));
        expect(sortedIds(view(book.savings))).toEqual(expect.arrayContaining(expected("cardBillFromBank")));
    });

    it("12-15. EMI, disbursement, initial expense and overdraft entries show under both loan/OD and the bank", () => {
        const current = sortedIds(view(book.current));
        for (const key of ["emi1", "emi2", "disbursement", "fee", "odDraw", "odRepay"]) expect(current).toContain(book.tx[key]);
        expect(sortedIds(view(book.loan))).toEqual(expected("disbursement", "fee", "emi1", "emi2"));
        expect(sortedIds(view(book.od))).toEqual(expected("odDraw", "odRepay"));
    });

    it("16-17. incoming and outgoing transfers: each side once, in its own account and direction", () => {
        expect(sortedIds(view(book.savings))).toContain(book.tx.xferOut);
        expect(sortedIds(view(book.savings))).not.toContain(book.tx.xferIn);
        expect(sortedIds(view(book.current))).toContain(book.tx.xferIn);
        expect(sortedIds(view(book.current))).not.toContain(book.tx.xferOut);
        expect(computeFilteredTotals(view(book.savings).filter(item => item.type === "transfer"))).toEqual({ totalDebit: 5_000, totalCredit: 0, balance: -5_000 });
        expect(computeFilteredTotals(view(book.current).filter(item => item.type === "transfer"))).toEqual({ totalDebit: 0, totalCredit: 105_000, balance: 105_000 });
    });

    it("18. deleted accounts, deleted loans and deleted transactions are excluded", () => {
        // A deleted account is not offered; its rows only reach All via live transactions (none live here).
        expect(computeAccountFilterOptions(accounts).map(option => option.id)).not.toContain(book.deletedAccount);
        expect(view(book.deletedLoanAccount)).toEqual([]);
        expect(sortedIds(view(book.loan))).not.toContain(book.tx.deletedEmi);
        expect(sortedIds(view(ALL_ACCOUNTS))).not.toContain(book.tx.deletedEmi);
    });

    it("text never associates: payee naming the card or the lender is not linked", () => {
        expect(sortedIds(view(book.card))).not.toContain(book.tx.cardNamed);
        expect(sortedIds(view(book.loan))).not.toContain(book.tx.lenderNamed);
    });
});

describe("Universal Account filter - general behaviour", () => {
    it("19-20. accounts created later work with no code or configuration, ids discovered from the database", async () => {
        const newCard = addAccount("Synthetic Second Card", AccountType.CREDIT_CARD);
        const newLoanAccount = addAccount("Synthetic Second Loan", AccountType.LOAN);
        const newWallet = addAccount("Synthetic Second Wallet", AccountType.WALLET);
        const purchase = addTransaction(newCard, { type: "expense", amount: 111, date: "2026-06-01" });
        const payment = addTransaction(book.current, { type: "expense", amount: 111, date: "2026-06-02", cardReference: newCard });
        const newLoan = addLoan(newLoanAccount, book.savings, "TERM_LOAN");
        const emi = addTransaction(book.savings, { type: "expense", amount: 222, date: "2026-06-03" });
        linkEmi(newLoan, emi);
        const spend = addTransaction(newWallet, { type: "expense", amount: 33, date: "2026-06-04" });
        await load();

        expect(computeAccountFilterOptions(accounts).map(option => option.id)).toEqual(expect.arrayContaining([newCard, newLoanAccount, newWallet]));
        expect(sortedIds(view(newCard))).toEqual([purchase, payment].sort());
        expect(sortedIds(view(newLoanAccount))).toEqual([emi]);
        expect(sortedIds(view(newWallet))).toEqual([spend]);
    });

    it("21. no duplicate ids in any account view, even when several relationships match", () => {
        // Card Reference pointing at the card it is booked on matches DIRECT and CARD_REFERENCE.
        addTransaction(book.card, { type: "expense", amount: 5, cardReference: book.card });
        return load().then(() => {
            for (const option of computeAccountFilterOptions(accounts)) {
                const ids = view(option.id).map(item => item.id);
                expect(new Set(ids).size).toBe(ids.length);
            }
        });
    });

    it("22. summary totals always match the displayed rows", () => {
        for (const option of computeAccountFilterOptions(accounts)) {
            const shown = view(option.id);
            const debit = shown.filter(item => item.type === "expense" || (item.type === "transfer" && item.transferDirection === "OUT")).reduce((sum, item) => sum + item.amount, 0);
            const credit = shown.filter(item => item.type === "income" || (item.type === "transfer" && item.transferDirection === "IN")).reduce((sum, item) => sum + item.amount, 0);
            expect(computeFilteredTotals(shown)).toEqual({ totalDebit: debit, totalCredit: credit, balance: credit - debit });
        }
        expect(computeFilteredTotals(view(book.loan))).toEqual({ totalDebit: 1_180 + 9_000 + 9_000, totalCredit: 100_000, balance: 100_000 - 19_180 });
    });

    it("23. All Accounts lists every live transaction once, in repository order", () => {
        expect(view(ALL_ACCOUNTS).map(item => item.id)).toEqual(transactions.map(item => item.id));
        expect(new Set(view(ALL_ACCOUNTS).map(item => item.id)).size).toBe(transactions.length);
    });

    it("24-26. combines with Mapping Name, search and date range (AND)", () => {
        expect(sortedIds(view(book.loan, { mappingName: "CurrentMap" }))).toEqual(expected("disbursement", "emi1"));
        expect(sortedIds(view(book.card, { mappingName: "CardMap" }))).toEqual(expected("cardPurchase", "cardPurchase2", "cardRefund"));
        expect(sortedIds(view(book.loan, { search: "emi" }))).toEqual(expected("emi1", "emi2"));
        expect(sortedIds(view(book.card, { search: "3,500" }))).toEqual(expected("cardBillFromBank", "cardPaymentCredit"));
        expect(sortedIds(view(book.loan, { dateRange: { start: "2026-05-01", end: "2026-05-31" } }))).toEqual(expected("emi2"));
        expect(view(book.loan, { mappingName: "SavingsMap" })).toEqual([]);
    });

    it("27. pagination pages the associated rows (page reset is keyed on the Account filter)", () => {
        const current = view(book.current);
        expect(paginateTransactions(current, 1, 5)).toEqual(current.slice(0, 5));
        expect(paginateTransactions(current, 2, 5)).toEqual(current.slice(5, 10));
        expect(paginateTransactions(view(book.loan), 1, 50)).toEqual(view(book.loan));
    });

    it("28. empty state for an account with nothing associated, and when filters leave nothing", () => {
        const empty = addAccount("Synthetic Empty Savings", AccountType.SAVINGS);
        return load().then(() => {
            expect(view(empty)).toEqual([]);
            expect(view(book.loan, { search: "no such thing" })).toEqual([]);
            expect(noMatchesMessage(book.loan, "Synthetic Lender Capital", true)).toBe("No transactions in Synthetic Lender Capital match your search and filters.");
        });
    });
});
