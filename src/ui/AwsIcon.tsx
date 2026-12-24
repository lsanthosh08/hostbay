import { forwardRef } from "react";
import type { LucideIcon, LucideProps } from "lucide-react";

/** Custom AWS icon: a crisp cloud outline paired with the signature amber
 *  smile arrow so AWS stands out clearly from WebDAV/settings icons across
 *  tabs, the start page, the action rail, and empty states. */
export const AwsIcon: LucideIcon = forwardRef<SVGSVGElement, LucideProps>(function AwsIcon(
  { size = 24, strokeWidth = 1.9, className = "", color = "currentColor", ...props },
  ref
) {
  return (
    <svg
      ref={ref}
      xmlns="http://www.w3.org/2000/svg"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke={color}
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      {...props}
    >
      <path d="M6.8 14.5H17.6a3.4 3.4 0 0 0 .5-6.76A5.2 5.2 0 0 0 8.1 6.4a3.9 3.9 0 0 0-1.3 8.1Z" />
      <path d="M5.2 17.6c3.8 2.4 9.5 2.4 13.4 0" stroke="#FF9900" strokeWidth={Math.max(1.8, Number(strokeWidth) + 0.15)} />
      <path d="M16.9 16.9l2 .6-.5 2" stroke="#FF9900" strokeWidth={Math.max(1.6, Number(strokeWidth) - 0.1)} />
    </svg>
  );
});
