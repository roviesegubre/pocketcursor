import type { NormalizedWebhookEvent } from "./hub-logic";

/**
 * Hibernating SQLite Durable Object for real-time PWA updates.
 * Uses `ctx.acceptWebSocket()` with zero setInterval loops so idle connections
 * consume ~0 GB-s of Cloudflare Workers Free's 13,000 GB-s/day allowance.
 */
export class CockpitLiveHub {
  private readonly ctx: DurableObjectState;

  constructor(ctx: DurableObjectState) {
    this.ctx = ctx;
    this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    if (request.headers.get("Upgrade") === "websocket") {
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair) as [WebSocket, WebSocket];
      this.ctx.acceptWebSocket(server);
      return new Response(null, { status: 101, webSocket: client });
    }

    if (request.method === "POST" && url.pathname === "/broadcast") {
      const event = (await request.json()) as NormalizedWebhookEvent;
      const serialized = JSON.stringify(event);
      for (const socket of this.ctx.getWebSockets()) {
        try {
          socket.send(serialized);
        } catch {
          socket.close(1011, "send failed");
        }
      }
      return Response.json({ delivered: this.ctx.getWebSockets().length });
    }

    return new Response("Not Found", { status: 404 });
  }

  webSocketMessage(): void {
    // Auto-response handles "ping" -> "pong" without waking the isolate.
  }

  webSocketClose(ws: WebSocket, code: number, reason: string): void {
    ws.close(code, reason);
  }
}
