export interface ConflictHunk {
  id: number;
  oursLabel: string;
  theirsLabel: string;
  ours: string;
  theirs: string;
  startIndex: number;
  endIndex: number;
}

export type ConflictChoice = "ours" | "theirs" | "both";

const CONFLICT_RE = /^<{7}[ \t]*(.*)\r?\n([\s\S]*?)^={7}\r?\n([\s\S]*?)^>{7}[ \t]*(.*)$/gm;

export function parseConflicts(source: string): ConflictHunk[] {
  const hunks: ConflictHunk[] = [];
  CONFLICT_RE.lastIndex = 0;
  let match: RegExpExecArray | null = CONFLICT_RE.exec(source);
  let id = 0;
  while (match !== null) {
    hunks.push({
      id,
      oursLabel: (match[1] ?? "HEAD").trim() || "HEAD",
      ours: match[2] ?? "",
      theirs: match[3] ?? "",
      theirsLabel: (match[4] ?? "incoming").trim() || "incoming",
      startIndex: match.index,
      endIndex: match.index + match[0].length,
    });
    id += 1;
    match = CONFLICT_RE.exec(source);
  }
  return hunks;
}

export function resolveConflicts(
  source: string,
  decisions: Record<number, ConflictChoice | { custom: string }>,
): string {
  const hunks = parseConflicts(source);
  if (!hunks.length) {
    return source;
  }
  let cursor = 0;
  let result = "";
  for (const hunk of hunks) {
    result += source.slice(cursor, hunk.startIndex);
    const choice = decisions[hunk.id];
    if (choice === "ours") {
      result += hunk.ours;
    } else if (choice === "theirs") {
      result += hunk.theirs;
    } else if (choice === "both") {
      result += hunk.ours + hunk.theirs;
    } else if (choice && typeof choice === "object") {
      result += choice.custom;
    } else {
      result += source.slice(hunk.startIndex, hunk.endIndex);
    }
    cursor = hunk.endIndex;
  }
  result += source.slice(cursor);
  return result;
}
