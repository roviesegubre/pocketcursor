export interface PlainTextToolResult {
  [key: string]: unknown;
  content: Array<{ type: "text"; text: string }>;
  isError?: boolean;
}

/**
 * Guarantees 100% plain `type: "text"` MCP responses (never `EmbeddedResource`).
 */
export function toPlainTextResult(text: string, isError = false): PlainTextToolResult {
  return {
    content: [{ type: "text", text }],
    ...(isError ? { isError: true } : {}),
  };
}
