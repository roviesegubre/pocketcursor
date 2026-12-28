import type { OAuthHelpers } from "@cloudflare/workers-oauth-provider";

export interface AuthProps extends Record<string, unknown> {
  login: string;
  githubUserId: number;
  name?: string;
}

export interface Env {
  OAUTH_KV: KVNamespace;
  OAUTH_PROVIDER: OAuthHelpers;
  ASSETS?: Fetcher;
  COCKPIT_DB?: D1Database;
  LIVE_HUB?: DurableObjectNamespace;
  AI?: Ai;
  BUS_WAKE_WEBHOOK_URL?: string;
  BUS_WAKE_WEBHOOK_SECRET?: string;
  ALLOWED_GITHUB_LOGINS?: string;
  BRANCH_PREFIX?: string;
  SWEEP_REPOS?: string;
  ENVIRONMENT?: string;
  GITHUB_APP_ID: string;
  GITHUB_APP_CLIENT_ID: string;
  GITHUB_APP_CLIENT_SECRET: string;
  GITHUB_APP_PRIVATE_KEY: string;
  COOKIE_ENCRYPTION_KEY: string;
  GITHUB_WEBHOOK_SECRET?: string;
  NTFY_TOPIC?: string;
  GCP_PROJECT_ID?: string;
  GCP_CLIENT_EMAIL?: string;
  GCP_PRIVATE_KEY?: string;
}
