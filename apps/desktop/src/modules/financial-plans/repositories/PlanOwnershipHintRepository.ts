import { Repository } from "@/core/database/engine/Repository";

/**
 * One record a plan is connected to, with that record's own Business
 * Entity (null when it has none). Read-only - used ONLY to show
 * non-binding hints in the Assign Ownership dialog. Never used to
 * classify a plan.
 */
export interface PlanOwnershipHintRow {
    /** PLAN_COMPONENT | LINKED_GOAL */
    via: "PLAN_COMPONENT" | "LINKED_GOAL";
    /** ACCOUNT | CATEGORY | LOAN | INVESTMENT */
    recordType: "ACCOUNT" | "CATEGORY" | "LOAN" | "INVESTMENT";
    recordName: string;
    /** For a LOAN: the repayment account the entity was read from. */
    throughName: string | null;
    entityId: string | null;
    entityName: string | null;
}

export class PlanOwnershipHintRepository extends Repository {
    async listForPlan(planId: string): Promise<PlanOwnershipHintRow[]> {
        return await this.select<PlanOwnershipHintRow>(
            `
            SELECT 'PLAN_COMPONENT' AS via, 'ACCOUNT' AS recordType,
                   a.name AS recordName, NULL AS throughName,
                   a.business_entity_id AS entityId, be.name AS entityName
            FROM financial_plan_components c
            JOIN accounts a ON a.id = c.account_id
            LEFT JOIN business_entities be ON be.id = a.business_entity_id AND be.deleted_at IS NULL
            WHERE c.plan_id = ? AND c.deleted_at IS NULL AND c.is_active = 1
              AND c.component_type = 'ACCOUNT'

            UNION ALL
            SELECT 'PLAN_COMPONENT', 'CATEGORY', cat.name, NULL,
                   cat.business_entity_id, be.name
            FROM financial_plan_components c
            JOIN categories cat ON cat.id = c.category_id
            LEFT JOIN business_entities be ON be.id = cat.business_entity_id AND be.deleted_at IS NULL
            WHERE c.plan_id = ? AND c.deleted_at IS NULL AND c.is_active = 1
              AND c.component_type = 'CATEGORY'

            UNION ALL
            SELECT 'PLAN_COMPONENT', 'LOAN', l.name, a.name,
                   a.business_entity_id, be.name
            FROM financial_plan_components c
            JOIN loans l ON l.id = c.loan_id
            LEFT JOIN accounts a ON a.id = l.account_id
            LEFT JOIN business_entities be ON be.id = a.business_entity_id AND be.deleted_at IS NULL
            WHERE c.plan_id = ? AND c.deleted_at IS NULL AND c.is_active = 1
              AND c.component_type = 'LOAN'

            UNION ALL
            SELECT 'PLAN_COMPONENT', 'INVESTMENT', i.name, NULL,
                   i.business_entity_id, be.name
            FROM financial_plan_components c
            JOIN investments i ON i.id = c.investment_id
            LEFT JOIN business_entities be ON be.id = i.business_entity_id AND be.deleted_at IS NULL
            WHERE c.plan_id = ? AND c.deleted_at IS NULL AND c.is_active = 1
              AND c.component_type = 'INVESTMENT'

            UNION ALL
            SELECT 'LINKED_GOAL', 'ACCOUNT', a.name, NULL,
                   a.business_entity_id, be.name
            FROM financial_plans p
            JOIN goal_account_links gl ON gl.goal_id = p.goal_id AND gl.deleted_at IS NULL AND gl.is_active = 1
            JOIN accounts a ON a.id = gl.account_id
            LEFT JOIN business_entities be ON be.id = a.business_entity_id AND be.deleted_at IS NULL
            WHERE p.id = ?

            UNION ALL
            SELECT 'LINKED_GOAL', 'CATEGORY', cat.name, NULL,
                   cat.business_entity_id, be.name
            FROM financial_plans p
            JOIN goal_category_links gl ON gl.goal_id = p.goal_id AND gl.deleted_at IS NULL AND gl.is_active = 1
            JOIN categories cat ON cat.id = gl.category_id
            LEFT JOIN business_entities be ON be.id = cat.business_entity_id AND be.deleted_at IS NULL
            WHERE p.id = ?

            UNION ALL
            SELECT 'LINKED_GOAL', 'LOAN', l.name, a.name,
                   a.business_entity_id, be.name
            FROM financial_plans p
            JOIN goal_loan_links gl ON gl.goal_id = p.goal_id AND gl.deleted_at IS NULL AND gl.is_active = 1
            JOIN loans l ON l.id = gl.loan_id
            LEFT JOIN accounts a ON a.id = l.account_id
            LEFT JOIN business_entities be ON be.id = a.business_entity_id AND be.deleted_at IS NULL
            WHERE p.id = ?

            UNION ALL
            SELECT 'LINKED_GOAL', 'INVESTMENT', i.name, NULL,
                   i.business_entity_id, be.name
            FROM financial_plans p
            JOIN goal_investment_links gl ON gl.goal_id = p.goal_id AND gl.deleted_at IS NULL AND gl.is_active = 1
            JOIN investments i ON i.id = gl.investment_id
            LEFT JOIN business_entities be ON be.id = i.business_entity_id AND be.deleted_at IS NULL
            WHERE p.id = ?
            `,
            [planId, planId, planId, planId, planId, planId, planId, planId]
        );
    }
}
