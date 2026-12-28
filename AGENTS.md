# AGENTS.md

## Smallest Complete Change (Ponytail Rules)
- Read callers, tests, and config before editing so changes match existing conventions.
- Prefer reuse → stdlib/platform → installed dependencies → minimum new code.
- No speculative wrappers, abstractions, flags, or "for later" code.
- Keep edits scoped to the task; fix root causes cleanly without unrelated refactors.
- Never cut input validation, error handling, security, or accessibility to save lines.
- Mark deliberate limits inline with `shortcut: <limit>, <when to upgrade>`.
- End replies with 1 line stating what was skipped and any remaining risk.
