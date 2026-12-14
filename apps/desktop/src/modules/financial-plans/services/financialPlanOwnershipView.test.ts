import { describe, expect, it } from "vitest";

import type { FinancialPlan } from "../types";

import {
    ALL_BUSINESS_ENTITIES,
    DEFAULT_PLAN_OWNERSHIP_FILTER,
    buildPlanOwnershipView,
    describePlanOwnership,
    planEntityFilterOptions,
    planOwnershipKind,
    summarizePlanGroup,
} from "./financialPlanOwnershipView";
import { describePlanOwnershipHints } from "./planOwnershipHints";

function plan(id: string, overrides: Partial<FinancialPlan> = {}): FinancialPlan {
    return {
        id,
        name: `Plan ${id}`,
        planType: "ACCUMULATION",
        planCategory: "CORE_PERSONAL_FINANCE",
        planSubcategory: "SAVINGS",
        periodType: "MONTHLY",
        startDate: "2026-01-01",
        endDate: null,
        currencyId: "INR",
        targetAmount: 100_000,
        goalId: null,
        financeType: null,
        businessEntityId: null,
        notes: null,
        status: "ACTIVE",
        createdAt: "",
        updatedAt: "",
        ...overrides,
    };
}

const currencies = [
    { id: "INR", code: "INR" },
    { id: "USD", code: "USD" },
    { id: "GBP", code: "GBP" },
];

const entities = [
    { id: "ent-netedge", name: "Netedge Technology", isActive: true },
    { id: "ent-kelika", name: "Kelika Sports", isActive: true },
    { id: "ent-old", name: "Old Ventures", isActive: false },
    { id: "ent-person", name: "Hardik Acharya", isActive: true },
];

const context = {
    attentionPlanIds: new Set<string>(["p-attn", "b-arch"]),
    currencies,
    defaultCurrencyCode: "INR",
};

// Personal: 2 INR + 1 USD + one needing attention. Business: Netedge (INR +
// GBP, one archived needing attention), Kelika (completed). Unclassified: 2.
const plans: FinancialPlan[] = [
    plan("p-1", { financeType: "PERSONAL", targetAmount: 5_000_000 }),
    plan("p-usd", { financeType: "PERSONAL", currencyId: "USD", targetAmount: 10_000 }),
    plan("p-attn", { financeType: "PERSONAL", targetAmount: 250_000 }),
    plan("b-1", { financeType: "BUSINESS", businessEntityId: "ent-netedge", targetAmount: 13_300_000 }),
    plan("b-gbp", { financeType: "BUSINESS", businessEntityId: "ent-netedge", currencyId: "GBP", targetAmount: 5_000 }),
    plan("b-arch", { financeType: "BUSINESS", businessEntityId: "ent-netedge", status: "ARCHIVED", targetAmount: null }),
    plan("k-1", { financeType: "BUSINESS", businessEntityId: "ent-kelika", status: "COMPLETED", targetAmount: 5_000_000 }),
    plan("u-1", { targetAmount: 905_000 }),
    plan("u-2", { currencyId: "USD", targetAmount: 1 }),
];

describe("planOwnershipKind - finance_type is authoritative", () => {
    it("never infers ownership from a missing entity", () => {
        expect(planOwnershipKind({ financeType: "PERSONAL", businessEntityId: null })).toBe("PERSONAL");
        expect(planOwnershipKind({ financeType: "BUSINESS", businessEntityId: "x" })).toBe("BUSINESS");
        expect(planOwnershipKind({ financeType: null, businessEntityId: null })).toBe("UNCLASSIFIED");
        expect(planOwnershipKind({ financeType: "BUSINESS", businessEntityId: null })).toBe("UNCLASSIFIED");
    });
});

describe("summarizePlanGroup - counts and per-currency targets", () => {
    it("keeps INR, USD and GBP totals separate, default currency first", () => {
        const summary = summarizePlanGroup(
            [
                plan("a", { targetAmount: 5_000_000 }),
                plan("b", { currencyId: "USD", targetAmount: 10_000 }),
                plan("c", { currencyId: "GBP", targetAmount: 5_000 }),
                plan("d", { targetAmount: 2_500_000.5 }),
                plan("e", { targetAmount: null }),
            ],
            context
        );

        expect(summary.targetsByCurrency).toEqual([
            { currencyId: "INR", code: "INR", amount: 7_500_000.5, planCount: 2 },
            { currencyId: "GBP", code: "GBP", amount: 5_000, planCount: 1 },
            { currencyId: "USD", code: "USD", amount: 10_000, planCount: 1 },
        ]);
        expect(summary.plansWithoutTarget).toBe(1);
    });

    it("counts statuses; Needs Attention never counts an archived plan", () => {
        const summary = summarizePlanGroup(
            [
                plan("p-attn"),
                plan("b-arch", { status: "ARCHIVED" }),
                plan("done", { status: "COMPLETED" }),
            ],
            context
        );

        expect(summary).toMatchObject({ total: 3, active: 1, completed: 1, archived: 1, needsAttention: 1 });
    });
});

describe("buildPlanOwnershipView - filters", () => {
    it("opens on All Plans", () => {
        expect(DEFAULT_PLAN_OWNERSHIP_FILTER).toEqual({ scope: "ALL", entityId: ALL_BUSINESS_ENTITIES });
    });

    it("All Plans: overall = Personal + Business only; Unclassified reported separately", () => {
        const view = buildPlanOwnershipView(plans, DEFAULT_PLAN_OWNERSHIP_FILTER, entities, context);

        expect(view.overall).toMatchObject({ total: 7, active: 5, completed: 1, archived: 1, needsAttention: 1 });
        expect(view.overall?.targetsByCurrency).toEqual([
            { currencyId: "INR", code: "INR", amount: 23_550_000, planCount: 4 },
            { currencyId: "GBP", code: "GBP", amount: 5_000, planCount: 1 },
            { currencyId: "USD", code: "USD", amount: 10_000, planCount: 1 },
        ]);
        expect(view.unclassifiedCount).toBe(2);
        expect(view.unclassified?.plans.map(p => p.id)).toEqual(["u-1", "u-2"]);
        expect(view.personal?.plans.map(p => p.id)).toEqual(["p-1", "p-usd", "p-attn"]);
        expect(view.business?.summary).toMatchObject({ total: 4 });
        expect(view.business?.entities.map(group => group.name)).toEqual(["Kelika Sports", "Netedge Technology"]);
    });

    it("unclassified plans are never inside a Personal, Business or overall total", () => {
        const view = buildPlanOwnershipView(plans, DEFAULT_PLAN_OWNERSHIP_FILTER, entities, context);
        const shown = [
            ...(view.personal?.plans ?? []),
            ...(view.business?.entities.flatMap(group => group.plans) ?? []),
        ].map(p => p.id);

        expect(shown).not.toContain("u-1");
        expect(shown).not.toContain("u-2");
        expect(view.overall?.total).toBe(plans.length - 2);
    });

    it("Personal: only the Personal section", () => {
        const view = buildPlanOwnershipView(plans, { scope: "PERSONAL", entityId: "ALL" }, entities, context);

        expect(view.overall).toBeNull();
        expect(view.business).toBeNull();
        expect(view.unclassified).toBeNull();
        expect(view.personal?.summary).toMatchObject({ total: 3, active: 3, needsAttention: 1 });
        expect(view.personal?.summary.targetsByCurrency.map(t => [t.code, t.amount])).toEqual([
            ["INR", 5_250_000],
            ["USD", 10_000],
        ]);
    });

    it("Business: business summary and every entity group, each with its own summary", () => {
        const view = buildPlanOwnershipView(plans, { scope: "BUSINESS", entityId: "ALL" }, entities, context);

        expect(view.personal).toBeNull();
        expect(view.unclassified).toBeNull();
        expect(view.business?.summary).toMatchObject({ total: 4, active: 2, completed: 1, archived: 1, needsAttention: 0 });
        const netedge = view.business?.entities.find(group => group.entityId === "ent-netedge");
        expect(netedge?.summary).toMatchObject({ total: 3, active: 2 });
        expect(netedge?.summary.targetsByCurrency.map(t => [t.code, t.amount])).toEqual([
            ["INR", 13_300_000],
            ["GBP", 5_000],
        ]);
    });

    it("one Business Entity: only that entity's summary and plans", () => {
        const view = buildPlanOwnershipView(plans, { scope: "BUSINESS", entityId: "ent-kelika" }, entities, context);

        expect(view.business?.summary).toBeNull();
        expect(view.business?.entities).toHaveLength(1);
        expect(view.business?.entities[0]).toMatchObject({ entityId: "ent-kelika", name: "Kelika Sports" });
        expect(view.business?.entities[0].plans.map(p => p.id)).toEqual(["k-1"]);
    });

    it("an entity with no plans selected in the filter shows an empty group", () => {
        const view = buildPlanOwnershipView(plans, { scope: "BUSINESS", entityId: "ent-person" }, entities, context);

        expect(view.business?.entities).toHaveLength(1);
        expect(view.business?.entities[0]).toMatchObject({ name: "Hardik Acharya", plans: [] });
        expect(view.business?.entities[0].summary.total).toBe(0);
    });

    it("plans of an inactive or deleted entity are kept and flagged, never dropped", () => {
        const view = buildPlanOwnershipView(
            [
                plan("x", { financeType: "BUSINESS", businessEntityId: "ent-old" }),
                plan("y", { financeType: "BUSINESS", businessEntityId: "ent-gone" }),
            ],
            DEFAULT_PLAN_OWNERSHIP_FILTER,
            entities,
            context
        );

        expect(view.business?.entities.map(group => [group.name, group.inactive, group.missing])).toEqual([
            ["Old Ventures", true, false],
            ["Unknown business entity", false, true],
        ]);
    });

    it("filtering never mutates the plans", () => {
        const snapshot = JSON.stringify(plans);
        buildPlanOwnershipView(plans, { scope: "BUSINESS", entityId: "ent-netedge" }, entities, context);
        buildPlanOwnershipView(plans, { scope: "PERSONAL", entityId: "ALL" }, entities, context);
        expect(JSON.stringify(plans)).toBe(snapshot);
    });
});

describe("entity filter options and ownership read-out", () => {
    it("lists active entities plus any entity a plan still references", () => {
        const options = planEntityFilterOptions(
            [plan("x", { financeType: "BUSINESS", businessEntityId: "ent-old" })],
            entities
        );
        expect(options.map(o => o.label)).toEqual([
            "Hardik Acharya",
            "Kelika Sports",
            "Netedge Technology",
            "Old Ventures (inactive)",
        ]);
    });

    it("describes ownership", () => {
        const names = new Map(entities.map(e => [e.id, e.name]));
        expect(describePlanOwnership({ financeType: "PERSONAL", businessEntityId: null }, names)).toBe("Personal");
        expect(describePlanOwnership({ financeType: "BUSINESS", businessEntityId: "ent-kelika" }, names)).toBe(
            "Business — Kelika Sports"
        );
        expect(describePlanOwnership({ financeType: null, businessEntityId: null }, names)).toBe(
            "Unclassified — needs review"
        );
    });
});

describe("describePlanOwnershipHints - informational only", () => {
    it("describes linked-goal and component records; no entity is never called Personal", () => {
        const hints = describePlanOwnershipHints([
            {
                via: "PLAN_COMPONENT",
                recordType: "CATEGORY",
                recordName: "Groceries",
                throughName: null,
                entityId: null,
                entityName: null,
            },
            {
                via: "LINKED_GOAL",
                recordType: "LOAN",
                recordName: "TATA CAPITAL LIMITED (Term)",
                throughName: "Netedge Technology 3999",
                entityId: "ent-netedge",
                entityName: "Netedge Technology",
            },
            {
                via: "LINKED_GOAL",
                recordType: "LOAN",
                recordName: "TATA CAPITAL LIMITED (Term)",
                throughName: "Netedge Technology 3999",
                entityId: "ent-netedge",
                entityName: "Netedge Technology",
            },
        ]);

        expect(hints.map(h => h.text)).toEqual([
            'Linked goal\'s loan "TATA CAPITAL LIMITED (Term)" (repayment account "Netedge Technology 3999") belongs to Netedge Technology.',
            'Component category "Groceries" has no Business Entity assigned.',
        ]);
        expect(hints.some(h => /personal/i.test(h.text))).toBe(false);
    });
});
