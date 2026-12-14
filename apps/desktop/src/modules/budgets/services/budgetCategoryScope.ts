import type { Budget } from "../types";

// ---------------------------------------------------------------------
// Phase A3 (D6) - parent / child categories
//
// A category budget counts spending in its own category. With
// `includeChildCategories` (budgets.include_child_categories, migration
// 055) it also counts spending in that category's subcategories - every
// category below it through categories.parent_id, at any depth. The
// default (false / absent) is the original direct-category-only rule.
//
// One definition, shared by the spending engine (which expenses a line
// claims) and duplicate detection (which budgets overlap), so the two
// can never disagree.
//
//  - The hierarchy is the CURRENT categories.parent_id links, read when
//    the report is computed. Re-parenting a category moves its spending
//    between parent budgets from then on, for every period shown.
//  - Soft-deleted categories keep their links (see
//    BudgetRepository.getCategoryParentLinks), so spending still filed
//    under a deleted subcategory stays inside its parent's budget.
//  - An overall (null-category) budget has no category scope; the flag
//    is meaningless there and is ignored.
//  - A malformed hierarchy (a cycle) is walked safely: each category is
//    visited once.
// ---------------------------------------------------------------------

/** One categories row's place in the hierarchy. */
export interface CategoryParentLink {
    id: string;
    parentId: string | null | undefined;
}

/** category id -> its parent's id (null for a top-level category). */
export type CategoryParentMap = ReadonlyMap<string, string | null>;

export type BudgetCategoryScopeShape = Pick<Budget, "categoryId"> & {
    /** Absent - false (direct category only). */
    includeChildCategories?: boolean | null;
};

/** category id -> parent id, for `categoryParentById`. */
export function buildCategoryParentMap(
    links: readonly CategoryParentLink[]
): Map<string, string | null> {
    const map = new Map<string, string | null>();

    for (const link of links) {
        map.set(link.id, link.parentId || null);
    }

    return map;
}

// parent id -> direct children, built once per parent map.
const childIndexCache = new WeakMap<
    CategoryParentMap,
    Map<string, string[]>
>();

function childIndexOf(
    parentById: CategoryParentMap
): Map<string, string[]> {
    let index = childIndexCache.get(parentById);

    if (!index) {
        index = new Map();

        for (const [id, parentId] of parentById) {
            if (parentId) {
                const siblings = index.get(parentId);

                if (siblings) {
                    siblings.push(id);
                } else {
                    index.set(parentId, [id]);
                }
            }
        }

        childIndexCache.set(parentById, index);
    }

    return index;
}

/**
 * Every category below `categoryId` (children, grandchildren, ...), not
 * including `categoryId` itself.
 */
export function descendantCategoryIds(
    categoryId: string,
    parentById: CategoryParentMap
): Set<string> {
    const children = childIndexOf(parentById);
    const found = new Set<string>();
    const pending = [...(children.get(categoryId) ?? [])];

    while (pending.length > 0) {
        const id = pending.pop() as string;

        if (id === categoryId || found.has(id)) {
            continue;
        }

        found.add(id);
        pending.push(...(children.get(id) ?? []));
    }

    return found;
}

export function budgetIncludesChildCategories(
    budget: BudgetCategoryScopeShape
): boolean {
    return (
        budget.categoryId !== null &&
        Boolean(budget.includeChildCategories)
    );
}

/**
 * The categories whose spending the budget counts: its own category,
 * plus every subcategory when it includes them. null for an overall
 * (null-category) budget, which is not scoped to categories.
 *
 * Without a `parentById` map the hierarchy is unknown, so only the
 * budget's own category is returned.
 */
export function budgetCategoryIds(
    budget: BudgetCategoryScopeShape,
    parentById?: CategoryParentMap
): ReadonlySet<string> | null {
    if (budget.categoryId === null) {
        return null;
    }

    const ids = new Set<string>([budget.categoryId]);

    if (budgetIncludesChildCategories(budget) && parentById) {
        for (const id of descendantCategoryIds(
            budget.categoryId,
            parentById
        )) {
            ids.add(id);
        }
    }

    return ids;
}

/**
 * Do two budgets count spending in at least one common category? Two
 * overall budgets always do; an overall and a category budget never do
 * (the long-standing duplicate rule, unchanged).
 */
export function budgetCategoryScopesOverlap(
    a: BudgetCategoryScopeShape,
    b: BudgetCategoryScopeShape,
    parentById?: CategoryParentMap
): boolean {
    const aIds = budgetCategoryIds(a, parentById);
    const bIds = budgetCategoryIds(b, parentById);

    if (aIds === null || bIds === null) {
        return aIds === null && bIds === null;
    }

    for (const id of aIds) {
        if (bIds.has(id)) {
            return true;
        }
    }

    return false;
}
