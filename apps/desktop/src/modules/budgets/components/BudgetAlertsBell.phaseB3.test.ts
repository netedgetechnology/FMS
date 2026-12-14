import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

// ---------------------------------------------------------------------
// Phase B3 - the budget alert surfaces (source guards; the project has
// no component-rendering test setup). What the alerts are is covered by
// services/budgetAlerts.phaseB3.test.ts and
// services/BudgetAlertService.phaseB3.test.ts.
// ---------------------------------------------------------------------

const read = (path: string) =>
    readFileSync(join(process.cwd(), path), "utf8").replace(/\r\n/g, "\n");

const bell = read("src/modules/budgets/components/BudgetAlertsBell.tsx");
const header = read("src/components/layout/AppHeader.tsx");
const page = read("src/modules/budgets/pages/BudgetsPage.tsx");

describe("B3 - budget alert surfaces", () => {
    it("the header bell is the budget alerts list", () => {
        expect(header).toContain("<BudgetAlertsBell />");
        expect(header).not.toContain("IconBell");
    });

    it("notifies through the app's one toast area, once per alert per session", () => {
        expect(bell).toContain('import { toast } from "sonner";');
        expect(bell).toContain("const notifiedThisSession = new Set<string>();");
        expect(bell).toContain("takeNewBudgetAlerts(alerts, notifiedThisSession)");
        // No second notification system, nothing persisted.
        expect(bell).not.toMatch(/localStorage|sessionStorage|indexedDB|Notification\(/);
    });

    it("re-checks on navigation and when the list is opened", () => {
        expect(bell).toMatch(/useEffect\(\(\) => \{\s*void refresh\(\);\s*\}, \[pathname, refresh\]\);/);
        expect(bell).toMatch(/if \(next\) \{\s*void refresh\(\);/);
    });

    it("links each alert to its budget in the alert's month", () => {
        expect(bell).toContain("navigate(budgetAlertPath(alert, new Date()));");
        expect(page).toContain('searchParams.get("budget")');
        expect(page).toContain('setViewMode("month");');
        expect(page).toContain("setViewingBudget(linked);");
    });
});
