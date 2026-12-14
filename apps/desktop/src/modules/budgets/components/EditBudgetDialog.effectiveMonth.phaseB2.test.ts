import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

// ---------------------------------------------------------------------
// Phase B2 - Edit Budget's effective-month selection (source guards; the
// project has no component-rendering test setup). What the selection
// resolves to is covered by services/budgetChangePlanner.phaseB2.test.ts.
// ---------------------------------------------------------------------

const source = readFileSync(
    join(process.cwd(), "src/modules/budgets/components/EditBudgetDialog.tsx"),
    "utf8"
).replace(/\r\n/g, "\n");

describe("B2 - Edit Budget effective-month selection", () => {
    it("offers a month picker and sends the selection with the request", () => {
        expect(source).toContain('type="month"');
        expect(source).toMatch(/"mode" \| "identityMode" \| "successorStart" \| "effectiveMonth"/);
        expect(source).toMatch(/effectiveMonth:\s*event\.target\.value \|\| undefined/);
    });

    it("shows the resolved effective period and that earlier periods keep their values", () => {
        expect(source).toContain("describeBudgetEffectivePeriod(");
        expect(source).toContain("Earlier periods keep their existing values.");
    });

    it("defaults to the current period and keeps Correct All History a separate, non-default choice", () => {
        expect(source).toContain('const [choice, setChoice] = useState<Choice>({\n        mode: "default",\n    });');
        expect(source).toContain("From a selected period (default: the current period)");
        expect(source).toContain('title="Correct All History"');
    });

    it("keeps a selected month when the change is reviewed again", () => {
        expect(source).toMatch(/const initialChoice: Choice = \{\s*mode: "default",\s*effectiveMonth: choice\.effectiveMonth,\s*\};/);
    });
});
