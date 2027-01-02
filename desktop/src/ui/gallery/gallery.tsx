// Every component of Packdeck's design system, in the light theme beside the dark one.
// Popups (menus, tooltips, dialogs) open on the page itself, so they follow the theme picked at the top.
import * as React from "react"
import { createRoot } from "react-dom/client"
import "@/scroll-bars"
import {
  BookOpenIcon,
  CircleAlertIcon,
  InfoIcon,
  LayersIcon,
  LibraryIcon,
  ListFilterIcon,
  MoreHorizontalIcon,
  PackageIcon,
  PlusIcon,
  RefreshCwIcon,
  SearchIcon,
  SettingsIcon,
  TriangleAlertIcon,
} from "lucide-react"

import { PackdeckBrand, PackdeckLogo } from "@/components/packdeck-brand"
import { Alert, AlertAction, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { ButtonGroup } from "@/components/ui/button-group"
import { Card, CardAction, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from "@/components/ui/card"
import { Checkbox } from "@/components/ui/checkbox"
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty"
import { Field, FieldContent, FieldDescription, FieldGroup, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { InputGroup, InputGroupAddon, InputGroupInput } from "@/components/ui/input-group"
import { Item, ItemActions, ItemContent, ItemDescription, ItemGroup, ItemMedia, ItemTitle } from "@/components/ui/item"
import { Kbd, KbdGroup } from "@/components/ui/kbd"
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select"
import { Progress } from "@/components/ui/progress"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Separator } from "@/components/ui/separator"
import {
  Sidebar,
  SidebarContent,
  SidebarGroup,
  SidebarGroupContent,
  SidebarGroupLabel,
  SidebarHeader,
  SidebarInset,
  SidebarMenu,
  SidebarMenuBadge,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarMenuName,
  SidebarProvider,
  SidebarRail,
  SidebarTrigger,
} from "@/components/ui/sidebar"
import { Skeleton } from "@/components/ui/skeleton"
import { Spinner } from "@/components/ui/spinner"
import { Switch } from "@/components/ui/switch"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { Textarea } from "@/components/ui/textarea"
import { Toggle } from "@/components/ui/toggle"
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group"
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip"

type Theme = "system" | "light" | "dark"

const profiles = [
  { name: "Strict QA", skills: 12, on: true },
  { name: "Frontend", skills: 8, on: true },
  { name: "Writing", skills: 5, on: false },
]

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  const id = React.useId()
  return (
    <section aria-labelledby={id} className="flex flex-col gap-2.5">
      <h3 id={id} className="text-[10.5px] font-semibold tracking-[.06em] text-muted-foreground uppercase">
        {title}
      </h3>
      {children}
    </section>
  )
}

function Row({ children }: { children: React.ReactNode }) {
  return <div className="flex flex-wrap items-center gap-2">{children}</div>
}

function Quiet({ on }: { on: string }) {
  return (
    <div data-quiet-on={on} className="flex items-center gap-2">
      <Button size="sm" variant="outline">{on}</Button>
      <Input aria-label={`Field on ${on}`} />
    </div>
  )
}

function Showcase() {
  const id = React.useId()
  return (
    <div className="flex flex-col gap-6">
      <Section title="Brand">
        <Row>
          <PackdeckLogo className="size-12" />
          <PackdeckLogo className="size-7" />
          <PackdeckLogo />
          <PackdeckBrand className="ml-2" />
        </Row>
      </Section>

      <Section title="Button">
        <Row>
          <Button>Turn on</Button>
          <Button variant="brand">New profile</Button>
          <Button variant="secondary">Secondary</Button>
          <Button variant="outline">Outline</Button>
          <Button variant="ghost">Ghost</Button>
          <Button variant="destructive">Remove</Button>
          <Button variant="link">Link</Button>
        </Row>
        <Row>
          <Button size="sm">
            <PlusIcon data-icon="inline-start" />
            Add pack
          </Button>
          <Button size="sm" variant="outline" disabled>
            Disabled
          </Button>
          <Tooltip>
            <TooltipTrigger render={<Button size="icon-sm" variant="outline" aria-label="Reload" />}>
              <RefreshCwIcon />
            </TooltipTrigger>
            <TooltipContent>Reload</TooltipContent>
          </Tooltip>
        </Row>
      </Section>

      <Section title="Button group">
        <ButtonGroup>
          <Button variant="outline" size="sm">Copy</Button>
          <Button variant="outline" size="sm">Rename</Button>
          <Button variant="outline" size="sm">Export</Button>
        </ButtonGroup>
      </Section>

      <Section title="Badge">
        <Row>
          <Badge>Default</Badge>
          <Badge variant="secondary">No profiles on</Badge>
          <Badge variant="outline">Outline</Badge>
          <Badge variant="brand">Reload</Badge>
          <Badge variant="success">2 on</Badge>
          <Badge variant="warning">Clash</Badge>
          <Badge variant="destructive">Failed</Badge>
        </Row>
      </Section>

      <Section title="Alert">
        <Alert variant="info">
          <InfoIcon />
          <AlertTitle>Reload Claude Code to use the new skills</AlertTitle>
          <AlertDescription>Packdeck changed its settings.</AlertDescription>
        </Alert>
        <Alert variant="warning">
          <TriangleAlertIcon />
          <AlertTitle>Two profiles turn on review-code</AlertTitle>
          <AlertDescription>Strict QA's copy is used.</AlertDescription>
          <AlertAction>
            <Button size="xs" variant="outline">Show</Button>
          </AlertAction>
        </Alert>
        <Alert variant="destructive">
          <CircleAlertIcon />
          <AlertTitle>The pack could not be fetched</AlertTitle>
          <AlertDescription>git exited with code 128.</AlertDescription>
        </Alert>
        <Alert>
          <BookOpenIcon />
          <AlertTitle>Default alert</AlertTitle>
        </Alert>
      </Section>

      <Section title="Field, input and textarea">
        <FieldGroup>
          <Field>
            <FieldLabel htmlFor={`${id}-link`}>Pack link</FieldLabel>
            <Input id={`${id}-link`} placeholder="https://github.com/owner/pack" />
            <FieldDescription>A GitHub repository with a skills folder.</FieldDescription>
          </Field>
          <Field>
            <FieldLabel htmlFor={`${id}-notes`}>Notes</FieldLabel>
            <Textarea id={`${id}-notes`} placeholder="What this profile is for" />
          </Field>
          <Field orientation="horizontal">
            <Checkbox id={`${id}-check`} defaultChecked />
            <FieldLabel htmlFor={`${id}-check`}>Include deploy-helper</FieldLabel>
          </Field>
          <Field orientation="horizontal">
            <FieldContent>
              <FieldLabel htmlFor={`${id}-switch`}>Strict QA</FieldLabel>
              <FieldDescription>12 skills for Claude Code and Codex.</FieldDescription>
            </FieldContent>
            <Switch id={`${id}-switch`} defaultChecked />
          </Field>
        </FieldGroup>
      </Section>

      <Section title="Input group">
        <InputGroup>
          <InputGroupInput placeholder="Search skills" aria-label="Search skills" />
          <InputGroupAddon>
            <SearchIcon />
          </InputGroupAddon>
          <InputGroupAddon align="inline-end">
            <Kbd>/</Kbd>
          </InputGroupAddon>
        </InputGroup>
      </Section>

      <Section title="Native select">
        <NativeSelect aria-label="Agent" defaultValue="claude">
          <NativeSelectOption value="claude">Claude Code</NativeSelectOption>
          <NativeSelectOption value="codex">Codex</NativeSelectOption>
          <NativeSelectOption value="antigravity">Antigravity</NativeSelectOption>
        </NativeSelect>
      </Section>

      <Section title="Switch">
        <Row>
          <Switch aria-label="On" defaultChecked />
          <Switch aria-label="Off" />
          <Switch aria-label="Allowed, not active" idle defaultChecked />
          <Switch aria-label="On, disabled" defaultChecked disabled />
          <Switch aria-label="Off, disabled" disabled />
          <Switch aria-label="Allowed, not active, disabled" idle defaultChecked disabled />
        </Row>
      </Section>

      <Section title="Quiet controls on each fill">
        {([["bg-muted", ["bg-background"]], ["bg-surface", ["bg-card", "bg-popover"]]] as const).map(([tint, inside]) => (
          <div key={tint} className={`grid gap-2 rounded-xl p-3 ${tint}`}>
            <Quiet on={tint} />
            {inside.map((fill) => <div key={fill} className={`rounded-lg p-3 ${fill}`}><Quiet on={fill} /></div>)}
          </div>
        ))}
      </Section>

      <Section title="Toggle">
        <Row>
          <Toggle aria-label="Only installed" size="sm" defaultPressed>
            <ListFilterIcon />
            Only installed
          </Toggle>
          <Toggle aria-label="Show hidden" variant="outline" size="sm">
            Show hidden
          </Toggle>
        </Row>
      </Section>

      <Section title="Skeleton">
        <div className="flex items-center gap-3" aria-label="Loading">
          <Skeleton className="size-8 rounded-full" />
          <div className="flex flex-col gap-1.5">
            <Skeleton className="h-3 w-40" />
            <Skeleton className="h-3 w-24" />
          </div>
        </div>
      </Section>

      <Section title="Toggle group">
        <ToggleGroup variant="outline" size="sm" defaultValue={["all"]} aria-label="Show">
          <ToggleGroupItem value="all">All</ToggleGroupItem>
          <ToggleGroupItem value="on">On</ToggleGroupItem>
          <ToggleGroupItem value="off">Off</ToggleGroupItem>
        </ToggleGroup>
      </Section>

      <Section title="Tabs">
        <Tabs defaultValue="doc">
          <TabsList>
            <TabsTrigger value="doc">SKILL.md</TabsTrigger>
            <TabsTrigger value="files">Files</TabsTrigger>
          </TabsList>
          <TabsContent value="doc" className="text-muted-foreground">Reviews a change before it merges.</TabsContent>
          <TabsContent value="files" className="text-muted-foreground">SKILL.md, checklist.md</TabsContent>
        </Tabs>
      </Section>

      <Section title="Table">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Profile</TableHead>
              <TableHead>Skills</TableHead>
              <TableHead className="text-right">On</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {profiles.map((profile) => (
              <TableRow key={profile.name}>
                <TableCell className="font-medium">{profile.name}</TableCell>
                <TableCell className="text-muted-foreground">{profile.skills}</TableCell>
                <TableCell className="text-right">
                  <Switch aria-label={`${profile.name} on`} defaultChecked={profile.on} />
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </Section>

      <Section title="Item">
        <ItemGroup>
          <Item variant="outline" size="sm">
            <ItemMedia variant="icon">
              <PackageIcon />
            </ItemMedia>
            <ItemContent>
              <ItemTitle>anthropics/skills</ItemTitle>
              <ItemDescription>14 skills, fetched today</ItemDescription>
            </ItemContent>
            <ItemActions>
              <Badge variant="success">Up to date</Badge>
            </ItemActions>
          </Item>
        </ItemGroup>
      </Section>

      <Section title="Scroll area">
        <ScrollArea className="h-28 rounded-lg border">
          <div className="flex flex-col p-2">
            {["review-code", "write-tests", "deploy-helper", "explain", "commit", "plan", "debug", "docs"].map((skill) => (
              <div key={skill} className="px-1.5 py-1 font-mono text-xs">{skill}</div>
            ))}
          </div>
        </ScrollArea>
      </Section>

      <Section title="Card">
        <Card size="sm">
          <CardHeader>
            <CardTitle>Strict QA</CardTitle>
            <CardDescription>12 skills</CardDescription>
            <CardAction>
              <Badge variant="success">On</Badge>
            </CardAction>
          </CardHeader>
          <CardContent className="text-muted-foreground">Reviews, tests and checks before a merge.</CardContent>
          <CardFooter>
            <Button size="sm" variant="outline">Edit</Button>
          </CardFooter>
        </Card>
      </Section>

      <Section title="Separator">
        <div className="flex h-5 items-center gap-3 text-muted-foreground">
          <span>Claude Code</span>
          <Separator orientation="vertical" />
          <span>Codex</span>
          <Separator orientation="vertical" />
          <span>Antigravity</span>
        </div>
        <Separator />
      </Section>

      <Section title="Empty">
        <Empty className="border">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <LibraryIcon />
            </EmptyMedia>
            <EmptyTitle>No packs yet</EmptyTitle>
            <EmptyDescription>Add a pack from a GitHub link to see its skills here.</EmptyDescription>
          </EmptyHeader>
          <EmptyContent>
            <Button size="sm">Add pack</Button>
          </EmptyContent>
        </Empty>
      </Section>

      <Section title="Progress, spinner and kbd">
        <Progress value={60} aria-label="Fetching" />
        <Row>
          <Spinner />
          <span className="text-muted-foreground">Fetching pack</span>
          <KbdGroup className="ml-auto">
            <Kbd>Ctrl</Kbd>
            <Kbd>B</Kbd>
          </KbdGroup>
        </Row>
      </Section>

      <Section title="Dropdown menu and dialog">
        <Row>
          <DropdownMenu>
            <DropdownMenuTrigger render={<Button size="sm" variant="outline" aria-label="More" />}>
              <MoreHorizontalIcon />
            </DropdownMenuTrigger>
            <DropdownMenuContent>
              <DropdownMenuItem>
                Rename <DropdownMenuShortcut>F2</DropdownMenuShortcut>
              </DropdownMenuItem>
              <DropdownMenuItem>Copy</DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem variant="destructive">Remove</DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
          <Dialog>
            <DialogTrigger render={<Button size="sm" variant="outline" />}>Remove profile</DialogTrigger>
            <DialogContent>
              <DialogHeader>
                <DialogTitle>Remove Strict QA?</DialogTitle>
                <DialogDescription>Its skills stay in the library.</DialogDescription>
              </DialogHeader>
              <DialogFooter>
                <DialogClose render={<Button variant="outline" />}>Cancel</DialogClose>
                <Button variant="destructive">Remove</Button>
              </DialogFooter>
            </DialogContent>
          </Dialog>
        </Row>
      </Section>
    </div>
  )
}

const nav = [
  { title: "Profiles", icon: LayersIcon, count: 3 },
  { title: "Library", icon: LibraryIcon, count: 14 },
  { title: "Settings", icon: SettingsIcon },
]

function Gallery() {
  const [theme, setTheme] = React.useState<Theme>("system")
  React.useEffect(() => {
    if (theme === "system") document.documentElement.removeAttribute("data-theme")
    else document.documentElement.setAttribute("data-theme", theme)
  }, [theme])

  return (
    <TooltipProvider>
      <SidebarProvider className="h-svh">
        <Sidebar>
          <SidebarHeader>
            <PackdeckBrand />
          </SidebarHeader>
          <SidebarContent>
            <SidebarGroup>
              <SidebarGroupLabel>Sections</SidebarGroupLabel>
              <SidebarGroupContent>
                <SidebarMenu>
                  {nav.map((item, index) => (
                    <SidebarMenuItem key={item.title}>
                      <SidebarMenuButton isActive={index === 0} aria-current={index === 0 ? "page" : undefined} tooltip={item.title}>
                        <item.icon />
                        <SidebarMenuName>{item.title}</SidebarMenuName>
                      </SidebarMenuButton>
                      {item.count !== undefined && <SidebarMenuBadge>{item.count}</SidebarMenuBadge>}
                    </SidebarMenuItem>
                  ))}
                </SidebarMenu>
              </SidebarGroupContent>
            </SidebarGroup>
          </SidebarContent>
          <SidebarRail />
        </Sidebar>
        <SidebarInset className="min-w-0">
          <header className="flex items-center gap-2 px-[18px] pt-3.5 pb-2.5">
            <SidebarTrigger />
            <h1 className="truncate text-lg font-semibold tracking-tight">Design system</h1>
            <span className="truncate text-xs text-muted-foreground">Every component, light and dark</span>
            <ToggleGroup
              className="ml-auto"
              variant="outline"
              size="sm"
              value={[theme]}
              onValueChange={(value: string[]) => value[0] && setTheme(value[0] as Theme)}
              aria-label="Theme for popups"
            >
              <ToggleGroupItem value="system">System</ToggleGroupItem>
              <ToggleGroupItem value="light">Light</ToggleGroupItem>
              <ToggleGroupItem value="dark">Dark</ToggleGroupItem>
            </ToggleGroup>
          </header>
          <div className="@container min-h-0 flex-1 overflow-auto px-[18px] pb-[18px]">
            <div className="grid gap-4 @3xl:grid-cols-2">
              {(["light", "dark"] as const).map((column) => (
                <div
                  key={column}
                  data-theme={column}
                  aria-label={`${column} theme`}
                  role="region"
                  className="min-w-0 rounded-xl border bg-background p-4 text-foreground"
                >
                  <Showcase />
                </div>
              ))}
            </div>
          </div>
        </SidebarInset>
      </SidebarProvider>
    </TooltipProvider>
  )
}

createRoot(document.getElementById("root")!).render(<Gallery />)
