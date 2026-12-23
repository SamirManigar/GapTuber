/**
 * Extension pairing authentication helpers.
 *
 * One-time pairing between the authenticated GapTuber website and the Chrome
 * extension. Pairing codes are short-lived, single-use, user-bound, and hashed
 * at rest. Extension credentials are opaque tokens stored server-side for
 * revocation.
 *
 * Pairing code lifecycle:
 *   1. init:  website generates code, stores hash + userId + expiresAt, shows plaintext once
 *   2. confirm: extension submits code, server verifies hash (single-use, unexpired, user-bound),
 *               issues opaque extension credential
 *   3. revoke: website marks all extension credentials for the user as revoked
 *
 * Extension credential validation:
 *   - Look up credentialId in extension_credentials table
 *   - Reject if revoked or expired
 *   - Enforce user ownership on every authenticated request
 */

// Use Node's built-in crypto (available in Next.js Node runtime)
import { createHash, randomBytes } from "crypto";
import { db } from "@/db";
import { pairingCodes, extensionCredentials, users } from "@/db/schema";
import { eq, and } from "drizzle-orm";
import { getUserById } from "@/db/queries";
import { NextRequest } from "next/server";

export const PAIRING_CODE_TTL_MS = 10 * 60 * 1000; // 10 minutes
export const EXTENSION_CREDENTIAL_TTL_MS = 60 * 60 * 1000; // 1 hour
export const PAIRING_CODE_LENGTH = 8; // alphanumeric chars
export const EXTENSION_CREDENTIAL_AUDIENCE = "gap-tuber-extension";
export const EXTENSION_CREDENTIAL_SCOPES = "read:analysis write:scan";

/**
 * Generates a short, human-readable pairing code (e.g. "GT-XXXX-XXXX").
 */
export function generatePairingCode(): string {
    const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // excludes ambiguous 0/O/1/I/L
    let code = "";
    for (let i = 0; i < PAIRING_CODE_LENGTH; i++) {
        code += chars[Math.floor(Math.random() * chars.length)];
    }
    return `GT-${code.slice(0, 4)}-${code.slice(4)}`;
}

/**
 * SHA-256 hashes a pairing code for storage at rest.
 */
export function hashPairingCode(code: string): string {
    return createHash("sha256").update(code).digest("hex");
}

/**
 * Generates an opaque extension credential token (random 32 bytes hex).
 */
export function generateExtensionCredentialToken(): string {
    return randomBytes(32).toString("hex");
}

/**
 * Stores a pairing code hash bound to a user.
 */
export async function storePairingCode(userId: string, codeHash: string, expiresAt: Date) {
    const [row] = await db
        .insert(pairingCodes)
        .values({ userId, codeHash, expiresAt, used: 0 })
        .returning();
    return row;
}

/**
 * Finds a valid, unused, unexpired pairing code by hash and user.
 * Marks it as used on success (single-use).
 */
export async function consumePairingCode(
    codeHash: string,
    userId: string,
): Promise<{ id: string; userId: string } | null> {
    const now = new Date();
    const rows = await db
        .select()
        .from(pairingCodes)
        .where(
            and(
                eq(pairingCodes.codeHash, codeHash),
                eq(pairingCodes.userId, userId),
                eq(pairingCodes.used, 0),
            ),
        );
    const row = rows[0];
    if (!row) return null;
    if (new Date(row.expiresAt) < now) return null;

    await db
        .update(pairingCodes)
        .set({ used: 1 })
        .where(eq(pairingCodes.id, row.id));

    return { id: row.id, userId: row.userId };
}

/**
 * Stores an issued extension credential (opaque token) bound to a user.
 */
export async function storeExtensionCredential(
    userId: string,
    credentialId: string,
    expiresAt: Date,
) {
    const [row] = await db
        .insert(extensionCredentials)
        .values({ userId, credentialId, expiresAt, revoked: 0 })
        .returning();
    return row;
}

/**
 * Validates an extension credential token. Returns the userId if valid,
 * null otherwise. Checks existence, non-revocation, and non-expiry.
 */
export async function validateExtensionCredential(
    credentialId: string,
): Promise<string | null> {
    const now = new Date();
    const rows = await db
        .select()
        .from(extensionCredentials)
        .where(
            and(
                eq(extensionCredentials.credentialId, credentialId),
                eq(extensionCredentials.revoked, 0),
            ),
        );
    const row = rows[0];
    if (!row) return null;
    if (new Date(row.expiresAt) < now) return null;
    return row.userId;
}

/**
 * Revokes all extension credentials for a user.
 * Does NOT touch YouTube OAuth tokens or the Google grant.
 */
export async function revokeExtensionCredentials(userId: string) {
    await db
        .update(extensionCredentials)
        .set({ revoked: 1 })
        .where(eq(extensionCredentials.userId, userId));
}

/**
 * Revokes a single extension credential by credentialId.
 */
export async function revokeExtensionCredentialById(credentialId: string) {
    await db
        .update(extensionCredentials)
        .set({ revoked: 1 })
        .where(eq(extensionCredentials.credentialId, credentialId));
}

/**
 * Resolves the authenticated user from an extension credential sent via
 * X-Extension-Token header. Returns the user record or null.
 */
export async function resolveExtensionUserFromRequest(req: NextRequest) {
    const credential = req.headers.get("X-Extension-Token");
    if (!credential) return null;

    const userId = await validateExtensionCredential(credential);
    if (!userId) return null;

    return getUserById(userId);
}

