import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { insertionIndexFromPointer, keyboardTargetIndex, targetIndexForInsertion } from "./planRowReorder";

const rows = [
    { top: 0, bottom: 40 },
    { top: 40, bottom: 80 },
    { top: 80, bottom: 120 },
];

describe("row drag maths", () => {
    it("finds the insertion slot from the pointer against row midpoints", () => {
        expect(insertionIndexFromPointer(-50, rows)).toBe(0);
        expect(insertionIndexFromPointer(19, rows)).toBe(0);
        expect(insertionIndexFromPointer(21, rows)).toBe(1);
        expect(insertionIndexFromPointer(101, rows)).toBe(3);
        expect(insertionIndexFromPointer(5000, rows)).toBe(3);
        expect(insertionIndexFromPointer(10, [])).toBe(0);
    });
    it("turns a slot into the new index, or null when nothing moves", () => {
        expect(targetIndexForInsertion(1, 1)).toBeNull();
        expect(targetIndexForInsertion(1, 2)).toBeNull();
        expect(targetIndexForInsertion(0, 3)).toBe(2);
        expect(targetIndexForInsertion(2, 0)).toBe(0);
    });
    it("moves with arrow / Home / End keys and stops at the edges", () => {
        expect(keyboardTargetIndex("ArrowUp", 1, 3)).toBe(0);
        expect(keyboardTargetIndex("ArrowDown", 1, 3)).toBe(2);
        expect(keyboardTargetIndex("ArrowUp", 0, 3)).toBeNull();
        expect(keyboardTargetIndex("ArrowDown", 2, 3)).toBeNull();
        expect(keyboardTargetIndex("Home", 2, 3)).toBe(0);
        expect(keyboardTargetIndex("End", 0, 3)).toBe(2);
        expect(keyboardTargetIndex("Enter", 0, 3)).toBeNull();
        expect(keyboardTargetIndex("ArrowDown", 0, 1)).toBeNull();
    });
});

describe("Financial Plans page wiring (source guards)", () => {
    const page = readFileSync(join(process.cwd(), "src/modules/financial-plans/pages/FinancialPlansPage.tsx"), "utf8").replace(/\r\n/g, "\n");
    const form = readFileSync(join(process.cwd(), "src/modules/financial-plans/components/FinancialPlanForm.tsx"), "utf8");

    it("gives the Unclassified table no order section (no drag handles)", () => {
        const unclassified = page.slice(page.indexOf("view.unclassified.plans,"), page.indexOf("view.unclassified.plans,") + 200);
        expect(unclassified).toContain("{ assign: true }");
        expect(unclassified).not.toContain("orderSection");
        expect(page).toContain("orderSection: PERSONAL_ORDER_SECTION");
        expect(page).toContain("orderSection: businessOrderSection(group.entityId)");
    });
    it("only allows dragging when the table shows the whole section (not while searching)", () => {
        expect(page).toContain("const showsWholeSection = visible.length === groupPlans.length;");
        expect(page).toMatch(/enabled:\s*\n\s*showsWholeSection &&/);
    });
    it("adds no priority field to the plan form", () => {
        expect(form.toLowerCase()).not.toContain("priority");
    });
});
