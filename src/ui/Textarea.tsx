import type { TextareaHTMLAttributes } from "react";
import { controlCls, useFieldControl } from "./Field";

/** Shared styled multiline textarea matching Input/Select styling, Field id/aria-describedby wiring, and focus ring. */
export function Textarea({ className = "", ...props }: TextareaHTMLAttributes<HTMLTextAreaElement>) {
  const fc = useFieldControl(props);
  return <textarea {...fc} className={`${controlCls} py-2 leading-relaxed ${className}`} {...props} />;
}
