import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

import {
    businessEntityAfterFinanceTypeChange,
    planBusinessEntityOptions,
} from "./planOwnershipForm";

const entities = [
    { id: "ent-netedge", name: "Netedge Technology", isActive: true },
    { id: "ent-kelika", name: "Kelika Sports", isActive: true },
    { id: "ent-person", name: "Hardik Acharya", isActive: true },
    { id: "ent-old", name: "Old Ventures", isActive: false },
];

describe("planBusinessEntityOptions", () => {
    it("offers every active entity by name, loaded dynamically", () => {
        expect(planBusinessEntityOptions(entities).map(o => o.label)).toEqual([
            "Hardik Acharya",
            "Kelika Sports",
            "Netedge Technology",
        ]);
    });

    it("keeps the plan's saved entity even if it was deactivated later", () => {
        const options = planBusinessEntityOptions(entities, "ent-old");
        expect(options.find(o => o.id === "ent-old")).toEqual({
            id: "ent-old",
            label: "Old Ventures (inactive)",
            inactive: true,
        });
    });
});

describe("businessEntityAfterFinanceTypeChange", () => {
    it("Business -> Personal clears the entity (never silently retained)", () => {
        expect(businessEntityAfterFinanceTypeChange("BUSINESS", "PERSONAL", "ent-kelika")).toBe("");
    });

    it("Personal -> Business requires an explicit new choice", () => {
        expect(businessEntityAfterFinanceTypeChange("PERSONAL", "BUSINESS", "")).toBe("");
        expect(businessEntityAfterFinanceTypeChange("", "BUSINESS", "")).toBe("");
    });

    it("re-selecting Business keeps the current entity", () => {
        expect(businessEntityAfterFinanceTypeChange("BUSINESS", "BUSINESS", "ent-kelika")).toBe("ent-kelika");
    });
});

describe("source guards", () => {
    const read = (file: string) => readFileSync(path.resolve(__dirname, file), "utf-8");

    it("no Business Entity name is hardcoded in the plans module UI", () => {
        for (const file of [
            "FinancialPlanForm.tsx",
            "AssignPlanOwnershipDialog.tsx",
            "../pages/FinancialPlansPage.tsx",
            "../services/financialPlanOwnershipView.ts",
        ]) {
            expect(read(file)).not.toMatch(/Netedge|Kelika|Hardik/i);
        }
    });

    it("Edit opens with the saved ownership and an unclassified plan may stay unclassified", () => {
        const edit = read("EditFinancialPlanDialog.tsx");
        expect(edit).toContain('financeType: plan.financeType ?? ""');
        expect(edit).toContain('businessEntityId: plan.businessEntityId ?? ""');
        expect(edit).toMatch(/allowUnclassified=\{\s*plan\.financeType === null/);
        expect(read("AddFinancialPlanDialog.tsx")).not.toContain("allowUnclassified");
    });

    it("the Assign Ownership dialog starts with nothing selected", () => {
        const dialog = read("AssignPlanOwnershipDialog.tsx");
        expect(dialog).toContain('useState<PlanFinanceType | "">("")');
        expect(dialog).toContain('setFinanceType("");');
        expect(dialog).toContain('setEntityId("");');
    });
});
