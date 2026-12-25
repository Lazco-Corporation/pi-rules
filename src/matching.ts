import os from "node:os";
import path from "node:path";
import picomatch from "picomatch";
import type { ToolCallEvent } from "@earendil-works/pi-coding-agent";
import type { BashCommand } from "./bash.ts";
import type { Rule, RuleToolName } from "./types.ts";

const FILE_TOOLS = new Set(["read", "edit", "write"]);

/** Options that take the next word as their value and can stand before a subcommand. */
const VALUE_OPTIONS_BEFORE_SUBCOMMAND = new Map<string, Set<string>>([
  ["git", new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--config-env"])],
  ["gh", new Set(["-R", "--repo"])],
  ["kubectl", new Set(["-n", "--namespace", "--context", "--kubeconfig", "--cluster", "--user", "-s", "--server"])],
  ["docker", new Set(["-H", "--host", "--context", "-c", "--config", "-l", "--log-level"])],
  ["npm", new Set(["--prefix", "-C", "-w", "--workspace"])],
  ["pnpm", new Set(["--dir", "-C", "--filter", "-F"])],
  ["bun", new Set(["--cwd", "--filter", "-F"])],
]);

/** A file that a tool call reads or changes. */
export interface ToolTarget {
  /** Absolute path with `/` separators. */
  absolutePath: string;
  /** Path relative to the working directory, only when the file is inside it. */
  relativePath?: string;
}

export function extractTarget(event: ToolCallEvent, cwd: string, home = os.homedir()): ToolTarget | undefined {
  if (!FILE_TOOLS.has(event.toolName)) return undefined;
  const rawPath = (event.input as { path?: unknown }).path;
  if (typeof rawPath !== "string" || rawPath.trim().length === 0) return undefined;
  const withoutAt = rawPath.startsWith("@") ? rawPath.slice(1) : rawPath;
  return resolveTarget(withoutAt, cwd, home);
}

/** Resolve a path that a command names in `base`. `relativePath` is still relative to the working directory. */
export function resolveTarget(rawPath: string, cwd: string, home = os.homedir(), base = cwd): ToolTarget {
  const expanded = rawPath === "~" || rawPath.startsWith("~/") ? path.join(home, rawPath.slice(1)) : rawPath;
  const absolutePath = path.resolve(base, expanded);
  const relativePath = pathInside(cwd, absolutePath);
  return relativePath === undefined
    ? { absolutePath: toPosixPath(absolutePath) }
    : { absolutePath: toPosixPath(absolutePath), relativePath };
}

/** The text that the injection message shows for a target. */
export function targetLabel(target: ToolTarget): string {
  return target.relativePath ?? target.absolutePath;
}

/**
 * A project rule applies only inside its project, and its globs are relative to it.
 * A user rule applies to any file. Its globs can be absolute (`/…`), start at the home directory (`~/…`),
 * or be relative: a relative glob matches the path inside the working directory or the absolute path.
 */
export function ruleAppliesToTarget(rule: Rule, target: ToolTarget, home = os.homedir()): boolean {
  if (rule.scope === "repo") {
    const projectPath = rule.projectRoot === undefined ? undefined : pathInside(rule.projectRoot, target.absolutePath);
    if (projectPath === undefined) return false;
    return !rule.paths || rule.paths.some((pattern) => isMatch(projectPath, normalizePattern(pattern)));
  }
  if (!rule.paths) return true;
  return rule.paths.some((pattern) => userPatternMatches(normalizePattern(pattern), target, home));
}

/** A rule with only `commands` waits for a command, so a file never loads it. */
export function hasFileTrigger(rule: Rule): boolean {
  return rule.commands === undefined || rule.paths !== undefined || rule.events !== undefined;
}

/** The first `commands` entry of the rule that the command matches. A project rule needs a command that runs in its project. */
export function matchingCommand(rule: Rule, command: BashCommand): string | undefined {
  if (!rule.commands) return undefined;
  if (rule.projectRoot !== undefined) {
    const directory = path.resolve(command.directory);
    if (directory !== path.resolve(rule.projectRoot) && pathInside(rule.projectRoot, directory) === undefined) return undefined;
  }
  return rule.commands.find((pattern) => startsWithCommand(command.words, pattern.split(/\s+/)));
}

/** True when the command starts with the words of the pattern. Options between them do not count, so `git -C dir commit` starts with `git commit`. */
function startsWithCommand(words: string[], pattern: string[]): boolean {
  const name = path.basename(words[0] ?? "");
  if (name !== pattern[0]) return false;
  const valueOptions = VALUE_OPTIONS_BEFORE_SUBCOMMAND.get(name);
  let index = 1;
  for (const expected of pattern.slice(1)) {
    while (words[index] !== expected && words[index]?.startsWith("-")) index += valueOptions?.has(words[index] ?? "") ? 2 : 1;
    if (words[index] !== expected) return false;
    index++;
  }
  return true;
}

export function ruleMatchesToolCallEvent(rule: Rule, toolName: string): boolean {
  return !rule.events || rule.events.tool_call.some((name) => name === toolName);
}

/** How a tool call touches a file. A `bash` change can be an edit or a write, so it matches both. */
export type FileAccess = RuleToolName | "change";

export function accessMatchesEvents(rule: Rule, access: FileAccess): boolean {
  if (access === "change") return ruleMatchesToolCallEvent(rule, "edit") || ruleMatchesToolCallEvent(rule, "write");
  return ruleMatchesToolCallEvent(rule, access);
}

function userPatternMatches(normalized: string, target: ToolTarget, home: string): boolean {
  if (normalized.startsWith("/")) return isMatch(target.absolutePath, normalized);
  if (normalized.startsWith("~/")) {
    // Compare in `~/` form, so glob characters in the home path cannot change the pattern.
    const homePrefix = `${toPosixPath(home)}/`;
    if (!target.absolutePath.startsWith(homePrefix)) return false;
    return isMatch(`~/${target.absolutePath.slice(homePrefix.length)}`, normalized);
  }
  if (target.relativePath !== undefined && isMatch(target.relativePath, normalized)) return true;
  return isMatch(target.absolutePath.replace(/^\//, ""), normalized);
}

function normalizePattern(pattern: string): string {
  return toPosixPath(pattern).replace(/^\.\//, "");
}

/** The path of `absolutePath` inside `directory`, with `/` separators, or `undefined` when it is outside. */
export function pathInside(directory: string, absolutePath: string): string | undefined {
  const relativePath = path.relative(directory, absolutePath);
  if (relativePath.length === 0 || relativePath === ".." || relativePath.startsWith(`..${path.sep}`) || path.isAbsolute(relativePath)) {
    return undefined;
  }
  return toPosixPath(relativePath);
}

function isMatch(candidate: string, pattern: string): boolean {
  return picomatch.isMatch(candidate, pattern, { dot: true });
}

function toPosixPath(value: string): string {
  return value.split(path.sep).join("/");
}
