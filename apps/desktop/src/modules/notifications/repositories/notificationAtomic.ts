import { invoke } from "@tauri-apps/api/core";

import { EMPTY_NOTIFICATION_OUTCOME, type NotificationChange, type NotificationOutcome } from "../types";

// ---------------------------------------------------------------------
// Every notification write goes through ONE Rust command, in one database
// transaction (src-tauri/src/notifications.rs). The JS SQL pool cannot
// hold a transaction across calls - see recurringExpenseAtomic.ts.
// ---------------------------------------------------------------------

export const NOTIFICATIONS_REFUSED = "NOTIFICATIONS_REFUSED: ";

/** Applies a batch atomically. An empty batch writes nothing. */
export async function applyNotificationChanges(
    changes: readonly NotificationChange[]
): Promise<NotificationOutcome> {
    if (changes.length === 0) {
        return { ...EMPTY_NOTIFICATION_OUTCOME, created: [], reactivated: [] };
    }

    try {
        return await invoke<NotificationOutcome>("apply_notification_changes_atomic", {
            request: { changes },
        });
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const at = message.indexOf(NOTIFICATIONS_REFUSED);

        throw new Error(at >= 0 ? message.slice(at + NOTIFICATIONS_REFUSED.length) : message);
    }
}
