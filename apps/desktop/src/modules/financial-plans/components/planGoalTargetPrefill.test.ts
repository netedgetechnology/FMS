import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { PLAN_TYPES } from "../constants";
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
    type LinkedGoalValues,
    type PlanPrefillState,
} from "./planGoalTargetPrefill";

// ---------------------------------------------------------------------
// Financial Plan form - Target Amount and End Date prefill from the
// Linked Goal. Pure rules (planGoalTargetPrefill.ts) + their wiring in
// FinancialPlanForm (source checks - vitest runs with no DOM here).
// ---------------------------------------------------------------------

const danybhai: LinkedGoalValues = { name: "Danybhai", targetAmount: 5_000_000, targetDate: "2028-09-30" };
const other: LinkedGoalValues = { name: "Car", targetAmount: 120_000, targetDate: "2027-06-08" };
const noDate: LinkedGoalValues = { name: "Someday", targetAmount: 90_000, targetDate: null };
const zeroGoal: LinkedGoalValues = { name: "Zero", targetAmount: 0, targetDate: "2027-01-01" };

const empty = (): PlanPrefillState => initialPlanPrefillState({});
const values = (s: PlanPrefillState) => ({ target: s.target.value, endDate: s.endDate.value });

describe("selecting a goal populates both fields", () => {
    it("fills Target Amount and End Date from the goal, as auto", () => {
        const s = afterGoalChange(empty(), danybhai);
        expect(s).toEqual({
            target: { value: 5_000_000, origin: "auto" },
            endDate: { value: "2028-09-30", origin: "auto" },
        });
        expect(prefillFieldHint(s, "target", danybhai)).toEqual({ kind: "source", goalName: "Danybhai" });
        expect(prefillFieldHint(s, "endDate", danybhai)).toEqual({ kind: "source", goalName: "Danybhai" });
    });

    it("a goal target of 0 is a real value", () => {
        expect(afterGoalChange(empty(), zeroGoal).target).toEqual({ value: 0, origin: "auto" });
    });
});

describe("changing the selected goal updates untouched auto values", () => {
    it("both auto fields follow the new goal", () => {
        const s = afterGoalChange(afterGoalChange(empty(), danybhai), other);
        expect(values(s)).toEqual({ target: 120_000, endDate: "2027-06-08" });
        expect(s.target.origin).toBe("auto");
        expect(s.endDate.origin).toBe("auto");
    });

    it("an auto 0 still follows", () => {
        expect(afterGoalChange(afterGoalChange(empty(), zeroGoal), danybhai).target.value).toBe(5_000_000);
    });
});

describe("manual edits are preserved", () => {
    it("a manual amount survives a goal change; the date still follows", () => {
        const typed = afterManualEdit(afterGoalChange(empty(), danybhai), "target", 750_000);
        const s = afterGoalChange(typed, other);
        expect(s.target).toEqual({ value: 750_000, origin: "manual" });
        expect(s.endDate).toEqual({ value: "2027-06-08", origin: "auto" });
        expect(prefillFieldHint(s, "target", other)).toEqual({ kind: "differs", goalName: "Car", goalValue: 120_000 });
    });

    it("a manual end date survives a goal change; the amount still follows", () => {
        const typed = afterManualEdit(afterGoalChange(empty(), danybhai), "endDate", "2029-03-31");
        const s = afterGoalChange(typed, other);
        expect(s.endDate).toEqual({ value: "2029-03-31", origin: "manual" });
        expect(s.target).toEqual({ value: 120_000, origin: "auto" });
        expect(prefillFieldHint(s, "endDate", other)).toEqual({ kind: "differs", goalName: "Car", goalValue: "2027-06-08" });
    });

    it("a manual 0 is kept", () => {
        expect(afterGoalChange(afterManualEdit(empty(), "target", 0), danybhai).target.value).toBe(0);
    });

    it("'Use linked goal value' copies the goal's value as auto, so it follows later goal changes", () => {
        const typed = afterManualEdit(afterManualEdit(empty(), "target", 1), "endDate", "2030-01-01");
        const usedTarget = takeLinkedGoalValue(typed, "target", danybhai);
        expect(usedTarget.target).toEqual({ value: 5_000_000, origin: "auto" });
        expect(usedTarget.endDate).toEqual(typed.endDate);

        const usedBoth = takeLinkedGoalValue(usedTarget, "endDate", danybhai);
        expect(prefillFieldHint(usedBoth, "endDate", danybhai)).toEqual({ kind: "source", goalName: "Danybhai" });
        expect(values(afterGoalChange(usedBoth, other))).toEqual({ target: 120_000, endDate: "2027-06-08" });
    });

    it("a manually CLEARED field is empty, so picking a goal fills it", () => {
        const cleared = afterManualEdit(afterManualEdit(empty(), "target", null), "endDate", null);
        expect(values(afterGoalChange(cleared, danybhai))).toEqual({ target: 5_000_000, endDate: "2028-09-30" });
    });

    it("a manual value equal to the goal's shows no action", () => {
        expect(prefillFieldHint(afterManualEdit(empty(), "target", 5_000_000), "target", danybhai)).toBeNull();
    });
});

describe("removing the goal clears only untouched auto values", () => {
    it("clears both auto fields", () => {
        const s = afterGoalChange(afterGoalChange(empty(), danybhai), null);
        expect(values(s)).toEqual({ target: null, endDate: null });
    });

    it("keeps manual values (and clears the remaining auto one)", () => {
        const typed = afterManualEdit(afterGoalChange(empty(), danybhai), "endDate", "2029-03-31");
        const s = afterGoalChange(typed, null);
        expect(values(s)).toEqual({ target: null, endDate: "2029-03-31" });
    });

    it("no hint without a goal", () => {
        expect(prefillFieldHint(afterGoalChange(empty(), danybhai), "target", null)).toBeNull();
    });
});

describe("a goal without a target date", () => {
    it("leaves End Date blank and says so; the amount is still filled", () => {
        const s = afterGoalChange(empty(), noDate);
        expect(values(s)).toEqual({ target: 90_000, endDate: null });
        expect(prefillFieldHint(s, "endDate", noDate)).toEqual({ kind: "noTargetDate" });
        expect(NO_TARGET_DATE_MESSAGE).toBe("No target date set on linked goal.");
    });

    it("blanks an auto end date from the previous goal, keeps a manual one", () => {
        const auto = afterGoalChange(afterGoalChange(empty(), danybhai), noDate);
        expect(auto.endDate.value).toBeNull();

        const manual = afterGoalChange(afterManualEdit(empty(), "endDate", "2029-03-31"), noDate);
        expect(manual.endDate).toEqual({ value: "2029-03-31", origin: "manual" });
        expect(prefillFieldHint(manual, "endDate", noDate)).toEqual({ kind: "noTargetDate" });
    });

    it("reads only the date part of a stored target date", () => {
        const g = { name: "T", currencyId: "INR", targetAmount: 1, targetDate: "2028-09-30T00:00:00.000Z" };
        expect(linkedGoalValues(g, "INR")?.targetDate).toBe("2028-09-30");
        expect(linkedGoalValues({ ...g, targetDate: null }, "INR")?.targetDate).toBeNull();
        expect(linkedGoalValues({ ...g, targetDate: "" }, "INR")?.targetDate).toBeNull();
    });
});

describe("no linked goal indication", () => {
    it("uses the agreed wording", () => {
        expect(NO_GOAL_LINKED_MESSAGE).toBe(
            "No goal linked — select a goal to automatically populate the target amount and end date."
        );
    });
});

describe("currency compatibility", () => {
    const inrGoal = { name: "INR goal", currencyId: "INR", targetAmount: 100, targetDate: "2027-01-01" };

    it("a goal in another currency yields no values, so nothing is copied", () => {
        expect(linkedGoalValues(inrGoal, "USD")).toBeNull();
        expect(linkedGoalValues(inrGoal, "")).toBeNull();
        expect(linkedGoalValues(null, "INR")).toBeNull();
        expect(linkedGoalValues(inrGoal, "INR")).toEqual({ name: "INR goal", targetAmount: 100, targetDate: "2027-01-01" });
        expect(afterGoalChange(empty(), linkedGoalValues(inrGoal, "USD"))).toEqual(empty());
    });

    it("a currency change clears untouched auto values and keeps manual ones", () => {
        expect(values(afterCurrencyChange(afterGoalChange(empty(), danybhai)))).toEqual({ target: null, endDate: null });
        const typed = afterManualEdit(afterGoalChange(empty(), danybhai), "target", 999);
        expect(values(afterCurrencyChange(typed))).toEqual({ target: 999, endDate: null });
    });
});

describe("Edit form preserves saved values on opening", () => {
    it("saved values (including 0) are manual, so a goal change never overwrites them", () => {
        const saved = initialPlanPrefillState({ targetAmount: 0, endDate: "2027-12-31" });
        expect(saved).toEqual({
            target: { value: 0, origin: "manual" },
            endDate: { value: "2027-12-31", origin: "manual" },
        });
        expect(afterGoalChange(saved, danybhai)).toEqual(saved);
        expect(afterGoalChange(saved, null)).toEqual(saved);
        expect(afterCurrencyChange(saved)).toEqual(saved);
    });

    it("empty saved fields ('' end date) fill only when the user changes the goal", () => {
        const saved = initialPlanPrefillState({ targetAmount: null, endDate: "" });
        expect(values(saved)).toEqual({ target: null, endDate: null });
        expect(values(afterGoalChange(saved, danybhai))).toEqual({ target: 5_000_000, endDate: "2028-09-30" });
    });
});

// ---------------------------------------------------------------------
// FinancialPlanForm wiring
// ---------------------------------------------------------------------

const read = (...parts: string[]) => readFileSync(path.resolve(__dirname, ...parts), "utf-8");
const form = read("FinancialPlanForm.tsx");

describe("all plan types, including Debt Payoff and Cash-Flow Target", () => {
    it("the rules take no plan type, and the form never gates the prefill on it", () => {
        expect(PLAN_TYPES).toEqual(expect.arrayContaining(["DEBT_PAYOFF", "CASHFLOW_TARGET"]));
        // afterGoalChange(state, goal) - no plan-type parameter exists.
        expect(afterGoalChange.length).toBe(2);
        expect(read("planGoalTargetPrefill.ts")).not.toMatch(/PlanType|DEBT_PAYOFF|CASHFLOW_TARGET/);
        // The Plan Type select is back to its plain registration.
        expect(form).toMatch(/<select\s*\{\.\.\.form\.register\("planType"\)\}\s*disabled=\{loading\}/);
        expect(form).not.toMatch(/reference only|planTypeTakesGoalTarget/);
    });
});

describe("FinancialPlanForm wiring", () => {
    it("starts both fields 'manual' from the saved values, so opening an edit never overwrites them", () => {
        expect(form).toMatch(/initialPlanPrefillState\(\{\s*targetAmount: defaultValues\?\.targetAmount,\s*endDate: defaultValues\?\.endDate,\s*\}\)/);
        // The goal rule is applied only from the Linked Goal select's own onChange.
        expect(form.match(/afterGoalChange\(/g)).toHaveLength(1);
        expect(form).toMatch(/\{\.\.\.goalRegistration\}\s*onChange=\{async event => \{\s*await goalRegistration\.onChange\(\s*event\s*\);\s*applyPrefillState\(\s*afterGoalChange\(/);
    });

    it("marks each field manual on the user's own edit", () => {
        expect(form).toMatch(/\{\.\.\.targetRegistration\}\s*onChange=\{async event => \{\s*await targetRegistration\.onChange\(\s*event\s*\);\s*applyPrefillState\(\s*afterManualEdit\(\s*currentPrefillState\(\),\s*"target",/);
        expect(form).toMatch(/\{\.\.\.endDateRegistration\}\s*onChange=\{async event => \{\s*await endDateRegistration\.onChange\(\s*event\s*\);\s*applyPrefillState\(\s*afterManualEdit\(\s*currentPrefillState\(\),\s*"endDate",/);
        expect(form).toMatch(/\{\.\.\.currencyRegistration\}\s*onChange=\{async event => \{\s*await currencyRegistration\.onChange\(\s*event\s*\);\s*applyPrefillState\(\s*afterCurrencyChange\(/);
    });

    it("copies only from same-currency goals; keeps the existing stale-link rule", () => {
        expect(form).toContain("goal.currencyId === selectedCurrencyId");
        expect(form).toMatch(/linkedGoalValues\(\s*goalId\s*\?\s*linkableGoals\.find\(goal => goal\.id === goalId\)\s*:\s*null,\s*form\.getValues\("currencyId"\)\s*\)/);
        expect(form).toMatch(/form\.setValue\("goalId", "", \{/);
    });

    it("shows hints under End Date and Target Amount, and the no-goal message under Linked Goal", () => {
        const endDateHint = form.indexOf('{renderPrefillHint("endDate")}');
        const targetHint = form.indexOf('{renderPrefillHint("target")}');
        expect(endDateHint).toBeGreaterThan(form.indexOf("{...endDateRegistration}"));
        expect(targetHint).toBeGreaterThan(form.indexOf("{...targetRegistration}"));
        expect(form.indexOf('data-testid="plan-no-goal-linked"')).toBeGreaterThan(form.indexOf("{...goalRegistration}"));
        expect(form).toMatch(/selectedGoalId \? null : \(/);
        expect(form).toContain("From linked goal: {hint.goalName}.");
        expect(form).toContain("Use linked goal value");
        expect(form).toContain("{NO_TARGET_DATE_MESSAGE}");
    });

    it("keeps the Target Amount parsing ('' -> null) and the existing validation", () => {
        expect(form).toMatch(/value === "" \|\|\s*value === null\s*\? null\s*: Number\(value\)/);
        const schema = read("../validation/financialPlanSchema.ts");
        expect(schema).toContain("planTypeRequiresTarget(values.planType)");
        expect(schema).toContain("endDate < values.startDate");
    });
});

// ---------------------------------------------------------------------
// Save behaviour, and unchanged actuals / summaries
// ---------------------------------------------------------------------

function filesUnder(dir: string): string[] {
    return readdirSync(dir).flatMap(name => {
        const full = path.join(dir, name);
        return statSync(full).isDirectory() ? filesUnder(full) : [full];
    });
}

describe("save behaviour - only the goal id and the shown values are saved", () => {
    it("the form submits its own values; the dialogs and service are untouched by the prefill", () => {
        expect(form).toContain("onSubmit={form.handleSubmit(onSubmit)}");
        for (const file of ["AddFinancialPlanDialog.tsx", "EditFinancialPlanDialog.tsx", "../services/FinancialPlanService.ts"]) {
            expect(read(file)).not.toMatch(/planGoalTargetPrefill|goalTargetAmount|goalTargetDate/);
        }
        expect(read("../services/FinancialPlanService.test.ts")).toContain("accepts a same-currency goal link and stores only the id");
    });
});

describe("actuals, components and summaries are unchanged", () => {
    it("only the form uses the prefill; nothing computes a total planned amount", () => {
        const moduleRoot = path.resolve(__dirname, "..");
        const users = filesUnder(path.resolve(moduleRoot, ".."))
            .filter(f => /\.(ts|tsx)$/.test(f) && !f.endsWith(".test.ts"))
            .filter(f => /from "\.\/planGoalTargetPrefill"/.test(readFileSync(f, "utf-8")) || f.endsWith("planGoalTargetPrefill.ts"))
            .map(f => path.basename(f));
        expect(users.sort()).toEqual(["FinancialPlanForm.tsx", "planGoalTargetPrefill.ts"]);

        expect(read("../services/planActuals.ts")).toContain("planTarget: plan.targetAmount ?? null,");
        expect(read("../services/planActuals.ts")).not.toMatch(/goal\.targetAmount/);
        // Page target totals (now per ownership group, per currency) still
        // sum each plan's OWN target - never a linked goal's amount.
        expect(read("../services/financialPlanOwnershipView.ts")).toContain("const target = plan.targetAmount;");
        expect(read("../services/financialPlanOwnershipView.ts")).not.toMatch(/goal/i);
        expect(read("../pages/FinancialPlansPage.tsx")).not.toMatch(/goal\.targetAmount/);
        expect(read("planGoalTargetPrefill.ts")).not.toMatch(/totalPlanned|reduce\(/);
    });
});
