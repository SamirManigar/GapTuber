"use client";

import { useState, useEffect } from "react";
import { useSession, signIn } from "next-auth/react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import Link from "next/link";
import { Copy, CheckCircle, AlertCircle, RefreshCw } from "lucide-react";

export default function ExtensionPairPage() {
    const { data: session, status } = useSession();
    const router = useRouter();
    const [code, setCode] = useState<string | null>(null);
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [expiresAt, setExpiresAt] = useState<string | null>(null);

    useEffect(() => {
        if (status === "unauthenticated") {
            signIn("google", { callbackUrl: "/auth/extension-pair" });
            return;
        }
        if (status === "loading") return;
    }, [status]);

    if (status === "loading") {
        return (
            <div className="min-h-screen bg-[#0a0a0f] flex items-center justify-center">
                <RefreshCw className="w-6 h-6 text-zinc-600 animate-spin" />
            </div>
        );
    }

    if (!session?.user) {
        return null;
    }

    const generateCode = async () => {
        setLoading(true);
        setError(null);
        try {
            const res = await fetch("/api/auth/extension-pair/init", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
            });
            const data = await res.json();
            if (!res.ok) {
                setError(data.error ?? data.message ?? "Failed to generate pairing code.");
                return;
            }
            setCode(data.code);
            setExpiresAt(data.expiresAt);
            toast.success("Pairing code generated. Copy it into the extension.");
        } catch {
            setError("An unexpected error occurred.");
        } finally {
            setLoading(false);
        }
    };

    const copyCode = async () => {
        if (!code) return;
        try {
            await navigator.clipboard.writeText(code);
            toast.success("Pairing code copied to clipboard.");
        } catch {
            toast.error("Failed to copy code.");
        }
    };

    return (
        <div className="min-h-screen bg-[#0a0a0f] flex items-center justify-center px-4 relative overflow-hidden">
            <div className="absolute inset-0 pointer-events-none">
                <div className="absolute top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 w-[500px] h-[400px] bg-emerald-600/15 rounded-full blur-[120px]" />
            </div>

            <div className="w-full max-w-md relative">
                <div className="text-center mb-8">
                    <Link href="/" className="inline-flex flex-col items-center gap-1">
                        <span className="text-2xl font-extrabold text-white">GapTuber</span>
                        <span className="text-xs text-gray-600 font-medium tracking-wider">Extension Pairing</span>
                    </Link>
                </div>

                <div className="bg-white/[0.04] border border-white/[0.08] rounded-2xl p-8 backdrop-blur-sm">
                    <h1 className="text-2xl font-bold text-white mb-2 text-center">Pair Extension</h1>
                    <p className="text-slate-400 text-sm text-center mb-8">
                        Generate a one-time pairing code and enter it in the GapTuber Chrome extension to link your account.
                    </p>

                    {error && (
                        <div className="flex items-start gap-4 bg-amber-950/20 border border-amber-900/30 rounded-xl p-5 mb-6">
                            <AlertCircle className="w-5 h-5 text-amber-500 flex-shrink-0 mt-0.5" />
                            <p className="text-sm text-amber-400">{error}</p>
                        </div>
                    )}

                    <div className="space-y-4">
                        <button
                            onClick={generateCode}
                            disabled={loading || code !== null}
                            className="w-full flex items-center justify-center gap-3 border border-white/10 bg-white/5 rounded-xl px-5 py-3.5 text-slate-300 font-medium hover:border-emerald-500/40 hover:bg-emerald-500/5 hover:text-white transition-all disabled:opacity-50 disabled:cursor-not-allowed"
                        >
                            {loading ? (
                                <><RefreshCw className="w-4 h-4 animate-spin" /> Generating...</>
                            ) : code ? (
                                <><CheckCircle className="w-4 h-4" /> Code Already Generated</>
                            ) : (
                                <><Copy className="w-4 h-4" /> Generate Pairing Code</>
                            )}
                        </button>

                        {code && (
                            <>
                                <div className="bg-[#0c0c0e] border border-[#1e1e22] rounded-xl p-5 mb-4">
                                    <p className="text-[10px] font-mono text-zinc-500 uppercase tracking-widest mb-2">Pairing Code</p>
                                    <div className="flex items-center justify-between">
                                        <span className="font-mono text-xl font-bold text-white tracking-widest select-all">{code}</span>
                                        <button
                                            onClick={copyCode}
                                            className="p-2 text-zinc-500 hover:text-emerald-400 transition-colors"
                                        >
                                            <Copy className="w-4 h-4" />
                                        </button>
                                    </div>
                                    <p className="text-[10px] font-mono text-zinc-600 mt-2 uppercase">
                                        Expires {expiresAt ? new Date(expiresAt).toLocaleTimeString() : ""} (single-use)
                                    </p>
                                    <p className="text-[10px] font-mono text-zinc-600 mt-1 uppercase">
                                        Enter this code in the extension Settings → Pair with GapTuber account
                                    </p>
                                </div>

                                <p className="text-xs text-zinc-500 text-center mb-6">
                                    The code is shown once and stored as a hash server-side. It expires after{" "}
                                    {Math.round((new Date(expiresAt!).getTime() - Date.now()) / 1000 / 60)} minutes.
                                </p>
                            </>
                        )}
                    </div>

                    <p className="text-center text-xs text-slate-600 mt-8">
                        Already paired? Manage extension access in{" "}
                        <Link href="/dashboard/settings" className="text-emerald-400 hover:text-emerald-300 transition-colors">
                            Dashboard Settings
                        </Link>.
                    </p>
                </div>
            </div>
        </div>
    );
}
