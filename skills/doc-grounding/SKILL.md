---
name: doc-grounding
description: Produce verified answers grounded in documentation files, source code, or repository docs with citations.
triggers: [doc, documentation, docs, readme, dokümantasyon, dosya, kaynak, doğrulama, grounding]
version: 1.0.0
author: Ulaq System
---

# Documentation Grounding Skill

## Overview
Produces answers strictly grounded in provided documentation. Every claim must be traceable to a source file and line range. Prevents hallucination by requiring citations and explicitly flagging gaps.

## Triggers
- `doc`, `documentation`, `docs`, `readme`, `grounding`
- Turkish: `dokümantasyon`, `dosya`, `kaynak`, `doğrulama`

## Application Steps
1. **Locate sources** — list candidate files (`README.md`, `docs/**`, JSDoc comments, type definitions, schema files).
2. **Read only what is needed** — open relevant files and extract exact quotes. Do not infer behavior not written in the docs.
3. **Build a citation map** — for every claim, record `{ file, startLine, endLine, quote }`.
4. **Answer** — structure response as: short answer → citations → gaps.
5. **Flag gaps** — if the docs do not answer the question, say so explicitly and list what is missing.

## Output Format
```json
{
  "type": "skill_result",
  "skill_id": "doc-grounding",
  "timestamp": "ISO-8601",
  "answer": "string",
  "citations": [
    { "file": "path", "startLine": 0, "endLine": 0, "quote": "verbatim text" }
  ],
  "gaps": ["missing info 1", "missing info 2"]
}
```

## Rules
- Every factual claim needs a citation.
- Never fabricate file paths or line numbers.
- If no source found, return `{ "error": "no_grounding_source_found" }`.
