import { useEffect, useMemo, useRef, useState } from "react";
import {
    Check,
    CreditCard,
    HandCoins,
    Landmark,
    PencilLine,
    Tags,
    TrendingUp,
    type LucideIcon,
} from "lucide-react";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";

import {
    financialGoalEditSchema,
    financialGoalSchema,
    type FinancialGoalFormValues,
} from "../validation";

import {
    FINANCIAL_GOAL_CATEGORIES,
    isGoalEligibleAccountType,
    isGoalEligibleCategoryType,
    isGoalEligibleLoanStatus,
    isGoalEligibleInvestmentStatus,
    roleForGoalMode,
    currentAmountHelpText,
} from "../constants";

import { CurrentAmountHelp } from "./CurrentAmountHelp";

import {
    INITIAL_LOAN_TARGET_DATE_TRACKING,
    applyCalculatedTargetDate,
    calculateLoanPayoffTargetDate,
    formatLoanPayoffDate,
    shouldOfferCalculatedDate,
    targetDateAfterLoanSelectionChange,
    type LoanTargetDateTracking,
} from "../services/loanPayoffTargetDate";
import {
    INITIAL_LOAN_TARGET_AMOUNT_TRACKING,
    LOAN_PRINCIPAL_PROBLEM_TEXT,
    applyCalculatedTargetAmount,
    calculateLoanPayoffTargetAmount,
    isAutoTargetAmount,
    shouldOfferCalculatedAmount,
    targetAmountAfterLoanSelectionChange,
    type LoanTargetAmountTracking,
} from "../services/loanPayoffTargetAmount";

import type {
    CreateFinancialGoalRequest,
    FinancialGoal,
    FinancialGoalMode,
    UpdateFinancialGoalRequest,
} from "../types";

import { useCurrencies } from "@/modules/currencies/hooks/useCurrencies";
import { useAccounts } from "@/modules/accounts/hooks";
import { useCategories } from "@/modules/categories/hooks";
import { useLoans } from "@/modules/loans/hooks";
import { useInvestments } from "@/modules/investments/hooks";
import { useDisplaySettings } from "@/core/formatting/useDisplaySettings";
import { useMoneyFormatter } from "@/core/formatting";
import type { Currency } from "@/modules/currencies/types";

// Resolves the application's configured default currency (Settings >
// General -> `defaultCurrency`, a currency code) to this currency list's
// matching id - the same convention already used by
// FinancialPlanForm/AccountForm/BusinessEntityForm/LoanForm/InvestmentForm.
// `currencies[0]` is arbitrary list order (alphabetical/insertion), not a
// default, and must never be used for this.
export function resolveDefaultCurrencyId(
    currencies: readonly Pick<Currency, "id" | "code">[],
    defaultCurrency: string
): string {
    return (
        currencies.find(
            (currency) => currency.code === defaultCurrency
        )?.id ?? ""
    );
}

// Goal Mode selector cards (presentation only). Values are the existing
// FinancialGoalMode identifiers; order matches the original button row.
export const GOAL_MODE_OPTIONS: ReadonlyArray<{
    value: FinancialGoalMode;
    label: string;
    description: string;
    icon: LucideIcon;
}> = [
    {
        value: "MANUAL",
        label: "Manual Entry",
        description: "Update your progress yourself.",
        icon: PencilLine,
    },
    {
        value: "ACCOUNT_LINKED",
        label: "Account-linked",
        description: "Track balances from selected accounts.",
        icon: Landmark,
    },
    {
        value: "DEBT_PAYOFF_LINKED",
        label: "Debt Payoff",
        description: "Track reduction of outstanding debt.",
        icon: CreditCard,
    },
    {
        value: "CATEGORY_CONTRIBUTION_LINKED",
        label: "Category-linked",
        description: "Track transactions in selected categories.",
        icon: Tags,
    },
    {
        value: "LOAN_PAYOFF_LINKED",
        label: "Loan Payoff",
        description: "Track outstanding loan principal.",
        icon: HandCoins,
    },
    {
        value: "INVESTMENT_LINKED",
        label: "Investment-linked",
        description: "Track the value of investments.",
        icon: TrendingUp,
    },
];

interface FinancialGoalFormProps {
    initialGoal?: FinancialGoal | null;
    onSubmit: (
        values:
            | CreateFinancialGoalRequest
            | UpdateFinancialGoalRequest
    ) => Promise<void>;
    onCancel: () => void;
    submitting?: boolean;
}

export function FinancialGoalForm({
    initialGoal,
    onSubmit,
    onCancel,
    submitting = false,
}: FinancialGoalFormProps) {
    const isEdit = Boolean(initialGoal);

    const {
        currencies,
        loading: currenciesLoading,
    } = useCurrencies();

    const { defaultCurrency } = useDisplaySettings();

    const fallbackCurrencyId = useMemo(
        () =>
            resolveDefaultCurrencyId(
                currencies,
                defaultCurrency
            ),
        [currencies, defaultCurrency]
    );

    const { accounts, loading: accountsLoading } =
        useAccounts();

    const {
        categories,
        loading: categoriesLoading,
    } = useCategories();

    const { loans, loading: loansLoading } =
        useLoans();

    const {
        investments,
        loading: investmentsLoading,
    } = useInvestments();

    const defaultValues = useMemo<FinancialGoalFormValues>(
        () => ({
            name: initialGoal?.name ?? "",
            goalCategory:
                initialGoal?.goalCategory ??
                FINANCIAL_GOAL_CATEGORIES[0]?.value ??
                "",
            goalSubcategory:
                initialGoal?.goalSubcategory ??
                FINANCIAL_GOAL_CATEGORIES[0]?.subcategories[0]?.value ??
                "",
            goalMode:
                initialGoal?.goalMode ?? "MANUAL",
            targetAmount: initialGoal?.targetAmount ?? 0,
            currentAmount: initialGoal?.currentAmount ?? 0,
            currencyId:
                initialGoal?.currencyId ??
                fallbackCurrencyId,
            targetDate: initialGoal?.targetDate ?? "",
            priority: initialGoal?.priority ?? 0,
            status: initialGoal?.status ?? "ACTIVE",
            notes: initialGoal?.notes ?? "",
            accountIds: [],
            categoryIds: [],
            loanIds: [],
            investmentIds: [],
        }),
        [initialGoal, fallbackCurrencyId]
    );

    const {
        register,
        handleSubmit,
        watch,
        setValue,
        getValues,
        reset,
        formState: { errors, submitCount },
    } = useForm<FinancialGoalFormValues>({
        // Edit never loads or changes a goal's links (they are managed by
        // the Manage ... dialogs), so it validates without the Add form's
        // "select at least one linked item" rules.
        resolver: zodResolver(
            isEdit
                ? financialGoalEditSchema
                : financialGoalSchema
        ),
        defaultValues,
    });

    const selectedCategory = watch("goalCategory");
    const selectedSubcategory = watch("goalSubcategory");
    const goalMode = watch("goalMode");
    const selectedCurrencyId = watch("currencyId");
    const selectedAccountIds =
        watch("accountIds") ?? [];
    const selectedCategoryIds =
        watch("categoryIds") ?? [];
    const selectedLoanIds =
        watch("loanIds") ?? [];
    const selectedInvestmentIds =
        watch("investmentIds") ?? [];

    const isCategoryMode =
        goalMode === "CATEGORY_CONTRIBUTION_LINKED";
    const isLoanMode =
        goalMode === "LOAN_PAYOFF_LINKED";
    const isInvestmentMode =
        goalMode === "INVESTMENT_LINKED";

    const selectedCategoryDefinition =
        FINANCIAL_GOAL_CATEGORIES.find(
            (category) => category.value === selectedCategory
        );

    const subcategories =
        selectedCategoryDefinition?.subcategories ?? [];

    const linkedRole = roleForGoalMode(goalMode);

    // "Current Amount" help - follows the selected Goal Mode and (for a
    // Manual goal) Category; see constants/goalCurrentAmountHelp.ts.
    const currentAmountHelp = currentAmountHelpText(
        goalMode,
        selectedCategory
    );

    const eligibleAccounts = useMemo(
        () =>
            linkedRole
                ? accounts.filter(
                      (account) =>
                          isGoalEligibleAccountType(
                              account.type,
                              linkedRole
                          ) &&
                          account.isActive &&
                          account.currencyId ===
                              selectedCurrencyId
                  )
                : [],
        [accounts, selectedCurrencyId, linkedRole]
    );

    const eligibleIncomeCategories = useMemo(
        () =>
            isCategoryMode
                ? categories.filter(
                      (category) =>
                          isGoalEligibleCategoryType(
                              category.categoryType
                          ) && category.isActive
                  )
                : [],
        [categories, isCategoryMode]
    );

    const eligibleLoans = useMemo(
        () =>
            isLoanMode
                ? loans.filter(
                      (loan) =>
                          isGoalEligibleLoanStatus(
                              loan.status
                          ) &&
                          loan.currencyId ===
                              selectedCurrencyId
                  )
                : [],
        [loans, isLoanMode, selectedCurrencyId]
    );

    // Loan Payoff only: Target Date follows the selected loans' latest
    // maturity date (see services/loanPayoffTargetDate.ts) until the
    // user edits the field themselves.
    const [targetDateTracking, setTargetDateTracking] =
        useState<LoanTargetDateTracking>(
            INITIAL_LOAN_TARGET_DATE_TRACKING
        );
    const targetDateValue = watch("targetDate") ?? "";
    const loanSelectionKey = selectedLoanIds.join("|");
    const previousLoanSelectionKey = useRef(loanSelectionKey);

    const loanPayoffDate = useMemo(
        () =>
            isLoanMode
                ? calculateLoanPayoffTargetDate(
                      selectedLoanIds,
                      loans
                  )
                : ({ status: "NONE" } as const),
        // eslint-disable-next-line react-hooks/exhaustive-deps
        [isLoanMode, loanSelectionKey, loans]
    );

    // Loan Payoff only: Target Amount follows the selected loans' total
    // original principal (services/loanPayoffTargetAmount.ts), with its
    // own override state - editing the date never freezes the amount,
    // and vice versa.
    const [targetAmountTracking, setTargetAmountTracking] =
        useState<LoanTargetAmountTracking>(
            INITIAL_LOAN_TARGET_AMOUNT_TRACKING
        );
    const targetAmountValue = Number(watch("targetAmount"));
    const formatMoney = useMoneyFormatter();
    const selectedCurrencyCode =
        currencies.find(
            (currency) => currency.id === selectedCurrencyId
        )?.code ?? defaultCurrency;

    const loanPayoffAmount = useMemo(
        () =>
            isLoanMode
                ? calculateLoanPayoffTargetAmount(
                      selectedLoanIds,
                      loans
                  )
                : ({ status: "NONE" } as const),
        // eslint-disable-next-line react-hooks/exhaustive-deps
        [isLoanMode, loanSelectionKey, loans]
    );

    const eligibleInvestments = useMemo(
        () =>
            isInvestmentMode
                ? investments.filter(
                      (investment) =>
                          isGoalEligibleInvestmentStatus(
                              investment.status
                          ) &&
                          investment.currencyId ===
                              selectedCurrencyId
                  )
                : [],
        [
            investments,
            isInvestmentMode,
            selectedCurrencyId,
        ]
    );

    useEffect(() => {
        const exists = subcategories.some(
            (subcategory) =>
                subcategory.value === selectedSubcategory
        );

        if (!exists) {
            setValue(
                "goalSubcategory",
                subcategories[0]?.value ?? "",
                {
                    shouldValidate: true,
                }
            );
        }
    }, [
        selectedCategory,
        selectedSubcategory,
        subcategories,
        setValue,
    ]);

    // Drop any selected account that's no longer eligible (currency
    // changed, or the account list refreshed).
    useEffect(() => {
        const eligibleIds = new Set(
            eligibleAccounts.map(
                (account) => account.id
            )
        );

        const filtered = selectedAccountIds.filter(
            (id) => eligibleIds.has(id)
        );

        if (
            filtered.length !==
            selectedAccountIds.length
        ) {
            setValue("accountIds", filtered, {
                shouldValidate: true,
            });
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [eligibleAccounts]);

    // Drop any selected category that's no longer eligible (deactivated,
    // or the category list refreshed).
    useEffect(() => {
        const eligibleIds = new Set(
            eligibleIncomeCategories.map(
                (category) => category.id
            )
        );

        const filtered = selectedCategoryIds.filter(
            (id) => eligibleIds.has(id)
        );

        if (
            filtered.length !==
            selectedCategoryIds.length
        ) {
            setValue("categoryIds", filtered, {
                shouldValidate: true,
            });
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [eligibleIncomeCategories]);

    // Drop any selected loan that's no longer eligible (currency
    // changed, status changed, or the loan list refreshed).
    useEffect(() => {
        const eligibleIds = new Set(
            eligibleLoans.map((loan) => loan.id)
        );

        const filtered = selectedLoanIds.filter((id) =>
            eligibleIds.has(id)
        );

        if (
            filtered.length !== selectedLoanIds.length
        ) {
            setValue("loanIds", filtered, {
                shouldValidate: true,
            });
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [eligibleLoans]);

    // Drop any selected investment that's no longer eligible (currency
    // changed, status changed, or the investment list refreshed).
    useEffect(() => {
        const eligibleIds = new Set(
            eligibleInvestments.map(
                (investment) => investment.id
            )
        );

        const filtered = selectedInvestmentIds.filter(
            (id) => eligibleIds.has(id)
        );

        if (
            filtered.length !==
            selectedInvestmentIds.length
        ) {
            setValue("investmentIds", filtered, {
                shouldValidate: true,
            });
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [eligibleInvestments]);

    // Recalculate only when the loan selection actually changes - never
    // on opening the form, so an Edit form keeps its saved Target Date.
    useEffect(() => {
        if (
            previousLoanSelectionKey.current ===
            loanSelectionKey
        ) {
            return;
        }
        previousLoanSelectionKey.current = loanSelectionKey;

        const next = targetDateAfterLoanSelectionChange(
            getValues("targetDate") ?? "",
            targetDateTracking,
            calculateLoanPayoffTargetDate(
                selectedLoanIds,
                loans
            )
        );

        if (next.value !== (getValues("targetDate") ?? "")) {
            setValue("targetDate", next.value, {
                shouldValidate: true,
                shouldDirty: true,
            });
        }
        setTargetDateTracking(next.tracking);

        const currentAmount = Number(
            getValues("targetAmount")
        );
        const nextAmount = targetAmountAfterLoanSelectionChange(
            currentAmount,
            targetAmountTracking,
            calculateLoanPayoffTargetAmount(
                selectedLoanIds,
                loans
            )
        );

        if (!Object.is(nextAmount.value, currentAmount)) {
            setValue("targetAmount", nextAmount.value, {
                // Resetting to the empty 0 is not an error until submit.
                shouldValidate:
                    nextAmount.tracking.lastAuto !== null,
                shouldDirty: true,
            });
        }
        setTargetAmountTracking(nextAmount.tracking);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [loanSelectionKey]);

    useEffect(() => {
        reset(defaultValues);
        previousLoanSelectionKey.current = (
            defaultValues.loanIds ?? []
        ).join("|");
        setTargetDateTracking(
            INITIAL_LOAN_TARGET_DATE_TRACKING
        );
        setTargetAmountTracking(
            INITIAL_LOAN_TARGET_AMOUNT_TRACKING
        );
    }, [defaultValues, reset]);

    function handleUseCalculatedAmount() {
        if (loanPayoffAmount.status !== "OK") {
            return;
        }
        const next = applyCalculatedTargetAmount(
            loanPayoffAmount.amount
        );
        setValue("targetAmount", next.value, {
            shouldValidate: true,
            shouldDirty: true,
        });
        setTargetAmountTracking(next.tracking);
    }

    function handleUseCalculatedDate() {
        if (loanPayoffDate.status !== "OK") {
            return;
        }
        const next = applyCalculatedTargetDate(
            loanPayoffDate.date
        );
        setValue("targetDate", next.value, {
            shouldValidate: true,
            shouldDirty: true,
        });
        setTargetDateTracking(next.tracking);
    }

    function toggleAccount(accountId: string) {
        const next = selectedAccountIds.includes(
            accountId
        )
            ? selectedAccountIds.filter(
                  (id) => id !== accountId
              )
            : [...selectedAccountIds, accountId];

        setValue("accountIds", next, {
            shouldValidate: true,
        });
    }

    function toggleCategory(categoryId: string) {
        const next = selectedCategoryIds.includes(
            categoryId
        )
            ? selectedCategoryIds.filter(
                  (id) => id !== categoryId
              )
            : [...selectedCategoryIds, categoryId];

        setValue("categoryIds", next, {
            shouldValidate: true,
        });
    }

    function toggleLoan(loanId: string) {
        const next = selectedLoanIds.includes(loanId)
            ? selectedLoanIds.filter(
                  (id) => id !== loanId
              )
            : [...selectedLoanIds, loanId];

        setValue("loanIds", next, {
            shouldValidate: true,
        });
    }

    function toggleInvestment(investmentId: string) {
        const next = selectedInvestmentIds.includes(
            investmentId
        )
            ? selectedInvestmentIds.filter(
                  (id) => id !== investmentId
              )
            : [
                  ...selectedInvestmentIds,
                  investmentId,
              ];

        setValue("investmentIds", next, {
            shouldValidate: true,
        });
    }

    // Every validation message, shown beside the buttons after a failed
    // submit, so a save is never blocked without a visible reason.
    const invalidMessages = Object.values(errors)
        .map((error) => error?.message)
        .filter(
            (message): message is string =>
                typeof message === "string" &&
                message.length > 0
        );

    const submit = async (
        values: FinancialGoalFormValues
    ) => {
        const isAccountLinked =
            roleForGoalMode(values.goalMode) !== null;
        const isCategoryLinked =
            values.goalMode ===
            "CATEGORY_CONTRIBUTION_LINKED";
        const isLoanLinked =
            values.goalMode === "LOAN_PAYOFF_LINKED";
        const isInvestmentLinked =
            values.goalMode === "INVESTMENT_LINKED";

        if (initialGoal) {
            // Only the goal's own fields: the link selections are never
            // part of an update, so existing links are left exactly as
            // they are.
            await onSubmit({
                id: initialGoal.id,
                name: values.name,
                goalType: values.goalSubcategory,
                goalCategory: values.goalCategory,
                goalSubcategory: values.goalSubcategory,
                targetAmount: values.targetAmount,
                currentAmount: values.currentAmount,
                currencyId: values.currencyId,
                targetDate: values.targetDate || null,
                priority: values.priority,
                status: values.status,
                notes: values.notes?.trim() || undefined,
            });
            return;
        }

        await onSubmit({
            ...values,
            goalType: values.goalSubcategory,
            targetDate: values.targetDate || null,
            notes: values.notes?.trim() || undefined,
            accountIds: isAccountLinked
                ? values.accountIds
                : undefined,
            categoryIds: isCategoryLinked
                ? values.categoryIds
                : undefined,
            loanIds: isLoanLinked
                ? values.loanIds
                : undefined,
            investmentIds: isInvestmentLinked
                ? values.investmentIds
                : undefined,
        });
    };

    return (
        <form
            onSubmit={handleSubmit(submit)}
            className="space-y-6"
        >
            <div className="grid grid-cols-1 gap-5 md:grid-cols-2">

                <div className="md:col-span-2">
                    <label className="mb-2 block text-sm font-semibold text-slate-700">
                        Goal Name
                    </label>

                    <input
                        {...register("name")}
                        placeholder="e.g. Emergency Fund"
                        className="h-11 w-full rounded-xl border border-slate-200 px-4 text-sm outline-none transition focus:border-blue-500 focus:ring-2 focus:ring-blue-100"
                    />

                    {errors.name && (
                        <p className="mt-1 text-xs text-red-500">
                            {errors.name.message}
                        </p>
                    )}
                </div>

                <div className="md:col-span-2">
                    <label className="mb-2 block text-sm font-semibold text-slate-700">
                        Goal Mode
                    </label>

                    <div
                        role="radiogroup"
                        aria-label="Goal Mode"
                        className="grid grid-cols-1 gap-3 sm:grid-cols-2"
                    >
                        {GOAL_MODE_OPTIONS.map((option) => {
                            const selected =
                                goalMode === option.value;
                            const Icon = option.icon;

                            return (
                                <label
                                    key={option.value}
                                    className={`group relative flex h-full items-start gap-3 rounded-xl border p-3.5 transition-colors duration-150 has-[input:focus-visible]:ring-2 has-[input:focus-visible]:ring-blue-200 has-[input:focus-visible]:ring-offset-1 ${
                                        selected
                                            ? "border-blue-500 bg-blue-50/70"
                                            : "border-slate-200 bg-white"
                                    } ${
                                        isEdit
                                            ? `cursor-not-allowed ${selected ? "" : "opacity-50"}`
                                            : selected
                                              ? "cursor-pointer"
                                              : "cursor-pointer hover:border-slate-300 hover:bg-slate-50"
                                    }`}
                                >
                                    <input
                                        type="radio"
                                        value={option.value}
                                        disabled={isEdit}
                                        {...register("goalMode")}
                                        className="sr-only"
                                    />

                                    <span
                                        aria-hidden="true"
                                        className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-lg transition-colors duration-150 ${
                                            selected
                                                ? "bg-blue-100 text-blue-600"
                                                : "bg-slate-100 text-slate-500"
                                        }`}
                                    >
                                        <Icon className="h-[18px] w-[18px]" />
                                    </span>

                                    <span className="min-w-0 flex-1 pr-6">
                                        <span
                                            className={`block text-sm font-semibold ${
                                                selected
                                                    ? "text-blue-700"
                                                    : "text-slate-800"
                                            }`}
                                        >
                                            {option.label}
                                        </span>
                                        <span className="mt-0.5 block text-xs leading-snug text-slate-500">
                                            {option.description}
                                        </span>
                                    </span>

                                    <span
                                        aria-hidden="true"
                                        className={`absolute right-3 top-3 flex h-5 w-5 items-center justify-center rounded-full border transition-colors duration-150 ${
                                            selected
                                                ? "border-blue-500 bg-blue-500 text-white"
                                                : "border-slate-300 bg-white text-transparent"
                                        }`}
                                    >
                                        <Check
                                            className="h-3 w-3"
                                            strokeWidth={3}
                                        />
                                    </span>
                                </label>
                            );
                        })}
                    </div>

                    <p className="mt-1.5 text-xs text-slate-400">
                        {isEdit
                            ? "Goal mode can't be changed after creation."
                            : goalMode ===
                                "ACCOUNT_LINKED"
                              ? "Current amount and progress will be calculated automatically from the accounts you select below."
                              : goalMode ===
                                  "DEBT_PAYOFF_LINKED"
                                ? "Outstanding debt and payoff progress will be calculated automatically from the accounts you select below."
                                : goalMode ===
                                    "CATEGORY_CONTRIBUTION_LINKED"
                                  ? "Current amount will be calculated automatically from income transactions in the categories you select below."
                                  : goalMode ===
                                      "LOAN_PAYOFF_LINKED"
                                    ? "Outstanding debt and payoff progress will be calculated automatically from the loans you select below."
                                    : goalMode ===
                                        "INVESTMENT_LINKED"
                                      ? "Current amount will be calculated automatically from the current value of the investments you select below."
                                      : "You'll update the current amount yourself as things change."}
                    </p>
                </div>

                <div>
                    <label className="mb-2 block text-sm font-semibold text-slate-700">
                        Category
                    </label>

                    <select
                        {...register("goalCategory")}
                        className="h-11 w-full rounded-xl border border-slate-200 bg-white px-4 text-sm outline-none focus:border-blue-500 focus:ring-2 focus:ring-blue-100"
                    >
                        {FINANCIAL_GOAL_CATEGORIES.map(
                            (category) => (
                                <option
                                    key={category.value}
                                    value={category.value}
                                >
                                    {category.label}
                                </option>
                            )
                        )}
                    </select>

                    {errors.goalCategory && (
                        <p className="mt-1 text-xs text-red-500">
                            {errors.goalCategory.message}
                        </p>
                    )}
                </div>

                <div>
                    <label className="mb-2 block text-sm font-semibold text-slate-700">
                        Subcategory
                    </label>

                    <select
                        {...register("goalSubcategory")}
                        className="h-11 w-full rounded-xl border border-slate-200 bg-white px-4 text-sm outline-none focus:border-blue-500 focus:ring-2 focus:ring-blue-100"
                    >
                        {subcategories.map(
                            (subcategory) => (
                                <option
                                    key={subcategory.value}
                                    value={subcategory.value}
                                >
                                    {subcategory.label}
                                </option>
                            )
                        )}
                    </select>

                    {errors.goalSubcategory && (
                        <p className="mt-1 text-xs text-red-500">
                            {errors.goalSubcategory.message}
                        </p>
                    )}
                </div>

                <div>
                    <label className="mb-2 block text-sm font-semibold text-slate-700">
                        Currency
                    </label>

                    <select
                        {...register("currencyId")}
                        disabled={currenciesLoading}
                        className="h-11 w-full rounded-xl border border-slate-200 bg-white px-4 text-sm outline-none focus:border-blue-500 focus:ring-2 focus:ring-blue-100 disabled:bg-slate-50"
                    >
                        <option value="">
                            Select currency
                        </option>

                        {currencies.map((currency) => (
                            <option
                                key={currency.id}
                                value={currency.id}
                            >
                                {currency.code} - {currency.name}
                            </option>
                        ))}
                    </select>

                    {errors.currencyId && (
                        <p className="mt-1 text-xs text-red-500">
                            {errors.currencyId.message}
                        </p>
                    )}
                </div>

                <div>
                    <label className="mb-2 block text-sm font-semibold text-slate-700">
                        Target Amount
                    </label>

                    <input
                        type="number"
                        min="0"
                        step="0.01"
                        {...register("targetAmount", {
                            valueAsNumber: true,
                            // Any user edit (incl. clearing) makes the
                            // amount manual; the date keeps its own state.
                            onChange: () =>
                                setTargetAmountTracking({
                                    manual: true,
                                    lastAuto: null,
                                }),
                        })}
                        className="h-11 w-full rounded-xl border border-slate-200 px-4 text-sm outline-none focus:border-blue-500 focus:ring-2 focus:ring-blue-100"
                    />

                    {errors.targetAmount && (
                        <p className="mt-1 text-xs text-red-500">
                            {errors.targetAmount.message}
                        </p>
                    )}

                    {isLoanMode &&
                        loanPayoffAmount.status ===
                            "UNRELIABLE" && (
                            <p
                                role="status"
                                className="mt-1.5 text-xs text-amber-700"
                            >
                                Target amount cannot be calculated
                                because one or more selected loans
                                do not have a reliable principal
                                amount:{" "}
                                {loanPayoffAmount.loans
                                    .map(
                                        (loan) =>
                                            `${loan.name} (${LOAN_PRINCIPAL_PROBLEM_TEXT[loan.problem]})`
                                    )
                                    .join(", ")}
                                .
                            </p>
                        )}

                    {isLoanMode &&
                        loanPayoffAmount.status === "OK" &&
                        shouldOfferCalculatedAmount(
                            targetAmountValue,
                            targetAmountTracking,
                            loanPayoffAmount
                        ) && (
                            <p className="mt-1.5 text-xs text-slate-500">
                                Calculated loan principal:{" "}
                                {formatMoney(
                                    loanPayoffAmount.amount,
                                    selectedCurrencyCode
                                )}
                                {" \u00b7 "}
                                <button
                                    type="button"
                                    onClick={
                                        handleUseCalculatedAmount
                                    }
                                    className="font-medium text-blue-600 hover:text-blue-700 hover:underline focus-visible:rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-200"
                                >
                                    Use calculated amount
                                </button>
                            </p>
                        )}

                    {isLoanMode &&
                        loanPayoffAmount.status === "OK" &&
                        isAutoTargetAmount(
                            targetAmountValue,
                            targetAmountTracking,
                            loanPayoffAmount
                        ) && (
                            <p className="mt-1.5 text-xs text-slate-400">
                                Original principal of the selected
                                loans (
                                {formatMoney(
                                    loanPayoffAmount.amount,
                                    selectedCurrencyCode
                                )}
                                ).
                            </p>
                        )}
                </div>

                {linkedRole ||
                isCategoryMode ||
                isLoanMode ||
                isInvestmentMode ? (
                    <div>
                        <div className="mb-2 flex items-center gap-1">
                            <label className="block text-sm font-semibold text-slate-700">
                                Current Amount
                            </label>

                            <CurrentAmountHelp
                                text={currentAmountHelp}
                            />
                        </div>

                        <div className="flex h-11 w-full items-center gap-2 rounded-xl border border-dashed border-slate-200 bg-slate-50 px-4 text-sm text-slate-400">
                            {isCategoryMode
                                ? "Auto-calculated from linked categories"
                                : isLoanMode
                                  ? "Auto-calculated from linked loans"
                                  : isInvestmentMode
                                    ? "Auto-calculated from linked investments"
                                    : "Auto-calculated from linked accounts"}
                        </div>
                    </div>
                ) : (
                    <div>
                        <div className="mb-2 flex items-center gap-1">
                            <label className="block text-sm font-semibold text-slate-700">
                                Current Amount
                            </label>

                            <CurrentAmountHelp
                                text={currentAmountHelp}
                            />
                        </div>

                        <input
                            type="number"
                            min="0"
                            step="0.01"
                            {...register("currentAmount", {
                                valueAsNumber: true,
                            })}
                            className="h-11 w-full rounded-xl border border-slate-200 px-4 text-sm outline-none focus:border-blue-500 focus:ring-2 focus:ring-blue-100"
                        />

                        {errors.currentAmount && (
                            <p className="mt-1 text-xs text-red-500">
                                {errors.currentAmount.message}
                            </p>
                        )}
                    </div>
                )}

                <div>
                    <label className="mb-2 block text-sm font-semibold text-slate-700">
                        Target Date
                    </label>

                    <input
                        type="date"
                        {...register("targetDate", {
                            // Any user edit (typing, picking or clearing)
                            // makes the date manual: loan selection
                            // changes then leave it alone.
                            onChange: () =>
                                setTargetDateTracking({
                                    manual: true,
                                    lastAuto: null,
                                }),
                        })}
                        className="h-11 w-full rounded-xl border border-slate-200 px-4 text-sm outline-none focus:border-blue-500 focus:ring-2 focus:ring-blue-100"
                    />

                    {errors.targetDate && (
                        <p className="mt-1 text-xs text-red-500">
                            {errors.targetDate.message}
                        </p>
                    )}

                    {isLoanMode &&
                        loanPayoffDate.status === "MISSING" && (
                            <p
                                role="status"
                                className="mt-1.5 text-xs text-amber-700"
                            >
                                Target date cannot be calculated
                                because one or more selected loans
                                do not have a maturity date
                                {loanPayoffDate.loanNames.length > 0
                                    ? ` (${loanPayoffDate.loanNames.join(", ")})`
                                    : ""}
                                .
                            </p>
                        )}

                    {isLoanMode &&
                        shouldOfferCalculatedDate(
                            targetDateValue,
                            targetDateTracking,
                            loanPayoffDate
                        ) &&
                        loanPayoffDate.status === "OK" && (
                            <p className="mt-1.5 text-xs text-slate-500">
                                Calculated loan payoff date:{" "}
                                {formatLoanPayoffDate(
                                    loanPayoffDate.date
                                )}
                                {" \u00b7 "}
                                <button
                                    type="button"
                                    onClick={
                                        handleUseCalculatedDate
                                    }
                                    className="font-medium text-blue-600 hover:text-blue-700 hover:underline focus-visible:rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-200"
                                >
                                    Use calculated date
                                </button>
                            </p>
                        )}

                    {isLoanMode &&
                        loanPayoffDate.status === "OK" &&
                        !targetDateTracking.manual &&
                        targetDateValue ===
                            loanPayoffDate.date && (
                            <p className="mt-1.5 text-xs text-slate-400">
                                Latest maturity date of the
                                selected loans (
                                {formatLoanPayoffDate(
                                    loanPayoffDate.date
                                )}
                                ).
                            </p>
                        )}
                </div>

                <div>
                    <label className="mb-2 block text-sm font-semibold text-slate-700">
                        Priority
                    </label>

                    <input
                        type="number"
                        min="0"
                        max="10"
                        step="1"
                        {...register("priority", {
                            valueAsNumber: true,
                        })}
                        className="h-11 w-full rounded-xl border border-slate-200 px-4 text-sm outline-none focus:border-blue-500 focus:ring-2 focus:ring-blue-100"
                    />

                    {errors.priority && (
                        <p className="mt-1 text-xs text-red-500">
                            {errors.priority.message}
                        </p>
                    )}
                </div>

                <div>
                    <label className="mb-2 block text-sm font-semibold text-slate-700">
                        Status
                    </label>

                    <select
                        {...register("status")}
                        className="h-11 w-full rounded-xl border border-slate-200 bg-white px-4 text-sm outline-none focus:border-blue-500 focus:ring-2 focus:ring-blue-100"
                    >
                        <option value="ACTIVE">
                            Active
                        </option>
                        <option value="COMPLETED">
                            Completed
                        </option>
                        <option value="PAUSED">
                            Paused
                        </option>
                        <option value="CANCELLED">
                            Cancelled
                        </option>
                    </select>
                </div>

                {linkedRole &&
                    !isEdit && (
                        <div className="md:col-span-2">
                            <label className="mb-2 block text-sm font-semibold text-slate-700">
                                Linked Accounts
                            </label>

                            {accountsLoading ? (
                                <p className="text-sm text-slate-400">
                                    Loading accounts...
                                </p>
                            ) : eligibleAccounts.length ===
                              0 ? (
                                <p className="text-sm text-slate-400">
                                    {linkedRole ===
                                    "LIABILITY"
                                        ? "No eligible credit card accounts in this currency."
                                        : "No eligible asset accounts in this currency. Only active cash, savings, current or wallet accounts can be linked."}
                                </p>
                            ) : (
                                <div className="grid grid-cols-1 gap-2 rounded-xl border border-slate-200 p-3 sm:grid-cols-2">
                                    {eligibleAccounts.map(
                                        (account) => (
                                            <label
                                                key={
                                                    account.id
                                                }
                                                className="flex items-center gap-2 rounded-lg px-2 py-1.5 text-sm text-slate-700 hover:bg-slate-50"
                                            >
                                                <input
                                                    type="checkbox"
                                                    checked={selectedAccountIds.includes(
                                                        account.id
                                                    )}
                                                    onChange={() =>
                                                        toggleAccount(
                                                            account.id
                                                        )
                                                    }
                                                    className="h-4 w-4 rounded border-slate-300"
                                                />
                                                {
                                                    account.name
                                                }
                                                <span className="text-xs text-slate-400">
                                                    (
                                                    {
                                                        account.type
                                                    }
                                                    )
                                                </span>
                                            </label>
                                        )
                                    )}
                                </div>
                            )}

                            {errors.accountIds && (
                                <p className="mt-1 text-xs text-red-500">
                                    {
                                        errors.accountIds
                                            .message
                                    }
                                </p>
                            )}
                        </div>
                    )}

                {linkedRole &&
                    isEdit && (
                        <div className="md:col-span-2">
                            <p className="rounded-xl border border-dashed border-slate-200 bg-slate-50 px-4 py-3 text-xs text-slate-500">
                                Linked accounts are
                                managed separately - use
                                "Manage Accounts" from the
                                goals table.
                            </p>
                        </div>
                    )}

                {isCategoryMode &&
                    !isEdit && (
                        <div className="md:col-span-2">
                            <label className="mb-2 block text-sm font-semibold text-slate-700">
                                Linked Categories
                            </label>

                            {categoriesLoading ? (
                                <p className="text-sm text-slate-400">
                                    Loading categories...
                                </p>
                            ) : eligibleIncomeCategories.length ===
                              0 ? (
                                <p className="text-sm text-slate-400">
                                    No active income
                                    categories available.
                                </p>
                            ) : (
                                <div className="grid grid-cols-1 gap-2 rounded-xl border border-slate-200 p-3 sm:grid-cols-2">
                                    {eligibleIncomeCategories.map(
                                        (category) => (
                                            <label
                                                key={
                                                    category.id
                                                }
                                                className="flex items-center gap-2 rounded-lg px-2 py-1.5 text-sm text-slate-700 hover:bg-slate-50"
                                            >
                                                <input
                                                    type="checkbox"
                                                    checked={selectedCategoryIds.includes(
                                                        category.id
                                                    )}
                                                    onChange={() =>
                                                        toggleCategory(
                                                            category.id
                                                        )
                                                    }
                                                    className="h-4 w-4 rounded border-slate-300"
                                                />
                                                {
                                                    category.name
                                                }
                                            </label>
                                        )
                                    )}
                                </div>
                            )}

                            {errors.categoryIds && (
                                <p className="mt-1 text-xs text-red-500">
                                    {
                                        errors.categoryIds
                                            .message
                                    }
                                </p>
                            )}
                        </div>
                    )}

                {isCategoryMode &&
                    isEdit && (
                        <div className="md:col-span-2">
                            <p className="rounded-xl border border-dashed border-slate-200 bg-slate-50 px-4 py-3 text-xs text-slate-500">
                                Linked categories are
                                managed separately - use
                                "Manage Categories" from
                                the goals table.
                            </p>
                        </div>
                    )}

                {isLoanMode &&
                    !isEdit && (
                        <div className="md:col-span-2">
                            <label className="mb-2 block text-sm font-semibold text-slate-700">
                                Linked Loans
                            </label>

                            {loansLoading ? (
                                <p className="text-sm text-slate-400">
                                    Loading loans...
                                </p>
                            ) : eligibleLoans.length ===
                              0 ? (
                                <p className="text-sm text-slate-400">
                                    No eligible active
                                    loans in this
                                    currency.
                                </p>
                            ) : (
                                <div className="grid grid-cols-1 gap-2 rounded-xl border border-slate-200 p-3 sm:grid-cols-2">
                                    {eligibleLoans.map(
                                        (loan) => (
                                            <label
                                                key={
                                                    loan.id
                                                }
                                                className="flex items-center gap-2 rounded-lg px-2 py-1.5 text-sm text-slate-700 hover:bg-slate-50"
                                            >
                                                <input
                                                    type="checkbox"
                                                    checked={selectedLoanIds.includes(
                                                        loan.id
                                                    )}
                                                    onChange={() =>
                                                        toggleLoan(
                                                            loan.id
                                                        )
                                                    }
                                                    className="h-4 w-4 rounded border-slate-300"
                                                />
                                                {
                                                    loan.name
                                                }
                                            </label>
                                        )
                                    )}
                                </div>
                            )}

                            {errors.loanIds && (
                                <p className="mt-1 text-xs text-red-500">
                                    {
                                        errors.loanIds
                                            .message
                                    }
                                </p>
                            )}
                        </div>
                    )}

                {isLoanMode &&
                    isEdit && (
                        <div className="md:col-span-2">
                            <p className="rounded-xl border border-dashed border-slate-200 bg-slate-50 px-4 py-3 text-xs text-slate-500">
                                Linked loans are managed
                                separately - use "Manage
                                Loans" from the goals
                                table.
                            </p>
                        </div>
                    )}

                {isInvestmentMode &&
                    !isEdit && (
                        <div className="md:col-span-2">
                            <label className="mb-2 block text-sm font-semibold text-slate-700">
                                Linked Investments
                            </label>

                            {investmentsLoading ? (
                                <p className="text-sm text-slate-400">
                                    Loading
                                    investments...
                                </p>
                            ) : eligibleInvestments.length ===
                              0 ? (
                                <p className="text-sm text-slate-400">
                                    No eligible active
                                    investments in this
                                    currency.
                                </p>
                            ) : (
                                <div className="grid grid-cols-1 gap-2 rounded-xl border border-slate-200 p-3 sm:grid-cols-2">
                                    {eligibleInvestments.map(
                                        (investment) => (
                                            <label
                                                key={
                                                    investment.id
                                                }
                                                className="flex items-center gap-2 rounded-lg px-2 py-1.5 text-sm text-slate-700 hover:bg-slate-50"
                                            >
                                                <input
                                                    type="checkbox"
                                                    checked={selectedInvestmentIds.includes(
                                                        investment.id
                                                    )}
                                                    onChange={() =>
                                                        toggleInvestment(
                                                            investment.id
                                                        )
                                                    }
                                                    className="h-4 w-4 rounded border-slate-300"
                                                />
                                                {
                                                    investment.name
                                                }
                                            </label>
                                        )
                                    )}
                                </div>
                            )}

                            {errors.investmentIds && (
                                <p className="mt-1 text-xs text-red-500">
                                    {
                                        errors
                                            .investmentIds
                                            .message
                                    }
                                </p>
                            )}
                        </div>
                    )}

                {isInvestmentMode &&
                    isEdit && (
                        <div className="md:col-span-2">
                            <p className="rounded-xl border border-dashed border-slate-200 bg-slate-50 px-4 py-3 text-xs text-slate-500">
                                Linked investments are
                                managed separately - use
                                "Manage Investments" from
                                the goals table.
                            </p>
                        </div>
                    )}

                <div className="md:col-span-2">
                    <label className="mb-2 block text-sm font-semibold text-slate-700">
                        Notes
                    </label>

                    <textarea
                        {...register("notes")}
                        rows={4}
                        placeholder="Optional notes about this goal..."
                        className="w-full resize-none rounded-xl border border-slate-200 px-4 py-3 text-sm outline-none focus:border-blue-500 focus:ring-2 focus:ring-blue-100"
                    />

                    {errors.notes && (
                        <p className="mt-1 text-xs text-red-500">
                            {errors.notes.message}
                        </p>
                    )}
                </div>
            </div>

            {submitCount > 0 &&
                invalidMessages.length > 0 && (
                    <p
                        role="alert"
                        className="rounded-xl border border-red-200 bg-red-50 px-4 py-2.5 text-xs text-red-700"
                    >
                        Can't save yet:{" "}
                        {invalidMessages.join(" ")}
                    </p>
                )}

            <div className="flex justify-end gap-3 border-t border-slate-100 pt-5">
                <button
                    type="button"
                    onClick={onCancel}
                    disabled={submitting}
                    className="h-10 rounded-xl border border-slate-200 px-5 text-sm font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-50"
                >
                    Cancel
                </button>

                <button
                    type="submit"
                    disabled={submitting || currenciesLoading}
                    className="h-10 rounded-xl bg-blue-600 px-5 text-sm font-semibold text-white hover:bg-blue-700 disabled:cursor-not-allowed disabled:opacity-50"
                >
                    {submitting
                        ? "Saving..."
                        : isEdit
                            ? "Save Changes"
                            : "Create Goal"}
                </button>
            </div>
        </form>
    );
}


