export interface PlainTextToolResult {
  [key: string]: unknown;
  content: Array<{ type: "text"; text: string }>;
  isError?: boolean;
}

export const LARGE_OUTPUT_NUDGE_THRESHOLD_CHARS = 32_000;

/**
 * Guarantees 100% plain `type: "text"` MCP responses (never `EmbeddedResource`).
 */
export function toPlainTextResult(text: string, isError = false): PlainTextToolResult {
  return {
    content: [{ type: "text", text }],
    ...(isError ? { isError: true } : {}),
  };
}

/**
 * Appends a 1-line delegation nudge when a read_file or get_pr_diff output is large or truncated.
 */
export function appendLargeOutputNudge(
  text: string,
  kind: "read_file" | "get_pr_diff",
): string {
  const isTruncatedDiff = kind === "get_pr_diff" && text.includes("...[diff truncated at ");
  if (!isTruncatedDiff && text.length <= LARGE_OUTPUT_NUDGE_THRESHOLD_CHARS) {
    return text;
  }
  const tip =
    kind === "get_pr_diff"
      ? `[Tip: Large/truncated diff (${text.length} chars); pass 'path' to filter one file or use swarm_scout for a <200-word file:line summary.]`
      : `[Tip: Large file output (${text.length} chars); use swarm_scout for a <200-word file:line summary instead of loading full files into context.]`;
  return `${text}

${tip}`;
}
