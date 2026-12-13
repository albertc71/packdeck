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
  recentRoutes: readonly string[]
  sending: boolean
  disabled?: boolean
  onSend: (route: SendRoute) => void
  onCopy: () => void
  // Approved route plugins, each of which names a destination before anything is sent.
  codeRoutes?: readonly string[]
  onChoose?: (route: string) => void
}

export function SendControls({ message, routes, routesError, recentRoutes, sending, disabled, onSend, onCopy, codeRoutes = [], onChoose }: Props) {
  const offered = sendRoutes(message, routes, recentRoutes)
  const choose = recentRoutes[0] === "antigravity"
  const menu = sendMenu(message, routes, recentRoutes)
  return (
    <>
      {message.ask && message.sendable?.length && routes === null && !routesError ? <span role="status" className="text-xs text-muted-foreground">Checking Send routes…</span> : null}
      {offered.length > 0 && !sending ? (
        <ButtonGroup aria-label="Send">
          {!choose ? <Button size="sm" data-focus-key="send" disabled={disabled} onClick={() => onSend(offered[0])}><SendIcon data-icon="inline-start" />{`Send to ${offered[0].label}`}</Button> : null}
          <DropdownMenu>
            <DropdownMenuTrigger render={<Button size="sm" aria-label={choose ? "Choose a Send route" : "Other ways to send"} className="px-1.5" disabled={disabled} />}>{choose ? "Choose a Send route" : <ChevronDownIcon />}</DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-64">
              {menu.map((route) => (
                <DropdownMenuItem key={route.agent} disabled={route.status !== "ready" || disabled} onClick={() => onSend(route)} className="flex-col items-start gap-0">
                  <span>{`Send to ${route.label}`}</span>
                  <span className="text-xs text-muted-foreground">{menuState(route)}</span>
                </DropdownMenuItem>
              ))}
              {codeRoutes.length ? <DropdownMenuSeparator /> : null}
              {codeRoutes.map((route) => <DropdownMenuItem key={route} disabled={disabled} onClick={() => onChoose?.(route)}>{`Choose with ${route}`}</DropdownMenuItem>)}
              <DropdownMenuSeparator />
              <DropdownMenuItem onClick={onCopy}><CopyIcon />Copy prompt instead</DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </ButtonGroup>
      ) : null}
      <Button variant={offered.length ? "outline" : "default"} size="sm" data-focus-key="copy-prompt" disabled={sending || disabled} onClick={onCopy}><CopyIcon data-icon="inline-start" />Copy prompt</Button>
    </>
  )
}
