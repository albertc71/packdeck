"use client"

import { Switch as SwitchPrimitive } from "@base-ui/react/switch"
import { cn } from "cn"

// One size and three looks: on is filled, off is an outline with its knob on the left, and idle, which is on but does
// nothing now, is the same outline with its knob on the right. `before` is the press area around the track. A high
// contrast theme drops shadows and every colour but the system's own, so there a border draws the outline, which moves
// what is placed inside it by its 1 px.
function Switch({ className, idle = false, ...props }: SwitchPrimitive.Root.Props & { idle?: boolean }) {
  return (
    <SwitchPrimitive.Root
      data-slot="switch"
      data-idle={idle ? "" : undefined}
      className={cn(
        "peer group/switch relative inline-flex h-[22px] w-9 shrink-0 cursor-pointer rounded-full shadow-[inset_0_0_0_1.5px_var(--switch-off)] transition-[background-color,box-shadow] duration-160 before:absolute before:-inset-1.5 focus-visible:outline-offset-2 data-disabled:cursor-not-allowed data-disabled:opacity-50 data-checked:not-data-idle:bg-switch data-checked:not-data-idle:shadow-none",
        "forced-colors:border forced-colors:border-switch-off forced-colors:[--switch-off:ButtonText] forced-colors:[--switch-thumb:HighlightText] forced-colors:[--switch:Highlight] forced-colors:data-disabled:opacity-100 forced-colors:data-disabled:[--switch-off:GrayText] forced-colors:data-disabled:[--switch-thumb:Canvas] forced-colors:data-disabled:[--switch:GrayText]",
        className
      )}
      {...props}
    >
      {/* White on the dark theme's green is 2.93 to 1. The light theme's green around the knob gives its edge 3.49. */}
      <SwitchPrimitive.Thumb
        data-slot="switch-thumb"
        className="pointer-events-none absolute top-[5px] left-[5px] block size-3 rounded-full bg-switch-off transition-[translate,background-color] duration-160 ease-out data-checked:translate-x-3.5 data-checked:group-not-data-idle/switch:top-[3px] data-checked:group-not-data-idle/switch:left-[3px] data-checked:group-not-data-idle/switch:size-4 data-checked:group-not-data-idle/switch:bg-switch-thumb data-checked:group-not-data-idle/switch:shadow-[0_0_0_1px_#3d9a68] forced-colors:-m-px"
      />
    </SwitchPrimitive.Root>
  )
}

export { Switch }
