import { useEffect, useMemo, useRef } from "react";
import {
    useForm,
} from "react-hook-form";

import {
    zodResolver,
} from "@hookform/resolvers/zod";

import {
    budgetSchema,
    type BudgetFormValues,
} from "../validation";

import {
    useCategories,
} from "@/modules/categories/hooks";
import type {
    Category,
} from "@/modules/categories/types";

import {
    useBusinessEntities,
} from "@/modules/business-entities/hooks";

import {
    buildCategoryParentMap,
    descendantCategoryIds,
} from "../services/budgetCategoryScope";

import {
    useCurrencies,
} from "@/modules/currencies/hooks";
import type {
    Currency,
} from "@/modules/currencies/types";

import {
    useDisplaySettings,
} from "@/core/formatting";

export interface BudgetFormProps {
    defaultValues?: Partial<BudgetFormValues>;
    loading?: boolean;
    submitLabel?: string;
    onSubmit: (
        values: BudgetFormValues
    ) => Promise<void> | void;
    onCancel?: () => void;
    /** Phase B1: the start date cannot change (edit, with history). */
    lockStartDate?: boolean;
}

/**
 * The Category <select>'s options when editing a budget. Only active
 * EXPENSE categories are normally eligible (the service enforces the
 * same rule), but the budget's *own current* category must always end
 * up with a matching <option> here too - never just the eligible list
 * - regardless of why it isn't eligible:
 *
 *   - still present but deactivated/retyped: shown as itself, marked
 *     "(unavailable)" by the existing ineligible-label logic.
 *   - not present in `categories` at all (soft-deleted - see
 *     useCategories(), which filters deleted_at IS NULL): synthesized
 *     as an "Unknown category" placeholder carrying the exact stored
 *     id, once `categoriesLoading` is false (never during the brief
 *     initial fetch, when every id is momentarily "not found" and
 *     this would otherwise wrongly fire for a perfectly normal
 *     category).
 *
 * This second case is the important one: without a matching <option>
 * for the stored id at all, a native <select> silently falls back to
 * its first option ("All Categories") - and react-hook-form reads an
 * uncontrolled select's value straight from that DOM element, so
 * saving without ever touching this field would submit that fallback,
 * silently converting a category-specific budget into an overall one.
 * Exported so this is unit testable without rendering the form (this
 * repo has no jsdom / component-render setup - see
 * DeletePlanComponentDialog.test.ts for the same convention).
 */
export function resolveBudgetCategoryOptions(
    categories: readonly Category[],
    categoriesLoading: boolean,
    currentCategoryId: string | null | undefined
): Category[] {
    const eligible = categories.filter(
        category =>
            category.categoryType === "EXPENSE" &&
            category.isActive
    );

    if (
        !currentCategoryId ||
        eligible.some(
            category =>
                String(category.id) ===
                String(currentCategoryId)
        )
    ) {
        return eligible;
    }

    const current = categories.find(
        category =>
            String(category.id) ===
            String(currentCategoryId)
    );

    if (current) {
        return [current, ...eligible];
    }

    if (!categoriesLoading) {
        const placeholder: Category = {
            id: String(currentCategoryId),
            parentId: null,
            name: "Unknown category",
            categoryType: "EXPENSE",
            financeScope: "PERSONAL",
            businessEntityId: null,
            description: null,
            isActive: false,
            createdAt: "",
            updatedAt: "",
        };

        return [placeholder, ...eligible];
    }

    return eligible;
}

/**
 * Phase A3 (D6): the names of the categories a budget on `categoryId`
 * would also count when it includes subcategories - every category
 * below it, at any depth, sorted by name. Empty for no category.
 */
export function budgetSubcategoryNames(
    categoryId: string | null | undefined,
    categories: readonly Pick<Category, "id" | "parentId" | "name">[]
): string[] {
    if (!categoryId) {
        return [];
    }

    const ids = descendantCategoryIds(
        categoryId,
        buildCategoryParentMap(categories)
    );

    return categories
        .filter(category => ids.has(category.id))
        .map(category => category.name)
        .sort((a, b) => a.localeCompare(b));
}

/**
 * Only a CUSTOM budget must have an end date (budgetValidation enforces
 * it). Every period type may have one - a recurring budget can stop on a
 * date - and the form never clears it (Phase A3, D4).
 */
export function budgetEndDateRequired(
    periodType: string | null | undefined
): boolean {
    return periodType === "CUSTOM";
}

/**
 * The currency a NEW budget starts on: the application's configured
 * default currency (Settings > General, `general.default_currency` - a
 * currency code, read through useDisplaySettings, which already falls
 * back to the built-in default when the setting is unavailable),
 * resolved to this currency list's id. The same convention as
 * AccountForm / BusinessEntityForm / FinancialPlanForm /
 * FinancialGoalForm: when that code is not in the list, nothing is
 * preselected and the user picks one.
 *
 * Never `currencies[0]`: the list is ordered by the currencies table's
 * own `is_default` flag, which can be out of sync with Settings (left on
 * USD from initial seeding) - the cause of Add Budget defaulting to USD
 * while Settings said INR.
 */
export function resolveBudgetDefaultCurrencyId(
    currencies: readonly Pick<Currency, "id" | "code">[],
    appDefaultCurrencyCode: string
): string {
    return (
        currencies.find(
            currency =>
                currency.code === appDefaultCurrencyCode
        )?.id ?? ""
    );
}

/**
 * Whether the form should (re)select the application default currency.
 * Only for a new budget (an edited budget always shows its own saved
 * currency), only while the user has not picked a currency themselves,
 * and only once the default resolves to a real currency. Re-applying
 * while untouched lets the selection follow the Settings value once it
 * finishes loading (or changes) instead of keeping a stale initial one.
 */
export function shouldPreselectBudgetCurrency({
    editingCurrencyId,
    currencyPickedByUser,
    currentCurrencyId,
    defaultCurrencyId,
}: {
    editingCurrencyId: string | null | undefined;
    currencyPickedByUser: boolean;
    currentCurrencyId: string | null | undefined;
    defaultCurrencyId: string;
}): boolean {
    return (
        !editingCurrencyId &&
        !currencyPickedByUser &&
        defaultCurrencyId !== "" &&
        currentCurrencyId !== defaultCurrencyId
    );
}

export function BudgetForm({
    defaultValues,
    loading = false,
    submitLabel = "Create Budget",
    onSubmit,
    onCancel,
    lockStartDate = false,
}: BudgetFormProps) {
    const {
        categories,
        loading: categoriesLoading,
    } = useCategories();

    const {
        businessEntities,
        loading: businessEntitiesLoading,
    } = useBusinessEntities();

    const {
        currencies,
        loading: currenciesLoading,
    } = useCurrencies();

    // The application's configured default currency (Settings), as this
    // currency list's id - see resolveBudgetDefaultCurrencyId.
    const { defaultCurrency } = useDisplaySettings();

    const defaultCurrencyId = useMemo(
        () =>
            resolveBudgetDefaultCurrencyId(
                currencies,
                defaultCurrency
            ),
        [currencies, defaultCurrency]
    );

    // Set once the user chooses a currency in this form, so the
    // application default never overrides their choice.
    const currencyPickedByUser = useRef(false);

    // See resolveBudgetCategoryOptions's own doc comment above for why
    // the budget's current category always gets a matching <option>
    // here, even when it's no longer eligible or no longer exists.
    const budgetCategoryOptions = useMemo(
        () =>
            resolveBudgetCategoryOptions(
                categories,
                categoriesLoading,
                defaultValues?.categoryId
            ),
        [
            categories,
            categoriesLoading,
            defaultValues?.categoryId,
        ]
    );

    const initialValues = useMemo<BudgetFormValues>(
        () => ({
            name: "",
            categoryId: "",
            businessEntityId: "",
            amount: 0,
            periodType: "MONTHLY",
            startDate:
                new Date()
                    .toISOString()
                    .slice(0, 10),
            endDate: "",
            currencyId: "",
            alertThreshold: 80,
            isActive: true,
            includeChildCategories: false,
            ...defaultValues,
        }),
        [defaultValues]
    );

    const form = useForm<BudgetFormValues>({
        resolver: zodResolver(budgetSchema),
        defaultValues: initialValues,
    });

    useEffect(() => {
        currencyPickedByUser.current = false;
        form.reset(initialValues);
    }, [form, initialValues]);
useEffect(() => {
        if (
            defaultValues?.categoryId &&
            !categoriesLoading &&
            budgetCategoryOptions.some(
                category =>
                    String(category.id) ===
                    String(defaultValues.categoryId)
            )
        ) {
            form.setValue(
                "categoryId",
                String(defaultValues.categoryId),
                {
                    shouldDirty: false,
                    shouldValidate: false,
                }
            );
        }

        if (
            defaultValues?.currencyId &&
            currencies.length > 0 &&
            currencies.some(
                currency =>
                    String(currency.id) ===
                    String(defaultValues.currencyId)
            )
        ) {
            form.setValue(
                "currencyId",
                String(defaultValues.currencyId),
                {
                    shouldDirty: false,
                    shouldValidate: false,
                }
            );
        }

        if (
            defaultValues?.businessEntityId &&
            businessEntities.length > 0 &&
            businessEntities.some(
                entity =>
                    String(entity.id) ===
                    String(
                        defaultValues.businessEntityId
                    )
            )
        ) {
            form.setValue(
                "businessEntityId",
                String(
                    defaultValues.businessEntityId
                ),
                {
                    shouldDirty: false,
                    shouldValidate: false,
                }
            );
        }
    }, [
        defaultValues,
        categories,
        categoriesLoading,
        budgetCategoryOptions,
        currencies,
        businessEntities,
        form,
    ]);
    const periodType =
        form.watch("periodType");

    // Phase A3 (D6): the subcategory option only applies to a category
    // budget; it lists what "include subcategories" would add.
    const selectedCategoryId =
        form.watch("categoryId");

    const subcategoryNames = useMemo(
        () =>
            budgetSubcategoryNames(
                selectedCategoryId,
                categories
            ),
        [selectedCategoryId, categories]
    );

    // Phase A3 (D4): the end date is never cleared behind the user's
    // back. It used to be wiped (and the field disabled) for every
    // non-CUSTOM period - so merely opening Edit on a Monthly budget that
    // ends on a date and saving silently made it open-ended. Recurring
    // budgets may end on a date; only CUSTOM requires one.

    // A new budget starts on the application's default currency (Settings),
    // never on whichever currency happens to be first in the list. An
    // edited budget keeps its own saved currency (defaultValues.currencyId,
    // applied above), and a currency the user picked is never replaced.
    useEffect(() => {
        if (
            !shouldPreselectBudgetCurrency({
                editingCurrencyId:
                    defaultValues?.currencyId,
                currencyPickedByUser:
                    currencyPickedByUser.current,
                currentCurrencyId:
                    form.getValues("currencyId"),
                defaultCurrencyId,
            })
        ) {
            return;
        }

        form.setValue(
            "currencyId",
            defaultCurrencyId,
            {
                shouldValidate: true,
            }
        );
    }, [
        defaultValues?.currencyId,
        defaultCurrencyId,
        initialValues,
        form,
    ]);

    const currencyField = form.register("currencyId");

    const relatedDataLoading =
        categoriesLoading ||
        businessEntitiesLoading ||
        currenciesLoading;

    return (
        <form
            onSubmit={form.handleSubmit(onSubmit)}
            className="space-y-5"
        >
            <div className="grid grid-cols-2 gap-5">

                <div className="col-span-2 space-y-2">
                    <label className="text-sm font-medium text-slate-700">
                        Budget Name
                    </label>

                    <input
                        {...form.register("name")}
                        placeholder="e.g. Monthly Household Expenses"
                        disabled={loading}
                        className="h-10 w-full rounded-lg border border-slate-300 bg-white px-3 text-sm text-slate-800 outline-none transition-colors placeholder:text-slate-400 focus:border-slate-500 disabled:opacity-50"
                    />

                    {form.formState.errors.name && (
                        <p className="text-xs text-red-500">
                            {
                                form.formState.errors
                                    .name.message
                            }
                        </p>
                    )}
                </div>

                <div className="space-y-2">
                    <label className="text-sm font-medium text-slate-700">
                        Category
                    </label>

                    <select
                        {...form.register("categoryId")}
                        disabled={
                            loading ||
                            categoriesLoading
                        }
                        className="h-10 w-full rounded-lg border border-slate-300 bg-white px-3 text-sm text-slate-800 outline-none focus:border-slate-500 disabled:opacity-50"
                    >
                        <option value="">
                            All Categories
                        </option>

                        {budgetCategoryOptions.map(
                            category => {
                                const ineligible =
                                    !category.isActive ||
                                    category.categoryType !==
                                        "EXPENSE";

                                return (
                                    <option
                                        key={
                                            category.id
                                        }
                                        value={
                                            category.id
                                        }
                                    >
                                        {category.name}
                                        {ineligible
                                            ? " (unavailable)"
                                            : ""}
                                    </option>
                                );
                            }
                        )}
                    </select>

                    {form.formState.errors.categoryId && (
                        <p className="text-xs text-red-500">
                            {
                                form.formState.errors
                                    .categoryId.message
                            }
                        </p>
                    )}
                </div>

                <div className="space-y-2">
                    <label className="text-sm font-medium text-slate-700">
                        Business Entity
                    </label>

                    <select
                        {...form.register(
                            "businessEntityId"
                        )}
                        disabled={
                            loading ||
                            businessEntitiesLoading
                        }
                        className="h-10 w-full rounded-lg border border-slate-300 bg-white px-3 text-sm text-slate-800 outline-none focus:border-slate-500 disabled:opacity-50"
                    >
                        <option value="">
                            Personal Finance
                        </option>

                        {businessEntities.map(
                            entity => (
                                <option
                                    key={entity.id}
                                    value={entity.id}
                                >
                                    {entity.name}
                                </option>
                            )
                        )}
                    </select>

                    {form.formState.errors.businessEntityId && (
                        <p className="text-xs text-red-500">
                            {
                                form.formState.errors
                                    .businessEntityId
                                    .message
                            }
                        </p>
                    )}
                </div>

                {selectedCategoryId ? (
                    <div className="col-span-2 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2.5">
                        <label className="flex items-center gap-3">
                            <input
                                type="checkbox"
                                {...form.register(
                                    "includeChildCategories"
                                )}
                                disabled={loading}
                                className="h-4 w-4 rounded border-slate-300"
                            />

                            <span className="text-sm font-medium text-slate-700">
                                Include subcategories
                            </span>
                        </label>

                        <p
                            data-budget-subcategories
                            className="mt-1 pl-7 text-xs text-slate-500"
                        >
                            {subcategoryNames.length > 0
                                ? `Also counts spending in ${subcategoryNames.join(", ")}. A subcategory with its own active budget for the same months can't be included.`
                                : "This category has no subcategories yet. If you tick this, subcategories added later will be counted too."}
                        </p>
                    </div>
                ) : null}

                <div className="space-y-2">
                    <label className="text-sm font-medium text-slate-700">
                        Budget Amount
                    </label>

                    <input
                        type="number"
                        min="0"
                        step="0.01"
                        {...form.register(
                            "amount",
                            {
                                setValueAs: value =>
                                    value === ""
                                        ? 0
                                        : Number(value),
                            }
                        )}
                        disabled={loading}
                        placeholder="0.00"
                        className="h-10 w-full rounded-lg border border-slate-300 bg-white px-3 text-sm text-slate-800 outline-none focus:border-slate-500 disabled:opacity-50"
                    />

                    {form.formState.errors.amount && (
                        <p className="text-xs text-red-500">
                            {
                                form.formState.errors
                                    .amount.message
                            }
                        </p>
                    )}
                </div>

                <div className="space-y-2">
                    <label className="text-sm font-medium text-slate-700">
                        Period
                    </label>

                    <select
                        {...form.register(
                            "periodType"
                        )}
                        disabled={loading}
                        className="h-10 w-full rounded-lg border border-slate-300 bg-white px-3 text-sm text-slate-800 outline-none focus:border-slate-500 disabled:opacity-50"
                    >
                        <option value="MONTHLY">
                            Monthly
                        </option>
                        <option value="QUARTERLY">
                            Quarterly
                        </option>
                        <option value="YEARLY">
                            Yearly
                        </option>
                        <option value="CUSTOM">
                            Custom
                        </option>
                    </select>

                    {form.formState.errors.periodType && (
                        <p className="text-xs text-red-500">
                            {
                                form.formState.errors
                                    .periodType.message
                            }
                        </p>
                    )}
                </div>

                <div className="space-y-2">
                    <label className="text-sm font-medium text-slate-700">
                        Start Date
                    </label>

                    <input
                        type="date"
                        {...form.register(
                            "startDate"
                        )}
                        disabled={loading}
                        // Phase B1: fixed once a budget has history. readOnly
                        // (not disabled) so the value is still submitted.
                        readOnly={lockStartDate}
                        title={
                            lockStartDate
                                ? "A budget's start date is fixed. To budget from another date, end this budget and create a new one."
                                : undefined
                        }
                        className="h-10 w-full rounded-lg border border-slate-300 bg-white px-3 text-sm text-slate-800 outline-none focus:border-slate-500 disabled:opacity-50 read-only:bg-slate-50 read-only:text-slate-500"
                    />

                    {lockStartDate && (
                        <p className="text-xs text-slate-500">
                            Fixed for this budget.
                        </p>
                    )}

                    {form.formState.errors.startDate && (
                        <p className="text-xs text-red-500">
                            {
                                form.formState.errors
                                    .startDate.message
                            }
                        </p>
                    )}
                </div>

                <div className="space-y-2">
                    <label className="text-sm font-medium text-slate-700">
                        End Date
                        {!budgetEndDateRequired(
                            periodType
                        ) && " (Optional)"}
                    </label>

                    <input
                        type="date"
                        {...form.register(
                            "endDate"
                        )}
                        disabled={loading}
                        className="h-10 w-full rounded-lg border border-slate-300 bg-white px-3 text-sm text-slate-800 outline-none focus:border-slate-500 disabled:opacity-50"
                    />

                    {form.formState.errors.endDate && (
                        <p className="text-xs text-red-500">
                            {
                                form.formState.errors
                                    .endDate.message
                            }
                        </p>
                    )}
                </div>

                <div className="space-y-2">
                    <label className="text-sm font-medium text-slate-700">
                        Currency
                    </label>

                    <select
                        {...currencyField}
                        onChange={event => {
                            currencyPickedByUser.current = true;
                            void currencyField.onChange(event);
                        }}
                        disabled={
                            loading ||
                            currenciesLoading
                        }
                        className="h-10 w-full rounded-lg border border-slate-300 bg-white px-3 text-sm text-slate-800 outline-none focus:border-slate-500 disabled:opacity-50"
                    >
                        <option value="">
                            Select currency
                        </option>

                        {currencies.map(currency => (
                            <option
                                key={currency.id}
                                value={currency.id}
                            >
                                {currency.code}
                                {currency.name
                                    ? ` - ${currency.name}`
                                    : ""}
                            </option>
                        ))}
                    </select>

                    {form.formState.errors.currencyId && (
                        <p className="text-xs text-red-500">
                            {
                                form.formState.errors
                                    .currencyId.message
                            }
                        </p>
                    )}
                </div>

                <div className="space-y-2">
                    <label className="text-sm font-medium text-slate-700">
                        Alert Threshold
                    </label>

                    <div className="relative">
                        <input
                            type="number"
                            min="0"
                            max="100"
                            step="1"
                            {...form.register(
                                "alertThreshold",
                                {
                                    setValueAs:
                                        value =>
                                            value ===
                                            ""
                                                ? 80
                                                : Number(
                                                      value
                                                  ),
                                }
                            )}
                            disabled={loading}
                            className="h-10 w-full rounded-lg border border-slate-300 bg-white px-3 pr-9 text-sm text-slate-800 outline-none focus:border-slate-500 disabled:opacity-50"
                        />

                        <span className="absolute right-3 top-1/2 -translate-y-1/2 text-sm text-slate-500">
                            %
                        </span>
                    </div>

                    {form.formState.errors.alertThreshold && (
                        <p className="text-xs text-red-500">
                            {
                                form.formState.errors
                                    .alertThreshold
                                    .message
                            }
                        </p>
                    )}

                    <p className="text-xs text-slate-500">
                        Alert when spending reaches this percentage of the budget.
                    </p>
                </div>

                <div className="flex items-center gap-3 pt-7">
                    <input
                        type="checkbox"
                        {...form.register(
                            "isActive"
                        )}
                        disabled={loading}
                        className="h-4 w-4 rounded border-slate-300"
                    />

                    <label className="text-sm font-medium text-slate-700">
                        Active Budget
                    </label>
                </div>
            </div>

            {relatedDataLoading && (
                <p className="text-xs text-slate-500">
                    Loading budget options...
                </p>
            )}

            <div className="flex items-center justify-end gap-3 border-t border-slate-100 pt-5">
                {onCancel && (
                    <button
                        type="button"
                        onClick={onCancel}
                        disabled={loading}
                        className="h-9 rounded-lg border border-slate-300 bg-white px-5 text-sm font-medium text-slate-700 shadow-sm hover:bg-slate-50 disabled:opacity-50"
                    >
                        Cancel
                    </button>
                )}

                <button
                    type="submit"
                    disabled={
                        loading ||
                        relatedDataLoading
                    }
                    className="h-9 rounded-lg bg-slate-900 px-5 text-sm font-medium text-white shadow-sm hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-50"
                >
                    {loading
                        ? "Saving..."
                        : submitLabel}
                </button>
            </div>
        </form>
    );
}



