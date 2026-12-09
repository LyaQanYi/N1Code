# Triage an issue

Let your own coding agent investigate an N1 Code problem—reading local logs/state, inspecting the source for your installed version, checking known issues, and helping draft a GitHub issue. The agent always asks before applying fixes or posting anything.

## In the app

Open the command palette (`Cmd/Ctrl+K`) and run **Triage an issue**. A no-project thread opens on the active machine with the triage playbook attached—pick any provider, describe the problem, and send.

## In a terminal

If the app won't start or in-app triage fails, run:

```sh
n1 triage
# Or without a global install (never run `npx n1`):
npx @n1-code/cli triage
# Or choose a specific CLI agent and model:
npx @n1-code/cli triage --agent codex --model <model-id>
npx @n1-code/cli triage --agent antigravity
```

Supports Claude Code, Codex, and standalone Antigravity (`agy` on `PATH` with its own sign-in; N1 Code's managed ACP runtime does not include the standalone terminal CLI).
