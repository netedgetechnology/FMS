import { Repository } from "@/core/database/engine/Repository";

import { PLAN_OWNERSHIP_SCHEMA_MISSING_MESSAGE } from "../constants/financialPlanOwnership";
import type {
    FinancialPlan,
    PlanFinanceType,
    UpdateFinancialPlanRequest,
} from "../types";

const BASE_COLUMNS = `
    id,
    name,
    plan_type AS planType,
    plan_category AS planCategory,
    plan_subcategory AS planSubcategory,
    period_type AS periodType,
    start_date AS startDate,
    end_date AS endDate,
    currency_id AS currencyId,
    target_amount AS targetAmount,
    goal_id AS goalId,
    notes,
    status,
    created_at AS createdAt,
    updated_at AS updatedAt
`;

// Migration 058 columns. A database without them (058 not applied yet)
// still reads every plan - as Unclassified - so the page keeps working.
const OWNERSHIP_COLUMNS = `,
    finance_type AS financeType,
    business_entity_id AS businessEntityId
`;

const OWNERSHIP_COLUMNS_MISSING = `,
    NULL AS financeType,
    NULL AS businessEntityId
`;

/** Thrown when ownership must be written but migration 058 is missing. */
export class PlanOwnershipSchemaMissingError extends Error {
    constructor() {
        super(PLAN_OWNERSHIP_SCHEMA_MISSING_MESSAGE);
        this.name = "PlanOwnershipSchemaMissingError";
    }
}

/** The ownership pair a write carries. */
export interface PlanOwnershipValues {
    financeType: PlanFinanceType | null;
    businessEntityId: string | null;
}

export class FinancialPlanRepository extends Repository {
    private ownershipColumns: Promise<boolean> | null = null;

    /**
     * Whether financial_plans has the migration-058 ownership columns.
     * Probed once per repository instance.
     */
    hasOwnershipColumns(): Promise<boolean> {
        if (!this.ownershipColumns) {
            this.ownershipColumns = this.select<{ name: string }>(
                `SELECT name FROM pragma_table_info('financial_plans')`
            ).then(columns => {
                const names = new Set(columns.map(column => column.name));
                return (
                    names.has("finance_type") &&
                    names.has("business_entity_id")
                );
            });
        }
        return this.ownershipColumns;
    }

    private async selectColumns(): Promise<string> {
        return (
            BASE_COLUMNS +
            ((await this.hasOwnershipColumns())
                ? OWNERSHIP_COLUMNS
                : OWNERSHIP_COLUMNS_MISSING)
        );
    }

    async getAll(): Promise<FinancialPlan[]> {
        return await this.select<FinancialPlan>(
            `
            SELECT
                ${await this.selectColumns()}
            FROM financial_plans
            WHERE deleted_at IS NULL
            ORDER BY start_date DESC, name
            `
        );
    }

    async getById(
        id: string
    ): Promise<FinancialPlan | null> {
        const rows = await this.select<FinancialPlan>(
            `
            SELECT
                ${await this.selectColumns()}
            FROM financial_plans
            WHERE id = ?
              AND deleted_at IS NULL
            `,
            [id]
        );

        return rows[0] ?? null;
    }

    async create(
        plan: FinancialPlan
    ): Promise<void> {
        if (!(await this.hasOwnershipColumns())) {
            throw new PlanOwnershipSchemaMissingError();
        }

        await this.execute(
            `
            INSERT INTO financial_plans
            (
                id,
                name,
                plan_type,
                plan_category,
                plan_subcategory,
                period_type,
                start_date,
                end_date,
                currency_id,
                target_amount,
                goal_id,
                finance_type,
                business_entity_id,
                notes,
                status,
                created_at,
                updated_at
            )
            VALUES
            (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            `,
            [
                plan.id,
                plan.name,
                plan.planType,
                plan.planCategory,
                plan.planSubcategory,
                plan.periodType,
                plan.startDate,
                plan.endDate,
                plan.currencyId,
                plan.targetAmount,
                plan.goalId,
                plan.financeType,
                plan.businessEntityId,
                plan.notes ?? null,
                plan.status,
                plan.createdAt,
                plan.updatedAt,
            ]
        );
    }

    /**
     * Full rewrite of a plan's editable fields, ownership included. On a
     * database without the ownership columns, a write that keeps the plan
     * Unclassified (both null) still succeeds - so archive / restore and
     * edits of unclassified plans keep working - while one that would
     * assign ownership is refused rather than silently dropped.
     */
    async update(
        plan: UpdateFinancialPlanRequest & PlanOwnershipValues
    ): Promise<void> {
        const withOwnership = await this.hasOwnershipColumns();

        if (
            !withOwnership &&
            (plan.financeType !== null ||
                plan.businessEntityId !== null)
        ) {
            throw new PlanOwnershipSchemaMissingError();
        }

        await this.execute(
            `
            UPDATE financial_plans
            SET
                name = ?,
                plan_type = ?,
                plan_category = ?,
                plan_subcategory = ?,
                period_type = ?,
                start_date = ?,
                end_date = ?,
                currency_id = ?,
                target_amount = ?,
                goal_id = ?,${
                    withOwnership
                        ? `
                finance_type = ?,
                business_entity_id = ?,`
                        : ""
                }
                notes = ?,
                status = ?,
                updated_at = CURRENT_TIMESTAMP
            WHERE id = ?
              AND deleted_at IS NULL
            `,
            [
                plan.name,
                plan.planType,
                plan.planCategory,
                plan.planSubcategory,
                plan.periodType,
                plan.startDate,
                plan.endDate ?? null,
                plan.currencyId,
                plan.targetAmount ?? null,
                plan.goalId ?? null,
                ...(withOwnership
                    ? [plan.financeType, plan.businessEntityId]
                    : []),
                plan.notes ?? null,
                plan.status,
                plan.id,
            ]
        );
    }

    /**
     * Assigns ownership ONLY - no other column (target, dates, currency,
     * goal, status, components, actuals) is touched.
     */
    async setOwnership(
        id: string,
        ownership: PlanOwnershipValues
    ): Promise<void> {
        if (!(await this.hasOwnershipColumns())) {
            throw new PlanOwnershipSchemaMissingError();
        }

        await this.execute(
            `
            UPDATE financial_plans
            SET
                finance_type = ?,
                business_entity_id = ?,
                updated_at = CURRENT_TIMESTAMP
            WHERE id = ?
              AND deleted_at IS NULL
            `,
            [
                ownership.financeType,
                ownership.businessEntityId,
                id,
            ]
        );
    }

    async delete(id: string): Promise<void> {
        await this.execute(
            `
            UPDATE financial_plans
            SET
                deleted_at = CURRENT_TIMESTAMP
            WHERE id = ?
              AND deleted_at IS NULL
            `,
            [id]
        );
    }
}
