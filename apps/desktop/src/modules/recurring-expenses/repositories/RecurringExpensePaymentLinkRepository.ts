import { Repository } from "@/core/database/engine/Repository";

import type {
    LinkedRefundFacts,
    LinkedTransactionFacts,
    LoanAssociation,
    PaymentLinkCandidate,
    RecurringExpensePaymentLink,
} from "../types";

import { PROTECTED_LOAN_LINKS } from "../services/paymentLinking";

// ---------------------------------------------------------------------
// Recurring Expenses - READ-ONLY access to payment links (migration 059)
// and to the CURRENT facts of the linked transactions.
//
// Transaction facts are read with no `deleted_at` filter on purpose: a
// soft-deleted transaction must still be listed (as not counted) rather
// than vanish from the occurrence. Nothing here writes to transactions.
// ---------------------------------------------------------------------

interface LinkRow {
    id: string;
    recurring_expense_id: string;
    occurrence_id: string;
    transaction_id: string;
    linked_at: string;
    unlinked_at: string | null;
    unlink_reason: string | null;
}

interface TransactionFactsRow {
    id: string;
    type: string;
    amount: number;
    status: string;
    transaction_date: string;
    payee: string | null;
    deleted_at: string | null;
    account_currency_id: string | null;
    account_id: string | null;
    account_name: string | null;
    category_name: string | null;
    notes: string | null;
    reference_number: string | null;
    loan_association: string | null;
}

interface CandidateRow {
    id: string;
    transaction_date: string;
    payee: string | null;
    notes: string | null;
    reference_number: string | null;
    amount: number;
    status: string;
    account_id: string;
    account_name: string;
    category_name: string | null;
    payment_method: string | null;
}

/** SQL naming the loan record a transaction `t` is recorded against. */
const LOAN_ASSOCIATION_SQL = `CASE ${PROTECTED_LOAN_LINKS.map(
    ({ table, association }) =>
        `WHEN EXISTS (SELECT 1 FROM ${table} p WHERE p.transaction_id = t.id) THEN '${association}'`
).join(" ")} ELSE NULL END`;

const NOT_LOAN_LINKED_SQL = PROTECTED_LOAN_LINKS.map(
    ({ table }) => `NOT EXISTS (SELECT 1 FROM ${table} p WHERE p.transaction_id = t.id)`
).join("\n                  AND ");

interface RefundRow {
    id: string;
    refund_of_transaction_id: string;
    amount: number;
    status: string;
    transaction_date: string;
    deleted_at: string | null;
    account_currency_id: string | null;
}

function mapLink(row: LinkRow): RecurringExpensePaymentLink {
    return {
        id: row.id,
        recurringExpenseId: row.recurring_expense_id,
        occurrenceId: row.occurrence_id,
        transactionId: row.transaction_id,
        linkedAt: row.linked_at,
        unlinkedAt: row.unlinked_at,
        unlinkReason: row.unlink_reason as "USER" | null,
    };
}

/** SQLite's default limit on bound parameters is well above this. */
const CHUNK = 500;

function chunks<T>(values: readonly T[]): T[][] {
    const result: T[][] = [];

    for (let index = 0; index < values.length; index += CHUNK) {
        result.push(values.slice(index, index + CHUNK));
    }

    return result;
}

export class RecurringExpensePaymentLinkRepository extends Repository {
    /** Every link (live and unlinked) of the given occurrences, oldest first. */
    async getByOccurrenceIds(
        occurrenceIds: readonly string[]
    ): Promise<RecurringExpensePaymentLink[]> {
        const result: RecurringExpensePaymentLink[] = [];

        for (const ids of chunks([...new Set(occurrenceIds)])) {
            const rows = await this.select<LinkRow>(
                `
                SELECT id, recurring_expense_id, occurrence_id, transaction_id,
                       linked_at, unlinked_at, unlink_reason
                FROM recurring_expense_payment_links
                WHERE occurrence_id IN (${ids.map(() => "?").join(", ")})
                ORDER BY linked_at, id
                `,
                ids
            );

            result.push(...rows.map(mapLink));
        }

        return result;
    }

    /** The live link of a transaction, if it has one. */
    async getLiveLinkForTransaction(
        transactionId: string
    ): Promise<RecurringExpensePaymentLink | null> {
        const rows = await this.select<LinkRow>(
            `
            SELECT id, recurring_expense_id, occurrence_id, transaction_id,
                   linked_at, unlinked_at, unlink_reason
            FROM recurring_expense_payment_links
            WHERE transaction_id = ?
              AND unlinked_at IS NULL
            `,
            [transactionId]
        );

        return rows[0] ? mapLink(rows[0]) : null;
    }

    /**
     * The current facts of each transaction (deleted ones included), with
     * its refunds. A transaction id with no row is simply absent.
     */
    async getTransactionFacts(
        transactionIds: readonly string[]
    ): Promise<Map<string, LinkedTransactionFacts>> {
        const facts = new Map<string, LinkedTransactionFacts>();

        for (const ids of chunks([...new Set(transactionIds)])) {
            const marks = ids.map(() => "?").join(", ");

            const rows = await this.select<TransactionFactsRow>(
                `
                SELECT t.id, t.type, t.amount, t.status, t.transaction_date,
                       t.payee, t.deleted_at, a.currency_id AS account_currency_id,
                       t.account_id, a.name AS account_name, c.name AS category_name,
                       t.notes, t.reference_number,
                       ${LOAN_ASSOCIATION_SQL} AS loan_association
                FROM transactions t
                LEFT JOIN accounts a ON a.id = t.account_id
                LEFT JOIN categories c ON c.id = t.category_id
                WHERE t.id IN (${marks})
                `,
                ids
            );

            for (const row of rows) {
                facts.set(row.id, {
                    id: row.id,
                    type: row.type,
                    amount: Number(row.amount),
                    status: row.status,
                    transactionDate: row.transaction_date,
                    payee: row.payee,
                    deletedAt: row.deleted_at,
                    accountCurrencyId: row.account_currency_id,
                    refunds: [],
                    loanAssociation: row.loan_association as LoanAssociation | null,
                    accountId: row.account_id,
                    accountName: row.account_name,
                    categoryName: row.category_name,
                    notes: row.notes,
                    referenceNumber: row.reference_number,
                });
            }

            const refunds = await this.select<RefundRow>(
                `
                SELECT r.id, r.refund_of_transaction_id, r.amount, r.status,
                       r.transaction_date, r.deleted_at,
                       a.currency_id AS account_currency_id
                FROM transactions r
                LEFT JOIN accounts a ON a.id = r.account_id
                WHERE r.refund_of_transaction_id IN (${marks})
                  AND r.type = 'income'
                `,
                ids
            );

            for (const refund of refunds) {
                const original = facts.get(refund.refund_of_transaction_id);
                const entry: LinkedRefundFacts = {
                    id: refund.id,
                    amount: Number(refund.amount),
                    status: refund.status,
                    transactionDate: refund.transaction_date,
                    deletedAt: refund.deleted_at,
                    accountCurrencyId: refund.account_currency_id,
                };

                original?.refunds.push(entry);
            }
        }

        return facts;
    }

    /**
     * Expense transactions that may pay a cycle in `currencyId`: live, on
     * an account of that currency, not already paying any cycle and not
     * recorded against a loan. Income and Transfers never qualify. Read
     * only - the Rust command re-checks all of this when linking.
     */
    async findLinkCandidates(params: {
        currencyId: string;
        from: string | null;
        to: string | null;
        limit: number;
    }): Promise<PaymentLinkCandidate[]> {
        const where: string[] = [];
        const values: unknown[] = [params.currencyId];

        if (params.from) {
            where.push("substr(t.transaction_date, 1, 10) >= ?");
            values.push(params.from);
        }

        if (params.to) {
            where.push("substr(t.transaction_date, 1, 10) <= ?");
            values.push(params.to);
        }

        values.push(params.limit);

        const rows = await this.select<CandidateRow>(
            `
            SELECT t.id, t.transaction_date, t.payee, t.notes, t.reference_number,
                   t.amount, t.status, t.account_id, a.name AS account_name,
                   c.name AS category_name, t.payment_method
            FROM transactions t
            JOIN accounts a ON a.id = t.account_id
            LEFT JOIN categories c ON c.id = t.category_id
            WHERE t.type = 'expense'
              AND t.deleted_at IS NULL
              AND a.currency_id = ?
              ${where.map(clause => `AND ${clause}`).join("\n              ")}
              AND NOT EXISTS (
                  SELECT 1 FROM recurring_expense_payment_links l
                  WHERE l.transaction_id = t.id AND l.unlinked_at IS NULL
              )
              AND ${NOT_LOAN_LINKED_SQL}
            ORDER BY t.transaction_date DESC, t.id
            LIMIT ?
            `,
            values
        );

        return rows.map(row => ({
            id: row.id,
            transactionDate: row.transaction_date,
            payee: row.payee,
            notes: row.notes,
            referenceNumber: row.reference_number,
            amount: Math.abs(Number(row.amount)),
            status: row.status,
            accountId: row.account_id,
            accountName: row.account_name,
            categoryName: row.category_name,
            paymentMethod: row.payment_method,
        }));
    }
}
