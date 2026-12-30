import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { installReviewNotices } from "../src/notices.ts"
import type { RuntimeContext } from "../src/types.ts"

let dir = ""
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "notices-"))
  writeFileSync(join(dir, "small.sh"), "echo x\n")
  writeFileSync(join(dir, "large.sh"), "echo x\n".repeat(10_000))
  writeFileSync(join(dir, "huge.sh"), "echo x\n".repeat(20_000))
})
afterAll(() => rmSync(dir, { recursive: true, force: true }))

const decision = (fields: Record<string, unknown>) => {
  const path = join(dir, "decisions.jsonl")
  const record = { event: "decision", requestID: "per_1", decision: "allow", replyResult: "replied", shadow: false }
  writeFileSync(path, `{partial\n${JSON.stringify({ ...record, reason: "Lists files.", ...fields })}\n`)
  return { notifyApprovals: true, debug: path }
}

async function noticesFor(command: string, options: Record<string, unknown>) {
  const handlers = new Map<string, (event: unknown) => void>()
  const messages: string[] = []
  const context: RuntimeContext = {
    options,
    client: {},
    data: {
      on(type, handler) {
        handlers.set(type, handler)
        return () => handlers.delete(type)
      },
      session: {
        root: (id) => id,
        get: (id) => ({ id }),
        message: {
          list: () => [],
          get: () => ({ type: "assistant", content: [{ type: "tool", id: "call_1", state: { input: { command } } }] }),
          sync: async () => {},
        },
        permission: { list: () => [], sync: async () => {} },
      },
      location: { default: () => ({ directory: dir }) },
    },
    showToast: (input) => messages.push(input.message),
  }
  const dispose = installReviewNotices(context)
  const event = {
    type: "permission.asked",
    data: {
      id: "per_1",
      sessionID: "ses_1",
      action: "shell",
      resources: [command],
      save: [],
      source: { type: "tool", messageID: "msg_1", id: "call_1" },
    },
  }
  handlers.get("permission.asked")?.(event)
  handlers.get("permission.v2.asked")?.(event)
  await new Promise((resolve) => setTimeout(resolve, 50))
  dispose?.()
  return messages
}

describe("review notices before the prompt", () => {
  test("reports gate verdicts from the diagnostics file, once", async () => {
    const path = join(dir, "gate.jsonl")
    writeFileSync(path, "")
    const messages: string[] = []
    const context = {
      options: { reviewBeforePrompt: true, notifyApprovals: true, debug: path },
      client: {},
      data: { on: () => () => {}, session: { get: (id: string) => (id === "ses_1" ? { id } : undefined) } },
      showToast: (input: { message: string }) => messages.push(input.message),
    } as unknown as RuntimeContext
    const dispose = installReviewNotices(context)
    const record = (sessionID: string, fields: Record<string, unknown>) =>
      JSON.stringify({ timestamp: new Date().toISOString(), requestID: `gate_${sessionID}`, sessionID, ...fields })
    writeFileSync(
      path,
      [
        record("ses_1", { event: "decision", decision: "allow", reason: "Lists files.", elapsedMs: 900 }),
        record("ses_other", { event: "decision", decision: "allow", reason: "Not mine.", elapsedMs: 900 }),
      ].join("\n"),
    )
    await new Promise((resolve) => setTimeout(resolve, 600))
    dispose?.()
    expect(messages).toEqual(["Lists files."])
  })

  test("shows only the reason a script was not read in gate mode", async () => {
    const path = join(dir, "gate-truncated.jsonl")
    writeFileSync(path, "")
    const messages: string[] = []
    const context = {
      options: { reviewBeforePrompt: true, scriptInspection: true, debug: path },
      client: {},
      data: { on: () => () => {}, session: { get: (id: string) => (id === "ses_1" ? { id } : undefined) } },
      showToast: (input: { message: string }) => messages.push(input.message),
    } as unknown as RuntimeContext
    const dispose = installReviewNotices(context)
    const record = (fields: Record<string, unknown>) =>
      JSON.stringify({ timestamp: new Date().toISOString(), requestID: "gate_trunc", sessionID: "ses_1", ...fields })
    writeFileSync(
      path,
      [
        record({ event: "request_received", action: "shell", resourceCount: 1 }),
        record({ event: "left_to_human", reason: "A script contains binary data." }),
      ].join("\n"),
    )
    await new Promise((resolve) => setTimeout(resolve, 600))
    dispose?.()
    expect(messages).toEqual(['A script contains binary data. Please see the "Permission required" prompt.'])
  })
})

describe("review notices", () => {
  const on = { scriptInspection: true, maxScriptChars: 100_000 }

  test("says nothing about a quick review", async () => {
    expect(await noticesFor("sh small.sh", on)).toEqual([])
  })

  test("estimates the wait for a large script, once per request", async () => {
    expect(await noticesFor("sh large.sh", on)).toEqual(["Reviewing a large script, about 4 s."])
  })

  test("says when a script is left to the user", async () => {
    expect(await noticesFor("sh huge.sh", on)).toEqual(['A script is too large to review. Please see the "Permission required" prompt.'])
  })

  test("says why any other unread script is left to the user", async () => {
    expect(await noticesFor("cat small.sh | sh", on)).toEqual([
      'The command runs code that could not be read. Please see the "Permission required" prompt.',
    ])
  })

  test("does not ask for an answer to a command the server blocks", async () => {
    expect(await noticesFor("rm -rf / ; sh gone.sh", on)).toEqual([])
  })

  test("reports an automatic approval with its reason", async () => {
    expect(await noticesFor("ls", decision({}))).toEqual(["Lists files."])
  })

  test("reports a blocked review even without notifyApprovals", async () => {
    const { debug } = decision({ decision: "deny", reason: "Destroys data." })
    expect(await noticesFor("rm -rf /", { debug })).toEqual(["Destroys data."])
  })

  test("says why the server left a request to the user", async () => {
    const path = join(dir, "no-command.jsonl")
    writeFileSync(path, JSON.stringify({ event: "left_to_human", requestID: "per_1", reason: "No command." }))
    expect(await noticesFor("ls", { debug: path })).toEqual(["No command."])
  })

  test("reports only verdicts the reviewer actually sent", async () => {
    expect(await noticesFor("ls", decision({ replyResult: "not_found" }))).toEqual([])
    expect(await noticesFor("ls", decision({ shadow: true }))).toEqual([])
    expect(await noticesFor("ls", decision({ requestID: "per_other" }))).toEqual([])
  })

  test("stops waiting when a request is cancelled", async () => {
    const path = join(dir, "cancelled.jsonl")
    writeFileSync(
      path,
      [
        JSON.stringify({ event: "request_cancelled", requestID: "per_1" }),
        JSON.stringify({ event: "decision", requestID: "per_1", decision: "allow", replyResult: "replied", shadow: false, reason: "Late." }),
      ].join("\n"),
    )
    expect(await noticesFor("ls", { notifyApprovals: true, debug: path })).toEqual([])
  })

  test("reports only reviews that reach the threshold", async () => {
    const options = { ...decision({ elapsedMs: 2_999 }), notifyThreshold: 3 }
    expect(await noticesFor("ls", options)).toEqual([])
    expect(await noticesFor("ls", { ...decision({ elapsedMs: 3_000 }), notifyThreshold: 3 })).toEqual(["Lists files."])
  })

  test("says nothing about approvals unless asked to", async () => {
    const { debug } = decision({})
    expect(await noticesFor("ls", { debug, scriptInspection: true })).toEqual([])
  })

  test("stays quiet without script inspection", async () => {
    expect(await noticesFor("sh huge.sh", {})).toEqual([])
  })
})
