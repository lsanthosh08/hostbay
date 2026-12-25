import type { InputHTMLAttributes } from "react";
import { focusRing } from "./Button";

/** Shared styled checkbox using the theme accent color and consistent focus ring. */
export function Checkbox({ className = "", ...props }: InputHTMLAttributes<HTMLInputElement>) {
  return (
    <input
      type="checkbox"
      className={`size-4 rounded-chip border border-control bg-field accent-accent cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed ${focusRing} ${className}`}
      {...props}
    />
  );
}
