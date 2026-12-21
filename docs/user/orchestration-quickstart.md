# Parallel orchestration quickstart

Walk through one complete multi-agent run in N1 Code: start a Lead thread in a Git repository, delegate two subtasks into isolated worktrees, inspect their diffs, merge one into your parent branch while keeping the other for later, and exit and resume cleanly.

## Prerequisites

- **A Git repository** on your host machine with a clean working tree on the branch you want to merge results into.
- **At least one Lead-capable provider** signed in under **Settings → Providers** (for example, Codex or Claude Code). Optional: sign in to additional providers so the Lead can delegate across different CLIs or models.

## 1. Open your project directory

1. Open or add your Git repository folder from the sidebar (or start from the [Welcome page](./welcome-page.md)).
2. Create a new thread in that project. Start the Lead thread in the project's **local checkout** (or its own worktree branch if you want to keep your main checkout untouched).
3. Make sure the parent branch has no uncommitted changes before merging child worktrees later—N1 Code refuses to merge into a dirty parent working tree so your local edits stay safe.

## 2. Choose a Lead provider and confirm Orchestrate mode

In the composer toolbar:

1. Pick a **Lead-capable provider** (such as **Codex**, **Claude Code**, **Grok Build**, **OpenCode**, **Antigravity**, **Kiro**, **Pi**, **Muse Code**, **fx**, **Qoder**, **Kimi Code**, **MiniMax Code**, **CodeBuddy**, or an MCP-capable **ACP Registry** agent).
2. Confirm the mode toggle is set to **Orchestrate** (the default for new Lead threads).
   - **Orchestrate**: Enables N1 Code's delegation and worktree tools so the Lead can launch parallel worker threads.
   - **Solo**: Runs a single-CLI chat with delegation tools hidden and blocked.

> **Worker-only providers:** **ZCode** and **Step Code** can execute delegated worker subtasks, but they cannot act as a Lead orchestrator. If you select a worker-only provider (or if MCP is unavailable for the session) while **Orchestrate** is selected, that thread automatically runs in **Solo** while keeping your **Orchestrate** preference saved—switching back to a Lead-capable provider restores **Orchestrate** immediately.

## 3. Delegate two subtasks in isolated worktrees

Send a prompt to the Lead thread that splits independent work across two separate worktrees. You can let the Lead choose workers or hint specific models/providers with `@` mentions:

```text
Split this into two parallel subtasks in isolated git worktrees—do not merge them yet:
1. Add input validation and unit tests for the CSV importer.
2. Write a short troubleshooting section in README.md for common import errors.
Report back once both workers finish so I can review each diff.
```

As the Lead delegates:

- Each subtask spawns its own interactive child thread in an isolated Git branch and worktree, so neither worker overwrites the other's files or your parent branch.
- Open a subagent card in the Lead conversation (or open **Agents**) to watch a child thread live, answer approvals, or send follow-up instructions directly in its composer.
- Delegated child threads always run in **Solo** mode and can never exceed their parent thread's [permission mode](./permission-modes.md).

## 4. Inspect diffs before merging

Open either child thread (or switch between them in the side panel) and locate **Merge Worktree to Parent**:

1. Check the branch route badge (`child-branch → parent-branch`) to verify where changes would land.
2. Click **Inspect Diff**.
   - **Inspect Diff** is strictly read-only—it never modifies your parent branch or deletes the worktree.
   - You can run **Inspect Diff** even while a child thread is still running to check progress; mutating merge actions stay disabled until the child's active run finishes.
3. Review the file summary and line changes (or open the full [Diffs view](./diffs.md)) for both child threads.

## 5. Merge one worktree and keep the other

Suppose you want to accept the first child's validation changes now, while keeping the second child's documentation edits separate for another pass:

1. **Merge the first child:**
   - Ensure the first child's run has finished and your parent working tree is clean.
   - Click **Squash Merge** to combine the child's changes into a single commit on the parent branch while keeping the child worktree on disk, or **Merge Commit** to preserve its full commit history.
   - If you also want to remove the temporary worktree and branch immediately after a clean merge, click **Squash & Clean** (it asks for a second confirmation click so a stray click never deletes a worktree).
   - If Git detects a conflict, N1 Code aborts and rolls back automatically without leaving your parent branch half-merged.
2. **Keep the second child:**
   - Simply leave the second child thread unmerged. Its isolated branch, worktree directory, and conversation history remain intact.
   - From that child thread, you can ask for revisions, commit further changes, merge it later, or open a separate pull request directly from its branch ([Source control](./source-control.md)).

Change the default one-click merge strategy (`Squash merge`, `Merge commit`, or `Inspect diff only`) and automatic worktree cleanup behavior anytime in **Settings → Orchestration**.

## 6. Exit and resume cleanly

- **Closing or restarting**: You can close N1 Code (or restart the host server) between steps—threads, conversation history, checkpoints, and unmerged worktrees persist on disk.
- **Resuming later**: Reopen N1 Code and select your Lead thread or the kept child thread from the sidebar to continue right where you left off. If you use a remote browser or mobile client, keep the host running as a [background service](./background-service.md).
- **Stopping or archiving**: Pressing **Stop** on the Lead thread also stops any active delegated children. Wait for or stop running child threads before archiving the parent thread.

## Related guides

- [Subagents and delegation](./subagents.md) — Provider-native vs. delegated subagents, side panel settings, and linked machines.
- [Diffs and workspace files](./diffs.md) — Turn diffs, branch comparisons, and inline review comments.
- [Project configuration (`n1.json` / `t3.json`) and actions](./t3-json.md) — Automate dependency installs whenever a new worktree is created.
