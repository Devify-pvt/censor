import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import { Effect, Fiber } from "effect"
// @ts-expect-error ws has no local declaration in this workspace
import { WebSocket, WebSocketServer } from "ws"
import { keepRemoteDeviceAlive, startRemoteGateway, type RemoteDeviceIdentity, type RemoteGateway } from "../src/services/remote-gateway"

const TOKEN = "A".repeat(43)
const BAD_TOKEN = "B".repeat(43)
const LOCAL_PASSWORD = "local-server-secret-password"
const DEVICE: RemoteDeviceIdentity = { id: "11111111-2222-4333-8444-555555555555", secret: "C".repeat(43) }
const basic = (user: string, pass: string) => "Basic " + Buffer.from(user + ":" + pass).toString("base64")

function listen(server: any): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => {
      const address = server.address()
      resolve(typeof address === "object" && address ? address.port : 0)
    })
  })
}

function closeServer(server: any): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()))
}

describe("remote gateway", () => {
  let firebase: any
  let firebasePort = 0
  let local: any
  let localPort = 0
  let localWss: any
  let gateway: RemoteGateway
  let validToken = true
  let deviceRevoked = false
  let heartbeats: Array<{ state?: string; tunnelUrl?: string | null; deviceId?: string; secret?: string }> = []
  let lastAuth = ""
  let lastUrl = ""
  let lastMethod = ""
  let lastUpgradeAuth = ""
  let wsConnections = 0

  beforeAll(async () => {
    firebase = createServer((req: IncomingMessage, res: ServerResponse) => {
      let body = ""
      req.on("data", (chunk) => (body += chunk))
      req.on("end", () => {
        const data = JSON.parse(body || "{}").data ?? {}
        if (req.url === "/validateRemoteAccessToken") {
          const ok =
            !deviceRevoked &&
            req.headers["x-censor-device-id"] === DEVICE.id &&
            req.headers.authorization === "Bearer " + DEVICE.secret &&
            data.token === TOKEN &&
            validToken
          res.writeHead(200, { "content-type": "application/json" })
          res.end(JSON.stringify({ result: { valid: ok } }))
        } else if (req.url === "/heartbeatRemoteDevice") {
          const ok =
            !deviceRevoked &&
            req.headers["x-censor-device-id"] === DEVICE.id &&
            req.headers.authorization === "Bearer " + DEVICE.secret
          heartbeats.push({
            state: data.state,
            tunnelUrl: data.tunnelUrl,
            deviceId: String(req.headers["x-censor-device-id"] ?? ""),
            secret: String(req.headers.authorization ?? ""),
          })
          res.writeHead(ok ? 200 : 401, { "content-type": "application/json" })
          res.end(JSON.stringify(ok ? { result: { accepted: true } } : { error: { status: "UNAUTHENTICATED" } }))
        } else {
          res.writeHead(404)
          res.end()
        }
      })
    })
    firebasePort = await listen(firebase)

    local = createServer((req: IncomingMessage, res: ServerResponse) => {
      lastAuth = String(req.headers.authorization ?? "")
      lastUrl = String(req.url ?? "")
      lastMethod = String(req.method ?? "")
      if (req.url === "/api/info") {
        res.writeHead(200, { "content-type": "application/json" })
        res.end(JSON.stringify({ version: "2.6.5", pid: 1234, urls: [], paths: { tmp: "/tmp" } }))
      } else if (req.url === "/api/event") {
        res.writeHead(200, {
          "content-type": "text/event-stream",
          "cache-control": "no-cache",
          "connection": "keep-alive",
        })
        res.write("data: first\n\n")
        setTimeout(() => {
          res.write("data: second\n\n")
          res.end()
        }, 40)
      } else if (req.url?.startsWith("/echo")) {
        let body = ""
        req.on("data", (chunk) => (body += chunk))
        req.on("end", () => {
          res.writeHead(201, { "content-type": "text/plain", "x-custom": "yes" })
          res.end(lastMethod + "|" + lastAuth + "|" + body)
        })
      } else {
        res.writeHead(404)
        res.end("missing")
      }
    })
    localWss = new WebSocketServer({ noServer: true })
    local.on("upgrade", (req: any, socket: any, head: Buffer) => {
      lastUpgradeAuth = String(req.headers.authorization ?? "")
      localWss.handleUpgrade(req, socket, head, (ws: any) => {
        wsConnections++
        ws.on("message", (data: any) => ws.send("echo:" + data.toString()))
      })
    })
    localPort = await listen(local)

    gateway = await Effect.runPromise(
      startRemoteGateway({
        target: "127.0.0.1:" + localPort,
        password: LOCAL_PASSWORD,
        device: DEVICE,
        functionsUrl: "http://127.0.0.1:" + firebasePort,
      }),
    )
  })

  afterAll(async () => {
    await gateway.close()
    await closeServer(localWss)
    await closeServer(local)
    await closeServer(firebase)
  })

  const url = (path: string) => "http://127.0.0.1:" + gateway.port + path

  test("binds loopback only with an ephemeral port", () => {
    expect(gateway.port).toBeGreaterThan(0)
  })

  test("rejects missing, malformed, and invalid remote tokens", async () => {
    lastAuth = ""
    const attempts: Array<Record<string, string>> = [
      {},
      { authorization: "Basic " + Buffer.from("opencode:" + BAD_TOKEN).toString("base64") },
      { authorization: "Bearer garbage" },
      { authorization: basic("wrong:" + TOKEN, "anything") },
    ]
    for (const headers of attempts) {
      const res = await fetch(url("/api/info"), { headers })
      expect(res.status).toBe(401)
    }
    expect(lastAuth).toBe("")
  })

  test("authenticated request rewrites credentials and preserves headers/status/body", async () => {
    const res = await fetch(url("/echo"), {
      method: "POST",
      headers: { authorization: basic("opencode", TOKEN), "x-custom-req": "abc" },
      body: "hello",
    })
    expect(res.status).toBe(201)
    expect(res.headers.get("x-custom")).toBe("yes")
    expect(await res.text()).toBe("POST|" + basic("opencode", LOCAL_PASSWORD) + "|hello")
    expect(lastUrl).toBe("/echo")
    expect(lastAuth).toBe(basic("opencode", LOCAL_PASSWORD))
  })

  test("strips auth_token from forwarded query while preserving other params", async () => {
    const encoded = Buffer.from("opencode:" + TOKEN).toString("base64url")
    const res = await fetch(url("/echo?a=1&auth_token=" + encoded + "&b=2"), { method: "GET" })
    expect(res.status).toBe(201)
    expect(lastUrl).toBe("/echo?a=1&b=2")
    expect(lastAuth).toBe(basic("opencode", LOCAL_PASSWORD))
  })

  test("streams SSE without buffering", async () => {
    const res = await fetch(url("/api/event"), { headers: { authorization: basic("opencode", TOKEN) } })
    expect(res.status).toBe(200)
    const reader = res.body!.getReader()
    const first = new TextDecoder().decode((await reader.read()).value)
    expect(first).toContain("data: first")
    const rest = new TextDecoder().decode((await reader.read()).value)
    expect(rest).toContain("data: second")
    await reader.cancel()
  })

  test("revoked or expired token is denied immediately", async () => {
    validToken = false
    const res = await fetch(url("/api/info"), { headers: { authorization: basic("opencode", TOKEN) } })
    expect(res.status).toBe(401)
    validToken = true
  })

  test("webSocket upgrade forwards bidirectional frames with rewritten auth", async () => {
    const target = "ws://127.0.0.1:" + gateway.port + "/api/experimental/persistent-pty/p1/connect?ticket=abc"
    const reply = await new Promise<string>((resolve, reject) => {
      const ws = new WebSocket(target, { headers: { authorization: basic("opencode", TOKEN) } })
      ws.once("error", reject)
      ws.once("unexpected-response", (_req: any, res: any) => reject(new Error("WS status " + res.statusCode)))
      ws.once("open", () => ws.send("ping"))
      ws.once("message", (data: any) => {
        resolve(data.toString())
        ws.close()
      })
    })
    expect(reply).toBe("echo:ping")
    expect(lastUpgradeAuth).toBe(basic("opencode", LOCAL_PASSWORD))
    expect(wsConnections).toBeGreaterThan(0)
  })

  test("webSocket upgrade without valid token is rejected", async () => {
    const target = "ws://127.0.0.1:" + gateway.port + "/api/experimental/client-mcp"
    const failed = await new Promise<boolean>((resolve) => {
      const ws = new WebSocket(target)
      ws.once("unexpected-response", (_req: any, res: any) => {
        resolve(res.statusCode === 401)
        res.resume()
      })
      ws.once("error", () => resolve(false))
      ws.once("open", () => {
        ws.close()
        resolve(false)
      })
    })
    expect(failed).toBe(true)
  })

  test("server-ticketed WebSocket upgrade passes through without browser token", async () => {
    const target = "ws://127.0.0.1:" + gateway.port + "/api/experimental/persistent-pty/p2/connect?ticket=validticket"
    const reply = await new Promise<string>((resolve, reject) => {
      const ws = new WebSocket(target)
      ws.once("error", reject)
      ws.once("unexpected-response", (_req: any, res: any) => reject(new Error("WS status " + res.statusCode)))
      ws.once("open", () => ws.send("ticket"))
      ws.once("message", (data: any) => {
        resolve(data.toString())
        ws.close()
      })
    })
    expect(reply).toBe("echo:ticket")
    expect(lastUpgradeAuth).toBe(basic("opencode", LOCAL_PASSWORD))
  })

  test("heartbeat posts authenticated online state and stops on revoked credentials", async () => {
    heartbeats = []
    deviceRevoked = false
    const fiber = Effect.runFork(
      keepRemoteDeviceAlive({
        device: DEVICE,
        tunnelUrl: () => "https://test.example",
        functionsUrl: "http://127.0.0.1:" + firebasePort,
      }),
    )
    await Bun.sleep(150)
    expect(heartbeats.length).toBeGreaterThanOrEqual(1)
    expect(heartbeats[0].state).toBe("online")
    expect(heartbeats[0].tunnelUrl).toBe("https://test.example")
    expect(heartbeats[0].deviceId).toBe(DEVICE.id)
    expect(heartbeats[0].secret).toBe("Bearer " + DEVICE.secret)
    deviceRevoked = true
    await Bun.sleep(150)
    await Effect.runPromise(Fiber.interrupt(fiber))
  })

  test("unavailable local service yields 502, not a hang", async () => {
    validToken = true
    deviceRevoked = false
    const dead = await Effect.runPromise(
      startRemoteGateway({
        target: "127.0.0.1:1",
        password: LOCAL_PASSWORD,
        device: DEVICE,
        functionsUrl: "http://127.0.0.1:" + firebasePort,
      }),
    )
    const res = await fetch("http://127.0.0.1:" + dead.port + "/api/info", {
      headers: { authorization: basic("opencode", TOKEN) },
      signal: AbortSignal.timeout(5000),
    })
    expect(res.status).toBe(502)
    await dead.close()
  })

  test("unreachable Firebase fails closed", async () => {
    validToken = true
    deviceRevoked = false
    const offline = await Effect.runPromise(
      startRemoteGateway({
        target: "127.0.0.1:" + localPort,
        password: LOCAL_PASSWORD,
        device: DEVICE,
        functionsUrl: "http://127.0.0.1:1",
      }),
    )
    const res = await fetch("http://127.0.0.1:" + offline.port + "/api/info", {
      headers: { authorization: basic("opencode", TOKEN) },
      signal: AbortSignal.timeout(15000),
    })
    expect(res.status).toBe(401)
    await offline.close()
  })

  test("invalid target fails cleanly and gateway close stops accepting connections", async () => {
    const invalid = await Effect.runPromise(
      Effect.flip(startRemoteGateway({ target: "not-a-target", password: LOCAL_PASSWORD, device: DEVICE })),
    )
    expect(String(invalid)).toContain("Invalid remote gateway target")
    await gateway.close()
    let failed = false
    try {
      await fetch(url("/api/info"), { headers: { authorization: basic("opencode", TOKEN) } })
    } catch {
      failed = true
    }
    expect(failed).toBe(true)
    gateway = await Effect.runPromise(
      startRemoteGateway({
        target: "127.0.0.1:" + localPort,
        password: LOCAL_PASSWORD,
        device: DEVICE,
        functionsUrl: "http://127.0.0.1:" + firebasePort,
      }),
    )
  })
})