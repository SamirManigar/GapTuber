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

    it("tools/list exposes the 14 versioned tools with JSON schemas", async () => {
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
        expect(start.inputSchema.required).toContain("goal");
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
