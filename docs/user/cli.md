# CLI reference (`n1`)

The `n1` command (installed via the `@n1-code/cli` npm package) runs and manages N1 Code servers, background services, direct remote access, threads, workflows, and diagnostics. Run `n1 --help` or `n1 <command> --help` for full flags.

See [Install N1 Code](./install.md#command-line-n1) for installation (`npm i -g @n1-code/cli` or `npx @n1-code/cli` — never run `npx n1`).

## Running and connecting

| Command                  | Description                                                                                                  |
| ------------------------ | ------------------------------------------------------------------------------------------------------------ |
| `n1 [path]` / `n1 start` | Start a foreground server and open the web app (optionally in a project directory).                          |
| `n1 serve`               | Start the server without opening a browser (`--lan`, `--tailscale-serve`, `--host`, `--port`, `--base-dir`). |
| `n1 app [path]`          | Open a directory as a project/thread in the running desktop app.                                             |
| `n1 up`                  | Interactive setup for local/LAN remote access plus background service (`--lan`, `--no-lan`, `--yes`).        |
| `n1 status`              | Show how other devices can reach this host (`--json`).                                                       |
| `n1 pair`                | Generate a one-time pairing URL / QR code (`--tailscale`, `--scope <scope>`).                                |

> Note: Cloud relay subcommands (`connect`) are disabled in N1 Code's pure-local mode; use LAN, Tailscale, or SSH instead ([Remote access](./remote-access.md)).

## Background service and installation

| Command                       | Description                                                                                                                                         |
| ----------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `n1 service`                  | Manage the background service (`install`, `status`, `restart`, `uninstall`, `protect [--undo]`). See [Background service](./background-service.md). |
| `n1 install` / `n1 uninstall` | Install or remove the `n1` launcher and background service (keeps `~/.n1/userdata`).                                                                |

To upgrade the CLI, run `npm i -g @n1-code/cli@latest` or rebuild from source ([Updating N1 Code](./updating.md)).

## Threads, projects, and workflows

| Command       | Description                                                                                                                                                                                                   |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `n1 thread`   | Script threads on the host (`start`, `send`, `show`, `list`; supports `--wait`, `--json`, `--worktree`, `--provider`, `--model`, `--option`). See [Host scripts](./outside-agents.md#host-scripts-n1-thread). |
| `n1 project`  | Manage projects on the host (e.g. `n1 project add <path> --track <folder>`).                                                                                                                                  |
| `n1 workflow` | Start and steer durable workflows (`start`, `list`, `show`, `resume`, `cancel`, `questions`, `signal`, `withdraw`, `hooks`, `store`). See [Workflows](./workflows.md).                                        |

## Environments, auth, themes, and policy

| Command          | Description                                                                                                                               |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `n1 environment` | Link or manage peer environments (`n1 environment link <addr> --pairing-code <code> --access <mode>`, `--from <file>`).                   |
| `n1 auth`        | Manage pairing codes and sessions (`pairing create`, `session list/revoke/issue`).                                                        |
| `n1 theme`       | Manage server-published themes (`set <id>`, `clear`, `show`). See [Appearance](./appearance.md#environment-themes).                       |
| `n1 policy`      | Validate, inspect, and generate MDM/GPO templates for [managed policies](./managed-policy.md) (`check`, `show`, `settings`, `templates`). |

## Diagnostics and maintenance

| Command            | Description                                                                                              |
| ------------------ | -------------------------------------------------------------------------------------------------------- |
| `n1 doctor`        | Inspect database size and reclaim disk space (`--dry-run`, `--fix`).                                     |
| `n1 browser setup` | One-time Linux host setup (AppArmor sandbox profile, libraries, fonts) for the headless preview browser. |
| `n1 trace summary` | Summarize local server trace latency and errors (`--since 30m`, `--limit 50`).                           |
| `n1 triage`        | Launch Claude Code, Codex, or Antigravity in your terminal with the triage playbook.                     |
