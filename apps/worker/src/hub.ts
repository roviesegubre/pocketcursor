import { runAgentBusMaintenance } from "./agent-bus";
import type { Env } from "./env";
import type { NormalizedWebhookEvent } from "./hub-logic";

/**
 * Hibernating SQLite Durable Object for real-time PWA updates and
 * one-shot deferred Agent Bus wake alarms.
 * Uses `ctx.acceptWebSocket()` with zero setInterval loops so idle connections
 * consume ~0 GB-s of Cloudflare Workers Free's 13,000 GB-s/day allowance.
 */
export class CockpitLiveHub {
  private readonly ctx: DurableObjectState;
  private readonly env: Env;

  constructor(ctx: DurableObjectState, env: Env) {
    this.ctx = ctx;
    this.env = env;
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

    if (request.method === "POST" && url.pathname === "/schedule-wake") {
      const body = (await request.json()) as { wakeAtMs?: number };
      const rawWakeAtMs = body.wakeAtMs;
      if (typeof rawWakeAtMs !== "number" || !Number.isFinite(rawWakeAtMs)) {
        return Response.json({ scheduled: false, reason: "invalid_wake_at" }, { status: 400 });
      }
      const targetMs = Math.max(Date.now() + 1000, Math.floor(rawWakeAtMs));
      const existing = await this.ctx.storage.getAlarm();
      if (existing === null || targetMs < existing) {
        await this.ctx.storage.setAlarm(targetMs);
        return Response.json({ scheduled: true, alarmAtMs: targetMs });
      }
      return Response.json({ scheduled: false, alarmAtMs: existing, reason: "earlier_alarm_exists" });
    }

    return new Response("Not Found", { status: 404 });
  }

  async alarm(): Promise<void> {
    if (!this.env.COCKPIT_DB) return;
    await runAgentBusMaintenance(this.env.COCKPIT_DB, this.env, undefined, Date.now());
  }

  webSocketMessage(): void {
    // Auto-response handles "ping" -> "pong" without waking the isolate.
  }

  webSocketClose(ws: WebSocket, code: number, reason: string): void {
    ws.close(code, reason);
  }
}
