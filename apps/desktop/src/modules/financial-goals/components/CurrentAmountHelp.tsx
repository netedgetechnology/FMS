import { CircleHelp } from "lucide-react";

import {
    Popover,
    PopoverContent,
    PopoverTrigger,
} from "@/components/ui/popover";

// The small help icon beside the goal form's "Current Amount" label.
// Opens on hover, on click / tap, and from the keyboard (Enter / Space on
// the focused icon); Escape or clicking elsewhere closes it. The text
// comes from currentAmountHelpText (constants/goalCurrentAmountHelp.ts),
// so it follows the selected Goal Mode and Category. Purely
// informational - it is a type="button", so it never submits the form.
export function CurrentAmountHelp({ text }: { text: string }) {
    return (
        <Popover>
            <PopoverTrigger
                type="button"
                openOnHover
                delay={150}
                aria-label="What to enter for Current Amount"
                data-testid="current-amount-help"
                className="inline-flex h-5 w-5 items-center justify-center rounded-full text-slate-400 outline-none transition-colors hover:text-slate-600 focus-visible:ring-2 focus-visible:ring-blue-100 focus-visible:text-slate-600"
            >
                <CircleHelp aria-hidden="true" className="h-3.5 w-3.5" />
            </PopoverTrigger>

            <PopoverContent
                side="top"
                align="start"
                className="w-72 border border-slate-200 bg-white p-3 text-xs leading-relaxed text-slate-600 shadow-lg"
            >
                <p data-testid="current-amount-help-text">{text}</p>
            </PopoverContent>
        </Popover>
    );
}
