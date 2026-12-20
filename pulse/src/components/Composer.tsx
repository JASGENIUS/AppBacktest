"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { LockScreenPreview } from "./LockScreenPreview";
import {
  api,
  cropToSquarePng,
  describeDelay,
  ensureSubscription,
  isIOS,
  isStandalone,
  pushSupported,
  type SavedConfig,
} from "@/lib/client";

type NotifyState = "checking" | "needs-install" | "unsupported" | "default" | "denied" | "on" | "error";
type DelayChoice = 0 | 10 | 30 | 60 | "custom";
type Unit = "sec" | "min" | "hr";
type Toast = { kind: "ok" | "error"; text: string; deliverAt?: number } | null;

const PRESETS: { value: DelayChoice; label: string }[] = [
  { value: 0, label: "Now" },
  { value: 10, label: "10s" },
  { value: 30, label: "30s" },
  { value: 60, label: "1m" },
  { value: "custom", label: "Custom" },
];
const UNIT_SECONDS: Record<Unit, number> = { sec: 1, min: 60, hr: 3600 };
const MAX_DELAY = 72 * 3600;
const DRAFT_KEY = "pulse.draft.v1";

type Draft = {
  title: string;
  body: string;
  iconId: string | null;
  delay: DelayChoice;
  customValue: string;
  customUnit: Unit;
};

function readDraft(): Partial<Draft> {
  try {
    return (JSON.parse(localStorage.getItem(DRAFT_KEY) ?? "null") as Draft | null) ?? {};
  } catch {
    return {};
  }
}

function initialNotifyState(): NotifyState {
  if (!pushSupported()) return isIOS() && !isStandalone() ? "needs-install" : "unsupported";
  if (Notification.permission === "denied") return "denied";
  if (Notification.permission === "default") return "default";
  return "checking";
}

// Which app icon this Home Screen install was created with. A fresh install has
// fresh storage, so the first value recorded is the icon iOS just fetched.
const INSTALLED_ICON_KEY = "pulse.installedIcon.v1";
const iconKey = (id: string | null) => id ?? "default";

const iconUrl = (id: string | null) => (id ? `/api/icons/${id}` : "/api/app-icon?size=192");

export function Composer({ onLocked }: { onLocked: () => void }) {
  // Composer only mounts in the browser (after unlocking), so browser APIs are safe in initialisers.
  // The last draft is restored so a repeat send takes two taps.
  const [draft] = useState(readDraft);
  const [title, setTitle] = useState(draft.title ?? "");
  const [body, setBody] = useState(draft.body ?? "");
  const [iconId, setIconId] = useState<string | null>(draft.iconId ?? null);
  const [appIconId, setAppIconId] = useState<string | null>(null);
  const [installedIcon, setInstalledIcon] = useState<string | null>(null);
  const [delay, setDelay] = useState<DelayChoice>(draft.delay ?? 10);
  const [customValue, setCustomValue] = useState(draft.customValue ?? "5");
  const [customUnit, setCustomUnit] = useState<Unit>(draft.customUnit ?? "min");
  const [notify, setNotify] = useState<NotifyState>(initialNotifyState);
  const [now, setNow] = useState(() => Date.now());
  const [configs, setConfigs] = useState<SavedConfig[]>([]);
  const [sending, setSending] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [toast, setToast] = useState<Toast>(null);
  const fileInput = useRef<HTMLInputElement>(null);

  const handleError = useCallback(
    (err: unknown) => {
      const status = (err as { status?: number }).status;
      if (status === 401) return onLocked();
      setToast({ kind: "error", text: (err as Error).message || "Something went wrong" });
    },
    [onLocked],
  );

  useEffect(() => {
    const draft: Draft = { title, body, iconId, delay, customValue, customUnit };
    localStorage.setItem(DRAFT_KEY, JSON.stringify(draft));
  }, [title, body, iconId, delay, customValue, customUnit]);

  const refreshConfigs = useCallback(() => {
    api<{ configs: SavedConfig[] }>("/api/configs")
      .then((r) => setConfigs(r.configs))
      .catch(handleError);
  }, [handleError]);

  useEffect(() => {
    refreshConfigs();
    api<{ appIconId: string | null }>("/api/settings")
      .then((r) => {
        setAppIconId(r.appIconId);
        if (!isStandalone()) return;
        let recorded = localStorage.getItem(INSTALLED_ICON_KEY);
        if (!recorded) {
          recorded = iconKey(r.appIconId);
          localStorage.setItem(INSTALLED_ICON_KEY, recorded);
        }
        setInstalledIcon(recorded);
      })
      .catch(() => {});
  }, [refreshConfigs]);

  // Work out whether this device can receive pushes, and keep its subscription fresh.
  useEffect(() => {
    if (initialNotifyState() !== "checking") return;
    ensureSubscription()
      .then(() => setNotify("on"))
      .catch((err) => {
        if ((err as { status?: number }).status === 401) return onLocked();
        setNotify("error");
      });
  }, [onLocked]);

  // Tick the countdown in the toast.
  useEffect(() => {
    if (!toast?.deliverAt) return;
    const timer = setInterval(() => {
      if (Date.now() > toast.deliverAt! + 1500) {
        clearInterval(timer);
        setToast((t) => (t === toast ? null : t));
      } else setNow(Date.now());
    }, 250);
    return () => clearInterval(timer);
  }, [toast]);

  useEffect(() => {
    if (!toast || toast.deliverAt) return;
    const timer = setTimeout(() => setToast(null), toast.kind === "error" ? 6000 : 3500);
    return () => clearTimeout(timer);
  }, [toast]);

  const delaySeconds =
    delay === "custom"
      ? Math.round(Math.max(0, Number(customValue) || 0) * UNIT_SECONDS[customUnit])
      : delay;
  const delayInvalid = delay === "custom" && (delaySeconds < 1 || delaySeconds > MAX_DELAY);
  const canSend = title.trim() && body.trim() && !sending && !delayInvalid && notify !== "checking";

  async function enableNotifications() {
    try {
      // Must be called directly from the tap for iOS to show the prompt.
      const permission = await Notification.requestPermission();
      if (permission !== "granted") return setNotify(permission === "denied" ? "denied" : "default");
      setNotify("checking");
      await ensureSubscription();
      setNotify("on");
      setToast({ kind: "ok", text: "Notifications are on for this iPhone." });
    } catch (err) {
      setNotify("error");
      handleError(err);
    }
  }

  async function sendNow() {
    if (!canSend) return;
    setSending(true);
    setToast(null);
    try {
      const result = await api<{ status: "sent" | "scheduled"; deliverAt: string }>("/api/send", {
        method: "POST",
        json: { title, body, iconId, delaySeconds },
      });
      if (result.status === "sent") setToast({ kind: "ok", text: "Sent." });
      else {
        setNow(Date.now());
        setToast({ kind: "ok", text: "Scheduled", deliverAt: Date.now() + delaySeconds * 1000 });
      }
      refreshConfigs();
    } catch (err) {
      handleError(err);
    } finally {
      setSending(false);
    }
  }

  async function pickIcon(file: File | undefined) {
    if (!file) return;
    setUploading(true);
    try {
      const image = await cropToSquarePng(file);
      const { id } = await api<{ id: string }>("/api/icons", {
        method: "POST",
        body: image,
        headers: { "Content-Type": image.type },
      });
      setIconId(id);
      // iPhone only ever shows the app's own icon on notifications, so a picked
      // picture becomes the app icon straight away.
      await makeAppIcon(id);
    } catch (err) {
      handleError(err);
    } finally {
      setUploading(false);
      if (fileInput.current) fileInput.current.value = "";
    }
  }

  async function makeAppIcon(id: string | null) {
    try {
      const r = await api<{ appIconId: string | null }>("/api/app-icon", { method: "POST", json: { iconId: id } });
      setAppIconId(r.appIconId);
    } catch (err) {
      handleError(err);
    }
  }

  function loadConfig(config: SavedConfig) {
    setTitle(config.title);
    setBody(config.body);
    setIconId(config.iconId);
    if ([0, 10, 30, 60].includes(config.delaySeconds)) setDelay(config.delaySeconds as DelayChoice);
    else {
      setDelay("custom");
      const unit: Unit = config.delaySeconds % 3600 === 0 ? "hr" : config.delaySeconds % 60 === 0 ? "min" : "sec";
      setCustomUnit(unit);
      setCustomValue(String(config.delaySeconds / UNIT_SECONDS[unit]));
    }
  }

  async function removeConfig(id: string) {
    setConfigs((list) => list.filter((c) => c.id !== id));
    try {
      await api(`/api/configs/${id}`, { method: "DELETE" });
    } catch (err) {
      handleError(err);
      refreshConfigs();
    }
  }

  async function signOut() {
    await api("/api/auth", { method: "DELETE" }).catch(() => {});
    onLocked();
  }

  const remaining = toast?.deliverAt ? Math.max(0, Math.ceil((toast.deliverAt - now) / 1000)) : 0;
  const sendLabel = sending
    ? "Sending…"
    : delaySeconds === 0
      ? "Send now"
      : delayInvalid
        ? "Choose 1s – 72h"
        : `Send in ${describeDelay(delaySeconds)}`;
  // On iPhone, the notification shows the Home Screen icon, not a per-message image.
  const iconIsApp = iconId === appIconId;
  const needsReinstall = installedIcon !== null && installedIcon !== iconKey(appIconId);

  return (
    <main className="pt-safe mx-auto max-w-md px-4 pb-40">
      <header className="flex items-center justify-between py-2">
        <h1 className="text-[28px] font-bold tracking-tight">Pulse</h1>
        <StatusPill state={notify} />
      </header>

      <NotifyCard state={notify} onEnable={enableNotifications} />
      {needsReinstall && <ReinstallCard iconUrl={iconUrl(appIconId)} />}

      <section className="animate-rise mt-3">
        <LockScreenPreview title={title.trim()} body={body.trim()} iconUrl={iconUrl(iconId)} />
      </section>

      <section className="mt-5 overflow-hidden rounded-2xl bg-raised">
        <div className="flex items-center gap-3 border-b border-line px-4 py-2.5">
          <button
            type="button"
            onClick={() => fileInput.current?.click()}
            className="pressable relative h-11 w-11 shrink-0 overflow-hidden rounded-[11px] bg-surface"
            aria-label="Choose icon"
          >
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src={iconUrl(iconId)} alt="" className={`h-full w-full object-cover ${uploading ? "opacity-40" : ""}`} />
            {uploading && <span className="absolute inset-0 grid place-items-center text-[11px]">…</span>}
          </button>
          <input
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            maxLength={80}
            placeholder="Sender or title"
            aria-label="Notification title"
            enterKeyHint="next"
            className="min-w-0 flex-1 bg-transparent py-2 font-semibold outline-none placeholder:font-normal placeholder:text-faint"
          />
        </div>
        <textarea
          value={body}
          onChange={(e) => setBody(e.target.value)}
          maxLength={400}
          rows={3}
          placeholder="Message"
          aria-label="Notification message"
          className="block w-full resize-none bg-transparent px-4 py-3 leading-snug outline-none placeholder:text-faint"
        />
        <input
          ref={fileInput}
          type="file"
          accept="image/*"
          className="hidden"
          onChange={(e) => pickIcon(e.target.files?.[0])}
        />
      </section>

      <div className="mt-2 flex items-start justify-between gap-3 px-1 text-[13px] leading-snug text-muted">
        {iconIsApp ? (
          <span>{iconId === null ? "Tap the icon to use your own picture." : "This picture is your app icon."}</span>
        ) : (
          <span>iPhone will show your current app icon, not this picture.</span>
        )}
        <span className="flex shrink-0 gap-3">
          {iconId !== null && !iconIsApp && (
            <button type="button" className="text-accent" onClick={() => makeAppIcon(iconId)}>
              Make app icon
            </button>
          )}
          {iconId !== null && (
            <button
              type="button"
              className="text-muted underline-offset-2 hover:underline"
              onClick={() => {
                setIconId(null);
                makeAppIcon(null);
              }}
            >
              Reset
            </button>
          )}
        </span>
      </div>

      <section className="mt-5">
        <div className="mb-2 px-1 text-[13px] font-medium uppercase tracking-wide text-muted">Deliver</div>
        <div role="radiogroup" aria-label="Delivery delay" className="grid grid-cols-5 gap-1 rounded-[14px] bg-raised p-1">
          {PRESETS.map((p) => (
            <button
              key={String(p.value)}
              type="button"
              role="radio"
              aria-checked={delay === p.value}
              onClick={() => setDelay(p.value)}
              className={`rounded-[10px] py-2 text-[15px] font-medium transition-all duration-200 ${
                delay === p.value ? "bg-[#3a3a3c] text-white shadow-sm" : "text-muted"
              }`}
            >
              {p.label}
            </button>
          ))}
        </div>
        {delay === "custom" && (
          <div className="animate-rise mt-2 flex gap-2">
            <input
              type="number"
              inputMode="decimal"
              min={1}
              value={customValue}
              onChange={(e) => setCustomValue(e.target.value)}
              aria-label="Custom delay amount"
              className="w-24 rounded-[12px] bg-raised px-3 py-2 text-center tabular-nums outline-none"
            />
            <div className="grid flex-1 grid-cols-3 gap-1 rounded-[12px] bg-raised p-1">
              {(["sec", "min", "hr"] as Unit[]).map((u) => (
                <button
                  key={u}
                  type="button"
                  onClick={() => setCustomUnit(u)}
                  className={`rounded-[9px] text-[15px] transition-all ${customUnit === u ? "bg-[#3a3a3c] text-white" : "text-muted"}`}
                >
                  {u}
                </button>
              ))}
            </div>
          </div>
        )}
      </section>

      {configs.length > 0 && (
        <section className="mt-7">
          <div className="mb-2 px-1 text-[13px] font-medium uppercase tracking-wide text-muted">Recent</div>
          <ul className="overflow-hidden rounded-2xl bg-raised">
            {configs.map((config) => (
              <li key={config.id} className="flex items-center border-b border-line last:border-b-0">
                <button
                  type="button"
                  onClick={() => loadConfig(config)}
                  className="flex min-w-0 flex-1 items-center gap-3 px-4 py-3 text-left active:bg-white/5"
                >
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img src={iconUrl(config.iconId)} alt="" className="h-8 w-8 shrink-0 rounded-[8px] object-cover" />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-[15px] font-semibold">{config.title}</span>
                    <span className="block truncate text-[14px] text-muted">{config.body}</span>
                  </span>
                  <span className="shrink-0 text-[13px] text-faint">{describeDelay(config.delaySeconds)}</span>
                </button>
                <button
                  type="button"
                  onClick={() => removeConfig(config.id)}
                  aria-label={`Delete ${config.title}`}
                  className="px-4 py-3 text-[20px] leading-none text-faint active:text-danger"
                >
                  ×
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}

      <footer className="mt-8 flex justify-center gap-6 text-[13px] text-faint">
        {appIconId && (
          <button type="button" onClick={() => makeAppIcon(null)}>
            Restore default app icon
          </button>
        )}
        <button type="button" onClick={signOut}>
          Lock Pulse
        </button>
      </footer>

      <div className="pb-safe fixed inset-x-0 bottom-0 border-t border-white/[0.06] bg-black/85 px-4 pt-3 backdrop-blur-xl">
        <div className="mx-auto max-w-md">
          {toast && (
            <div
              role="status"
              className={`animate-rise mb-3 rounded-2xl px-4 py-3 text-[15px] ${
                toast.kind === "error" ? "bg-danger/15 text-[#ff8a80]" : "bg-raised text-ink"
              }`}
            >
              {toast.deliverAt
                ? remaining > 0
                  ? `Arrives in ${describeDelay(remaining)}. Lock your phone now.`
                  : "Delivering…"
                : toast.text}
            </div>
          )}
          <button
            type="button"
            onClick={sendNow}
            disabled={!canSend}
            className="pressable w-full rounded-2xl bg-accent py-4 text-[17px] font-semibold text-white disabled:bg-[#1c1c1e] disabled:text-faint"
          >
            {sendLabel}
          </button>
        </div>
      </div>
    </main>
  );
}

function StatusPill({ state }: { state: NotifyState }) {
  const on = state === "on";
  return (
    <span className="flex items-center gap-1.5 rounded-full bg-raised px-3 py-1 text-[13px] text-muted">
      <span className={`h-1.5 w-1.5 rounded-full ${on ? "bg-ok" : state === "checking" ? "bg-faint" : "bg-danger"}`} />
      {on ? "Ready" : state === "checking" ? "Checking" : "Off"}
    </span>
  );
}

function NotifyCard({ state, onEnable }: { state: NotifyState; onEnable: () => void }) {
  if (state === "on" || state === "checking") return null;
  const content: Record<Exclude<NotifyState, "on" | "checking">, { title: string; text: string }> = {
    "needs-install": {
      title: "Add Pulse to your Home Screen",
      text: "iPhone only delivers web notifications to Home Screen apps. Tap Share, then “Add to Home Screen”, then open Pulse from there.",
    },
    unsupported: {
      title: "Push isn't available here",
      text: "This browser can't receive Web Push. On iPhone, use Safari (iOS 16.4 or later) and add Pulse to the Home Screen.",
    },
    default: {
      title: "Turn on notifications",
      text: "Allow notifications so this iPhone can receive what you send, even when it's locked.",
    },
    denied: {
      title: "Notifications are blocked",
      text: "Open Settings → Notifications → Pulse and turn on Allow Notifications, then reopen Pulse.",
    },
    error: {
      title: "Couldn't register this device",
      text: "Check your connection and try again.",
    },
  };
  const { title, text } = content[state];
  const actionable = state === "default" || state === "error";
  return (
    <div className="animate-rise mt-2 rounded-2xl border border-line bg-surface p-4">
      <div className="text-[17px] font-semibold">{title}</div>
      <p className="mt-1 text-[15px] leading-snug text-muted">{text}</p>
      {actionable && (
        <button
          type="button"
          onClick={onEnable}
          className="pressable mt-3 w-full rounded-xl bg-white py-3 text-[16px] font-semibold text-black"
        >
          Enable notifications
        </button>
      )}
    </div>
  );
}

function ReinstallCard({ iconUrl }: { iconUrl: string }) {
  return (
    <div className="animate-rise mt-2 flex gap-3 rounded-2xl border border-line bg-surface p-4">
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img src={iconUrl} alt="" className="h-12 w-12 shrink-0 rounded-[12px] object-cover" />
      <div className="min-w-0">
        <div className="text-[17px] font-semibold">One step to show your icon</div>
        <p className="mt-1 text-[15px] leading-snug text-muted">
          iPhone only picks up an app icon when the app is added. Press and hold Pulse on your Home Screen → Remove App →
          Delete, then open this link in Safari and choose Share → Add to Home Screen. You&apos;ll unlock Pulse and allow
          notifications once more.
        </p>
      </div>
    </div>
  );
}
