"use client"

import * as React from "react"
import { Activity, ChevronDown, Check, X, Loader2 } from "lucide-react"

import { cn } from "@/lib/utils"
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible"
import { Badge } from "@/components/ui/badge"

type TraceStatus = "queued" | "running" | "complete" | "error"

interface TraceProps extends React.ComponentProps<typeof Collapsible> {
  defaultOpen?: boolean
}

/**
 * Trace panel showing what the AI is actively doing.
 * Each entry represents one step in the AI request/response lifecycle.
 */
function Trace({
  className,
  defaultOpen = false,
  ...props
}: TraceProps) {
  return (
    <Collapsible
      data-slot="trace"
      defaultOpen={defaultOpen}
      className={cn("w-full rounded-2xl border border-border/70 bg-card/60", className)}
      {...props}
    />
  )
}

function TraceTrigger({
  className,
  children,
  ...props
}: React.ComponentProps<typeof CollapsibleTrigger>) {
  return (
    <CollapsibleTrigger
      data-slot="trace-trigger"
      className={cn(
        "group/trace flex w-full items-center gap-2 px-3 py-2 text-left rounded-xl border border-border/60 bg-muted/50",
        className
      )}
      {...props}
    >
      <Activity className="size-3.5 shrink-0 text-muted-foreground group-data-[state=open]/trace:text-primary" />
      {children}
      <ChevronDown className="ml-auto size-3.5 text-muted-foreground transition-transform group-data-[state=open]/trace:rotate-180" />
    </CollapsibleTrigger>
  )
}

function TraceContent({ className, ...props }: React.ComponentProps<typeof CollapsibleContent>) {
  return (
    <CollapsibleContent
      data-slot="trace-content"
      className={cn("flex flex-col gap-1.5 border-t border-border/60 px-3 py-2", className)}
      {...props}
    />
  )
}

const statusConfig: Record<TraceStatus, { label: string; variant: "default" | "secondary" | "destructive" | "outline"; icon: React.ElementType }> = {
  queued: { label: "Queued", variant: "outline", icon: Loader2 },
  running: { label: "Running", variant: "default", icon: Loader2 },
  complete: { label: "Done", variant: "secondary", icon: Check },
  error: { label: "Error", variant: "destructive", icon: X },
}

interface TraceEntryProps {
  id: string
  name: string
  status: TraceStatus
  input?: string | React.ReactNode
  output?: string | React.ReactNode
  duration?: number
  children?: React.ReactNode
}

function TraceEntry({
  id,
  name,
  status,
  input,
  output,
  duration,
  children,
}: TraceEntryProps) {
  const config = statusConfig[status]
  const Icon = config.icon

  return (
    <div
      data-slot="trace-entry"
      data-status={status}
      className={cn(
        "flex items-start gap-2.5 px-3 py-2 rounded-xl border bg-background",
        status === "running" ? "border-primary/50 bg-primary/5" : "border-border/60",
      )}
    >
      <div className="flex flex-col items-center justify-center gap-1">
        <Icon className={cn("size-3.5 shrink-0", status === "running" && "animate-spin")} />
        {status === "running" ? (
          <div className="h-[6px] w-[6px] rounded-full bg-primary animate-pulse" />
        ) : null}
      </div>
      <div className="flex flex-col min-w-0 flex-1 gap-0.5">
        <div className="flex items-center gap-2">
          <span className="text-[0.66rem] font-medium text-foreground">{name}</span>
          <Badge variant={config.variant} className="text-[0.5rem] px-1.5 uppercase tracking-[0.1em]">
            {config.label}
          </Badge>
          {duration !== undefined ? (
            <span className="text-[0.54rem] text-muted-foreground">{duration.toFixed(1)}s</span>
          ) : null}
        </div>
        {input ? (
          <div className="text-[0.6rem] text-muted-foreground/80">
            <span className="mr-1 text-[0.52rem] uppercase tracking-[0.12em] text-muted-foreground/50">input</span>
            {typeof input === "string" ? (
              <span className="font-mono text-[0.62rem]">{input}</span>
            ) : (
              input
            )}
          </div>
        ) : null}
        {output ? (
          <div className="text-[0.6rem] text-card-foreground">
            <span className="mr-1 text-[0.52rem] uppercase tracking-[0.12em] text-muted-foreground/50">output</span>
            {typeof output === "string" ? (
              <span className="font-mono text-[0.62rem]">{output}</span>
            ) : (
              output
            )}
          </div>
        ) : null}
      </div>
      {children ? (
        <div className="shrink-0">{children}</div>
      ) : null}
    </div>
  )
}

export { Trace, TraceTrigger, TraceContent, TraceEntry }
export type { TraceStatus, TraceEntryProps }
