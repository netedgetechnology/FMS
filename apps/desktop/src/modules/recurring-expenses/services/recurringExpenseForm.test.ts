import { describe, expect, it } from "vitest";

import type { Category } from "@/modules/categories/types";

import type { RecurringExpense } from "../types";

import {
    categoryAfterOwnershipChange,
    categoryOptions,
    emptyRecurringExpenseForm,
    expenseToFormValues,
    formToFields,
    formToInput,
    parseAmount,
    paymentAccountOptions,
    previewDueDates,
    recurringExpenseFormErrors,
    subcategoryOptions,
    type RecurringExpenseFormValues,
} from "./recurringExpenseForm";
import { recurringExpenseInputError } from "./RecurringExpenseService";

function valid(overrides: Partial<RecurringExpenseFormValues> = {}): RecurringExpenseFormValues {
    return {
        ...emptyRecurringExpenseForm("INR"),
        name: "Health insurance",
        financeType: "PERSONAL",
        expectedAmount: "25000",
        firstDueDate: "2027-01-15",
        frequency: "YEARLY",
        ...overrides,
    };
}

const create = { withSchedule: true };
const edit = { withSchedule: false };

function category(overrides: Partial<Category> & Pick<Category, "id" | "name">): Category {
    return {
        parentId: null,
        categoryType: "EXPENSE",
        financeScope: "BOTH",
        businessEntityId: null,
        description: null,
        isActive: true,
        createdAt: "",
        updatedAt: "",
        ...overrides,
    };
}

const CATEGORIES: Category[] = [
    category({ id: "ins", name: "Insurance" }),
    category({ id: "ins-health", name: "Health", parentId: "ins" }),
    category({ id: "ins-car", name: "Car", parentId: "ins", financeScope: "PERSONAL" }),
    category({ id: "groceries", name: "Groceries", financeScope: "PERSONAL" }),
    category({ id: "office", name: "Office", financeScope: "BUSINESS" }),
    category({ id: "acme-only", name: "Acme stock", financeScope: "BUSINESS", businessEntityId: "ent-a" }),
    category({ id: "salary", name: "Salary", categoryType: "INCOME" }),
    category({ id: "old", name: "Old", isActive: false }),
];

describe("recurringExpenseFormErrors", () => {
    it("accepts a complete form", () => {
        expect(recurringExpenseFormErrors(valid(), create)).toEqual({});
    });

    it("needs an explicit ownership, and an entity for Business", () => {
        expect(recurringExpenseFormErrors(valid({ financeType: "" }), create).financeType).toBe("Choose Personal or Business.");
        expect(recurringExpenseFormErrors(valid({ financeType: "BUSINESS" }), create).businessEntityId).toMatch(/Business Entity/);
        expect(recurringExpenseFormErrors(valid({ financeType: "BUSINESS", businessEntityId: "ent-a" }), create)).toEqual({});
    });

    it("refuses missing, zero, negative and malformed amounts", () => {
        for (const amount of ["", "0", "-5", "abc", "1.2.3", "1e5"]) {
            expect(recurringExpenseFormErrors(valid({ expectedAmount: amount }), create).expectedAmount, amount).toBeDefined();
        }
        expect(recurringExpenseFormErrors(valid({ expectedAmount: "1,25,000.50" }), create)).toEqual({});
    });

    it("checks the custom interval against the Phase 1 caps", () => {
        const custom = (value: string, unit: RecurringExpenseFormValues["customIntervalUnit"]) =>
            recurringExpenseFormErrors(valid({ frequency: "CUSTOM", customIntervalValue: value, customIntervalUnit: unit }), create).customIntervalValue;

        expect(custom("45", "DAY")).toBeUndefined();
        expect(custom("18", "MONTH")).toBeUndefined();
        expect(custom("0", "MONTH")).toBeDefined();
        expect(custom("2.5", "WEEK")).toBeDefined();
        expect(custom("51", "YEAR")).toBeDefined();
    });

    it("needs a first due date and an end date not before it", () => {
        expect(recurringExpenseFormErrors(valid({ firstDueDate: "" }), create).firstDueDate).toBeDefined();
        expect(recurringExpenseFormErrors(valid({ firstDueDate: "2027-02-30" }), create).firstDueDate).toBeDefined();
        expect(recurringExpenseFormErrors(valid({ endDate: "2027-01-14" }), create).endDate).toBeDefined();
        expect(recurringExpenseFormErrors(valid({ endDate: "2027-01-15" }), create)).toEqual({});
    });

    it("ignores the schedule fields on Edit", () => {
        expect(recurringExpenseFormErrors(valid({ firstDueDate: "", frequency: "CUSTOM", customIntervalValue: "0" }), edit)).toEqual({});
    });

    it("checks the reminder only while it is on", () => {
        const custom = (days: string, enabled = true) =>
            recurringExpenseFormErrors(valid({ reminderEnabled: enabled, reminderPreset: "CUSTOM", reminderCustomDays: days }), create)
                .reminderCustomDays;

        expect(custom("10")).toBeUndefined();
        expect(custom("0")).toBeDefined();
        expect(custom("366")).toBeDefined();
        expect(custom("")).toBeDefined();
        expect(custom("", false)).toBeUndefined();
    });

    it("needs a category before a sub-category", () => {
        expect(recurringExpenseFormErrors(valid({ subcategoryId: "ins-health" }), create).subcategoryId).toBeDefined();
    });
});

describe("formToFields / formToInput", () => {
    it("never keeps a Business Entity on a Personal expense", () => {
        expect(formToFields(valid({ businessEntityId: "ent-a" })).businessEntityId).toBeNull();
        expect(formToFields(valid({ financeType: "BUSINESS", businessEntityId: "ent-a" })).businessEntityId).toBe("ent-a");
    });

    it("trims text, parses the amount and keeps a disabled reminder's lead time", () => {
        const fields = formToFields(
            valid({ name: "  Rent ", description: " ", notes: " note ", expectedAmount: "1,200.50", reminderEnabled: false, reminderPreset: "15" })
        );

        expect(fields).toMatchObject({
            name: "Rent",
            description: null,
            notes: "note",
            expectedAmount: 1200.5,
            reminderEnabled: false,
            reminderDaysBefore: 15,
        });
    });

    it("produces input the service accepts, for presets and custom intervals", () => {
        expect(recurringExpenseInputError(formToInput(valid()))).toBeNull();
        expect(
            recurringExpenseInputError(formToInput(valid({ frequency: "CUSTOM", customIntervalValue: "45", customIntervalUnit: "DAY" })))
        ).toBeNull();
        expect(formToInput(valid())).toMatchObject({ frequency: "YEARLY", intervalValue: null, intervalUnit: null, endDate: null });
    });

    it("round-trips a saved expense, including a custom reminder", () => {
        const saved: RecurringExpense = {
            id: "re-1", name: "Software", description: "Seats", categoryId: "office", subcategoryId: null,
            expectedAmount: 1500, currencyId: "USD", financeType: "BUSINESS", businessEntityId: "ent-a",
            paymentAccountId: "acc-1", notes: null, frequency: "CUSTOM", intervalUnit: "WEEK", intervalValue: 2,
            firstDueDate: "2027-01-04", scheduleAnchorDate: "2027-01-04", scheduleAnchorSequence: 1, scheduleAnchorDay: null,
            endDate: "2027-12-31", status: "ACTIVE", pausedAt: null, reminderEnabled: true, reminderDaysBefore: 10,
            createdAt: "", updatedAt: "",
        };
        const values = expenseToFormValues(saved);

        expect(values).toMatchObject({ reminderPreset: "CUSTOM", reminderCustomDays: "10", customIntervalValue: "2", customIntervalUnit: "WEEK" });
        expect(formToFields(values)).toMatchObject({
            name: "Software", description: "Seats", categoryId: "office", expectedAmount: 1500, currencyId: "USD",
            financeType: "BUSINESS", businessEntityId: "ent-a", paymentAccountId: "acc-1", reminderEnabled: true, reminderDaysBefore: 10,
        });
        expect(expenseToFormValues({ ...saved, reminderDaysBefore: 7 }).reminderPreset).toBe("7");
    });

    it("parses only plain decimals", () => {
        expect(parseAmount("25000")).toBe(25000);
        expect(parseAmount(" 2,500.75 ")).toBe(2500.75);
        expect(Number.isNaN(parseAmount("-1"))).toBe(true);
        expect(Number.isNaN(parseAmount("Infinity"))).toBe(true);
    });
});

describe("previewDueDates", () => {
    it("counts from the first due date with calendar months (31 Jan -> 28 Feb -> 31 Mar)", () => {
        expect(previewDueDates(valid({ frequency: "MONTHLY", firstDueDate: "2027-01-31" }), 4)).toEqual([
            "2027-01-31", "2027-02-28", "2027-03-31", "2027-04-30",
        ]);
    });

    it("stops at the end date and handles custom intervals", () => {
        expect(previewDueDates(valid({ frequency: "QUARTERLY", firstDueDate: "2027-01-15", endDate: "2027-07-15" }), 4)).toEqual([
            "2027-01-15", "2027-04-15", "2027-07-15",
        ]);
        expect(previewDueDates(valid({ frequency: "CUSTOM", customIntervalValue: "45", customIntervalUnit: "DAY", firstDueDate: "2027-01-01" }), 3)).toEqual([
            "2027-01-01", "2027-02-15", "2027-04-01",
        ]);
    });

    it("shows nothing for an invalid rule or date", () => {
        expect(previewDueDates(valid({ firstDueDate: "" }), 4)).toEqual([]);
        expect(previewDueDates(valid({ frequency: "CUSTOM", customIntervalValue: "0" }), 4)).toEqual([]);
        expect(previewDueDates(valid({ endDate: "2026-01-01" }), 4)).toEqual([]);
    });
});

describe("category choices follow the ownership", () => {
    const ids = (options: { id: string }[]) => options.map(option => option.id);

    it("offers active top-level Expense categories in scope", () => {
        expect(ids(categoryOptions(CATEGORIES, "PERSONAL", ""))).toEqual(["groceries", "ins"]);
        expect(ids(categoryOptions(CATEGORIES, "BUSINESS", "ent-a"))).toEqual(["acme-only", "ins", "office"]);
        expect(ids(categoryOptions(CATEGORIES, "BUSINESS", "ent-b"))).toEqual(["ins", "office"]);
        expect(ids(categoryOptions(CATEGORIES, "", ""))).toEqual(["acme-only", "groceries", "ins", "office"]);
    });

    it("keeps a saved category that is no longer offered, marked unavailable", () => {
        const options = categoryOptions(CATEGORIES, "PERSONAL", "", "old");

        expect(options[0]).toEqual({ id: "old", label: "Old (unavailable)", unavailable: true });
    });

    it("offers the chosen category's sub-categories in scope", () => {
        expect(ids(subcategoryOptions(CATEGORIES, "ins", "PERSONAL", ""))).toEqual(["ins-car", "ins-health"]);
        expect(ids(subcategoryOptions(CATEGORIES, "ins", "BUSINESS", ""))).toEqual(["ins-health"]);
        expect(subcategoryOptions(CATEGORIES, "", "PERSONAL", "")).toEqual([]);
    });

    it("drops a category the new ownership can't use instead of silently keeping it", () => {
        expect(categoryAfterOwnershipChange(CATEGORIES, { categoryId: "groceries", subcategoryId: "" }, "BUSINESS", "")).toEqual({
            categoryId: "", subcategoryId: "",
        });
        expect(categoryAfterOwnershipChange(CATEGORIES, { categoryId: "ins", subcategoryId: "ins-car" }, "BUSINESS", "")).toEqual({
            categoryId: "ins", subcategoryId: "",
        });
        expect(categoryAfterOwnershipChange(CATEGORIES, { categoryId: "acme-only", subcategoryId: "" }, "BUSINESS", "ent-b")).toEqual({
            categoryId: "", subcategoryId: "",
        });
        expect(categoryAfterOwnershipChange(CATEGORIES, { categoryId: "ins", subcategoryId: "ins-health" }, "PERSONAL", "")).toEqual({
            categoryId: "ins", subcategoryId: "ins-health",
        });
    });
});

describe("paymentAccountOptions", () => {
    const accounts = [
        { id: "a1", name: "HDFC Savings", currencyId: "INR", isActive: true },
        { id: "a2", name: "Acme Current", currencyId: "INR", isActive: true, businessEntityName: "Acme" },
        { id: "a3", name: "Wise USD", currencyId: "USD", isActive: true },
        { id: "a4", name: "Closed", currencyId: "INR", isActive: false },
    ];

    it("lists active accounts in the expense's currency, with their entity", () => {
        expect(paymentAccountOptions(accounts, "INR")).toEqual([
            { id: "a2", label: "Acme Current · Acme", unavailable: false },
            { id: "a1", label: "HDFC Savings", unavailable: false },
        ]);
    });

    it("keeps the saved account, saying why it is not offered", () => {
        expect(paymentAccountOptions(accounts, "INR", "a3")[0]).toEqual({ id: "a3", label: "Wise USD (other currency)", unavailable: true });
        expect(paymentAccountOptions(accounts, "INR", "a4")[0]).toEqual({ id: "a4", label: "Closed (unavailable)", unavailable: true });
    });
});
