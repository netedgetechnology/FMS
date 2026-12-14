import type { NormalizedTransactionCandidate } from "@financeos/import-engine";

import type {
    BaseFinanceScope,
    Category,
    CategoryContextMapping,
} from "@/modules/categories/types";
import {
    financeScopeIncludes,
    isLockedResolution,
    resolveCategoryTransactionType,
} from "@/modules/categories/utils";
import { debitCreditTypeForDirection } from "@/core/accounting/transferClassification";
import { categoryTransferDirection } from "@/modules/transactions/services/transactionTyping";

// ---------------------------------------------------------------------
// Import Preview - Category column options
//
// The Categories module is the single source of truth: options are the
// loaded active categories (useCategories), never hard-coded names, and
// a row stores the category's id.
//
// Income/Expense behavior reuses the existing category rules exactly as
// TransactionService.assertCompatibleType enforces them on save: a
// category that an account- or business-entity-specific mapping LOCKS
// to the opposite direction for the import's destination account (see
// resolveCategoryTransactionType / isLockedResolution) is left out for
// that row, since saving it would be rejected. A category's own default
// categoryType stays a soft suggestion - exactly as in the manual
// TransactionForm - so it never hides a category.
//
// Category Scope: the Import Preview's Personal / Business selector
// narrows the options to categories whose stored finance_scope includes
// it (a Personal + Business category appears under both). The scope is
// OPTIONAL: with none selected there is no scope filtering - every
// category the existing rules allow is offered. It is only a view over
// the existing categories.finance_scope data; it never changes a
// category, and never blocks the Import.
// ---------------------------------------------------------------------

/**
 * Value of the no-category option (stored as a null category id). Its
 * label is "No category" - distinct from any real category that happens
 * to be NAMED "Uncategorized" (an ordinary Expense category in the
 * Categories module, listed under Expense like any other).
 */
export const UNCATEGORIZED_OPTION_VALUE = "";
export const UNCATEGORIZED_OPTION_LABEL = "No category";
export const UNAVAILABLE_CATEGORY_LABEL = "Unknown category (unavailable)";

/**
 * The picker's Level 1 group of a category option. Income / Expense /
 * Transfer come from the category's EFFECTIVE type for the import's
 * account (see importCategoryGroupFor); Other holds only the no-category
 * option and a row's current category id that is not a known category
 * (deleted / unknown), kept visible for compatibility.
 */
export type ImportCategoryGroup = "income" | "expense" | "transfer" | "other";

export const IMPORT_CATEGORY_GROUP_LABELS: Readonly<
    Record<ImportCategoryGroup, string>
> = {
    income: "Income",
    expense: "Expense",
    transfer: "Transfer",
    other: "Other",
};

export interface ImportCategoryOption {
    id: string;
    name: string;
    /**
     * True for a row's current category that isn't one of the normal
     * choices (inactive, deleted, or locked to the other direction) -
     * shown so the select still reflects the row's real value.
     */
    unavailable: boolean;
    /** The picker's Level 1 group - see ImportCategoryGroup. */
    group: ImportCategoryGroup;
}

export interface ImportCategoryAccountContext {
    id: string;
    businessEntityId: string | null;
}

// The selectable categories for rows of one direction, in the selected
// Category Scope (none selected = no scope filtering).
export function resolveImportCategoryOptions(params: {
    categories: readonly Category[];
    mappings: readonly CategoryContextMapping[];
    account: ImportCategoryAccountContext | null;
    direction: NormalizedTransactionCandidate["type"];
    scope: BaseFinanceScope | null;
}): ImportCategoryOption[] {
    const { categories, mappings, account, direction, scope } = params;

    const activeCategories = categories.filter(
        category => category.isActive
    );

    return activeCategories
        .filter(
            category =>
                !scope ||
                financeScopeIncludes(category.financeScope, scope)
        )
        .map(category => ({
            category,
            resolution: resolveCategoryTransactionType({
                categoryId: category.id,
                accountId: account?.id ?? null,
                businessEntityId: account?.businessEntityId ?? null,
                mappings,
                categories: activeCategories,
            }),
        }))
        .filter(({ category, resolution }) => {
            if (!direction) {
                return true;
            }

            // A Transfer category with a configured direction only fits
            // rows of that side (In = Credit, Out = Debit).
            const transferSide = debitCreditTypeForDirection(
                categoryTransferDirection(category)
            );

            if (transferSide && transferSide !== direction) {
                return false;
            }

            if (
                !isLockedResolution(resolution) ||
                !resolution.categoryType
            ) {
                return true;
            }

            return (
                resolution.categoryType.toLowerCase() === direction
            );
        })
        .map(({ category, resolution }) => ({
            id: category.id,
            name: category.name,
            unavailable: false,
            group: importCategoryGroupFor(
                category,
                resolution.categoryType
            ),
        }));
}

// A category's picker group: a TRANSFER category is always Transfer (its
// stored type is what makes a row a transfer - see isTransferClassified),
// otherwise its EFFECTIVE type for the import's account - an account /
// business-entity mapping when one exists (resolveCategoryTransactionType),
// else its own default type. Never derived from the category's name.
export function importCategoryGroupFor(
    category: Pick<Category, "categoryType">,
    effectiveType: Category["categoryType"] | null
): ImportCategoryGroup {
    if (category.categoryType === "TRANSFER") {
        return "transfer";
    }

    switch (effectiveType ?? category.categoryType) {
        case "INCOME":
            return "income";
        case "EXPENSE":
            return "expense";
        case "TRANSFER":
            return "transfer";
        default:
            return "other";
    }
}

// Every loaded category's picker group for the import's account (active
// or not) - used to place a row's current category that is NOT one of
// the row's normal choices (inactive, out of scope, locked to the other
// direction) in its effective group. See withRowCategory.
export function resolveImportCategoryGroups(params: {
    categories: readonly Category[];
    mappings: readonly CategoryContextMapping[];
    account: ImportCategoryAccountContext | null;
}): ReadonlyMap<string, ImportCategoryGroup> {
    const { categories, mappings, account } = params;

    return new Map(
        categories.map(category => [
            category.id,
            importCategoryGroupFor(
                category,
                resolveCategoryTransactionType({
                    categoryId: category.id,
                    accountId: account?.id ?? null,
                    businessEntityId: account?.businessEntityId ?? null,
                    mappings,
                    categories,
                }).categoryType
            ),
        ])
    );
}

// A row's options: the direction's options, plus - when the row's
// current category (e.g. from a learned rule) isn't among them - that
// category first, marked unavailable, so the select shows the row's real
// value instead of silently falling back to Uncategorized. Never
// fabricated while categories are still loading.
//
// Its picker group: a known category's effective group for the import's
// account (`groups`, see resolveImportCategoryGroups - falling back to
// its own stored type when not given); an unknown / deleted id goes to
// Other.
export function withRowCategory(
    options: readonly ImportCategoryOption[],
    categoryId: string | null | undefined,
    categories: readonly Category[],
    categoriesLoading: boolean,
    groups?: ReadonlyMap<string, ImportCategoryGroup>
): ImportCategoryOption[] {
    if (
        !categoryId ||
        categoriesLoading ||
        options.some(option => option.id === categoryId)
    ) {
        return [...options];
    }

    const known = categories.find(
        category => category.id === categoryId
    );

    return [
        {
            id: categoryId,
            name: known
                ? `${known.name} (unavailable)`
                : UNAVAILABLE_CATEGORY_LABEL,
            unavailable: true,
            group: known
                ? groups?.get(categoryId) ??
                  importCategoryGroupFor(known, null)
                : "other",
        },
        ...options,
    ];
}

// Row numbers whose category (typically applied by a learned rule) is
// outside the selected Category Scope - shown as "Name (unavailable)",
// never silently replaced, and listed by the optional "Show N Affected
// Rows" review view. They import with their category as-is: this never
// blocks the Import. With no scope selected nothing is out of scope.
export function rowsWithCategoryOutsideScope(
    candidates: readonly NormalizedTransactionCandidate[],
    categories: readonly Category[],
    scope: BaseFinanceScope | null
): number[] {
    const scopeById = new Map(
        categories.map(category => [category.id, category.financeScope])
    );

    return candidates
        .filter(candidate => {
            if (!candidate.categoryId) {
                return false;
            }

            if (!scope) {
                return false;
            }

            const categoryScope = scopeById.get(candidate.categoryId);

            // Unknown ids keep their existing handling (shown as
            // unavailable; the save-time checks apply).
            return (
                categoryScope !== undefined &&
                !financeScopeIncludes(categoryScope, scope)
            );
        })
        .map(candidate => candidate.rowNumber);
}

// Import Preview "affected rows" view: while it's on, only rows whose
// category is outside the selected Category Scope (see
// rowsWithCategoryOutsideScope) are shown - a pure view filter; it never
// changes a row or a category. A row the user corrects drops out of
// the view on the next render because it is no longer affected.
export function isPreviewRowVisible(
    rowNumber: number,
    affectedRowNumbers: ReadonlySet<number>,
    showAffectedOnly: boolean
): boolean {
    return !showAffectedOnly || affectedRowNumbers.has(rowNumber);
}

// The view toggle's label: "Show All Rows" while the affected-only view
// is on; "Show N Affected Rows" in the full view when any exist; null
// (no toggle) otherwise.
export function affectedRowsToggleLabel(
    showAffectedOnly: boolean,
    affectedCount: number
): string | null {
    if (showAffectedOnly) {
        return "Show All Rows";
    }

    return affectedCount > 0
        ? `Show ${affectedCount} Affected Rows`
        : null;
}

// ---------------------------------------------------------------------
// Two-level Category picker model (see ImportCategoryPicker.tsx)
//
// Level 1 = Income / Expense / Transfer / Other, each with its count;
// Level 2 = that group's entries, with a search field and Back. Pure and
// DOM-free, so the picker's behavior is unit-tested without a browser.
//
// It only REGROUPS the row's existing options (resolveImportCategoryOptions
// + withRowCategory): every group is offered on every row, whatever the
// row's direction - a category whose default type differs from the
// row's direction stays selectable exactly as before - and the existing
// Transfer-direction / mapping-lock / scope filtering is untouched. The
// group matching the row's Credit/Debit direction just comes first.
// Choosing an entry yields the same value the old <select> did: a
// category id, or "" for No category.
// ---------------------------------------------------------------------

export interface ImportCategoryPickerItem {
    /** A category id, or "" (UNCATEGORIZED_OPTION_VALUE) for No category. */
    value: string;
    label: string;
    unavailable: boolean;
}

export interface ImportCategoryPickerGroup {
    group: ImportCategoryGroup;
    label: string;
    items: ImportCategoryPickerItem[];
}

const CANONICAL_GROUP_ORDER: readonly ImportCategoryGroup[] = [
    "income",
    "expense",
    "transfer",
];

// Level 1 order: the row direction's group first, then the rest in the
// usual Income / Expense / Transfer order, Other always last. A memo line
// with no direction yet keeps the usual order.
export function importCategoryGroupOrder(
    direction: NormalizedTransactionCandidate["type"]
): ImportCategoryGroup[] {
    const first: ImportCategoryGroup | null =
        direction === "income" ||
        direction === "expense" ||
        direction === "transfer"
            ? direction
            : null;

    return [
        ...(first ? [first] : []),
        ...CANONICAL_GROUP_ORDER.filter(group => group !== first),
        "other",
    ];
}

// A row's options split into the four Level 1 groups (always all four,
// possibly empty). Other always starts with the No category entry.
// Options keep their existing order within a group.
export function groupImportCategoryOptions(
    options: readonly ImportCategoryOption[],
    direction: NormalizedTransactionCandidate["type"]
): ImportCategoryPickerGroup[] {
    return importCategoryGroupOrder(direction).map(group => ({
        group,
        label: IMPORT_CATEGORY_GROUP_LABELS[group],
        items: [
            ...(group === "other"
                ? [
                      {
                          value: UNCATEGORIZED_OPTION_VALUE,
                          label: UNCATEGORIZED_OPTION_LABEL,
                          unavailable: false,
                      },
                  ]
                : []),
            ...options
                .filter(option => option.group === group)
                .map(option => ({
                    value: option.id,
                    label: option.name,
                    unavailable: option.unavailable,
                })),
        ],
    }));
}

// The group holding a value ("" = No category -> Other), or null when the
// value is not among the row's options (e.g. categories still loading).
export function importCategoryGroupOfValue(
    groups: readonly ImportCategoryPickerGroup[],
    value: string
): ImportCategoryGroup | null {
    return (
        groups.find(group =>
            group.items.some(item => item.value === value)
        )?.group ?? null
    );
}

// Level 2 search: case-insensitive; every word typed must appear in the
// entry's label. An empty query shows the whole group.
export function filterImportCategoryItems(
    items: readonly ImportCategoryPickerItem[],
    query: string
): ImportCategoryPickerItem[] {
    const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);

    if (words.length === 0) {
        return [...items];
    }

    return items.filter(item => {
        const label = item.label.toLowerCase();
        return words.every(word => label.includes(word));
    });
}

export type ImportCategoryPickerView =
    | { level: "types"; active: number }
    | {
          level: "group";
          group: ImportCategoryGroup;
          query: string;
          active: number;
      };

function groupIndex(
    groups: readonly ImportCategoryPickerGroup[],
    group: ImportCategoryGroup
): number {
    return Math.max(
        0,
        groups.findIndex(item => item.group === group)
    );
}

// Level 2 of one group, highlighting the current value when it's there.
export function openImportCategoryGroup(
    groups: readonly ImportCategoryPickerGroup[],
    group: ImportCategoryGroup,
    value: string
): ImportCategoryPickerView {
    const items =
        groups.find(item => item.group === group)?.items ?? [];

    return {
        level: "group",
        group,
        query: "",
        active: Math.max(
            0,
            items.findIndex(item => item.value === value)
        ),
    };
}

// The view the picker opens in: directly in the group of the row's
// existing category when it has one; otherwise (No category, or a value
// not found) Level 1, on the row direction's group.
export function initialImportCategoryPickerView(
    groups: readonly ImportCategoryPickerGroup[],
    value: string
): ImportCategoryPickerView {
    const group =
        value === UNCATEGORIZED_OPTION_VALUE
            ? null
            : importCategoryGroupOfValue(groups, value);

    return group
        ? openImportCategoryGroup(groups, group, value)
        : { level: "types", active: 0 };
}

// Back from Level 2 to Level 1, on the group just left.
export function backToImportCategoryTypes(
    groups: readonly ImportCategoryPickerGroup[],
    view: ImportCategoryPickerView
): ImportCategoryPickerView {
    return view.level === "group"
        ? { level: "types", active: groupIndex(groups, view.group) }
        : view;
}

// Typing in the search field highlights the first match.
export function withImportCategoryQuery(
    view: ImportCategoryPickerView,
    query: string
): ImportCategoryPickerView {
    return view.level === "group"
        ? { ...view, query, active: 0 }
        : view;
}

// The entries Level 2 currently shows (search applied).
export function visibleImportCategoryItems(
    groups: readonly ImportCategoryPickerGroup[],
    view: ImportCategoryPickerView
): ImportCategoryPickerItem[] {
    if (view.level !== "group") {
        return [];
    }

    return filterImportCategoryItems(
        groups.find(item => item.group === view.group)?.items ?? [],
        view.query
    );
}

export interface ImportCategoryPickerKeyResult {
    view: ImportCategoryPickerView;
    /** Set when the key chose an entry (a category id, or ""). */
    select?: string;
    /** False = not the picker's key (let the input / popover have it). */
    handled: boolean;
}

function step(active: number, count: number, delta: number): number {
    return count === 0 ? 0 : (active + delta + count) % count;
}

// Keyboard handling for both levels. Level 1: Up/Down (wrapping, skipping
// empty groups), Home/End, Enter / Space / Right opens the group. Level 2
// (focus stays in the search field): Up/Down/Home/End move the highlight,
// Enter chooses it, Backspace on an empty search goes Back. Escape is left
// to the popover, which closes without choosing anything.
export function importCategoryPickerKeyDown(
    groups: readonly ImportCategoryPickerGroup[],
    view: ImportCategoryPickerView,
    key: string,
    value: string
): ImportCategoryPickerKeyResult {
    if (view.level === "types") {
        const enabled = groups
            .map((group, index) => (group.items.length > 0 ? index : -1))
            .filter(index => index >= 0);

        const position = Math.max(0, enabled.indexOf(view.active));

        switch (key) {
            case "ArrowDown":
            case "ArrowUp":
                return {
                    view: {
                        level: "types",
                        active:
                            enabled[
                                step(
                                    position,
                                    enabled.length,
                                    key === "ArrowDown" ? 1 : -1
                                )
                            ] ?? 0,
                    },
                    handled: true,
                };
            case "Home":
            case "End":
                return {
                    view: {
                        level: "types",
                        active:
                            (key === "Home"
                                ? enabled[0]
                                : enabled[enabled.length - 1]) ?? 0,
                    },
                    handled: true,
                };
            case "Enter":
            case " ":
            case "ArrowRight": {
                const group = groups[view.active];

                if (!group || group.items.length === 0) {
                    return { view, handled: true };
                }

                return {
                    view: openImportCategoryGroup(groups, group.group, value),
                    handled: true,
                };
            }
            default:
                return { view, handled: false };
        }
    }

    const count = visibleImportCategoryItems(groups, view).length;

    switch (key) {
        case "ArrowDown":
        case "ArrowUp":
            return {
                view: {
                    ...view,
                    active: step(
                        view.active,
                        count,
                        key === "ArrowDown" ? 1 : -1
                    ),
                },
                handled: true,
            };
        case "Home":
        case "End":
            return {
                view: {
                    ...view,
                    active: key === "Home" ? 0 : Math.max(0, count - 1),
                },
                handled: true,
            };
        case "Enter": {
            const item = visibleImportCategoryItems(groups, view)[view.active];

            return item
                ? { view, select: item.value, handled: true }
                : { view, handled: true };
        }
        case "Backspace":
            return view.query === ""
                ? {
                      view: backToImportCategoryTypes(groups, view),
                      handled: true,
                  }
                : { view, handled: false };
        default:
            return { view, handled: false };
    }
}
