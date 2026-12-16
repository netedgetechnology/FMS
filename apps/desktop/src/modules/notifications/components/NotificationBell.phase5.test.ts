import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

// ---------------------------------------------------------------------
// Phase 5 - the header bell with persistent reminders (source guards; the
// project has no component-rendering setup). Budget Alerts' own B3 guards
// (BudgetAlertsBell.phaseB3.test.ts) are unchanged and must still pass.
// ---------------------------------------------------------------------

const read = (path: string) => readFileSync(join(process.cwd(), path), "utf8").replace(/\r\n/g, "\n");

const bell = read("src/modules/budgets/components/BudgetAlertsBell.tsx");
const header = read("src/components/layout/AppHeader.tsx");
const panel = read("src/modules/notifications/components/ReminderNotificationsPanel.tsx");
const hook = read("src/modules/notifications/hooks/useNotificationCenter.ts");
const service = read("src/modules/recurring-expenses/services/RecurringExpenseService.ts");

describe("14. Budget Alerts keep working exactly as before", () => {
    it("still one bell in the header, the Budget Alerts one", () => {
        expect(header.match(/<BudgetAlertsBell \/>/g)?.length).toBe(1);
        expect(header).not.toMatch(/<\w*Notification\w*/);
    });

    it("the budget alert list, toasts, links and re-checks are untouched", () => {
        expect(bell).toContain("const { alerts, loaded, refresh } = useBudgetAlerts();");
        expect(bell).toContain("takeNewBudgetAlerts(alerts, notifiedThisSession)");
        expect(bell).toContain("navigate(budgetAlertPath(alert, new Date()));");
        expect(bell).toMatch(/useEffect\(\(\) => \{\s*void refresh\(\);\s*\}, \[pathname, refresh\]\);/);
        expect(bell).toContain("{alerts.map(alert => {");
        expect(bell).toContain("No budget alerts. Every active budget is below its");
        expect(bell).toContain("Open Budgets");
    });

    it("reminders are a separate, distinguishable section, shown only when the store exists", () => {
        expect(bell).toMatch(/\{reminders\.available && \(\s*<div[^>]*>\s*<ReminderNotificationsPanel/);
        expect(bell).toContain('data-testid="budget-alerts-section"');
        expect(panel).toContain('data-testid="reminder-notifications"');
        expect(panel).toContain("Reminders");
    });
});

describe("15. badge", () => {
    it("counts active budget alerts plus UNREAD reminders; red for an over-budget alert or an unread critical reminder", () => {
        expect(bell).toContain("const unreadReminders = reminders.available ? reminders.unreadCount : 0;");
        expect(bell).toContain("const badgeCount = alerts.length + unreadReminders;");
        expect(bell).toContain("(overCount > 0 || criticalReminders ? \"bg-red-600\" : \"bg-amber-500\")");
        // From the count of ALL unread critical reminders - the bell lists only a preview.
        expect(bell).toContain("const criticalReminders = reminders.available && reminders.unreadCriticalCount > 0;");
    });
});

describe("16. check triggers wired in the app", () => {
    it("the hook starts the app-wide scheduler on mount and checks on page changes", () => {
        expect(hook).toContain("installNotificationScheduler(");
        expect(hook).toContain("return scheduler.start();");
        expect(hook).toMatch(/void scheduler\.request\("navigation"\);\s*\}, \[pathname, scheduler\]\);/);
    });

    it("opening the bell asks for a check; recurring changes (incl. link / unlink) do too", () => {
        expect(bell).toContain('requestNotificationCheck("manual");');
        expect(service).toContain('requestNotificationCheck("recurring-change")');
        expect(service).toContain('if (operation.kind !== "GENERATE_OCCURRENCES") {');
    });

    it("new reminders toast once - from the ids the command reports, not on every check", () => {
        expect(hook).toContain("const raised = new Set([...outcome.created, ...outcome.reactivated]);");
    });
});

describe("bell usability - a preview, the totals and View all", () => {
    const page = read("src/modules/notifications/pages/NotificationsPage.tsx");
    const centerService = read("src/modules/notifications/services/NotificationCenterService.ts");
    const routes = read("src/routes/index.tsx");

    it("the bell reads a preview plus counts - never every notification", () => {
        expect(centerService).toContain("this.repository.getActivePage(previewLimit, 0)");
        expect(centerService).toContain("this.repository.getCounts()");
        expect(centerService).not.toMatch(/repository\.getActive\(\)/);
        expect(hook).not.toContain("fresh.active");
        expect(hook).toContain("center.byIds([...raised])");
    });

    it("the panel shows the true totals and links to the complete list", () => {
        expect(panel).toContain("`Active (${activeCount})`");
        expect(panel).toContain('data-testid="reminder-view-all"');
        expect(panel).toContain("`Showing ${rows.length} of ${total} · View all`");
        expect(bell).toContain('navigate(tab === "HISTORY" ? "/notifications?tab=history" : "/notifications");');
        expect(bell).toContain("activeCount={reminders.activeCount}");
    });

    it("the Notifications page pages through every row and keeps mark read / mark all read", () => {
        expect(routes).toMatch(/path="\/notifications"\s*element=\{<NotificationsPage \/>\}/);
        expect(page).toContain("center.page(tab, requestedPage, NOTIFICATIONS_PAGE_SIZE)");
        expect(page).toContain('{ op: "MARK_READ", id }');
        expect(page).toContain('[{ op: "MARK_ALL_READ" }]');
        expect(page).toContain('data-testid="notifications-next"');
    });
});
