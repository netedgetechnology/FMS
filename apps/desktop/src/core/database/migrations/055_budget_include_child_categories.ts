import { IMigration } from "../types/IMigration";

// ---------------------------------------------------------------------
// Budgets Phase A3 (D6) - parent / child categories.
//
// budgets.include_child_categories:
//   0 - the budget counts spending in its own category only (the
//       behaviour every budget had before this column existed).
//   1 - a category budget also counts spending in that category's
//       subcategories (categories.parent_id, at any depth).
//
// Additive only: one column, NOT NULL DEFAULT 0, so every existing row -
// active, inactive or soft-deleted - keeps direct-category-only
// behaviour. No index, table, view or trigger is added or changed.
//
// Rollback (app closed, SQLite >= 3.35):
//   ALTER TABLE budgets DROP COLUMN include_child_categories
//   DELETE FROM schema_version WHERE version = 55
// and remove this migration from registry.ts.
// ---------------------------------------------------------------------

export const BudgetIncludeChildCategoriesMigration: IMigration = {
    version: 55,
    name: "budget_include_child_categories",
    sql: `
ALTER TABLE budgets
ADD COLUMN include_child_categories INTEGER NOT NULL DEFAULT 0
CHECK (include_child_categories IN (0, 1))
`,
};
