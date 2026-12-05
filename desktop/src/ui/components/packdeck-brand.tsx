import * as React from "react"
import { cn } from "cn"

import { Badge } from "@/components/ui/badge"

function PackdeckLogo({ className, ...props }: React.ComponentProps<"svg">) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={cn("size-[18px] shrink-0", className)}
      {...props}
    >
      <rect x="4" y="7" width="13" height="13" rx="2" />
      <path d="M8 4h10a2 2 0 0 1 2 2v10" />
    </svg>
  )
}

// The sidebar header: logo, name and how many profiles are on. In the collapsed icon rail only the
// logo shows, because the rail is too narrow for the badge and would squeeze the logo.
function PackdeckBrand({
  active,
  className,
  ...props
}: React.ComponentProps<"div"> & { active: number }) {
  return (
    <div
      data-slot="packdeck-brand"
      className={cn(
        "flex h-8 min-w-0 items-center gap-2 px-2 text-sidebar-accent-foreground group-data-[collapsible=icon]:px-[7px]",
        className
      )}
      {...props}
    >
      <PackdeckLogo />
      <b className="truncate text-sm font-semibold tracking-tight group-data-[collapsible=icon]:hidden">
        Packdeck
      </b>
      <Badge
        variant={active ? "success" : "secondary"}
        className="ml-auto group-data-[collapsible=icon]:hidden"
      >
        {active ? `${active} on` : "All off"}
      </Badge>
    </div>
  )
}

export { PackdeckBrand, PackdeckLogo }
