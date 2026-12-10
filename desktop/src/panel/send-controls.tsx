import { ChevronDownIcon, CopyIcon, SendIcon } from "@/components/icons"
import { Button } from "@/components/ui/button"
import { ButtonGroup } from "@/components/ui/button-group"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"

import { menuState } from "./send-progress"
import { sendMenu, sendRoutes, type SendRoute } from "./send-rule"

type Props = {
  message: Parameters<typeof sendRoutes>[0]
  routes: Parameters<typeof sendRoutes>[1]
  routesError: string
  recentRoutes: readonly string[] | null
  sending: boolean
  disabled?: boolean
  onSend: (route: SendRoute) => void
  onCopy: () => void
}

export function SendControls({ message, routes, routesError, recentRoutes, sending, disabled, onSend, onCopy }: Props) {
  const offered = sendRoutes(message, routes, recentRoutes ?? [])
  const menu = sendMenu(message, routes, recentRoutes ?? [])
  const waitingForPreference = recentRoutes === null && offered.length > 1
  return (
    <>
      {message.ask && message.sendable?.length && routes === null && !routesError ? <span role="status" className="text-xs text-muted-foreground">Checking Send routes…</span> : null}
      {waitingForPreference && !sending ? <span role="status" className="text-xs text-muted-foreground">Reading the last used routes…</span> : null}
      {offered.length > 0 && !waitingForPreference && !sending ? (
        <ButtonGroup aria-label="Send">
          <Button size="sm" data-focus-key="send" disabled={disabled} onClick={() => onSend(offered[0])}><SendIcon data-icon="inline-start" />{`Send to ${offered[0].label}`}</Button>
          <DropdownMenu>
            <DropdownMenuTrigger render={<Button size="sm" aria-label="Other ways to send" className="px-1.5" disabled={disabled} />}><ChevronDownIcon /></DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-64">
              {menu.map((route) => (
                <DropdownMenuItem key={route.agent} disabled={route.status !== "ready" || disabled} onClick={() => onSend(route)} className="flex-col items-start gap-0">
                  <span>{`Send to ${route.label}`}</span>
                  <span className="text-xs text-muted-foreground">{menuState(route)}</span>
                </DropdownMenuItem>
              ))}
              <DropdownMenuSeparator />
              <DropdownMenuItem onClick={onCopy}><CopyIcon />Copy prompt instead</DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </ButtonGroup>
      ) : null}
      <Button variant={offered.length && !waitingForPreference ? "outline" : "default"} size="sm" data-focus-key="copy-prompt" disabled={sending || disabled} onClick={onCopy}><CopyIcon data-icon="inline-start" />Copy prompt</Button>
    </>
  )
}
