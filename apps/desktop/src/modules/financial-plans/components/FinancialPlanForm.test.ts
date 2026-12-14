import { describe, expect, it } from "vitest";

import { readFileSync } from "node:fs";
import path from "node:path";

import {
    linkedGoalCheck,
    resolveDefaultCurrencyId,
    shouldApplyFallbackCurrency,
} from "./FinancialPlanForm";
import {
    afterGoalChange,
    initialPlanPrefillState,
    prefillFieldHint,
} from "./planGoalTargetPrefill";

const INR = { id: "cur-inr", code: "INR" };
const USD = { id: "cur-usd", code: "USD" };
const EUR = { id: "cur-eur", code: "EUR" };

describe("resolveDefaultCurrencyId", () => {
    it("new Financial Plan defaults to the application's configured default currency (INR in the current app context), not currencies[0]/USD", () => {
        // currencies[0] is USD here on purpose - reproduces the reported
        // bug shape (list order happens to put USD first) to prove the
        // fix reads Settings' default currency instead of list order.
        const currencies = [USD, INR, EUR];

        expect(
            resolveDefaultCurrencyId(currencies, "INR")
        ).toBe(INR.id);
    });

    it("resolves the current app default (INR) to INR specifically", () => {
        expect(
            resolveDefaultCurrencyId([INR, USD, EUR], "INR")
        ).toBe(INR.id);
    });

    it("follows the global default currency setting rather than hard-coding INR - proves it isn't a hard-coded 'INR' string", () => {
        // If the application's configured default currency were changed
        // to USD (Settings > General), the plan form must follow that
        // setting, not a hard-coded INR.
        expect(
            resolveDefaultCurrencyId([INR, USD, EUR], "USD")
        ).toBe(USD.id);

        expect(
            resolveDefaultCurrencyId([INR, USD, EUR], "EUR")
        ).toBe(EUR.id);
    });

    it("falls back to empty string when no currency matches the configured default", () => {
        expect(
            resolveDefaultCurrencyId([USD, EUR], "INR")
        ).toBe("");
    });
});

describe("shouldApplyFallbackCurrency", () => {
    it("applies the fallback for a brand-new plan with nothing selected yet", () => {
        expect(
            shouldApplyFallbackCurrency(
                undefined,
                "",
                INR.id
            )
        ).toBe(true);
    });

    it("preserves a manually selected currency - does not override USD/EUR/etc. once the user has picked one", () => {
        expect(
            shouldApplyFallbackCurrency(
                undefined,
                USD.id,
                INR.id
            )
        ).toBe(false);
    });

    it("preserves an existing/editing plan's stored currency", () => {
        expect(
            shouldApplyFallbackCurrency(
                USD.id,
                "",
                INR.id
            )
        ).toBe(false);

        expect(
            shouldApplyFallbackCurrency(
                USD.id,
                USD.id,
                INR.id
            )
        ).toBe(false);
    });

    it("does not fire before the fallback currency has resolved to anything real", () => {
        expect(
            shouldApplyFallbackCurrency(undefined, "", "")
        ).toBe(false);
    });
});

// ---------------------------------------------------------------------
// Edit form: the saved Linked Goal must survive the goals list loading.
// Before the fix the stale-link effect ran while useFinancialGoals() was
// still loading (goals = []), saw the saved goal as "not linkable" and
// cleared it - Edit showed "None" and Save Changes stored goal_id NULL.
// ---------------------------------------------------------------------

const inrGoal = { id: "goal-inr", currencyId: "INR" };
const usdGoal = { id: "goal-usd", currencyId: "USD" };
const goalsIn = (currencyId: string) =>
    [inrGoal, usdGoal].filter(g => g.currencyId === currencyId);

/** What the effect leaves in the goalId field after one run. */
function runStaleLinkEffect(
    goalId: string,
    goalsLoading: boolean,
    linkable: readonly { id: string }[]
): string {
    return linkedGoalCheck(goalId, goalsLoading, linkable) === "clear"
        ? ""
        : goalId;
}

/** Edit form lifecycle: mount while loading, then goals arrive. */
function openEditForm(savedGoalId: string, currencyId: string): string {
    const whileLoading = runStaleLinkEffect(savedGoalId, true, []);
    return runStaleLinkEffect(whileLoading, false, goalsIn(currencyId));
}

describe("linkedGoalCheck - Edit form keeps its saved linked goal", () => {
    it("1. while goals are loading, a saved goal is left alone (empty list is not 'unlinkable')", () => {
        expect(linkedGoalCheck("goal-inr", true, [])).toBe("wait");
        expect(runStaleLinkEffect("goal-inr", true, [])).toBe("goal-inr");
    });

    it("2. once loaded, a valid same-currency goal stays selected", () => {
        expect(linkedGoalCheck("goal-inr", false, goalsIn("INR"))).toBe("keep");
        expect(openEditForm("goal-inr", "INR")).toBe("goal-inr");
    });

    it("3. saving without touching Linked Goal submits the original goal id", () => {
        // The form value after open is exactly the saved goal id...
        expect(openEditForm("goal-inr", "INR")).toBe("goal-inr");

        // ...the Edit dialog seeds it from the plan and submits the form's values as-is.
        const dialog = readFileSync(path.resolve(__dirname, "EditFinancialPlanDialog.tsx"), "utf-8");
        expect(dialog).toContain('goalId: plan.goalId ?? "",');
        expect(dialog).toMatch(/service\.update\(\{\s*id: plan\.id,\s*\.\.\.values,\s*\}\)/);
    });

    it("4. a genuinely unlinkable goal is still cleared once loaded (other currency or no longer exists)", () => {
        expect(linkedGoalCheck("goal-usd", false, goalsIn("INR"))).toBe("clear");
        expect(openEditForm("goal-usd", "INR")).toBe("");
        expect(openEditForm("goal-deleted", "INR")).toBe("");
    });

    it("5. changing currency still clears an incompatible linked goal", () => {
        const afterOpen = openEditForm("goal-inr", "INR");
        // User switches the plan to USD (goals already loaded).
        expect(runStaleLinkEffect(afterOpen, false, goalsIn("USD"))).toBe("");
        // ...and switching to a currency the goal matches keeps it.
        expect(runStaleLinkEffect("goal-usd", false, goalsIn("USD"))).toBe("goal-usd");
    });

    it("6. plans without a linked goal are unaffected", () => {
        expect(linkedGoalCheck("", true, [])).toBe("none");
        expect(linkedGoalCheck("", false, goalsIn("INR"))).toBe("none");
        expect(linkedGoalCheck(null, false, [])).toBe("none");
        expect(openEditForm("", "INR")).toBe("");
    });

    it("7. target amount and the manual/auto prefill rules are unchanged by the fix", () => {
        // Opening Edit: saved values are manual and are never overwritten.
        const goal = { name: "G", targetAmount: 5_000_000, targetDate: "2028-01-01" };
        const saved = initialPlanPrefillState({ targetAmount: 250_000, endDate: "2027-06-30" });
        expect(saved.target).toEqual({ value: 250_000, origin: "manual" });
        expect(afterGoalChange(saved, goal)).toEqual(saved);
        expect(prefillFieldHint(saved, "target", goal))
            .toEqual({ kind: "differs", goalName: "G", goalValue: 5_000_000 });

        // The stale-link effect only touches goalId - never the target -
        // and a kept link is re-applied without marking the form dirty.
        const form = readFileSync(path.resolve(__dirname, "FinancialPlanForm.tsx"), "utf-8");
        const effect = form.slice(
            form.indexOf("const check = linkedGoalCheck("),
            form.indexOf("}, [selectedCurrencyId, goals, goalsLoading]);")
        );
        expect(effect.length).toBeGreaterThan(0);
        expect(effect).not.toMatch(/targetAmount|endDate|applyPrefillState|setPrefillOrigins/);
        expect(effect).toMatch(/check === "keep"\)\s*\{\s*form\.setValue\("goalId", current\);/);
        expect(form).toMatch(/const \{ goals, loading: goalsLoading \} =\s*useFinancialGoals\(\);/);
    });
});
