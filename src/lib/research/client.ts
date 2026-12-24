// GapTuber Research MCP — typed internal client.
//
// One method surface, two transports, so internal GapTuber agents and
// external agents (Muse) run the exact same workflow:
//   - in-process: direct service calls with a ResearchContext (no HTTP).
//   - HTTP: MCP Streamable HTTP (initialize + notifications/initialized +
//     tools/call) against POST /api/mcp/research with a Bearer token.
// HTTP-mode tool errors are rethrown as ResearchError with the same code
// the service produced, so callers handle both modes identically.

import type { ResearchService } from "./service";
import { ResearchError, type ResearchContext, type ResearchErrorCode } from "./types";

type Service = ResearchService;
type Input<K extends keyof Service> = Parameters<Service[K]>[1];
type Output<K extends keyof Service> = ReturnType<Service[K]>;

export interface ResearchClient {
    start(input: Input<"start">): Output<"start">;
    setContentMode(input: Input<"setContentMode">): Output<"setContentMode">;
    getStatus(input: Input<"getStatus">): Output<"getStatus">;
    nicheTree(input: Input<"nicheTree">): Output<"nicheTree">;
    importVidiqEvidence(input: Input<"importVidiqEvidence">): Output<"importVidiqEvidence">;
    syncOwnerChannel(input: Input<"syncOwnerChannel">): Output<"syncOwnerChannel">;
    addExternalEvidence(input: Input<"addExternalEvidence">): Output<"addExternalEvidence">;
    addCompetitor(input: Input<"addCompetitor">): Output<"addCompetitor">;
    samplePlan(input: Input<"samplePlan">): Output<"samplePlan">;
    addVideoEvidence(input: Input<"addVideoEvidence">): Output<"addVideoEvidence">;
    analyzeSample(input: Input<"analyzeSample">): Output<"analyzeSample">;
    build10VideoPlan(input: Input<"build10VideoPlan">): Output<"build10VideoPlan">;
    getReport(input: Input<"getReport">): Output<"getReport">;
    prepareProduction(input: Input<"prepareProduction">): Output<"prepareProduction">;
    pause(input: Input<"pause">): Output<"pause">;
    resume(input: Input<"resume">): Output<"resume">;
    cancel(input: Input<"cancel">): Output<"cancel">;
}

/** Client method → MCP tool name (1:1 with the service). */
export const RESEARCH_CLIENT_TOOL_NAMES: Record<keyof ResearchClient, string> = {
    start: "research_start",
    setContentMode: "research_set_content_mode",
    getStatus: "research_get_status",
    nicheTree: "research_niche_tree",
    importVidiqEvidence: "research_import_vidiq_evidence",
    syncOwnerChannel: "research_sync_owner_channel",
    addExternalEvidence: "research_add_external_evidence",
    addCompetitor: "research_add_competitor",
    samplePlan: "research_sample_plan",
    addVideoEvidence: "research_add_video_evidence",
    analyzeSample: "research_analyze_sample",
    build10VideoPlan: "research_build_10_video_plan",
    getReport: "research_get_report",
    prepareProduction: "research_prepare_production",
    pause: "research_pause",
    resume: "research_resume",
    cancel: "research_cancel",
};

export function createInProcessResearchClient(
    service: ResearchService, ctx: ResearchContext,
): ResearchClient {
    return {
        start: (input) => service.start(ctx, input),
        setContentMode: (input) => service.setContentMode(ctx, input),
        getStatus: (input) => service.getStatus(ctx, input),
        nicheTree: (input) => service.nicheTree(ctx, input),
        importVidiqEvidence: (input) => service.importVidiqEvidence(ctx, input),
        syncOwnerChannel: (input) => service.syncOwnerChannel(ctx, input),
        addExternalEvidence: (input) => service.addExternalEvidence(ctx, input),
        addCompetitor: (input) => service.addCompetitor(ctx, input),
        samplePlan: (input) => service.samplePlan(ctx, input),
        addVideoEvidence: (input) => service.addVideoEvidence(ctx, input),
        analyzeSample: (input) => service.analyzeSample(ctx, input),
        build10VideoPlan: (input) => service.build10VideoPlan(ctx, input),
        getReport: (input) => service.getReport(ctx, input),
        prepareProduction: (input) => service.prepareProduction(ctx, input),
        pause: (input) => service.pause(ctx, input),
        resume: (input) => service.resume(ctx, input),
        cancel: (input) => service.cancel(ctx, input),
    };
}

export interface HttpResearchClientOptions {
    /** Full MCP endpoint URL, e.g. https://gaptuber.app/api/mcp/research */
    endpoint: string;
    /** Bearer research service token (gtr_…). Never log it. */
    token: string;
    /** Injectable for tests; defaults to global fetch. */
    fetchFn?: typeof fetch;
    clientName?: string;
    clientVersion?: string;
}

interface JsonRpcResponse {
    jsonrpc: "2.0";
    id?: number | string | null;
    result?: {
        content?: { type: string; text?: string }[];
        structuredContent?: Record<string, unknown>;
        isError?: boolean;
        protocolVersion?: string;
        [key: string]: unknown;
    };
    error?: { code: number; message: string };
}

/** Parse a JSON or SSE (text/event-stream) MCP response body. */
async function parseMcpResponse(res: Response): Promise<JsonRpcResponse> {
    const text = await res.text();
    const contentType = res.headers.get("content-type") ?? "";
    if (contentType.includes("text/event-stream")) {
        // Take the last data: frame (the JSON-RPC response).
        const frames = text.split(/\r?\n/)
            .filter((line) => line.startsWith("data:"))
            .map((line) => line.slice(5).trim())
            .filter(Boolean);
        if (frames.length === 0) {
            throw new ResearchError("not_implemented", "Empty MCP SSE response.");
        }
        return JSON.parse(frames[frames.length - 1]) as JsonRpcResponse;
    }
    return JSON.parse(text) as JsonRpcResponse;
}

export function createHttpResearchClient(
    opts: HttpResearchClientOptions,
): ResearchClient {
    const fetchFn = opts.fetchFn ?? fetch;
    let nextId = 1;
    let initializePromise: Promise<void> | null = null;

    async function post(body: unknown): Promise<Response> {
        return fetchFn(opts.endpoint, {
            method: "POST",
            headers: {
                "content-type": "application/json",
                // Streamable HTTP requires accepting both JSON and SSE.
                accept: "application/json, text/event-stream",
                authorization: `Bearer ${opts.token}`,
            },
            body: JSON.stringify(body),
        });
    }

    async function rpc(method: string, params: unknown): Promise<JsonRpcResponse> {
        const res = await post({
            jsonrpc: "2.0", id: nextId++, method, params,
        });
        if (res.status === 401) {
            throw new ResearchError(
                "forbidden",
                "Research MCP rejected the token (unauthorized).",
            );
        }
        if (res.status === 429) {
            throw new ResearchError(
                "invalid_state", "Research MCP rate limit exceeded.",
            );
        }
        const parsed = await parseMcpResponse(res);
        if (parsed.error) {
            throw new ResearchError(
                "invalid_input",
                `MCP ${method} failed (${parsed.error.code}): ${parsed.error.message}`,
            );
        }
        return parsed;
    }

    function ensureInitialized(): Promise<void> {
        initializePromise ??= (async () => {
            await rpc("initialize", {
                protocolVersion: "2025-06-18",
                capabilities: {},
                clientInfo: {
                    name: opts.clientName ?? "gaptuber-research-client",
                    version: opts.clientVersion ?? "1.0.0",
                },
            });
            // Notification: no id, no response expected (202).
            await post({ jsonrpc: "2.0", method: "notifications/initialized" });
        })();
        return initializePromise;
    }

    async function callTool<T>(name: string, args: unknown): Promise<T> {
        await ensureInitialized();
        const parsed = await rpc("tools/call", { name, arguments: args });
        const result = parsed.result;
        if (!result) {
            throw new ResearchError("not_implemented", "Empty MCP tool result.");
        }
        const structured = result.structuredContent
            ?? (result.content?.[0]?.text
                ? JSON.parse(result.content[0].text) as Record<string, unknown>
                : {});
        if (result.isError) {
            const err = (structured as {
                error?: { code?: string; message?: string };
            }).error;
            throw new ResearchError(
                (err?.code as ResearchErrorCode) ?? "invalid_input",
                err?.message ?? `Tool ${name} failed.`,
            );
        }
        return structured as T;
    }

    const bind = <K extends keyof ResearchClient>(method: K) =>
        (input: Input<K extends keyof Service ? K : never>) =>
            callTool(RESEARCH_CLIENT_TOOL_NAMES[method], input) as Output<K extends keyof Service ? K : never>;

    return {
        start: bind("start"),
        setContentMode: bind("setContentMode"),
        getStatus: bind("getStatus"),
        nicheTree: bind("nicheTree"),
        importVidiqEvidence: bind("importVidiqEvidence"),
        syncOwnerChannel: bind("syncOwnerChannel"),
        addExternalEvidence: bind("addExternalEvidence"),
        addCompetitor: bind("addCompetitor"),
        samplePlan: bind("samplePlan"),
        addVideoEvidence: bind("addVideoEvidence"),
        analyzeSample: bind("analyzeSample"),
        build10VideoPlan: bind("build10VideoPlan"),
        getReport: bind("getReport"),
        prepareProduction: bind("prepareProduction"),
        pause: bind("pause"),
        resume: bind("resume"),
        cancel: bind("cancel"),
    };
}
