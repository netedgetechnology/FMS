import { useEffect, useMemo, useState } from "react";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";

import { Briefcase, User } from "lucide-react";

import {
    buildFinancialPlanSchema,
    type FinancialPlanFormValues,
} from "../validation";

import {
    FINANCIAL_PLAN_CATEGORIES,
    getFinancialPlanCategory,
    PLAN_PERIOD_TYPES,
    PLAN_PERIOD_TYPE_LABELS,
    PLAN_TYPES,
    PLAN_TYPE_DESCRIPTIONS,
    PLAN_TYPE_LABELS,
    PLAN_FINANCE_TYPES,
    PLAN_FINANCE_TYPE_DESCRIPTIONS,
    PLAN_FINANCE_TYPE_LABELS,
    isPerPeriodTarget,
    planTypeRequiresTarget,
} from "../constants";

import { findComponentsIncompatibleWithPlanType } from "../services";
import { getPlanComponentComboLabel } from "../constants";

import type {
    FinancialPlanComponent,
    PlanFinanceType,
    PlanType,
} from "../types";

import { useBusinessEntities } from "@/modules/business-entities/hooks";

import {
    businessEntityAfterFinanceTypeChange,
    planBusinessEntityOptions,
} from "./planOwnershipForm";

import { useFinancialGoals } from "@/modules/financial-goals/hooks";
import type { Currency } from "@/modules/currencies/types";
import {
    toISODateString,
    useDateFormatter,
    useMoneyFormatter,
} from "@/core/formatting";
import { useDisplaySettings } from "@/core/formatting/useDisplaySettings";

import {
    afterCurrencyChange,
    afterGoalChange,
    afterManualEdit,
    initialPlanPrefillState,
    linkedGoalValues,
    NO_GOAL_LINKED_MESSAGE,
    NO_TARGET_DATE_MESSAGE,
    prefillFieldHint,
    takeLinkedGoalValue,
    type PlanPrefillState,
    type PrefillFieldName,
    type PrefillOrigin,
} from "./planGoalTargetPrefill";

export interface FinancialPlanFormProps {
    currencies: Currency[];
    defaultValues?: Partial<FinancialPlanFormValues>;
    loading?: boolean;
    submitLabel?: string;
    /**
     * The editing plan's non-deleted components. Used only to warn (not
     * block) before a plan_type change that Phase 4 would reject. Omit
     * for the Add flow.
     */
    existingComponents?: readonly FinancialPlanComponent[];
    /**
     * Edit of a legacy plan that is still Unclassified: Finance Type may
     * be left empty (the plan then stays Unclassified). Never for Add.
     */
    allowUnclassified?: boolean;
    onSubmit: (
        values: FinancialPlanFormValues
    ) => Promise<void> | void;
    onCancel?: () => void;
}

const FIELD_CLASS =
    "h-10 w-full rounded-lg border border-slate-300 bg-white px-3 text-sm text-slate-800 outline-none focus:border-slate-500 disabled:opacity-50";

const LABEL_CLASS =
    "text-sm font-medium text-slate-700";

const ERROR_CLASS = "text-xs text-red-500";

// Resolves the application's configured default currency (Settings >
// General -> `defaultCurrency`, a currency code) to this currency list's
// matching id - the same convention already used by
// AccountForm/BusinessEntityForm/LoanForm/InvestmentForm. `currencies[0]`
// is arbitrary list order (alphabetical/insertion), not a default, and
// must never be used for this; that was the root cause of the reported
// "defaults to USD" bug even though the app's Settings default is INR.
export function resolveDefaultCurrencyId(
    currencies: readonly Pick<Currency, "id" | "code">[],
    defaultCurrency: string
): string {
    return (
        currencies.find(
            currency => currency.code === defaultCurrency
        )?.id ?? ""
    );
}

// Decides whether the post-mount currency-fallback effect should fire.
// It must not: override an explicit edit-mode currency, override a
// currency the user has already picked (manually or via the initial
// resolved default), or fire before the currency list / default
// currency has resolved to something real.
export function shouldApplyFallbackCurrency(
    editingCurrencyId: string | undefined,
    currentCurrencyId: string,
    fallbackCurrencyId: string
): boolean {
    return (
        !editingCurrencyId &&
        !currentCurrencyId &&
        fallbackCurrencyId !== ""
    );
}

/**
 * What to do with the form's linked goal against the goals that may be
 * linked (same currency as the plan):
 * - "none":  no goal linked - nothing to check.
 * - "wait":  goals are still loading - an empty list here says nothing
 *            about the saved goal, so never clear it yet (an Edit form
 *            would otherwise drop the plan's saved goal link on open).
 * - "keep":  the linked goal is linkable.
 * - "clear": loaded, and the goal is not linkable (other currency or no
 *            longer exists) - the existing stale-link rule.
 */
export type LinkedGoalCheck = "none" | "wait" | "keep" | "clear";

export function linkedGoalCheck(
    goalId: string | null | undefined,
    goalsLoading: boolean,
    linkableGoals: readonly { id: string }[]
): LinkedGoalCheck {
    if (!goalId) {
        return "none";
    }

    if (goalsLoading) {
        return "wait";
    }

    return linkableGoals.some(goal => goal.id === goalId)
        ? "keep"
        : "clear";
}

export function FinancialPlanForm({
    currencies,
    defaultValues,
    loading = false,
    submitLabel = "Create Plan",
    existingComponents,
    allowUnclassified = false,
    onSubmit,
    onCancel,
}: FinancialPlanFormProps) {
    const {
        businessEntities,
        loading: businessEntitiesLoading,
    } = useBusinessEntities();
    const { goals, loading: goalsLoading } =
        useFinancialGoals();
    const { defaultCurrency } = useDisplaySettings();
    const formatMoneyValue = useMoneyFormatter();
    const formatDateValue = useDateFormatter();

    // The application's configured default currency (Settings > General),
    // resolved to this currency list's matching id - the same
    // AccountForm/BusinessEntityForm/LoanForm/InvestmentForm convention.
    // `currencies[0]` is arbitrary list order, not a default; never used
    // for this.
    const fallbackCurrencyId = useMemo(
        () =>
            resolveDefaultCurrencyId(
                currencies,
                defaultCurrency
            ),
        [currencies, defaultCurrency]
    );

    const schema = useMemo(
        () => buildFinancialPlanSchema({ allowUnclassified }),
        [allowUnclassified]
    );

    const form = useForm<FinancialPlanFormValues>({
        resolver: zodResolver(schema),
        defaultValues: {
            name: "",
            planType: "ACCUMULATION",
            planCategory: "CORE_PERSONAL_FINANCE",
            planSubcategory: "SAVINGS",
            periodType: "MONTHLY",
            // Local calendar date, not UTC - `new Date().toISOString()`
            // reads UTC and lands on the previous day for any positive
            // UTC offset (e.g. IST) once local time is past midnight but
            // UTC hasn't rolled over yet.
            startDate: toISODateString(new Date()),
            endDate: "",
            currencyId: fallbackCurrencyId,
            targetAmount: null,
            goalId: "",
            financeType: "",
            businessEntityId: "",
            notes: "",
            status: "ACTIVE",
            ...defaultValues,
        },
    });

    // ---- Finance Type / Business Entity (authoritative ownership) ----
    const selectedFinanceType = form.watch("financeType");
    const selectedBusinessEntityId =
        form.watch("businessEntityId") ?? "";

    const entityOptions = useMemo(
        () =>
            planBusinessEntityOptions(
                businessEntities,
                defaultValues?.businessEntityId
            ),
        [businessEntities, defaultValues?.businessEntityId]
    );

    const chooseFinanceType = (next: PlanFinanceType) => {
        const previous = form.getValues("financeType");
        form.setValue("financeType", next, {
            shouldDirty: true,
            shouldValidate: form.formState.isSubmitted,
        });
        form.setValue(
            "businessEntityId",
            businessEntityAfterFinanceTypeChange(
                previous,
                next,
                form.getValues("businessEntityId") ?? ""
            ),
            {
                shouldDirty: true,
                shouldValidate: form.formState.isSubmitted,
            }
        );
    };

    const selectedCategory = form.watch("planCategory");
    const selectedPlanType = form.watch("planType");
    const selectedPeriodType = form.watch("periodType");
    const selectedCurrencyId = form.watch("currencyId");

    // Preselect the Settings default currency for a new plan, even if
    // `currencies` resolves after this form has already mounted (the
    // `defaultValues` above only run once, at mount). Never touches an
    // explicit edit-mode value or a currency the user has already picked.
    useEffect(() => {
        if (
            !shouldApplyFallbackCurrency(
                defaultValues?.currencyId,
                selectedCurrencyId,
                fallbackCurrencyId
            )
        ) {
            return;
        }

        form.setValue("currencyId", fallbackCurrencyId);
    }, [
        defaultValues?.currencyId,
        selectedCurrencyId,
        fallbackCurrencyId,
        form,
    ]);

    // Phase 6: warn (never block) when the chosen plan type would orphan
    // an existing component - the service still hard-blocks on submit.
    const incompatibleComponents =
        existingComponents && existingComponents.length > 0
            ? findComponentsIncompatibleWithPlanType(
                  selectedPlanType as PlanType,
                  existingComponents
              )
            : [];

    const subcategories =
        getFinancialPlanCategory(selectedCategory)
            ?.subcategories ?? [];

    // Keep the focus (subcategory) valid for the selected category.
    useEffect(() => {
        const current = form.getValues("planSubcategory");

        if (
            !subcategories.some(
                sub => sub.value === current
            )
        ) {
            form.setValue(
                "planSubcategory",
                subcategories[0]?.value ?? "",
                {
                    shouldValidate: true,
                    shouldDirty: true,
                }
            );
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [selectedCategory]);

    // Only non-deleted goals in the plan's currency can be linked.
    const linkableGoals = goals.filter(
        goal =>
            goal.currencyId === selectedCurrencyId
    );

    // Drop a stale goal link when it no longer matches the currency - but
    // only once the goals have loaded (see linkedGoalCheck). A kept link is
    // re-applied so the select shows it now that its option exists.
    useEffect(() => {
        const current = form.getValues("goalId");

        const check = linkedGoalCheck(
            current,
            goalsLoading,
            linkableGoals
        );

        if (check === "clear") {
            form.setValue("goalId", "", {
                shouldValidate: true,
                shouldDirty: true,
            });
        } else if (check === "keep") {
            form.setValue("goalId", current);
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [selectedCurrencyId, goals, goalsLoading]);

    const targetRequired = planTypeRequiresTarget(
        selectedPlanType as PlanType
    );

    const targetLabel = isPerPeriodTarget(
        selectedPlanType as PlanType
    )
        ? `Per-Period Target${
              targetRequired ? " *" : ""
          }`
        : `Target Amount${
              targetRequired ? " *" : ""
          }`;

    // ---- Target Amount / End Date prefill from the Linked Goal --------
    // A form-level prefill (see planGoalTargetPrefill.ts) - never a sync,
    // never saved: the plan still stores only goal_id plus the values the
    // fields show. Both origins start "manual", so opening an existing
    // plan never overwrites its saved values; the rules apply only to the
    // user's own Linked Goal / Currency / field changes.
    const [prefillOrigins, setPrefillOrigins] = useState<
        Record<PrefillFieldName, PrefillOrigin>
    >(() => {
        const initial = initialPlanPrefillState({
            targetAmount: defaultValues?.targetAmount,
            endDate: defaultValues?.endDate,
        });

        return {
            target: initial.target.origin,
            endDate: initial.endDate.origin,
        };
    });

    const selectedGoalId = form.watch("goalId");
    const watchedTarget = form.watch("targetAmount");
    const watchedEndDate = form.watch("endDate");

    // Only same-currency goals are linkable, and linkedGoalValues() refuses
    // a goal in another currency - an amount is never copied across.
    const findGoal = (goalId: string | null | undefined) =>
        linkedGoalValues(
            goalId
                ? linkableGoals.find(goal => goal.id === goalId)
                : null,
            form.getValues("currencyId")
        );

    const prefillStateFrom = (
        target: number | null | undefined,
        endDate: string | null | undefined
    ): PlanPrefillState => ({
        target: {
            value: target ?? null,
            origin: prefillOrigins.target,
        },
        endDate: {
            value: endDate || null,
            origin: prefillOrigins.endDate,
        },
    });

    const currentPrefillState = () =>
        prefillStateFrom(
            form.getValues("targetAmount"),
            form.getValues("endDate")
        );

    const applyPrefillState = (next: PlanPrefillState) => {
        const options = {
            shouldDirty: true,
            shouldValidate: form.formState.isSubmitted,
        };

        if (
            next.target.value !==
            (form.getValues("targetAmount") ?? null)
        ) {
            form.setValue(
                "targetAmount",
                next.target.value,
                options
            );
        }

        if (
            (next.endDate.value ?? "") !==
            (form.getValues("endDate") ?? "")
        ) {
            form.setValue(
                "endDate",
                next.endDate.value ?? "",
                options
            );
        }

        setPrefillOrigins({
            target: next.target.origin,
            endDate: next.endDate.origin,
        });
    };

    const goalRegistration = form.register("goalId");
    const currencyRegistration = form.register("currencyId");
    const endDateRegistration = form.register("endDate");
    const targetRegistration = form.register(
        "targetAmount",
        {
            setValueAs: value =>
                value === "" ||
                value === null
                    ? null
                    : Number(value),
        }
    );

    const linkedGoal = findGoal(selectedGoalId);
    const prefillState = prefillStateFrom(
        watchedTarget,
        watchedEndDate
    );

    const selectedCurrencyCode = currencies.find(
        currency => currency.id === selectedCurrencyId
    )?.code;

    const renderPrefillHint = (field: PrefillFieldName) => {
        const hint = prefillFieldHint(
            prefillState,
            field,
            linkedGoal
        );

        if (!hint || !linkedGoal) {
            return null;
        }

        const testId = `plan-goal-${field}-hint`;

        if (hint.kind === "noTargetDate") {
            return (
                <p
                    data-testid={testId}
                    className="text-xs text-amber-600"
                >
                    {NO_TARGET_DATE_MESSAGE}
                </p>
            );
        }

        if (hint.kind === "source") {
            return (
                <p
                    data-testid={testId}
                    className="text-xs text-slate-500"
                >
                    From linked goal: {hint.goalName}.
                </p>
            );
        }

        const goalValueText =
            field === "target"
                ? selectedCurrencyCode
                    ? formatMoneyValue(
                          Number(hint.goalValue),
                          selectedCurrencyCode
                      )
                    : String(hint.goalValue)
                : formatDateValue(String(hint.goalValue));

        return (
            <p
                data-testid={testId}
                className="text-xs text-slate-500"
            >
                Linked goal ({hint.goalName}):{" "}
                <span className="font-medium text-slate-700">
                    {goalValueText}
                </span>
                {" · "}
                <button
                    type="button"
                    onClick={() =>
                        applyPrefillState(
                            takeLinkedGoalValue(
                                currentPrefillState(),
                                field,
                                linkedGoal
                            )
                        )
                    }
                    disabled={loading}
                    className="font-medium text-slate-700 underline underline-offset-2 hover:text-slate-900 disabled:opacity-50"
                >
                    Use linked goal value
                </button>
            </p>
        );
    };

    return (
        <form
            onSubmit={form.handleSubmit(onSubmit)}
            className="space-y-5"
        >
            <div className="grid grid-cols-2 gap-5">
                <div className="col-span-2 space-y-2">
                    <label className={LABEL_CLASS}>
                        Plan Name
                    </label>

                    <input
                        {...form.register("name")}
                        placeholder="e.g. 2027 Financial Plan"
                        disabled={loading}
                        className={FIELD_CLASS}
                    />

                    {form.formState.errors.name && (
                        <p className={ERROR_CLASS}>
                            {
                                form.formState.errors
                                    .name.message
                            }
                        </p>
                    )}
                </div>

                <div
                    className="col-span-2 space-y-2"
                    data-testid="plan-finance-type"
                >
                    <label
                        id="plan-finance-type-label"
                        className={LABEL_CLASS}
                    >
                        Finance Type{" "}
                        {!allowUnclassified && (
                            <span className="text-red-500">*</span>
                        )}
                    </label>

                    <div
                        role="radiogroup"
                        aria-labelledby="plan-finance-type-label"
                        className="grid grid-cols-1 gap-3 sm:grid-cols-2"
                    >
                        {PLAN_FINANCE_TYPES.map(financeType => {
                            const selected =
                                selectedFinanceType === financeType;
                            const Icon =
                                financeType === "PERSONAL"
                                    ? User
                                    : Briefcase;
                            const accent =
                                financeType === "PERSONAL"
                                    ? selected
                                        ? "border-blue-500 bg-blue-50/60 ring-1 ring-blue-500"
                                        : "hover:border-blue-300"
                                    : selected
                                      ? "border-violet-500 bg-violet-50/60 ring-1 ring-violet-500"
                                      : "hover:border-violet-300";
                            const iconAccent =
                                financeType === "PERSONAL"
                                    ? "bg-blue-100 text-blue-700"
                                    : "bg-violet-100 text-violet-700";

                            return (
                                <button
                                    key={financeType}
                                    type="button"
                                    role="radio"
                                    aria-checked={selected}
                                    data-finance-type={financeType}
                                    disabled={loading}
                                    onClick={() =>
                                        chooseFinanceType(financeType)
                                    }
                                    className={`flex items-start gap-3 rounded-xl border border-slate-200 bg-white px-4 py-3 text-left outline-none transition-colors focus-visible:ring-2 focus-visible:ring-slate-300 focus-visible:ring-offset-1 disabled:opacity-50 ${accent}`}
                                >
                                    <span
                                        className={`mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg ${iconAccent}`}
                                    >
                                        <Icon size={16} />
                                    </span>
                                    <span className="min-w-0">
                                        <span className="block text-sm font-medium text-slate-800">
                                            {
                                                PLAN_FINANCE_TYPE_LABELS[
                                                    financeType
                                                ]
                                            }
                                        </span>
                                        <span className="block text-xs text-slate-500">
                                            {
                                                PLAN_FINANCE_TYPE_DESCRIPTIONS[
                                                    financeType
                                                ]
                                            }
                                        </span>
                                    </span>
                                </button>
                            );
                        })}
                    </div>

                    {allowUnclassified &&
                        selectedFinanceType === "" && (
                            <p
                                data-testid="plan-unclassified-note"
                                className="rounded-lg bg-slate-100 px-2.5 py-2 text-xs text-slate-600"
                            >
                                This plan is Unclassified. Choose
                                Personal or Business to classify it, or
                                leave it unclassified for now.
                            </p>
                        )}

                    {form.formState.errors.financeType && (
                        <p className={ERROR_CLASS}>
                            {
                                form.formState.errors
                                    .financeType.message
                            }
                        </p>
                    )}
                </div>

                {selectedFinanceType === "BUSINESS" && (
                    <div
                        className="col-span-2 space-y-2"
                        data-testid="plan-business-entity"
                    >
                        <label
                            htmlFor="plan-business-entity-select"
                            className={LABEL_CLASS}
                        >
                            Business Entity{" "}
                            <span className="text-red-500">*</span>
                        </label>

                        <select
                            id="plan-business-entity-select"
                            value={selectedBusinessEntityId}
                            onChange={event =>
                                form.setValue(
                                    "businessEntityId",
                                    event.target.value,
                                    {
                                        shouldDirty: true,
                                        shouldValidate:
                                            form.formState.isSubmitted,
                                    }
                                )
                            }
                            disabled={
                                loading || businessEntitiesLoading
                            }
                            className={FIELD_CLASS}
                        >
                            <option value="">
                                {businessEntitiesLoading
                                    ? "Loading business entities..."
                                    : "Select a business entity"}
                            </option>
                            {entityOptions.map(option => (
                                <option
                                    key={option.id}
                                    value={option.id}
                                >
                                    {option.label}
                                </option>
                            ))}
                        </select>

                        {!businessEntitiesLoading &&
                            entityOptions.length === 0 && (
                                <p className="text-xs text-amber-600">
                                    No active Business Entities. Add one
                                    under Business Entities first.
                                </p>
                            )}

                        {form.formState.errors.businessEntityId && (
                            <p className={ERROR_CLASS}>
                                {
                                    form.formState.errors
                                        .businessEntityId.message
                                }
                            </p>
                        )}
                    </div>
                )}

                <div className="space-y-2">
                    <label className={LABEL_CLASS}>
                        Plan Type
                    </label>

                    <select
                        {...form.register("planType")}
                        disabled={loading}
                        className={FIELD_CLASS}
                    >
                        {PLAN_TYPES.map(planType => (
                            <option
                                key={planType}
                                value={planType}
                            >
                                {
                                    PLAN_TYPE_LABELS[
                                        planType
                                    ]
                                }
                            </option>
                        ))}
                    </select>

                    <p className="text-xs text-slate-400">
                        {
                            PLAN_TYPE_DESCRIPTIONS[
                                selectedPlanType as PlanType
                            ]
                        }
                    </p>

                    {incompatibleComponents.length >
                        0 && (
                        <p className="rounded-lg bg-amber-50 px-2.5 py-2 text-xs text-amber-700">
                            {incompatibleComponents.length}{" "}
                            existing component
                            {incompatibleComponents.length ===
                            1
                                ? " is"
                                : "s are"}{" "}
                            not valid for a{" "}
                            {
                                PLAN_TYPE_LABELS[
                                    selectedPlanType as PlanType
                                ]
                            }{" "}
                            plan:{" "}
                            {incompatibleComponents
                                .map(
                                    component =>
                                        component.label?.trim() ||
                                        getPlanComponentComboLabel(
                                            component.componentType,
                                            component.role
                                        )
                                )
                                .join(", ")}
                            . Remove or delete{" "}
                            {incompatibleComponents.length ===
                            1
                                ? "it"
                                : "them"}{" "}
                            first — saving will be
                            blocked otherwise.
                        </p>
                    )}

                    {form.formState.errors.planType && (
                        <p className={ERROR_CLASS}>
                            {
                                form.formState.errors
                                    .planType.message
                            }
                        </p>
                    )}
                </div>

                <div className="space-y-2">
                    <label className={LABEL_CLASS}>
                        Review Period
                    </label>

                    <select
                        {...form.register(
                            "periodType"
                        )}
                        disabled={loading}
                        className={FIELD_CLASS}
                    >
                        {PLAN_PERIOD_TYPES.map(
                            periodType => (
                                <option
                                    key={periodType}
                                    value={periodType}
                                >
                                    {
                                        PLAN_PERIOD_TYPE_LABELS[
                                            periodType
                                        ]
                                    }
                                </option>
                            )
                        )}
                    </select>

                    {selectedPeriodType ===
                        "ONE_TIME" && (
                        <p className="text-xs text-slate-400">
                            A one-time plan needs an end
                            date.
                        </p>
                    )}

                    {form.formState.errors
                        .periodType && (
                        <p className={ERROR_CLASS}>
                            {
                                form.formState.errors
                                    .periodType.message
                            }
                        </p>
                    )}
                </div>

                <div className="space-y-2">
                    <label className={LABEL_CLASS}>
                        Category
                    </label>

                    <select
                        {...form.register(
                            "planCategory"
                        )}
                        disabled={loading}
                        className={FIELD_CLASS}
                    >
                        {FINANCIAL_PLAN_CATEGORIES.map(
                            category => (
                                <option
                                    key={
                                        category.value
                                    }
                                    value={
                                        category.value
                                    }
                                >
                                    {category.label}
                                </option>
                            )
                        )}
                    </select>

                    {form.formState.errors
                        .planCategory && (
                        <p className={ERROR_CLASS}>
                            {
                                form.formState.errors
                                    .planCategory
                                    .message
                            }
                        </p>
                    )}
                </div>

                <div className="space-y-2">
                    <label className={LABEL_CLASS}>
                        Focus
                    </label>

                    <select
                        {...form.register(
                            "planSubcategory"
                        )}
                        disabled={
                            loading ||
                            subcategories.length === 0
                        }
                        className={FIELD_CLASS}
                    >
                        {subcategories.map(sub => (
                            <option
                                key={sub.value}
                                value={sub.value}
                            >
                                {sub.label}
                            </option>
                        ))}
                    </select>

                    {form.formState.errors
                        .planSubcategory && (
                        <p className={ERROR_CLASS}>
                            {
                                form.formState.errors
                                    .planSubcategory
                                    .message
                            }
                        </p>
                    )}
                </div>

                <div className="space-y-2">
                    <label className={LABEL_CLASS}>
                        Status
                    </label>

                    <select
                        {...form.register("status")}
                        disabled={loading}
                        className={FIELD_CLASS}
                    >
                        <option value="ACTIVE">
                            Active
                        </option>
                        <option value="COMPLETED">
                            Completed
                        </option>
                        <option value="ARCHIVED">
                            Archived
                        </option>
                    </select>

                    {form.formState.errors.status && (
                        <p className={ERROR_CLASS}>
                            {
                                form.formState.errors
                                    .status.message
                            }
                        </p>
                    )}
                </div>

                <div className="space-y-2">
                    <label className={LABEL_CLASS}>
                        Currency
                    </label>

                    <select
                        {...currencyRegistration}
                        onChange={async event => {
                            await currencyRegistration.onChange(
                                event
                            );
                            applyPrefillState(
                                afterCurrencyChange(
                                    currentPrefillState()
                                )
                            );
                        }}
                        disabled={loading}
                        className={FIELD_CLASS}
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
                                    ? ` — ${currency.name}`
                                    : ""}
                            </option>
                        ))}
                    </select>

                    {form.formState.errors
                        .currencyId && (
                        <p className={ERROR_CLASS}>
                            {
                                form.formState.errors
                                    .currencyId.message
                            }
                        </p>
                    )}
                </div>

                <div className="space-y-2">
                    <label className={LABEL_CLASS}>
                        Start Date
                    </label>

                    <input
                        type="date"
                        {...form.register("startDate")}
                        disabled={loading}
                        className={FIELD_CLASS}
                    />

                    {form.formState.errors
                        .startDate && (
                        <p className={ERROR_CLASS}>
                            {
                                form.formState.errors
                                    .startDate.message
                            }
                        </p>
                    )}
                </div>

                <div className="space-y-2">
                    <label className={LABEL_CLASS}>
                        End Date
                        {selectedPeriodType ===
                        "ONE_TIME"
                            ? " *"
                            : ""}
                    </label>

                    <input
                        type="date"
                        {...endDateRegistration}
                        onChange={async event => {
                            await endDateRegistration.onChange(
                                event
                            );
                            applyPrefillState(
                                afterManualEdit(
                                    currentPrefillState(),
                                    "endDate",
                                    form.getValues(
                                        "endDate"
                                    ) || null
                                )
                            );
                        }}
                        disabled={loading}
                        className={FIELD_CLASS}
                    />

                    {renderPrefillHint("endDate")}

                    {form.formState.errors.endDate && (
                        <p className={ERROR_CLASS}>
                            {
                                form.formState.errors
                                    .endDate.message
                            }
                        </p>
                    )}
                </div>

                <div className="space-y-2">
                    <label className={LABEL_CLASS}>
                        {targetLabel}
                    </label>

                    <input
                        type="number"
                        min="0"
                        step="0.01"
                        {...targetRegistration}
                        onChange={async event => {
                            await targetRegistration.onChange(
                                event
                            );
                            applyPrefillState(
                                afterManualEdit(
                                    currentPrefillState(),
                                    "target",
                                    form.getValues(
                                        "targetAmount"
                                    ) ?? null
                                )
                            );
                        }}
                        disabled={loading}
                        placeholder={
                            targetRequired
                                ? "Required"
                                : "Optional"
                        }
                        className={FIELD_CLASS}
                    />

                    {renderPrefillHint("target")}

                    {form.formState.errors
                        .targetAmount && (
                        <p className={ERROR_CLASS}>
                            {
                                form.formState.errors
                                    .targetAmount
                                    .message
                            }
                        </p>
                    )}
                </div>

                <div className="space-y-2">
                    <label className={LABEL_CLASS}>
                        Linked Goal
                    </label>

                    <select
                        {...goalRegistration}
                        onChange={async event => {
                            await goalRegistration.onChange(
                                event
                            );
                            applyPrefillState(
                                afterGoalChange(
                                    currentPrefillState(),
                                    findGoal(
                                        event.target.value
                                    )
                                )
                            );
                        }}
                        disabled={loading}
                        className={FIELD_CLASS}
                    >
                        <option value="">
                            None
                        </option>

                        {linkableGoals.map(goal => (
                            <option
                                key={goal.id}
                                value={goal.id}
                            >
                                {goal.name}
                            </option>
                        ))}
                    </select>

                    {selectedGoalId ? null : (
                        <p
                            data-testid="plan-no-goal-linked"
                            className="text-xs text-slate-500"
                        >
                            {NO_GOAL_LINKED_MESSAGE}
                        </p>
                    )}

                    <p className="text-xs text-slate-400">
                        Optional. Only goals in the
                        plan&apos;s currency can be
                        linked.
                    </p>

                    {form.formState.errors.goalId && (
                        <p className={ERROR_CLASS}>
                            {
                                form.formState.errors
                                    .goalId.message
                            }
                        </p>
                    )}
                </div>

                <div className="col-span-2 space-y-2">
                    <label className={LABEL_CLASS}>
                        Notes
                    </label>

                    <textarea
                        {...form.register("notes")}
                        rows={3}
                        disabled={loading}
                        placeholder="Optional notes"
                        className="w-full resize-none rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-800 outline-none placeholder:text-slate-400 focus:border-slate-500 disabled:opacity-50"
                    />
                </div>
            </div>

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
                    disabled={loading}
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
