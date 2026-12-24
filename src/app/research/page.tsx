// Research Studio intake (minimal): session-authenticated, wired to the
// same research service the MCP tools use. The content-format choice is
// explicit per run (segmented control or brief text); when neither
// states it, the run is created in clarification state and this page
// asks the one question — never a silent default.

import { auth } from "@/auth";
import { redirect } from "next/navigation";
import { getCachedUser } from "@/lib/data";
import { ResearchIntakeForm } from "@/components/research/ResearchIntakeForm";
import { createResearchService } from "@/lib/research/service";
import { createDrizzleResearchStore } from "@/lib/research/store-drizzle";
import {
    CONTENT_MODE_QUESTION, RESEARCH_SCOPES, isContentMode,
    type ContentMode, type ResearchContext,
} from "@/lib/research/types";

export const metadata = {
    title: "Research Studio — GapTuber",
};

async function sessionContext(): Promise<ResearchContext> {
    const session = await auth();
    if (!session?.user?.email) redirect("/auth/signin");
    const user = await getCachedUser(session.user.email);
    if (!user) redirect("/auth/signin");
    return {
        userId: user.id,
        scopes: [RESEARCH_SCOPES.read, RESEARCH_SCOPES.write],
    };
}

function researchService() {
    return createResearchService(createDrizzleResearchStore());
}

async function startResearch(formData: FormData) {
    "use server";
    const ctx = await sessionContext();
    const intake = String(formData.get("intake") ?? "").trim();
    const modeField = String(formData.get("contentMode") ?? "");
    const result = await researchService().start(ctx, {
        intake,
        contentMode: isContentMode(modeField)
            ? (modeField as ContentMode) : undefined,
        language: String(formData.get("language") ?? "en"),
        regions: String(formData.get("regions") ?? "")
            .split(",").map((r) => r.trim()).filter(Boolean),
        audience: String(formData.get("audience") ?? ""),
    });
    if (result.needsClarification) {
        redirect(`/research?clarify=${result.runId}`);
    }
    redirect(
        `/research?started=${result.runId}&mode=${result.contentMode ?? ""}`,
    );
}

async function answerContentMode(formData: FormData) {
    "use server";
    const ctx = await sessionContext();
    const runId = String(formData.get("runId") ?? "");
    const modeField = String(formData.get("contentMode") ?? "");
    if (!isContentMode(modeField)) redirect(`/research?clarify=${runId}`);
    const result = await researchService().setContentMode(ctx, {
        runId, contentMode: modeField as ContentMode,
    });
    redirect(
        `/research?started=${result.runId}&mode=${result.contentMode ?? ""}`,
    );
}

export default async function ResearchPage({
    searchParams,
}: {
    searchParams: Promise<{ started?: string; mode?: string; clarify?: string }>;
}) {
    await sessionContext();
    const { started, mode, clarify } = await searchParams;

    return (
        <main className="mx-auto max-w-2xl px-4 py-10">
            <h1 className="text-2xl font-semibold text-zinc-100">
                Research Studio
            </h1>
            <p className="mt-1 text-sm text-zinc-400">
                Start a compliant research run. Competitor evidence comes
                from your own vidIQ exports/imports — no automated YouTube
                browsing, no vidIQ credits.
            </p>

            {started && (
                <div className="mt-6 rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-4 py-3 text-sm text-emerald-200">
                    Research run <span className="font-mono">{started}</span>{" "}
                    started{mode ? <> with content format <strong>{mode}</strong></> : null}.
                    Continue it from your research agent (MCP) or import
                    evidence to move it forward.
                </div>
            )}

            {clarify && (
                <div className="mt-6 rounded-lg border border-amber-500/30 bg-amber-500/10 px-4 py-4">
                    <p className="text-sm font-medium text-amber-200">
                        {CONTENT_MODE_QUESTION}
                    </p>
                    <form action={answerContentMode} className="mt-3 flex gap-2">
                        <input type="hidden" name="runId" value={clarify} />
                        {([
                            ["shorts", "Shorts"],
                            ["long_form", "Long-form"],
                            ["both", "Both"],
                        ] as const).map(([value, label]) => (
                            <button
                                key={value}
                                type="submit"
                                name="contentMode"
                                value={value}
                                className="rounded-md border border-amber-500/40 px-4 py-1.5 text-sm font-medium text-amber-200 transition-colors hover:bg-amber-500/20"
                            >
                                {label}
                            </button>
                        ))}
                    </form>
                </div>
            )}

            <div className="mt-8">
                <ResearchIntakeForm action={startResearch} />
            </div>
        </main>
    );
}
