import { DatabaseSync } from "node:sqlite";

import { beforeEach, describe, expect, it, vi } from "vitest";

import { TransactionRefundLinkMigration } from "@/core/database/migrations/056_transaction_refund_link";
import { migrations } from "@/core/database/migrations/registry";

import { refundOptions } from "../components/refundOptions";
import { REFUND_LINKS_UNAVAILABLE_MESSAGE } from "../repositories/TransactionRefundLinkRepository";

import { originalExpenseAmountError, refundFractionDigits, refundLinkError, remainingRefundable } from "./refundLink";
import { TransactionService } from "./TransactionService";

// ---------------------------------------------------------------------
// Budgets Phase A4 (D7) - linking an income refund to its original
// expense: the rules, the picker's list, and TransactionService on a
// real schema (the registry, migration 056 included or left out).
// ---------------------------------------------------------------------

const original = {
    id: "exp-1",
    type: "expense",
    amount: 10000,
    accountId: "acc-inr",
    currencyId: "INR",
    currencyCode: "INR",
    deletedAt: null,
};

describe("refundLinkError (pure rules)", () => {
    const refund = { id: null, type: "income", amount: 2000, currencyId: "INR" };

    it("accepts a partial refund, and further refunds up to exactly the original amount", () => {
        expect(refundLinkError(refund, original, [])).toBeNull();
        expect(refundLinkError(refund, original, [2000, 1000])).toBeNull();
        expect(refundLinkError({ ...refund, amount: 7000 }, original, [2000, 1000])).toBeNull();
    });

    it("rejects a cumulative over-refund and says how much is left", () => {
        expect(refundLinkError({ ...refund, amount: 7000.01 }, original, [2000, 1000])).toMatch(
            /would total 10000\.01, more than the original 10000\.00\. At most 7000\.00 can still be refunded/
        );
        expect(refundLinkError({ ...refund, amount: 10000.01 }, original, [])).toMatch(/more than the original/);
    });

    it("compares in minor units (0.1 + 0.2 refunds of 0.3 are fine)", () => {
        expect(refundLinkError({ ...refund, amount: 0.2 }, { ...original, amount: 0.3 }, [0.1])).toBeNull();
    });

    it("only income can be a refund, only of a live expense, not of itself, in the same currency, above zero", () => {
        expect(refundLinkError({ ...refund, type: "expense" }, original, [])).toMatch(/Only an income/);
        expect(refundLinkError({ ...refund, type: "transfer" }, original, [])).toMatch(/Only an income/);
        expect(refundLinkError(refund, null, [])).toMatch(/no longer exists/);
        expect(refundLinkError(refund, { ...original, deletedAt: "2026-12-01" }, [])).toMatch(/no longer exists/);
        expect(refundLinkError(refund, { ...original, type: "income" }, [])).toMatch(/only be linked to an expense/);
        expect(refundLinkError({ ...refund, id: "exp-1" }, original, [])).toMatch(/itself/);
        expect(refundLinkError({ ...refund, currencyId: "USD" }, original, [])).toMatch(/currency \(INR\)/);
        expect(refundLinkError({ ...refund, amount: 0 }, original, [])).toMatch(/more than zero/);
    });

    it("remainingRefundable never goes below zero", () => {
        expect(remainingRefundable(10000, [2000, 1000])).toBe(7000);
        expect(remainingRefundable(100, [150])).toBe(0);
    });
});

describe("currency precision (JPY 0, INR / USD 2, KWD 3 decimals - budgetMoney.ts)", () => {
    const jpy = { ...original, amount: 10000, currencyId: "JPY", currencyCode: "JPY" };
    const kwd = { ...original, amount: 10.5, currencyId: "KWD", currencyCode: "KWD" };
    const usd = { ...original, amount: 99.99, currencyId: "USD", currencyCode: "USD" };
    const refundIn = (currencyId: string, amount: number) => ({ id: null, type: "income", amount, currencyId });

    it("the precision comes from the original's currency code (falling back to its id)", () => {
        expect([jpy, original, usd, kwd].map(refundFractionDigits)).toEqual([0, 2, 2, 3]);
        expect(refundFractionDigits({ currencyId: "KWD", currencyCode: null })).toBe(3);
        expect(refundFractionDigits({ currencyId: "cur-uuid", currencyCode: "JPY" })).toBe(0);
    });

    it("INR / USD unchanged: exact total accepted, one paisa / cent over rejected", () => {
        expect(refundLinkError(refundIn("INR", 3000), original, [5000, 2000])).toBeNull();
        expect(refundLinkError(refundIn("INR", 3000.01), original, [5000, 2000])).toMatch(/would total 10000\.01, more than the original 10000\.00\. At most 3000\.00/);
        expect(refundLinkError(refundIn("USD", 49.99), usd, [50])).toBeNull();
        expect(refundLinkError(refundIn("USD", 50), usd, [50])).toMatch(/would total 100\.00, more than the original 99\.99\. At most 49\.99/);
    });

    it("JPY (0 decimals): exact total accepted, one yen over rejected, amounts shown without decimals", () => {
        expect(refundLinkError(refundIn("JPY", 4000), jpy, [6000])).toBeNull();
        expect(refundLinkError(refundIn("JPY", 4001), jpy, [6000])).toBe(
            "Refunds of this expense would total 10001, more than the original 10000. At most 4000 can still be refunded."
        );
        expect(remainingRefundable(10000, [6000, 1000], 0)).toBe(3000);
    });

    it("KWD (3 decimals): exact total accepted, one fils (0.001) over rejected - two-decimal rounding used to let it through", () => {
        expect(refundLinkError(refundIn("KWD", 0.25), kwd, [10, 0.25])).toBeNull();
        expect(refundLinkError(refundIn("KWD", 0.001), kwd, [10.5])).toBe(
            "Refunds of this expense would total 10.501, more than the original 10.500. At most 0.000 can still be refunded."
        );
        expect(refundLinkError(refundIn("KWD", 0.251), kwd, [10, 0.25])).toMatch(/would total 10\.501, more than the original 10\.500\. At most 0\.250/);
        expect(remainingRefundable(10.5, [10, 0.25], 3)).toBe(0.25);
    });

    it("original-expense edit protection at the currency's precision", () => {
        expect(originalExpenseAmountError(10.5, [10, 0.5], 3)).toBeNull();
        expect(originalExpenseAmountError(10.499, [10, 0.5], 3)).toBe(
            "This expense has refunds linked to it totalling 10.500, so its amount cannot be less than 10.500. Unlink or edit the refunds first."
        );
        expect(originalExpenseAmountError(7000, [6000, 1000], 0)).toBeNull();
        expect(originalExpenseAmountError(6999, [6000, 1000], 0)).toMatch(/totalling 7000, so its amount cannot be less than 7000\./);
        expect(originalExpenseAmountError(2999.99, [2000, 1000])).toMatch(/cannot be less than 3000\.00/);
    });
});

describe("originalExpenseAmountError (pure rule)", () => {
    it("allows exactly the refunded total, refuses anything below it", () => {
        expect(originalExpenseAmountError(3000, [2000, 1000])).toBeNull();
        expect(originalExpenseAmountError(2999.99, [2000, 1000])).toMatch(/totalling 3000\.00, so its amount cannot be less than 3000\.00/);
    });

    it("a single partial refund: anything down to the refund is fine", () => {
        expect(originalExpenseAmountError(2500, [2500])).toBeNull();
        expect(originalExpenseAmountError(2000, [2500])).toMatch(/cannot be less than 2500\.00/);
    });

    it("no refunds - no limit", () => {
        expect(originalExpenseAmountError(1, [])).toBeNull();
    });
});

describe("refundOptions (picker list)", () => {
    const transactions = [
        { id: "e-nov", type: "expense", amount: 10000, accountId: "acc-inr", payee: "Laptop shop", transactionDate: "2026-11-05" },
        { id: "e-oct", type: "expense", amount: 500, accountId: "acc-inr", payee: "Cafe", transactionDate: "2026-10-01" },
        { id: "e-usd", type: "expense", amount: 40, accountId: "acc-usd", payee: "App store", transactionDate: "2026-11-06" },
        { id: "e-full", type: "expense", amount: 300, accountId: "acc-inr", payee: "Fully refunded", transactionDate: "2026-11-07" },
        { id: "inc", type: "income", amount: 90000, accountId: "acc-inr", payee: "Salary", transactionDate: "2026-11-30" },
        { id: "r1", type: "income", amount: 2000, accountId: "acc-inr", payee: "Refund 1", transactionDate: "2026-12-01" },
        { id: "r2", type: "income", amount: 300, accountId: "acc-inr", payee: "Refund 2", transactionDate: "2026-12-02" },
    ] as const;
    const links = [
        { id: "r1", refundOfTransactionId: "e-nov" },
        { id: "r2", refundOfTransactionId: "e-full" },
    ];
    const accountCurrencyById = new Map([
        ["acc-inr", "INR"],
        ["acc-usd", "USD"],
    ]);
    const base = { transactions, links, accountCurrencyById, refundAccountId: "acc-inr", refundId: null, selectedId: null, search: "" };

    it("lists only expenses in the refund account's currency with something left to refund, newest first", () => {
        expect(refundOptions(base).map(option => [option.id, option.remaining])).toEqual([
            ["e-nov", 8000],
            ["e-oct", 500],
        ]);
    });

    it("editing a refund leaves its own amount out of 'already refunded', and keeps the selection listed", () => {
        expect(refundOptions({ ...base, refundId: "r2", selectedId: "e-full" }).map(option => [option.id, option.remaining])).toEqual([
            ["e-full", 300],
            ["e-nov", 8000],
            ["e-oct", 500],
        ]);
    });

    it("'refundable' amounts use the refund currency's precision (JPY 0, KWD 3 decimals)", () => {
        const fx = [
            { id: "e-jpy", type: "expense", amount: 10000, accountId: "acc-jpy", payee: "Camera", transactionDate: "2026-11-05" },
            { id: "r-jpy", type: "income", amount: 2500, accountId: "acc-jpy", payee: "Camera refund", transactionDate: "2026-11-09" },
            { id: "e-kwd", type: "expense", amount: 10.5, accountId: "acc-kwd", payee: "Books", transactionDate: "2026-11-06" },
            { id: "r-kwd", type: "income", amount: 0.125, accountId: "acc-kwd", payee: "Books refund", transactionDate: "2026-11-10" },
        ] as const;
        const fxLinks = [
            { id: "r-jpy", refundOfTransactionId: "e-jpy" },
            { id: "r-kwd", refundOfTransactionId: "e-kwd" },
        ];
        const currencies = new Map([
            ["acc-jpy", "cur-jpy"],
            ["acc-kwd", "cur-kwd"],
        ]);
        const codes = new Map([
            ["cur-jpy", "JPY"],
            ["cur-kwd", "KWD"],
        ]);
        const fxBase = { transactions: fx, links: fxLinks, accountCurrencyById: currencies, currencyCodeById: codes, refundId: null, selectedId: null, search: "" };

        expect(refundOptions({ ...fxBase, refundAccountId: "acc-jpy" })).toEqual([
            { id: "e-jpy", label: "2026-11-05 · Camera · 10000 (refundable 7500)", remaining: 7500 },
        ]);
        expect(refundOptions({ ...fxBase, refundAccountId: "acc-kwd" })).toEqual([
            { id: "e-kwd", label: "2026-11-06 · Books · 10.500 (refundable 10.375)", remaining: 10.375 },
        ]);
    });

    it("INR picker labels are unchanged (two decimals)", () => {
        expect(refundOptions(base).map(option => option.label)).toEqual([
            "2026-11-05 · Laptop shop · 10000.00 (refundable 8000.00)",
            "2026-10-01 · Cafe · 500.00",
        ]);
    });

    it("filters by text, and lists nothing until the account (currency) is known", () => {
        expect(refundOptions({ ...base, search: "cafe" }).map(option => option.id)).toEqual(["e-oct"]);
        expect(refundOptions({ ...base, refundAccountId: null })).toEqual([]);
        expect(refundOptions({ ...base, refundAccountId: "acc-usd" }).map(option => option.id)).toEqual(["e-usd"]);
    });
});

// ---------------------------------------------------------------------
// TransactionService on a real schema.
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

function buildDb(withMigration056: boolean): DatabaseSync {
    const db = new DatabaseSync(":memory:", { enableForeignKeyConstraints: false });
    const all = withMigration056 ? migrations : migrations.filter(item => item.version < TransactionRefundLinkMigration.version);

    for (const migration of all) {
        for (const statement of migration.sql.split(";").map(part => part.trim()).filter(Boolean)) {
            if (!/^PRAGMA\s+foreign_keys\s*=\s*ON\s*$/i.test(statement)) {
                db.exec(statement);
            }
        }
    }

    db.exec("PRAGMA foreign_keys = ON");
    db.exec(`
        INSERT INTO accounts (id, name, account_type, opening_balance, currency_id) VALUES ('acc-inr', 'Bank INR', 'CURRENT', 0, 'INR');
        INSERT INTO accounts (id, name, account_type, opening_balance, currency_id) VALUES ('acc-inr-2', 'Wallet INR', 'CURRENT', 0, 'INR');
        INSERT INTO accounts (id, name, account_type, opening_balance, currency_id) VALUES ('acc-usd', 'Bank USD', 'CURRENT', 0, 'USD');
        INSERT INTO categories (id, name, category_type) VALUES ('cat-gadgets', 'Gadgets', 'EXPENSE');
        INSERT INTO categories (id, name, category_type) VALUES ('cat-refunds', 'Refunds Received', 'INCOME');
        INSERT INTO transactions (id, account_id, category_id, payee, type, amount, transaction_date, is_imported, external_transaction_id, original_narration)
            VALUES ('exp-1', 'acc-inr', 'cat-gadgets', 'Laptop shop', 'expense', 10000, '2026-11-05', 1, 'EXT-1', 'POS LAPTOP SHOP');
        INSERT INTO transactions (id, account_id, payee, type, amount, transaction_date) VALUES ('inc-salary', 'acc-inr', 'Salary', 'income', 90000, '2026-11-30');
    `);

    return db;
}

const refundRequest = (overrides: Record<string, unknown> = {}) => ({
    accountId: "acc-inr",
    categoryId: "cat-refunds",
    payee: "Laptop shop refund",
    type: "income" as const,
    amount: 2000,
    transactionDate: "2026-12-03",
    refundOfTransactionId: "exp-1",
    ...overrides,
});

const linkOf = (id: string) =>
    (sqlite.db!.prepare("SELECT refund_of_transaction_id AS link FROM transactions WHERE id = ?").get(id) as { link: string | null }).link;
const originalRow = () => sqlite.db!.prepare("SELECT * FROM transactions WHERE id = 'exp-1'").get();
const count = () => (sqlite.db!.prepare("SELECT COUNT(*) AS n FROM transactions").get() as { n: number }).n;

describe("TransactionService refund links (real SQL, migration 056 applied)", () => {
    beforeEach(() => {
        sqlite.db = buildDb(true);
    });

    it("partial and multiple refunds are linked; the original expense is never modified", async () => {
        const before = originalRow();
        const service = new TransactionService();

        const r1 = await service.create(refundRequest());
        const r2 = await service.create(refundRequest({ amount: 1000, transactionDate: "2026-12-10" }));

        expect([linkOf(r1), linkOf(r2)]).toEqual(["exp-1", "exp-1"]);
        expect(originalRow()).toEqual(before);
        expect(await service.getRefundLink(r1)).toBe("exp-1");
    });

    it("a cumulative over-refund is rejected and nothing is written", async () => {
        const service = new TransactionService();
        await service.create(refundRequest({ amount: 9000 }));
        const rows = count();

        await expect(service.create(refundRequest({ amount: 1000.01 }))).rejects.toThrow(/more than the original/);
        expect(count()).toBe(rows);
        await expect(service.create(refundRequest({ amount: 1000 }))).resolves.toBeTruthy();
    });

    it("a refund in another currency, a link from an expense, or to a missing expense is rejected", async () => {
        const service = new TransactionService();
        const rows = count();

        await expect(service.create(refundRequest({ accountId: "acc-usd" }))).rejects.toThrow(/currency \(INR\)/);
        await expect(service.create(refundRequest({ type: "expense", categoryId: "cat-gadgets" }))).rejects.toThrow(/Only an income/);
        await expect(service.create(refundRequest({ refundOfTransactionId: "inc-salary" }))).rejects.toThrow(/only be linked to an expense/);
        await expect(service.create(refundRequest({ refundOfTransactionId: "nope" }))).rejects.toThrow(/no longer exists/);
        expect(count()).toBe(rows);
    });

    it("a refund may land on another account in the same currency", async () => {
        const id = await new TransactionService().create(refundRequest({ accountId: "acc-inr-2" }));

        expect(linkOf(id)).toBe("exp-1");
    });

    it("ordinary income (no link) stays unlinked; imports never send a link", async () => {
        const id = await new TransactionService().create(refundRequest({ refundOfTransactionId: undefined }));

        expect(linkOf(id)).toBeNull();
        expect(linkOf("inc-salary")).toBeNull();
    });

    it("an update keeps the link when not sent, clears it with null, and re-checks a raised amount", async () => {
        const service = new TransactionService();
        const r1 = await service.create(refundRequest());
        await service.create(refundRequest({ amount: 5000 }));

        await service.update({ id: r1, payee: "Renamed refund" });
        expect(linkOf(r1)).toBe("exp-1");

        await expect(service.update({ id: r1, amount: 5000.5, refundOfTransactionId: "exp-1" })).rejects.toThrow(/At most 5000\.00/);
        expect((sqlite.db!.prepare("SELECT amount FROM transactions WHERE id = ?").get(r1) as { amount: number }).amount).toBe(2000);

        await service.update({ id: r1, refundOfTransactionId: null });
        expect(linkOf(r1)).toBeNull();
    });

    it("a refund that is deleted no longer counts towards the limit", async () => {
        const service = new TransactionService();
        const r1 = await service.create(refundRequest({ amount: 10000 }));
        sqlite.db!.prepare("UPDATE transactions SET deleted_at = '2026-12-20' WHERE id = ?").run(r1);

        await expect(service.create(refundRequest({ amount: 10000 }))).resolves.toBeTruthy();
    });
});

describe("TransactionService - an original expense can't be edited below its refunds (real SQL)", () => {
    beforeEach(() => {
        sqlite.db = buildDb(true);
    });

    const refundsSnapshot = () =>
        sqlite.db!.prepare("SELECT id, amount, refund_of_transaction_id, updated_at FROM transactions WHERE refund_of_transaction_id IS NOT NULL ORDER BY id").all();
    const originalAmount = () => (sqlite.db!.prepare("SELECT amount FROM transactions WHERE id = 'exp-1'").get() as { amount: number }).amount;

    it("multiple refunds: editing to exactly their total is allowed; one paisa less is refused, nothing changes", async () => {
        const service = new TransactionService();
        await service.create(refundRequest({ amount: 2000 }));
        await service.create(refundRequest({ amount: 1000 }));
        const refunds = refundsSnapshot();

        await expect(service.update({ id: "exp-1", amount: 2999.99 })).rejects.toThrow(/cannot be less than 3000\.00/);
        expect(originalAmount()).toBe(10000);
        expect(refundsSnapshot()).toEqual(refunds);

        await service.update({ id: "exp-1", amount: 3000 });
        expect(originalAmount()).toBe(3000);
        expect(refundsSnapshot()).toEqual(refunds);
    });

    it("a partial refund: lowering but staying above it is fine; raising is always fine", async () => {
        const service = new TransactionService();
        await service.create(refundRequest({ amount: 2500 }));

        await service.update({ id: "exp-1", amount: 4000 });
        await service.update({ id: "exp-1", amount: 12000 });
        expect(originalAmount()).toBe(12000);
        await expect(service.update({ id: "exp-1", amount: 2400 })).rejects.toThrow(/cannot be less than 2500\.00/);
    });

    it("deleted refunds don't count; an expense with no refunds is unrestricted; other edits never read the links", async () => {
        const service = new TransactionService();
        const r1 = await service.create(refundRequest({ amount: 5000 }));
        sqlite.db!.prepare("UPDATE transactions SET deleted_at = '2026-12-20' WHERE id = ?").run(r1);

        await service.update({ id: "exp-1", amount: 10 });
        await service.update({ id: "exp-1", payee: "Renamed shop" });
        expect(originalAmount()).toBe(10);
    });
});

describe("TransactionService - currency precision on a real schema (KWD 3, JPY 0 decimals)", () => {
    beforeEach(() => {
        sqlite.db = buildDb(true);
        sqlite.db.exec(`
            INSERT OR IGNORE INTO currencies (id, code, name, symbol) VALUES ('KWD', 'KWD', 'Kuwaiti Dinar', 'KD');
            INSERT OR IGNORE INTO currencies (id, code, name, symbol) VALUES ('JPY', 'JPY', 'Japanese Yen', 'JPY');
            INSERT INTO accounts (id, name, account_type, opening_balance, currency_id) VALUES ('acc-kwd', 'Bank KWD', 'CURRENT', 0, 'KWD');
            INSERT INTO accounts (id, name, account_type, opening_balance, currency_id) VALUES ('acc-jpy', 'Bank JPY', 'CURRENT', 0, 'JPY');
            INSERT INTO transactions (id, account_id, category_id, payee, type, amount, transaction_date) VALUES ('exp-kwd', 'acc-kwd', 'cat-gadgets', 'Books', 'expense', 10.5, '2026-11-05');
            INSERT INTO transactions (id, account_id, category_id, payee, type, amount, transaction_date) VALUES ('exp-jpy', 'acc-jpy', 'cat-gadgets', 'Camera', 'expense', 10000, '2026-11-05');
        `);
    });

    const amountOf = (id: string) => (sqlite.db!.prepare("SELECT amount FROM transactions WHERE id = ?").get(id) as { amount: number }).amount;

    it("KWD: refunds up to exactly 10.500 are saved; one more fils is refused", async () => {
        const service = new TransactionService();
        await service.create(refundRequest({ accountId: "acc-kwd", amount: 10.25, refundOfTransactionId: "exp-kwd" }));
        await service.create(refundRequest({ accountId: "acc-kwd", amount: 0.25, refundOfTransactionId: "exp-kwd" }));
        const rows = count();

        await expect(service.create(refundRequest({ accountId: "acc-kwd", amount: 0.001, refundOfTransactionId: "exp-kwd" }))).rejects.toThrow(
            "Refunds of this expense would total 10.501, more than the original 10.500. At most 0.000 can still be refunded."
        );
        expect(count()).toBe(rows);
    });

    it("KWD: the expense can't be edited to 10.499 below 10.500 of refunds; exactly 10.500 is fine", async () => {
        const service = new TransactionService();
        await service.create(refundRequest({ accountId: "acc-kwd", amount: 10.5, refundOfTransactionId: "exp-kwd" }));

        await service.update({ id: "exp-kwd", amount: 12 });
        await expect(service.update({ id: "exp-kwd", amount: 10.499 })).rejects.toThrow(/totalling 10\.500, so its amount cannot be less than 10\.500/);
        expect(amountOf("exp-kwd")).toBe(12);
        await service.update({ id: "exp-kwd", amount: 10.5 });
        expect(amountOf("exp-kwd")).toBe(10.5);
    });

    it("JPY: exact total accepted, one yen over refused, edit protection in whole yen", async () => {
        const service = new TransactionService();
        await service.create(refundRequest({ accountId: "acc-jpy", amount: 6000, refundOfTransactionId: "exp-jpy" }));

        await expect(service.create(refundRequest({ accountId: "acc-jpy", amount: 4001, refundOfTransactionId: "exp-jpy" }))).rejects.toThrow(
            "Refunds of this expense would total 10001, more than the original 10000. At most 4000 can still be refunded."
        );
        await service.create(refundRequest({ accountId: "acc-jpy", amount: 4000, refundOfTransactionId: "exp-jpy" }));
        await expect(service.update({ id: "exp-jpy", amount: 9999 })).rejects.toThrow(/totalling 10000, so its amount cannot be less than 10000\./);
        expect(amountOf("exp-jpy")).toBe(10000);
    });
});

describe("TransactionService refund links (schema 55 - migration 056 not applied)", () => {
    beforeEach(() => {
        sqlite.db = buildDb(false);
    });

    it("ordinary transactions save and edit exactly as before", async () => {
        const service = new TransactionService();
        const id = await service.create(refundRequest({ refundOfTransactionId: undefined }));

        await service.update({ id, payee: "Edited", refundOfTransactionId: null });
        await service.update({ id: "exp-1", amount: 1 });
        expect(await service.getRefundLink(id)).toBeNull();
        expect(await service.refundLinksAvailable()).toBe(false);
        expect(await service.getRefundLinkRows()).toEqual([]);
    });

    it("asking for a link is refused with a clear message and writes nothing", async () => {
        const rows = count();

        await expect(new TransactionService().create(refundRequest())).rejects.toThrow(REFUND_LINKS_UNAVAILABLE_MESSAGE);
        expect(count()).toBe(rows);
    });
});
