"use client";

// Research Studio intake. The content-format segmented control has NO
// default selection: the choice is explicit per run, or stated in the
// brief text ("...Shorts...", "...long-form...", "...both..."). If
// neither states it, the run starts in clarification state and the
// server asks the one format question — never a silent default.

import { useState } from "react";

type ContentMode = "shorts" | "long_form" | "both";

const SEGMENTS: { value: ContentMode; label: string }[] = [
    { value: "shorts", label: "Shorts" },
    { value: "long_form", label: "Long-form" },
    { value: "both", label: "Both" },
];

const inputClass =
    "w-full rounded-lg border border-[#1e1e22] bg-[#111113] px-3 py-2 " +
    "text-sm text-zinc-100 placeholder:text-zinc-500 focus:outline-none " +
    "focus:border-emerald-500/50";

export function ResearchIntakeForm({
    action,
}: {
    action: (formData: FormData) => Promise<void>;
}) {
    const [contentMode, setContentMode] = useState<ContentMode | null>(null);

    return (
        <form action={action} className="space-y-5">
            <div>
                <label htmlFor="intake" className="mb-1 block text-sm font-medium text-zinc-200">
                    Research brief
                </label>
                <textarea
                    id="intake"
                    name="intake"
                    required
                    rows={3}
                    placeholder="e.g. /research shorts roman history hooks — or just describe the topic and pick a format below"
                    className={inputClass}
                />
                <p className="mt-1 text-xs text-zinc-500">
                    Shortcuts work too: /research shorts, /research longform,
                    /research both, followed by your topic.
                </p>
            </div>

            <fieldset>
                <legend className="mb-2 text-sm font-medium text-zinc-200">
                    Content format
                </legend>
                <div
                    role="radiogroup"
                    aria-label="Content format"
                    className="inline-flex rounded-lg border border-[#1e1e22] bg-[#111113] p-1"
                >
                    {SEGMENTS.map((segment) => {
                        const selected = contentMode === segment.value;
                        return (
                            <button
                                key={segment.value}
                                type="button"
                                role="radio"
                                aria-checked={selected}
                                onClick={() => setContentMode(segment.value)}
                                className={
                                    "rounded-md px-4 py-1.5 text-sm font-medium transition-colors " +
                                    (selected
                                        ? "bg-emerald-500/15 text-emerald-300"
                                        : "text-zinc-400 hover:text-zinc-100")
                                }
                            >
                                {segment.label}
                            </button>
                        );
                    })}
                </div>
                {/* Empty when unselected: the brief text may state the
                    format, otherwise the server asks — no silent default. */}
                <input type="hidden" name="contentMode" value={contentMode ?? ""} />
                <p className="mt-1 text-xs text-zinc-500">
                    {contentMode
                        ? "This run will focus on " +
                          (contentMode === "both"
                              ? "Shorts and long-form as separate cohorts."
                              : contentMode === "shorts"
                                ? "Shorts only."
                                : "long-form videos only.")
                        : "Pick one, or state it in the brief — otherwise we'll ask."}
                </p>
            </fieldset>

            <div className="grid gap-4 sm:grid-cols-3">
                <div>
                    <label htmlFor="language" className="mb-1 block text-sm font-medium text-zinc-200">
                        Language
                    </label>
                    <input id="language" name="language" required defaultValue="en" className={inputClass} />
                </div>
                <div>
                    <label htmlFor="regions" className="mb-1 block text-sm font-medium text-zinc-200">
                        Regions (comma separated)
                    </label>
                    <input id="regions" name="regions" placeholder="IN, US" className={inputClass} />
                </div>
                <div>
                    <label htmlFor="audience" className="mb-1 block text-sm font-medium text-zinc-200">
                        Audience
                    </label>
                    <input id="audience" name="audience" required placeholder="curious beginners" className={inputClass} />
                </div>
            </div>

            <button
                type="submit"
                className="rounded-lg bg-emerald-500/15 px-5 py-2 text-sm font-medium text-emerald-300 transition-colors hover:bg-emerald-500/25"
            >
                Start research
            </button>
        </form>
    );
}
