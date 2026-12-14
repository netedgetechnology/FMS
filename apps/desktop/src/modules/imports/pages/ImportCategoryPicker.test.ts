import { readFileSync } from "node:fs";
import path from "node:path";

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { describe, expect, it } from "vitest";

import type { NormalizedTransactionCandidate } from "@financeos/import-engine";

import type {
    BaseFinanceScope,
    Category,
    CategoryContextMapping,
} from "@/modules/categories/types";
import {
    SEEDED_ACTIVE_PAYMENT_TYPE_OPTIONS,
    SEEDED_PAYMENT_TYPE_LIST,
} from "@/modules/payment-types/testing/seededPaymentTypes";

import {
    enrichCandidatesWithLearnedRulesDetailed,
    type TransactionPatternRuleStore,
} from "../services/ImportService";
import { learningKeyForCandidate } from "../services/learningKey";
import {
    decodeDraftState,
    encodeDraftState,
    type ImportDraftState,
} from "./importDraft";
import {
    applyCategoryToMatchingRows,
    applyPreviewOverrides,
    createEmptyPreviewOverrides,
} from "./ImportsPage";
import {
    UNAVAILABLE_CATEGORY_LABEL,
    UNCATEGORIZED_OPTION_LABEL,
    UNCATEGORIZED_OPTION_VALUE,
    backToImportCategoryTypes,
    filterImportCategoryItems,
    groupImportCategoryOptions,
    importCategoryGroupFor,
    importCategoryGroupOrder,
    importCategoryPickerKeyDown,
    initialImportCategoryPickerView,
    resolveImportCategoryGroups,
    resolveImportCategoryOptions,
    visibleImportCategoryItems,
    withImportCategoryQuery,
    withRowCategory,
    type ImportCategoryOption,
    type ImportCategoryPickerGroup,
    type ImportCategoryPickerView,
} from "./importCategoryOptions";
import {
    ImportCategoryPicker,
    ImportCategoryPickerPanel,
    importCategoryChange,
    importCategoryTriggerLabel,
} from "./ImportCategoryPicker";
import {
    ImportPreviewRow,
    type ImportPreviewRowProps,
} from "./ImportPreviewRow";

// ---------------------------------------------------------------------
// Import Preview - two-level Category picker (Income / Expense / Transfer
// / Other -> categories). A UI-only regrouping of the row's existing
// options: same values (a category id or "" = No category), same
// filtering, same propagation / undo / learning / draft handling.
//
// vitest runs with environment "node" (no DOM), so the picker's behavior
// is tested through its pure model (importCategoryOptions) and its markup
// through renderToStaticMarkup.
// ---------------------------------------------------------------------

function category(
    id: string,
    name: string,
    categoryType: Category["categoryType"],
    overrides: Partial<Category> = {}
): Category {
    return {
        id,
        parentId: null,
        name,
        categoryType,
        financeScope: "BOTH",
        businessEntityId: null,
        description: null,
        isActive: true,
        createdAt: "",
        updatedAt: "",
        ...overrides,
    };
}

function mapping(
    overrides: Partial<CategoryContextMapping>
): CategoryContextMapping {
    return {
        id: "map-1",
        categoryId: "",
        accountId: null,
        businessEntityId: null,
        categoryType: "INCOME",
        isActive: true,
        createdAt: "",
        updatedAt: "",
        ...overrides,
    };
}

const categories: Category[] = [
    category("cat-interest", "Interest Income", "INCOME"),
    category("cat-salary", "Salary", "EXPENSE"),
    category("cat-food", "Food & Dining", "EXPENSE", { financeScope: "PERSONAL" }),
    category("cat-hosting", "Web Hosting", "EXPENSE", { financeScope: "BUSINESS" }),
    // Names are never used for grouping: these are ordinary Expense
    // categories, whatever they are called.
    category("cat-interacct", "Inter-account Transfer", "EXPENSE"),
    category("cat-uncat", "Uncategorized", "EXPENSE"),
    category("cat-bank", "Bank Transfer", "TRANSFER"),
    category("cat-repay", "Loan Principal Repayment", "TRANSFER", { transferDirection: "OUT" }),
    category("cat-draw", "Loan Principal Drawdown", "TRANSFER", { transferDirection: "IN" }),
    category("cat-old", "Old Income", "INCOME", { isActive: false }),
];

const account = { id: "acct-1", businessEntityId: "be-1" };

const options = (
    direction: NormalizedTransactionCandidate["type"],
    extra: {
        mappings?: CategoryContextMapping[];
        scope?: BaseFinanceScope | null;
        account?: typeof account | null;
    } = {}
) =>
    resolveImportCategoryOptions({
        categories,
        mappings: extra.mappings ?? [],
        account: extra.account === undefined ? account : extra.account,
        direction,
        scope: extra.scope ?? null,
    });

const idsIn = (
    groups: readonly ImportCategoryPickerGroup[],
    group: string
) => groups.find(item => item.group === group)?.items.map(item => item.value);

const salaryIncomeForAccount = mapping({
    categoryId: "cat-salary",
    accountId: "acct-1",
    categoryType: "INCOME",
});

describe("grouping by effective category type", () => {
    it("an account mapping moves a category into its effective group", () => {
        const withMapping = groupImportCategoryOptions(
            options("income", { mappings: [salaryIncomeForAccount] }),
            "income"
        );
        expect(idsIn(withMapping, "income")).toContain("cat-salary");
        expect(idsIn(withMapping, "expense")).not.toContain("cat-salary");

        // No mapping -> its own default type (Expense).
        const plain = groupImportCategoryOptions(options("income"), "income");
        expect(idsIn(plain, "expense")).toContain("cat-salary");
        expect(idsIn(plain, "income")).not.toContain("cat-salary");
    });

    it("a mapping for a different account does not regroup anything", () => {
        const groups = groupImportCategoryOptions(
            options("income", {
                mappings: [mapping({ categoryId: "cat-salary", accountId: "other", categoryType: "INCOME" })],
            }),
            "income"
        );
        expect(idsIn(groups, "expense")).toContain("cat-salary");
    });

    it("a business-entity mapping regroups for an account of that entity", () => {
        const groups = groupImportCategoryOptions(
            options("income", {
                mappings: [mapping({ categoryId: "cat-salary", businessEntityId: "be-1", categoryType: "INCOME" })],
            }),
            "income"
        );
        expect(idsIn(groups, "income")).toContain("cat-salary");
    });

    it("a TRANSFER category is always Transfer, even with an Income/Expense mapping", () => {
        const opts = options("expense", {
            mappings: [mapping({ categoryId: "cat-bank", accountId: "acct-1", categoryType: "EXPENSE" })],
        });
        expect(opts.find(o => o.id === "cat-bank")?.group).toBe("transfer");
        expect(importCategoryGroupFor({ categoryType: "TRANSFER" }, "EXPENSE")).toBe("transfer");
    });

    it("never groups by name: 'Inter-account Transfer' and 'Uncategorized' stay Expense", () => {
        const groups = groupImportCategoryOptions(options("expense"), "expense");
        expect(idsIn(groups, "expense")).toEqual(
            expect.arrayContaining(["cat-interacct", "cat-uncat"])
        );
        expect(idsIn(groups, "transfer")).not.toContain("cat-interacct");
        expect(idsIn(groups, "other")).toEqual([UNCATEGORIZED_OPTION_VALUE]);
    });

    it("resolveImportCategoryGroups covers every loaded category, inactive ones included", () => {
        const groups = resolveImportCategoryGroups({
            categories,
            mappings: [salaryIncomeForAccount],
            account,
        });
        expect(groups.get("cat-salary")).toBe("income");
        expect(groups.get("cat-old")).toBe("income");
        expect(groups.get("cat-repay")).toBe("transfer");
        expect(groups.size).toBe(categories.length);
    });
});

describe("Level 1 - all four groups, counts and order", () => {
    it("always offers Income / Expense / Transfer / Other, even when a group is empty", () => {
        const groups = groupImportCategoryOptions([], "expense");
        expect(groups.map(g => g.label)).toEqual(["Expense", "Income", "Transfer", "Other"]);
        expect(groups.map(g => g.items.length)).toEqual([0, 0, 0, 1]);
    });

    it("puts the row direction's group first; Other is always last", () => {
        expect(importCategoryGroupOrder("income")).toEqual(["income", "expense", "transfer", "other"]);
        expect(importCategoryGroupOrder("expense")).toEqual(["expense", "income", "transfer", "other"]);
        expect(importCategoryGroupOrder("transfer")).toEqual(["transfer", "income", "expense", "other"]);
        // A memo line with no direction keeps the usual order.
        expect(importCategoryGroupOrder(null)).toEqual(["income", "expense", "transfer", "other"]);
    });

    it("counts each group's entries (Other counts No category)", () => {
        const groups = groupImportCategoryOptions(options("expense"), "expense");
        const count = (group: string) => groups.find(g => g.group === group)?.items.length;

        // Debit row: Expense 5, Income 1 (Interest - a soft default never
        // hides it), Transfer 2 (Bank + Repayment OUT; Drawdown IN is a
        // Credit-only transfer), Other 1 (No category).
        expect(count("expense")).toBe(5);
        expect(count("income")).toBe(1);
        expect(count("transfer")).toBe(2);
        expect(count("other")).toBe(1);
    });

    it("Other holds only No category plus an unknown / deleted current category", () => {
        const rowOptions = withRowCategory(options("expense"), "deleted-id", categories, false);
        const groups = groupImportCategoryOptions(rowOptions, "expense");
        const other = groups.find(g => g.group === "other")!;

        expect(other.items).toEqual([
            { value: "", label: "No category", unavailable: false },
            { value: "deleted-id", label: UNAVAILABLE_CATEGORY_LABEL, unavailable: true },
        ]);
    });
});

describe("existing direction / transfer / scope rules are unchanged", () => {
    it("a category whose default type differs from the row's direction stays selectable", () => {
        // Income-default on a Debit row, Expense-default on a Credit row.
        expect(options("expense").map(o => o.id)).toContain("cat-interest");
        expect(options("income").map(o => o.id)).toContain("cat-food");
    });

    it("a directional Transfer category only fits rows of its side", () => {
        expect(options("income").map(o => o.id)).not.toContain("cat-repay");
        expect(options("income").map(o => o.id)).toContain("cat-draw");
        expect(options("expense").map(o => o.id)).not.toContain("cat-draw");
        expect(options("expense").map(o => o.id)).toContain("cat-repay");
    });

    it("a category locked to the opposite direction stays hidden", () => {
        const opts = options("expense", { mappings: [salaryIncomeForAccount] });
        expect(opts.map(o => o.id)).not.toContain("cat-salary");
    });

    it("the same option ids, in the same order, as before - grouping only adds a group", () => {
        const opts = options("expense");
        expect(opts.map(o => o.id)).toEqual([
            "cat-interest", "cat-salary", "cat-food", "cat-hosting",
            "cat-interacct", "cat-uncat", "cat-bank", "cat-repay",
        ]);
        expect(opts.every(o => o.unavailable === false)).toBe(true);
    });

    it("Personal / Business / no scope filter inside every group", () => {
        const personal = groupImportCategoryOptions(options("expense", { scope: "PERSONAL" }), "expense");
        const business = groupImportCategoryOptions(options("expense", { scope: "BUSINESS" }), "expense");
        const none = groupImportCategoryOptions(options("expense", { scope: null }), "expense");

        expect(idsIn(personal, "expense")).toContain("cat-food");
        expect(idsIn(personal, "expense")).not.toContain("cat-hosting");
        expect(idsIn(business, "expense")).toContain("cat-hosting");
        expect(idsIn(business, "expense")).not.toContain("cat-food");
        expect(idsIn(none, "expense")).toEqual(expect.arrayContaining(["cat-food", "cat-hosting"]));
    });
});

describe("unavailable categories", () => {
    it("an out-of-scope current category is shown, marked, in its effective group", () => {
        const groups = resolveImportCategoryGroups({ categories, mappings: [], account });
        const rowOptions = withRowCategory(
            options("expense", { scope: "PERSONAL" }), "cat-hosting", categories, false, groups
        );

        expect(rowOptions[0]).toEqual({
            id: "cat-hosting", name: "Web Hosting (unavailable)", unavailable: true, group: "expense",
        });
    });

    it("a current category locked to the other direction appears in its EFFECTIVE group", () => {
        const groups = resolveImportCategoryGroups({ categories, mappings: [salaryIncomeForAccount], account });
        const rowOptions = withRowCategory(
            options("expense", { mappings: [salaryIncomeForAccount] }), "cat-salary", categories, false, groups
        );

        expect(rowOptions[0]).toMatchObject({ id: "cat-salary", unavailable: true, group: "income" });
    });

    it("an inactive current category falls back to its stored type without group info", () => {
        expect(withRowCategory(options("expense"), "cat-old", categories, false)[0].group).toBe("income");
    });

    it("nothing is fabricated while categories are still loading", () => {
        expect(withRowCategory(options("expense"), "deleted-id", [], true)).toEqual(options("expense"));
    });
});

describe("Level 2 - search", () => {
    const items = [
        { value: "a", label: "Food & Dining", unavailable: false },
        { value: "b", label: "Fuel", unavailable: false },
        { value: "c", label: "Office Supplies", unavailable: false },
    ];

    it("is case-insensitive and matches every typed word", () => {
        expect(filterImportCategoryItems(items, "FOOD").map(i => i.value)).toEqual(["a"]);
        expect(filterImportCategoryItems(items, "fu").map(i => i.value)).toEqual(["b"]);
        expect(filterImportCategoryItems(items, "dining food").map(i => i.value)).toEqual(["a"]);
        expect(filterImportCategoryItems(items, "f").map(i => i.value)).toEqual(["a", "b", "c"]);
    });

    it("an empty query shows the whole group; no match shows none", () => {
        expect(filterImportCategoryItems(items, "  ")).toEqual(items);
        expect(filterImportCategoryItems(items, "rent")).toEqual([]);
    });

    it("typing highlights the first match and only filters the current group", () => {
        const groups = groupImportCategoryOptions(options("expense"), "expense");
        let view = initialImportCategoryPickerView(groups, "cat-hosting");
        expect(view).toMatchObject({ level: "group", group: "expense" });

        view = withImportCategoryQuery(view, "transfer");
        expect(view).toMatchObject({ query: "transfer", active: 0 });
        // Only the Expense group's "Inter-account Transfer" - never the
        // Transfer group's entries.
        expect(visibleImportCategoryItems(groups, view).map(i => i.value)).toEqual(["cat-interacct"]);
    });
});

describe("opening the picker", () => {
    const groups = groupImportCategoryOptions(
        withRowCategory(options("expense"), "deleted-id", categories, false),
        "expense"
    );

    it("opens directly in the existing category's group, on that category", () => {
        expect(initialImportCategoryPickerView(groups, "cat-repay")).toEqual({
            level: "group", group: "transfer", query: "", active: 1,
        });
        expect(initialImportCategoryPickerView(groups, "cat-interest")).toMatchObject({ group: "income" });
    });

    it("an unknown / deleted current category opens in Other", () => {
        expect(initialImportCategoryPickerView(groups, "deleted-id")).toEqual({
            level: "group", group: "other", query: "", active: 1,
        });
    });

    it("No category - or a value not yet known (loading) - opens at Level 1 on the first group", () => {
        expect(initialImportCategoryPickerView(groups, "")).toEqual({ level: "types", active: 0 });
        expect(initialImportCategoryPickerView(groups, "not-loaded")).toEqual({ level: "types", active: 0 });
    });
});

describe("keyboard", () => {
    // Debit row: Expense, Income, Transfer, Other.
    const groups = groupImportCategoryOptions(options("expense"), "expense");
    const key = (view: ImportCategoryPickerView, k: string, value = "") =>
        importCategoryPickerKeyDown(groups, view, k, value);

    it("Level 1: Up / Down wrap, Home / End jump", () => {
        expect(key({ level: "types", active: 0 }, "ArrowDown").view).toEqual({ level: "types", active: 1 });
        expect(key({ level: "types", active: 3 }, "ArrowDown").view).toEqual({ level: "types", active: 0 });
        expect(key({ level: "types", active: 0 }, "ArrowUp").view).toEqual({ level: "types", active: 3 });
        expect(key({ level: "types", active: 2 }, "Home").view).toEqual({ level: "types", active: 0 });
        expect(key({ level: "types", active: 0 }, "End").view).toEqual({ level: "types", active: 3 });
    });

    it("Level 1: Up / Down skip an empty group", () => {
        const sparse = groupImportCategoryOptions(
            options("expense").filter(o => o.group !== "income"),
            "expense"
        );
        expect(importCategoryPickerKeyDown(sparse, { level: "types", active: 0 }, "ArrowDown", "").view)
            .toEqual({ level: "types", active: 2 });
    });

    it("Level 1: Enter, Space and Right open the highlighted group", () => {
        for (const k of ["Enter", " ", "ArrowRight"]) {
            const result = key({ level: "types", active: 2 }, k);
            expect(result.view).toEqual({ level: "group", group: "transfer", query: "", active: 0 });
            expect(result.select).toBeUndefined();
        }
    });

    it("Level 1: an empty group does not open, and choosing a type alone never selects anything", () => {
        const empty = groupImportCategoryOptions([], "expense");
        const result = importCategoryPickerKeyDown(empty, { level: "types", active: 0 }, "Enter", "");
        expect(result.view).toEqual({ level: "types", active: 0 });
        expect(result.select).toBeUndefined();
    });

    it("Level 1: opening the current category's group highlights it", () => {
        expect(key({ level: "types", active: 2 }, "Enter", "cat-repay").view).toMatchObject({ active: 1 });
    });

    it("Level 2: Up / Down wrap over the visible entries; Enter chooses the highlighted one", () => {
        const view: ImportCategoryPickerView = { level: "group", group: "transfer", query: "", active: 0 };
        expect(key(view, "ArrowDown").view).toMatchObject({ active: 1 });
        expect(key({ ...view, active: 1 }, "ArrowDown").view).toMatchObject({ active: 0 });
        expect(key(view, "ArrowUp").view).toMatchObject({ active: 1 });
        expect(key(view, "End").view).toMatchObject({ active: 1 });
        expect(key({ ...view, active: 1 }, "Enter").select).toBe("cat-repay");
    });

    it("Level 2: Enter on No category chooses \"\"", () => {
        expect(key({ level: "group", group: "other", query: "", active: 0 }, "Enter").select).toBe("");
    });

    it("Level 2: Enter with no matches chooses nothing", () => {
        const result = key({ level: "group", group: "expense", query: "zzz", active: 0 }, "Enter");
        expect(result).toMatchObject({ handled: true });
        expect(result.select).toBeUndefined();
    });

    it("Level 2: Backspace on an empty search goes Back, on the group just left", () => {
        const view: ImportCategoryPickerView = { level: "group", group: "transfer", query: "", active: 1 };
        expect(key(view, "Backspace").view).toEqual({ level: "types", active: 2 });
        expect(backToImportCategoryTypes(groups, view)).toEqual({ level: "types", active: 2 });
        // While there is search text, Backspace edits it.
        expect(key({ ...view, query: "ba" }, "Backspace").handled).toBe(false);
    });

    it("Escape and other keys are left to the popover / search field", () => {
        expect(key({ level: "types", active: 0 }, "Escape").handled).toBe(false);
        expect(key({ level: "group", group: "expense", query: "", active: 0 }, "Escape").handled).toBe(false);
        expect(key({ level: "group", group: "expense", query: "", active: 0 }, "a").handled).toBe(false);
        expect(key({ level: "group", group: "expense", query: "", active: 0 }, "ArrowLeft").handled).toBe(false);
    });
});

describe("onChange contract - a category id, or \"\" for No category", () => {
    it("reports the chosen value, and nothing when it is already the row's value", () => {
        expect(importCategoryChange("", "cat-food")).toBe("cat-food");
        expect(importCategoryChange("cat-food", "")).toBe("");
        expect(importCategoryChange("cat-food", "cat-hosting")).toBe("cat-hosting");
        expect(importCategoryChange("cat-food", "cat-food")).toBeNull();
        expect(importCategoryChange("", "")).toBeNull();
    });

    it("No category is the same \"\" value the old Uncategorized option used", () => {
        expect(UNCATEGORIZED_OPTION_VALUE).toBe("");
        expect(UNCATEGORIZED_OPTION_LABEL).toBe("No category");
    });

    it("the row wires the picker to onCategoryChange(rowNumber, value)", () => {
        const rowSource = readFileSync(path.resolve(__dirname, "ImportPreviewRow.tsx"), "utf-8");
        expect(rowSource).toMatch(
            /onCategoryChange\(\s*candidate\.rowNumber,\s*value\s*\)/
        );
        expect(rowSource).toContain("onChange={handleCategoryChange}");
        expect(rowSource).toContain("disabled={importing}");
    });
});

describe("same-payee / same-direction copying and undo (unchanged)", () => {
    const row = (rowNumber: number, type: "income" | "expense", categoryId: string | null = null): NormalizedTransactionCandidate => ({
        rowNumber, transactionDate: "2026-09-10", payee: "ACME LTD", description: "NEFT/ACME LTD/",
        amount: 100, type, referenceNumber: null, externalTransactionId: null, transactionType: null,
        balance: null, branch: null, counterparty: null, notes: null, categoryId, rawData: {},
    });

    it("a picker choice copies to same-payee rows of the same direction only; re-choosing the original undoes it", () => {
        const base = [row(1, "expense"), row(2, "expense"), row(3, "income")];
        // A Level 2 choice is exactly a category id.
        const chosen = importCategoryChange("", "cat-food")!;
        let overrides = applyCategoryToMatchingRows(base, createEmptyPreviewOverrides(), 1, chosen);

        expect(applyPreviewOverrides(base, overrides).map(c => c.categoryId)).toEqual(["cat-food", "cat-food", null]);

        // Choosing the row's original value (No category) again is an
        // undo of the whole propagated edit - the existing behavior.
        overrides = applyCategoryToMatchingRows(base, overrides, 1, "");
        expect(overrides.categoryId.size).toBe(0);
        expect(applyPreviewOverrides(base, overrides).map(c => c.categoryId)).toEqual([null, null, null]);
    });

    it("No category chosen on a categorised row applies to that row only - it never propagates", () => {
        const base = [row(1, "expense", "cat-food"), row(2, "expense", "cat-food")];
        const overrides = applyCategoryToMatchingRows(base, createEmptyPreviewOverrides(), 1, importCategoryChange("cat-food", "")!);

        expect(applyPreviewOverrides(base, overrides).map(c => c.categoryId)).toEqual([null, "cat-food"]);
    });
});

describe("draft save / resume keeps manual choices", () => {
    it("a picker choice round-trips through the draft unchanged, and reopens in its group", () => {
        const overrides = createEmptyPreviewOverrides();
        overrides.categoryId.set(4, "cat-repay");
        overrides.categoryId.set(5, "");

        const state: ImportDraftState = {
            accountId: "acct-1",
            importType: "BANK_CSV",
            file: { name: "statement.csv", size: 10, lastModified: 1, fingerprint: null },
            mappingName: "",
            matchedMapping: null,
            overrides,
            selfLearningDisabledRows: new Map(),
            categoryScope: null,
            showAffectedRowsOnly: false,
        };

        const restored = decodeDraftState(JSON.parse(JSON.stringify(encodeDraftState(state))));

        expect(Array.from(restored.overrides.categoryId)).toEqual([[4, "cat-repay"], [5, ""]]);

        const groups = groupImportCategoryOptions(options("expense"), "expense");
        expect(initialImportCategoryPickerView(groups, restored.overrides.categoryId.get(4)!))
            .toMatchObject({ level: "group", group: "transfer" });
        expect(initialImportCategoryPickerView(groups, restored.overrides.categoryId.get(5)!))
            .toEqual({ level: "types", active: 0 });
    });

    it("the draft format stores only category ids - no picker state", () => {
        const draftSource = readFileSync(path.resolve(__dirname, "importDraft.ts"), "utf-8");
        expect(draftSource).not.toMatch(/ImportCategoryGroup|pickerView|categoryGroup/);
    });
});

describe("learned categories", () => {
    it("a learned category is shown on the closed picker and opens in its group", async () => {
        const base: NormalizedTransactionCandidate = {
            rowNumber: 2, transactionDate: "2026-09-10", payee: "Payee", description: "NEFT/DR/20001/HOSTCO/",
            amount: 100, type: "expense", referenceNumber: null, externalTransactionId: null, transactionType: null,
            balance: null, branch: null, counterparty: null, notes: null, categoryId: null, rawData: {},
        };
        const store: TransactionPatternRuleStore = {
            async findByAccountAndPattern(_accountId, pattern) {
                return pattern === learningKeyForCandidate(base)
                    ? { counterparty: "HostCo", type: null, notes: null, categoryId: "cat-hosting" }
                    : null;
            },
            async upsert() {
                throw new Error("preview must never write rules");
            },
        };

        const { candidates } = await enrichCandidatesWithLearnedRulesDetailed("acct-1", [base], store);
        expect(candidates[0].categoryId).toBe("cat-hosting");

        const rowOptions = withRowCategory(options("expense"), candidates[0].categoryId, categories, false);
        expect(importCategoryTriggerLabel(rowOptions, "cat-hosting", false).label).toBe("Web Hosting");
        expect(initialImportCategoryPickerView(groupImportCategoryOptions(rowOptions, "expense"), "cat-hosting"))
            .toMatchObject({ level: "group", group: "expense" });
    });
});

// ---------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------

const noop = () => {};

function renderPicker(extra: Partial<Parameters<typeof ImportCategoryPicker>[0]> = {}): string {
    return renderToStaticMarkup(
        createElement(ImportCategoryPicker, {
            value: "",
            options: options("expense"),
            direction: "expense",
            disabled: false,
            categoriesLoading: false,
            onChange: noop,
            ...extra,
        })
    ).replace(/<!-- -->/g, "");
}

describe("closed picker (trigger)", () => {
    it("is a button keeping aria-label=\"Category\", showing the current value", () => {
        const html = renderPicker({ value: "cat-food" });
        expect(html).toMatch(/^<button[^>]*aria-label="Category"/);
        expect(html).toContain(">Food &amp; Dining</span>");
        expect(html).toContain('title="Expense · Food &amp; Dining"');
        expect(html).toContain('aria-describedby="');
    });

    it("shows No category for a null category", () => {
        expect(renderPicker({ value: "" })).toContain(">No category</span>");
    });

    it("is disabled while importing", () => {
        expect(renderPicker({ disabled: true })).toMatch(/<button[^>]*\sdisabled=""/);
        expect(renderPicker({ disabled: false })).not.toMatch(/<button[^>]*\sdisabled=""/);
    });

    it("renders no list while closed - nothing per option per row", () => {
        const html = renderPicker({ value: "cat-food" });
        expect(html).not.toContain('role="option"');
        expect(html).not.toContain("<option");
        expect(html).not.toContain("Interest Income");
    });

    it("labels an unknown value as unavailable, or loading while categories load", () => {
        expect(importCategoryTriggerLabel([], "deleted-id", false)).toEqual({
            label: UNAVAILABLE_CATEGORY_LABEL, groupLabel: null, unavailable: true,
        });
        expect(importCategoryTriggerLabel([], "deleted-id", true).label).toBe("Loading categories…");
        const unavailable: ImportCategoryOption[] = [
            { id: "cat-x", name: "Old (unavailable)", unavailable: true, group: "income" },
        ];
        expect(importCategoryTriggerLabel(unavailable, "cat-x", false)).toEqual({
            label: "Old (unavailable)", groupLabel: "Income", unavailable: true,
        });
    });

    it("the popover is portalled (outside the scrolling preview table)", () => {
        const popover = readFileSync(path.resolve(__dirname, "../../../components/ui/popover.tsx"), "utf-8");
        expect(popover).toContain("<PopoverPrimitive.Portal>");
        const picker = readFileSync(path.resolve(__dirname, "ImportCategoryPicker.tsx"), "utf-8");
        expect(picker).toContain("<PopoverContent");
    });
});

function renderPanel(view: ImportCategoryPickerView, value = "", groups = groupImportCategoryOptions(options("expense"), "expense")): string {
    return renderToStaticMarkup(
        createElement(ImportCategoryPickerPanel, {
            groups, view, value, idPrefix: "p", onViewChange: noop, onSelect: noop,
        })
    ).replace(/<!-- -->/g, "");
}

describe("open picker - Level 1", () => {
    it("lists the four groups as a listbox with counts, direction's group first", () => {
        const html = renderPanel({ level: "types", active: 0 }, "cat-repay");

        expect(html).toContain('role="listbox"');
        expect(html).toContain('aria-activedescendant="p-type-0"');
        expect(html.match(/data-group="(\w+)"/g)).toEqual([
            'data-group="expense"', 'data-group="income"', 'data-group="transfer"', 'data-group="other"',
        ]);
        expect(html.match(/data-testid="import-category-group-count">(\d+)</g)?.map(m => m.replace(/\D/g, "")))
            .toEqual(["5", "1", "2", "1"]);
        // The current category's group is marked.
        expect(html).toMatch(/data-group="transfer"[^]*?\(current\)/);
    });

    it("an empty group is shown but disabled", () => {
        const html = renderPanel({ level: "types", active: 0 }, "", groupImportCategoryOptions([], "expense"));
        expect(html.match(/aria-disabled="true"/g)).toHaveLength(3);
    });
});

describe("open picker - Level 2", () => {
    it("has Back, a labelled search field and the group's categories, the current one selected", () => {
        const html = renderPanel({ level: "group", group: "transfer", query: "", active: 1 }, "cat-repay");

        expect(html).toContain('aria-label="Back to category types"');
        expect(html).toContain('aria-label="Search Transfer categories"');
        expect(html).toContain('role="combobox"');
        expect(html).toContain('aria-activedescendant="p-item-1"');
        expect(html).toMatch(/aria-selected="true" data-value="cat-repay"/);
        expect(html).toMatch(/aria-selected="false" data-value="cat-bank"/);
        expect(html).not.toContain("Food");
    });

    it("Other lists No category", () => {
        const html = renderPanel({ level: "group", group: "other", query: "", active: 0 }, "");
        expect(html).toMatch(/aria-selected="true" data-value=""[^>]*>[^]*?No category/);
    });

    it("marks an unavailable entry and explains an empty search", () => {
        const rowOptions = withRowCategory(options("expense"), "cat-old", categories, false);
        const groups = groupImportCategoryOptions(rowOptions, "expense");

        expect(renderPanel({ level: "group", group: "income", query: "", active: 0 }, "cat-old", groups))
            .toContain("Old Income (unavailable)");
        expect(renderPanel({ level: "group", group: "income", query: "zzz", active: 0 }, "cat-old", groups))
            .toContain("No matching categories.");
    });
});

describe("in the preview row", () => {
    function rowProps(candidate: NormalizedTransactionCandidate, extra: Partial<ImportPreviewRowProps> = {}): ImportPreviewRowProps {
        return {
            candidate, displayNumber: 1, hasErrors: false, isDuplicate: false, isTransfer: false,
            indicatorState: "blank", indicatorClickable: false, hasMatchedLearnedRule: false,
            importing: false, directionCategoryOptions: options(candidate.type), categories,
            categoriesLoading: false, paymentTypeOptions: SEEDED_ACTIVE_PAYMENT_TYPE_OPTIONS,
            paymentTypes: SEEDED_PAYMENT_TYPE_LIST, onToggleSelfLearning: noop, onPayeeCommit: noop,
            onTransactionTypeChange: noop, onCategoryChange: noop, onNotesCommit: noop,
            onViewDescription: noop, ...extra,
        };
    }

    const render = (p: ImportPreviewRowProps) =>
        renderToStaticMarkup(createElement("table", null, createElement("tbody", null, createElement(ImportPreviewRow, p))))
            .replace(/<!-- -->/g, "");

    const memoRow = (uncoded: boolean): NormalizedTransactionCandidate => ({
        rowNumber: 7, transactionDate: "2026-09-10", payee: "MEMO", description: "MEMO LINE",
        amount: 50, type: null, referenceNumber: null, externalTransactionId: null, transactionType: null,
        balance: null, branch: null, counterparty: null, notes: null, categoryId: null, rawData: {},
        statementCode: uncoded
            ? { code: "", meaning: null, memo: true, uncoded: true }
            : { code: "M", meaning: "Memo", memo: true },
    });

    it("the Category column is the picker; the Payment Type select is unchanged", () => {
        const html = render(rowProps({ ...memoRow(false), type: "expense", statementCode: null, categoryId: "cat-food" }));
        expect(html).toMatch(/<button[^>]*aria-label="Category"/);
        expect(html).toContain(">Food &amp; Dining</span>");
        expect(html).not.toMatch(/<select[^>]*aria-label="Category"/);
        // The Payment Type <select> is still there with its options.
        expect(html).toContain("<select");
        expect(html).toContain("<option");
    });

    it("the picker is disabled while importing", () => {
        const html = render(rowProps({ ...memoRow(false), type: "expense", statementCode: null }, { importing: true }));
        expect(html).toMatch(/<button[^>]*aria-label="Category"[^>]*disabled=""|<button[^>]*disabled=""[^>]*aria-label="Category"/);
    });

    for (const uncoded of [false, true]) {
        const kind = uncoded ? "uncoded" : "M-coded memo";

        it(`a skipped ${kind} line keeps its explanation, and its picker stays usable`, () => {
            const html = render(rowProps(memoRow(uncoded), { memoLine: "skipped" }));
            expect(html).toContain('data-memo-line="skipped"');
            expect(html).toContain(uncoded ? "Skipped - uncoded statement line." : "Skipped - statement memo line.");
            expect(html).toMatch(/<button[^>]*aria-label="Category"/);
            expect(html).toContain(">No category</span>");
        });

        it(`an included ${kind} line keeps its own Income/Expense choice next to the picker`, () => {
            const html = render(rowProps(memoRow(uncoded), { memoLine: "included" }));
            expect(html).toContain('aria-label="Income or Expense for this memo line"');
            expect(html).toMatch(/<button[^>]*aria-label="Category"/);
        });
    }

    it("a memo line with no direction gets the usual group order and every allowed category", () => {
        const groups = groupImportCategoryOptions(options(null), null);
        expect(groups.map(g => g.group)).toEqual(["income", "expense", "transfer", "other"]);
        // No direction -> no direction filtering, exactly as before.
        expect(idsIn(groups, "transfer")).toEqual(["cat-bank", "cat-repay", "cat-draw"]);
    });
});
