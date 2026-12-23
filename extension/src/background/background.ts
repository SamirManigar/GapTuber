/// <reference types="chrome" />

// ─── Side Panel Setup ──────────────────────────────────────────────────────────
// Open the Side Panel whenever the user clicks the extension icon.
// This is the only permitted way to open sidePanel in MV3 —
// sidePanel.open() is blocked in background events (requires a direct user gesture).
try {
    if (chrome.sidePanel) {
        chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });
    }
} catch (err) {
    console.error("[GapTuber] Failed to configure side panel behavior:", err);
}

// ─── Action Click: Capture Active Tab URL ──────────────────────────────────────
// Fires when the user clicks the extension icon (no default_popup is configured,
// so action.onClicked is not suppressed). Captures the active tab URL under the
// activeTab permission and passes it to the side panel for user confirmation.
// No YouTube DOM access — only the URL string is transferred.
const ACTIVE_TAB_URL_KEY = "gaptuber_active_tab_url";

chrome.action.onClicked.addListener(async (tab) => {
    try {
        // activeTab grants temporary access to the active tab's URL/title/tabId
        const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
        if (!activeTab?.url) {
            console.warn("[GapTuber] No active tab URL available.");
            return;
        }

        // Store the URL string (no DOM content) for the side panel to consume
        await chrome.storage.local.set({ [ACTIVE_TAB_URL_KEY]: activeTab.url });

        // Open / focus the side panel so the user can confirm the captured URL
        try {
            if (chrome.sidePanel) {
                await chrome.sidePanel.open({ windowId: activeTab.windowId });
            }
        } catch (sidePanelErr) {
            console.warn("[GapTuber] Could not open side panel:", sidePanelErr);
        }
    } catch (err) {
        console.error("[GapTuber] Failed to capture active tab URL:", err);
    }
});

// ─── Trend Alert System ───────────────────────────────────────────────────────
// Every 6 hours, check if any tracked keyword has a rising velocity score.
// If velocity rose 20+ points since last check → send a Chrome notification.

const ALARM_NAME = "gaptuber-trend-check";
const CHECK_INTERVAL_MINUTES = 6 * 60; // 6 hours
const VELOCITY_SPIKE_THRESHOLD = 20;   // points rise to trigger alert
const API_URL = "https://www.gaptuber.app";

// Create (or re-create) the periodic alarm on install / update
chrome.runtime.onInstalled.addListener(() => {
    chrome.alarms.create(ALARM_NAME, {
        periodInMinutes: CHECK_INTERVAL_MINUTES,
        delayInMinutes: 15,
    });
    console.log("[GapTuber] Trend alert alarm scheduled (every 6h).");
});

// Also recreate alarm on service worker startup
chrome.alarms.create(ALARM_NAME, { periodInMinutes: CHECK_INTERVAL_MINUTES });

interface TrackedKeyword {
    keyword: string;
    gapScore: number;
    trackedAt: number;
    lastVelocity?: number;  // velocity score at last check (0–10 scale)
    lastCheckedAt?: number;
}

// Extension credential (opaque token) stored in chrome.storage.session by the
// sidebar after pairing. Used to authenticate extension API calls.
async function getExtensionCredential(): Promise<string | undefined> {
    try {
        const stored = await chrome.storage.session.get(["extensionCredential"]);
        const token = (stored.extensionCredential as string | undefined);
        return token;
    } catch {
        return undefined;
    }
}

async function checkTrendAlerts(): Promise<void> {
    try {
        const stored = await chrome.storage.local.get(["trackedKeywords", "trendAlertHistory"]);
        const tracked: TrackedKeyword[] = (stored.trackedKeywords as TrackedKeyword[] | undefined) ?? [];

        if (!tracked.length) return;

        const alertsFired: string[] = (stored.trendAlertHistory as string[] | undefined) ?? [];
        const credential = await getExtensionCredential();
        if (!credential) return;

        for (const entry of tracked) {
            try {
                // Fetch a lightweight, deterministic trend sample. This endpoint
                // does not create a scan or consume an analysis credit.
                const res = await fetch(`${API_URL}/api/keyword-trend`, {
                    method: "POST",
                    headers: {
                        "Content-Type": "application/json",
                        "X-Extension-Token": credential,
                    },
                    body: JSON.stringify({ keyword: entry.keyword }),
                    signal: AbortSignal.timeout(25_000),
                });

                if (!res.ok) continue;

                const data = await res.json() as { success?: boolean; velocity?: number };
                if (!data.success) continue;

                const currentVelocity = data.velocity ?? 0;
                const previousVelocity = entry.lastVelocity ?? (entry.gapScore * 10);
                const rise = currentVelocity - previousVelocity;

                // Update stored velocity
                entry.lastVelocity = currentVelocity;
                entry.lastCheckedAt = Date.now();

                // Fire alert if velocity spiked significantly
                if (rise >= VELOCITY_SPIKE_THRESHOLD) {
                    const alertKey = `${entry.keyword}:${Math.floor(Date.now() / (12 * 60 * 60 * 1000))}`; // Once per 12h per keyword
                    if (!alertsFired.includes(alertKey)) {
                        await sendTrendNotification(entry.keyword, currentVelocity, rise);
                        alertsFired.push(alertKey);
                        // Keep only last 50 alert history entries
                        if (alertsFired.length > 50) alertsFired.splice(0, alertsFired.length - 50);
                    }
                }
            } catch { /* skip this keyword, try next */ }
        }

        // Persist updated velocities and alert history
        await chrome.storage.local.set({
            trackedKeywords: tracked,
            trendAlertHistory: alertsFired,
        });

    } catch (err) {
        console.error("[GapTuber Trend Alert] Error during check:", err);
    }
}

// Handle the alarm
chrome.alarms.onAlarm.addListener(async (alarm) => {
    if (alarm.name !== ALARM_NAME) return;
    await checkTrendAlerts();
});

async function sendTrendNotification(keyword: string, velocity: number, rise: number): Promise<void> {
    const notifId = `gaptuber-trend-${Date.now()}`;
    chrome.notifications.create(notifId, {
        type: "basic",
        iconUrl: "icons/icon128.png",
        title: "📈 Trending Now — Time to Make This Video!",
        message: `"${keyword}" velocity rose +${Math.round(rise)} points (now ${Math.round(velocity)}/100). Your competitors are moving — strike now.`,
        priority: 2,
        buttons: [{ title: "Open GapTuber" }],
    });

    const stored = await chrome.storage.local.get("trendNotificationTargets");
    const targets = (stored.trendNotificationTargets as Record<string, string> | undefined) ?? {};
    targets[notifId] = `${API_URL}/dashboard?keyword=${encodeURIComponent(keyword)}`;
    const recentTargets = Object.fromEntries(Object.entries(targets).slice(-50));
    await chrome.storage.local.set({ trendNotificationTargets: recentTargets });

    console.log(`[GapTuber] Trend alert fired for: ${keyword} (+${Math.round(rise)} velocity)`);
}

async function openTrendNotification(id: string): Promise<void> {
    const stored = await chrome.storage.local.get("trendNotificationTargets");
    const targets = (stored.trendNotificationTargets as Record<string, string> | undefined) ?? {};
    const url = targets[id];
    if (!url) return;
    await chrome.tabs.create({ url });
    delete targets[id];
    await chrome.storage.local.set({ trendNotificationTargets: targets });
    chrome.notifications.clear(id);
}

chrome.notifications.onButtonClicked.addListener((id, buttonIndex) => {
    if (buttonIndex === 0) void openTrendNotification(id);
});

chrome.notifications.onClicked.addListener(id => {
    void openTrendNotification(id);
});

// ─── Manual check trigger (from sidebar "Check Trends Now" button if added) ───
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg?.type === "TRIGGER_TREND_CHECK") {
        checkTrendAlerts().then(() => sendResponse({ ok: true })).catch(() => sendResponse({ ok: false }));
        return true; // async response
    }
});

export {};
