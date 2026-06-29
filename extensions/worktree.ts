import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
  SessionEntry,
} from "@mariozechner/pi-coding-agent";

// ---------------------------------------------------------------------------
// Name generator (adjective-noun)
// ---------------------------------------------------------------------------

export const ADJECTIVES = [
  "bright",
  "calm",
  "cool",
  "dark",
  "dry",
  "fast",
  "firm",
  "flat",
  "fresh",
  "gold",
  "green",
  "keen",
  "kind",
  "late",
  "lean",
  "live",
  "long",
  "loud",
  "neat",
  "new",
  "nice",
  "odd",
  "old",
  "pale",
  "pink",
  "pure",
  "rare",
  "raw",
  "red",
  "rich",
  "ripe",
  "safe",
  "shy",
  "slim",
  "slow",
  "soft",
  "sour",
  "tall",
  "thin",
  "warm",
  "weak",
  "wide",
  "wild",
  "wise",
  "bold",
  "cold",
  "deep",
  "fair",
  "free",
  "glad",
];

export const NOUNS = [
  "ant",
  "ape",
  "bat",
  "bee",
  "bug",
  "cat",
  "cod",
  "cow",
  "cub",
  "doe",
  "dog",
  "eel",
  "elk",
  "emu",
  "ewe",
  "fly",
  "fox",
  "gnu",
  "hen",
  "hog",
  "jay",
  "kit",
  "koi",
  "lark",
  "lynx",
  "moth",
  "mule",
  "newt",
  "owl",
  "pike",
  "pony",
  "pug",
  "ram",
  "ray",
  "seal",
  "slug",
  "swan",
  "toad",
  "wasp",
  "wren",
  "yak",
  "bass",
  "bear",
  "boar",
  "buck",
  "bull",
  "carp",
  "clam",
  "colt",
  "crab",
];

export function generateName(): string {
  const adj = ADJECTIVES[Math.floor(Math.random() * ADJECTIVES.length)];
  const noun = NOUNS[Math.floor(Math.random() * NOUNS.length)];
  return `${adj}-${noun}`;
}

// ---------------------------------------------------------------------------
// Git helpers
// ---------------------------------------------------------------------------

/** Get the real repo root (handles being inside a worktree). */
async function getRepoRoot(pi: ExtensionAPI): Promise<string> {
  // git rev-parse --git-common-dir gives .git for main, ../../.git/worktrees/<name> for worktree
  const r = await pi.exec(
    "git",
    ["rev-parse", "--path-format=absolute", "--git-common-dir"],
    { timeout: 5_000 },
  );
  if (r.code !== 0) throw new Error("Not inside a git repository");
  // commonDir is e.g. /repo/.git — parent is repo root
  const commonDir = r.stdout.trim();
  return dirname(commonDir);
}

/** Normalize a CLI flag value to a non-empty string, or undefined. */
function flagString(value: string | boolean | undefined): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/** Resolve the current git branch name (for the active worktree). */
async function currentBranch(pi: ExtensionAPI): Promise<string | null> {
  try {
    const r = await pi.exec("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
      timeout: 5_000,
    });
    return r.code === 0 ? r.stdout.trim() || null : null;
  } catch {
    return null;
  }
}

/**
 * Detect whether `cwd` sits inside a worktree directory and return the worktree
 * name (the path segment immediately under the worktree dir).
 *
 * `worktreeDirName` is the basename of the configured worktree directory
 * (default `.worktrees`). Passing it lets detection keep working when the
 * project overrides `dir` in `.pi/worktree.json`.
 */
export function detectWorktreeName(
  cwd: string,
  worktreeDirName = ".worktrees",
): string | null {
  const escaped = worktreeDirName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const m = cwd.match(new RegExp(`/${escaped}/([^/]+)`));
  return m ? m[1] : null;
}

/**
 * Cheaply discover the configured worktree directory basename by walking up
 * from `cwd` for the first `.pi/worktree.json`. Filesystem only (no git), so it
 * is safe to call on every session start. Returns `.worktrees` when no config
 * or no `dir` override is found.
 */
export function readConfigDirName(cwd: string): string {
  let dir = cwd;
  for (;;) {
    const cfgPath = join(dir, ".pi", "worktree.json");
    if (existsSync(cfgPath)) {
      try {
        const cfg = JSON.parse(
          readFileSync(cfgPath, "utf-8"),
        ) as WorktreeConfig;
        if (cfg.dir) return basename(expandHome(cfg.dir));
      } catch {
        // fall through to default
      }
      break;
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return ".worktrees";
}

// ---------------------------------------------------------------------------
// Config: project-level hooks
// ---------------------------------------------------------------------------

export interface WorktreeConfig {
  /** Directory to create worktrees in, relative to repo root. Default: ".worktrees" */
  dir?: string;
  /** Branch prefix. Default: "worktree/" */
  branchPrefix?: string;
  /** Carry session context into the new worktree by default (handoff + resume). Default: false */
  resume?: boolean;
  /** Shell commands to run after worktree creation (cwd = worktree). Each string is a separate step. */
  postCreate?: string[];
  /** Shell commands to run before worktree removal (cwd = worktree). */
  preRemove?: string[];
  /** Env files to symlink from main repo (glob-like basenames). Default: all gitignored .env* except .env.local */
  linkEnvFiles?: boolean;
}

export function loadConfig(repoRoot: string): WorktreeConfig {
  const configPath = join(repoRoot, ".pi", "worktree.json");
  if (existsSync(configPath)) {
    try {
      return JSON.parse(readFileSync(configPath, "utf-8"));
    } catch {
      return {};
    }
  }
  return {};
}

/** Expand a leading `~` or `~/` to the user's home directory. */
export function expandHome(p: string): string {
  if (p === "~") return homedir();
  if (p.startsWith("~/") || p.startsWith("~\\")) {
    return join(homedir(), p.slice(2));
  }
  return p;
}

export function getWorktreeDir(
  repoRoot: string,
  config: WorktreeConfig,
  dirOverride?: string,
): string {
  const dir = dirOverride ?? config.dir ?? ".worktrees";
  return resolve(repoRoot, expandHome(dir));
}

export function getBranchPrefix(config: WorktreeConfig): string {
  return config.branchPrefix ?? "worktree/";
}

/**
 * Resolve the branch name for a worktree. An explicit `branchOverride` is used
 * verbatim; otherwise the name is prefixed with the configured branch prefix.
 */
export function resolveBranchName(
  config: WorktreeConfig,
  name: string,
  branchOverride?: string,
): string {
  const override = branchOverride?.trim();
  if (override) return override;
  return `${getBranchPrefix(config)}${name}`;
}

// ---------------------------------------------------------------------------
// Command argument parsing
// ---------------------------------------------------------------------------

export interface CreateOptions {
  /** Worktree name (positional). */
  name?: string;
  /** Override the worktree parent directory for this invocation. */
  dir?: string;
  /** Exact branch name (bypasses the prefix). */
  branch?: string;
  /** Base ref to branch from. Default: HEAD. */
  base?: string;
  /** Carry session context into the new worktree (handoff + resume). */
  resume?: boolean;
}

/**
 * Parse `/worktree create` arguments: a positional name plus `--dir`,
 * `--branch`, `--base` (value flags) and `--resume` / `--no-resume` (boolean).
 * Both `--flag value` and `--flag=value` forms are accepted.
 *
 * Positional tokens are joined with a space so a name containing whitespace
 * stays a single (invalid) name rather than silently dropping tokens.
 */
export function parseCreateArgs(raw: string): CreateOptions {
  const tokens = (raw ?? "").trim().split(/\s+/).filter(Boolean);
  const opts: CreateOptions = {};
  const positionals: string[] = [];

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (!tok.startsWith("--")) {
      positionals.push(tok);
      continue;
    }
    const eq = tok.indexOf("=");
    const flag = eq >= 0 ? tok.slice(2, eq) : tok.slice(2);
    const inlineVal = eq >= 0 ? tok.slice(eq + 1) : undefined;
    const takeValue = (): string | undefined =>
      inlineVal ?? (i + 1 < tokens.length ? tokens[++i] : undefined);

    if (flag === "dir") {
      const v = takeValue();
      if (v) opts.dir = v;
    } else if (flag === "branch") {
      const v = takeValue();
      if (v) opts.branch = v;
    } else if (flag === "base") {
      const v = takeValue();
      if (v) opts.base = v;
    } else if (flag === "resume") {
      opts.resume = true;
    } else if (flag === "no-resume") {
      opts.resume = false;
    }
  }

  if (positionals.length > 0) opts.name = positionals.join(" ");
  return opts;
}

// ---------------------------------------------------------------------------
// Session context handoff (resume)
// ---------------------------------------------------------------------------

export const HANDOFF_FILENAME = "worktree-handoff.md";

interface TextLike {
  type: "text";
  text: string;
}

interface ToolCallLike {
  type: "toolCall";
  name: string;
  arguments: Record<string, unknown>;
}

function isTextContent(item: unknown): item is TextLike {
  return (
    typeof item === "object" &&
    item !== null &&
    (item as { type?: unknown }).type === "text" &&
    typeof (item as { text?: unknown }).text === "string"
  );
}

function isToolCall(item: unknown): item is ToolCallLike {
  return (
    typeof item === "object" &&
    item !== null &&
    (item as { type?: unknown }).type === "toolCall" &&
    typeof (item as { name?: unknown }).name === "string"
  );
}

function collectText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter(isTextContent)
    .map((c) => c.text)
    .join("");
}

export interface TaskContext {
  /** First user message — the original task framing. */
  task: string | null;
  /** Latest assistant text — the current state/plan. */
  latestState: string | null;
  /** Files touched via edit/write tool calls, in first-seen order. */
  editedFiles: string[];
}

/**
 * Extract a lightweight, cwd-agnostic task summary from session entries.
 * Deterministic (no LLM): first user message, last assistant message, and the
 * set of files touched through edit/write tool calls.
 */
export function extractTaskContext(entries: SessionEntry[]): TaskContext {
  let task: string | null = null;
  let latestState: string | null = null;
  const editedFiles: string[] = [];
  const seen = new Set<string>();

  for (const entry of entries) {
    if (entry.type !== "message") continue;
    const message = entry.message;
    if (message.role === "user") {
      const text = collectText(message.content).trim();
      if (text && task === null) task = text;
    } else if (message.role === "assistant") {
      const text = collectText(message.content).trim();
      if (text) latestState = text;
      if (Array.isArray(message.content)) {
        for (const item of message.content) {
          if (!isToolCall(item)) continue;
          if (item.name !== "edit" && item.name !== "write") continue;
          const raw = item.arguments.path ?? item.arguments.file_path;
          if (typeof raw === "string" && raw && !seen.has(raw)) {
            seen.add(raw);
            editedFiles.push(raw);
          }
        }
      }
    }
  }

  return { task, latestState, editedFiles: editedFiles.slice(0, 25) };
}

function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max).trimEnd()}\n\n…(truncated)`;
}

export interface HandoffParams extends TaskContext {
  originalCwd: string;
  worktreePath: string;
  branch: string;
  transcriptPath?: string;
}

/**
 * Render the worktree handoff document. The new (fresh) session reads this to
 * continue the task. It is written in cwd-agnostic terms and explicitly warns
 * that absolute paths from the previous checkout are stale.
 */
export function renderHandoffMarkdown(params: HandoffParams): string {
  const lines: string[] = [];
  lines.push("# Worktree handoff");
  lines.push("");
  lines.push(
    "You have moved into a fresh git worktree to continue an in-progress task.",
  );
  lines.push("");
  lines.push(`- Worktree (current root): ${params.worktreePath}`);
  lines.push(`- Branch: ${params.branch}`);
  lines.push(`- Original checkout: ${params.originalCwd}`);
  lines.push("");
  lines.push(
    "IMPORTANT: Treat the current working directory as the project root. " +
      `Any absolute paths under \`${params.originalCwd}\` from earlier work are ` +
      "stale — use paths relative to the current directory.",
  );
  lines.push("");
  lines.push("## Task");
  lines.push(
    params.task
      ? truncate(params.task, 1000)
      : "(no prior user message captured)",
  );
  lines.push("");
  lines.push("## Latest state / plan");
  lines.push(
    params.latestState
      ? truncate(params.latestState, 2000)
      : "(no prior assistant message captured)",
  );
  lines.push("");
  lines.push("## Files touched before the move");
  if (params.editedFiles.length > 0) {
    for (const file of params.editedFiles) lines.push(`- ${file}`);
  } else {
    lines.push("(none recorded)");
  }
  if (params.transcriptPath) {
    lines.push("");
    lines.push("## Full prior transcript (optional)");
    lines.push(
      `Read only if you need more detail than the summary above:\n\`${params.transcriptPath}\`\n` +
        "Treat its absolute paths as stale.",
    );
  }
  lines.push("");
  return lines.join("\n");
}

/** Build the auto-submitted first message that points the new session at the handoff. */
export function buildResumeInitialMessage(handoffRelPath: string): string {
  return (
    `Continue the in-progress task in this worktree. Read \`${handoffRelPath}\` for ` +
    "context (task, current state, files touched, and the original checkout path), " +
    "then carry on. Treat this directory as the project root; absolute paths from " +
    "the previous checkout are stale."
  );
}

/** Single-quote a string for safe literal use inside a POSIX shell command. */
export function shQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

// ---------------------------------------------------------------------------
// Extension
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Relaunch helper
// ---------------------------------------------------------------------------

/**
 * Relaunch pi in `worktreePath` by injecting `cd <path> && pi [message]` into
 * the current terminal pane via cmux or tmux.
 *
 * Reliability notes (these were all bugs in the original implementation):
 *  - Wait for THIS pi process to actually exit before sending keys, instead of
 *    a blind `sleep 0.3` that raced pi's TUI teardown. Keys sent while pi still
 *    owns the pane in raw mode are swallowed.
 *  - Target the originating pane explicitly ($TMUX_PANE / surface id) so the
 *    keys cannot land in another active pane.
 *  - Send the command text with `send-keys -l` (literal) then a SEPARATE Enter
 *    key, instead of relying on a trailing "\n" character to submit. A literal
 *    line-feed is not a reliable Enter and often leaves the command unsubmitted.
 *  - Pass dynamic values as positional args ($1..$3) to `bash -c`, never
 *    interpolated into the script body, so paths/messages with spaces are safe.
 *
 * Returns true if a relaunch was scheduled, false if not in a known multiplexer.
 */
function relaunchInPlace(
  worktreePath: string,
  options: { initialMessage?: string } = {},
): boolean {
  const message = options.initialMessage?.trim();
  const typedCmd = `cd ${shQuote(worktreePath)} && pi${message ? ` ${shQuote(message)}` : ""}`;
  const parentPid = String(process.pid);

  const surfaceId = process.env.CMUX_SURFACE_ID;
  const inTmux = !!process.env.TMUX;

  let script: string;
  let args: string[];

  if (surfaceId) {
    script = `
      parent="$1"; surface="$2"; cmd="$3"
      while kill -0 "$parent" 2>/dev/null; do sleep 0.05; done
      sleep 0.15
      cmux send --surface "$surface" "$cmd"
      cmux send --surface "$surface" $'\\r'
    `;
    args = [
      "-c",
      script,
      "pi-worktree-relaunch",
      parentPid,
      surfaceId,
      typedCmd,
    ];
  } else if (inTmux) {
    const target = process.env.TMUX_PANE ?? "";
    script = `
      parent="$1"; target="$2"; cmd="$3"
      while kill -0 "$parent" 2>/dev/null; do sleep 0.05; done
      sleep 0.15
      if [ -n "$target" ]; then
        tmux send-keys -t "$target" -l -- "$cmd"
        tmux send-keys -t "$target" Enter
      else
        tmux send-keys -l -- "$cmd"
        tmux send-keys Enter
      fi
    `;
    args = ["-c", script, "pi-worktree-relaunch", parentPid, target, typedCmd];
  } else {
    return false;
  }

  // Detached + unref so the waiter outlives pi's shutdown.
  const child = spawn("bash", args, { detached: true, stdio: "ignore" });
  child.unref();

  return true;
}

// ---------------------------------------------------------------------------
// Extension
// ---------------------------------------------------------------------------

export default function (pi: ExtensionAPI) {
  let worktreeName: string | null = null;
  let activeBranch: string | null = null;

  // --- Register flags ---
  pi.registerFlag("worktree", {
    description:
      "Create or reuse a git worktree and work inside it. Optionally specify a name.",
    type: "string",
  });
  pi.registerFlag("worktree-dir", {
    description:
      "Directory to create the worktree in (overrides the configured dir).",
    type: "string",
  });
  pi.registerFlag("worktree-branch", {
    description: "Exact branch name for the worktree (bypasses the prefix).",
    type: "string",
  });
  pi.registerFlag("worktree-base", {
    description: "Base ref to branch the worktree from. Default: HEAD.",
    type: "string",
  });

  // --- Auto-detect worktree from cwd, or handle --worktree flag ---
  pi.on("session_start", async (_event, ctx) => {
    // Check --worktree flag first
    const flagValue = pi.getFlag("worktree") as string | boolean | undefined;

    if (flagValue !== undefined && flagValue !== false) {
      // --worktree was passed (with or without a name)
      const name =
        typeof flagValue === "string" && flagValue.length > 0
          ? flagValue
          : generateName();

      try {
        const repoRoot = await getRepoRoot(pi);
        const config = loadConfig(repoRoot);
        const dirFlag = flagString(pi.getFlag("worktree-dir"));
        const plan = planWorktree(repoRoot, config, name, {
          dir: dirFlag,
          branch: flagString(pi.getFlag("worktree-branch")),
          base: flagString(pi.getFlag("worktree-base")),
        });

        // Check if worktree already exists
        const exists = existsSync(plan.worktreePath);
        if (!exists) {
          // Create the worktree
          ctx.ui.setStatus("worktree", `⏳ Creating worktree "${name}"...`);
          await createWorktree(pi, ctx, plan);
          ctx.ui.setStatus("worktree", `🌿 ${name}`);
        } else {
          ctx.ui.setStatus("worktree", `🌿 ${name} (existing)`);
        }

        const dirName = basename(getWorktreeDir(repoRoot, config, dirFlag));
        const detected = detectWorktreeName(ctx.cwd, dirName);
        if (detected === name) {
          // Already running inside the worktree — nothing to do
          worktreeName = name;
          activeBranch = plan.branch;
          pi.setSessionName(`wt:${name}`);
        } else {
          // Tools are bound to the original cwd; must relaunch pi in the
          // worktree directory so all tools resolve paths correctly.
          const relaunched = relaunchInPlace(plan.worktreePath);
          if (!relaunched) {
            ctx.ui.notify(
              `✅ Worktree "${name}" ready.\n` +
                `   Path: ${plan.worktreePath}\n` +
                `   Branch: ${plan.branch}\n` +
                `   Start PI there: cd ${plan.worktreePath} && pi`,
              "info",
            );
          }
          ctx.ui.setStatus("worktree", undefined);
          if (relaunched) {
            ctx.shutdown();
          }
          return;
        }
      } catch (err) {
        ctx.ui.setStatus("worktree", undefined);
        ctx.ui.notify(
          `Failed to set up worktree: ${(err as Error).message}`,
          "error",
        );
        return;
      }
    } else {
      // Auto-detect from cwd (config-dir aware)
      worktreeName = detectWorktreeName(ctx.cwd, readConfigDirName(ctx.cwd));
    }

    if (worktreeName) {
      pi.setSessionName(`wt:${worktreeName}`);
      ctx.ui.setStatus("worktree", `🌿 ${worktreeName}`);
      if (!activeBranch) {
        activeBranch = await currentBranch(pi);
      }
    }
  });

  // --- Inject worktree context into system prompt ---
  pi.on("before_agent_start", async (event) => {
    if (!worktreeName) return;

    const branchLine = activeBranch ? `\nBranch: ${activeBranch}` : "";
    return {
      systemPrompt:
        event.systemPrompt +
        `\n\n## Active Worktree\n` +
        `You are working in git worktree "${worktreeName}".\n` +
        `The current directory is the worktree root. All tools resolve paths relative to it.${branchLine}\n` +
        `Commit your work to this branch when done.`,
    };
  });

  // --- Commands ---
  // Main command with subcommands
  pi.registerCommand("worktree", {
    description:
      "Git worktree management. Usage: /worktree [name], /worktree create [name], /worktree destroy <name>, /worktree list",
    handler: async (args, ctx) => {
      const parts = (args ?? "").trim().split(/\s+/);
      const sub = parts[0] || "";
      const subArg = parts.slice(1).join(" ").trim();

      switch (sub) {
        case "create":
        case "new":
          return handleCreate(subArg, ctx);
        case "destroy":
        case "remove":
        case "rm":
          return handleDestroy(subArg, ctx);
        case "list":
        case "ls":
          return handleList(ctx);
        case "help":
          ctx.ui.notify(
            "Usage:\n" +
              "  /worktree [name]         — Create a new worktree (auto-generates name if omitted)\n" +
              "  /worktree create [name]  — Same as above\n" +
              "  /worktree destroy <name> — Destroy a worktree\n" +
              "  /worktree list           — List all worktrees\n" +
              "  /worktree help           — Show this help\n" +
              "\n" +
              "Create flags:\n" +
              "  --dir <path>     Override the worktree parent directory\n" +
              "  --branch <name>  Exact branch name (bypasses the prefix)\n" +
              "  --base <ref>     Base ref to branch from (default: HEAD)\n" +
              "  --resume         Carry session context into the new worktree\n" +
              "\n" +
              "Shortcuts: /worktree-create, /worktree-destroy, /worktree-list",
            "info",
          );
          return;
        default:
          // No subcommand or unrecognized word → treat as name for create
          return handleCreate(args?.trim() || "", ctx);
      }
    },
  });

  // Shortcut commands
  pi.registerCommand("worktree-create", {
    description: "Create a new git worktree (shortcut for /worktree create)",
    handler: async (args, ctx) => handleCreate(args?.trim() || "", ctx),
  });

  pi.registerCommand("worktree-destroy", {
    description: "Destroy a git worktree (shortcut for /worktree destroy)",
    handler: async (args, ctx) => handleDestroy(args?.trim() || "", ctx),
  });

  pi.registerCommand("worktree-list", {
    description: "List all git worktrees (shortcut for /worktree list)",
    handler: async (_args, ctx) => handleList(ctx),
  });

  // --- Create handler ---
  async function handleCreate(rawArgs: string, ctx: ExtensionCommandContext) {
    const opts = parseCreateArgs(rawArgs);
    const name = opts.name || generateName();
    if (!/^[a-zA-Z0-9_-]+$/.test(name)) {
      ctx.ui.notify(
        "Name must be alphanumeric with hyphens/underscores only",
        "error",
      );
      return;
    }

    try {
      const repoRoot = await getRepoRoot(pi);
      const config = loadConfig(repoRoot);
      const plan = planWorktree(repoRoot, config, name, opts);

      await createWorktree(pi, ctx, plan);

      const resume = opts.resume ?? config.resume ?? false;
      const initialMessage = resume ? writeHandoff(ctx, plan) : undefined;

      // Tools are bound to the original cwd; must relaunch pi in the
      // worktree directory so all tools resolve paths correctly.
      const relaunched = relaunchInPlace(plan.worktreePath, { initialMessage });
      if (!relaunched) {
        const handoffLine =
          resume && initialMessage
            ? `\n   Handoff: ${join(plan.worktreePath, ".pi", HANDOFF_FILENAME)}`
            : "";
        ctx.ui.notify(
          `✅ Worktree "${name}" ready\n` +
            `   Path:   ${plan.worktreePath}\n` +
            `   Branch: ${plan.branch}\n` +
            `   Start PI: cd ${plan.worktreePath} && pi${handoffLine}`,
          "info",
        );
      }
      if (relaunched) {
        ctx.shutdown();
      }
    } catch (err) {
      ctx.ui.setStatus("worktree", undefined);
      ctx.ui.notify(
        `Failed to create worktree: ${(err as Error).message}`,
        "error",
      );
    }
  }

  // --- Destroy handler ---
  async function handleDestroy(name: string, ctx: ExtensionCommandContext) {
    if (!name) {
      ctx.ui.notify("Usage: /worktree destroy <name>", "error");
      return;
    }

    try {
      const repoRoot = await getRepoRoot(pi);
      const config = loadConfig(repoRoot);
      const wtDir = getWorktreeDir(repoRoot, config);
      const worktreePath = join(wtDir, name);
      const branch = `${getBranchPrefix(config)}${name}`;

      if (!existsSync(worktreePath)) {
        ctx.ui.notify(
          `Worktree "${name}" does not exist at ${worktreePath}`,
          "error",
        );
        return;
      }

      const ok = await ctx.ui.confirm(
        "Destroy worktree?",
        `This will remove ${worktreePath} and delete branch ${branch}.`,
      );
      if (!ok) return;

      const step = (msg: string) => ctx.ui.setStatus("worktree", msg);

      // Pre-remove hooks
      if (config.preRemove?.length) {
        step("⏳ Running pre-remove hooks...");
        for (const cmd of config.preRemove) {
          await pi.exec("bash", ["-c", cmd], { timeout: 30_000 });
        }
      }

      // Remove worktree
      step("⏳ Removing git worktree...");
      const _rmResult = await pi.exec(
        "bash",
        [
          "-c",
          `
        cd "${repoRoot}"
        git worktree remove --force "${worktreePath}" 2>&1 || {
          rm -rf "${worktreePath}" 2>&1 || true
          git worktree prune 2>&1 || true
        }
      `,
        ],
        { timeout: 10_000 },
      );

      // Delete branch
      step("⏳ Deleting branch...");
      await pi.exec(
        "bash",
        [
          "-c",
          `cd "${repoRoot}" && git branch -D "${branch}" 2>/dev/null || true`,
        ],
        { timeout: 5_000 },
      );

      step("");
      ctx.ui.notify(
        `✅ Worktree "${name}" destroyed\n` +
          `   Path:   ${worktreePath} (removed)\n` +
          `   Branch: ${branch} (deleted)`,
        "info",
      );
    } catch (err) {
      ctx.ui.setStatus("worktree", undefined);
      ctx.ui.notify(
        `Failed to destroy worktree: ${(err as Error).message}`,
        "error",
      );
    }
  }

  // --- List handler ---
  async function handleList(ctx: ExtensionCommandContext) {
    const result = await pi.exec("git", ["worktree", "list"], {
      timeout: 5_000,
    });
    if (result.code !== 0) {
      ctx.ui.notify("Failed to list worktrees", "error");
      return;
    }
    ctx.ui.notify(result.stdout.trim() || "No worktrees", "info");
  }
}

// ---------------------------------------------------------------------------
// Core: create worktree
// ---------------------------------------------------------------------------

export interface WorktreePlan {
  repoRoot: string;
  name: string;
  config: WorktreeConfig;
  worktreePath: string;
  branch: string;
  base: string;
}

/** Resolve all create-time inputs (dir/branch/base overrides) into a plan. */
export function planWorktree(
  repoRoot: string,
  config: WorktreeConfig,
  name: string,
  opts: { dir?: string; branch?: string; base?: string } = {},
): WorktreePlan {
  const wtDir = getWorktreeDir(repoRoot, config, opts.dir);
  return {
    repoRoot,
    name,
    config,
    worktreePath: join(wtDir, name),
    branch: resolveBranchName(config, name, opts.branch),
    base: opts.base?.trim() || "HEAD",
  };
}

/**
 * Build a session handoff document in the new worktree and return the
 * auto-submit message that points the fresh session at it. Best-effort: on any
 * failure, returns undefined so the relaunch falls back to a plain (no-context)
 * start.
 */
function writeHandoff(
  ctx: ExtensionCommandContext,
  plan: WorktreePlan,
): string | undefined {
  try {
    const taskCtx = extractTaskContext(ctx.sessionManager.getEntries());
    const markdown = renderHandoffMarkdown({
      ...taskCtx,
      originalCwd: ctx.cwd,
      worktreePath: plan.worktreePath,
      branch: plan.branch,
      transcriptPath: ctx.sessionManager.getSessionFile(),
    });
    const piDir = join(plan.worktreePath, ".pi");
    mkdirSync(piDir, { recursive: true });
    writeFileSync(join(piDir, HANDOFF_FILENAME), markdown, "utf-8");
    return buildResumeInitialMessage(`./.pi/${HANDOFF_FILENAME}`);
  } catch {
    return undefined;
  }
}

async function createWorktree(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  plan: WorktreePlan,
) {
  const { repoRoot, worktreePath, branch, base, config } = plan;

  const step = (msg: string) => ctx.ui.setStatus("worktree", msg);
  const run = async (cmd: string, timeout = 30_000) => {
    const r = await pi.exec("bash", ["-c", cmd], { timeout });
    if (r.code !== 0) throw new Error(r.stderr || `Command failed: ${cmd}`);
    return r;
  };

  // 1. Git worktree
  step(`⏳ Creating git worktree (${branch})...`);
  await run(`
    cd "${repoRoot}"
    [ -d "${worktreePath}" ] && git worktree remove --force "${worktreePath}" 2>/dev/null || true
    git show-ref --verify --quiet "refs/heads/${branch}" 2>/dev/null && git branch -D "${branch}" 2>/dev/null || true
    git worktree add -b "${branch}" "${worktreePath}" "${base}"
  `);

  // 2. Link env files
  if (config.linkEnvFiles !== false) {
    step("⏳ Linking env files...");
    await run(`
      cd "${repoRoot}"
      for f in .env*; do
        [ -f "$f" ] || continue
        [ "$f" = ".env.local" ] && continue
        git check-ignore -q "$f" 2>/dev/null || continue
        ln -sf "${repoRoot}/$f" "${worktreePath}/$f"
      done
    `);
  }

  // 3. Post-create hooks
  if (config.postCreate?.length) {
    for (let i = 0; i < config.postCreate.length; i++) {
      const cmd = config.postCreate[i];
      step(
        `⏳ Post-create [${i + 1}/${config.postCreate.length}]: ${cmd.slice(0, 60)}...`,
      );
      await pi.exec("bash", ["-c", `cd "${worktreePath}" && ${cmd}`], {
        timeout: 120_000,
      });
    }
  }

  step("");
}
