import { describe, it, expect, beforeEach } from "vitest";
import { createMemoryResearchStore } from "./store-memory";
import { createResearchService, type ResearchService } from "./service";
import {
    createMemoryTokenStore, createResearchTokenAuth,
    createResearchTokensHandler, hashResearchToken,
    type ResearchTokenAuth,
} from "./auth";
import {
    createResearchMcpHandler, RESEARCH_MCP_TOOLS,
} from "./mcp";
import {
    createHttpResearchClient, createInProcessResearchClient,
} from "./client";
import { ResearchError } from "./types";
import { youtubeOwnerEvidenceMetadata } from "./adapters";

const ENDPOINT = "http://localhost/api/mcp/research";

let service: ResearchService;
let tokenAuth: ResearchTokenAuth;
let handler: (req: Request) => Promise<Response>;
let sessionUser: string | null;

beforeEach(() => {
    service = createResearchService(createMemoryResearchStore());
    tokenAuth = createResearchTokenAuth(createMemoryTokenStore());
    sessionUser = null;
    handler = createResearchMcpHandler({
        service,
        verifyToken: (raw) => tokenAuth.verify(raw),
        getSessionUser: async () => sessionUser,
    });
});

async function mintWrite(userId = "user-a"): Promise<string> {
    const { token } = await tokenAuth.mint(userId, {
        label: "test", scopes: ["research:write"],
    });
    return token;
}

function rpcRequest(
    body: unknown, token?: string, method = "POST",
): Request {
    return new Request(ENDPOINT, {
        method,
        headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
        body: method === "POST" ? JSON.stringify(body) : undefined,
    });
}

let rpcId = 0;
async function call(
    token: string | undefined, method: string, params: unknown = {},
) {
    const res = await handler(rpcRequest(
        { jsonrpc: "2.0", id: ++rpcId, method, params }, token,
    ));
    return { res, body: await res.json() as Record<string, any> };
}

async function callTool(token: string, name: string, args: unknown = {}) {
    const { res, body } = await call(token, "tools/call", {
        name, arguments: args,
    });
    expect(res.status).toBe(200);
    return body.result as {
        content: { type: string; text: string }[];
        structuredContent: Record<string, any>;
        isError?: boolean;
    };
}

const startArgs = {
    goal: "history documentary channel",
    language: "en", regions: ["IN"],
    audience: "curious beginners", format: "long-form documentary",
};

describe("MCP protocol over the handler", () => {
    it("initialize negotiates protocol and identifies the server", async () => {
        const token = await mintWrite();
        const { res, body } = await call(token, "initialize", {
            protocolVersion: "2025-06-18",
            capabilities: {},
            clientInfo: { name: "test", version: "0.0.1" },
        });
        expect(res.status).toBe(200);
        expect(body.result.protocolVersion).toBe("2025-06-18");
        expect(body.result.serverInfo.name).toBe("gaptuber-research");
        expect(body.result.capabilities.tools).toBeDefined();
    });

    it("ping and notifications/initialized work statelessly", async () => {
        const token = await mintWrite();
        const ping = await call(token, "ping");
        expect(ping.res.status).toBe(200);
        expect(ping.body.result).toEqual({});
        const notif = await handler(rpcRequest(
            { jsonrpc: "2.0", method: "notifications/initialized" }, token,
        ));
        expect(notif.status).toBe(202);
    });

    it("tools/list exposes the 17 versioned tools with JSON schemas", async () => {
        const token = await mintWrite();
        const { body } = await call(token, "tools/list");
        const tools = body.result.tools as any[];
        expect(tools.map((t) => t.name).sort()).toEqual(
            RESEARCH_MCP_TOOLS.map((t) => t.name).sort(),
        );
        for (const tool of tools) {
            expect(tool.description).toMatch(/^v1:/);
            expect(tool.inputSchema.type).toBe("object");
        }
        const start = tools.find((t) => t.name === "research_start");
        expect(start.inputSchema.required).toContain("language");
        expect(start.inputSchema.properties.contentMode.enum)
            .toEqual(["shorts", "long_form", "both"]);
        expect(tools).toHaveLength(17);
        expect(tools.map((t) => t.name))
            .toContain("research_set_content_mode");
        expect(tools.map((t) => t.name)).toContain(
            "research_sync_owner_channel",
        );
        expect(tools.map((t) => t.name)).toContain(
            "research_add_external_evidence",
        );
        const external = tools.find(
            (t) => t.name === "research_add_external_evidence",
        );
        expect(external.inputSchema.required).toEqual(["runId", "url"]);
        const status = tools.find((t) => t.name === "research_get_status");
        expect(status.annotations.readOnlyHint).toBe(true);
    });

    it("tools/call runs the workflow with structured + text content", async () => {
        const token = await mintWrite();
        const started = await callTool(token, "research_start", startArgs);
        expect(started.isError).toBeUndefined();
        const runId = started.structuredContent.runId as string;
        expect(runId).toBeTruthy();
        // Text fallback carries the same payload.
        expect(JSON.parse(started.content[0].text).runId).toBe(runId);

        const status = await callTool(
            token, "research_get_status", { runId },
        );
        expect(status.structuredContent.phase).toBe("intake");

        const paused = await callTool(token, "research_pause", { runId });
        expect(paused.structuredContent.status).toBe("paused");
        const resumed = await callTool(token, "research_resume", { runId });
        expect(resumed.structuredContent.status).toBe("active");
    });

    it("unknown tool and invalid args are protocol errors, not crashes", async () => {
        const token = await mintWrite();
        const unknown = await call(token, "tools/call", {
            name: "research_nope", arguments: {},
        });
        // SDK surfaces unknown tools as an isError tool result.
        expect(
            unknown.body.error ?? unknown.body.result?.isError,
        ).toBeTruthy();
        const invalid = await call(token, "tools/call", {
            name: "research_start", arguments: { goal: 42 },
        });
        expect(
            invalid.body.error ?? invalid.body.result?.isError,
        ).toBeTruthy();
    });

    it("GET/DELETE return 405 (stateless, no SSE/session)", async () => {
        const token = await mintWrite();
        for (const method of ["GET", "DELETE"]) {
            const res = await handler(rpcRequest(null, token, method));
            expect(res.status).toBe(405);
            expect(res.headers.get("allow")).toBe("POST");
        }
    });
});

describe("MCP auth", () => {
    it("unauthenticated requests get 401 + WWW-Authenticate", async () => {
        const { res } = await call(undefined, "tools/list");
        expect(res.status).toBe(401);
        expect(res.headers.get("www-authenticate")).toContain("Bearer");
    });

    it("garbage and unknown tokens get 401", async () => {
        for (const bad of ["nope", "gtr_unknownunknownunknown"]) {
            const { res } = await call(bad, "tools/list");
            expect(res.status).toBe(401);
        }
    });

    it("session fallback authenticates internal users with read+write", async () => {
        sessionUser = "user-session";
        const { res, body } = await call(undefined, "tools/call", {
            name: "research_start", arguments: startArgs,
        });
        expect(res.status).toBe(200);
        expect(body.result.structuredContent.runId).toBeTruthy();
    });

    it("expired tokens are rejected", async () => {
        let now = new Date("2026-12-23T00:00:00Z");
        const auth = createResearchTokenAuth(createMemoryTokenStore(), {
            now: () => now,
        });
        const { token } = await auth.mint("user-a", { expiresInDays: 1 });
        expect(await auth.verify(token)).not.toBeNull();
        now = new Date("2026-12-25T00:00:00Z");
        expect(await auth.verify(token)).toBeNull();
    });

    it("revoked tokens are rejected; revoke is tenant-scoped", async () => {
        const { token, metadata } = await tokenAuth.mint("user-a", {
            scopes: ["research:write"],
        });
        expect(await tokenAuth.revoke("user-b", metadata.id)).toBe(false);
        expect(await tokenAuth.verify(token)).not.toBeNull();
        expect(await tokenAuth.revoke("user-a", metadata.id)).toBe(true);
        expect(await tokenAuth.verify(token)).toBeNull();
        const { res } = await call(token, "tools/list");
        expect(res.status).toBe(401);
    });

    it("only the hash is stored; verify updates last_used", async () => {
        const store = createMemoryTokenStore();
        const auth = createResearchTokenAuth(store);
        const { token, metadata } = await auth.mint("user-a", {
            label: "muse", scopes: ["research:write"],
        });
        expect(token.startsWith("gtr_")).toBe(true);
        expect(store.rows[0].tokenHash).toBe(hashResearchToken(token));
        expect(JSON.stringify(store.rows)).not.toContain(token);
        expect(metadata).not.toHaveProperty("tokenHash");
        expect(metadata.scopes).toEqual(["research:read", "research:write"]);
        await auth.verify(token);
        expect(store.rows[0].lastUsedAt).not.toBeNull();
    });

    it("mint validates scopes and TTL; default is read-only", async () => {
        const { metadata } = await tokenAuth.mint("user-a");
        expect(metadata.scopes).toEqual(["research:read"]);
        await expect(tokenAuth.mint("user-a", { scopes: ["admin"] }))
            .rejects.toMatchObject({ code: "invalid_input" });
        await expect(tokenAuth.mint("user-a", { expiresInDays: 9999 }))
            .rejects.toMatchObject({ code: "invalid_input" });
    });

    it("rate limit returns 429 when the limiter rejects", async () => {
        const limited = createResearchMcpHandler({
            service,
            verifyToken: (raw) => tokenAuth.verify(raw),
            getSessionUser: async () => null,
            rateLimit: async () => false,
        });
        const token = await mintWrite();
        const res = await limited(rpcRequest(
            { jsonrpc: "2.0", id: 1, method: "tools/list" }, token,
        ));
        expect(res.status).toBe(429);
    });
});

describe("tenant isolation + scopes via MCP", () => {
    it("user A's token cannot read or mutate user B's run", async () => {
        const tokenA = await mintWrite("user-a");
        const tokenB = await mintWrite("user-b");
        const started = await callTool(tokenB, "research_start", startArgs);
        const runId = started.structuredContent.runId as string;

        for (const [name, args] of [
            ["research_get_status", { runId }],
            ["research_get_report", { runId }],
            ["research_pause", { runId }],
            ["research_add_competitor", {
                runId, reference: "@rival", sourceType: "user_supplied",
            }],
        ] as const) {
            const result = await callTool(tokenA, name, args);
            expect(result.isError).toBe(true);
            // Identical to a nonexistent run: no existence leak.
            expect(result.structuredContent.error.code).toBe("not_found");
        }
        const missing = await callTool(
            tokenA, "research_get_status", { runId: "does-not-exist" },
        );
        expect(missing.structuredContent.error.code).toBe("not_found");
    });

    it("read-scope token can read but cannot mutate", async () => {
        const writeToken = await mintWrite("user-a");
        const { token: readToken } = await tokenAuth.mint("user-a", {
            scopes: ["research:read"],
        });
        const started = await callTool(writeToken, "research_start", startArgs);
        const runId = started.structuredContent.runId as string;

        const status = await callTool(
            readToken, "research_get_status", { runId },
        );
        expect(status.isError).toBeUndefined();

        for (const [name, args] of [
            ["research_start", startArgs],
            ["research_pause", { runId }],
            ["research_niche_tree", { runId }],
            ["research_import_vidiq_evidence", {
                runId, kind: "csv", pageType: "search",
                csvText: "Keyword,Volume\nx,1",
            }],
            ["research_sync_owner_channel", { runId }],
            ["research_add_external_evidence", {
                runId, url: "https://example.com/x",
            }],
        ] as const) {
            const result = await callTool(readToken, name, args);
            expect(result.isError).toBe(true);
            expect(result.structuredContent.error.code).toBe("forbidden");
        }
    });

    it("service ResearchError maps to isError without leaking internals", async () => {
        const token = await mintWrite();
        const started = await callTool(token, "research_start", startArgs);
        const runId = started.structuredContent.runId as string;
        const result = await callTool(token, "research_add_competitor", {
            runId, reference: "@rival", sourceType: "licensed_provider",
        });
        expect(result.isError).toBe(true);
        expect(result.structuredContent.error.code).toBe("provider_disabled");
    });
});

describe("token management handlers (session only)", () => {
    it("mint returns raw token once; list hides hashes; revoke works", async () => {
        let user: string | null = "user-a";
        const handlers = createResearchTokensHandler({
            tokenAuth,
            getSessionUser: async () => user,
        });
        const mintRes = await handlers.POST(new Request(
            "http://localhost/api/research/tokens",
            {
                method: "POST",
                body: JSON.stringify({
                    label: "muse", scopes: ["research:write"],
                }),
            },
        ));
        expect(mintRes.status).toBe(201);
        const minted = await mintRes.json() as any;
        expect(minted.token.startsWith("gtr_")).toBe(true);
        expect(await tokenAuth.verify(minted.token)).not.toBeNull();

        const listRes = await handlers.GET(new Request(
            "http://localhost/api/research/tokens",
        ));
        const listed = await listRes.json() as any;
        expect(listed.tokens).toHaveLength(1);
        expect(JSON.stringify(listed)).not.toContain(minted.token);
        expect(listed.tokens[0]).not.toHaveProperty("tokenHash");

        const revokeRes = await handlers.DELETE(new Request(
            `http://localhost/api/research/tokens?id=${minted.metadata.id}`,
            { method: "DELETE" },
        ));
        expect(revokeRes.status).toBe(200);
        expect(await tokenAuth.verify(minted.token)).toBeNull();

        // Unauthenticated: no mint/list/revoke.
        user = null;
        expect((await handlers.POST(new Request(
            "http://localhost/api/research/tokens",
            { method: "POST", body: "{}" },
        ))).status).toBe(401);
        expect((await handlers.GET(new Request(
            "http://localhost/api/research/tokens",
        ))).status).toBe(401);
    });
});

describe("typed client", () => {
    it("in-process client mirrors service methods", async () => {
        const client = createInProcessResearchClient(service, {
            userId: "user-a", scopes: ["research:read", "research:write"],
        });
        const { runId } = await client.start(startArgs);
        const status = await client.getStatus({ runId });
        expect(status.phase).toBe("intake");
        await expect(
            createInProcessResearchClient(service, {
                userId: "user-b", scopes: ["research:read"],
            }).getStatus({ runId }),
        ).rejects.toMatchObject({ code: "not_found" });
    });

    it("HTTP client initializes and calls tools against the handler", async () => {
        const token = await mintWrite();
        const client = createHttpResearchClient({
            endpoint: ENDPOINT,
            token,
            fetchFn: async (input, init) => handler(
                new Request(input as string, init),
            ),
        });
        const { runId } = await client.start(startArgs);
        expect(runId).toBeTruthy();
        const niche = await client.nicheTree({ runId });
        expect(niche.candidates.length).toBeGreaterThan(0);
        const status = await client.getStatus({ runId });
        expect(status.phase).toBe("niche");
        const report = await client.getReport({ runId });
        expect(report.report).toBeDefined();
    });

    it("HTTP client rethrows tool errors as ResearchError with code", async () => {
        const { token: readToken } = await tokenAuth.mint("user-a", {
            scopes: ["research:read"],
        });
        const client = createHttpResearchClient({
            endpoint: ENDPOINT,
            token: readToken,
            fetchFn: async (input, init) => handler(
                new Request(input as string, init),
            ),
        });
        await expect(client.start(startArgs)).rejects.toBeInstanceOf(
            ResearchError,
        );
        await expect(client.start(startArgs)).rejects.toMatchObject({
            code: "forbidden",
        });
        await expect(client.getStatus({ runId: "nope" }))
            .rejects.toMatchObject({ code: "not_found" });
    });

    it("HTTP client surfaces 401 as forbidden", async () => {
        const client = createHttpResearchClient({
            endpoint: ENDPOINT,
            token: "gtr_invalidinvalidinvalid",
            fetchFn: async (input, init) => handler(
                new Request(input as string, init),
            ),
        });
        await expect(client.getStatus({ runId: "x" }))
            .rejects.toMatchObject({ code: "forbidden" });
    });
});

describe("MCP contentMode", () => {
    it("research_start with ambiguous intake clarifies; research_set_content_mode answers", async () => {
        const token = await mintWrite();
        const started = await callTool(token, "research_start", {
            intake: "/research roman history",
            language: "en", regions: ["IN"], audience: "beginners",
        });
        expect(started.structuredContent.contentMode).toBeNull();
        expect(started.structuredContent.needsClarification).toBe(true);
        expect(started.structuredContent.clarificationQuestion).toBe(
            "Should this research focus on Shorts, long-form videos, or both?",
        );
        const runId = started.structuredContent.runId as string;

        const answered = await callTool(token, "research_set_content_mode", {
            runId, contentMode: "both",
        });
        expect(answered.structuredContent.contentMode).toBe("both");
        expect(answered.structuredContent.needsClarification).toBe(false);

        const status = await callTool(token, "research_get_status", { runId });
        expect(status.structuredContent.contentMode).toBe("both");
        expect(status.structuredContent.needsClarification).toBe(false);
    });

    it("shortcut intake sets contentMode without clarification", async () => {
        const token = await mintWrite();
        const started = await callTool(token, "research_start", {
            intake: "/research longform roman history",
            language: "en", regions: [], audience: "beginners",
        });
        expect(started.structuredContent.contentMode).toBe("long_form");
        expect(started.structuredContent.needsClarification).toBe(false);
        expect(started.structuredContent.run.goal).toBe("roman history");
    });

    it("typed client exposes setContentMode in-process", async () => {
        const client = createInProcessResearchClient(service, {
            userId: "user-a", scopes: ["research:read", "research:write"],
        });
        const started = await client.start({
            goal: "roman history", language: "en", regions: [],
            audience: "beginners",
        });
        expect(started.needsClarification).toBe(true);
        const answered = await client.setContentMode({
            runId: started.runId, contentMode: "shorts",
        });
        expect(answered.contentMode).toBe("shorts");
    });
});

describe("wired adapter tools (mocked adapters)", () => {
    const fetchedAt = "2026-12-23T12:00:00.000Z";

    /** Rebuild service+handler with mocked youtube_owner/external_web. */
    function wireMockedService(ownerFails = false) {
        const store = createMemoryResearchStore();
        store.seedChannel("chan-1", "user-a", "UC-alice");
        const ownerCalls: string[] = [];
        const externalCalls: string[] = [];
        service = createResearchService(store, {
            youtubeOwnerAdapter: {
                async fetchOwnChannelEvidence({ channelId }) {
                    ownerCalls.push(channelId);
                    if (ownerFails) {
                        throw new ResearchError(
                            "forbidden",
                            "No usable YouTube credential for this channel (NO_TOKEN).",
                        );
                    }
                    return {
                        capability: "credential_required",
                        fields: {
                            channel: {
                                youtubeChannelId: "UC-alice",
                                subscriberCount: 1200,
                            },
                            videos: [], analytics: null,
                        },
                        metadata: youtubeOwnerEvidenceMetadata(fetchedAt),
                        warnings: [],
                    };
                },
            },
            externalWebFetcher: async (url) => {
                externalCalls.push(url);
                return {
                    capability: "working",
                    url, finalUrl: url, status: 200,
                    contentType: "text/html", title: "An article",
                    excerpt: "Article excerpt.", bytesRead: 1024,
                    truncated: false, redirects: 0, fetchedAt,
                    provenance: {
                        method: "user_supplied_url_fetch", fetchedAt,
                    },
                };
            },
        });
        handler = createResearchMcpHandler({
            service,
            verifyToken: (raw) => tokenAuth.verify(raw),
            getSessionUser: async () => sessionUser,
        });
        return { ownerCalls, externalCalls };
    }

    it("research_sync_owner_channel + research_add_external_evidence round-trip via MCP", async () => {
        const { ownerCalls, externalCalls } = wireMockedService();
        const token = await mintWrite();
        const started = await callTool(token, "research_start", {
            ...startArgs, channelId: "chan-1",
        });
        const runId = started.structuredContent.runId as string;

        const synced = await callTool(
            token, "research_sync_owner_channel", { runId },
        );
        expect(synced.isError).toBeUndefined();
        expect(ownerCalls).toEqual(["chan-1"]);
        expect(synced.structuredContent.evidence.sourceType)
            .toBe("youtube_owner");
        expect(synced.structuredContent.expiresAt)
            .toBe("2027-01-22T12:00:00.000Z");

        const external = await callTool(
            token, "research_add_external_evidence",
            { runId, url: "https://example.com/article" },
        );
        expect(external.isError).toBeUndefined();
        expect(externalCalls).toEqual(["https://example.com/article"]);
        expect(external.structuredContent.evidence.sourceType)
            .toBe("external_web");
        expect(external.structuredContent.title).toBe("An article");

        const status = await callTool(
            token, "research_get_status", { runId },
        );
        expect(status.structuredContent.counts.evidence).toBe(2);

        // Other tenant: identical not_found, adapters never called.
        const tokenB = await mintWrite("user-b");
        for (const [name, args] of [
            ["research_sync_owner_channel", { runId }],
            ["research_add_external_evidence", {
                runId, url: "https://example.com/other",
            }],
        ] as const) {
            const result = await callTool(tokenB, name, args);
            expect(result.isError).toBe(true);
            expect(result.structuredContent.error.code).toBe("not_found");
        }
        expect(ownerCalls).toHaveLength(1);
        expect(externalCalls).toHaveLength(1);
    });

    it("forbidden owner sync surfaces as tool error + run blocker", async () => {
        wireMockedService(true);
        const token = await mintWrite();
        const started = await callTool(token, "research_start", {
            ...startArgs, channelId: "chan-1",
        });
        const runId = started.structuredContent.runId as string;
        const synced = await callTool(
            token, "research_sync_owner_channel", { runId },
        );
        expect(synced.isError).toBe(true);
        expect(synced.structuredContent.error.code).toBe("forbidden");
        expect(synced.structuredContent.error.message)
            .toMatch(/NO_TOKEN/);
        const status = await callTool(
            token, "research_get_status", { runId },
        );
        expect(status.structuredContent.blockers.join(" "))
            .toContain("OWNER_CHANNEL_SYNC_FAILED:");
        expect(status.structuredContent.counts.evidence).toBe(0);
    });

    it("typed client exposes both methods in-process and over HTTP", async () => {
        const { ownerCalls, externalCalls } = wireMockedService();
        const token = await mintWrite();
        const inProcess = createInProcessResearchClient(service, {
            userId: "user-a", scopes: ["research:read", "research:write"],
        });
        const { runId } = await inProcess.start({
            ...startArgs, channelId: "chan-1",
        });
        const synced = await inProcess.syncOwnerChannel({ runId });
        expect(synced.evidence.sourceType).toBe("youtube_owner");

        const http = createHttpResearchClient({
            endpoint: ENDPOINT,
            token,
            fetchFn: async (input, init) => handler(
                new Request(input as string, init),
            ),
        });
        const external = await http.addExternalEvidence({
            runId, url: "https://example.com/via-http",
        });
        expect(external.evidence.sourceType).toBe("external_web");
        const syncedHttp = await http.syncOwnerChannel({ runId });
        expect(syncedHttp.channelId).toBe("chan-1");
        expect(ownerCalls).toEqual(["chan-1", "chan-1"]);
        expect(externalCalls).toEqual(["https://example.com/via-http"]);
    });
});
