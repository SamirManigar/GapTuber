// GapTuber — YouTube Intelligence Suite (by AurionStack)
// Complete build with 2 analysis modules: Channel Analysis + Gap Scanner

// ─── Production API ───────────────────────────────────────────────────────────
const PROD_URL = "https://www.gaptuber.app";
const API_URL = PROD_URL;

// ─── Types ─────────────────────────────────────────────────────────────────────

interface VideoData { title: string; views: number; likes: number; comments: number; uploadDate: string; url: string; channel: string; duration?: string; }
interface CommentData { text: string; videoUrl?: string; likeCount?: number; }
interface SearchResult { title: string; channel: string; views: number; likes: number; uploadDate: string; subscriberCount?: number; }

interface GapItem {
    id?: string;
    scanId?: string;
    title: string;
    gapScore: number;
    confidence?: number;
    reasoning: string;
    whyNow?: string;
    quantitativeReasons?: { type: string; label: string; value: string; source?: string }[];
    evidenceComments?: { commentId: string; text?: string; likes?: number }[];
    hook: string;
    suggestedTitle?: string;
    psychologicalTrigger?: string;
    titleVariants?: string[];
    format: string;
    monetizationAngle: string;
    targetAudience?: string;
    contentOutline?: string[];
    seoTips?: string[];
    competitorWeakness?: string;
}

interface AnalyzeResponse {
    success: boolean; gaps: GapItem[]; keyword: string; scanId?: string;
    overallOpportunity?: string; recommendedNiche?: string;
    analytics: {
        velocity: { score: number; insight: string; weeklyGrowthRate: number };
        saturation: { score: number; insight: string; competitionLevel: string };
        frustration: { score: number; topKeywords: string[]; painPoints: string[]; sentimentBreakdown: { frustrated: number; neutral: number; positive: number } };
        engagement: { score: number; avgLikeRate: number; avgCommentRate: number };
        trend: { score: number; trend: string; insight: string };
        competition: { score: number; difficulty: string; insight: string };
        uploadSchedule: { bestDay: string; bestHour: number; insight: string };
        revenueEstimate: { low: number; mid: number; high: number; cpmRange: { low: number; high: number }; insight: string };
        suggestedTags: string[];
    };
    meta: { videoCount: number; commentCount: number; candidatesEvaluated: number; confidence: number };
}

interface KeywordOpportunity {
    keyword: string; seoScore: number; growthScore: number;
    gapScore: number; uniquenessScore: number;
    competition: "Low" | "Medium" | "High"; reasoning: string; hook: string;
}

interface Competitor { handle: string; name: string; reason: string; topicOverlap: number; }
interface ContentGap { clusterName: string; channelPresence: number; trendingAcceleration: number; opportunityIndex: number; insight: string; }

interface ChannelAnalysisResponse {
    success: boolean;
    channel: { name: string; url: string; handle: string; subscribers: number; totalVideos: number; description?: string };
    metrics: {
        viewVelocity: number; uploadConsistency: number; hitRate: number;
        recentTrend: string; postsPerWeek: number; averageViews: number;
        totalVideos: number; avgLikesPerVideo: number; avgCommentsPerVideo: number;
        avgLikeRate: number; avgCommentRate: number; engagementScore: number;
    };
    revenue: { estimatedMonthlyViews: number; monthlyRevenueLow: number; monthlyRevenueHigh: number; cpmRange: { low: number; high: number } };
    uploadSchedule: { bestDay: string; dayDistribution: Record<string, number>; currentFrequency: string };
    topPerformers: Array<{ title: string; views: number; likes: number; likeRate: string; uploadDate: string }>;
    niche: string; summary: string;
    keywords: KeywordOpportunity[];
    competitors: Competitor[];
    topPatterns: string[];
    contentOpportunityGaps: ContentGap[];
    growthActions: string[];
}

interface SeoAuditResponse {
    success: boolean; keyword: string;
    scores: { overall: number; title: number; description: number; tags: number };
    issues: Array<{ type: string; message: string }>;
    suggestions: Array<{ type: string; message: string }>;
    improvements: { improvedTitle: string; improvedDescription: string; additionalTags: string[] };
    tagCount: number;
}

interface TagGeneratorResponse {
    success: boolean; keyword: string;
    tags: string[];
    scoredTags: Array<{ tag: string; relevance: number }>;
    categories: Record<string, string[]>;
    totalCount: number;
    recommendation: string;
}





// ─── DOM Elements ──────────────────────────────────────────────────────────────

const channelResult = document.getElementById("channelResult") as HTMLDivElement;

const keyword = document.getElementById("keyword") as HTMLInputElement;
const keywordChipsEl = document.getElementById("keywordChips") as HTMLDivElement;
const gapChannel1 = document.getElementById("gapChannel1") as HTMLInputElement;
const gapChannel2 = document.getElementById("gapChannel2") as HTMLInputElement;
const gapChannel3 = document.getElementById("gapChannel3") as HTMLInputElement;
const gapResult = document.getElementById("gapResult") as HTMLDivElement;

function addChannelToGapScan(url: string) {
    if (!url) return;
    // Normalize URL to prevent duplicates (e.g., removing /videos)
    const cleanUrl = url.split("?")[0].replace(/\/(videos|featured|shorts|streams|playlists|community)$/i, "").replace(/\/$/, "");
    const inputs = [gapChannel1, gapChannel2, gapChannel3];
    if (inputs.some(input => input.value.trim().includes(cleanUrl))) return;
    const emptyInput = inputs.find(input => !input.value.trim());
    if (emptyInput) {
        emptyInput.value = cleanUrl;
    }
}

// SEO Audit Selectors
const seoTitle = document.getElementById("seoTitle") as HTMLInputElement;
const seoKeyword = document.getElementById("seoKeyword") as HTMLInputElement;
const seoDescription = document.getElementById("seoDescription") as HTMLTextAreaElement;
const seoTags = document.getElementById("seoTags") as HTMLInputElement;
const runSeoBtn = document.getElementById("runSeoBtn") as HTMLButtonElement;
const seoResult = document.getElementById("seoResult") as HTMLDivElement;

// Tag Generator Selectors
const tagKeyword = document.getElementById("tagKeyword") as HTMLInputElement;
const tagNiche = document.getElementById("tagNiche") as HTMLInputElement;
const runTagBtn = document.getElementById("runTagBtn") as HTMLButtonElement;
const tagResult = document.getElementById("tagResult") as HTMLDivElement;

// History Selectors
const historyList = document.getElementById("historyList") as HTMLDivElement;
const trackedKeywordsList = document.getElementById("trackedKeywordsList") as HTMLDivElement;

keyword.addEventListener("input", () => {
    const count = clamp(keyword.value.split(",").map(value => value.trim()).filter(Boolean).length, 1, 3);
    const cost = document.getElementById("gapCreditCost");
    if (cost) cost.textContent = `⚡ -${count}`;
});

// ─── History System ─────────────────────────────────────────────────────────────

interface HistoryEntry {
    id: string;
    channelName: string;
    channelUrl: string;
    niche: string;
    savedAt: number;
    metrics: { viewVelocity: number; hitRate: number; averageViews: number; postsPerWeek: number; uploadConsistency: number };
    data: unknown; // full ChannelAnalysisResponse for re-render
}

async function saveAnalysisToHistory(data: ChannelAnalysisResponse): Promise<void> {
    try {
        const stored = await chrome.storage.local.get("analysisHistory");
        const history: HistoryEntry[] = (stored.analysisHistory as HistoryEntry[] | undefined) ?? [];
        const entry: HistoryEntry = {
            id: `${Date.now()}`,
            channelName: data.channel?.name ?? "Unknown Channel",
            channelUrl: data.channel?.url ?? "",
            niche: data.niche ?? "General",
            savedAt: Date.now(),
            metrics: {
                viewVelocity: data.metrics.viewVelocity,
                hitRate: data.metrics.hitRate,
                averageViews: data.metrics.averageViews,
                postsPerWeek: data.metrics.postsPerWeek,
                uploadConsistency: data.metrics.uploadConsistency,
            },
            data,
        };
        // Keep only the last 5
        const updated = [entry, ...history].slice(0, 5);
        await chrome.storage.local.set({ analysisHistory: updated });
    } catch { /* non-blocking */ }
}

async function renderHistoryTab(): Promise<void> {
    try {
        const stored = await chrome.storage.local.get("analysisHistory");
        const history: HistoryEntry[] = (stored.analysisHistory as HistoryEntry[] | undefined) ?? [];
        if (!history.length) {
            historyList.innerHTML = '<div class="history-empty">No analyses yet.<br/>Run a Channel Analysis to see history here.</div>';
            return;
        }
        historyList.innerHTML = history.map(h => `
            <div class="history-card" data-id="${escapeHtml(h.id)}">
                <div class="history-card-header">
                    <span class="history-channel">${escapeHtml(h.channelName)}</span>
                    <span class="history-date">${new Date(h.savedAt).toLocaleDateString()}</span>
                </div>
                <div style="display:flex;align-items:center;gap:6px;margin-bottom:6px">
                    <span class="history-niche">${escapeHtml(h.niche)}</span>
                </div>
                <div class="history-meta">
                    <span>⚡ ${h.metrics.viewVelocity}/100 vel</span>
                    <span>⭐ ${h.metrics.hitRate}/100 hit</span>
                    <span>👁️ ${formatNumber(h.metrics.averageViews)} avg</span>
                    <span>${postsPerWeekLabel(h.metrics.postsPerWeek)}</span>
                </div>
            </div>
        `).join("");

        historyList.querySelectorAll<HTMLElement>(".history-card").forEach(card => {
            card.addEventListener("click", () => {
                const id = card.dataset.id;
                const entry = history.find(h => h.id === id);
                if (!entry) return;
                // Switch to channel tab and re-render
                document.querySelector<HTMLButtonElement>('[data-tab="channel"]')?.click();
                renderChannelAnalysis(entry.data as ChannelAnalysisResponse);
                // Show a subtle "loaded from history" banner
                const banner = document.createElement("div");
                banner.className = "success-banner";
                banner.style.marginBottom = "8px";
                banner.innerHTML = `🕐 Loaded from history · ${new Date(entry.savedAt).toLocaleString()}`;
                channelResult.prepend(banner);
                setTimeout(() => banner.remove(), 4000);
            });
        });
    } catch { /* ignore */ }
}

// ─── Tracked Keywords ──────────────────────────────────────────────────────────

async function trackKeyword(kw: string, gapScore: number): Promise<void> {
    try {
        const stored = await chrome.storage.local.get("trackedKeywords");
        const tracked: Array<{ keyword: string; gapScore: number; trackedAt: number }> =
            (stored.trackedKeywords as Array<{ keyword: string; gapScore: number; trackedAt: number }> | undefined) ?? [];
        if (tracked.some(t => t.keyword === kw)) return; // already tracked
        tracked.unshift({ keyword: kw, gapScore, trackedAt: Date.now() });
        await chrome.storage.local.set({ trackedKeywords: tracked.slice(0, 20) });
        renderTrackedKeywords();
    } catch { /* ignore */ }
}

async function renderTrackedKeywords(): Promise<void> {
    try {
        const stored = await chrome.storage.local.get("trackedKeywords");
        const tracked: Array<{ keyword: string; gapScore: number; trackedAt: number }> =
            (stored.trackedKeywords as Array<{ keyword: string; gapScore: number; trackedAt: number }> | undefined) ?? [];
        if (!tracked.length) {
            trackedKeywordsList.innerHTML = '<div class="history-empty">No tracked keywords.<br/>Click "📡 Track" in Gap Scanner results.</div>';
            return;
        }
        trackedKeywordsList.innerHTML = tracked.map(t => `
            <div style="display:flex;align-items:center;gap:8px;padding:7px 0;border-bottom:1px solid #1e1e22">
                <span style="flex:1;font-size:11px;color:#e4e4e7;font-family:monospace">${escapeHtml(t.keyword)}</span>
                <span style="font-size:10px;color:#818cf8;font-family:monospace">${t.gapScore.toFixed(1)}/10</span>
                <button class="untrack-btn" data-kw="${escapeHtml(t.keyword)}" style="font-size:9px;color:#52525b;background:none;border:1px solid #1e1e22;border-radius:4px;padding:2px 6px;cursor:pointer;font-family:monospace">✕</button>
            </div>
        `).join("");
        trackedKeywordsList.querySelectorAll<HTMLButtonElement>(".untrack-btn").forEach(btn => {
            btn.addEventListener("click", async () => {
                const kw = btn.dataset.kw ?? "";
                const s = await chrome.storage.local.get("trackedKeywords");
                const arr = (s.trackedKeywords as Array<{ keyword: string }> | undefined) ?? [];
                await chrome.storage.local.set({ trackedKeywords: arr.filter(t => t.keyword !== kw) });
                renderTrackedKeywords();
            });
        });
    } catch { /* ignore */ }
}

// ─── Tab Management ────────────────────────────────────────────────────────────

let activeTab = "channel";

document.querySelectorAll<HTMLButtonElement>(".tab-btn").forEach(btn => {
    btn.addEventListener("click", () => {
        const tab = btn.dataset.tab!;
        document.querySelectorAll(".tab-btn").forEach(b => b.classList.remove("active"));
        document.querySelectorAll(".tab-content").forEach(c => c.classList.remove("active"));
        btn.classList.add("active");
        document.getElementById(`tab-${tab}`)?.classList.add("active");
        activeTab = tab;
        // Load history + tracked keywords when user opens the History tab
        if (tab === "history") {
            renderHistoryTab();
            renderTrackedKeywords();
        }
        // Refresh pairing status when user opens the Settings tab
        if (tab === "settings") {
            void refreshPairingStatus();
        }
    });
});


// ─── Utility Functions ─────────────────────────────────────────────────────────

function showLoading(container: HTMLElement, msg: string, sub?: string, steps?: string[]) {
    const stepsHtml = steps ? `
        <div class="loading-steps">
            ${steps.map((s, i) => `<div class="loading-step" id="step-${i}"><div class="step-dot"></div>${escapeHtml(s)}</div>`).join("")}
        </div>` : "";
    container.innerHTML = `
        <div class="loading-state">
            <div class="spinner"></div>
            <div class="loading-text">${escapeHtml(msg)}</div>
            ${sub ? `<div class="loading-sub">${escapeHtml(sub)}</div>` : ""}
            ${stepsHtml}
        </div>`;
}

function showError(container: HTMLElement, msg: string) {
    const error = document.createElement("div");
    error.className = "error-state";
    error.textContent = `⚠️ ${msg}`;
    container.replaceChildren(error);
}

function showSignInError(container: HTMLElement, feature: string) {
    const error = document.createElement("div");
    error.className = "error-state";
    error.append("⚠️ Sign in at ");
    const link = document.createElement("a");
    link.href = API_URL;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    link.textContent = "gaptuber.app";
    link.style.cssText = "color:#fbbf24;text-decoration:underline";
    error.append(link, ` to use ${feature}.`);
    container.replaceChildren(error);
}

function escapeHtml(value: unknown): string {
    return String(value ?? "").replace(/[&<>"']/g, character => ({
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&#39;",
    })[character]!);
}

/**
 * Extracts the YouTube video ID from a watch URL or bare ID string.
 * Supports: youtube.com/watch?v=ID, youtu.be/ID, youtube.com/shorts/ID, bare ID.
 */
function extractVideoId(input: string): string | null {
    const trimmed = input.trim();
    // Bare ID (11 chars, standard YouTube ID alphabet)
    if (/^[A-Za-z0-9_-]{11}$/.test(trimmed)) return trimmed;
    const m = trimmed.match(/(?:youtube\.com\/(?:watch\?v=|shorts\/|embed\/)|youtu\.be\/)([A-Za-z0-9_-]{11})/);
    return m ? m[1] : null;
}

function clamp(value: number, min: number, max: number): number {
    return Math.min(max, Math.max(min, Number.isFinite(value) ? value : min));
}

const SCORE_TOOLTIPS: Record<string, string> = {
    "Velocity": "How fast recent videos are growing views/day vs older ones. >57 = growing, 43-57 = stable, <43 = declining.",
    "Consistency": "How regularly the channel publishes. 100 = perfectly consistent posting cadence.",
    "Hit Rate": "How much better the top 3 videos perform vs the channel median. Higher = stronger hit potential.",
    "SEO": "Search demand vs competition for this keyword. Higher = easier to rank with strong demand.",
    "Growth": "Channel growth alignment + topic trend acceleration. Higher = rising opportunity.",
    "Gap": "Combined opportunity score: SEO + Growth + Uniqueness. Higher = bigger gap to fill.",
    "Unique": "How underserved this topic is vs the channel's existing content. Higher = fresher angle.",
    "Trending": "Recent upload activity in this topic cluster. Higher = more creators are covering it now.",
    "Gap Size": "How much of this topic the channel is NOT covering. Higher = bigger content gap to exploit.",
};

function scoreBar(label: string, score: number, fillClass: string): string {
    const tip = SCORE_TOOLTIPS[label] ?? "";
    const safeScore = clamp(score, 0, 100);
    return `
        <div class="score-item">
            <span class="score-label" title="${escapeHtml(tip)}">${escapeHtml(label)}${tip ? ' <span style="color:#4b5563;font-size:8px">?</span>' : ""}</span>
            <div class="score-track"><div class="score-fill ${escapeHtml(fillClass)}" style="width:${safeScore}%"></div></div>
            <span class="score-pct">${safeScore}%</span>
        </div>`;
}

function competitionBadge(level: string): string {
    const cls = level === "Low" ? "badge-green" : level === "Medium" ? "badge-amber" : "badge-red";
    return `<span class="badge ${cls}">${escapeHtml(level)}</span>`;
}

function formatNumber(n: number): string {
    if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
    if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
    return n.toString();
}

function postsPerWeekLabel(ppw: number): string {
    if (!ppw || ppw <= 0) return "?";
    if (ppw >= 7) return "Daily";
    if (ppw >= 4) return `${Math.round(ppw)}×/week`;
    if (ppw >= 1) return `${Math.round(ppw)}×/week`;
    const perMonth = Math.round(ppw * 4);
    return perMonth <= 1 ? "~1×/month" : `~${perMonth}×/month`;
}

async function getExtensionCredential(): Promise<string | undefined> {
    try {
        const stored = await chrome.storage.session.get(["extensionCredential"]);
        return (stored.extensionCredential as string | undefined);
    } catch {
        return undefined;
    }
}

function csvCell(value: unknown): string {
    let text = String(value ?? "");
    // Spreadsheet programs may execute cells beginning with these characters.
    if (/^[=+\-@]/.test(text)) text = `'${text}`;
    return `"${text.replace(/"/g, '""')}"`;
}

async function updateAuthStatus(): Promise<void> {
    const dot = document.getElementById("authDot");
    if (!dot) return;
    const credential = await getExtensionCredential();
    if (!credential) {
        dot.classList.remove("online");
        dot.title = "Not paired with GapTuber extension";
        return;
    }
    try {
        const response = await fetch(`${API_URL}/api/credits/balance`, {
            headers: { "X-Extension-Token": credential },
            cache: "no-store",
            signal: AbortSignal.timeout(10_000),
        });
        if (!response.ok) throw new Error("Session unavailable");
        const data = await response.json() as { credits?: number };
        dot.classList.add("online");
        dot.title = `Paired${typeof data.credits === "number" ? ` · ${data.credits} credits` : ""}`;
    } catch {
        dot.classList.remove("online");
        dot.title = "Pair extension at gaptuber.app";
    }
}

// ─── Save Scan to Dashboard DB ─────────────────────────────────────────────────

function showToast(msg: string, type: "success" | "error" | "warn" = "success") {
    const existing = document.getElementById("gt-toast");
    if (existing) existing.remove();
    const toast = document.createElement("div");
    toast.id = "gt-toast";
    const bg = type === "success" ? "rgba(16,185,129,0.15)" : type === "warn" ? "rgba(251,191,36,0.12)" : "rgba(239,68,68,0.12)";
    const border = type === "success" ? "rgba(16,185,129,0.3)" : type === "warn" ? "rgba(251,191,36,0.3)" : "rgba(239,68,68,0.3)";
    const color = type === "success" ? "#34d399" : type === "warn" ? "#fbbf24" : "#f87171";
    toast.style.cssText = `position:fixed;top:10px;left:50%;transform:translateX(-50%);background:${bg};border:1px solid ${border};border-radius:8px;padding:7px 14px;font-size:11px;color:${color};font-weight:600;z-index:9999;white-space:nowrap;box-shadow:0 4px 20px rgba(0,0,0,0.4);animation:fadeIn 0.2s ease`;
    toast.textContent = msg;
    document.body.appendChild(toast);
    setTimeout(() => toast.remove(), 3500);
}

// Save a single gap idea as a VideoIdea to the user's channel blueprint
async function saveIdeaToVault(gap: GapItem, keyword: string): Promise<boolean> {
    try {
        const credential = await getExtensionCredential();
        const res = await fetch(`${API_URL}/api/save-idea`, {
            method: "POST",
            credentials: "include",
            headers: {
                "Content-Type": "application/json",
                ...(credential ? { "X-Extension-Token": credential } : {}),
            },
            body: JSON.stringify({
                ideas: [{
                    title: gap.title,
                    hook: gap.hook,
                    format: gap.format,
                    whyItWorks: gap.reasoning,
                    estimatedViewPotential: gap.gapScore >= 8 ? "high" : gap.gapScore >= 5 ? "medium" : "low",
                    targetAudience: gap.targetAudience ?? "",
                    signalSource: `extension-gapscan:${keyword}`,
                    tags: [],
                    scanId: gap.scanId,
                    gapId: gap.id,
                }],
                mode: "append",
            }),
        });
        const data = await res.json() as { success: boolean; error?: string };
        if (res.status === 401) {
            const dashUrl = "gaptuber.app";
            showToast(`⚠️ Sign in at ${dashUrl} to save ideas`, "warn");
            return false;
        } else if (data.success) {
            showToast("💡 Idea saved to your Vault!");
            return true;
        } else {
            showToast("❌ " + (data.error ?? "Failed to save idea"), "error");
            return false;
        }
    } catch (err) {
        console.error("[SaveIdea] Error:", err);
        showToast("❌ Could not reach the dashboard server", "error");
        return false;
    }
}

// ─── Channel Detection ─────────────────────────────────────────────────────────

async function detectCurrentChannel(): Promise<string | null> {
    try {
        const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
        const tab = tabs[0];
        if (!tab?.url) return null;
        const url = new URL(tab.url);
        if (!url.hostname.includes("youtube.com")) return null;
        const path = url.pathname;
        const handleMatch = path.match(/^\/@([A-Za-z0-9_.\-]+)/);
        if (handleMatch) return `https://www.youtube.com/@${handleMatch[1]}`;
        const channelMatch = path.match(/^\/channel\/([A-Za-z0-9_\-]+)/);
        if (channelMatch) return `https://www.youtube.com/channel/${channelMatch[1]}`;
        return null;
    } catch { return null; }
}


// ─── Keyword Chips ─────────────────────────────────────────────────────────────

function renderKeywordChips(kw: string) {
    if (!kw.trim()) { keywordChipsEl.innerHTML = ""; return; }
    const suggestions = [
        `${kw} tutorial 2026`, `beginner guide to ${kw}`, `${kw} explained`,
        `${kw} tips & tricks`, `${kw} crash course`, `${kw} vs alternatives`,
        `how to ${kw}`, `${kw} for beginners`,
    ];
    keywordChipsEl.innerHTML = suggestions.map(s => `
        <div class="kw-chip" data-value="${escapeHtml(s)}">
            <span>${escapeHtml(s)}</span><span class="kw-chip-add">+</span>
        </div>`).join("");
    keywordChipsEl.querySelectorAll<HTMLElement>(".kw-chip").forEach(chip => {
        chip.addEventListener("click", () => {
            keyword.value = chip.dataset.value ?? "";
            keywordChipsEl.innerHTML = "";
        });
    });
}

let kwDebounce: ReturnType<typeof setTimeout>;
keyword.addEventListener("input", () => {
    clearTimeout(kwDebounce);
    kwDebounce = setTimeout(() => renderKeywordChips(keyword.value), 300);
});

// ─── Channel Analysis ──────────────────────────────────────────────────────────

async function runChannelAnalysis() {
    // Active tab URL is captured by background.ts on extension icon click
    // (toolbar-action invocation under activeTab permission) and stored for
    // the side panel to consume. No content script, no DOM scraping.
    const stored = await chrome.storage.local.get(["gaptuber_active_tab_url"]);
    const detectedUrl = (stored.gaptuber_active_tab_url as string | undefined);

    // Consume the stored URL so it is not reused stale
    await chrome.storage.local.remove(["gaptuber_active_tab_url"]);

    if (!detectedUrl) {
        showError(channelResult, "Click the GapTuber extension icon on a YouTube channel page first, then try again.");
        return;
    }

    // Normalize the URL
    let channelUrl = detectedUrl.split("?")[0].replace(/\/$/, "");
    channelUrl = channelUrl.replace(/\/(featured|shorts|streams|playlists|community)$/i, "");

    const isChannelPage = /youtube\.com\/@|youtube\.com\/channel\//i.test(channelUrl);
    if (!isChannelPage) {
        showError(channelResult, "Please navigate to a YouTube channel page and click the extension icon to capture it.");
        return;
    }

    // Reset Gap Scan inputs and results
    keyword.value = "";
    gapChannel1.value = "";
    gapChannel2.value = "";
    gapChannel3.value = "";
    gapResult.innerHTML = "";

    const confirmed = window.confirm(`Analyze this channel?\n${channelUrl}`);
    if (!confirmed) {
        channelResult.innerHTML = `<div style="text-align:center;padding:20px 0;color:#475569;font-size:11.5px">Channel analysis cancelled.</div>`;
        return;
    }

    const credential = await getExtensionCredential();
    if (!credential) {
        showError(channelResult, "Pair the extension first (Settings → Generate Pairing Code).");
        return;
    }

    showLoading(channelResult, `Analyzing channel...`, "Fetching channel data via YouTube API", [
        "Resolving channel",
        "Collecting videos",
        "Computing metrics",
        "Running AI analysis",
    ]);

    const stepTimers: ReturnType<typeof setTimeout>[] = [];
    const advanceStep = (idx: number) => {
        const el = document.getElementById(`step-${idx}`);
        if (el) {
            el.style.color = "#34d399";
            const dot = el.querySelector(".step-dot") as HTMLElement | null;
            if (dot) { dot.style.background = "#34d399"; dot.style.boxShadow = "0 0 6px #34d399"; }
        }
    };
    stepTimers.push(setTimeout(() => advanceStep(0), 800));
    stepTimers.push(setTimeout(() => advanceStep(1), 3000));
    stepTimers.push(setTimeout(() => advanceStep(2), 6000));
    stepTimers.push(setTimeout(() => advanceStep(3), 10000));
    const clearStepTimers = () => stepTimers.forEach(t => clearTimeout(t));

    try {
        const res = await fetch(`${API_URL}/api/channel-analyze`, {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                "X-Extension-Token": credential,
            },
            body: JSON.stringify({
                channelUrl,
            }),
        });

        if (res.status === 429) {
            const d = await res.json() as { error: string };
            clearStepTimers();
            showError(channelResult, d.error ?? "API quota exceeded. Try again tomorrow.");
            return;
        }
        if (res.status === 401) {
            clearStepTimers();
            showSignInError(channelResult, "Channel Analysis");
            return;
        }
        if (!res.ok) {
            const d = await res.json() as { error?: string; message?: string };
            clearStepTimers();
            showError(channelResult, d.error ?? d.message ?? "Analysis failed. Please retry.");
            return;
        }

        const data = await res.json() as ChannelAnalysisResponse;
        clearStepTimers();
        if (!data.success) { showError(channelResult, "Analysis returned empty. Please retry."); return; }
        renderChannelAnalysis(data);
    } catch (err) {
        clearStepTimers();
        console.error("[Channel Analyze]", err);
        showError(channelResult, "Could not reach the server. Check your connection.");
    }
}

function renderChannelAnalysis(r: ChannelAnalysisResponse) {
    const { metrics, niche, summary, keywords, competitors, contentOpportunityGaps, growthActions, revenue, uploadSchedule, topPerformers } = r;
    const trendIcon = metrics.recentTrend === "growing" ? "📈" : metrics.recentTrend === "stable" ? "➡️" : "📉";
    const subCount = r.channel?.subscribers;
    const subLabel = subCount && subCount > 0 ? formatNumber(subCount) + " subs" : "";
    const avgViews = metrics.averageViews;

    channelResult.innerHTML = `
        <!-- Channel Header -->
        <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:6px">
            <div class="niche-badge" style="margin-bottom:0">🎯 ${escapeHtml(niche)}</div>
            ${subLabel ? `<div style="font-size:10px;font-weight:700;color:#64748b;font-family:monospace">👤 ${escapeHtml(subLabel)}</div>` : ""}
        </div>
        <div class="channel-summary">${escapeHtml(summary)}</div>

        <!-- Key Metrics (2×2 grid — 4 cards) -->
        <div class="metrics-grid" style="grid-template-columns:repeat(2,1fr)">
            <div class="metric-card">
                <div class="metric-value" style="color:${metrics.viewVelocity >= 57 ? '#34d399' : metrics.viewVelocity >= 43 ? '#fbbf24' : '#f87171'}">${metrics.viewVelocity}</div>
                <div class="metric-label">${trendIcon} Velocity</div>
                <div class="metric-sub">/100</div>
            </div>
            <div class="metric-card">
                <div class="metric-value">${metrics.hitRate}</div>
                <div class="metric-label">⭐ Hit Rate</div>
                <div class="metric-sub">/100</div>
            </div>
            <div class="metric-card">
                <div class="metric-value">${formatNumber(metrics.averageViews)}</div>
                <div class="metric-label">👁️ Avg Views</div>
                <div class="metric-sub">per video</div>
            </div>
            <div class="metric-card">
                <div class="metric-value">${postsPerWeekLabel(metrics.postsPerWeek)}</div>
                <div class="metric-label">📅 Posts/Week</div>
                <div class="metric-sub">frequency</div>
            </div>
        </div>

        <!-- Score Bars -->
        <div class="card">
            <div class="card-title" style="margin-bottom:8px">📊 Channel Health Scores</div>
            ${scoreBar("Velocity", metrics.viewVelocity, "fill-emerald")}
            ${scoreBar("Consistency", metrics.uploadConsistency, "fill-blue")}
            ${scoreBar("Hit Rate", metrics.hitRate, "fill-amber")}
        </div>

        <!-- Top Performers -->
        ${topPerformers.length ? `
        <div class="section-divider">🏆 Top Performing Videos</div>
        ${topPerformers.slice(0, 3).map(v => `
            <div class="card" style="padding:8px 10px">
                <div style="font-size:11.5px;font-weight:600;color:#e2e8f0;line-height:1.35;margin-bottom:4px">${escapeHtml(v.title)}</div>
                <div style="display:flex;gap:10px;align-items:center;font-size:10px;color:#64748b">
                    <span>👁️ ${formatNumber(v.views)}</span>
                    <span>📅 ${new Date(v.uploadDate).toLocaleDateString()}</span>
                    ${v.likeRate && parseFloat(v.likeRate) > 0
            ? `<span style="color:${parseFloat(v.likeRate) >= 4 ? '#34d399' : '#64748b'}">❤️ ${v.likeRate}%</span>`
            : `<span style="color:#3f3f46;font-size:9px;font-family:monospace">❤️ N/A</span>`}
                    ${v.views >= avgViews * 3 ? '<span style="background:rgba(251,191,36,.12);color:#fbbf24;font-size:9px;padding:1px 5px;border-radius:20px;font-weight:700">🔥 Viral</span>' : ""}
                </div>
            </div>`).join("")}` : ""}

        <!-- Keyword Opportunities -->
        <div class="section-divider">🔑 Keyword Opportunities (${keywords.length})
            <button id="exportKwCsv" title="Export keywords as CSV" style="margin-left:auto;background:rgba(99,102,241,.12);border:1px solid rgba(99,102,241,.3);color:#818cf8;font-size:8px;font-weight:700;padding:2px 7px;border-radius:10px;cursor:pointer;font-family:monospace;text-transform:uppercase;letter-spacing:.04em">💾 Export CSV</button>
        </div>
        ${keywords.map(kw => `
            <div class="kw-card" data-keyword="${escapeHtml(kw.keyword)}">
                <div class="kw-card-header">
                    <div class="kw-name">${escapeHtml(kw.keyword)}</div>
                    ${competitionBadge(kw.competition)}
                </div>
                <div style="display:flex;flex-direction:column;gap:3px">
                    ${scoreBar("SEO", kw.seoScore, "fill-blue")}
                    ${scoreBar("Growth", kw.growthScore, "fill-emerald")}
                    ${scoreBar("Gap", kw.gapScore, "fill-purple")}
                    ${scoreBar("Unique", kw.uniquenessScore, "fill-amber")}
                </div>
                <div class="kw-reasoning">${escapeHtml(kw.reasoning)}</div>
                <div class="kw-hook">"${escapeHtml(kw.hook)}"</div>
            </div>`).join("")}

        <!-- Content Opportunity Gaps -->
        ${contentOpportunityGaps.length ? `
        <div class="section-divider">⚡ Content Opportunity Gaps</div>
        ${contentOpportunityGaps.map(g => `
            <div class="gap-index-card">
                <div class="gap-index-header">
                    <span class="gap-index-name">${escapeHtml(g.clusterName)}</span>
                    <span class="opportunity-score">${g.opportunityIndex}/100</span>
                </div>
                ${scoreBar("Trending", g.trendingAcceleration, "fill-emerald")}
                ${scoreBar("Gap Size", Math.round(100 - g.channelPresence), "fill-purple")}
                <div class="gap-insight">${escapeHtml(g.insight)}</div>
            </div>`).join("")}` : ""}

        <!-- Growth Actions -->
        ${growthActions.length ? `
        <div class="section-divider">🚀 30-Day Growth Actions</div>
        ${growthActions.map((action, i) => `
            <div class="action-item">
                <div class="action-num">${i + 1}</div>
                <div class="action-text">${escapeHtml(action)}</div>
            </div>`).join("")}` : ""}

        <!-- Competitors -->
        ${competitors.length ? `
        <div class="section-divider">🏆 Competitors <span class="ai-tag">(AI-identified)</span></div>
        ${competitors.map(c => `
            <div class="competitor-card">
                <span class="competitor-handle">${escapeHtml(c.handle)}</span>
                <span class="competitor-reason">${escapeHtml(c.reason)}</span>
                <span class="overlap-pct">${c.topicOverlap}%</span>
                <button class="add-btn" data-url="https://www.youtube.com/${escapeHtml(c.handle)}">+ Add</button>
                <button class="analyze-btn" data-url="https://www.youtube.com/${escapeHtml(c.handle)}">🔍 Analyze</button>
            </div>`).join("")}` : ""}

        <!-- Top Patterns -->
        ${r.topPatterns.length ? `
        <div class="section-divider">💡 Content Patterns That Work</div>
        <div class="card">
            ${r.topPatterns.map((p, i) => `
                <div style="display:flex;gap:6px;padding:4px 0;border-bottom:1px solid #1e293b;font-size:11px;color:#94a3b8">
                    <span style="color:#6366f1;font-weight:700">${i + 1}.</span>${escapeHtml(p)}
                </div>`).join("")}
        </div>` : ""}

        <a href="${API_URL}/dashboard" target="_blank" class="view-all" style="margin-top:10px">
            View Full Dashboard →
        </a>
    `;

    // Wire competitor add buttons
    channelResult.querySelectorAll<HTMLElement>(".add-btn").forEach(btn => {
        btn.addEventListener("click", () => {
            const url = btn.dataset.url ?? "";
            btn.textContent = "✓ Added";
            btn.style.color = "#34d399";
            addChannelToGapScan(url);
        });
    });

    // Save this analysis to history (fire-and-forget)
    saveAnalysisToHistory(r);

    // Wire keyword card clicks → switch to gap scan tab + scroll to top
    channelResult.querySelectorAll<HTMLElement>(".kw-card").forEach(card => {
        card.addEventListener("click", () => {
            keyword.value = card.dataset.keyword ?? "";
            document.querySelector<HTMLButtonElement>('[data-tab="gap"]')?.click();
            // Scroll panel to top so the keyword input + scan button are immediately visible
            document.querySelector<HTMLElement>(".main-scroll")?.scrollTo({ top: 0, behavior: "smooth" });
        });
    });

    // Wire CSV export button
    document.getElementById("exportKwCsv")?.addEventListener("click", (e) => {
        e.stopPropagation();
        const header = ["Keyword", "Competition", "SEO Score", "Growth Score", "Gap Score", "Uniqueness Score", "Hook"];
        const rows = keywords.map(kw => [
            csvCell(kw.keyword),
            csvCell(kw.competition),
            String(kw.seoScore),
            String(kw.growthScore),
            String(kw.gapScore),
            String(kw.uniquenessScore),
            csvCell(kw.hook),
        ].join(","));
        const csv = [header.join(","), ...rows].join("\n");
        const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = `gaptuber-keywords-${niche.replace(/\s+/g, "-").toLowerCase()}.csv`;
        a.click();
        URL.revokeObjectURL(url);
    });
}


// ─── Gap Scan Response (comment mining mode) ──────────────────────────────────

interface GapScannerResponse {
    success: boolean;
    scanId?: string;
    keyword: string;
    gaps: GapItem[];
    overallOpportunity?: string;
    commentInsights?: {
        totalAnalyzed: number;
        frustrationRate: number;
        topPainPoints: string[];
        topQuestions: string[];
    };
}

// ─── Multi-Keyword Cluster Scanner ────────────────────────────────────────────

async function runMultiKeywordScan(keywords: string[]): Promise<void> {
    const channels = [gapChannel1.value.trim(), gapChannel2.value.trim(), gapChannel3.value.trim()].filter(Boolean);
    const credential = await getExtensionCredential();

    showLoading(gapResult,
        `Scanning ${keywords.length} keyword cluster...`,
        keywords.map((k, i) => `${i + 1}. ${k}`).join(" · "),
        [
            `Analyzing: ${keywords[0]}`,
            keywords[1] ? `Analyzing: ${keywords[1]}` : "Processing...",
            keywords[2] ? `Analyzing: ${keywords[2]}` : "Merging results",
            "Synthesizing cluster gaps",
        ]
    );

    const results: AnalyzeResponse[] = [];

    // Run scans in parallel (up to 3 keywords at once)
    await Promise.all(keywords.slice(0, 3).map(async (kw, idx) => {
        try {
            const res = await fetch(`${API_URL}/api/analyze`, {
                method: "POST",
                credentials: "include",
                headers: { "Content-Type": "application/json", ...(credential ? { "X-Extension-Token": credential } : {}) },
                body: JSON.stringify({ keyword: kw, competitors: channels }),
            });
            if (res.ok) {
                const data = await res.json() as AnalyzeResponse;
                if (data.success && data.gaps?.length) results.push(data);
            }
        } catch { /* skip failed keywords */ }
    }));

    if (!results.length) {
        showError(gapResult, "No gaps found across the keyword cluster. Try different keywords or add competitor channels.");
        return;
    }

    // Merge all gaps, tag each with its source keyword
    const allGaps = results.flatMap(r =>
        (r.gaps ?? []).map(g => ({ ...g, scanId: g.scanId ?? r.scanId, _sourceKw: r.keyword }))
    );

    // Deduplicate by title similarity (Jaccard > 60% = same gap)
    const uniqueGaps: typeof allGaps = [];
    for (const g of allGaps) {
        const wordsA = new Set(g.title.toLowerCase().split(/\s+/).filter(w => w.length > 3));
        const isDupe = uniqueGaps.some(existing => {
            const wordsB = new Set(existing.title.toLowerCase().split(/\s+/).filter(w => w.length > 3));
            const intersection = [...wordsA].filter(w => wordsB.has(w)).length;
            const union = new Set([...wordsA, ...wordsB]).size;
            return union > 0 && intersection / union > 0.6;
        });
        if (!isDupe) uniqueGaps.push(g);
    }

    // Re-rank by gap score
    uniqueGaps.sort((a, b) => b.gapScore - a.gapScore);

    // Blend analytics across keywords (use first result with analytics as primary)
    const primaryResult = results.find(r => r.analytics) ?? results[0];
    const mergedData: AnalyzeResponse = {
        ...primaryResult,
        keyword: keywords.join(" · "),
        gaps: uniqueGaps.slice(0, 6), // Show up to 6 for cluster scans
        meta: {
            videoCount: results.reduce((s, r) => s + (r.meta?.videoCount ?? 0), 0),
            commentCount: results.reduce((s, r) => s + (r.meta?.commentCount ?? 0), 0),
            candidatesEvaluated: results.reduce((s, r) => s + (r.meta?.candidatesEvaluated ?? 0), 0),
            confidence: results.reduce((s, r) => s + (r.meta?.confidence ?? 0.75), 0) / results.length,
        },
    };

    // Show cluster banner
    renderGapResult(mergedData);

    // Insert cluster summary at top
    const clusterBanner = document.createElement("div");
    clusterBanner.style.cssText = "background:rgba(99,102,241,.08);border:1px solid rgba(99,102,241,.2);border-radius:10px;padding:9px 12px;margin-bottom:10px;font-size:10px;";
    clusterBanner.innerHTML = `
        <div style="font-weight:700;color:#818cf8;margin-bottom:4px;font-family:monospace;text-transform:uppercase;letter-spacing:.05em">🔗 Multi-Keyword Cluster (${results.length}/${keywords.length} analyzed)</div>
        ${keywords.map((k) => {
        const r = results.find(r => r.keyword === k);
        return `<span style="display:inline-block;margin:2px 3px 2px 0;padding:2px 7px;border-radius:5px;font-family:monospace;font-size:9px;${r ? 'background:rgba(52,211,153,.1);border:1px solid rgba(52,211,153,.25);color:#34d399' : 'background:rgba(239,68,68,.07);border:1px solid rgba(239,68,68,.2);color:#f87171'}">${escapeHtml(k)}${r ? ` · ${r.gaps?.length ?? 0} gaps` : ' (failed)'}</span>`;
    }).join("")}
        <div style="color:#52525b;margin-top:4px">${uniqueGaps.length} unique gaps across cluster · sorted by score</div>
    `;
    gapResult.insertAdjacentElement("afterbegin", clusterBanner);
}

// ─── Gap Scan ──────────────────────────────────────────────────────────────────

async function runGapScan() {
    const rawInput = keyword.value.trim();

    if (!rawInput) { showError(gapResult, "Type a keyword to run a gap scan."); return; }

    // ── Multi-keyword cluster detection ─────────────────────────────────────────
    // If user types "AI coding, vibe coding, web dev" — split by comma, run each in parallel
    const keywords = rawInput.split(",").map(k => k.trim()).filter(Boolean);
    if (keywords.length > 1) {
        await runMultiKeywordScan(keywords);
        return;
    }

    const kw = rawInput;

    // ── Detect active tab URL to choose mode ────────────────────────────────────
    const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
    const tabId = tabs[0]?.id;
    const tabUrl = tabs[0]?.url ?? "";

    const isVideoPage = tabUrl.includes("youtube.com/watch");
    const isChannelPage = /youtube\.com\/@|youtube\.com\/channel\//i.test(tabUrl);

    // ── Mode A: Comment Mining (API-based, explicit consent) ─────────────────────
    // Video URL is captured by background.ts on extension icon click (activeTab)
    // and stored for the side panel. Comments are fetched server-side via
    // commentThreads.list — no DOM scraping, no content script.
    if (isVideoPage) {
        const storedUrl = await chrome.storage.local.get(["gaptuber_active_tab_url"]);
        const detectedUrl = (storedUrl.gaptuber_active_tab_url as string | undefined);
        const videoId = detectedUrl ? extractVideoId(detectedUrl) : null;

        if (!videoId) {
            showError(gapResult, "Click the GapTuber extension icon on a YouTube video page first to capture the video.");
            return;
        }

        const consent = window.confirm(
            `Send comments from this video to GapTuber AI for gap analysis?\n\n` +
            `Video: ${detectedUrl}\n` +
            `Comments will be processed via the YouTube Data API (not scraped from the page) ` +
            `and used only for this analysis. They are not stored permanently.`
        );
        if (!consent) {
            gapResult.innerHTML = `<div style="text-align:center;padding:20px 0;color:#475569;font-size:11.5px">Comment mining cancelled.</div>`;
            return;
        }

        const credential = await getExtensionCredential();
        if (!credential) {
            showError(gapResult, "Pair the extension first (Settings → Generate Pairing Code).");
            return;
        }

        showLoading(gapResult, "Analyzing comments...", "Fetching comments via YouTube API", [
            "Requesting comment threads",
            "Running AI gap analysis",
            "Generating insights",
        ]);

        try {
            const res = await fetch(`${API_URL}/api/gap-scanner`, {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    "X-Extension-Token": credential,
                },
                body: JSON.stringify({
                    keyword: kw,
                    videoId,
                }),
            });

            if (!res.ok) {
                const err = await res.json() as { error?: string };
                showError(gapResult, err.error ?? "Gap scanner API error.");
                return;
            }

            const data = await res.json() as GapScannerResponse;
            if (!data.success || !data.gaps?.length) {
                showError(gapResult, "No gaps found. Try a video with more comments.");
                return;
            }
            renderGapResult({ ...data, analytics: null as never, meta: { videoCount: 0, commentCount: 0, candidatesEvaluated: data.gaps.length, confidence: 0.85 } });

            // Show comment insights banner
            if (data.commentInsights) {
                const ins = data.commentInsights;
                const insightBanner = `
                    <div style="background:rgba(239,68,68,0.08);border:1px solid rgba(239,68,68,0.2);border-radius:10px;padding:10px 12px;margin-bottom:8px">
                        <div style="font-size:10px;font-weight:700;color:#f87171;text-transform:uppercase;letter-spacing:0.06em;margin-bottom:6px">💬 Comment Mine Report</div>
                        <div style="font-size:11px;color:#94a3b8;margin-bottom:4px">😤 <strong style="color:#f87171">${ins.frustrationRate}%</strong> of comments express frustration or unanswered questions</div>
                        ${ins.topPainPoints.length ? `<div style="font-size:10px;color:#64748b;margin-top:5px">⚡ Top pain points: ${ins.topPainPoints.slice(0, 3).map(escapeHtml).join(" · ")}</div>` : ""}
                        ${ins.topQuestions.length ? `<div style="font-size:10px;color:#6366f1;margin-top:3px">❓ Top asks: ${ins.topQuestions.slice(0, 2).map(escapeHtml).join(" · ")}</div>` : ""}
                    </div>`;
                gapResult.insertAdjacentHTML("afterbegin", insightBanner);
            }
        } catch (err) {
            console.error("[Comment Mine]", err);
            showError(gapResult, "Unexpected error. Please try again.");
        }
        return;
    }

    // ── Mode B: Channel Scrape (existing flow) ──────────────────────────────────
    const channels = [gapChannel1.value.trim(), gapChannel2.value.trim(), gapChannel3.value.trim()].filter(Boolean);

    // Always analyze the channel you are currently looking at, plus any competitors added
    if (isChannelPage && tabUrl) {
        const cleanTabUrl = tabUrl.split("?")[0].replace(/\/(videos|featured|shorts|streams|playlists|community)$/i, "").replace(/\/$/, "");
        if (!channels.some(c => c.includes(cleanTabUrl))) {
            channels.unshift(cleanTabUrl);
        }
    }

    if (!channels.length) {
        showError(gapResult, "Open a YouTube video (comment mining) or add competitor channel URLs below.");
        return;
    }

    // Ensure we do not exceed 3 channels total (including the current page channel)
    const validChannels = channels.slice(0, 3).filter(c => { try { return new URL(c).hostname.includes("youtube.com"); } catch { return false; } });

    if (!validChannels.length) { showError(gapResult, "Enter valid YouTube channel URLs."); return; }
    if (!tabId) { showError(gapResult, "No active YouTube tab found."); return; }

    showLoading(gapResult, "Scanning channels...", "Analyzing video velocity & gaps", [
        "Scraping YouTube data",
        "Computing gap scores",
        "Running AI analysis",
        "Generating recommendations",
    ]);

    try {
        showLoading(gapResult, "Running AI analysis...", "Detecting content gaps with advanced algorithms (fetching competitor data via API)");

        const credential = await getExtensionCredential();

        const res = await fetch(`${API_URL}/api/analyze`, {
            method: "POST",
            credentials: "include",
            headers: { "Content-Type": "application/json", ...(credential ? { "X-Extension-Token": credential } : {}) },
            body: JSON.stringify({ keyword: kw, competitors: validChannels }),
        });

        if (res.status === 401) { showSignInError(gapResult, "Gap Scan"); return; }
        if (res.status === 429) { const d = await res.json() as { message: string }; showError(gapResult, d.message); return; }
        if (!res.ok) { const d = await res.json() as { message?: string }; showError(gapResult, d.message ?? "API error."); return; }

        const data = await res.json() as AnalyzeResponse;
        if (!data.success || !data.gaps?.length) { showError(gapResult, "No gaps found. Try different channels or keywords."); return; }
        renderGapResult(data);

    } catch (err) {
        console.error("[Gap Scan]", err);
        showError(gapResult, "Unexpected error. Please try again.");
    }
}


function renderGapResult(data: AnalyzeResponse) {
    const { analytics, meta } = data;
    const gaps = data.gaps.map(gap => ({ ...gap, scanId: gap.scanId ?? data.scanId }));
    const topGap = gaps[0]!;
    const scoreColor = topGap.gapScore >= 8 ? "#a78bfa" : topGap.gapScore >= 6 ? "#60a5fa" : topGap.gapScore >= 4 ? "#fbbf24" : "#64748b";

    const vScore = analytics?.velocity?.score ?? 0;
    const sScore = analytics?.saturation?.score ?? 0;
    const fScore = analytics?.frustration?.score ?? 0;
    const tScore = analytics?.trend?.score ?? 0;
    const cScore = analytics?.competition?.score ?? 0;
    const conf = meta?.confidence ?? 0;
    const sentiment = analytics?.frustration?.sentimentBreakdown ?? { frustrated: 0, neutral: 0, positive: 0 };

    gapResult.innerHTML = `
        <!-- Analytics Overview -->
        <div class="metrics-grid" style="margin-top:8px">
            <div class="metric-card">
                <div class="metric-value" style="color:${vScore >= 6 ? '#34d399' : '#fbbf24'}">${vScore.toFixed(1)}</div>
                <div class="metric-label">📈 Velocity</div>
                <div class="metric-sub">/10</div>
            </div>
            <div class="metric-card">
                <div class="metric-value" style="color:${sScore >= 6 ? '#34d399' : sScore >= 3 ? '#fbbf24' : '#f87171'}">${sScore.toFixed(1)}</div>
                <div class="metric-label">🎯 Open Space</div>
                <div class="metric-sub">↑ = more open</div>
            </div>
            <div class="metric-card">
                <div class="metric-value">${fScore.toFixed(1)}</div>
                <div class="metric-label">😤 Frustration</div>
                <div class="metric-sub">/10</div>
            </div>
            <div class="metric-card">
                <div class="metric-value">${tScore.toFixed(1)}</div>
                <div class="metric-label">📊 Trend</div>
                <div class="metric-sub">/10</div>
            </div>
            <div class="metric-card">
                <div class="metric-value">${cScore.toFixed(1)}</div>
                <div class="metric-label">🥊 Ease</div>
                <div class="metric-sub">/10</div>
            </div>
            <div class="metric-card">
                <div class="metric-value">${(conf * 100).toFixed(0)}%</div>
                <div class="metric-label">🎯 Confidence</div>
                <div class="metric-sub">data quality</div>
            </div>
        </div>



        <!-- Pain Points -->
        ${analytics?.frustration?.painPoints?.length ? `
        <div class="section-divider">😤 Audience Pain Points</div>
        <div style="display:flex;flex-wrap:wrap;gap:3px;margin-bottom:8px">
            ${analytics.frustration.painPoints.map(p => `<span class="pain-point">⚡ ${escapeHtml(p)}</span>`).join("")}
        </div>` : ""}

        <!-- Top Gap -->
        <div class="section-divider">🎯 Top Content Gaps (${gaps.length})</div>
        ${gaps.map((gap, i) => `
            <div class="gap-card">
                <div class="gap-card-header">
                    <span class="gap-label">Gap #${i + 1}</span>
                    <span class="gap-score-badge" style="background:${i === 0 ? scoreColor : 'rgba(255,255,255,0.15)'}">${gap.gapScore}/10</span>
                </div>
                <div class="gap-body">
                    <div class="gap-title" style="display:flex;align-items:flex-start;justify-content:space-between;gap:6px">
                        <span>${escapeHtml(gap.title)}</span>
                        <button class="copy-title-btn" data-copy="${escapeHtml(gap.title)}" title="Copy title" style="flex-shrink:0;background:rgba(99,102,241,.1);border:1px solid rgba(99,102,241,.25);color:#818cf8;font-size:9px;padding:2px 6px;border-radius:5px;cursor:pointer;font-family:monospace;white-space:nowrap">📋 Copy</button>
                    </div>
                    <div class="gap-hook">
                        <div class="hook-label" style="display:flex;align-items:center;justify-content:space-between">
                            <span>🎣 Hook</span>
                            <button class="copy-hook-btn" data-copy="${escapeHtml(gap.hook)}" title="Copy hook" style="background:rgba(99,102,241,.1);border:1px solid rgba(99,102,241,.25);color:#818cf8;font-size:9px;padding:2px 6px;border-radius:5px;cursor:pointer;font-family:monospace">📋 Copy</button>
                        </div>
                        <div class="hook-text">"${escapeHtml(gap.hook)}"</div>
                    </div>
                    <div class="gap-meta-grid">
                        <div class="gap-meta-item">
                            <div class="gap-meta-label">📹 Format</div>
                            <div class="gap-meta-value">${escapeHtml(gap.format)}</div>
                        </div>
                        <div class="gap-meta-item">
                            <div class="gap-meta-label">💰 Monetization</div>
                            <div class="gap-meta-value">${escapeHtml(gap.monetizationAngle)}</div>
                        </div>
                        ${gap.targetAudience ? `
                        <div class="gap-meta-item" style="grid-column:1/-1">
                            <div class="gap-meta-label">👥 Target Audience</div>
                            <div class="gap-meta-value">${escapeHtml(gap.targetAudience)}</div>
                        </div>` : ""}
                    </div>
                    ${gap.suggestedTitle ? `
                    <div style="background:rgba(52,211,153,0.06);border:1px solid rgba(52,211,153,0.15);border-radius:6px;padding:6px 8px;margin-top:6px;margin-bottom:6px">
                        <div style="font-size:9px;color:#34d399;font-weight:700;text-transform:uppercase;margin-bottom:2px">💡 Suggested Title</div>
                        <div style="font-size:11px;color:#f4f4f5;font-weight:600">"${escapeHtml(gap.suggestedTitle)}"</div>
                    </div>` : ""}
                    <div style="font-size:10px;color:#475569;margin-top:5px">${escapeHtml(gap.reasoning)}</div>
                    <button class="save-idea-btn" data-gap-idx="${i}" style="margin-top:8px;width:100%;padding:5px 0;border:1px solid rgba(16,185,129,0.25);background:rgba(16,185,129,0.06);border-radius:6px;color:#34d399;font-size:10px;font-weight:700;cursor:pointer;transition:all 0.2s;letter-spacing:0.04em;font-family:monospace;text-transform:uppercase">💾 Save Idea to Dashboard</button>
                </div>
            </div>`).join("")}



        <div style="font-size:10px;color:#475569;text-align:center;margin-top:8px">
            ${meta.videoCount} videos · ${meta.commentCount} comments · ${meta.candidatesEvaluated} candidates evaluated
        </div>
        <div style="display:flex;gap:6px;margin-top:8px">
            <button id="exportGapCsv" title="Download results as CSV" style="flex:1;padding:6px 0;border:1px solid rgba(99,102,241,0.3);background:rgba(99,102,241,0.08);border-radius:7px;color:#818cf8;font-size:10px;font-weight:700;cursor:pointer;font-family:monospace;letter-spacing:0.04em">💾 Export CSV</button>
            <button id="exportGapMd" title="Copy as Markdown for Notion" style="flex:1;padding:6px 0;border:1px solid rgba(99,102,241,0.3);background:rgba(99,102,241,0.08);border-radius:7px;color:#818cf8;font-size:10px;font-weight:700;cursor:pointer;font-family:monospace;letter-spacing:0.04em">📋 Copy Markdown</button>
        </div>
        <button id="trackKeywordBtn" class="track-btn" data-kw="${escapeHtml(data.keyword)}" data-score="${topGap.gapScore}">
            📡 Track This Keyword
        </button>
        <a href="${API_URL}/dashboard" target="_blank" class="view-all">View Full Dashboard →</a>
    `;



    // Wire Save Idea to Vault buttons
    const currentKeyword = data.keyword;
    gapResult.querySelectorAll<HTMLButtonElement>(".save-idea-btn").forEach(btn => {
        btn.addEventListener("click", async (e) => {
            e.stopPropagation();
            const idx = parseInt(btn.dataset.gapIdx ?? "0");
            const gap = gaps[idx];
            if (!gap) return;
            btn.disabled = true;
            btn.textContent = "Saving...";
            const saved = await saveIdeaToVault(gap, currentKeyword);
            btn.textContent = saved ? "✅ Saved to Vault" : "Retry Save";
            btn.disabled = saved;
            if (saved) {
                btn.style.borderColor = "rgba(16,185,129,0.5)";
                btn.style.background = "rgba(16,185,129,0.15)";
                btn.style.color = "#34d399";
            }
        });
    });

    // Wire Copy Title / Hook buttons
    const wireCopyBtn = (selector: string) => {
        gapResult.querySelectorAll<HTMLButtonElement>(selector).forEach(btn => {
            btn.addEventListener("click", async (e) => {
                e.stopPropagation();
                const text = btn.dataset.copy ?? "";
                try {
                    await navigator.clipboard.writeText(text);
                    const orig = btn.textContent!;
                    btn.textContent = "✅ Copied!";
                    btn.style.color = "#34d399";
                    setTimeout(() => { btn.textContent = orig; btn.style.color = ""; }, 1800);
                } catch {
                    btn.textContent = "❌ Failed";
                    setTimeout(() => { btn.textContent = "📋 Copy"; btn.style.color = ""; }, 1800);
                }
            });
        });
    };
    wireCopyBtn(".copy-title-btn");
    wireCopyBtn(".copy-hook-btn");

    // Wire Track Keyword button
    const trackBtn = document.getElementById("trackKeywordBtn") as HTMLButtonElement | null;
    if (trackBtn) {
        trackBtn.addEventListener("click", async () => {
            const kw = trackBtn.dataset.kw ?? data.keyword;
            const score = parseFloat(trackBtn.dataset.score ?? "5");
            await trackKeyword(kw, score);
            trackBtn.textContent = "✅ Tracking! View in History tab.";
            trackBtn.classList.add("tracked");
            trackBtn.disabled = true;
        });
    }

    // ── Wire Export CSV ────────────────────────────────────────────────────────
    document.getElementById("exportGapCsv")?.addEventListener("click", () => {
        const header = ["#", "Title", "Gap Score", "Hook", "Format", "Monetization", "Target Audience", "Reasoning"];
        const rows = gaps.map((g, i) => [
            String(i + 1),
            csvCell(g.title),
            String(g.gapScore),
            csvCell(g.hook),
            csvCell(g.format),
            csvCell(g.monetizationAngle),
            csvCell(g.targetAudience),
            csvCell(g.reasoning),
        ]);
        const csv = [header.join(","), ...rows.map(r => r.join(","))].join("\n");
        const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = `gaptuber-gaps-${data.keyword.replace(/\s+/g, "-").toLowerCase().slice(0, 40)}.csv`;
        a.click();
        URL.revokeObjectURL(url);
    });

    // ── Wire Copy Markdown (Notion-ready) ────────────────────────────────────
    document.getElementById("exportGapMd")?.addEventListener("click", async () => {
        const kw = data.keyword;
        const lines = [
            `# 🎯 Gap Scan: ${kw}`,
            ``,
            `> Generated by GapTuber · ${new Date().toLocaleDateString()}`,
            ``,
            ...gaps.flatMap((g, i) => [
                `## Gap #${i + 1} — ${g.title}`,
                `**Score:** ${g.gapScore}/10`,
                ``,
                `**Hook:** *"${g.hook}"*`,
                ``,
                `| Field | Value |`,
                `|---|---|`,
                `| Format | ${g.format} |`,
                `| Monetization | ${g.monetizationAngle} |`,
                `| Target Audience | ${g.targetAudience ?? "—"} |`,
                ``,
                `**Why this gap exists:** ${g.reasoning}`,
                ``,
                `---`,
                ``,
            ]),
        ].join("\n");
        const mdBtn = document.getElementById("exportGapMd") as HTMLButtonElement;
        try {
            await navigator.clipboard.writeText(lines);
            if (mdBtn) { mdBtn.textContent = "✅ Copied!"; mdBtn.style.color = "#34d399"; }
            setTimeout(() => { if (mdBtn) { mdBtn.textContent = "📋 Copy Markdown"; mdBtn.style.color = ""; } }, 2000);
        } catch {
            if (mdBtn) { mdBtn.textContent = "❌ Failed"; }
            setTimeout(() => { if (mdBtn) { mdBtn.textContent = "📋 Copy Markdown"; } }, 1800);
        }
    });
}


// ─── SEO Audit ────────────────────────────────────────────────────────────────
async function runSeoAudit() {
    const titleVal = seoTitle.value.trim();
    const kwVal = seoKeyword.value.trim();
    const descVal = seoDescription.value.trim();
    const tagsVal = seoTags.value.trim();

    if (!titleVal || !kwVal) {
        showError(seoResult, "Please enter a Video Title and a Primary Keyword.");
        return;
    }

    showLoading(seoResult, "Auditing SEO...", "Analyzing metadata & querying AI recommendations", [
        "Analyzing Title relevance",
        "Evaluating Description density",
        "Checking Tag discoverability",
        "Generating optimization suggestions",
    ]);

    const credential = await getExtensionCredential();

    try {
        const payload = {
            title: titleVal,
            keyword: kwVal,
            description: descVal || undefined,
            tags: tagsVal ? tagsVal.split(",").map(t => t.trim()).filter(Boolean) : undefined,
        };

        const res = await fetch(`${API_URL}/api/seo-audit`, {
            method: "POST",
            credentials: "include",
            headers: {
                "Content-Type": "application/json",
                ...(credential ? { "X-Extension-Token": credential } : {}),
            },
            body: JSON.stringify(payload),
        });

        if (res.status === 401) {
            showSignInError(seoResult, "the SEO Auditor");
            return;
        }

        if (!res.ok) {
            const err = await res.json() as { error?: string; message?: string };
            showError(seoResult, err.error ?? err.message ?? "SEO Audit failed.");
            return;
        }

        const data = await res.json() as SeoAuditResponse;
        if (!data.success) {
            showError(seoResult, "SEO Audit failed to return valid data.");
            return;
        }

        renderSeoResult(data);
    } catch (err) {
        console.error("[SEO Audit]", err);
        showError(seoResult, "Could not connect to the server. Make sure the backend is running.");
    }
}

function renderSeoResult(r: SeoAuditResponse) {
    const { scores, issues, suggestions, improvements } = r;

    // Helper for color styling
    const scoreColorClass = (score: number) => {
        if (score >= 80) return "fill-emerald";
        if (score >= 50) return "fill-amber";
        return "fill-red";
    };

    const overallColor = scores.overall >= 80 ? "#34d399" : scores.overall >= 50 ? "#fbbf24" : "#f87171";
    const currentTitle = (document.getElementById("seoTitle") as HTMLInputElement | null)?.value?.trim() ?? "";

    seoResult.innerHTML = `
        <!-- Circular Score Gauge -->
        <div style="text-align:center;margin-top:10px;margin-bottom:12px">
            <div class="seo-score-ring" style="border-color:${overallColor}">
                <div class="seo-score-value" style="color:${overallColor}">${scores.overall}</div>
            </div>
            <div class="seo-score-label">Overall SEO Score</div>
        </div>

        <!-- A/B Title Comparison -->
        ${currentTitle && improvements.improvedTitle ? `
        <div class="section-divider">🧪 Title A/B Comparison</div>
        <div class="card" style="padding:0;overflow:hidden">
            <table class="ab-table">
                <thead><tr><th>Version</th><th>Title</th><th>Title Score</th></tr></thead>
                <tbody>
                    <tr>
                        <td>Current</td>
                        <td style="color:#a1a1aa">${escapeHtml(currentTitle)}</td>
                        <td style="color:${scores.title >= 70 ? '#34d399' : scores.title >= 40 ? '#fbbf24' : '#f87171'};font-weight:700;font-family:monospace">${scores.title}%</td>
                    </tr>
                    <tr class="ab-winner">
                        <td style="color:#34d399">✨ Suggested</td>
                        <td style="color:#f4f4f5;font-weight:600">${escapeHtml(improvements.improvedTitle)}</td>
                        <td style="color:#71717a;font-weight:700;font-family:monospace">Re-audit</td>
                    </tr>
                </tbody>
            </table>
        </div>` : ""}

        <!-- Score Components -->
        <div class="card">
            <div class="card-title" style="margin-bottom:8px">📊 Score Breakdown</div>
            ${scoreBar("Title", scores.title, scoreColorClass(scores.title))}
            ${scoreBar("Description", scores.description, scoreColorClass(scores.description))}
            ${scoreBar("Tags", scores.tags, scoreColorClass(scores.tags))}
        </div>

        <!-- Metadata recommendations -->
        <div class="section-divider">💡 Metadata Recommendations</div>
        <div class="card" style="padding:10px">
            <div style="font-size:9px;color:#34d399;font-weight:700;text-transform:uppercase;margin-bottom:4px;font-family:monospace">✨ Optimized Title (Click to copy)</div>
            <div class="kw-card" id="seoCopyTitleBtn" style="margin-bottom:8px;padding:8px 10px;border-color:rgba(52,211,153,0.2)" data-clipboard="${escapeHtml(improvements.improvedTitle)}">
                <div style="font-size:11.5px;font-weight:600;color:#fff;line-height:1.4">${escapeHtml(improvements.improvedTitle)}</div>
            </div>

            <div style="font-size:9px;color:#34d399;font-weight:700;text-transform:uppercase;margin-bottom:4px;font-family:monospace">✍️ Optimized Description Opening</div>
            <div class="card" style="margin-bottom:8px;background:#18181b;padding:8px 10px;font-size:11px;color:#a1a1aa;line-height:1.45">
                ${escapeHtml(improvements.improvedDescription)}
            </div>

            ${improvements.additionalTags && improvements.additionalTags.length ? `
                <div style="font-size:9px;color:#34d399;font-weight:700;text-transform:uppercase;margin-bottom:4px;font-family:monospace">🏷️ Suggested Tag Additions (Click to copy)</div>
                <div class="tags-container" id="seoTagsContainer">
                    ${improvements.additionalTags.map(tag => `
                        <span class="tag-chip" data-tag="${escapeHtml(tag)}">${escapeHtml(tag)}</span>`).join("")}
                </div>
            ` : ""}
        </div>

        <!-- Issues list -->
        ${issues.length ? `
            <div class="section-divider">⚠️ Issues Detected (${issues.length})</div>
            <div class="card" style="padding:6px 10px">
                ${issues.map(issue => `
                    <div class="issue-item">
                        <span style="color:#f87171;font-weight:700;flex-shrink:0">❌</span>
                        <span style="color:#f4f4f5;line-height:1.4">${escapeHtml(issue.message)} <span style="font-size:8px;color:#52525b;font-family:monospace;text-transform:uppercase">(${escapeHtml(issue.type)})</span></span>
                    </div>
                `).join("")}
            </div>
        ` : ""}

        <!-- Suggestions list -->
        ${suggestions.length ? `
            <div class="section-divider">🎯 Actions to Improve</div>
            <div class="card" style="padding:6px 10px">
                ${suggestions.map(sug => `
                    <div class="suggestion-item">
                        <span style="color:#fbbf24;font-weight:700;flex-shrink:0">⚡</span>
                        <span style="color:#a1a1aa;line-height:1.4">${escapeHtml(sug.message)} <span style="font-size:8px;color:#52525b;font-family:monospace;text-transform:uppercase">(${escapeHtml(sug.type)})</span></span>
                    </div>
                `).join("")}
            </div>
        ` : ""}
    `;

    // Wire title copy
    const titleCopyBtn = document.getElementById("seoCopyTitleBtn");
    if (titleCopyBtn) {
        titleCopyBtn.addEventListener("click", async () => {
            const val = titleCopyBtn.dataset.clipboard ?? "";
            await navigator.clipboard.writeText(val);
            const originalHtml = titleCopyBtn.innerHTML;
            titleCopyBtn.style.borderColor = "#34d399";
            titleCopyBtn.innerHTML = `<div style="font-size:11.5px;font-weight:600;color:#34d399;">✓ Copied to clipboard!</div>`;
            setTimeout(() => {
                titleCopyBtn.style.borderColor = "rgba(52,211,153,0.2)";
                titleCopyBtn.innerHTML = originalHtml;
            }, 1500);
        });
    }

    // Wire tags copy
    const tagsContainer = document.getElementById("seoTagsContainer");
    if (tagsContainer) {
        tagsContainer.querySelectorAll<HTMLElement>(".tag-chip").forEach(chip => {
            chip.addEventListener("click", async () => {
                const tag = chip.dataset.tag ?? "";
                await navigator.clipboard.writeText(tag);
                chip.classList.add("copied");
                chip.textContent = "✓ Copied";
                setTimeout(() => {
                    chip.classList.remove("copied");
                    chip.textContent = tag;
                }, 1500);
            });
        });
    }
}

// ─── Tag Generator ────────────────────────────────────────────────────────────
async function runTagGenerator() {
    const kwVal = tagKeyword.value.trim();
    const nicheVal = tagNiche.value.trim();

    if (!kwVal) {
        showError(tagResult, "Please enter a Topic or Keyword.");
        return;
    }

    showLoading(tagResult, "Generating tags...", "Sampling current YouTube result language", [
        "Collecting current search results",
        "Extracting repeated title terms",
        "Building intent variations",
        "Structuring tag priorities",
    ]);

    const credential = await getExtensionCredential();

    try {
        const payload = {
            keyword: kwVal,
            niche: nicheVal || undefined,
        };

        const res = await fetch(`${API_URL}/api/tag-generator`, {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                ...(credential ? { "X-Extension-Token": credential } : {}),
            },
            body: JSON.stringify(payload),
        });

        if (!res.ok) {
            const err = await res.json() as { error?: string; message?: string };
            if (res.status === 401) {
                showSignInError(tagResult, "the Tag Generator");
                return;
            }
            showError(tagResult, err.error ?? err.message ?? "Tag generation failed.");
            return;
        }

        const data = await res.json() as TagGeneratorResponse;
        if (!data.success) {
            showError(tagResult, "Tag generator failed to return valid data.");
            return;
        }

        renderTagResult(data);
    } catch (err) {
        console.error("[Tag Generator]", err);
        showError(tagResult, "Could not connect to the server. Make sure the backend is running.");
    }
}

function renderTagResult(r: TagGeneratorResponse) {
    const { tags, recommendation } = r;

    tagResult.innerHTML = `
        <div class="channel-summary" style="margin-top:10px;margin-bottom:10px;font-style:italic">
            💡 ${escapeHtml(recommendation)}
        </div>

        <div class="section-divider">🏷️ Generated Tags (${tags.length})</div>
        <div class="card" style="padding:10px">
            <div style="font-size:9px;color:#52525b;font-weight:700;text-transform:uppercase;margin-bottom:8px;font-family:monospace">Click individual tag to copy</div>
            <div class="tags-container" id="generatorTagsContainer">
                ${tags.map(tag => `
                        <span class="tag-chip" data-tag="${escapeHtml(tag)}">${escapeHtml(tag)}</span>
                `).join("")}
            </div>
            <button class="btn-primary" id="copyAllTagsBtn" style="margin-top:12px;font-family:monospace;font-size:11px">
                📋 Copy All Tags (CSV)
            </button>
        </div>
    `;

    // Wire individual tag copy
    const tagsContainer = document.getElementById("generatorTagsContainer");
    if (tagsContainer) {
        tagsContainer.querySelectorAll<HTMLElement>(".tag-chip").forEach(chip => {
            chip.addEventListener("click", async () => {
                const tag = chip.dataset.tag ?? "";
                await navigator.clipboard.writeText(tag);
                chip.classList.add("copied");
                chip.textContent = "✓ Copied";
                setTimeout(() => {
                    chip.classList.remove("copied");
                    chip.textContent = tag;
                }, 1500);
            });
        });
    }

    // Wire copy all tags
    const copyAllBtn = document.getElementById("copyAllTagsBtn") as HTMLButtonElement;
    if (copyAllBtn) {
        copyAllBtn.addEventListener("click", async () => {
            const csv = tags.join(", ");
            await navigator.clipboard.writeText(csv);
            const originalText = copyAllBtn.textContent;
            copyAllBtn.textContent = "✓ Copied All to Clipboard!";
            copyAllBtn.style.background = "linear-gradient(135deg,#047857,#059669)";
            setTimeout(() => {
                copyAllBtn.textContent = originalText;
                copyAllBtn.style.background = "";
            }, 1800);
        });
    }
}

// ─── Button Wiring ─────────────────────────────────────────────────────────────

document.getElementById("analyzeChannelBtn")?.addEventListener("click", () => {
    runChannelAnalysis();
});

document.getElementById("runGapScanBtn")?.addEventListener("click", () => runGapScan());

document.getElementById("runSeoBtn")?.addEventListener("click", () => runSeoAudit());
document.getElementById("runTagBtn")?.addEventListener("click", () => runTagGenerator());

// ─── Init ──────────────────────────────────────────────────────────────────────

async function init() {

    await updateAuthStatus();

    // Wire the Dashboard button — always opens the website, never the local dev server
    const dashboardLink = document.getElementById("dashboardLink") as HTMLAnchorElement | null;
    if (dashboardLink) {
        dashboardLink.href = PROD_URL;
        dashboardLink.onclick = (e) => {
            e.preventDefault();
            chrome.tabs.create({ url: PROD_URL });
        };
    }

    // Detect current channel
    const detectedUrl = await detectCurrentChannel();
    if (detectedUrl) {
        // Auto-run channel analysis since we are on a channel page
        runChannelAnalysis();
    } else {
        channelResult.innerHTML = `
            <div style="text-align:center;padding:20px 0;color:#475569;font-size:11.5px;line-height:1.7">
                📡 Navigate to a <strong style="color:#818cf8">YouTube channel page</strong> to auto-detect it.<br>
                Or enter a channel URL above and click <strong style="color:#818cf8">Analyze Channel</strong>.
            </div>`;
    }
}

init();

// Wire Settings tab: pairing code input + pair/revoke/clear buttons
const pairingCodeInput = document.getElementById("pairingCode") as HTMLInputElement | null;
const pairExtensionBtn = document.getElementById("pairExtensionBtn") as HTMLButtonElement | null;
const revokeExtensionBtn = document.getElementById("revokeExtensionBtn") as HTMLButtonElement | null;
const clearLocalDataBtn = document.getElementById("clearLocalDataBtn") as HTMLButtonElement | null;
const pairingStatus = document.getElementById("pairingStatus") as HTMLDivElement | null;
const clearStatus = document.getElementById("clearStatus") as HTMLDivElement | null;

const pairingWebLink = document.getElementById("pairingWebLink") as HTMLAnchorElement | null;
if (pairingWebLink) {
    pairingWebLink.href = `${PROD_URL}/auth/extension-pair`;
    pairingWebLink.onclick = (e) => {
        e.preventDefault();
        chrome.tabs.create({ url: `${PROD_URL}/auth/extension-pair` });
    };
}

async function refreshPairingStatus(): Promise<void> {
    if (!pairingStatus) return;
    const credential = await getExtensionCredential();
    if (credential) {
        pairingStatus.textContent = "Paired with GapTuber account.";
        pairingStatus.style.color = "#34d399";
    } else {
        pairingStatus.textContent = "Not paired. Generate a code on the website, then paste it here.";
        pairingStatus.style.color = "#71717a";
    }
}

pairExtensionBtn?.addEventListener("click", async () => {
    const code = pairingCodeInput?.value.trim();
    if (!code) {
        pairingStatus!.textContent = "Please enter a pairing code.";
        pairingStatus!.style.color = "#f87171";
        return;
    }
    pairExtensionBtn!.disabled = true;
    pairingStatus!.textContent = "Pairing...";
    pairingStatus!.style.color = "#a1a1aa";
    try {
        const credential = await getExtensionCredential();
        const res = await fetch(`${API_URL}/api/auth/extension-pair/confirm`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ pairingCode: code }),
        });
        const data = await res.json() as { credential?: string; expiresAt?: string; error?: string };
        if (!res.ok || !data.credential) {
            pairingStatus!.textContent = data.error ?? "Pairing failed.";
            pairingStatus!.style.color = "#f87171";
            return;
        }
        await chrome.storage.session.set({ extensionCredential: data.credential });
        pairingCodeInput!.value = "";
        await refreshPairingStatus();
        pairingStatus!.textContent = "Paired successfully!";
        pairingStatus!.style.color = "#34d399";
        setTimeout(() => refreshPairingStatus(), 1500);
    } catch (err) {
        console.error("[Pair Extension]", err);
        pairingStatus!.textContent = "Unexpected error.";
        pairingStatus!.style.color = "#f87171";
    } finally {
        pairExtensionBtn!.disabled = false;
    }
});

revokeExtensionBtn?.addEventListener("click", async () => {
    if (!window.confirm("Revoke extension access? You will need to re-pair to use the extension from the side panel.")) return;
    revokeExtensionBtn!.disabled = true;
    try {
        const res = await fetch(`${API_URL}/api/auth/extension-pair/revoke`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
        });
        if (!res.ok) {
            pairingStatus!.textContent = "Revoke failed.";
            pairingStatus!.style.color = "#f87171";
            return;
        }
        await chrome.storage.session.remove(["extensionCredential"]);
        await refreshPairingStatus();
        pairingStatus!.textContent = "Extension access revoked.";
        pairingStatus!.style.color = "#f87171";
    } catch (err) {
        console.error("[Revoke Extension]", err);
        pairingStatus!.textContent = "Unexpected error.";
        pairingStatus!.style.color = "#f87171";
    } finally {
        revokeExtensionBtn!.disabled = false;
    }
});

clearLocalDataBtn?.addEventListener("click", async () => {
    if (!window.confirm("Clear local analysis history and tracked keywords? This cannot be undone.")) return;
    clearLocalDataBtn!.disabled = true;
    try {
        await chrome.storage.local.remove([
            "analysisHistory",
            "trackedKeywords",
            "channelData",
            "trendAlertHistory",
            "trendNotificationTargets",
            "gaptuber_active_tab_url",
        ]);
        clearStatus!.textContent = "Local data cleared.";
        clearStatus!.style.color = "#34d399";
    } catch (err) {
        console.error("[Clear Local Data]", err);
        clearStatus!.textContent = "Clear failed.";
        clearStatus!.style.color = "#f87171";
    } finally {
        clearLocalDataBtn!.disabled = false;
        setTimeout(() => { clearStatus!.textContent = ""; }, 3000);
    }
});

void refreshPairingStatus();

init();

export { };
