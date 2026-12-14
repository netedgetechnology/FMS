import { describe, expect, it } from "vitest";

import type { FinancialPlan } from "../types";

import {
    PERSONAL_ORDER_SECTION,
    applySavedPlanOrder,
    businessOrderSection,
    movePlanId,
    parseSavedPlanOrder,
    planOrderSection,
    planOrderSettingKey,
    sectionFromSettingKey,
    validateSectionOrder,
} from "./planDisplayOrder";
import { buildPlanOwnershipView, DEFAULT_PLAN_OWNERSHIP_FILTER } from "./financialPlanOwnershipView";

function plan(id: string, overrides: Partial<FinancialPlan> = {}): FinancialPlan {
    return {
        id, name: `Plan ${id}`, planType: "ACCUMULATION", planCategory: "CORE_PERSONAL_FINANCE",
        planSubcategory: "SAVINGS", periodType: "MONTHLY", startDate: "2026-01-01", endDate: null,
        currencyId: "INR", targetAmount: 100, goalId: null, financeType: null, businessEntityId: null,
        notes: null, status: "ACTIVE", createdAt: "", updatedAt: "", ...overrides,
    };
}

const plans = [
    plan("p1", { financeType: "PERSONAL" }),
    plan("p2", { financeType: "PERSONAL" }),
    plan("p3", { financeType: "PERSONAL", status: "ARCHIVED" }),
    plan("n1", { financeType: "BUSINESS", businessEntityId: "ent-n" }),
    plan("n2", { financeType: "BUSINESS", businessEntityId: "ent-n" }),
    plan("k1", { financeType: "BUSINESS", businessEntityId: "ent-k" }),
    plan("u1"),
];
const entities = [
    { id: "ent-n", name: "Netedge", isActive: true },
    { id: "ent-k", name: "Kelika", isActive: true },
];
const context = { attentionPlanIds: new Set<string>(), currencies: [{ id: "INR", code: "INR" }], defaultCurrencyCode: "INR" };

describe("plan order sections", () => {
    it("Personal is one section, each Business Entity its own, Unclassified none", () => {
        expect(planOrderSection(plans[0])).toBe(PERSONAL_ORDER_SECTION);
        expect(planOrderSection(plans[3])).toBe("BUSINESS:ent-n");
        expect(planOrderSection(plans[5])).toBe("BUSINESS:ent-k");
        expect(planOrderSection(plans[6])).toBeNull();
        expect(planOrderSection(plan("x", { financeType: "BUSINESS", businessEntityId: null }))).toBeNull();
    });

    it("maps sections to their own app_settings key and back", () => {
        expect(planOrderSettingKey(PERSONAL_ORDER_SECTION)).toBe("financial_plans.display_order.personal");
        expect(planOrderSettingKey(businessOrderSection("ent-n"))).toBe("financial_plans.display_order.business.ent-n");
        expect(sectionFromSettingKey("financial_plans.display_order.personal")).toBe(PERSONAL_ORDER_SECTION);
        expect(sectionFromSettingKey("financial_plans.display_order.business.ent-k")).toBe("BUSINESS:ent-k");
        expect(sectionFromSettingKey("financial_plans.display_order.business.")).toBeNull();
        expect(sectionFromSettingKey("general.default_currency")).toBeNull();
        expect(() => planOrderSettingKey("UNCLASSIFIED")).toThrow();
    });
});

describe("parseSavedPlanOrder", () => {
    it("reads a JSON id list, dropping duplicates and non-strings", () => {
        expect(parseSavedPlanOrder('["a","b","a",1,null,""]')).toEqual(["a", "b"]);
    });
    it("treats missing or corrupt values as no saved order", () => {
        expect(parseSavedPlanOrder(null)).toEqual([]);
        expect(parseSavedPlanOrder("not json")).toEqual([]);
        expect(parseSavedPlanOrder('{"a":1}')).toEqual([]);
    });
});

describe("applySavedPlanOrder", () => {
    const list = [plan("a"), plan("b"), plan("c"), plan("d")];
    it("puts saved ids first, then unsaved plans in default order", () => {
        expect(applySavedPlanOrder(list, ["c", "a"]).map(p => p.id)).toEqual(["c", "a", "b", "d"]);
    });
    it("ignores stale ids (deleted or moved to another section) and never drops a plan", () => {
        expect(applySavedPlanOrder(list, ["gone", "d", "d", "b"]).map(p => p.id)).toEqual(["d", "b", "a", "c"]);
    });
    it("returns the default order when nothing is saved", () => {
        expect(applySavedPlanOrder(list, undefined).map(p => p.id)).toEqual(["a", "b", "c", "d"]);
        expect(applySavedPlanOrder([], ["a"])).toEqual([]);
    });
});

describe("movePlanId", () => {
    it("moves one id and keeps the others' relative order", () => {
        expect(movePlanId(["a", "b", "c", "d"], 0, 2)).toEqual(["b", "c", "a", "d"]);
        expect(movePlanId(["a", "b", "c", "d"], 3, 0)).toEqual(["d", "a", "b", "c"]);
        expect(movePlanId(["a", "b"], 5, 0)).toEqual(["a", "b"]);
        expect(movePlanId(["a", "b", "c"], 0, 99)).toEqual(["b", "c", "a"]);
    });
});

describe("validateSectionOrder", () => {
    it("accepts exactly the section's plans, archived ones included", () => {
        expect(validateSectionOrder(PERSONAL_ORDER_SECTION, ["p3", "p1", "p2"], plans)).toBeNull();
        expect(validateSectionOrder("BUSINESS:ent-n", ["n2", "n1"], plans)).toBeNull();
    });
    it("refuses a plan from another entity or from Personal (no cross-section moves)", () => {
        expect(validateSectionOrder("BUSINESS:ent-n", ["n2", "n1", "k1"], plans)).toMatch(/own section/);
        expect(validateSectionOrder("BUSINESS:ent-n", ["n2", "p1"], plans)).toMatch(/own section/);
        expect(validateSectionOrder(PERSONAL_ORDER_SECTION, ["p1", "p2", "p3", "n1"], plans)).toMatch(/own section/);
    });
    it("refuses a partial (e.g. search-narrowed) list and duplicates", () => {
        expect(validateSectionOrder(PERSONAL_ORDER_SECTION, ["p2", "p1"], plans)).toMatch(/changed/);
        expect(validateSectionOrder(PERSONAL_ORDER_SECTION, ["p1", "p1", "p2", "p3"], plans)).toMatch(/twice/);
    });
    it("refuses Unclassified plans entirely", () => {
        expect(validateSectionOrder("UNCLASSIFIED", ["u1"], plans)).toMatch(/Unclassified/);
        expect(validateSectionOrder(PERSONAL_ORDER_SECTION, ["p1", "p2", "p3", "u1"], plans)).toMatch(/own section/);
    });
});

describe("buildPlanOwnershipView with a saved order", () => {
    const saved = new Map<string, string[]>([
        [PERSONAL_ORDER_SECTION, ["p3", "p1", "p2"]],
        ["BUSINESS:ent-n", ["n2", "n1"]],
    ]);
    it("orders Personal and each entity independently; Unclassified keeps default order", () => {
        const view = buildPlanOwnershipView(plans, DEFAULT_PLAN_OWNERSHIP_FILTER, entities, context, saved);
        expect(view.personal!.plans.map(p => p.id)).toEqual(["p3", "p1", "p2"]);
        const byEntity = Object.fromEntries(view.business!.entities.map(g => [g.entityId, g.plans.map(p => p.id)]));
        expect(byEntity).toEqual({ "ent-n": ["n2", "n1"], "ent-k": ["k1"] });
        expect(view.unclassified!.plans.map(p => p.id)).toEqual(["u1"]);
    });
    it("keeps the saved order under the Business / single-entity filters, and leaves summaries unchanged", () => {
        const all = buildPlanOwnershipView(plans, DEFAULT_PLAN_OWNERSHIP_FILTER, entities, context);
        const ordered = buildPlanOwnershipView(plans, DEFAULT_PLAN_OWNERSHIP_FILTER, entities, context, saved);
        expect(ordered.overall).toEqual(all.overall);
        expect(ordered.personal!.summary).toEqual(all.personal!.summary);
        const one = buildPlanOwnershipView(plans, { scope: "BUSINESS", entityId: "ent-n" }, entities, context, saved);
        expect(one.business!.entities.map(g => g.plans.map(p => p.id))).toEqual([["n2", "n1"]]);
    });
    it("never changes a plan's ownership", () => {
        const view = buildPlanOwnershipView(plans, DEFAULT_PLAN_OWNERSHIP_FILTER, entities, context, saved);
        for (const p of view.personal!.plans) expect([p.financeType, p.businessEntityId]).toEqual(["PERSONAL", null]);
        for (const g of view.business!.entities) for (const p of g.plans) expect(p.businessEntityId).toBe(g.entityId);
    });
});
