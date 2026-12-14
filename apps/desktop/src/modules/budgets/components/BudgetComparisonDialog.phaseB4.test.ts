import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

// ---------------------------------------------------------------------
// Phase B4 - the comparison dialog (source guards; the project has no
// component-rendering test setup). The figures are covered by
// services/budgetComparison.phaseB4.test.ts and
// services/BudgetComparison.service.phaseB4.test.ts.
// ---------------------------------------------------------------------

const read = (path: string) => readFileSync(join(process.cwd(), path), "utf8").replace(/\r\n/g, "\n");

const dialog = read("src/modules/budgets/components/BudgetComparisonDialog.tsx");
const page = read("src/modules/budgets/pages/BudgetsPage.tsx");

describe("B4 - historical comparison UI", () => {
    it("is opened from the Budgets page header, not added to the page itself", () => {
        expect(page).toContain("Compare periods");
        expect(page).toMatch(/\{comparing && \(\s*<BudgetComparisonDialog/);
    });

    it("measures with the page's own inputs - no second data load", () => {
        expect(page).toMatch(/const comparisonInput = useMemo\(\s*\(\) => \(\{\s*budgets,\s*transactions,/);
        expect(page).toContain("input={comparisonInput}");
        expect(dialog).toContain("compareBudgetSpending({ ...input, spans })");
        expect(dialog).not.toMatch(/Service\(\)|invoke\(/);
    });

    it("offers every comparison, period selection and the breakdowns", () => {
        expect(dialog).toContain("options={BUDGET_COMPARISON_MODE_LABELS}");
        expect(dialog).toContain('type="month"');
        expect(dialog).toMatch(/budgets: "Budgets",\s*categories: "Categories",\s*entities: "Entities",/);
    });

    it("shows budgeted vs actual for both periods, the change in amount and percent, and a trend", () => {
        for (const heading of ["Budgeted", "Actual", "Used", "Change", "Remaining", "Status", "Trend"]) {
            expect(dialog).toContain(`>${heading}</Th>`);
        }
        expect(dialog).toContain("row.actualChangePercent");
        expect(dialog).toMatch(/row\.performance === "better" \? TrendingDown/);
    });
});
