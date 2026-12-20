"use client";

import { useState } from "react";
import { api } from "@/lib/client";

export function Unlock({ onUnlocked }: { onUnlocked: () => void }) {
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (!key.trim() || busy) return;
    setBusy(true);
    setMessage(null);
    try {
      await api("/api/auth", { method: "POST", json: { key: key.trim() } });
      onUnlocked();
    } catch (err) {
      setMessage((err as Error).message);
      setBusy(false);
    }
  }

  return (
    <main className="pt-safe pb-safe mx-auto flex min-h-dvh max-w-md flex-col justify-center px-6">
      <form onSubmit={submit} className="animate-rise">
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src="/api/app-icon?size=180" alt="" className="h-16 w-16 rounded-[16px]" />
        <h1 className="mt-6 text-[34px] font-bold tracking-tight">Pulse</h1>
        <p className="mt-1 text-[17px] text-muted">Enter your access key to continue.</p>
        <input
          type="password"
          autoComplete="current-password"
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck={false}
          placeholder="Access key"
          aria-label="Access key"
          value={key}
          onChange={(e) => setKey(e.target.value)}
          className="mt-8 w-full rounded-2xl border border-line bg-raised px-4 py-3.5 outline-none transition focus:border-accent"
        />
        {message && <p className="mt-3 text-[15px] text-danger">{message}</p>}
        <button
          type="submit"
          disabled={busy || !key.trim()}
          className="pressable mt-4 w-full rounded-2xl bg-white py-3.5 text-[17px] font-semibold text-black disabled:opacity-40"
        >
          {busy ? "Checking…" : "Unlock"}
        </button>
      </form>
    </main>
  );
}
