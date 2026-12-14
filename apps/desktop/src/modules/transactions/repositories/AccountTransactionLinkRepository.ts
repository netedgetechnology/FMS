import { Repository } from "@/core/database/engine/Repository";

// ---------------------------------------------------------------------
// Read side of the account <-> transaction relationships that are NOT the
// transaction's own `account_id` and need a separate table to resolve.
// Used by the universal account association (see
// services/accountTransactionAssociation.ts). Read-only.
//
// Relationships resolved from the transaction row itself (account_id,
// card_reference) need no query and are not loaded here.
// ---------------------------------------------------------------------

/** One transaction linked to a loan, keyed by that loan's own LOAN account. */
export interface LoanAccountTransactionLink {
    loanAccountId: string;
    transactionId: string;
}

// Every transaction linked to a non-deleted loan - as an EMI payment
// (loan_schedule_payments), an Overdraft entry (overdraft_transaction_links),
// a disbursement (loan_disbursements) or an initial expense
// (loan_initial_expenses) - with the loan's 1:1 LOAN account
// (loans.loan_account_id). Those transactions are posted on the bank/card
// account that moved the money; the loan's LOAN account carries none itself.
export const SELECT_LOAN_ACCOUNT_TRANSACTION_LINKS_SQL = `
    SELECT DISTINCT
        l.loan_account_id AS loanAccountId,
        x.transaction_id AS transactionId
    FROM (
        SELECT loan_id, transaction_id FROM loan_schedule_payments
        UNION ALL
        SELECT loan_id, transaction_id FROM overdraft_transaction_links
        UNION ALL
        SELECT loan_id, transaction_id FROM loan_disbursements
        UNION ALL
        SELECT loan_id, transaction_id FROM loan_initial_expenses
    ) x
    JOIN loans l ON l.id = x.loan_id
    WHERE l.deleted_at IS NULL
      AND l.loan_account_id IS NOT NULL
      AND x.transaction_id IS NOT NULL
`;

export class AccountTransactionLinkRepository extends Repository {
    async getLoanAccountTransactionLinks(): Promise<LoanAccountTransactionLink[]> {
        return await this.select<LoanAccountTransactionLink>(
            SELECT_LOAN_ACCOUNT_TRANSACTION_LINKS_SQL
        );
    }
}
