import { Repository } from "@/core/database/engine/Repository";

// ---------------------------------------------------------------------
// Budgets Phase A4 (D7) - refund links (transactions.
// refund_of_transaction_id, migration 056).
//
// Kept apart from TransactionRepository on purpose: the column exists
// only once migration 056 has been applied, so every read here first
// checks for it. Without the column the feature is simply unavailable -
// reads return nothing and only clearing a link (a no-op) is allowed -
// and TransactionRepository's own queries never mention the column, so
// the app keeps working on a schema-55 database.
// ---------------------------------------------------------------------

export interface RefundLinkRow {
    /** The refund (an income transaction). */
    id: string;
    /** The original expense it refunds. */
    refundOfTransactionId: string;
}

export interface RefundOriginalFacts {
    id: string;
    type: string;
    amount: number;
    accountId: string;
    currencyId: string | null;
    /** The currency's code (currencies.code) - decides its precision. */
    currencyCode: string | null;
    deletedAt: string | null;
}

export const REFUND_LINKS_UNAVAILABLE_MESSAGE =
    "Refund links are not available until the database update (migration 056) has been applied.";

export class TransactionRefundLinkRepository extends Repository {
    /** Whether transactions.refund_of_transaction_id exists (migration 056). */
    async isAvailable(): Promise<boolean> {
        const rows = await this.select<{ found: number }>(
            `
            SELECT 1 AS found
            FROM pragma_table_info('transactions')
            WHERE name = 'refund_of_transaction_id'
            `
        );

        return rows.length > 0;
    }

    /** Every LIVE refund and the expense it refunds. */
    async getLinks(): Promise<RefundLinkRow[]> {
        if (!(await this.isAvailable())) {
            return [];
        }

        return await this.select<RefundLinkRow>(
            `
            SELECT
                id,
                refund_of_transaction_id AS refundOfTransactionId
            FROM transactions
            WHERE refund_of_transaction_id IS NOT NULL
              AND deleted_at IS NULL
            `
        );
    }

    /** The expense a transaction refunds, or null. */
    async getLinkFor(id: string): Promise<string | null> {
        if (!(await this.isAvailable())) {
            return null;
        }

        const rows = await this.select<{ link: string | null }>(
            `
            SELECT refund_of_transaction_id AS link
            FROM transactions
            WHERE id = ?
            `,
            [id]
        );

        return rows[0]?.link ?? null;
    }

    /**
     * The original transaction's facts, INCLUDING a soft-deleted one (so
     * the caller can say it was deleted), with its account's currency.
     */
    async getOriginal(id: string): Promise<RefundOriginalFacts | null> {
        const rows = await this.select<RefundOriginalFacts>(
            `
            SELECT
                t.id,
                t.type,
                t.amount,
                t.account_id AS accountId,
                a.currency_id AS currencyId,
                c.code AS currencyCode,
                t.deleted_at AS deletedAt
            FROM transactions t
            LEFT JOIN accounts a ON a.id = t.account_id
            LEFT JOIN currencies c ON c.id = a.currency_id
            WHERE t.id = ?
            `,
            [id]
        );

        return rows[0] ?? null;
    }

    /** The currency of an account (soft-deleted accounts included). */
    async getAccountCurrency(accountId: string): Promise<string | null> {
        const rows = await this.select<{ currencyId: string | null }>(
            `
            SELECT currency_id AS currencyId
            FROM accounts
            WHERE id = ?
            `,
            [accountId]
        );

        return rows[0]?.currencyId ?? null;
    }

    /**
     * The currency CODE of an account (currencies.code, falling back to
     * its currency id) - for the currency's precision. Soft-deleted
     * accounts included.
     */
    async getAccountCurrencyCode(accountId: string): Promise<string | null> {
        const rows = await this.select<{ code: string | null }>(
            `
            SELECT COALESCE(c.code, a.currency_id) AS code
            FROM accounts a
            LEFT JOIN currencies c ON c.id = a.currency_id
            WHERE a.id = ?
            `,
            [accountId]
        );

        return rows[0]?.code ?? null;
    }

    /**
     * The amounts of the LIVE refunds already linked to `originalId`,
     * leaving out `excludingId` (the refund being edited).
     */
    async getRefundAmounts(
        originalId: string,
        excludingId: string | null
    ): Promise<number[]> {
        if (!(await this.isAvailable())) {
            return [];
        }

        const rows = await this.select<{ amount: number }>(
            `
            SELECT amount
            FROM transactions
            WHERE refund_of_transaction_id = ?
              AND deleted_at IS NULL
              AND id <> ?
            `,
            [originalId, excludingId ?? ""]
        );

        return rows.map(row => Number(row.amount));
    }

    /**
     * Set or clear one transaction's link. Touches that one column of
     * that one row only - never the original expense.
     */
    async setLink(
        id: string,
        refundOfTransactionId: string | null
    ): Promise<void> {
        if (!(await this.isAvailable())) {
            if (refundOfTransactionId === null) {
                return;
            }

            throw new Error(REFUND_LINKS_UNAVAILABLE_MESSAGE);
        }

        await this.execute(
            `
            UPDATE transactions
            SET refund_of_transaction_id = ?
            WHERE id = ?
            `,
            [refundOfTransactionId, id]
        );
    }
}
