import { readFile } from "node:fs/promises"
import { parseConfig, type Config } from "./config.ts"
import { collectReviewInput, normalizeAskedEvent } from "./context.ts"
import { applyDeterministicPolicy } from "./policy.ts"
import { MAX_SCRIPT_FILES, inspectScripts, unreadReason } from "./scripts.ts"
import type { DiagnosticRecord } from "./diagnostics.ts"
import { GATE_ID_PREFIX } from "./gate.ts"
import type { RuntimeContext } from "./types.ts"

// Rough fit to reviews by a local 35B model. Model speed and server load vary, so this only sets expectations.
const BASE_SECONDS = 1.5
const SECONDS_PER_CHARACTER = 3.6e-5
const NOTICE_AFTER_SECONDS = 3
const MAX_REMEMBERED = 64
const POLL_MILLISECONDS = 250

type ToastInput = Parameters<NonNullable<RuntimeContext["showToast"]>>[0]

const SEE_PROMPT = 'Please see the "Permission required" prompt.'

function estimatedSeconds(characters: number): number {
  return BASE_SECONDS + characters * SECONDS_PER_CHARACTER
}

/**
 * With `reviewBeforePrompt` no prompt is published while a review runs, so this
 * client learns everything by following the diagnostics file.
 */
function followGate(context: RuntimeContext, path: string, config: Config): () => void {
  const since = new Date().toISOString()
  const shown = new Set<string>()
  const toast = (title: string, message: string, variant: string, seconds: number) =>
    context.showToast?.({ title, message, variant: variant as "info", duration: seconds * 1000 })

  const show = (record: DiagnosticRecord) => {
    if (record.event === "request_received") {
      const seconds = estimatedSeconds(record.scriptChars ?? 0)
      if (seconds > NOTICE_AFTER_SECONDS) {
        toast("Auto Permissions: reviewing", `Reviewing a large script, about ${Math.round(seconds)} s.`, "info", Math.round(seconds))
      }
    } else if (record.event === "left_to_human") {
      toast("Auto Permissions: needs your answer", `${record.reason ?? "A script was not read."} ${SEE_PROMPT}`, "warning", 10)
    } else if (record.event === "failure") {
      toast("Auto Permissions: needs your answer", `The review failed. ${SEE_PROMPT}`, "warning", 10)
    } else if (record.event === "decision" && !record.shadow) {
      if (record.decision === "deny") {
        toast("Auto Permissions: blocked", record.reason ?? "", "warning", config.notifyDuration)
      } else if (config.notifyApprovals && (record.elapsedMs ?? 0) >= config.notifyThreshold * 1_000) {
        toast("Auto Permissions: approved", record.reason ?? "", "info", config.notifyDuration)
      }
    }
  }

  const poll = async () => {
    const text = await readFile(path, "utf8").catch(() => "")
    for (const line of text.split("\n")) {
      let record: DiagnosticRecord
      try {
        record = JSON.parse(line)
      } catch {
        continue
      }
      if (!record.requestID?.startsWith(GATE_ID_PREFIX) || record.timestamp < since) continue
      // The file is shared by every OpenCode process; report only this client's sessions.
      if (!record.sessionID || !context.data.session.get(record.sessionID)) continue
      const key = `${record.requestID} ${record.event}`
      if (shown.has(key)) continue
      if (shown.size >= MAX_REMEMBERED * 4) shown.delete(shown.values().next().value!)
      shown.add(key)
      show(record)
    }
  }

  let busy = false
  const timer = setInterval(() => {
    if (busy) return
    busy = true
    void poll()
      .catch(() => undefined)
      .finally(() => {
        busy = false
      })
  }, POLL_MILLISECONDS)
  timer.unref?.()
  return () => clearInterval(timer)
}
/**
 * Waits for the server's verdict on a request in its diagnostics file, which is
 * the only way it reaches this client. Returns the toast to display for a
 * blocked review, a qualifying approval, or a request left to the user with a
 * reason, or `undefined` once the request ends
 * without a notice.
 */
async function verdictToast(
  path: string,
  requestID: string,
  config: Config,
  waitUntil: number,
  stopped: () => boolean,
): Promise<ToastInput | undefined> {
  const minimumMs = config.notifyThreshold * 1_000
  const duration = config.notifyDuration * 1_000
  while (!stopped()) {
    const text = await readFile(path, "utf8").catch(() => "")
    for (const line of text.split("\n")) {
      if (!line.includes(requestID)) continue
      let record: DiagnosticRecord
      try {
        record = JSON.parse(line)
      } catch {
        continue
      }
      if (record.requestID !== requestID) continue
      // A script that was not read has no reason here: this client finds that out itself.
      if (record.event === "left_to_human" && record.reason) {
        return { title: "Auto Permissions: needs your answer", message: record.reason, variant: "warning", duration }
      }
      if (record.event === "failure" || record.event === "left_to_human" || record.event === "request_cancelled") {
        return undefined
      }
      if (record.event !== "decision") continue
      if (record.shadow || record.replyResult !== "replied") return undefined
      if (record.decision === "deny") {
        return { title: "Auto Permissions: blocked", message: record.reason ?? "", variant: "warning", duration }
      }
      const approved = record.decision === "allow" || record.decision === "allow_session"
      if (approved && config.notifyApprovals && (record.elapsedMs ?? 0) >= minimumMs) {
        return { title: "Auto Permissions: approved", message: record.reason ?? "", variant: "info", duration }
      }
      return undefined
    }
    if (Date.now() >= waitUntil) return undefined
    await new Promise((resolve) => setTimeout(resolve, POLL_MILLISECONDS))
  }
  return undefined
}

/**
 * Tells the user about approvals, denials, and slow or skipped reviews when the
 * reviewer runs in the server, which cannot show notices itself. Never replies
 * to a request.
 */
export function installReviewNotices(context: RuntimeContext): (() => void) | undefined {
  const config = parseConfig(context.options)
  if (config.reviewBeforePrompt) {
    return config.diagnosticsPath ? followGate(context, config.diagnosticsPath, config) : undefined
  }
  // Verdicts are read back from the diagnostics file, so they need `debug`.
  const verdictsPath = config.diagnosticsPath
  if (!config.scriptInspection && !verdictsPath) return undefined
  const seen = new Set<string>()
  let stopped = false

  const reportVerdict = async (path: string, requestID: string) => {
    // A primary and a fallback model can each use the full timeout.
    const waitUntil = Date.now() + config.timeoutMs * 2
    const toast = await verdictToast(path, requestID, config, waitUntil, () => stopped)
    if (!toast || stopped) return
    context.showToast?.(toast)
  }

  const announce = async (event: unknown) => {
    const request = normalizeAskedEvent(event)
    if (!request || seen.has(request.id)) return
    if (seen.size >= MAX_REMEMBERED) seen.delete(seen.values().next().value!)
    seen.add(request.id)
    if (verdictsPath) void reportVerdict(verdictsPath, request.id).catch(() => undefined)
    if (!config.scriptInspection) return

    const input = await collectReviewInput(context, request, config.userMessageCount)
    const scripts = await inspectScripts(input.request.toolInput, input.context.directory, {
      maxChars: config.maxScriptChars,
      maxFiles: MAX_SCRIPT_FILES,
    })
    const unread = unreadReason(scripts)
    if (unread) {
      // The server blocks these without asking the user.
      if (applyDeterministicPolicy(input)?.kind === "deny") return
      context.showToast?.({
        title: "Auto Permissions: needs your answer",
        message: `${unread} ${SEE_PROMPT}`,
        variant: "warning",
        duration: 10_000,
      })
      return
    }
    const characters = scripts.reduce((total, script) => total + (script.content?.length ?? 0), 0)
    const seconds = BASE_SECONDS + characters * SECONDS_PER_CHARACTER
    if (seconds <= NOTICE_AFTER_SECONDS) return
    context.showToast?.({
      title: "Auto Permissions: reviewing",
      message: `Reviewing a large script, about ${Math.round(seconds)} s.`,
      variant: "info",
      duration: Math.round(seconds * 1000),
    })
  }

  // A notice is a courtesy: failing to show one must not disturb the session.
  const listen = (type: string) => context.data.on(type, (event) => void announce(event).catch(() => undefined))
  const off = [listen("permission.asked"), listen("permission.v2.asked")]
  return () => {
    stopped = true
    off.forEach((stop) => stop())
  }
}
