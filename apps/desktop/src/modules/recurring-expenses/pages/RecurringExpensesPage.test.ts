import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { describe, expect, it } from "vitest";

import { menu } from "@/components/layout/AppSidebar";
import AppRoutes from "@/routes";

const SRC = join(__dirname, "..", "..", "..");
const MODULE = join(SRC, "modules", "recurring-expenses");

function filesUnder(dir: string): string[] {
    return readdirSync(dir).flatMap(name => {
        const path = join(dir, name);
        return statSync(path).isDirectory() ? filesUnder(path) : [path];
    });
}

const uiSources = ["components", "pages", "hooks"]
    .flatMap(folder => filesUnder(join(MODULE, folder)))
    .filter(path => /\.tsx?$/.test(path) && !path.endsWith(".test.ts"))
    .map(path => ({ path, source: readFileSync(path, "utf8") }));

describe("Sidebar - Recurring Expenses", () => {
    it("sits directly below Budgets and opens /recurring-expenses", () => {
        const labels = menu.map(item => item.label);
        const budgets = labels.indexOf("Budgets");

        expect(labels[budgets + 1]).toBe("Recurring Expenses");
        expect(menu[budgets + 1]).toMatchObject({ path: "/recurring-expenses" });
    });
});

describe("/recurring-expenses", () => {
    const html = renderToStaticMarkup(
        createElement(MemoryRouter, { initialEntries: ["/recurring-expenses"] }, createElement(AppRoutes))
    );

    it("opens the page inside the app layout, loading first, with Add disabled until the tables are confirmed", () => {
        expect(html).toContain(">Recurring Expenses</h1>");
        expect(html).toContain("Loading recurring expenses...");
        expect(html).toMatch(/<button[^>]*disabled=""[^>]*data-testid="add-recurring-expense"/);
    });

    it("highlights Recurring Expenses as the active sidebar item", () => {
        const link = html.match(/<a[^>]*href="\/recurring-expenses"[^>]*>/)?.[0] ?? "";

        expect(link).toContain('aria-current="page"');
    });
});

describe("Phase 3 scope", () => {
    it("the UI writes only through the service (atomic command) - never raw SQL", () => {
        for (const { path, source } of uiSources) {
            expect(source, path).not.toMatch(/plugin:sql|\.execute\(|INSERT INTO|UPDATE recurring|DELETE FROM/i);
        }
    });

    it("reminders are in-app only (Phase 5) - no OS notifications, tray, autostart or background service", () => {
        const moduleSources = [MODULE, join(SRC, "modules", "notifications")]
            .flatMap(filesUnder)
            .filter(path => /\.tsx?$/.test(path) && !/\.test\.tsx?$/.test(path))
            .map(path => ({ path, source: readFileSync(path, "utf8") }));

        expect(moduleSources.length).toBeGreaterThan(uiSources.length);

        for (const { path, source } of moduleSources) {
            expect(source, path).not.toMatch(
                /new Notification\(|window\.Notification|plugin-notification|sendNotification|requestPermission\(|TrayIcon|plugin-autostart|serviceWorker|registerSW/
            );
        }

        // ...and no plugin that could do it is installed.
        const packageJson = readFileSync(join(SRC, "..", "package.json"), "utf8");
        const cargoToml = readFileSync(join(SRC, "..", "src-tauri", "Cargo.toml"), "utf8");
        for (const manifest of [packageJson, cargoToml]) {
            expect(manifest).not.toMatch(/plugin-notification|plugin-autostart|tray-icon|plugin-positioner/);
        }
    });

    it("loads data only after confirming the tables exist", () => {
        const hook = uiSources.find(file => file.path.endsWith("useRecurringExpenses.ts"))?.source ?? "";
        const availability = hook.indexOf("service.isAvailable()");

        expect(availability).toBeGreaterThan(-1);
        expect(hook.indexOf("service.generateAll()")).toBeGreaterThan(availability);
        expect(hook.indexOf("service.getOverview(")).toBeGreaterThan(availability);
        expect(hook).toMatch(/if \(!isAvailable\) \{[\s\S]*?return;/);
    });

    it("migrations 059 and 060 are registered, in that order (approved 2026-12-16)", () => {
        const registry = readFileSync(join(SRC, "core", "database", "migrations", "registry.ts"), "utf8");

        expect(registry).toMatch(/FinancialPlanOwnershipMigration,\s*RecurringExpensesMigration,\s*NotificationsMigration,\s*\]/);
    });
});

describe("M2. the Edit form and a currency change", () => {
    const form = () => uiSources.find(file => file.path.endsWith("RecurringExpenseForm.tsx"))?.source ?? "";
    const dialog = () => uiSources.find(file => file.path.endsWith("RecurringExpenseFormDialog.tsx"))?.source ?? "";

    it("asks for an explicit choice instead of silently moving only the upcoming cycles", () => {
        expect(form()).toContain('data-testid="re-currency-change"');
        expect(form()).toContain('value="UPCOMING_ONLY"');
        expect(form()).toContain('value="ALL_OPEN"');
        expect(form()).toContain("currencyChangeToSend(currencyImpact, currencyChoice)");
        expect(form()).toMatch(/if \(Object\.keys\(errors\)\.length > 0 \|\| currencyChoiceError\) \{\s*return;/);
        // The old behaviour - a currency change silently forced onto the upcoming cycles only - is gone.
        expect(form()).not.toContain("applyToUpcoming || currencyChanged");
    });

    it("sends the choice with the save", () => {
        expect(dialog()).toContain("currencyChangeImpact(editing.cycles, today)");
        expect(dialog()).toMatch(/service\.update\([\s\S]*?currencyChange,\s*\}\);/);
    });
});
