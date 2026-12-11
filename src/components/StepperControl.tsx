import React from "react";
import { Minus, Plus } from "lucide-react";

interface StepperControlProps {
  label: string;
  value: string;
  onDecrement: () => void;
  onIncrement: () => void;
  disableDecrement?: boolean;
  disableIncrement?: boolean;
  rightHint?: React.ReactNode;
  subNote?: string;
}

export function StepperControl({
  label,
  value,
  onDecrement,
  onIncrement,
  disableDecrement = false,
  disableIncrement = false,
  rightHint,
  subNote,
}: StepperControlProps) {
  return (
    <div className="space-y-1.5">
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-medium tracking-wide text-[#0E0E0D]">
          {label}
        </span>
        {rightHint ? <div className="shrink-0">{rightHint}</div> : null}
      </div>

      <div className="grid grid-cols-[44px_1fr_44px] items-center border border-[#E6E6E1] bg-white">
        <button
          type="button"
          onClick={onDecrement}
          disabled={disableDecrement}
          aria-label={`Decrease ${label}`}
          className="flex h-10 items-center justify-center border-r border-[#E6E6E1] text-[#0E0E0D] transition-colors hover:bg-[#F7F7F5] disabled:cursor-not-allowed disabled:opacity-30 focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-[#0E0E0D]"
        >
          <Minus className="h-3.5 w-3.5" strokeWidth={1.75} />
        </button>

        <div className="flex h-10 items-center justify-center px-2 font-mono text-[13px] font-medium tabular-nums text-[#0E0E0D] select-none whitespace-nowrap">
          {value}
        </div>

        <button
          type="button"
          onClick={onIncrement}
          disabled={disableIncrement}
          aria-label={`Increase ${label}`}
          className="flex h-10 items-center justify-center border-l border-[#E6E6E1] text-[#0E0E0D] transition-colors hover:bg-[#F7F7F5] disabled:cursor-not-allowed disabled:opacity-30 focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-[#0E0E0D]"
        >
          <Plus className="h-3.5 w-3.5" strokeWidth={1.75} />
        </button>
      </div>

      {subNote ? (
        <p className="text-[11px] text-[#6B6B66] leading-tight">{subNote}</p>
      ) : null}
    </div>
  );
}
