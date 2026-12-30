---
name: git-diff-review
description: Review code changes and identify risky blocks, security issues, and correctness gaps in git diffs.
triggers: [git diff, review, diff, code review, değişiklik, riskli kod, kod inceleme, commit]
version: 1.0.0
author: Ulaq System
---

# Git Diff Review Skill

## Overview
Reviews git diffs to identify risky code blocks, potential security issues, and correctness gaps. Designed for integration with Ulaq's desktop agent panel as a dynamically loaded skill.

## Triggers
- `git diff`, `review`, `diff`, `code review`
- Turkish: `değişiklik`, `riskli kod`, `kod inceleme`, `commit`

## Input Format (Function Calling)
```json
{
  "skill_id": "git-diff-review",
  "parameters": {
    "diff_output": "string",
    "context": "string (optional - branch, commit range, or file path)"
  }
}
```

## Output Format
The skill returns a structured analysis in the following JSON schema:

```json
{
  "type": "skill_result",
  "skill_id": "git-diff-review",
  "timestamp": "ISO-8601 timestamp",
  "analysis": {
    "risk_level": "low | medium | high | critical",
    "risky_blocks": [
      {
        "file": "path/to/file.ts",
        "lines": [start, end],
        "summary": "brief risk description",
        "severity": "medium",
        "category": "security | correctness | style | performance"
      }
    ],
    "summary": "overall assessment paragraph",
    "recommendations": [
      "actionable recommendation 1",
      "actionable recommendation 2"
    ]
  }
}
```

## Application Steps
1. **Receive diff_output** via the `skill_load` function call.
2. **Parse** the diff into individual hunks and files.
3. **Analyze** each hunk for:
   - Security issues (e.g., shell injection, crypto usage, auth bypass).
   - Correctness gaps (e.g., missing edge cases, unhandled errors).
   - Style violations (e.g., TODOs, FIXMEs, formatting).
   - Performance red flags (e.g., O(n²) loops, expensive DB queries).
4. **Categorize** risky blocks by `category` and assign `severity` (low/medium/high/critical).
5. **Generate** a human-readable `summary` and `recommendations` list.
6. **Emit** the result as a `skill_loaded` event with `type: 'skill_result'`, `skillId`, `tokenEstimate`, and `timestamp`.
7. **Display** the analysis in Ulaq's real-time tool/log panel.

## Notes
- Only analyze provided diff; do not fetch remote repos or execute commands.
- Output is JSON; UI may format as markdown, table, or list.
- Token estimate: ~150 tokens per 100 lines of diff.
