import * as React from "react"
import { cn } from "cn"
import { HARNESSES, type HarnessSpec } from "../../../../src/harness-registry"

export type HarnessIconKey = string
export type AgentRootInfo = { id: string; path?: string; exists?: boolean; shared?: boolean; switch?: "settings" | "folders" }
export type AgentIdentity = Pick<HarnessSpec, "id" | "display" | "short" | "formerly" | "own" | "manifest" | "mark" | "logo" | "reload" | "profile"> & {
  paused?: boolean
  roots?: AgentRootInfo[]
  infinitary?: boolean
  folderFound?: boolean
  folderClosed?: true
  emptiedFolders?: string[]
  restore?: HarnessSpec["restore"]
  settingsFile?: string
  command?: string
}
const defaults = HARNESSES.filter((agent) => agent.id !== "custom")
export const AgentContext = React.createContext<AgentIdentity[]>(defaults)
export const useAgents = () => React.useContext(AgentContext)

export function harnessIconKeyFromPackId(packId: string, agents: AgentIdentity[] = defaults): string | null {
  if (!packId.startsWith("installed:")) return null
  const id = packId.slice("installed:".length)
  const active = agents.filter((agent) => !agent.paused)
  const readers = active.filter((agent) => agent.roots?.some((root) => root.id === id))
  if (readers.length === 1 && readers[0].manifest) return readers[0].id
  if (id === "agents" || id === "config-agents") return "agents"
  return active.find((agent) => agent.own.includes(id))?.id ?? (readers.length === 1 ? readers[0].id : readers.length ? "agents" : "custom")
}

export function AgentImage({ name, logo, className }: { name: string; logo?: string; className?: string }) {
  const [failed, setFailed] = React.useState<string>()
  if (logo && logo !== failed) {
    return <img alt="" aria-hidden="true" className={cn("size-4 shrink-0 rounded-sm object-contain", className)} src={logo} onError={() => setFailed(logo)} />
  }
  return <span aria-hidden="true" className={cn("inline-grid size-4 shrink-0 place-items-center rounded-sm bg-brand-soft text-[10px] leading-none font-semibold text-brand-foreground", className)}>{Array.from(name.trim())[0]?.toUpperCase()}</span>
}

export function HarnessIcon({ harness, packId, className }: { harness?: string; packId?: string; className?: string }) {
  const agents = useAgents()
  const id = harness ?? harnessIconKeyFromPackId(packId ?? "", agents)
  const agent = agents.find((item) => item.id === id)
  if (agent && !agent.mark) return <AgentImage name={agent.display} logo={agent.logo} className={className} />
  return <BrandMark name={agent?.mark ?? (id === "agents" ? "agents" : "custom")} className={className} />
}

// Only the packaged drawings use inline SVG. An Agent's own logo is always a decoded image.
function BrandMark({ name: key, className }: { name: string; className?: string }) {
  const gradId = React.useId()
  const base = cn("size-4 shrink-0", className)

  if (key === "claude") {
    return (
      <svg viewBox="0 0 512 510" fill="none" aria-hidden="true" className={base}>
        <path fill="#D77655" d="M115.612 0h280.775C459.974 0 512 52.026 512 115.612v278.415c0 63.587-52.026 115.612-115.613 115.612H115.612C52.026 509.639 0 457.614 0 394.027V115.612C0 52.026 52.026 0 115.612 0z" />
        <path fill="#FCF2EE" d="M142.27 316.619l73.655-41.326 1.238-3.589-1.238-1.996-3.589-.001-12.31-.759-42.084-1.138-36.498-1.516-35.361-1.896-8.897-1.895-8.34-10.995.859-5.484 7.482-5.03 10.717.935 23.683 1.617 35.537 2.452 25.782 1.517 38.193 3.968h6.064l.86-2.451-2.073-1.517-1.618-1.517-36.776-24.922-39.81-26.338-20.852-15.166-11.273-7.683-5.687-7.204-2.451-15.721 10.237-11.273 13.75.935 3.513.936 13.928 10.716 29.749 23.027 38.848 28.612 5.687 4.727 2.275-1.617.278-1.138-2.553-4.271-21.13-38.193-22.546-38.848-10.035-16.101-2.654-9.655c-.935-3.968-1.617-7.304-1.617-11.374l11.652-15.823 6.445-2.073 15.545 2.073 6.547 5.687 9.655 22.092 15.646 34.78 24.265 47.291 7.103 14.028 3.791 12.992 1.416 3.968 2.449-.001v-2.275l1.997-26.641 3.69-32.707 3.589-42.084 1.239-11.854 5.863-14.206 11.652-7.683 9.099 4.348 7.482 10.716-1.036 6.926-4.449 28.915-8.72 45.294-5.687 30.331h3.313l3.792-3.791 15.342-20.372 25.782-32.227 11.374-12.789 13.27-14.129 8.517-6.724 16.1-.001 11.854 17.617-5.307 18.199-16.581 21.029-13.75 17.819-19.716 26.54-12.309 21.231 1.138 1.694 2.932-.278 44.536-9.479 24.062-4.347 28.714-4.928 12.992 6.066 1.416 6.167-5.106 12.613-30.71 7.583-36.018 7.204-53.636 12.689-.657.48.758.935 24.164 2.275 10.337.556h25.301l47.114 3.514 12.309 8.139 7.381 9.959-1.238 7.583-18.957 9.655-25.579-6.066-59.702-14.205-20.474-5.106-2.83-.001v1.694l17.061 16.682 31.266 28.233 39.152 36.397 1.997 8.999-5.03 7.102-5.307-.758-34.401-25.883-13.27-11.651-30.053-25.302-1.996-.001v2.654l6.926 10.136 36.574 54.975 1.895 16.859-2.653 5.485-9.479 3.311-10.414-1.895-21.408-30.054-22.092-33.844-17.819-30.331-2.173 1.238-10.515 113.261-4.929 5.788-11.374 4.348-9.478-7.204-5.03-11.652 5.03-23.027 6.066-30.052 4.928-23.886 4.449-29.674 2.654-9.858-.177-.657-2.173.278-22.37 30.71-34.021 45.977-26.919 28.815-6.445 2.553-11.173-5.789 1.037-10.337 6.243-9.2 37.257-47.392 22.47-29.371 14.508-16.961-.101-2.451h-.859l-98.954 64.251-17.618 2.275-7.583-7.103.936-11.652 3.589-3.791 29.749-20.474-.101.102.024.101z" />
      </svg>
    )
  }

  if (key === "codex") {
    return (
      <svg viewBox="0 0 512 512" fill="currentColor" aria-hidden="true" className={base}>
        <path d="M474.123 209.81c11.525-34.577 7.569-72.423-10.838-103.904-27.696-48.168-83.433-72.94-137.794-61.414a127.14 127.14 0 00-95.475-42.49c-55.564 0-104.936 35.781-122.139 88.593-35.781 7.397-66.574 29.76-84.637 61.414-27.868 48.167-21.503 108.72 15.826 150.007-11.525 34.578-7.569 72.424 10.838 103.733 27.696 48.34 83.433 73.111 137.966 61.585 24.084 27.18 58.833 42.835 95.303 42.663 55.564 0 104.936-35.782 122.139-88.594 35.782-7.397 66.574-29.76 84.465-61.413 28.04-48.168 21.676-108.722-15.654-150.008v-.172zm-39.567-87.218c11.01 19.267 15.139 41.803 11.354 63.65-.688-.516-2.064-1.204-2.924-1.72l-101.152-58.49a16.965 16.965 0 00-16.687 0L206.621 194.5v-50.232l97.883-56.597c45.587-26.32 103.732-10.666 130.052 34.921zm-227.935 104.42l49.888-28.9 49.887 28.9v57.63l-49.887 28.9-49.888-28.9v-57.63zm23.223-191.81c22.364 0 43.867 7.742 61.07 22.02-.688.344-2.064 1.204-3.097 1.72L186.666 117.26c-5.161 2.925-8.258 8.43-8.258 14.45v136.934l-43.523-25.116V130.333c0-52.64 42.491-95.13 95.131-95.302l-.172.172zM52.14 168.697c11.182-19.268 28.557-34.062 49.544-41.803V247.14c0 6.02 3.097 11.354 8.258 14.45l118.354 68.295-43.695 25.288-97.711-56.425c-45.415-26.32-61.07-84.465-34.75-130.052zm26.665 220.71c-11.182-19.095-15.139-41.802-11.354-63.65.688.516 2.064 1.204 2.924 1.72l101.152 58.49a16.965 16.965 0 0016.687 0l118.354-68.467v50.232l-97.883 56.425c-45.587 26.148-103.732 10.665-130.052-34.75h.172zm204.54 87.39c-22.192 0-43.867-7.741-60.898-22.02a62.439 62.439 0 003.097-1.72l101.152-58.317c5.16-2.924 8.429-8.43 8.257-14.45V243.527l43.523 25.116v113.022c0 52.64-42.663 95.303-95.131 95.303v-.172zM461.22 343.303c-11.182 19.267-28.729 34.061-49.544 41.63V264.687c0-6.021-3.097-11.526-8.257-14.45L284.893 181.77l43.523-25.116 97.883 56.424c45.587 26.32 61.07 84.466 34.75 130.053l.172.172z" />
      </svg>
    )
  }

  if (key === "antigravity") {
    return (
      <svg viewBox="0 0 28 28" fill="none" aria-hidden="true" className={base}>
        <path
          d="M14 28C14 26.0633 13.6267 24.2433 12.88 22.54C12.1567 20.8367 11.165 19.355 9.905 18.095C8.645 16.835 7.16333 15.8433 5.46 15.12C3.75667 14.3733 1.93667 14 0 14C1.93667 14 3.75667 13.6383 5.46 12.915C7.16333 12.1683 8.645 11.165 9.905 9.905C11.165 8.645 12.1567 7.16333 12.88 5.46C13.6267 3.75667 14 1.93667 14 0C14 1.93667 14.3617 3.75667 15.085 5.46C15.8317 7.16333 16.835 8.645 18.095 9.905C19.355 11.165 20.8367 12.1683 22.54 12.915C24.2433 13.6383 26.0633 14 28 14C26.0633 14 24.2433 14.3733 22.54 15.12C20.8367 15.8433 19.355 16.835 18.095 18.095C16.835 19.355 15.8317 20.8367 15.085 22.54C14.3617 24.2433 14 26.0633 14 28Z"
          fill={`url(#${gradId})`}
        />
        <defs>
          <radialGradient id={gradId} cx="0" cy="0" r="1" gradientUnits="userSpaceOnUse" gradientTransform="translate(2.77876 11.3795) rotate(18.6832) scale(29.8025 238.737)">
            <stop offset="0.0671246" stopColor="#9168C0" />
            <stop offset="0.342551" stopColor="#5684D1" />
            <stop offset="0.672076" stopColor="#1BA1E3" />
          </radialGradient>
        </defs>
      </svg>
    )
  }

  if (key === "grok") {
    return (
      <svg viewBox="0 0 1024 1024" fill="none" aria-hidden="true" className={base}>
        <rect width="1024" height="1024" rx="220" fill="#0A0A0A" />
        <path d="M395.479 633.828L735.91 381.105C752.599 368.715 776.454 373.548 784.406 392.792C826.26 494.285 807.561 616.253 724.288 699.996C641.016 783.739 525.151 802.104 419.247 760.277L303.556 814.143C469.49 928.202 670.987 899.995 796.901 773.282C896.776 672.843 927.708 535.937 898.785 412.476L899.047 412.739C857.105 231.37 909.358 158.874 1016.4 10.6326C1018.93 7.11771 1021.47 3.60279 1024 0L883.144 141.651V141.212L395.392 633.916" fill="#FFFFFF" />
        <path d="M325.226 695.251C206.128 580.84 226.662 403.776 328.285 301.668C403.431 226.097 526.549 195.254 634.026 240.596L749.454 186.994C728.657 171.88 702.007 155.623 671.424 144.2C533.19 86.9942 367.693 115.465 255.323 228.382C147.234 337.081 113.244 504.215 171.613 646.833C215.216 753.423 143.739 828.818 71.7385 904.916C46.2237 931.893 20.6216 958.87 0 987.429L325.139 695.339" fill="#FFFFFF" />
      </svg>
    )
  }

  if (key === "agents") {
    return (
      <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={base}>
        <circle cx="5.5" cy="5.5" r="2.2" />
        <circle cx="10.8" cy="6.2" r="1.9" />
        <path d="M2 13c.4-2.1 1.8-3.2 3.5-3.2S8.6 10.9 9 13" />
        <path d="M9.6 12.8c.3-1.5 1.3-2.4 2.6-2.4 1.1 0 2 .7 2.3 2.4" />
      </svg>
    )
  }

  if (key === "cursor") {
    return (
      <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" className={base}>
        <path d="M11.925 24c.542 0 1.076-.14 1.548-.41l7.958-4.588c.95-.548 1.535-1.561 1.535-2.658V7.656c0-1.097-.585-2.11-1.535-2.658L13.473.41A3.11 3.11 0 0011.925 0c-.542 0-1.076.14-1.548.41L2.419 4.998C1.469 5.546.884 6.559.884 7.656v8.688c0 1.097.585 2.11 1.535 2.658l7.958 4.588c.472.27 1.006.41 1.548.41zm0-2.062V12l8.976-5.176-8.976 15.114z" />
      </svg>
    )
  }

  if (key === "pi") {
    return (
      <svg viewBox="0 0 800 800" fill="none" aria-hidden="true" className={base}>
        <rect width="800" height="800" rx="140" fill="#09090B" />
        <path
          fill="#FFFFFF"
          fillRule="evenodd"
          d="M165.29 165.29 H517.36 V400 H400 V517.36 H282.65 V634.72 H165.29 Z M282.65 282.65 V400 H400 V282.65 Z"
        />
        <path fill="#FFFFFF" d="M517.36 400 H634.72 V634.72 H517.36 Z" />
      </svg>
    )
  }

  if (key === "copilot") {
    return (
      <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" className={base}>
        <path
          fillRule="evenodd"
          clipRule="evenodd"
          d="M12 2.5C7.9 2.5 5 5.1 4.6 8.8c-1.5.5-2.6 1.9-2.6 3.6v2.1c0 1.4.8 2.6 2 3.1.9 2.2 3.7 3.9 8 3.9s7.1-1.7 8-3.9c1.2-.5 2-1.7 2-3.1v-2.1c0-1.7-1.1-3.1-2.6-3.6C19 5.1 16.1 2.5 12 2.5zm0 2c2.9 0 5.1 1.7 5.5 4.4-.9-.3-1.9-.4-3-.4-1.1 0-1.9.4-2.5 1-.6-.6-1.4-1-2.5-1-1.1 0-2.1.1-3 .4C6.9 6.2 9.1 4.5 12 4.5zM6.5 10.6c1-.3 2-.4 3-.4 1.2 0 1.8.6 2 1.8.1.4.3.6.5.6s.4-.2.5-.6c.2-1.2.8-1.8 2-1.8 1 0 2 .1 3 .4 1.3.4 2 1.2 2 2.3v1.6c0 1.2-.8 2.1-2 2.4-.9.2-2.2.4-3.5.4h-4c-1.3 0-2.6-.2-3.5-.4-1.2-.3-2-1.2-2-2.4v-1.6c0-1.1.7-1.9 2-2.3z"
        />
        <rect x="8.2" y="12.2" width="2.1" height="3.2" rx="1.05" />
        <rect x="13.7" y="12.2" width="2.1" height="3.2" rx="1.05" />
      </svg>
    )
  }

  if (key === "kimi") {
    return (
      <svg viewBox="0 0 24 24" fill="none" aria-hidden="true" className={base}>
        <rect width="24" height="24" rx="5.5" fill="#111318" />
        <path
          fill="#FFFFFF"
          d="M6.6 6h2.6v5.2L13.7 6h3.2l-4.8 5.5L17.3 18h-3.2l-3.9-4.9-1 1.1V18H6.6V6z"
        />
        <circle cx="17.8" cy="6.6" r="1.7" fill="#38BDF8" />
      </svg>
    )
  }

  if (key === "opencode") {
    return (
      <svg viewBox="0 0 24 24" fill="none" aria-hidden="true" className={base}>
        <path
          fill="currentColor"
          fillRule="evenodd"
          clipRule="evenodd"
          d="M4 3h16v18H4V3zm3 3v12h10V6H7z"
        />
        <rect x="9.5" y="9" width="5" height="3.5" fill="currentColor" fillOpacity="0.35" />
        <rect x="9.5" y="12.5" width="5" height="3.5" fill="currentColor" />
      </svg>
    )
  }

  return (
    <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={base}>
      <path d="M2 4.5a1.5 1.5 0 0 1 1.5-1.5h2.9l1.4 1.5h4.7A1.5 1.5 0 0 1 14 6v5.5a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 2 11.5z" />
    </svg>
  )
}
