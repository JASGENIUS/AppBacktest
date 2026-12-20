"use client";

import { useEffect, useState } from "react";

type Props = {
  title: string;
  body: string;
  iconUrl: string;
};

function useClock() {
  // Rendered only after the client has unlocked, so reading the clock here is safe.
  const [now, setNow] = useState<Date | null>(() => (typeof window === "undefined" ? null : new Date()));
  useEffect(() => {
    const timer = setInterval(() => setNow(new Date()), 15_000);
    return () => clearInterval(timer);
  }, []);
  return now;
}

/** A faithful-in-spirit iOS lock screen with one notification banner. */
export function LockScreenPreview({ title, body, iconUrl }: Props) {
  const now = useClock();
  const time = now
    ? now.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }).replace(/\s?[AP]M$/i, "")
    : "9:41";
  const date = now
    ? now.toLocaleDateString([], { weekday: "long", month: "long", day: "numeric" })
    : "Monday, June 1";

  return (
    <div
      aria-label="Lock screen preview"
      className="relative overflow-hidden rounded-[28px] border border-white/[0.06] bg-[#121216] px-4 pb-5 pt-6"
    >

      <div className="relative text-center">
        <div className="text-[15px] font-medium text-white/80">{date}</div>
        <div className="mt-0.5 text-[64px] font-semibold leading-none tracking-tight text-white/90 tabular-nums">
          {time}
        </div>
      </div>

      <div
        key={`${title}|${iconUrl}`}
        className="animate-drop relative mt-6 flex gap-2.5 rounded-[22px] bg-[rgba(52,52,56,0.62)] p-3 pr-3.5 shadow-[0_8px_30px_rgba(0,0,0,0.35)] backdrop-blur-2xl"
      >
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img
          src={iconUrl}
          alt=""
          width={38}
          height={38}
          className="mt-px h-[38px] w-[38px] shrink-0 rounded-[9px] object-cover"
        />
        <div className="min-w-0 flex-1">
          <div className="flex items-baseline justify-between gap-2">
            <div className="truncate text-[15px] font-semibold leading-5 text-white">{title || "Title"}</div>
            <div className="shrink-0 text-[13px] leading-5 text-white/55">now</div>
          </div>
          <div className="line-clamp-4 whitespace-pre-line break-words text-[15px] leading-5 text-white/90">
            {body || "Your message appears here."}
          </div>
        </div>
      </div>
    </div>
  );
}
