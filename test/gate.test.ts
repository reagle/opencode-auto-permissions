import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { parseConfig } from "../src/config.ts"
import { createGate, type Evaluation } from "../src/gate.ts"
import type { ReviewerClient, RuntimeContext } from "../src/types.ts"

let dir = ""
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "gate-"))
  writeFileSync(join(dir, "huge.sh"), "echo x\n".repeat(20_000))
})
afterAll(() => rmSync(dir, { recursive: true, force: true }))

function setup(options: Record<string, unknown> = {}, command: string | undefined = "python3 script.py") {
  let reviews = 0
  const context: RuntimeContext = {
    options,
    client: {},
    data: {
      on: () => () => {},
      session: {
        root: (id) => id,
        get: (id) => ({ id }),
        message: {
          list: () => [{ id: "msg_0", type: "assistant", model: { providerID: "p", id: "m" }, content: [] }] as never,
          get: () =>
            ({ type: "assistant", content: [{ type: "tool", id: "call_1", state: { input: { command } } }] }) as never,
          sync: async () => {},
        },
        permission: { list: () => [], sync: async () => {} },
      },
      location: { default: () => ({ directory: dir }) },
    },
  }
  const client: ReviewerClient = {
    generate: async () => {
      reviews++
      return { decision: "allow", reasonCode: "tests", reason: "Runs the tests." }
    },
    reply: async () => "replied",
  }
  const gate = createGate(context, client, parseConfig(options))
  const run = async (effect: Evaluation["effect"] = "ask") => {
    const event: Evaluation = {
      sessionID: "ses_1",
      action: "shell",
      resources: [command ?? "x"],
      source: { type: "tool", messageID: "msg_1", callID: "call_1" },
      effect,
    }
    await gate.evaluate(event)
    return event
  }
  return { client, run, reviews: () => reviews }
}

describe("permission gate", () => {
  test("allows an approved request without a prompt", async () => {
    expect((await setup().run()).effect).toBe("allow")
  })

  test("blocks a denied request and passes the reason to the agent", async () => {
    const app = setup()
    app.client.generate = async () => ({ decision: "deny", reasonCode: "destructive", reason: "Destroys data." })
    const event = await app.run()
    expect(event.effect).toBe("deny")
    expect(event.message).toBe("Auto Permissions blocked this action: Destroys data.")
  })

  test("reviews only requests that would prompt", async () => {
    const app = setup()
    expect((await app.run("allow")).effect).toBe("allow")
    expect((await app.run("deny")).effect).toBe("deny")
    expect(app.reviews()).toBe(0)
  })

  test("reviews one tool call once", async () => {
    const app = setup()
    await Promise.all([app.run(), app.run()])
    await app.run()
    expect(app.reviews()).toBe(1)
  })

  test("leaves a failed review to the user instead of throwing", async () => {
    const app = setup()
    app.client.generate = async () => {
      throw new Error("offline")
    }
    expect((await app.run()).effect).toBe("ask")
  })

  test("leaves a script that is too large to the user without advertising a review wait", async () => {
    const diag = join(dir, "truncated.jsonl")
    const app = setup({ scriptInspection: true, maxScriptChars: 100_000, debug: diag }, "sh huge.sh")
    const event = await app.run()
    expect(event.effect).toBe("ask")
    expect(event.message).toContain("too large")
    expect(app.reviews()).toBe(0)
    await new Promise((resolve) => setTimeout(resolve, 30))
    const records = readFileSync(diag, "utf8").trim().split("\n").map((line) => JSON.parse(line))
    const received = records.find((item) => item.event === "request_received")
    expect(received?.scriptChars).toBeUndefined()
    expect(records.find((item) => item.event === "left_to_human")?.reason).toBe("A script is too large to review.")
  })

  test.each(["sh token.sh", "cat huge.sh | sh", "cp a.sh b.sh && sh b.sh", "sh gone.sh"])(
    "asks the user without a review when the script in %p was not read",
    async (command) => {
      const app = setup({ scriptInspection: true }, command)
      expect((await app.run()).effect).toBe("ask")
      expect(app.reviews()).toBe(0)
    },
  )

  test("blocks a catastrophic command even when its script was not read", async () => {
    expect((await setup({ scriptInspection: true }, "rm -rf / ; sh gone.sh").run()).effect).toBe("deny")
  })

  test("records shadow and deny diagnostics accurately", async () => {
    const shadowDiag = join(dir, "shadow.jsonl")
    expect((await setup({ shadow: true, debug: shadowDiag }).run()).effect).toBe("ask")
    const denyDiag = join(dir, "deny.jsonl")
    const denyApp = setup({ debug: denyDiag })
    denyApp.client.generate = async () => ({ decision: "deny", reasonCode: "destructive", reason: "Destroys data." })
    expect((await denyApp.run()).effect).toBe("deny")
    await new Promise((resolve) => setTimeout(resolve, 30))
    const shadowRecord = readFileSync(shadowDiag, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line))
      .find((item) => item.event === "decision")
    expect(shadowRecord).toMatchObject({ shadow: true, decision: "allow" })
    expect(shadowRecord?.replyResult).toBeUndefined()
    expect(shadowRecord?.approvalScope).toBeUndefined()
    const denyRecord = readFileSync(denyDiag, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line))
      .find((item) => item.event === "decision")
    expect(denyRecord).toMatchObject({ shadow: false, decision: "deny", replyResult: "replied" })
    expect(denyRecord?.approvalScope).toBeUndefined()
  })
})
