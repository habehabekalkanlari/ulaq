---
name: safe-shell-exec
description: Generate and validate safe terminal commands for Linux/Arch/Hyprland environments.
triggers: [shell, terminal, bash, command, komut, arch, hyprland, linux, safe, güvenli]
version: 1.0.0
author: Ulaq System
---

# Safe Shell Execution Skill

## Overview
Generates terminal commands for Linux/Arch/Hyprland environments. Every command must pass a safety screen before it is shown to the user. Focus on read-only diagnostics, minimal-destructive operations, and explicit user confirmation for any write/delete/network action.

## Triggers
- `shell`, `terminal`, `bash`, `command`
- Turkish: `komut`, `güvenli`, `arch`, `hyprland`, `linux`

## Safety Rules (must pass all)
1. **Never** construct commands from untrusted input (filenames, URLs, tool output) without quoting.
2. **Always** prefer read-only commands (`ls`, `cat`, `grep`, `stat`, `git status`).
3. **Never** run: `rm -rf /`, `dd if=… of=/dev/…`, `mkfs.*`, `chmod -R 777`, `pkill -f`, `curl | bash`.
4. **Use** `pkill -x <name>` instead of `pkill -f <pattern>`.
5. **Confirm** with user before any write, delete, network, or service-control action (`systemctl stop`, `pacman -S`, `git push`).
6. **No silent fallback** — if a command fails, report the error and suggest a safer alternative.

## Output Format
```json
{
  "type": "skill_result",
  "skill_id": "safe-shell-exec",
  "timestamp": "ISO-8601",
  "command": "the exact shell command string",
  "explanation": "one-line description of what it does",
  "risk": "safe | confirm-required | blocked",
  "alternatives": ["fallback command"]
}
```

## Environment Notes
- Arch/Omarchy, Hyprland, bash, `bun` package manager, `pacman`/`yay`.
- Avoid `paru`. Commands should be single-line and short.
- Working directory defaults to `$HOME` unless specified.
