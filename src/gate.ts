import type { Config } from "./config.ts"
import { collectReviewInput, normalizeAskedEvent } from "./context.ts"
import { writeDiagnostic } from "./diagnostics.ts"
import { applyDeterministicPolicy } from "./policy.ts"
import { modelDecision, writeDecision, writeFailure } from "./reviewer.ts"
import { MAX_SCRIPT_FILES, inspectScripts, unreadReason } from "./scripts.ts"
import type { PermissionRequest, ReviewerClient, RuntimeContext } from "./types.ts"

/** Marks diagnostics written by the gate, which is how the TUI finds them. */
export const GATE_ID_PREFIX = "gate_"
const MAX_REMEMBERED = 64

export interface Evaluation {
  readonly sessionID: string
  readonly action: string
  readonly resources: ReadonlyArray<string>
  readonly source?: unknown
  effect: "allow" | "deny" | "ask"
  message?: string
}

type Verdict = { effect: Evaluation["effect"]; message?: string }

/**
 * Reviews a request inside OpenCode's permission hook, before any prompt is
 * published: approved and blocked requests never prompt. Everything the
 * reviewer cannot settle stays `ask`, so the user decides.
 */
export function createGate(context: RuntimeContext, client: ReviewerClient, config: Config) {
  const controller = new AbortController()
  // OpenCode can evaluate one tool call several times.
  const verdicts = new Map<string, Promise<Verdict>>()

  const review = async (event: Evaluation): Promise<Verdict> => {
    const startedAt = performance.now()
    const normalized = normalizeAskedEvent({
      type: "permission.asked",
      data: {
        id: GATE_ID_PREFIX + crypto.randomUUID(),
        sessionID: event.sessionID,
        action: event.action,
        resources: [...event.resources],
        source: event.source,
      },
    })
    if (!normalized) return { effect: "ask" }
    const request: PermissionRequest = normalized
    const record = () => ({
      timestamp: new Date().toISOString(),
      requestID: request.id,
      sessionID: request.sessionID,
    })

    try {
      const input = await collectReviewInput(context, request, config.userMessageCount)
      const shell = request.action === "shell" || request.action === "bash"
      if (config.scriptInspection) {
        // Without the command there is no telling which scripts it runs.
        if (shell && input.request.toolInput === undefined) {
          throw new Error("The command was not available for script inspection")
        }
        const scripts = await inspectScripts(input.request.toolInput, input.context.directory, {
          maxChars: config.maxScriptChars,
          maxFiles: MAX_SCRIPT_FILES,
        })
        if (scripts.length > 0) input.request.scripts = scripts
      }
      const policy = applyDeterministicPolicy(input)
      const unread = policy?.kind === "deny" ? undefined : unreadReason(input.request.scripts)
      // Sets the pop-up's estimate, so only a script the model will read counts.
      const scriptChars = unread || policy
        ? undefined
        : input.request.scripts?.reduce((sum, item) => sum + (item.content?.length ?? 0), 0)
      writeDiagnostic(config.diagnosticsPath, {
        ...record(),
        event: "request_received",
        action: request.action,
        resourceCount: request.resources.length,
        ...(scriptChars ? { scriptChars } : {}),
      })
      if (unread) {
        writeDiagnostic(config.diagnosticsPath, { ...record(), event: "left_to_human", reason: unread })
        return { effect: "ask", message: `Auto Permissions: ${unread}` }
      }

      const decision = policy ?? (await modelDecision(context, client, config, input, controller.signal))
      const source = policy ? "policy" : "model"
      if (config.shadow) {
        writeDecision(config, request, startedAt, decision, source)
        return { effect: "ask" }
      }
      const allowed = decision.kind === "allow" || decision.kind === "allow_session"
      writeDecision(config, request, startedAt, decision, source, "replied", allowed ? "once" : undefined)
      if (allowed) return { effect: "allow" }
      return { effect: "deny", message: `Auto Permissions blocked this action: ${decision.reason}` }
    } catch (error) {
      // A thrown hook would fail the tool without a prompt, so ask the user instead.
      writeFailure(config, request, startedAt, error)
      return { effect: "ask", message: "Auto Permissions could not complete its review." }
    }
  }

  return {
    async evaluate(event: Evaluation): Promise<void> {
      if (event.effect !== "ask") return
      const source = event.source as { messageID?: string; callID?: string; id?: string } | undefined
      const callID = source?.callID ?? source?.id
      const key = callID
        ? JSON.stringify([event.sessionID, source?.messageID, callID, event.action, event.resources])
        : undefined
      let pending = key ? verdicts.get(key) : undefined
      if (!pending) {
        pending = review(event)
        if (key) {
          if (verdicts.size >= MAX_REMEMBERED) verdicts.delete(verdicts.keys().next().value!)
          verdicts.set(key, pending)
        }
      }
      const verdict = await pending
      event.effect = verdict.effect
      if (verdict.message) event.message = verdict.message
    },
    dispose() {
      controller.abort("plugin disposed")
      verdicts.clear()
    },
  }
}
