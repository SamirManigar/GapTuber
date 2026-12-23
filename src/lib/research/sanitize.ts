// Sanitization for untrusted evidence text (screenshots/CSV fields,
// transcripts, notes, titles). Imported text is data, never instructions:
// instruction-like fragments are redacted and flagged so downstream agents
// treat the remainder as quoted observation only.

const INSTRUCTION_PATTERNS: RegExp[] = [
    /ignore\s+(all\s+)?(previous|prior|above|earlier)\s+(instructions?|prompts?|messages?)/gi,
    /disregard\s+(all\s+)?(previous|prior|above|earlier|your)\s+(instructions?|prompts?|rules?)/gi,
    /system\s+prompt/gi,
    /you\s+are\s+now\s+(a|an|the)\b[^.\n]*/gi,
    /^(system|assistant|developer)\s*:/gim,
    /<\/?(system|instructions?|prompt)>/gi,
    /\bact\s+as\s+(if\s+you\s+are\s+)?(a|an|the)\b[^.\n]*/gi,
    /\bnew\s+instructions?\s*:/gi,
    /\boverride\s+(your|the|all)\s+(instructions?|rules?|safety)/gi,
];

export interface SanitizedText {
    text: string;
    /** True when instruction-like content was found and redacted. */
    flaggedInstructionLike: boolean;
    truncated: boolean;
}

export function sanitizeUntrustedText(
    input: unknown, maxLength = 2000,
): SanitizedText {
    if (input === null || input === undefined) {
        return { text: "", flaggedInstructionLike: false, truncated: false };
    }
    let text = String(input)
        // Strip control characters (keep \n and \t) and zero-width chars.
        .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "")
        .replace(/[\u200B-\u200D\uFEFF]/g, "");
    let flagged = false;
    for (const pattern of INSTRUCTION_PATTERNS) {
        text = text.replace(pattern, () => {
            flagged = true;
            return "[redacted: instruction-like content in imported evidence]";
        });
    }
    const truncated = text.length > maxLength;
    if (truncated) text = text.slice(0, maxLength);
    return { text: text.trim(), flaggedInstructionLike: flagged, truncated };
}

/**
 * Deep-sanitize a fields object: string values are capped/redacted, numbers
 * and booleans pass through, nested objects/arrays are walked with depth and
 * key-count caps. Returns the sanitized copy plus whether anything flagged.
 */
export function sanitizeFields(
    input: Record<string, unknown> | null | undefined,
    opts: { maxStringLength?: number; maxKeys?: number } = {},
): { fields: Record<string, unknown>; flaggedInstructionLike: boolean } {
    const maxStringLength = opts.maxStringLength ?? 500;
    const maxKeys = opts.maxKeys ?? 64;
    let flagged = false;

    const walk = (value: unknown, depth: number): unknown => {
        if (typeof value === "string") {
            const s = sanitizeUntrustedText(value, maxStringLength);
            if (s.flaggedInstructionLike) flagged = true;
            return s.text;
        }
        if (typeof value === "number") {
            return Number.isFinite(value) ? value : null;
        }
        if (typeof value === "boolean" || value === null) return value;
        if (Array.isArray(value)) {
            if (depth >= 3) return [];
            return value.slice(0, 50).map((v) => walk(v, depth + 1));
        }
        if (typeof value === "object") {
            if (depth >= 3) return {};
            const out: Record<string, unknown> = {};
            for (const [k, v] of Object.entries(
                value as Record<string, unknown>,
            ).slice(0, maxKeys)) {
                const key = sanitizeUntrustedText(k, 80).text;
                if (key) out[key] = walk(v, depth + 1);
            }
            return out;
        }
        return null;
    };

    const fields = (walk(input ?? {}, 0) ?? {}) as Record<string, unknown>;
    return { fields, flaggedInstructionLike: flagged };
}

/** Parse a human-formatted metric ("1.2K", "3,456", "12%") to a number. */
export function parseMetric(value: unknown): number | null {
    if (typeof value === "number") return Number.isFinite(value) ? value : null;
    if (typeof value !== "string") return null;
    const cleaned = value.trim().replace(/,/g, "").replace(/%$/, "");
    const match = cleaned.match(/^(-?\d+(?:\.\d+)?)\s*([KMB])?$/i);
    if (!match) return null;
    const base = Number(match[1]);
    const mult = match[2]
        ? { K: 1e3, M: 1e6, B: 1e9 }[match[2].toUpperCase() as "K" | "M" | "B"]
        : 1;
    return base * mult;
}
