import { AccountType } from "@/modules/accounts/types";

import {
    AccountTransactionLinkRepository,
    type LoanAccountTransactionLink,
} from "../repositories/AccountTransactionLinkRepository";
import type { Transaction } from "../types";

// ---------------------------------------------------------------------
// Universal account -> transaction association: which transactions are
// genuinely associated with one account, for every account type.
//
// Each account type declares the relationships that exist for it in the
// data model. Every relationship is a stored identifier - never payee,
// narration or other text:
//
//  DIRECT          transactions.account_id = the account. Every account
//                  type. Each side of a transfer is its own row on its
//                  own account, so a transfer shows once in each account,
//                  in its own direction.
//  CARD_REFERENCE  transactions.card_reference = the card's account id -
//                  a payment towards the card booked on a bank account
//                  (the transaction form's Card Reference picker; the same
//                  link Budgets uses to recognise a card payment).
//  LOAN_LINK       the transaction is linked to the loan whose LOAN
//                  account (loans.loan_account_id) this is: EMI payment,
//                  Overdraft entry, disbursement or initial expense. See
//                  AccountTransactionLinkRepository.
//
// Accounts are never configured individually: any account, existing or
// created later, gets the relationships of its type. RELATIONSHIPS_BY_TYPE
// is keyed by every AccountType, so a new account type does not compile
// until its relationships are declared here.
// ---------------------------------------------------------------------

export type AccountRelationship = "DIRECT" | "CARD_REFERENCE" | "LOAN_LINK";

export const RELATIONSHIPS_BY_TYPE: Readonly<
    Record<AccountType, readonly AccountRelationship[]>
> = {
    [AccountType.SAVINGS]: ["DIRECT"],
    [AccountType.CURRENT]: ["DIRECT"],
    [AccountType.CASH]: ["DIRECT"],
    [AccountType.WALLET]: ["DIRECT"],
    [AccountType.INVESTMENT]: ["DIRECT"],
    [AccountType.CREDIT_CARD]: ["DIRECT", "CARD_REFERENCE"],
    // Term loans and Overdrafts alike: their LOAN account.
    [AccountType.LOAN]: ["DIRECT", "LOAN_LINK"],
};

/** The relationships of an account type; an unrecognised stored type gets DIRECT only. */
export function relationshipsFor(
    type: AccountType | string
): readonly AccountRelationship[] {
    return (
        (RELATIONSHIPS_BY_TYPE as Record<string, readonly AccountRelationship[]>)[type] ??
        ["DIRECT"]
    );
}

/** Table-backed links, loaded once for all accounts. */
export interface AccountTransactionLinks {
    /** LOAN account id -> ids of the transactions linked to its loan. */
    loanLinkedTransactionIds: ReadonlyMap<string, ReadonlySet<string>>;
}

export const EMPTY_ACCOUNT_TRANSACTION_LINKS: AccountTransactionLinks = {
    loanLinkedTransactionIds: new Map(),
};

export function buildAccountTransactionLinks(
    loanLinks: readonly LoanAccountTransactionLink[]
): AccountTransactionLinks {
    const byAccount = new Map<string, Set<string>>();

    for (const link of loanLinks) {
        const ids = byAccount.get(link.loanAccountId) ?? new Set<string>();
        ids.add(link.transactionId);
        byAccount.set(link.loanAccountId, ids);
    }

    return { loanLinkedTransactionIds: byAccount };
}

export async function loadAccountTransactionLinks(
    repository = new AccountTransactionLinkRepository()
): Promise<AccountTransactionLinks> {
    return buildAccountTransactionLinks(
        await repository.getLoanAccountTransactionLinks()
    );
}

type Matcher = (
    transaction: Pick<Transaction, "id" | "accountId" | "cardReference">,
    accountId: string,
    links: AccountTransactionLinks
) => boolean;

const MATCHERS: Readonly<Record<AccountRelationship, Matcher>> = {
    DIRECT: (transaction, accountId) => transaction.accountId === accountId,
    CARD_REFERENCE: (transaction, accountId) =>
        transaction.cardReference === accountId,
    LOAN_LINK: (transaction, accountId, links) =>
        links.loanLinkedTransactionIds.get(accountId)?.has(transaction.id) ??
        false,
};

/**
 * The ids of every transaction associated with the account, each once,
 * through the relationships of its type. Transactions are not changed.
 */
export function resolveAccountTransactionIds(
    account: { id: string; type: AccountType | string },
    transactions: readonly Pick<Transaction, "id" | "accountId" | "cardReference">[],
    links: AccountTransactionLinks
): Set<string> {
    const matchers = relationshipsFor(account.type).map(
        relationship => MATCHERS[relationship]
    );
    const ids = new Set<string>();

    for (const transaction of transactions) {
        if (matchers.some(matches => matches(transaction, account.id, links))) {
            ids.add(transaction.id);
        }
    }

    return ids;
}
