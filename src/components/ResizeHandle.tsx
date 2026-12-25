import { useRef } from "react";

interface Props {
  label: string;
  vertical?: boolean;
  min: number;
  max: number;
  value: number;
  onChange: (next: number) => void;
}

export function ResizeHandle({ label, vertical, value, min, max, onChange }: Props) {
  const drag = useRef<{ id: number; base: number } | null>(null);
  const position = (e: React.PointerEvent) => vertical ? e.clientX : -e.clientY;
  const resize = (n: number) => onChange(Math.max(min, Math.min(max, Math.round(n))));
  return (
    <div role="separator" tabIndex={0} aria-label={label}
      aria-orientation={vertical ? "vertical" : "horizontal"}
      aria-valuenow={value} aria-valuemin={min} aria-valuemax={max} aria-valuetext={value + "px"}
      className={`group relative z-10 hidden shrink-0 touch-none select-none items-center justify-center lg:flex ${
        vertical ? "w-1.5 cursor-ew-resize" : "h-1.5 cursor-ns-resize"
      }`}
      onKeyDown={e => {
        const step = e.shiftKey ? 40 : 10;
        if (e.key === (vertical ? "ArrowRight" : "ArrowUp")) resize(value + step);
        else if (e.key === (vertical ? "ArrowLeft" : "ArrowDown")) resize(value - step);
        else if (e.key === "Home") resize(min);
        else if (e.key === "End") resize(max);
        else return;
        e.preventDefault();
      }}
      onPointerDown={e => {
        if (e.button !== 0 || drag.current) return;
        e.currentTarget.setPointerCapture?.(e.pointerId);
        drag.current = { id: e.pointerId, base: value - position(e) };
      }}
      onPointerMove={e => {
        if (drag.current && drag.current.id === e.pointerId) resize(drag.current.base + position(e));
      }}
      onLostPointerCapture={() => { drag.current = null; }}
      onPointerCancel={() => { drag.current = null; }}
      onPointerUp={() => { drag.current = null; }}
    >
      <span
        aria-hidden="true"
        className={`pointer-events-none absolute bg-neutral-800 group-hover:bg-accent-500 group-focus-visible:bg-accent-500 ${
          vertical ? "inset-y-0 left-1/2 w-px -translate-x-1/2" : "inset-x-0 top-1/2 h-px -translate-y-1/2"
        }`}
      />
      <span
        aria-hidden="true"
        className={`pointer-events-none relative rounded-full bg-neutral-700 group-hover:bg-accent-400 group-focus-visible:bg-accent-400 ${
          vertical ? "h-10 w-0.5" : "h-0.5 w-10"
        }`}
      />
    </div>
  );
}
