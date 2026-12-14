import {
    useCallback,
    useMemo,
    useState,
    type ReactNode,
} from "react";
import {
    Briefcase,
    Building2,
    CircleDashed,
    Layers3,
    Plus,
    Search,
    User,
} from "lucide-react";

import { EmptyState, PageHeader } from "@/components/common";
import { useMoneyFormatter } from "@/core/formatting";
import { useDisplaySettings } from "@/core/formatting/useDisplaySettings";

import { useBusinessEntities } from "@/modules/business-entities/hooks";
import { useCurrencies } from "@/modules/currencies/hooks/useCurrencies";
import { useFinancialGoals } from "@/modules/financial-goals/hooks";

import {
    useFinancialPlans,
    usePlanActualsBatch,
    usePlanDisplayOrder,
} from "../hooks";

import {
    AddFinancialPlanDialog,
    ArchiveFinancialPlanDialog,
    AssignPlanOwnershipDialog,
    DeleteFinancialPlanDialog,
    EditFinancialPlanDialog,
    FinancialPlanTable,
    ManagePlanComponentsDialog,
    ViewFinancialPlanDialog,
} from "../components";

import {
    ALL_BUSINESS_ENTITIES,
    DEFAULT_PLAN_OWNERSHIP_FILTER,
    PERSONAL_ORDER_SECTION,
    businessOrderSection,
    type PlanOrderSection,
    PLAN_OWNERSHIP_SCOPES,
    buildPlanOwnershipView,
    checkPlanGoalIntegrity,
    describePlanOwnership,
    planEntityFilterOptions,
    type PlanGroupSummary,
    type PlanOwnershipFilter,
} from "../services";

import type { FinancialPlan } from "../types";

export default function FinancialPlansPage() {
    const {
        plans,
        loading,
        error,
        refresh,
    } = useFinancialPlans();

    const {
        currencies,
    } = useCurrencies();

    const { goals } = useFinancialGoals();

    const { businessEntities } = useBusinessEntities();

    const { defaultCurrency } = useDisplaySettings();

    // Manual display order (Personal, and each Business Entity, separately).
    const {
        orders: planOrders,
        loaded: planOrdersLoaded,
        savingSection,
        saveSectionOrder,
    } = usePlanDisplayOrder();

    const {
        resultsByPlanId,
        loading: actualsLoading,
        refresh: refreshActuals,
    } = usePlanActualsBatch(plans.length > 0);

    // A mutation can change both the plan list AND the list-level
    // actuals / attention counts, so refresh both after every dialog.
    const refreshAll = useCallback(async () => {
        await refresh();
        await refreshActuals();
    }, [refresh, refreshActuals]);

    const goalById = useMemo(
        () =>
            new Map(
                goals.map(goal => [goal.id, goal])
            ),
        [goals]
    );

    const goalNameById = useMemo(
        () =>
            new Map(
                goals.map(goal => [
                    goal.id,
                    goal.name,
                ])
            ),
        [goals]
    );

    const entityNameById = useMemo(
        () =>
            new Map(
                businessEntities.map(entity => [
                    entity.id,
                    entity.name,
                ])
            ),
        [businessEntities]
    );

    /** Plans whose Goal link has drifted (deleted / currency mismatch). */
    const goalDriftPlanIds = useMemo(() => {
        const ids = new Set<string>();
        for (const plan of plans) {
            if (!plan.goalId) {
                continue;
            }
            const issues = checkPlanGoalIntegrity(
                plan,
                goalById.get(plan.goalId) ?? null
            );
            if (issues.length > 0) {
                ids.add(plan.id);
            }
        }
        return ids;
    }, [plans, goalById]);

    /** Non-archived plans that need attention, for the row indicator. */
    const attentionPlanIds = useMemo(() => {
        const ids = new Set<string>();
        for (const plan of plans) {
            if (plan.status === "ARCHIVED") {
                continue;
            }
            if (
                resultsByPlanId.get(plan.id)
                    ?.status === "INCOMPLETE" ||
                goalDriftPlanIds.has(plan.id)
            ) {
                ids.add(plan.id);
            }
        }
        return ids;
    }, [plans, resultsByPlanId, goalDriftPlanIds]);

    // Fresh page state every time the page opens: All Plans.
    const [ownershipFilter, setOwnershipFilter] =
        useState<PlanOwnershipFilter>(
            DEFAULT_PLAN_OWNERSHIP_FILTER
        );

    const [search, setSearch] = useState("");
    const [isSearchOpen, setIsSearchOpen] = useState(false);

    const [adding, setAdding] = useState(false);

    const [viewingPlan, setViewingPlan] =
        useState<FinancialPlan | null>(null);

    const [editingPlan, setEditingPlan] =
        useState<FinancialPlan | null>(null);

    const [deletingPlan, setDeletingPlan] =
        useState<FinancialPlan | null>(null);

    const [managingPlan, setManagingPlan] =
        useState<FinancialPlan | null>(null);

    const [archivingPlan, setArchivingPlan] =
        useState<FinancialPlan | null>(null);

    const [assigningPlan, setAssigningPlan] =
        useState<FinancialPlan | null>(null);

    const currencyMap = useMemo(
        () =>
            new Map(
                currencies.map(currency => [
                    currency.id,
                    currency,
                ])
            ),
        [currencies]
    );

    // Summaries follow the ownership filter; search narrows the tables
    // only (as before). Neither changes any stored plan.
    const view = useMemo(
        () =>
            buildPlanOwnershipView(
                plans,
                ownershipFilter,
                businessEntities,
                {
                    attentionPlanIds,
                    currencies,
                    defaultCurrencyCode: defaultCurrency,
                },
                planOrders
            ),
        [
            planOrders,
            plans,
            ownershipFilter,
            businessEntities,
            attentionPlanIds,
            currencies,
            defaultCurrency,
        ]
    );

    const entityFilterOptions = useMemo(
        () =>
            planEntityFilterOptions(
                plans,
                businessEntities
            ),
        [plans, businessEntities]
    );

    const matchesSearch = useCallback(
        (plan: FinancialPlan) => {
            const query = search.trim().toLowerCase();

            if (!query) {
                return true;
            }

            return [
                plan.name,
                plan.planType,
                plan.status,
                plan.startDate,
                plan.endDate ?? "",
                currencyMap.get(plan.currencyId)?.code ?? "",
                describePlanOwnership(plan, entityNameById),
            ]
                .join(" ")
                .toLowerCase()
                .includes(query);
        },
        [search, currencyMap, entityNameById]
    );

    const formatMoneyValue = useMoneyFormatter();

    const formatTarget = useCallback(
        (amount: number, code: string) =>
            formatMoneyValue(amount, code),
        [formatMoneyValue]
    );

    const tableProps = {
        currencies: currencyMap,
        actualsByPlanId: resultsByPlanId,
        actualsLoading,
        attentionPlanIds,
        onView: setViewingPlan,
        onEdit: setEditingPlan,
        onDelete: setDeletingPlan,
        onManageComponents: setManagingPlan,
        onArchiveToggle: setArchivingPlan,
    };

    const renderPlans = (
        groupPlans: FinancialPlan[],
        emptyText: string,
        options: {
            assign?: boolean;
            /** Order section of this table; omitted for Unclassified (not ordered). */
            orderSection?: PlanOrderSection;
            orderLabel?: string;
        } = {}
    ) => {
        const visible = groupPlans.filter(matchesSearch);
        // A drop saves the section's COMPLETE order, so dragging is only
        // offered while the table shows the whole section: never on a
        // search-narrowed list, whose hidden plans' positions would be guessed.
        const showsWholeSection = visible.length === groupPlans.length;
        const orderSection = options.orderSection;
        const reorder = orderSection
            ? {
                  sectionLabel: options.orderLabel ?? "this section",
                  enabled:
                      showsWholeSection &&
                      planOrdersLoaded &&
                      savingSection === null,
                  disabledReason: !showsWholeSection
                      ? "Clear the search to reorder plans - the full list must be visible."
                      : savingSection !== null
                        ? "Saving the previous reorder..."
                        : "Loading the saved order...",
                  onReorder: (orderedIds: string[]) => {
                      void saveSectionOrder(orderSection, orderedIds);
                  },
              }
            : undefined;

        if (groupPlans.length === 0) {
            return (
                <p className="px-5 py-8 text-center text-sm text-slate-400">
                    {emptyText}
                </p>
            );
        }

        if (visible.length === 0) {
            return (
                <p className="px-5 py-8 text-center text-sm text-slate-400">
                    No plans here match your search.
                </p>
            );
        }

        return (
            <FinancialPlanTable
                {...tableProps}
                plans={visible}
                reorder={reorder}
                onAssignOwnership={
                    options.assign
                        ? setAssigningPlan
                        : undefined
                }
            />
        );
    };

    const isBusinessScope = ownershipFilter.scope === "BUSINESS";
    const selectedEntityId = isBusinessScope
        ? ownershipFilter.entityId
        : ALL_BUSINESS_ENTITIES;

    return (
        <div className="min-h-full bg-white">
            <div className="mx-auto w-full max-w-[1400px] px-4 py-6 sm:px-6 lg:px-8 lg:py-8">

                <PageHeader
                    title="Financial Plans"

                    actions={
                        <button
                            type="button"
                            onClick={() => setAdding(true)}
                            className="inline-flex h-9 items-center gap-2 rounded-lg bg-slate-900 px-4 text-sm font-medium text-white shadow-sm transition-colors hover:bg-slate-800"
                        >
                            <Plus size={16} />
                            Add Financial Plan
                        </button>
                    }
                />

                {/* Ownership filter + search */}
                <div
                    className="mt-6 flex flex-wrap items-center justify-between gap-3"
                    data-testid="plan-ownership-filter"
                >
                    <div className="flex flex-wrap items-center gap-3">
                        <div
                            role="tablist"
                            aria-label="Plan ownership"
                            className="inline-flex rounded-xl border border-slate-200 bg-slate-50 p-1"
                        >
                            {PLAN_OWNERSHIP_SCOPES.map(scope => {
                                const selected =
                                    ownershipFilter.scope ===
                                    scope.value;
                                return (
                                    <button
                                        key={scope.value}
                                        type="button"
                                        role="tab"
                                        aria-selected={selected}
                                        data-scope={scope.value}
                                        onClick={() =>
                                            setOwnershipFilter({
                                                scope: scope.value,
                                                entityId:
                                                    ALL_BUSINESS_ENTITIES,
                                            })
                                        }
                                        className={`h-9 rounded-lg px-4 text-sm font-medium transition-colors ${
                                            selected
                                                ? "bg-white text-slate-900 shadow-sm"
                                                : "text-slate-500 hover:text-slate-800"
                                        }`}
                                    >
                                        {scope.label}
                                    </button>
                                );
                            })}
                        </div>

                        {isBusinessScope && (
                            <select
                                aria-label="Business Entity"
                                data-testid="plan-entity-filter"
                                value={selectedEntityId}
                                onChange={event =>
                                    setOwnershipFilter({
                                        scope: "BUSINESS",
                                        entityId:
                                            event.target.value,
                                    })
                                }
                                className="h-10 min-w-[220px] rounded-xl border border-slate-200 bg-white px-3 text-sm text-slate-700 outline-none focus:border-slate-400"
                            >
                                <option value={ALL_BUSINESS_ENTITIES}>
                                    All Business Entities
                                </option>
                                {entityFilterOptions.map(option => (
                                    <option
                                        key={option.id}
                                        value={option.id}
                                    >
                                        {option.label}
                                    </option>
                                ))}
                            </select>
                        )}
                    </div>

                    <div className="flex flex-wrap items-start justify-end gap-3">
                        {isSearchOpen && (
                            <div className="flex h-10 w-full items-center rounded-xl border border-slate-200 bg-slate-50 px-4 transition-all duration-200 focus-within:border-slate-300 focus-within:bg-white focus-within:shadow-sm sm:w-[315px]">
                                <input
                                    type="search"
                                    autoFocus
                                    value={search}
                                    onChange={event =>
                                        setSearch(
                                            event.target.value
                                        )
                                    }
                                    placeholder="Search financial plans..."
                                    className="w-full bg-transparent text-sm text-slate-700 outline-none placeholder:text-slate-400"
                                />
                            </div>
                        )}

                        <button
                            type="button"
                            onClick={() =>
                                setIsSearchOpen(open => !open)
                            }
                            aria-label="Search financial plans"
                            aria-expanded={isSearchOpen}
                            className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-slate-200 bg-slate-50 text-slate-500 transition-all duration-200 hover:border-slate-300 hover:bg-white hover:text-slate-700"
                        >
                            <Search size={18} />
                        </button>
                    </div>
                </div>

                {loading && (
                    <div className="flex min-h-[240px] items-center justify-center">
                        <p className="text-sm text-slate-400">
                            Loading financial plans...
                        </p>
                    </div>
                )}

                {!loading && error && (
                    <div className="flex min-h-[240px] items-center justify-center">
                        <p className="text-sm text-red-500">
                            {error}
                        </p>
                    </div>
                )}

                {!loading && !error && plans.length === 0 && (
                    <div className="mt-6 rounded-2xl border border-dashed border-slate-200 bg-slate-50/50 px-6 py-12">
                        <EmptyState
                            title="No financial plans yet"
                            description="Create your first financial plan to start organizing your financial objectives."
                        />
                    </div>
                )}

                {!loading && !error && plans.length > 0 && (
                    <div className="mt-6 space-y-8">

                        {/* Overall summary - All Plans only */}
                        {view.overall && (
                            <section
                                data-testid="plans-overall-summary"
                                aria-labelledby="plans-overall-heading"
                            >
                                <div className="flex flex-wrap items-end justify-between gap-2">
                                    <div className="flex items-center gap-2.5">
                                        <span className="flex h-8 w-8 items-center justify-center rounded-lg bg-slate-900 text-white">
                                            <Layers3 size={16} />
                                        </span>
                                        <div>
                                            <h2
                                                id="plans-overall-heading"
                                                className="text-base font-semibold text-slate-900"
                                            >
                                                Overall Summary
                                            </h2>
                                            <p className="text-xs text-slate-500">
                                                Personal and Business plans combined
                                            </p>
                                        </div>
                                    </div>

                                    {view.unclassifiedCount > 0 && (
                                        <span
                                            data-testid="plans-unclassified-chip"
                                            className="inline-flex items-center gap-1.5 rounded-full border border-slate-200 bg-slate-50 px-3 py-1 text-xs font-medium text-slate-600"
                                        >
                                            <CircleDashed size={13} />
                                            {view.unclassifiedCount}{" "}
                                            unclassified{" "}
                                            {view.unclassifiedCount === 1
                                                ? "plan"
                                                : "plans"}{" "}
                                            not included — needs review
                                        </span>
                                    )}
                                </div>

                                <SummaryCards
                                    summary={view.overall}
                                    formatTarget={formatTarget}
                                    size="lg"
                                    testId="overall"
                                />
                            </section>
                        )}

                        {/* Personal */}
                        {view.personal && (
                            <OwnershipSection
                                testId="plans-personal-section"
                                accent="personal"
                                icon={<User size={16} />}
                                title="Personal Financial Plans"
                                subtitle="Plans you own personally"
                            >
                                <SummaryCards
                                    summary={view.personal.summary}
                                    formatTarget={formatTarget}
                                    size="sm"
                                    testId="personal"
                                />
                                <div className="mt-4 overflow-hidden rounded-xl border border-slate-100 bg-white">
                                    {renderPlans(
                                        view.personal.plans,
                                        "No Personal plans yet.",
                                        {
                                            orderSection: PERSONAL_ORDER_SECTION,
                                            orderLabel: "Personal Financial Plans",
                                        }
                                    )}
                                </div>
                            </OwnershipSection>
                        )}

                        {/* Business */}
                        {view.business && (
                            <OwnershipSection
                                testId="plans-business-section"
                                accent="business"
                                icon={<Briefcase size={16} />}
                                title="Business Financial Plans"
                                subtitle={
                                    view.business.summary
                                        ? "Grouped by Business Entity"
                                        : "Selected Business Entity"
                                }
                            >
                                {view.business.summary && (
                                    <SummaryCards
                                        summary={view.business.summary}
                                        formatTarget={formatTarget}
                                        size="sm"
                                        testId="business"
                                    />
                                )}

                                {view.business.entities.length === 0 ? (
                                    <p className="mt-4 rounded-xl border border-dashed border-slate-200 px-5 py-8 text-center text-sm text-slate-400">
                                        No Business plans yet.
                                    </p>
                                ) : (
                                    <div className="mt-4 space-y-5">
                                        {view.business.entities.map(group => (
                                            <div
                                                key={group.entityId}
                                                data-testid="plans-entity-group"
                                                data-entity-id={group.entityId}
                                                className="rounded-xl border border-slate-100 bg-white p-4 shadow-sm sm:p-5"
                                            >
                                                <div className="flex flex-wrap items-center gap-2">
                                                    <span className="flex h-7 w-7 items-center justify-center rounded-lg bg-violet-50 text-violet-700">
                                                        <Building2 size={15} />
                                                    </span>
                                                    <h3 className="text-sm font-semibold text-slate-900">
                                                        {group.name}
                                                    </h3>
                                                    {group.inactive && (
                                                        <span className="rounded-full bg-slate-100 px-2 py-0.5 text-[11px] font-medium text-slate-500">
                                                            Inactive entity
                                                        </span>
                                                    )}
                                                    {group.missing && (
                                                        <span className="rounded-full bg-amber-50 px-2 py-0.5 text-[11px] font-medium text-amber-700">
                                                            Entity not found
                                                        </span>
                                                    )}
                                                </div>

                                                <SummaryCards
                                                    summary={group.summary}
                                                    formatTarget={formatTarget}
                                                    size="xs"
                                                    testId="entity"
                                                />

                                                <div className="mt-4 overflow-hidden rounded-lg border border-slate-100">
                                                    {renderPlans(
                                                        group.plans,
                                                        "No plans for this Business Entity yet.",
                                                        {
                                                            orderSection: businessOrderSection(group.entityId),
                                                            orderLabel: `${group.name} plans`,
                                                        }
                                                    )}
                                                </div>
                                            </div>
                                        ))}
                                    </div>
                                )}
                            </OwnershipSection>
                        )}

                        {/* Unclassified / Needs Review - All Plans only */}
                        {view.unclassified &&
                            view.unclassified.plans.length > 0 && (
                                <OwnershipSection
                                    testId="plans-unclassified-section"
                                    accent="neutral"
                                    icon={<CircleDashed size={16} />}
                                    title="Unclassified / Needs Review"
                                    subtitle={`${view.unclassified.plans.length} ${
                                        view.unclassified.plans.length === 1
                                            ? "plan has"
                                            : "plans have"
                                    } no Personal or Business ownership yet. They are not included in any total above. Use Assign to classify each one.`}
                                >
                                    <div className="overflow-hidden rounded-xl border border-slate-200 bg-white">
                                        {renderPlans(
                                            view.unclassified.plans,
                                            "",
                                            { assign: true }
                                        )}
                                    </div>
                                </OwnershipSection>
                            )}
                    </div>
                )}

                <AddFinancialPlanDialog
                    currencies={currencies}
                    open={adding}
                    onOpenChange={setAdding}
                    onSuccess={refreshAll}
                />

                <ViewFinancialPlanDialog
                    plan={viewingPlan}
                    currency={
                        viewingPlan
                            ? currencyMap.get(
                                  viewingPlan.currencyId
                              )
                            : undefined
                    }
                    linkedGoalName={
                        viewingPlan?.goalId
                            ? goalNameById.get(
                                  viewingPlan.goalId
                              )
                            : undefined
                    }
                    linkedGoal={
                        viewingPlan?.goalId
                            ? goalById.get(
                                  viewingPlan.goalId
                              ) ?? null
                            : null
                    }
                    ownershipLabel={
                        viewingPlan
                            ? describePlanOwnership(
                                  viewingPlan,
                                  entityNameById
                              )
                            : undefined
                    }
                    open={viewingPlan !== null}
                    onOpenChange={open => {
                        if (!open) {
                            setViewingPlan(null);
                        }
                    }}
                />

                <EditFinancialPlanDialog
                    plan={editingPlan}
                    currencies={currencies}
                    open={editingPlan !== null}
                    onOpenChange={open => {
                        if (!open) {
                            setEditingPlan(null);
                        }
                    }}
                    onSuccess={refreshAll}
                />

                <AssignPlanOwnershipDialog
                    plan={assigningPlan}
                    currency={
                        assigningPlan
                            ? currencyMap.get(
                                  assigningPlan.currencyId
                              )
                            : undefined
                    }
                    linkedGoalName={
                        assigningPlan?.goalId
                            ? goalNameById.get(
                                  assigningPlan.goalId
                              )
                            : undefined
                    }
                    open={assigningPlan !== null}
                    onOpenChange={open => {
                        if (!open) {
                            setAssigningPlan(null);
                        }
                    }}
                    onSuccess={refreshAll}
                />

                <ManagePlanComponentsDialog
                    plan={managingPlan}
                    open={managingPlan !== null}
                    onOpenChange={open => {
                        if (!open) {
                            setManagingPlan(null);
                            // component edits change list-level actuals
                            void refreshActuals();
                        }
                    }}
                />

                <ArchiveFinancialPlanDialog
                    plan={archivingPlan}
                    open={archivingPlan !== null}
                    onOpenChange={open => {
                        if (!open) {
                            setArchivingPlan(null);
                        }
                    }}
                    onSuccess={refreshAll}
                />

                <DeleteFinancialPlanDialog
                    plan={deletingPlan}
                    open={deletingPlan !== null}
                    onOpenChange={open => {
                        if (!open) {
                            setDeletingPlan(null);
                        }
                    }}
                    onSuccess={refreshAll}
                />

            </div>
        </div>
    );
}

const SECTION_ACCENTS = {
    personal: {
        border: "border-blue-100",
        bar: "bg-blue-500",
        icon: "bg-blue-50 text-blue-700",
    },
    business: {
        border: "border-violet-100",
        bar: "bg-violet-500",
        icon: "bg-violet-50 text-violet-700",
    },
    neutral: {
        border: "border-slate-200",
        bar: "bg-slate-300",
        icon: "bg-slate-100 text-slate-600",
    },
} as const;

function OwnershipSection({
    testId,
    accent,
    icon,
    title,
    subtitle,
    children,
}: {
    testId: string;
    accent: keyof typeof SECTION_ACCENTS;
    icon: ReactNode;
    title: string;
    subtitle: string;
    children: ReactNode;
}) {
    const colors = SECTION_ACCENTS[accent];

    return (
        <section
            data-testid={testId}
            className={`relative overflow-hidden rounded-2xl border ${colors.border} bg-slate-50/40 p-4 sm:p-5`}
        >
            <span
                aria-hidden
                className={`absolute inset-y-0 left-0 w-1 ${colors.bar}`}
            />
            <div className="flex items-start gap-2.5">
                <span
                    className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-lg ${colors.icon}`}
                >
                    {icon}
                </span>
                <div className="min-w-0">
                    <h2 className="text-base font-semibold text-slate-900">
                        {title}
                    </h2>
                    <p className="text-xs text-slate-500">
                        {subtitle}
                    </p>
                </div>
            </div>
            <div className="mt-4">{children}</div>
        </section>
    );
}

/**
 * Total / Active / Needs Attention / Completed counts plus the target
 * amount per currency (never added across currencies).
 */
function SummaryCards({
    summary,
    formatTarget,
    size,
    testId,
}: {
    summary: PlanGroupSummary;
    formatTarget: (amount: number, code: string) => string;
    size: "lg" | "sm" | "xs";
    testId: string;
}) {
    const card =
        size === "lg"
            ? "rounded-xl border border-slate-100 bg-white p-5 shadow-sm"
            : size === "sm"
              ? "rounded-xl border border-slate-100 bg-white p-4 shadow-sm"
              : "rounded-lg border border-slate-100 bg-slate-50/60 px-3.5 py-3";
    const countClass =
        size === "lg"
            ? "mt-3 text-3xl font-bold"
            : size === "sm"
              ? "mt-2 text-2xl font-bold"
              : "mt-1 text-xl font-semibold";
    const titleClass =
        size === "xs" ? "text-xs text-slate-500" : "text-sm text-slate-500";

    const counts: {
        key: string;
        title: string;
        value: number;
        emphasis?: boolean;
    }[] = [
        { key: "total", title: "Total Plans", value: summary.total },
        { key: "active", title: "Active Plans", value: summary.active },
        {
            key: "attention",
            title: "Needs Attention",
            value: summary.needsAttention,
            emphasis: summary.needsAttention > 0,
        },
        {
            key: "completed",
            title: "Completed Plans",
            value: summary.completed,
        },
    ];

    return (
        <div
            data-testid={`summary-${testId}`}
            className={`mt-4 grid grid-cols-2 gap-3 md:grid-cols-3 ${
                size === "lg" ? "xl:grid-cols-5 xl:gap-4" : "xl:grid-cols-5"
            }`}
        >
            {counts.map(item => (
                <div
                    key={item.key}
                    className={card}
                    data-summary={item.key}
                >
                    <div className={titleClass}>{item.title}</div>
                    <div
                        className={`${countClass} ${
                            item.emphasis
                                ? "text-amber-600"
                                : "text-slate-900"
                        }`}
                    >
                        {item.value}
                    </div>
                </div>
            ))}

            <div
                className={`${card} col-span-2 md:col-span-2 xl:col-span-1`}
                data-summary="target"
            >
                <div className={titleClass}>
                    {size === "lg"
                        ? "Total Target Amount"
                        : "Target Amount"}
                </div>
                {summary.targetsByCurrency.length === 0 ? (
                    <div className={`${countClass} text-slate-300`}>
                        —
                    </div>
                ) : (
                    <ul
                        className={
                            size === "lg" ? "mt-3 space-y-1" : "mt-2 space-y-0.5"
                        }
                    >
                        {summary.targetsByCurrency.map(total => (
                            <li
                                key={total.currencyId}
                                data-currency={total.code}
                                className="flex items-baseline justify-between gap-3"
                            >
                                <span className="text-xs font-medium text-slate-400">
                                    {total.code}
                                </span>
                                <span
                                    className={`tabular-nums font-semibold text-slate-900 ${
                                        size === "lg"
                                            ? "text-lg"
                                            : "text-sm"
                                    }`}
                                >
                                    {formatTarget(total.amount, total.code)}
                                </span>
                            </li>
                        ))}
                    </ul>
                )}
                {summary.plansWithoutTarget > 0 && (
                    <div className="mt-1 text-[11px] text-slate-400">
                        {summary.plansWithoutTarget} without a target
                    </div>
                )}
            </div>
        </div>
    );
}
