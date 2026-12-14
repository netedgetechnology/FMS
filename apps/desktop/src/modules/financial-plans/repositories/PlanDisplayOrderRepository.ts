import { Repository } from "@/core/database/engine/Repository";

import { PLAN_ORDER_SETTING_PREFIX } from "../services/planDisplayOrder";

/**
 * Manual Financial Plan display order, one app_settings row per order
 * section (value = JSON array of the section's plan ids). No financial
 * table is read or written here.
 */
export class PlanDisplayOrderRepository extends Repository {
    async getAll(): Promise<{ key: string; value: string | null }[]> {
        return await this.select<{ key: string; value: string | null }>(
            `
            SELECT key, value
            FROM app_settings
            WHERE substr(key, 1, ?) = ?
            `,
            [PLAN_ORDER_SETTING_PREFIX.length, PLAN_ORDER_SETTING_PREFIX]
        );
    }

    /**
     * Saves one section's complete order in a SINGLE statement, so it is
     * atomic: the section has either its old order or its new one, never
     * a partial mix. Other sections' rows are untouched.
     */
    async save(key: string, orderedIds: readonly string[]): Promise<void> {
        await this.execute(
            `
            INSERT INTO app_settings (key, value, value_type, updated_at)
            VALUES (?, ?, 'JSON', CURRENT_TIMESTAMP)
            ON CONFLICT(key) DO UPDATE SET
                value = excluded.value,
                value_type = excluded.value_type,
                updated_at = CURRENT_TIMESTAMP
            `,
            [key, JSON.stringify(orderedIds)]
        );
    }
}
