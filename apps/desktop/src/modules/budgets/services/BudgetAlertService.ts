import { transferCategoryIdSet } from "@/core/accounting/transferClassification";
import { AccountService } from "@/modules/accounts/services";
import { AccountType } from "@/modules/accounts/types";
import { BusinessEntityService } from "@/modules/business-entities/services";
import { CategoryService } from "@/modules/categories/services";
import { CurrencyService } from "@/modules/currencies/services/CurrencyService";
import { EMIScheduleService } from "@/modules/loans/services/EMIScheduleService";
import { TransactionService } from "@/modules/transactions/services";

import { computeBudgetAlerts, type BudgetAlert } from "./budgetAlerts";
import { BudgetService } from "./BudgetService";
import {
    buildAccountCurrencyMap,
    buildAccountEntityMap,
    buildRefundLinkMap,
} from "./budgetSpending";
import { buildCategoryParentMap } from "./budgetCategoryScope";

// ---------------------------------------------------------------------
// Phase B3 - loads the budget alerts for the header. Read-only: the same
// rows, maps and engine inputs the Dashboard's budget card and the
// Budgets page build (soft-deleted cards and categories included, refund
// links, EMI interest, transfer categories), so an alert always matches
// the status those screens show. See budgetAlerts.ts.
// ---------------------------------------------------------------------

export class BudgetAlertService {
    private readonly budgetService = new BudgetService();
    private readonly transactionService = new TransactionService();
    private readonly accountService = new AccountService();
    private readonly categoryService = new CategoryService();
    private readonly currencyService = new CurrencyService();
    private readonly businessEntityService = new BusinessEntityService();
    private readonly emiScheduleService = new EMIScheduleService();

    /** The alerts for the periods containing `month` (default: today). */
    async getAlerts(
        options: { month?: Date; defaultCurrencyCode?: string } = {}
    ): Promise<BudgetAlert[]> {
        const [
            budgets,
            transactions,
            accounts,
            categories,
            currencies,
            businessEntities,
            emiInterestByTransactionId,
            categoryParentLinks,
            allCreditCardAccountIds,
            refundLinks,
        ] = await Promise.all([
            this.budgetService.getAll(),
            this.transactionService.getAll(),
            this.accountService.getAll(),
            this.categoryService.getAll(),
            this.currencyService.getAll(),
            this.businessEntityService.getAll(),
            this.emiScheduleService.getInterestByTransactionId(),
            this.budgetService.getCategoryParentLinks(),
            this.budgetService.getCreditCardAccountIds(),
            this.budgetService.getRefundLinks(),
        ]);

        return computeBudgetAlerts({
            budgets,
            transactions,
            month: options.month ?? new Date(),
            currencies,
            appDefaultCurrencyCode: options.defaultCurrencyCode,
            categoryNameById: new Map(
                categories.map(category => [category.id, category.name])
            ),
            businessEntityNameById: new Map(
                businessEntities.map(entity => [entity.id, entity.name])
            ),
            accountCurrencyById: buildAccountCurrencyMap(accounts),
            accountEntityById: buildAccountEntityMap(accounts),
            categoryParentById: buildCategoryParentMap(categoryParentLinks),
            refundOfTransactionById: buildRefundLinkMap(refundLinks),
            emiInterestByTransactionId,
            // Soft-deleted cards too (Phase A4), as on the Budgets page.
            creditCardAccountIds: new Set([
                ...accounts
                    .filter(account => account.type === AccountType.CREDIT_CARD)
                    .map(account => account.id),
                ...allCreditCardAccountIds,
            ]),
            transferCategoryIds: transferCategoryIdSet(categories),
        });
    }
}
