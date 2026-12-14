import {
    memo,
    useEffect,
    useId,
    useMemo,
    useRef,
    useState,
    type KeyboardEvent,
    type RefObject,
} from "react";
import { Check, ChevronDown, ChevronLeft, ChevronRight, Search } from "lucide-react";

import type { NormalizedTransactionCandidate } from "@financeos/import-engine";

import {
    Popover,
    PopoverContent,
    PopoverTrigger,
} from "@/components/ui/popover";

import {
    IMPORT_CATEGORY_GROUP_LABELS,
    UNAVAILABLE_CATEGORY_LABEL,
    UNCATEGORIZED_OPTION_LABEL,
    UNCATEGORIZED_OPTION_VALUE,
    backToImportCategoryTypes,
    groupImportCategoryOptions,
    importCategoryGroupOfValue,
    importCategoryPickerKeyDown,
    initialImportCategoryPickerView,
    openImportCategoryGroup,
    visibleImportCategoryItems,
    withImportCategoryQuery,
    type ImportCategoryOption,
    type ImportCategoryPickerGroup,
    type ImportCategoryPickerView,
} from "./importCategoryOptions";

// ---------------------------------------------------------------------
// Import Preview - two-level Category picker.
//
// Level 1: Income / Expense / Transfer / Other (with counts; the row
// direction's group first). Level 2: that group's categories, with a
// search field and Back. Replaces the row's flat Category <select> with
// the SAME contract: `onChange` receives a category id, or "" for No
// category, and only when the choice differs from the current value
// (exactly when a <select> would fire onChange) - so the existing
// propagation, undo, learning and draft handling are unchanged.
//
// The grouping / search / keyboard model is pure (importCategoryOptions);
// this file is only its rendering. The list is built and mounted only
// while the popover is open, and the popover is portalled to <body> -
// outside the scrolling preview table.
// ---------------------------------------------------------------------

export interface ImportCategoryPickerProps {
    /** The row's category id, or "" for No category. */
    value: string;
    /** The row's options (resolveImportCategoryOptions + withRowCategory). */
    options: readonly ImportCategoryOption[];
    /** The row's Credit/Debit direction (its group is listed first). */
    direction: NormalizedTransactionCandidate["type"];
    disabled: boolean;
    categoriesLoading: boolean;
    onChange: (value: string) => void;
}

// What choosing an entry reports to onChange: the chosen value (a category
// id, or "" for No category) - or null, nothing, when it is the row's
// current value, exactly as a <select> fires no change for it. Choosing a
// Level 1 type alone never reaches here: only a Level 2 entry does.
export function importCategoryChange(
    current: string,
    next: string
): string | null {
    return next === current ? null : next;
}

// The closed trigger's text: the current category, No category, or -
// for an id not among the options - a loading / unavailable label.
export function importCategoryTriggerLabel(
    options: readonly ImportCategoryOption[],
    value: string,
    categoriesLoading: boolean
): { label: string; groupLabel: string | null; unavailable: boolean } {
    if (value === UNCATEGORIZED_OPTION_VALUE) {
        return {
            label: UNCATEGORIZED_OPTION_LABEL,
            groupLabel: IMPORT_CATEGORY_GROUP_LABELS.other,
            unavailable: false,
        };
    }

    const option = options.find(item => item.id === value);

    if (option) {
        return {
            label: option.name,
            groupLabel: IMPORT_CATEGORY_GROUP_LABELS[option.group],
            unavailable: option.unavailable,
        };
    }

    return {
        label: categoriesLoading
            ? "Loading categories…"
            : UNAVAILABLE_CATEGORY_LABEL,
        groupLabel: null,
        unavailable: !categoriesLoading,
    };
}

function ImportCategoryPickerComponent({
    value,
    options,
    direction,
    disabled,
    categoriesLoading,
    onChange,
}: ImportCategoryPickerProps) {
    const [open, setOpen] = useState(false);
    const [view, setView] = useState<ImportCategoryPickerView>({
        level: "types",
        active: 0,
    });
    const focusRef = useRef<HTMLElement | null>(null);
    const idPrefix = useId();

    // Built only while open - a closed picker renders just its trigger.
    const groups = useMemo(
        () =>
            open ? groupImportCategoryOptions(options, direction) : [],
        [open, options, direction]
    );

    // Keep keyboard focus on the current level's focus target (the type
    // list, or the search field) as the user moves between levels.
    useEffect(() => {
        if (open) {
            focusRef.current?.focus();
        }
    }, [open, view.level]);

    const trigger = importCategoryTriggerLabel(
        options,
        value,
        categoriesLoading
    );

    const choose = (next: string) => {
        const change = importCategoryChange(value, next);

        if (change !== null) {
            onChange(change);
        }

        setOpen(false);
    };

    return (
        <Popover
            open={open && !disabled}
            onOpenChange={next => {
                if (next) {
                    setView(
                        initialImportCategoryPickerView(
                            groupImportCategoryOptions(options, direction),
                            value
                        )
                    );
                }

                setOpen(next);
            }}
        >
            <PopoverTrigger
                aria-label="Category"
                aria-describedby={`${idPrefix}-value`}
                title={
                    trigger.groupLabel
                        ? `${trigger.groupLabel} · ${trigger.label}`
                        : trigger.label
                }
                disabled={disabled}
                data-testid="import-category-trigger"
                className="flex h-8 w-40 items-center justify-between gap-1 rounded-lg border border-slate-200 bg-white px-2 text-left text-sm text-slate-700 outline-none transition hover:border-slate-300 focus-visible:border-slate-400 disabled:cursor-not-allowed disabled:bg-slate-50 disabled:text-slate-400"
            >
                <span
                    id={`${idPrefix}-value`}
                    className={
                        "truncate" +
                        (trigger.unavailable ? " italic text-amber-700" : "")
                    }
                >
                    {trigger.label}
                </span>
                <ChevronDown
                    aria-hidden="true"
                    className="h-3.5 w-3.5 shrink-0 text-slate-400"
                />
            </PopoverTrigger>

            <PopoverContent
                align="start"
                initialFocus={focusRef}
                aria-label="Choose a category"
                className="w-72 gap-0 border border-slate-200 bg-white p-0 shadow-lg"
            >
                <ImportCategoryPickerPanel
                    groups={groups}
                    view={view}
                    value={value}
                    idPrefix={idPrefix}
                    focusRef={focusRef}
                    onViewChange={setView}
                    onSelect={choose}
                />
            </PopoverContent>
        </Popover>
    );
}

export const ImportCategoryPicker = memo(ImportCategoryPickerComponent);

export interface ImportCategoryPickerPanelProps {
    groups: readonly ImportCategoryPickerGroup[];
    view: ImportCategoryPickerView;
    value: string;
    idPrefix: string;
    focusRef?: RefObject<HTMLElement | null>;
    onViewChange: (view: ImportCategoryPickerView) => void;
    onSelect: (value: string) => void;
}

// The open popover's content for the current level - presentational only.
export function ImportCategoryPickerPanel({
    groups,
    view,
    value,
    idPrefix,
    focusRef,
    onViewChange,
    onSelect,
}: ImportCategoryPickerPanelProps) {
    const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
        const result = importCategoryPickerKeyDown(
            groups,
            view,
            event.key,
            value
        );

        if (!result.handled) {
            return;
        }

        event.preventDefault();

        if (result.select !== undefined) {
            onSelect(result.select);
        } else {
            onViewChange(result.view);
        }
    };

    // Keep the keyboard highlight in view in a long Level 2 list.
    const activeItemId =
        view.level === "group" ? `${idPrefix}-item-${view.active}` : null;

    useEffect(() => {
        if (activeItemId && typeof document !== "undefined") {
            document
                .getElementById(activeItemId)
                ?.scrollIntoView({ block: "nearest" });
        }
    }, [activeItemId]);

    const setFocus = (element: HTMLElement | null) => {
        if (focusRef) {
            focusRef.current = element;
        }
    };

    if (view.level === "types") {
        const currentGroup = importCategoryGroupOfValue(groups, value);
        const optionId = (index: number) => `${idPrefix}-type-${index}`;

        return (
            <div className="p-1.5">
                <div
                    id={`${idPrefix}-types-label`}
                    className="px-2 pb-1.5 pt-1 text-xs font-medium text-slate-500"
                >
                    Category type
                </div>

                <div
                    ref={setFocus}
                    role="listbox"
                    tabIndex={0}
                    aria-labelledby={`${idPrefix}-types-label`}
                    aria-activedescendant={optionId(view.active)}
                    onKeyDown={onKeyDown}
                    className="outline-none"
                    data-testid="import-category-types"
                >
                    {groups.map((group, index) => {
                        const empty = group.items.length === 0;
                        const active = index === view.active;

                        return (
                            <div
                                key={group.group}
                                id={optionId(index)}
                                role="option"
                                aria-selected={active}
                                aria-disabled={empty || undefined}
                                data-group={group.group}
                                onMouseDown={event => event.preventDefault()}
                                onClick={() => {
                                    if (!empty) {
                                        onViewChange(
                                            openImportCategoryGroup(
                                                groups,
                                                group.group,
                                                value
                                            )
                                        );
                                    }
                                }}
                                onMouseMove={() => {
                                    if (!empty && !active) {
                                        onViewChange({
                                            level: "types",
                                            active: index,
                                        });
                                    }
                                }}
                                className={
                                    "flex items-center justify-between rounded-md px-2 py-1.5 text-sm " +
                                    (empty
                                        ? "cursor-default text-slate-300"
                                        : "cursor-pointer text-slate-700") +
                                    (active && !empty ? " bg-slate-100" : "")
                                }
                            >
                                <span className="flex items-center gap-1.5">
                                    {group.label}
                                    {currentGroup === group.group && (
                                        <span className="text-[11px] font-normal text-slate-400">
                                            (current)
                                        </span>
                                    )}
                                </span>
                                <span className="flex items-center gap-1 text-xs text-slate-400">
                                    <span data-testid="import-category-group-count">
                                        {group.items.length}
                                    </span>
                                    <ChevronRight
                                        aria-hidden="true"
                                        className="h-3.5 w-3.5"
                                    />
                                </span>
                            </div>
                        );
                    })}
                </div>
            </div>
        );
    }

    const group = groups.find(item => item.group === view.group);
    const items = visibleImportCategoryItems(groups, view);
    const listId = `${idPrefix}-list`;
    const itemId = (index: number) => `${idPrefix}-item-${index}`;
    const label = group?.label ?? IMPORT_CATEGORY_GROUP_LABELS[view.group];

    return (
        <div className="flex flex-col">
            <div className="flex items-center gap-1 border-b border-slate-100 px-1.5 py-1.5">
                <button
                    type="button"
                    onClick={() =>
                        onViewChange(backToImportCategoryTypes(groups, view))
                    }
                    aria-label="Back to category types"
                    className="inline-flex h-7 items-center gap-0.5 rounded-md px-1.5 text-xs font-medium text-slate-600 hover:bg-slate-100"
                >
                    <ChevronLeft aria-hidden="true" className="h-3.5 w-3.5" />
                    Back
                </button>
                <span className="text-sm font-semibold text-slate-800">
                    {label}
                </span>
            </div>

            <div className="flex items-center gap-1.5 border-b border-slate-100 px-2.5">
                <Search aria-hidden="true" className="h-3.5 w-3.5 text-slate-400" />
                <input
                    ref={setFocus}
                    type="text"
                    role="combobox"
                    aria-expanded="true"
                    aria-label={`Search ${label} categories`}
                    aria-controls={listId}
                    aria-autocomplete="list"
                    aria-activedescendant={
                        items.length > 0 ? itemId(view.active) : undefined
                    }
                    value={view.query}
                    onChange={event =>
                        onViewChange(
                            withImportCategoryQuery(view, event.target.value)
                        )
                    }
                    onKeyDown={onKeyDown}
                    placeholder="Search…"
                    className="h-9 w-full bg-transparent text-sm text-slate-700 outline-none placeholder:text-slate-400"
                />
            </div>

            <div
                id={listId}
                role="listbox"
                aria-label={`${label} categories`}
                className="max-h-64 overflow-y-auto p-1"
            >
                {items.length === 0 ? (
                    <div className="px-2 py-3 text-center text-xs text-slate-500">
                        {view.query.trim()
                            ? "No matching categories."
                            : "No categories in this group for this row."}
                    </div>
                ) : (
                    items.map((item, index) => {
                        const selected = item.value === value;
                        const active = index === view.active;

                        return (
                            <div
                                key={item.value || "none"}
                                id={itemId(index)}
                                role="option"
                                aria-selected={selected}
                                data-value={item.value}
                                onMouseDown={event => event.preventDefault()}
                                onClick={() => onSelect(item.value)}
                                onMouseMove={() => {
                                    if (!active) {
                                        onViewChange({ ...view, active: index });
                                    }
                                }}
                                className={
                                    "flex cursor-pointer items-center justify-between gap-2 rounded-md px-2 py-1.5 text-sm " +
                                    (item.unavailable
                                        ? "italic text-amber-700"
                                        : "text-slate-700") +
                                    (active ? " bg-slate-100" : "")
                                }
                            >
                                <span className="truncate">{item.label}</span>
                                {selected && (
                                    <Check
                                        aria-hidden="true"
                                        className="h-3.5 w-3.5 shrink-0 text-slate-600"
                                    />
                                )}
                            </div>
                        );
                    })
                )}
            </div>
        </div>
    );
}
