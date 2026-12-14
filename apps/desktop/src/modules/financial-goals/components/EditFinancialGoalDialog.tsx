import { useEffect, useState } from "react";

import {
    FinancialGoalForm,
} from "./FinancialGoalForm";

import type {
    FinancialGoal,
    UpdateFinancialGoalRequest,
} from "../types";

interface EditFinancialGoalDialogProps {
    open: boolean;
    goal: FinancialGoal | null;
    onClose: () => void;
    onUpdate: (
        request: UpdateFinancialGoalRequest
    ) => Promise<void>;
}

export function EditFinancialGoalDialog({
    open,
    goal,
    onClose,
    onUpdate,
}: EditFinancialGoalDialogProps) {
    const [submitting, setSubmitting] =
        useState(false);
    const [saveError, setSaveError] = useState<
        string | null
    >(null);

    // A previous goal's save error must not show on the next one.
    useEffect(() => {
        setSaveError(null);
    }, [open, goal?.id]);

    if (!open || !goal) {
        return null;
    }

    const handleSubmit = async (
        request:
            | Parameters<
                  typeof FinancialGoalForm
              >[0]["onSubmit"] extends (
                  values: infer T
              ) => Promise<void>
                ? T
                : never
    ) => {
        if (!("id" in request)) {
            return;
        }

        setSubmitting(true);
        setSaveError(null);

        try {
            await onUpdate(request);
            onClose();
        } catch (error) {
            // Keep the dialog (and the user's edits) open and say why.
            // Tauri/database errors usually arrive as plain strings.
            setSaveError(
                error instanceof Error && error.message
                    ? error.message
                    : typeof error === "string" && error.trim()
                      ? error
                      : "The goal could not be saved. Please try again."
            );
        } finally {
            setSubmitting(false);
        }
    };

    return (
        <div
            className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/40 p-4"
            role="dialog"
            aria-modal="true"
            aria-labelledby="edit-financial-goal-title"
        >
            <div className="flex max-h-[90vh] w-full max-w-3xl flex-col overflow-hidden rounded-2xl bg-white shadow-2xl">
                <div className="shrink-0 border-b border-slate-100 px-6 py-5">
                    <div className="flex items-center justify-between">
                        <div>
                            <h2
                                id="edit-financial-goal-title"
                                className="text-xl font-bold text-slate-900"
                            >
                                Edit Financial Goal
                            </h2>

                            <p className="mt-1 text-sm text-slate-500">
                                Update your financial goal details.
                            </p>
                        </div>

                        <button
                            type="button"
                            onClick={onClose}
                            disabled={submitting}
                            aria-label="Close"
                            className="flex h-9 w-9 items-center justify-center rounded-lg text-xl text-slate-400 hover:bg-slate-100 hover:text-slate-700 disabled:opacity-50"
                        >
                            ×
                        </button>
                    </div>
                </div>

                <div className="min-h-0 flex-1 overflow-y-auto p-6">
                    {saveError && (
                        <p
                            role="alert"
                            className="mb-5 rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700"
                        >
                            Couldn't save changes: {saveError}
                        </p>
                    )}

                    <FinancialGoalForm
                        initialGoal={goal}
                        onSubmit={handleSubmit}
                        onCancel={onClose}
                        submitting={submitting}
                    />
                </div>
            </div>
        </div>
    );
}
