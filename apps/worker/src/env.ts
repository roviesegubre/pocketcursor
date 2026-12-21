import type { OAuthHelpers } from "@cloudflare/workers-oauth-provider";

export interface AuthProps extends Record<string, unknown> {
  login: string;
  githubUserId: number;
  name?: string;
}

export interface Env {
  OAUTH_KV: KVNamespace;
  OAUTH_PROVIDER: OAuthHelpers;
  ALLOWED_GITHUB_LOGINS?: string;
  BRANCH_PREFIX?: string;
  ENVIRONMENT?: string;
  GITHUB_APP_ID: string;
  GITHUB_APP_CLIENT_ID: string;
  GITHUB_APP_CLIENT_SECRET: string;
  GITHUB_APP_PRIVATE_KEY: string;
  COOKIE_ENCRYPTION_KEY: string;
}
