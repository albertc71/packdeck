import * as React from "react"
import { cn } from "cn"

import { Badge } from "@/components/ui/badge"

function PackdeckLogo({ className, ...props }: React.ComponentProps<"svg">) {
  const gradientId = React.useId()
  return (
    <svg
      viewBox="0 0 96 96"
      fill="none"
      aria-hidden="true"
      className={cn("size-[18px] shrink-0", className)}
      {...props}
    >
      <defs>
        <linearGradient id={gradientId} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0%" stopColor="#1d1f2e" />
          <stop offset="100%" stopColor="#0f1018" />
        </linearGradient>
      </defs>
      <rect x="0" y="0" width="96" height="96" rx="22" fill={`url(#${gradientId})`} stroke="#323650" strokeWidth="2" />
      <rect x="24" y="15" width="48" height="17" rx="5" fill="#4338ca" />
      <rect x="18" y="28" width="60" height="20" rx="6" fill="#6366f1" />
      <rect x="12" y="43" width="72" height="38" rx="8.5" fill="#f8fafc" stroke="#0f1018" strokeWidth="1.5" />
      <rect x="21" y="55" width="21" height="5" rx="2.5" fill="#64748b" />
      <rect x="21" y="65" width="14" height="4" rx="2" fill="#cbd5e1" />
      <rect x="51" y="55" width="24" height="14" rx="7" fill="#16a34a" />
      <circle cx="68" cy="62" r="5" fill="#ffffff" />
    </svg>
  )
}

// The sidebar header: logo, name and how many profiles are on. In the collapsed icon rail only the
// logo shows, because the rail is too narrow for the badge and would squeeze the logo.
function PackdeckBrand({
  active,
  className,
  ...props
}: React.ComponentProps<"div"> & { active: number | null }) {
  return (
    <div
      data-slot="packdeck-brand"
      className={cn(
        "flex min-h-8 min-w-0 flex-wrap items-center gap-x-2 gap-y-1.5 px-2 text-sidebar-accent-foreground group-data-[collapsible=icon]:h-8 group-data-[collapsible=icon]:flex-nowrap group-data-[collapsible=icon]:px-[7px]",
        className
      )}
      {...props}
    >
      <PackdeckLogo />
      <b className="shrink-0 text-sm font-semibold tracking-tight group-data-[collapsible=icon]:hidden">
        Packdeck
      </b>
      <Badge
        variant={active === null ? "warning" : active ? "success" : "secondary"}
        className="shrink-0 group-data-[collapsible=icon]:hidden"
      >
        {active === null ? "Profiles not read" : active ? (active === 1 ? "1 profile on" : `${active} profiles on`) : "No profiles on"}
      </Badge>
    </div>
  )
}

export { PackdeckBrand, PackdeckLogo }
