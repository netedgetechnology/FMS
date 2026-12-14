import { BusinessEntityRepository } from "@/modules/business-entities/repositories";
import { CategoryRepository } from "@/modules/categories/repositories";
import { CurrencyRepository } from "@/modules/currencies/repositories/CurrencyRepository";
import {
    TransactionRefundLinkRepository,
    type RefundLinkRow,
} from "@/modules/transactions/repositories/TransactionRefundLinkRepository";

import {
    BudgetHistoryRepository,
    BudgetRepository,
} from "../repositories";
import { applyBudgetChangeAtomic } from "../repositories/budgetHistoryAtomic";

import type {
    Budget,
    BudgetHistory,
    BudgetPeriodType,
    CreateBudgetRequest,
    UpdateBudgetRequest,
} from "../types";

import {
    buildCategoryParentMap,
    type CategoryParentLink,
} from "./budgetCategoryScope";
import {
    planCreate,
    planDriftResolution,
    planUndo,
    planUpdate,
    type BudgetChangePlan,
    type BudgetChangePreview,
    type BudgetConfirmation,
    type BudgetDriftChoice,
} from "./budgetChangePlanner";
import {
    budgetConflictSegments,
    findConflictingBudget,
    validateBudgetBusinessEntity,
    validateBudgetCategory,
    validateBudgetCurrency,
    validateBudgetFields,
} from "./budgetValidation";
import { localToday } from "./budgetVersions";

interface BudgetIntegrityInput {
    id: string | null;
    name: string;
    amount: number;
    periodType: BudgetPeriodType;
    startDate: string;
    endDate: string | null;
    currencyId: string;
    categoryId: string | null;
    businessEntityId: string | null;
    isActive: boolean;
    /** Phase A3 (D6): always false for an overall budget. */
    includeChildCategories: boolean;
    /** The budget's category before this change (null on create). */
    previousCategoryId: string | null;
    /** The budget's currency before this change (null on create). */
    previousCurrencyId: string | null;
    /** The budget's business entity before this change (null on create). */
    previousBusinessEntityId: string | null;
    /**
     * Phase B1: the budget as it would be after the change, so duplicate
     * detection checks each version segment's subcategory setting.
     */
    after?: Budget;
    /** Phase B1: replaces the stored budgets for duplicate detection. */
    existing?: Budget[];
}

/**
 * Phase B1: a change needs confirmations the caller has not given. The
 * dialog shows `preview` and asks for `missing`.
 */
export class BudgetChangeConfirmationError extends Error {
    constructor(
        readonly preview: BudgetChangePreview,
        readonly missing: BudgetConfirmation[]
    ) {
        super(
            preview.needsIdentityChoice
                ? "Choose how to apply the category, business entity, currency or period type change."
                : "This change needs your confirmation before it is saved."
        );
        this.name = "BudgetChangeConfirmationError";
    }
}

export class BudgetService {
    private readonly repository =
        new BudgetRepository();

    private readonly categoryRepository =
        new CategoryRepository();

    private readonly currencyRepository =
        new CurrencyRepository();

    private readonly businessEntityRepository =
        new BusinessEntityRepository();

    private readonly refundLinkRepository =
        new TransactionRefundLinkRepository();

    private readonly historyRepository =
        new BudgetHistoryRepository();

    /**
     * Phase B1: once the history tables exist, every budget carries its
     * history state (empty for a budget with no history rows yet), so the
     * engine prices each period at its own version. Before migration 057
     * no budget carries one - the A1-A4 behaviour.
     */
    async getAll(): Promise<Budget[]> {
        const [budgets, states] = await Promise.all([
            this.repository.getAll(),
            this.historyRepository.getStates(),
        ]);
        const available =
            states.size > 0 ||
            (budgets.length > 0 &&
                (await this.historyRepository.isAvailable()));

        return budgets.map(budget => {
            const normalized = normalizeBudgetRow(budget);

            return available
                ? {
                      ...normalized,
                      history: states.get(budget.id) ?? {
                          versions: [],
                          lastSeq: 0,
                          latestSnapshot: null,
                      },
                  }
                : normalized;
        });
    }

    /** Phase B1: is budget history (migration 057) available? */
    async isHistoryAvailable(): Promise<boolean> {
        return await this.historyRepository.isAvailable();
    }

    /** Phase B1: one budget's full change and version history. */
    async getHistory(budgetId: string): Promise<BudgetHistory> {
        return await this.historyRepository.getHistory(budgetId);
    }

    private async getWithHistory(id: string): Promise<Budget> {
        const budget = (await this.getAll()).find(b => b.id === id);

        if (!budget) {
            throw new Error("This budget no longer exists.");
        }

        return budget;
    }

    /**
     * Phase A3 (D6): every category's parent link, soft-deleted
     * categories included - build `categoryParentById` with
     * buildCategoryParentMap.
     */
    async getCategoryParentLinks(): Promise<CategoryParentLink[]> {
        return await this.repository.getCategoryParentLinks();
    }

    /**
     * Phase A4: every credit-card account id, soft-deleted cards
     * included - for the spending engine's `creditCardAccountIds`.
     */
    async getCreditCardAccountIds(): Promise<string[]> {
        return await this.repository.getCreditCardAccountIds();
    }

    /**
     * Phase A4 (D7): every live refund -> original expense link, for the
     * spending engine's `refundOfTransactionById` (buildRefundLinkMap).
     * Empty until migration 056 has been applied.
     */
    async getRefundLinks(): Promise<RefundLinkRow[]> {
        return await this.refundLinkRepository.getLinks();
    }

    async getById(
        id: string
    ): Promise<Budget | null> {
        const budget =
            await this.repository.getById(id);

        if (!budget) {
            return null;
        }

        return normalizeBudgetRow(budget);
    }

    async create(
        request: CreateBudgetRequest
    ): Promise<string> {
        const categoryId =
            request.categoryId || null;
        const businessEntityId =
            request.businessEntityId || null;
        // Phase B1: a new budget stores the end date exactly as entered
        // (the A1-A4 behaviour). Normalizing to the end of the last whole
        // period applies only when an existing budget's end date changes.
        const historyAvailable =
            await this.historyRepository.isAvailable();
        const endDate = request.endDate || null;
        const isActive = request.isActive ?? true;
        // D6: subcategories only make sense for a category budget.
        const includeChildCategories =
            categoryId !== null &&
            Boolean(request.includeChildCategories);

        await this.assertBudgetIntegrity({
            id: null,
            name: request.name,
            amount: request.amount,
            periodType: request.periodType,
            startDate: request.startDate,
            endDate,
            currencyId: request.currencyId,
            categoryId,
            businessEntityId,
            isActive,
            includeChildCategories,
            previousCategoryId: null,
            previousCurrencyId: null,
            previousBusinessEntityId: null,
        });

        // Phase B1: the budget and its first version, in one transaction.
        if (historyAvailable) {
            const id = crypto.randomUUID();
            const plan = planCreate({ ...request, endDate }, id);

            // Keep the end date exactly as entered (see above).
            plan.rowAfter = { ...plan.rowAfter, endDate };

            await applyBudgetChangeAtomic(plan);

            return id;
        }

        const now = new Date().toISOString();

        const budget: Budget = {
            id: crypto.randomUUID(),
            name: request.name.trim(),
            categoryId,
            businessEntityId,
            amount: request.amount,
            periodType: request.periodType,
            startDate: request.startDate,
            endDate,
            currencyId: request.currencyId,
            alertThreshold:
                request.alertThreshold ?? 80,
            isActive,
            includeChildCategories,
            createdAt: now,
            updatedAt: now,
        };

        await this.repository.create(budget);

        return budget.id;
    }

    async update(
        request: UpdateBudgetRequest
    ): Promise<void> {
        if (await this.historyRepository.isAvailable()) {
            await this.updateWithHistory(request);
            return;
        }

        await this.updateWithoutHistory(request);
    }

    /**
     * Phase B1: what saving `request` would do - where it applies, what it
     * would alter, what must be confirmed - without saving. Validation
     * problems are reported as `blockedReason`. null when budget history
     * is not available (pre-B1 edits are saved directly).
     */
    async previewUpdate(
        request: UpdateBudgetRequest
    ): Promise<BudgetChangePreview | null> {
        if (!(await this.historyRepository.isAvailable())) {
            return null;
        }

        const budget = await this.getWithHistory(request.id);
        const plan = planUpdate(budget, request, todayOf(request));

        return await this.previewWithValidation(budget, plan);
    }

    /** Phase B1: the Undo Last Change preview for a budget. */
    async previewUndo(
        budgetId: string,
        options: { today?: string } = {}
    ): Promise<BudgetChangePreview> {
        const { budget, plan } = await this.planUndoFor(budgetId, options);

        return await this.previewWithValidation(budget, plan);
    }

    /**
     * Phase B1: Undo Last Change - a NEW compensating change; nothing is
     * deleted or edited in place.
     */
    async undoLastChange(
        budgetId: string,
        options: { confirmHistoricalChange?: boolean; today?: string } = {}
    ): Promise<void> {
        const { budget, plan } = await this.planUndoFor(budgetId, options);

        await this.applyPlan(budget, plan);
    }

    /** Phase B1: a drift-resolution preview. */
    async previewDriftResolution(
        budgetId: string,
        choice: BudgetDriftChoice,
        options: { today?: string } = {}
    ): Promise<BudgetChangePreview> {
        const budget = await this.getWithHistory(budgetId);
        const plan = planDriftResolution(
            budget,
            choice,
            options.today ?? localToday()
        );

        return await this.previewWithValidation(budget, plan);
    }

    /**
     * Phase B1: resolve a change made outside version history - only ever
     * by this explicit choice, never automatically.
     */
    async resolveDrift(
        budgetId: string,
        choice: BudgetDriftChoice,
        options: {
            confirmHistoricalChange?: boolean;
            confirmCustomCorrection?: boolean;
            today?: string;
        } = {}
    ): Promise<void> {
        const budget = await this.getWithHistory(budgetId);
        const plan = planDriftResolution(
            budget,
            choice,
            options.today ?? localToday(),
            options
        );

        await this.applyPlan(budget, plan);
    }

    private async updateWithHistory(
        request: UpdateBudgetRequest
    ): Promise<void> {
        const budget = await this.getWithHistory(request.id);
        const plan = planUpdate(budget, request, todayOf(request));

        if (
            plan.preview.kind === null &&
            !plan.preview.blockedReason &&
            !plan.preview.needsIdentityChoice
        ) {
            return;
        }

        await this.applyPlan(budget, plan);
    }

    private async planUndoFor(
        budgetId: string,
        options: { confirmHistoricalChange?: boolean; today?: string }
    ): Promise<{ budget: Budget; plan: BudgetChangePlan }> {
        const [all, history] = await Promise.all([
            this.getAll(),
            this.historyRepository.getHistory(budgetId),
        ]);
        const budget = all.find(b => b.id === budgetId);

        if (!budget) {
            throw new Error("This budget no longer exists.");
        }

        const plan = planUndo(
            budget,
            history,
            options.today ?? localToday(),
            {
                confirmHistoricalChange: options.confirmHistoricalChange,
                liveBudgetIds: new Set(all.map(b => b.id)),
            }
        );

        return { budget, plan };
    }

    /** Blocked / unconfirmed plans throw; valid ones are applied atomically. */
    private async applyPlan(
        budget: Budget,
        plan: BudgetChangePlan
    ): Promise<void> {
        if (plan.preview.blockedReason) {
            throw new Error(plan.preview.blockedReason);
        }

        if (
            plan.preview.needsIdentityChoice ||
            plan.preview.missing.length > 0
        ) {
            throw new BudgetChangeConfirmationError(
                plan.preview,
                plan.preview.missing
            );
        }

        if (!plan.request) {
            return;
        }

        await this.assertPlanIntegrity(budget, plan);
        await applyBudgetChangeAtomic(plan.request);
    }

    private async previewWithValidation(
        budget: Budget,
        plan: BudgetChangePlan
    ): Promise<BudgetChangePreview> {
        if (plan.preview.blockedReason || !plan.request) {
            return plan.preview;
        }

        try {
            await this.assertPlanIntegrity(budget, plan);
        } catch (error) {
            return {
                ...plan.preview,
                blockedReason:
                    error instanceof Error
                        ? error.message
                        : String(error),
            };
        }

        return plan.preview;
    }

    /**
     * The usual integrity rules on the budget as it would be after the
     * change (references re-checked only when they change), and on a
     * successor as a new budget alongside the ended one.
     */
    private async assertPlanIntegrity(
        before: Budget,
        plan: BudgetChangePlan
    ): Promise<void> {
        const after = plan.after;

        await this.assertBudgetIntegrity({
            id: before.id,
            name: after.name,
            amount: after.amount,
            periodType: after.periodType,
            startDate: after.startDate,
            endDate: after.endDate,
            currencyId: after.currencyId,
            categoryId: after.categoryId,
            businessEntityId: after.businessEntityId,
            isActive: after.isActive,
            includeChildCategories: Boolean(after.includeChildCategories),
            previousCategoryId: before.categoryId ?? null,
            previousCurrencyId: before.currencyId ?? null,
            previousBusinessEntityId: before.businessEntityId ?? null,
            after,
        });

        if (plan.successor) {
            const successor = plan.successor;
            const existing = (await this.getAll()).map(b =>
                b.id === before.id ? after : b
            );

            await this.assertBudgetIntegrity({
                id: null,
                name: successor.name,
                amount: successor.amount,
                periodType: successor.periodType,
                startDate: successor.startDate,
                endDate: successor.endDate,
                currencyId: successor.currencyId,
                categoryId: successor.categoryId,
                businessEntityId: successor.businessEntityId,
                isActive: successor.isActive,
                includeChildCategories: Boolean(
                    successor.includeChildCategories
                ),
                previousCategoryId: null,
                previousCurrencyId: null,
                previousBusinessEntityId: null,
                existing,
            });
        }
    }

    /** The pre-B1 edit: one in-place UPDATE (no history tables yet). */
    private async updateWithoutHistory(
        request: UpdateBudgetRequest
    ): Promise<void> {
        const existing =
            await this.repository.getById(
                request.id
            );

        if (!existing) {
            throw new Error(
                "This budget no longer exists."
            );
        }

        const categoryId =
            request.categoryId || null;
        const businessEntityId =
            request.businessEntityId || null;
        const endDate = request.endDate || null;
        const isActive = request.isActive ?? true;
        // D6: a caller that does not send the flag keeps the stored
        // value (an edit never silently drops subcategories); an overall
        // budget never includes them.
        const includeChildCategories =
            categoryId !== null &&
            Boolean(
                request.includeChildCategories ??
                    existing.includeChildCategories
            );

        await this.assertBudgetIntegrity({
            id: request.id,
            name: request.name,
            amount: request.amount,
            periodType: request.periodType,
            startDate: request.startDate,
            endDate,
            currencyId: request.currencyId,
            categoryId,
            businessEntityId,
            isActive,
            includeChildCategories,
            previousCategoryId:
                existing.categoryId ?? null,
            previousCurrencyId:
                existing.currencyId ?? null,
            previousBusinessEntityId:
                existing.businessEntityId ?? null,
        });

        const { historyOptions: _historyOptions, ...fields } = request;

        await this.repository.update({
            ...fields,
            name: request.name.trim(),
            categoryId,
            businessEntityId,
            endDate,
            alertThreshold:
                request.alertThreshold ?? 80,
            isActive,
            includeChildCategories,
        });
    }

    async delete(id: string): Promise<void> {
        await this.repository.delete(id);
    }

    // Field validation, then reference checks (category assignability,
    // currency, business entity), then duplicate detection - in that
    // order. Throws an Error whose message is safe to surface directly
    // in the Add/Edit Budget dialog.
    private async assertBudgetIntegrity(
        input: BudgetIntegrityInput
    ): Promise<void> {
        const fieldError = validateBudgetFields({
            name: input.name,
            amount: input.amount,
            periodType: input.periodType,
            startDate: input.startDate,
            endDate: input.endDate,
            currencyId: input.currencyId,
        });

        if (fieldError) {
            throw new Error(fieldError);
        }

        // Validate the category only when it is being assigned (create)
        // or changed (edit). An unchanged category is preserved even if
        // it has since been deactivated or deleted, so historical
        // budgets keep working.
        const categoryChanged =
            input.categoryId !==
            input.previousCategoryId;

        if (
            input.categoryId !== null &&
            categoryChanged
        ) {
            // CategoryRepository.getById returns null for a
            // soft-deleted category and already coerces isActive.
            const category =
                await this.categoryRepository.getById(
                    input.categoryId
                );

            const check = validateBudgetCategory(
                input.categoryId,
                category
            );

            if (!check.ok) {
                throw new Error(
                    check.reason ??
                        "Invalid budget category."
                );
            }
        }

        // Currency reference. Mandatory, so it is re-checked only when it
        // changes - a historical budget in a since-removed currency still
        // opens for an unrelated edit, the same principle as the category
        // rule above.
        const currencyChanged =
            input.currencyId !==
            input.previousCurrencyId;

        if (currencyChanged) {
            const currency =
                await this.currencyRepository.getById(
                    input.currencyId
                );

            const check =
                validateBudgetCurrency(currency);

            if (!check.ok) {
                throw new Error(
                    check.reason ??
                        "Invalid budget currency."
                );
            }
        }

        // Business-entity reference. Optional - a null entity is always
        // valid and never touches the repository. A supplied entity is
        // checked only when it changes.
        const businessEntityChanged =
            input.businessEntityId !==
            input.previousBusinessEntityId;

        if (
            input.businessEntityId !== null &&
            businessEntityChanged
        ) {
            const entity =
                await this.businessEntityRepository.getById(
                    input.businessEntityId
                );

            const check =
                validateBudgetBusinessEntity(
                    input.businessEntityId,
                    entity
                );

            if (!check.ok) {
                throw new Error(
                    check.reason ??
                        "Invalid business entity."
                );
            }
        }

        // Only ACTIVE budgets take part in duplicate detection - an
        // inactive budget is a parked template, not a live one.
        if (!input.isActive) {
            return;
        }

        const [storedBudgets, categoryLinks] =
            await Promise.all([
                input.existing
                    ? Promise.resolve(input.existing)
                    : this.getAll(),
                this.getCategoryParentLinks(),
            ]);

        const conflict = findConflictingBudget(
            {
                id: input.id,
                categoryId: input.categoryId,
                currencyId: input.currencyId,
                businessEntityId:
                    input.businessEntityId,
                startDate: input.startDate,
                endDate: input.endDate,
                periodType: input.periodType,
                includeChildCategories:
                    input.includeChildCategories,
                // Phase B1: each version segment with its own setting.
                segments: input.after?.history
                    ? budgetConflictSegments(input.after)
                    : undefined,
            },
            storedBudgets,
            buildCategoryParentMap(categoryLinks)
        );

        if (conflict) {
            throw new Error(
                budgetConflictMessage(input, conflict)
            );
        }
    }
}

function todayOf(request: UpdateBudgetRequest): string {
    return request.historyOptions?.today ?? localToday();
}

function normalizeBudgetRow(budget: Budget): Budget {
    return {
        ...budget,
        isActive: Boolean(budget.isActive),
        includeChildCategories: Boolean(
            budget.includeChildCategories
        ),
    };
}

// The wording for a duplicate. Same category, neither including
// subcategories: the original messages. Otherwise the clash comes from
// the category hierarchy (D6) - one budget's subcategories contain the
// other's category - so say that.
function budgetConflictMessage(
    input: Pick<
        BudgetIntegrityInput,
        "categoryId" | "includeChildCategories"
    >,
    conflict: Budget
): string {
    if (input.categoryId === null) {
        return `An active overall budget already exists for an overlapping period ("${conflict.name}").`;
    }

    if (
        conflict.categoryId === input.categoryId &&
        !input.includeChildCategories &&
        !conflict.includeChildCategories
    ) {
        return `An active budget for this category already exists for an overlapping period ("${conflict.name}").`;
    }

    return `An active budget for a parent category or subcategory of this category already covers an overlapping period ("${conflict.name}"). A budget that includes subcategories cannot overlap a budget on one of those subcategories, so the same spending is never budgeted twice.`;
}
