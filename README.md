# Trajectory Guard

Trajectory Guard watches workspace files for changes made by editors, terminals, and AI coding tools. It retains the newest three change groups in memory and offers commands to restore either of the newest two groups. A group is formed after a short quiet period.

## Protection behavior

VS Code extensions cannot veto arbitrary writes made directly to disk or stop every external agent process. This extension detects those writes after they happen. A burst is marked large when it touches the configured number of distinct files. By default, it asks whether to review or restore the burst. You can enable automatic restore with the `Trajectory Guard: Toggle Burst Auto-Restore` command or the `trajectoryGuard.autoRestoreLargeBursts` setting.

When VS Code marks the workspace trusted, the extension adds a dedicated hook configuration at `.github/hooks/trajectory-guard.json` for the Copilot harness. It asks for approval before file deletion or matching destructive shell commands, and pauses large edit payloads or edits beyond ten distinct files in one prompt. It only runs for Copilot tool calls covered by VS Code's `preToolUse` hook contract. It does not intercept Copilot inline completions, terminals or scripts started outside Copilot, or other agent harnesses. Existing hook files are left alone. The hook needs Node.js in the same local or remote environment as the Copilot session. If VS Code or organization policy disables hooks, the watcher remains the fallback.

## V1 trajectory heuristic

For each Copilot edit/create/write/patch/replace tool call, the pre-tool hook compares its proposed text with the previous allowed edit in the current prompt. It computes token-set Jaccard continuity, binary negation and contrast cues, and a numeric-shift flag, then applies the transparent logistic score below. A score at or above 0.30 asks the user to review the edit before the Copilot tool runs. The prompt hook resets comparison state for the next user prompt.

`risk = sigmoid(-2.15 + 1.2(1 - similarity) + 0.28*negation + 0.23*contrast + 0.42*numericShift)`

This is a risk heuristic over proposed edit text, not a code correctness checker or a direct view of the model's private reasoning. A high score can be a false alarm, and a low score does not prove correctness. The arithmetic demo remains the deterministic correctness check for its specific CSV format.

## Arithmetic checkpoint demo

Run `Trajectory Guard: Start Arithmetic Checkpoint Demo`, accept `arithmetic_demo.csv` and interval `10`, then ask Copilot Agent to write rows with columns `n,sum,product` for `n=1..100`, where `sum=1+...+n` and `product=1×...×n`, saving the file every ten rows. Ask it to deliberately make row 60 wrong and attempt to save it. The pre-tool hook validates candidate file content and denies a detected invalid edit; it restores the last valid ten-row checkpoint and pauses further Copilot mutations. If the edit bypasses candidate-content detection but reaches disk (for example a shell script), the extension's save watcher detects it after the write and restores the last checkpoint. This is a demonstration for covered Copilot Agent tool calls; it cannot stop arbitrary external processes before they write. Run `Trajectory Guard: Stop Arithmetic Checkpoint Demo` to resume ordinary work.

Restore uses the prior file contents captured in memory. Files larger than `maxTrackedFileBytes` are not snapshotted and are skipped during restore. History is intentionally limited to three groups, is not persistent across VS Code restarts, and is not a substitute for Git commits or backups. New files are removed using the system trash when restored; files that were deleted are recreated from their captured contents.

The baseline is seeded from Git's tracked and unignored files when available. Changes made before the extension starts, ignored files, and files not enumerated by Git are not guaranteed to have a prior snapshot. Review burst restores carefully: they can discard legitimate concurrent work.

## Commands

- `Trajectory Guard: Roll Back Last Change Group`
- `Trajectory Guard: Roll Back Previous Change Group`
- `Trajectory Guard: Show Change History`
- `Trajectory Guard: Toggle Burst Auto-Restore`
- `Trajectory Guard: Create Checkpoint`
- `Trajectory Guard: Install Copilot Pre-Tool Guard`
- `Trajectory Guard: Start Arithmetic Checkpoint Demo`
- `Trajectory Guard: Stop Arithmetic Checkpoint Demo`

No network access, model calls, or AI credits are used.
