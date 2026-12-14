import {
    Transaction,
    TransactionType,
    TransferDirection,
    CreateTransactionRequest,
    UpdateTransactionRequest,
} from "../types";

import {
    TransactionRepository,
} from "../repositories";
import {
    REFUND_LINKS_UNAVAILABLE_MESSAGE,
    TransactionRefundLinkRepository,
} from "../repositories/TransactionRefundLinkRepository";
import { currencyFractionDigits } from "@/modules/budgets/services/budgetMoney";

import {
    originalExpenseAmountError,
    refundLinkError,
} from "./refundLink";

import { LoanSchedulePaymentRepository } from "@/modules/loans/repositories/LoanSchedulePaymentRepository";
import { OverdraftTransactionLinkRepository } from "@/modules/loans/repositories/OverdraftTransactionLinkRepository";
import { AccountRepository } from "@/modules/accounts/repositories/AccountRepository";

import {
    CategoryContextMappingRepository,
    CategoryRepository,
} from "@/modules/categories/repositories";

import {
    isLockedResolution,
    resolveCategoryTransactionType,
} from "@/modules/categories/utils";

import {
    bulkDirectionConflictIds,
    incompatibleTransactionIds,
} from "./bulkCategoryChange";
import {
    categoryTransferDirection,
    directionChecks,
    relinkedMovementKind,
    type DebitCreditSide,
} from "./transactionTyping";
import { bulkMoveBlockReason } from "./bulkAccountMove";

import {
    applyTransferCategoryRule,
    balanceSide,
    debitCreditTypeForDirection,
    transferDirectionForType,
} from "@/core/accounting/transferClassification";
import { CounterpartyRuleRepository } from "@/modules/imports/repositories/CounterpartyRuleRepository";
import {
    learnRuleFromCorrection,
    learningKeyForCandidate,
} from "@/modules/imports/services/learningKey";

function createId(): string {
    return crypto.randomUUID();
}

// The request's own keys whose value is not undefined. An update request is
// partial: a key it omits (or leaves undefined) means "not edited", while an
// explicit null/""/false is a deliberate change.
function providedFields<T extends object>(request: T): Partial<T> {
    return Object.fromEntries(
        Object.entries(request).filter(
            ([, value]) => value !== undefined
        )
    ) as Partial<T>;
}

export class TransactionService {
    private readonly repository =
        new TransactionRepository();

    // Budgets Phase A4 (D7): income refund -> original expense links.
    private readonly refundLinkRepository =
        new TransactionRefundLinkRepository();

    // Loans Phase 6 - a transaction that records an EMI payment must
    // be reversed through the loan's own EMI schedule (which also
    // restores the loan's outstanding balances and schedule status),
    // never deleted directly here and left to silently desync those.
    // LoanPaymentService.reversePayment() bypasses this by using
    // TransactionRepository directly, not this service, since it is
    // the one authorized path that both deletes the transaction AND
    // performs the matching loan-side correction.
    private readonly loanSchedulePaymentRepository =
        new LoanSchedulePaymentRepository();

    // Overdraft links follow a corrected principal direction (update()).
    private readonly overdraftLinkRepository =
        new OverdraftTransactionLinkRepository();

    private readonly accountRepository =
        new AccountRepository();

    private readonly categoryRepository =
        new CategoryRepository();

    private readonly categoryContextMappingRepository =
        new CategoryContextMappingRepository();

    // The Import self-learning store - see learnFromEdit.
    private readonly counterpartyRuleRepository =
        new CounterpartyRuleRepository();

    // Redesigned category Income/Expense behavior - a category can be
    // mapped to a specific transaction type for a specific account or
    // business entity (see resolveCategoryTransactionType). Only those
    // explicit mappings are enforced here as a hard rule; a category's
    // own default categoryType stays a soft suggestion in the form and
    // is never rejected here, since it has never been validated before
    // and many existing categories are already used across both income
    // and expense transactions.
    private async assertCompatibleType(
        categoryId: string | null,
        accountId: string,
        type: TransactionType
    ): Promise<void> {
        if (!categoryId) {
            return;
        }

        const [account, categories, mappings] =
            await Promise.all([
                this.accountRepository.getById(accountId),
                this.categoryRepository.getAll(),
                this.categoryContextMappingRepository.getByCategoryId(
                    categoryId
                ),
            ]);

        const resolution = resolveCategoryTransactionType({
            categoryId,
            accountId,
            businessEntityId: account?.businessEntityId ?? null,
            mappings,
            categories,
        });

        if (
            !isLockedResolution(resolution) ||
            !resolution.categoryType
        ) {
            return;
        }

        const requiredType =
            resolution.categoryType.toLowerCase();

        if (requiredType !== type) {
            const requiredLabel =
                resolution.categoryType === "INCOME"
                    ? "Income"
                    : "Expense";

            const contextLabel =
                resolution.source === "account"
                    ? "account"
                    : "business entity";

            throw new Error(
                `This category is mapped to ${requiredLabel} for the selected ${contextLabel}. Change the transaction type or choose a different category.`
            );
        }
    }

    // The same direction rules the Add / Edit form enforces before saving
    // (see transactionTyping.directionChecks), checked again here so no
    // caller can save a transaction whose direction contradicts its
    // category's configured Transfer direction, or whose side THIS save
    // turns against the bank statement. Only blocking problems throw;
    // nothing is changed for the caller.
    private async assertDirectionConsistent(params: {
        categoryId: string | null;
        typing: { type: TransactionType; transferDirection: TransferDirection | null };
        statementSide: DebitCreditSide | null;
        originalSide: DebitCreditSide | null;
        typingUnchanged?: boolean;
        linkedMovementKind?: string | null;
    }): Promise<void> {
        const category = params.categoryId
            ? await this.categoryRepository.getById(params.categoryId)
            : null;

        const checks = directionChecks({
            savedSide: balanceSide(params.typing),
            statementSide: params.statementSide,
            categoryName: category?.name ?? null,
            categoryDirection: categoryTransferDirection(category),
            linkedMovementKind: params.linkedMovementKind ?? null,
            originalSide: params.originalSide,
            typingUnchanged: params.typingUnchanged ?? true,
        });

        if (checks.blocking.length > 0) {
            throw new Error(checks.blocking[0]);
        }
    }

    // The one place a saved transaction's type is reconciled with its
    // category (see applyTransferCategoryRule): a TRANSFER category makes
    // it a transfer, keeping its money direction - from `direction` when
    // given, else its Debit/Credit side (expense -> OUT, income -> IN).
    // Leaving a TRANSFER category (`previousCategoryId` was one) for any
    // other category restores Income/Expense from that direction. Any
    // other change leaves the type exactly as requested. Only the
    // category's type is consulted - never its name.
    private async resolveTransferTyping(
        categoryId: string | null,
        type: TransactionType,
        direction: TransferDirection | null,
        previousCategoryId: string | null = null
    ): Promise<{ type: TransactionType; transferDirection: TransferDirection | null }> {
        const [category, previousCategory] = await Promise.all([
            categoryId
                ? this.categoryRepository.getById(categoryId)
                : null,
            previousCategoryId && previousCategoryId !== categoryId
                ? this.categoryRepository.getById(previousCategoryId)
                : null,
        ]);

        const resolved = applyTransferCategoryRule(
            { type, transferDirection: direction },
            category?.categoryType === "TRANSFER",
            previousCategory?.categoryType === "TRANSFER"
        );

        return {
            type: resolved.type as TransactionType,
            transferDirection: resolved.transferDirection,
        };
    }

    async getAll(): Promise<Transaction[]> {
        return await this.repository.getAll();
    }

    async getById(
        id: string
    ): Promise<Transaction | null> {
        return await this.repository.getById(id);
    }

    // The bank statement's Debit/Credit side of an imported transaction
    // (see TransactionRepository.getStatementSide), or null.
    async getStatementSide(
        id: string
    ): Promise<"income" | "expense" | null> {
        return await this.repository.getStatementSide(id);
    }

    // Live transactions with these ids (deleted ones are left out).
    async getByIds(
        ids: readonly string[]
    ): Promise<Transaction[]> {
        return await this.repository.getByIds(ids);
    }

    async findDuplicate(
        accountId: string,
        transactionDate: string,
        type: TransactionType,
        amount: number,
        referenceNumber: string | null,
        payee: string,
        description: string
    ): Promise<Transaction | null> {
        return await this.repository.findDuplicate(
            accountId,
            transactionDate,
            type,
            amount,
            referenceNumber,
            payee,
            description
        );
    }

    // Used by the manual Add Transaction flow (AddTransactionDialog) -
    // see TransactionRepository.findManualDuplicate for why this is a
    // separate check from findDuplicate() above, which import
    // de-duplication relies on unchanged.
    async findManualDuplicate(
        accountId: string,
        categoryId: string | null,
        transactionDate: string,
        type: TransactionType,
        amount: number,
        payee: string
    ): Promise<Transaction | null> {
        return await this.repository.findManualDuplicate(
            accountId,
            categoryId,
            transactionDate,
            type,
            amount,
            payee
        );
    }

    async create(
        request: CreateTransactionRequest
    ): Promise<string> {
        const transaction =
            await this.prepareCreate(request);

        // Budgets Phase A4 (D7): an explicit refund link is checked BEFORE
        // anything is written, so a refused link never leaves a half-saved
        // transaction. Imports never send one.
        const refundOf =
            request.refundOfTransactionId?.trim() || null;

        if (refundOf !== null) {
            await this.assertRefundLink(
                {
                    id: null,
                    type: transaction.type,
                    amount: transaction.amount,
                    accountId: transaction.accountId,
                },
                refundOf
            );
        }

        await this.repository.create(
            transaction
        );

        if (refundOf !== null) {
            await this.refundLinkRepository.setLink(
                transaction.id,
                refundOf
            );
        }

        return transaction.id;
    }

    /**
     * Budgets Phase A4 (D7): refuse a refund link that breaks a rule
     * (refundLink.ts) - income only, a live expense in the same currency,
     * cumulative refunds never above the original. Reads only.
     */
    private async assertRefundLink(
        refund: {
            id: string | null;
            type: TransactionType;
            amount: number;
            accountId: string;
        },
        refundOfTransactionId: string
    ): Promise<void> {
        if (!(await this.refundLinkRepository.isAvailable())) {
            throw new Error(REFUND_LINKS_UNAVAILABLE_MESSAGE);
        }

        const [original, currencyId, alreadyRefunded] =
            await Promise.all([
                this.refundLinkRepository.getOriginal(
                    refundOfTransactionId
                ),
                this.refundLinkRepository.getAccountCurrency(
                    refund.accountId
                ),
                this.refundLinkRepository.getRefundAmounts(
                    refundOfTransactionId,
                    refund.id
                ),
            ]);

        const error = refundLinkError(
            {
                id: refund.id,
                type: refund.type,
                amount: refund.amount,
                currencyId,
            },
            original,
            alreadyRefunded
        );

        if (error) {
            throw new Error(error);
        }
    }

    /** Budgets Phase A4 (D7): the expense this transaction refunds, or null. */
    async getRefundLink(id: string): Promise<string | null> {
        return await this.refundLinkRepository.getLinkFor(id);
    }

    /** Budgets Phase A4 (D7): whether refund links exist (migration 056). */
    async refundLinksAvailable(): Promise<boolean> {
        return await this.refundLinkRepository.isAvailable();
    }

    /** Budgets Phase A4 (D7): every live refund -> original link. */
    async getRefundLinkRows(): Promise<
        { id: string; refundOfTransactionId: string }[]
    > {
        return await this.refundLinkRepository.getLinks();
    }

    // Everything create() does except the insert: type resolution, the
    // category/type compatibility check and building the stored row. For
    // a caller that must persist the row inside its own atomic write
    // (LoanPaymentService's EMI payment) - create() itself is unchanged.
    async prepareCreate(
        request: CreateTransactionRequest
    ): Promise<Transaction> {
        const typing = await this.resolveTransferTyping(
            request.categoryId?.trim() || null,
            request.type,
            request.transferDirection ?? null
        );

        await this.assertCompatibleType(
            request.categoryId ?? null,
            request.accountId,
            typing.type
        );

        await this.assertDirectionConsistent({
            categoryId: request.categoryId?.trim() || null,
            typing,
            statementSide: null,
            originalSide: null,
        });

        const now =
            new Date().toISOString();

        const transaction: Transaction = {
            id: createId(),

            accountId:
                request.accountId,

            // "None" in the Category select submits "" (see
            // TransactionForm), not null/undefined - trim/|| here
            // normalizes that to null so category-less transactions are
            // stored the same way the DB column, findManualDuplicate,
            // and budget spending's `categoryId === null` "Uncategorized"
            // check all expect. A bare `?? null` left "" stored as-is,
            // silently dropping these transactions out of both their
            // category's spending total and the Uncategorized total.
            categoryId:
                request.categoryId?.trim() || null,

            subcategoryId:
                request.subcategoryId ?? null,

            payee:
                request.payee?.trim() || "",

            counterparty:
                request.counterparty?.trim() || null,

            branch:
                request.branch?.trim() || null,

            type:
                typing.type,

            transferDirection:
                typing.transferDirection,

            amount:
                request.amount,

            transactionDate:
                request.transactionDate,

            referenceNumber:
                request.referenceNumber?.trim() || null,

            notes:
                request.notes?.trim() || null,

            tags:
                request.tags?.trim() || null,

            status:
                request.status ?? "CLEARED",

            paymentMethod:
                request.paymentMethod ?? null,

            upiReference:
                request.upiReference?.trim() || null,

            bankTransactionReference:
                request.bankTransactionReference?.trim() || null,

            cardReference:
                request.cardReference?.trim() || null,

            transactionType:
                request.transactionType ?? null,

            reconciled:
                request.reconciled ?? false,

            reconciledAt:
                request.reconciledAt ?? null,

            isImported:
                request.isImported ?? false,

            sourceStatement:
                request.sourceStatement?.trim() || null,

            externalTransactionId:
                request.externalTransactionId?.trim() || null,

            originalNarration:
                request.originalNarration?.trim() || null,

            createdAt:
                now,

            updatedAt:
                now,
        };

        return transaction;
    }

    async update(
        request: UpdateTransactionRequest
    ): Promise<void> {
        const existing =
            await this.repository.getById(request.id);

        if (!existing) {
            throw new Error(
                "Transaction not found."
            );
        }

        const typing = await this.resolveTransferTyping(
            (request.categoryId !== undefined
                ? request.categoryId?.trim()
                : existing.categoryId) || null,
            request.type ?? existing.type,
            request.transferDirection !== undefined
                ? request.transferDirection
                : existing.transferDirection ?? null,
            existing.categoryId ?? null
        );

        // Becoming a transfer with no direction supplied: it is the
        // Debit/Credit this transaction had (Expense -> OUT, Income -> IN).
        if (
            typing.type === "transfer" &&
            !typing.transferDirection
        ) {
            typing.transferDirection =
                transferDirectionForType(existing.type);
        }

        await this.assertCompatibleType(
            request.categoryId !== undefined
                ? request.categoryId
                : existing.categoryId,
            request.accountId ?? existing.accountId,
            typing.type
        );

        // The bank statement only speaks for the account it came from: a
        // move to another account leaves it out.
        const statementSide =
            (request.accountId ?? existing.accountId) === existing.accountId
                ? await this.repository.getStatementSide(existing.id)
                : null;

        const savedCategoryId =
            (request.categoryId !== undefined
                ? request.categoryId?.trim()
                : existing.categoryId) || null;

        const overdraftLink =
            await this.overdraftLinkRepository.getByTransactionId(existing.id);

        await this.assertDirectionConsistent({
            categoryId: savedCategoryId,
            typing,
            statementSide,
            originalSide: balanceSide(existing),
            // An existing mismatch with the statement is only tolerated
            // when this save leaves the category, Type and direction as
            // they were.
            typingUnchanged:
                savedCategoryId === (existing.categoryId ?? null) &&
                typing.type === existing.type &&
                (typing.transferDirection ?? null) ===
                    (existing.transferDirection ?? null),
            linkedMovementKind: overdraftLink?.entryKind ?? null,
        });

        // A partial update merged over the stored row: every field the
        // request omits keeps its stored value. The Edit form only carries
        // the fields it shows, so without this an edit silently erased
        // import metadata (transaction_type, is_imported,
        // external_transaction_id, counterparty, branch) and the
        // reconciliation state - repository.update rewrites every column.
        const merged = {
            ...existing,
            ...providedFields(request),
        };

        // Budgets Phase A4 (D7): an expense with refunds linked to it can't
        // be edited below their total. Checked only when an edit LOWERS an
        // expense's amount (no other edit reads the links); the refunds
        // are never changed.
        if (
            existing.type === "expense" &&
            request.amount !== undefined &&
            Math.abs(Number(request.amount)) < Math.abs(Number(existing.amount))
        ) {
            const [refundAmounts, currencyCode] = await Promise.all([
                this.refundLinkRepository.getRefundAmounts(
                    existing.id,
                    null
                ),
                this.refundLinkRepository.getAccountCurrencyCode(
                    existing.accountId
                ),
            ]);

            // Compared at the expense's own currency precision
            // (JPY 0 decimals, INR 2, KWD 3).
            const amountError = originalExpenseAmountError(
                Number(request.amount),
                refundAmounts,
                currencyFractionDigits(currencyCode)
            );

            if (amountError) {
                throw new Error(amountError);
            }
        }

        // Budgets Phase A4 (D7): undefined keeps the stored refund link;
        // a value sets it, null clears it. A new / kept link is checked
        // against the transaction as it will be saved, before writing.
        const refundChange = request.refundOfTransactionId;
        const refundOf =
            refundChange === undefined
                ? undefined
                : refundChange?.trim() || null;

        if (refundOf) {
            await this.assertRefundLink(
                {
                    id: existing.id,
                    type: typing.type,
                    amount: Number(merged.amount),
                    accountId: merged.accountId,
                },
                refundOf
            );
        }

        await this.repository.update({
            ...merged,

            type:
                typing.type,

            transferDirection:
                typing.transferDirection,

            // See the matching comment in create() - normalizes the "None"
            // category's "" submission to null.
            categoryId:
                merged.categoryId?.trim() || null,

            subcategoryId:
                merged.subcategoryId ?? null,

            payee:
                merged.payee?.trim() || "",

            counterparty:
                merged.counterparty?.trim() || null,

            branch:
                merged.branch?.trim() || null,

            referenceNumber:
                merged.referenceNumber?.trim() || null,

            notes:
                merged.notes?.trim() || null,

            tags:
                merged.tags?.trim() || null,

            status:
                merged.status ?? "CLEARED",

            paymentMethod:
                merged.paymentMethod ?? null,

            upiReference:
                merged.upiReference?.trim() || null,

            bankTransactionReference:
                merged.bankTransactionReference?.trim() || null,

            cardReference:
                merged.cardReference?.trim() || null,

            transactionType:
                merged.transactionType ?? null,

            reconciled:
                Boolean(merged.reconciled),

            reconciledAt:
                merged.reconciledAt ?? null,

            isImported:
                Boolean(merged.isImported),

            sourceStatement:
                merged.sourceStatement?.trim() || null,

            externalTransactionId:
                merged.externalTransactionId?.trim() || null,

            originalNarration:
                merged.originalNarration?.trim() || null,
        });

        if (refundOf !== undefined) {
            await this.refundLinkRepository.setLink(
                existing.id,
                refundOf
            );
        }

        // An overdraft principal link follows the corrected direction
        // (Repayment <-> Drawdown), so the OD counts it the way the money
        // actually moved. Never an Interest / Charge link (refused above).
        const relinked = overdraftLink
            ? relinkedMovementKind(overdraftLink.entryKind, balanceSide(typing))
            : "keep";

        if (overdraftLink && (relinked === "DRAWDOWN" || relinked === "REPAYMENT")) {
            try {
                await this.overdraftLinkRepository.updateEntryKind(
                    existing.id,
                    overdraftLink.entryKind,
                    relinked
                );
            } catch (error) {
                // The transaction is saved; the link no longer fits it, so
                // the OD shows it as Needs Review until it is re-linked.
                console.error("Failed to update the overdraft link:", error);
                throw new Error(
                    `The transaction was saved, but its overdraft link could not be changed to ${relinked === "DRAWDOWN" ? "Drawdown" : "Repayment"}. The overdraft shows it under Needs Review - unlink and link it again.`
                );
            }
        }

        await this.learnFromEdit(existing, {
            accountId: request.accountId ?? existing.accountId,
            payee: request.payee?.trim() || "",
            notes: request.notes?.trim() || null,
            categoryId: request.categoryId?.trim() || null,
            originalNarration:
                request.originalNarration?.trim() || null,
            transactionType: request.transactionType ?? null,
            type: typing.type,
            transferDirection: typing.transferDirection,
            statementSide,
        });
    }

    // Import self-learning from a Transactions-page edit: when the user
    // changes a transaction's Payee, Category or Notes, the same
    // account-scoped rule an Import Preview correction would teach is
    // updated, so the next import of that narration gets the corrected
    // values. Uses the import's own key (normalized narration + Debit/
    // Credit direction - see learningKeyForCandidate; a transfer counts
    // by its direction) and store (counterparty_rules). Only runs when one
    // of those three fields actually changed, and only for a transaction
    // with a source narration, and only for a genuine correction - never
    // a rule holding only the raw narration, never a narration Payee over
    // a learned one (see learnRuleFromCorrection). Best-effort: a
    // learning failure never fails the save. Bulk Change Category never
    // comes through here, so it never teaches rules.
    private async learnFromEdit(
        existing: Transaction,
        saved: {
            accountId: string;
            payee: string;
            notes: string | null;
            categoryId: string | null;
            originalNarration: string | null;
            transactionType: Transaction["transactionType"];
            type: TransactionType;
            transferDirection: TransferDirection | null;
            statementSide?: DebitCreditSide | null;
        }
    ): Promise<void> {
        const changed =
            saved.payee !== (existing.payee ?? "") ||
            saved.notes !== (existing.notes ?? null) ||
            saved.categoryId !== (existing.categoryId ?? null);

        if (!changed || !saved.payee || !saved.originalNarration) {
            return;
        }

        const side = balanceSide(saved);

        if (!side) {
            return;
        }

        // Never teach a pattern under a Debit/Credit side the bank
        // statement contradicts - the next import of that narration would
        // be keyed (and categorised) on the wrong side.
        if (saved.statementSide && saved.statementSide !== side) {
            return;
        }

        const pattern = learningKeyForCandidate({
            description: saved.originalNarration,
            type: side,
        });

        if (!pattern) {
            return;
        }

        try {
            // Only a genuine correction against the transaction's
            // pre-edit values teaches the rule, and a narration Payee
            // never overwrites a learned one (see learnRuleFromCorrection).
            await learnRuleFromCorrection(
                this.counterpartyRuleRepository,
                saved.accountId,
                pattern,
                {
                    description: saved.originalNarration,
                    payee: saved.payee,
                    transactionType: saved.transactionType ?? null,
                    notes: saved.notes,
                    categoryId: saved.categoryId,
                },
                {
                    payee: existing.payee,
                    transactionType: existing.transactionType ?? null,
                    notes: existing.notes ?? null,
                    categoryId: existing.categoryId ?? null,
                }
            );
        } catch (error) {
            console.error(
                "Failed to learn from transaction edit:",
                error
            );
        }
    }

    async delete(
        id: string
    ): Promise<void> {
        const linkedLoanPayment =
            await this.loanSchedulePaymentRepository.getByTransactionId(
                id
            );

        if (linkedLoanPayment) {
            throw new Error(
                "This transaction records a loan EMI payment and can't be deleted here. Open the loan's EMI schedule and reverse the payment instead."
            );
        }

        await this.repository.delete(id);
    }

    /**
     * Which of the given transaction ids currently record a loan EMI
     * payment - used by BulkDeleteTransactionsDialog to pre-validate a
     * whole batch before deleting anything (safer bulk delete), so a
     * batch containing an EMI-linked transaction is refused in full
     * rather than partially processed up to the first one delete()
     * itself would refuse. Reuses the same
     * loanSchedulePaymentRepository lookup delete() already relies on
     * - no loan-payment logic is duplicated here.
     */
    /**
     * Bulk "Change Category": sets `categoryId` on every given live
     * transaction in one atomic update - all or nothing. Nothing else
     * about a transaction changes (type/direction, amount, account,
     * dates, payee, sub-category, reconciliation state), and learned
     * import rules are not touched. Every transaction is checked against
     * the same account/business-entity mapping rule as a single edit
     * (assertCompatibleType) BEFORE anything is written; if any one
     * fails, nothing is changed.
     */
    async changeCategory(
        transactionIds: readonly string[],
        categoryId: string
    ): Promise<{ updated: number }> {
        const ids = [...new Set(transactionIds)];

        if (ids.length === 0) {
            return { updated: 0 };
        }

        const category =
            await this.categoryRepository.getById(categoryId);

        if (!category) {
            throw new Error("Category not found.");
        }

        if (!category.isActive) {
            throw new Error(
                `"${category.name}" is inactive and can't be assigned.`
            );
        }

        const [transactions, accounts, mappings] =
            await Promise.all([
                this.repository.getByIds(ids),
                this.accountRepository.getAll(),
                this.categoryContextMappingRepository.getByCategoryId(
                    categoryId
                ),
            ]);

        // A Transfer category with a configured direction never changes a
        // transaction's sign in bulk - checked against each row's current
        // side and its bank statement's side.
        if (categoryTransferDirection(category)) {
            const statementSideById = new Map<string, "income" | "expense">();

            for (const transaction of transactions) {
                const side = await this.repository.getStatementSide(
                    transaction.id
                );

                if (side) {
                    statementSideById.set(transaction.id, side);
                }
            }

            const conflicts = bulkDirectionConflictIds(
                category,
                transactions,
                statementSideById
            );

            if (conflicts.length > 0) {
                const direction =
                    categoryTransferDirection(category) === "IN"
                        ? "money in (Transfer In)"
                        : "money out (Transfer Out)";

                throw new Error(
                    `"${category.name}" is for ${direction}, but ${conflicts.length} of the selected transactions move money the other way (by their current amount or their bank statement). Correct those one at a time in Edit Transaction.`
                );
            }
        }

        if (transactions.length === 0) {
            throw new Error(
                "None of the selected transactions exist any more."
            );
        }

        // A TRANSFER category also makes every row a transfer (below) -
        // checked with that final type, exactly as a single edit is.
        const makeTransfer = category.categoryType === "TRANSFER";

        // A normal category replacing a TRANSFER category turns those
        // transfers back into Income/Expense from their direction - the
        // same rule as a single edit (applyTransferCategoryRule).
        const revertIds = makeTransfer
            ? new Set<string>()
            : await this.transferCategoryRevertIds(
                  transactions,
                  categoryId
              );

        const finalTransactions = transactions.map(transaction => {
            if (makeTransfer) {
                return { ...transaction, type: "transfer" as const };
            }

            const restored = revertIds.has(transaction.id)
                ? debitCreditTypeForDirection(transaction.transferDirection)
                : null;

            return restored
                ? { ...transaction, type: restored }
                : transaction;
        });

        const incompatible = incompatibleTransactionIds(
            category,
            finalTransactions,
            mappings,
            new Map(
                accounts.map(account => [
                    account.id,
                    account.businessEntityId ?? null,
                ])
            )
        );

        if (incompatible.length > 0) {
            throw new Error(
                `${incompatible.length} of the selected transactions can't use "${category.name}": it's mapped to a different transaction type for their account or business entity.`
            );
        }

        await this.repository.updateCategoryForIds(
            transactions.map(transaction => transaction.id),
            categoryId,
            makeTransfer,
            [...revertIds]
        );

        return { updated: transactions.length };
    }

    // The transfers among `transactions` currently on a TRANSFER category
    // other than `newCategoryId` - they revert when it replaces that
    // category. Standalone transfers (on a normal category or none) are
    // never included.
    private async transferCategoryRevertIds(
        transactions: readonly Transaction[],
        newCategoryId: string
    ): Promise<Set<string>> {
        const isCandidate = (transaction: Transaction) =>
            transaction.type === "transfer" &&
            !!transaction.transferDirection &&
            !!transaction.categoryId &&
            transaction.categoryId !== newCategoryId;

        const currentCategoryIds = [
            ...new Set(
                transactions
                    .filter(isCandidate)
                    .map(transaction => transaction.categoryId as string)
            ),
        ];

        if (currentCategoryIds.length === 0) {
            return new Set();
        }

        const currentCategories = await Promise.all(
            currentCategoryIds.map(id =>
                this.categoryRepository.getById(id)
            )
        );

        const transferCategoryIds = new Set(
            currentCategories
                .filter(category => category?.categoryType === "TRANSFER")
                .map(category => category!.id)
        );

        return new Set(
            transactions
                .filter(
                    transaction =>
                        isCandidate(transaction) &&
                        transferCategoryIds.has(transaction.categoryId as string)
                )
                .map(transaction => transaction.id)
        );
    }

    /**
     * Bulk "Move to Account": reassigns the given live transactions to
     * `accountId` in one atomic update - all or nothing. Only the account
     * changes (see bulkAccountMove.ts): no transaction is created,
     * deleted or re-typed, no transfer is recorded, no opening balance or
     * learned rule is touched. Every rule (active ledger destination,
     * ledger sources, same currency) is checked BEFORE anything is
     * written; rows already in the destination are left as they are.
     */
    async moveToAccount(
        transactionIds: readonly string[],
        accountId: string
    ): Promise<{ moved: number }> {
        const ids = [...new Set(transactionIds)];

        if (ids.length === 0) {
            return { moved: 0 };
        }

        const [transactions, accounts] = await Promise.all([
            this.repository.getByIds(ids),
            this.accountRepository.getAll(),
        ]);

        const destination =
            accounts.find(account => account.id === accountId) ?? null;

        if (!destination) {
            throw new Error("Destination account not found.");
        }

        if (transactions.length === 0) {
            throw new Error(
                "None of the selected transactions exist any more."
            );
        }

        const blockReason = bulkMoveBlockReason(
            transactions,
            destination,
            new Map(accounts.map(account => [account.id, account]))
        );

        if (blockReason) {
            throw new Error(blockReason);
        }

        const toMove = transactions.filter(
            transaction => transaction.accountId !== accountId
        );

        await this.repository.moveToAccountForIds(
            toMove.map(transaction => transaction.id),
            accountId
        );

        return { moved: toMove.length };
    }

    async findEmiLinkedTransactionIds(
        transactionIds: readonly string[]
    ): Promise<string[]> {
        const payments =
            await this.loanSchedulePaymentRepository.getByTransactionIds(
                transactionIds
            );

        return payments.map(
            payment => payment.transactionId
        );
    }
}
