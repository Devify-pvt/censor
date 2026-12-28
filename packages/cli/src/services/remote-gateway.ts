import {
  createServer,
  request as httpRequest,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type OutgoingHttpHeaders,
  type ServerResponse,
} from "node:http"
import { Effect, Schedule } from "effect"
import { PTY_CONNECT_TICKET_QUERY } from "@opencode/protocol/groups/pty"
// @ts-expect-error ws has no bundled declaration in this workspace
import { WebSocket as WsClient, WebSocketServer } from "ws"

// The loopback-only gateway is the only target of the outbound OpenTunnel route. It validates
// every browser request against Firebase using the device's own credentials, then swaps the
// short-lived remote access token for the local server password. The local password never
// leaves this process, and no secret is ever written to logs.

const FUNCTIONS_URL = "https://us-central1-censor-ide.cloudfunctions.net"
const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/
const MAX_PAYLOAD = 64 * 1024 * 1024
const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-connection",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "host",
  "authorization",
])

// Routes whose WebSocket upgrades carry short-lived, single-use tickets minted by an
// authenticated HTTP request and validated atomically by the local Censor server itself.
const TICKETED_WS_PATHS = [
  /^\/api\/pty\/[^/]+\/connect$/,
  /^\/api\/experimental\/persistent-pty\/[^/]+\/connect$/,
  /^\/api\/experimental\/client-mcp$/,
  /^\/api\/experimental\/browser\/tunnel$/,
]

export type RemoteDeviceIdentity = {
  readonly id: string
  readonly secret: string
}

export type RemoteGateway = {
  readonly port: number
  close: () => Promise<void>
}

type Target = { readonly host: string; readonly port: number }

function parseTarget(target: string): Target | undefined {
  let host: string
  let portText: string
  if (target.startsWith("[")) {
    const end = target.indexOf("]")
    if (end < 0) return undefined
    host = target.slice(1, end)
    portText = target.slice(end + 2)
  } else {
    const idx = target.lastIndexOf(":")
    if (idx < 0) return undefined
    host = target.slice(0, idx)
    portText = target.slice(idx + 1)
  }
  const port = Number(portText)
  if (!host || !/^\d+$/.test(portText) || !Number.isInteger(port) || port < 1 || port > 65535) return undefined
  return { host, port }
}

function cleanPath(url: URL): string {
  url.searchParams.delete("auth_token")
  return url.pathname + url.search
}

function decodeBasicCredential(encoded: string): string | undefined {
  try {
    const text = Buffer.from(encoded.replace(/ /g, "+").replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8")
    const colon = text.indexOf(":")
    if (colon < 0 || text.slice(0, colon) !== "opencode") return undefined
    return text.slice(colon + 1)
  } catch {
    return undefined
  }
}

// The browser sends the remote access token as Basic `opencode:<token>` (or, for
// non-browser clients, as `auth_token` / Bearer). A malformed credential is rejected,
// never silently upgraded to the local password.
function extractRemoteToken(req: IncomingMessage, url: URL): string | undefined {
  const authorization = req.headers.authorization
  if (typeof authorization === "string") {
    const basic = /^Basic\s+(\S+)$/i.exec(authorization)
    if (basic) {
      const value = decodeBasicCredential(basic[1])
      return value && TOKEN_RE.test(value) ? value : undefined
    }
    const bearer = /^Bearer\s+(\S+)$/i.exec(authorization)
    return bearer && TOKEN_RE.test(bearer[1]) ? bearer[1] : undefined
  }
  const query = url.searchParams.get("auth_token")
  if (query) {
    const value = decodeBasicCredential(query)
    return value && TOKEN_RE.test(value) ? value : undefined
  }
  return undefined
}

function isServerTicketedUpgrade(url: URL, headers: IncomingHttpHeaders): boolean {
  if (String(headers.upgrade ?? "").toLowerCase() !== "websocket") return false
  const hasTicket = url.searchParams.has(PTY_CONNECT_TICKET_QUERY) || headers["x-opencode-browser-ticket"] !== undefined
  return hasTicket && TICKETED_WS_PATHS.some((pattern) => pattern.test(url.pathname))
}

function stripHopByHop(headers: IncomingHttpHeaders): OutgoingHttpHeaders {
  const skip = new Set(HOP_BY_HOP)
  const connection = headers.connection
  if (typeof connection === "string") {
    for (const name of connection.split(",")) skip.add(name.trim().toLowerCase())
  }
  const out: OutgoingHttpHeaders = {}
  for (const [key, value] of Object.entries(headers)) {
    if (!skip.has(key.toLowerCase())) out[key] = value
  }
  return out
}

function localAuthHeaders(headers: IncomingHttpHeaders, password: string): OutgoingHttpHeaders {
  const out = stripHopByHop(headers)
  out.authorization = "Basic " + Buffer.from("opencode:" + password).toString("base64")
  return out
}

async function validateAccessToken(device: RemoteDeviceIdentity, token: string, functionsUrl: string): Promise<boolean> {
  const response = await fetch(functionsUrl + "/validateRemoteAccessToken", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-censor-device-id": device.id,
      authorization: "Bearer " + device.secret,
    },
    body: JSON.stringify({ data: { token } }),
    signal: AbortSignal.timeout(10_000),
  })
  if (!response.ok) return false
  const body = (await response.json().catch(() => null)) as { result?: { valid?: unknown } } | null
  return body?.result?.valid === true
}

type Context = {
  readonly target: Target
  readonly password: string
  readonly device: RemoteDeviceIdentity
  readonly functionsUrl: string
  readonly active: Set<{ destroy: () => void }>
  wss: any
}

async function authorize(req: IncomingMessage, url: URL, ctx: Context): Promise<boolean> {
  if (isServerTicketedUpgrade(url, req.headers)) return true
  const token = extractRemoteToken(req, url)
  if (!token) return false
  try {
    return await validateAccessToken(ctx.device, token, ctx.functionsUrl)
  } catch {
    // Fail closed if Firebase is unreachable.
    return false
  }
}

function localWsHeaders(headers: IncomingHttpHeaders, password: string): OutgoingHttpHeaders {
  const out = localAuthHeaders(headers, password)
  for (const key of Object.keys(out)) {
    // The upstream ws client generates its own handshake key/version/extensions.
    if (key.toLowerCase().startsWith("sec-websocket-")) delete out[key]
  }
  return out
}

function safeCloseCode(code: number | undefined): number {
  if (
    typeof code === "number" &&
    ((code >= 1000 && code <= 1014 && code !== 1004 && code !== 1005 && code !== 1006) ||
      (code >= 3000 && code <= 4999))
  )
    return code
  return 1011
}

function deny(res: ServerResponse) {
  res.writeHead(401, {
    "content-type": "application/json",
    "www-authenticate": 'Basic realm="Secure Area"',
  })
  res.end(JSON.stringify({ _tag: "UnauthorizedError", message: "Authentication required" }))
}

async function handleHttp(req: IncomingMessage, res: ServerResponse, ctx: Context) {
  let url: URL
  try {
    url = new URL(req.url ?? "/", "http://localhost")
  } catch {
    res.writeHead(400)
    res.end("Bad Request")
    return
  }
  if (!(await authorize(req, url, ctx))) {
    deny(res)
    return
  }
  const upstream = httpRequest({
    hostname: ctx.target.host,
    port: ctx.target.port,
    method: req.method ?? "GET",
    path: cleanPath(url),
    headers: localAuthHeaders(req.headers, ctx.password),
  })
  const tracked = { destroy: () => upstream.destroy() }
  ctx.active.add(tracked)
  const finish = () => ctx.active.delete(tracked)
  upstream.on("response", (upstreamResponse) => {
    res.writeHead(upstreamResponse.statusCode ?? 200, stripHopByHop(upstreamResponse.headers))
    upstreamResponse.pipe(res)
    upstreamResponse.on("error", () => {
      finish()
      res.destroy()
    })
    upstreamResponse.on("end", finish)
  })
  upstream.on("error", () => {
    finish()
    if (!res.headersSent) {
      res.writeHead(502)
      res.end("Bad Gateway")
    } else {
      res.destroy()
    }
  })
  upstream.on("close", finish)
  res.on("close", () => {
    finish()
    upstream.destroy()
  })
  req.on("error", () => {
    finish()
    upstream.destroy()
  })
  req.pipe(upstream)
}

async function handleUpgrade(req: IncomingMessage, socket: any, head: Buffer, ctx: Context) {
  let url: URL
  try {
    url = new URL(req.url ?? "/", "http://localhost")
  } catch {
    socket.write("HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n")
    socket.destroy()
    return
  }
  const host = ctx.target.host.includes(":") ? "[" + ctx.target.host + "]" : ctx.target.host
  const targetUrl = "ws://" + host + ":" + ctx.target.port + cleanPath(url)
  const headers = localWsHeaders(req.headers, ctx.password)
  try {
    ctx.wss.handleUpgrade(req, socket, head, (client: any) => {
      const upstream = new WsClient(targetUrl, { headers, maxPayload: MAX_PAYLOAD })
      const pending: Array<{ data: any; isBinary: boolean }> = []
      const tracked = { destroy: () => upstream.terminate() }
      ctx.active.add(tracked)
      const finish = () => ctx.active.delete(tracked)
      upstream.on("error", () => {
        finish()
        client.terminate()
      })
      upstream.on("open", () => {
        for (const frame of pending.splice(0)) upstream.send(frame.data, { binary: frame.isBinary })
      })
      client.on("message", (data: any, isBinary: boolean) => {
        if (upstream.readyState === WsClient.OPEN) upstream.send(data, { binary: isBinary })
        else if (upstream.readyState === WsClient.CONNECTING) pending.push({ data, isBinary })
      })
      upstream.on("message", (data: any, isBinary: boolean) => {
        if (client.readyState === WsClient.OPEN) client.send(data, { binary: isBinary })
      })
      client.on("close", (code: number, reason: Buffer) => {
        finish()
        if (upstream.readyState === WsClient.OPEN || upstream.readyState === WsClient.CONNECTING)
          upstream.close(safeCloseCode(code), reason.toString())
      })
      upstream.on("close", (code: number, reason: Buffer) => {
        finish()
        if (client.readyState === WsClient.OPEN || client.readyState === WsClient.CONNECTING)
          client.close(safeCloseCode(code), reason.toString())
      })
      client.on("error", () => {
        finish()
        upstream.terminate()
      })
    })
  } catch {
    socket.write("HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n")
    socket.destroy()
  }
}

// Starts a loopback-only HTTP/WebSocket gateway with an ephemeral port and returns once it is listening.
export const startRemoteGateway = (input: {
  readonly target: string
  readonly password: string
  readonly device: RemoteDeviceIdentity
  readonly functionsUrl?: string
}): Effect.Effect<RemoteGateway, Error> =>
  Effect.gen(function* () {
    const target = parseTarget(input.target)
    if (target === undefined) return yield* Effect.fail(new Error("Invalid remote gateway target"))
    const active = new Set<{ destroy: () => void }>()
    const ctx: Context = {
      target,
      password: input.password,
      device: input.device,
      functionsUrl: input.functionsUrl ?? FUNCTIONS_URL,
      active,
      wss: undefined,
    }
    const wss = new WebSocketServer({
      noServer: true,
      maxPayload: MAX_PAYLOAD,
      verifyClient: (info: any, done: any) => {
        let url: URL
        try {
          url = new URL(info.req.url ?? "/", "http://localhost")
        } catch {
          done(false, 400, "Bad Request")
          return
        }
        void authorize(info.req, url, ctx).then(
          (ok) => done(ok, ok ? undefined : 401, ok ? undefined : "Unauthorized"),
          () => done(false, 401, "Unauthorized"),
        )
      },
    })
    ctx.wss = wss
    const server = createServer((req, res) => {
      void handleHttp(req, res, ctx)
    })
    server.on("upgrade", (req, socket, head) => {
      void handleUpgrade(req, socket, head, ctx)
    })
    const port = yield* Effect.promise(
      () =>
        new Promise<number>((resolve, reject) => {
          server.once("error", reject)
          server.listen(0, "127.0.0.1", () => {
            const address = server.address()
            const actual = address !== null && typeof address === "object" ? (address as { port?: number }).port : undefined
            if (typeof actual === "number") resolve(actual)
            else reject(new Error("Remote gateway did not report a port"))
          })
        }),
    )
    return {
      port,
      close: () =>
        new Promise<void>((resolve) => {
          for (const item of active) {
            try { item.destroy() } catch {}
          }
          active.clear()
          for (const client of wss.clients) {
            try { client.terminate() } catch {}
          }
          wss.close(() => server.close(() => resolve()))
        }),
    }
  })

function sendHeartbeat(
  device: RemoteDeviceIdentity,
  tunnelUrl: string | undefined,
  state: "online" | "connecting" | "reconnecting" | "failed",
  functionsUrl: string,
): Effect.Effect<boolean, Error> {
  return Effect.tryPromise({
    try: () =>
      fetch(functionsUrl + "/heartbeatRemoteDevice", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-censor-device-id": device.id,
          authorization: "Bearer " + device.secret,
        },
        body: JSON.stringify({ data: { tunnelUrl, state } }),
        signal: AbortSignal.timeout(10_000),
      }).then(async (response) => {
        if (response.status === 401 || response.status === 403) return false
        if (!response.ok) throw new Error("Heartbeat rejected with status " + response.status)
        return true
      }),
    catch: (error) => new Error("Remote device heartbeat failed: " + String(error)),
  })
}

// Long-lived scoped heartbeat: 30s cadence, transient failures retry on the next tick,
// revoked credentials stop the loop, and shutdown marks the device as no longer online.
export const keepRemoteDeviceAlive = (input: {
  readonly device: RemoteDeviceIdentity
  readonly tunnelUrl: () => string | undefined
  readonly functionsUrl?: string
}): Effect.Effect<never> =>
  Effect.gen(function* () {
    const url = input.tunnelUrl()
    const functionsUrl = input.functionsUrl ?? FUNCTIONS_URL
    const accepted = yield* sendHeartbeat(input.device, url, url ? "online" : "connecting", functionsUrl).pipe(
      Effect.timeout("12 seconds"),
      Effect.catch(() =>
        Effect.logWarning("Remote device heartbeat failed; retrying").pipe(Effect.as(true)),
      ),
    )
    if (!accepted) {
      yield* Effect.logError("Remote device credentials were revoked; stopping heartbeat")
    }
    return accepted
  }).pipe(
    Effect.repeat({ while: (accepted) => accepted, schedule: Schedule.spaced("30 seconds") }),
    Effect.andThen(Effect.never),
    Effect.ensuring(
      sendHeartbeat(input.device, undefined, "reconnecting", input.functionsUrl ?? FUNCTIONS_URL).pipe(Effect.timeout("5 seconds"), Effect.ignore),
    ),
  )