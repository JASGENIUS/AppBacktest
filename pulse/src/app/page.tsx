"use client";

import { useCallback, useEffect, useState } from "react";
import { Composer } from "@/components/Composer";
import { Unlock } from "@/components/Unlock";
import { api } from "@/lib/client";

type Gate = "loading" | "locked" | "unlocked";

export default function Home() {
  const [gate, setGate] = useState<Gate>("loading");

  useEffect(() => {
    api<{ authenticated: boolean }>("/api/auth")
      .then((r) => setGate(r.authenticated ? "unlocked" : "locked"))
      .catch(() => setGate("locked"));
  }, []);

  const lock = useCallback(() => setGate("locked"), []);

  if (gate === "loading") return <div className="min-h-dvh bg-black" />;
  if (gate === "locked") return <Unlock onUnlocked={() => setGate("unlocked")} />;
  return <Composer onLocked={lock} />;
}
