import { randomUUID } from "node:crypto";
import { access, readFile } from "node:fs/promises";
import {
  stripFrontmatter,
  type ExtensionAPI,
  type ExtensionContext,
  type Skill,
  type ToolCallEvent,
} from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { DEFAULT_RULE_SOURCES, discoverRules, loadRuleConfig, standardRuleDirectories, type RuleSource } from "./discovery.ts";
import { extractBashTargets, type BashCommand } from "./bash.ts";
import {
  accessMatchesEvents,
  extractTarget,
  hasFileTrigger,
  matchingCommand,
  pathInside,
  ruleAppliesToTarget,
  targetLabel,
  type FileAccess,
  type ToolTarget,
} from "./matching.ts";
import { OtherProjects, type OtherProjectRules } from "./projects.ts";
import { addInjection, collectInjectedState, CUSTOM_MESSAGE_TYPE, type InjectedState } from "./state.ts";
import type { DueRule, PendingRule, RemovedRule, Rule, RuleInjectionDetails, RuleToolName } from "./types.ts";

export { CUSTOM_MESSAGE_TYPE };

export interface RuleInjection {
  customType: typeof CUSTOM_MESSAGE_TYPE;
  content: string;
  display: true;
  details: RuleInjectionDetails;
}

export function makeExtension(options: { otherProjects?: () => OtherProjects } = {}) {
  return (pi: ExtensionAPI): void => {
    const otherProjects = options.otherProjects?.() ?? new OtherProjects();
    let config: { enabled: boolean; sources: RuleSource[] } = { enabled: true, sources: DEFAULT_RULE_SOURCES };
    let rules: Rule[] = [];
    let reportWarning = (message: string): void => {
      process.stderr.write(`${message}\n`);
    };
    const availableSkills = new Map<string, Skill>();
    // Matches from the tool calls of the current turn. They load when the turn ends.
    const pendingRules = new Map<string, PendingRule>();
    // Injections sent with pi.sendMessage that pi has not written to the session yet.
    const inFlight = new Map<string, RuleInjectionDetails>();
    // Building the projection walks the whole branch, and parallel tool calls share one leaf.
    let cachedBranch: { leafId: string | null; state: InjectedState } | undefined;

    pi.registerMessageRenderer<RuleInjectionDetails>(CUSTOM_MESSAGE_TYPE, (message, { expanded }, theme) => {
      const details = message.details;
      const updated = new Set(details?.updated ?? []);
      const sourceLines = (details?.sources ?? ["(unknown)"])
        .map((source) => `↳ ${source}${updated.has(source) ? " (updated)" : ""}`)
        .join("\n");
      const skillLines = (details?.skills ?? []).map((skill) => `↳ ${skill}`).join("\n");
      const removedLines = (details?.removed ?? []).map((rule) => `↳ ${rule.label}`).join("\n");
      const summary = [
        sourceLines ? `Loaded rules:\n${sourceLines}` : "",
        skillLines ? `Loaded skills:\n${skillLines}` : "",
        removedLines ? `Removed rules:\n${removedLines}` : "",
      ]
        .filter(Boolean)
        .join("\n");
      if (!expanded) {
        return new Text(theme.fg("muted", summary), 0, 0);
      }

      const targetLines = details?.sources
        .map((source) => {
          const targets = details.targets[source] ?? [];
          if (targets.length > 0) return `${source} → ${targets.join(", ")}`;
          return `${source} → ${updated.has(source) ? "updated" : "unconditional"}`;
        })
        .join("\n");
      const content = typeof message.content === "string" ? message.content : JSON.stringify(message.content, null, 2);
      return new Text(`${theme.fg("accent", summary)}\n\n${theme.fg("dim", targetLines ?? "")}\n\n${content}`, 0, 0);
    });

    const reloadConfig = async (cwd: string): Promise<void> => {
      const result = await loadRuleConfig(cwd);
      config = { enabled: result.enabled, sources: result.sources };
      if (result.diagnostic) {
        reportWarning(`[pi-rules] invalid config ${result.diagnostic.sourceLabel}: ${result.diagnostic.reason}`);
      }
    };

    const reloadRules = async (cwd: string): Promise<Rule[]> => {
      const discovery = await discoverRules(cwd, { sources: config.sources });
      for (const diagnostic of discovery.diagnostics) {
        reportWarning(`[pi-rules] skipped ${diagnostic.sourceLabel}: ${diagnostic.reason}`);
      }
      return discovery.rules;
    };

    const withInFlight = (base: InjectedState): InjectedState => {
      for (const injectionId of base.injectionIds) inFlight.delete(injectionId);
      if (inFlight.size === 0) return base;
      const merged: InjectedState = {
        rules: new Map(base.rules),
        skills: new Set(base.skills),
        injectionIds: new Set(base.injectionIds),
      };
      for (const details of inFlight.values()) addInjection(merged, details);
      return merged;
    };

    const branchState = (ctx: ExtensionContext): InjectedState => {
      const leafId = ctx.sessionManager.getLeafId();
      if (cachedBranch?.leafId !== leafId) {
        cachedBranch = { leafId, state: collectInjectedState(ctx.sessionManager.buildSessionProjection().entries) };
      }
      return withInFlight(cachedBranch.state);
    };

    /**
     * Takes the matches of this turn, and adds every unconditional rule that the model does not have,
     * every rule whose file changed after the model got it, and every rule whose file is gone.
     */
    const takeDueRules = async (state: InjectedState, cwd: string): Promise<{ due: DueRule[]; removed: RemovedRule[] }> => {
      // A rule file can change between the tool call and the end of the turn, so take the newest version.
      const known = [...rules, ...otherProjects.knownRules()];
      const current = new Map(known.map((rule) => [rule.id, rule]));
      const due: DueRule[] = [];
      for (const entry of pendingRules.values()) {
        const rule = current.get(entry.rule.id);
        if (rule && !state.rules.has(rule.id)) due.push({ rule, targets: entry.targets, updated: false });
      }
      pendingRules.clear();
      for (const rule of current.values()) {
        if (due.some((entry) => entry.rule.id === rule.id)) continue;
        const injected = state.rules.get(rule.id);
        if (injected) {
          if (injected.hash !== rule.hash) due.push({ rule, targets: new Set<string>(), updated: true });
        } else if (!isScoped(rule) && rules.includes(rule)) {
          // Rules without `paths` of another project load only with a file of that project.
          due.push({ rule, targets: new Set<string>(), updated: false });
        }
      }
      // The rule id is the path of its file.
      // The rule id is the path of its file. A rule of the working project or the user is gone when discovery
      // no longer finds it. A rule of another project is gone only with its file, because this session may not have read that project yet.
      const workingDirectories = standardRuleDirectories(cwd);
      const removed: RemovedRule[] = [];
      for (const [id, injected] of state.rules) {
        if (current.has(id) && (await fileExists(id))) continue;
        const working = workingDirectories.some((directory) => pathInside(directory, id) !== undefined);
        if (working ? !rules.some((rule) => rule.id === id) : !(await fileExists(id))) removed.push({ id, label: injected.label });
      }
      return { due, removed };
    };

    const buildInjection = async (
      { due, removed }: { due: DueRule[]; removed: RemovedRule[] },
      state: InjectedState,
    ): Promise<RuleInjection | undefined> => {
      if (due.length === 0 && removed.length === 0) return undefined;
      const skillBlocks = await loadSkillBlocks(due, availableSkills, state.skills, reportWarning);
      return createInjection(due, skillBlocks, removed);
    };

    pi.on("session_start", async (_event, ctx) => {
      reportWarning = ctx.hasUI
        ? (message) => ctx.ui.notify(message, "warning")
        : (message) => process.stderr.write(`${message}\n`);
      await reloadConfig(ctx.cwd);
      rules = config.enabled ? await reloadRules(ctx.cwd) : [];
      availableSkills.clear();
      pendingRules.clear();
      inFlight.clear();
      otherProjects.clear();
      cachedBranch = undefined;
    });

    pi.on("session_tree", () => {
      pendingRules.clear();
    });

    pi.on("before_agent_start", async (event, ctx) => {
      availableSkills.clear();
      for (const skill of event.systemPromptOptions?.skills ?? []) availableSkills.set(skill.name, skill);
      if (!config.enabled) return;
      rules = await reloadRules(ctx.cwd);
      const state = branchState(ctx);
      const injection = await buildInjection(await takeDueRules(state, ctx.cwd), state);
      if (!injection) return;
      return { message: injection };
    });

    pi.on("tool_call", async (event, ctx) => {
      if (!config.enabled) return;
      const { accesses, commands } = await inspectToolCall(event, ctx.cwd);
      if (accesses.length === 0 && commands.length === 0) return;
      rules = await reloadRules(ctx.cwd);
      const state = branchState(ctx);

      // Several targets of one call can share a project. Read its rules once.
      const discoveredThisCall = new Map<string, Promise<OtherProjectRules>>();
      let shouldBlock = false;
      const addPending = (rule: Rule, target: string | undefined): void => {
        const pending = pendingRules.get(rule.id) ?? { rule, targets: new Set<string>() };
        if (target !== undefined) pending.targets.add(target);
        pendingRules.set(rule.id, pending);
      };

      // A worktree holds a copy of each rule file of its project, under another path. The model gets each text once.
      const withoutCopy = (candidate: Rule): Rule | undefined => {
        if (rules.includes(candidate)) return candidate;
        const hasSameText = (rule: Rule) => rule.hash === candidate.hash;
        // A rule of this session, or a rule that waits for the end of this turn, stands in for the copy. So a change still pauses until the text loads.
        const standIn = rules.find(hasSameText) ?? [...pendingRules.values()].map((pending) => pending.rule).find(hasSameText);
        if (standIn) return standIn;
        return [...state.rules.values()].some((injected) => injected.hash === candidate.hash) ? undefined : candidate;
      };

      for (const rule of rules) {
        if (state.rules.has(rule.id)) continue;
        for (const command of commands) {
          const matched = matchingCommand(rule, command);
          if (matched === undefined) continue;
          if (rule.timing !== "after") shouldBlock = true;
          addPending(rule, `$ ${matched}`);
        }
      }
      for (const { target, access } of accesses) {
        const label = targetLabel(target);
        const other = await otherProjects.rulesFor(target.absolutePath, ctx.cwd, config.sources, discoveredThisCall);
        for (const diagnostic of other.diagnostics) {
          reportWarning(`[pi-rules] skipped ${diagnostic.sourceLabel}: ${diagnostic.reason}`);
        }
        for (const candidate of [...rules, ...other.rules]) {
          if (!hasFileTrigger(candidate) || !ruleAppliesToTarget(candidate, target)) continue;
          if (!accessMatchesEvents(candidate, access)) continue;
          const rule = withoutCopy(candidate);
          if (!rule || state.rules.has(rule.id)) continue;
          if (access !== "read" && rule.timing !== "after") shouldBlock = true;
          // Show the file for a scoped rule, and for any rule of another project.
          const showTarget = isScoped(rule) || !rules.includes(rule);
          addPending(rule, showTarget ? label : undefined);
        }
      }
      if (!shouldBlock) return;

      // Reads and `timing: after` rules load before the next model call. Other edits and writes pause, because their arguments are already final.
      return { block: true, reason: `[pi-rules] Tool \`${event.toolName}\` paused so Pi can load matching rules. Review them, adjust the change if needed, then retry.` };
    });

    pi.on("turn_end", async (event, ctx) => {
      if (!config.enabled) {
        pendingRules.clear();
        return;
      }
      rules = await reloadRules(ctx.cwd);
      // The preview already holds the entries that earlier handlers proposed for this boundary.
      const state = withInFlight(collectInjectedState(event.context.contextEntries, event.context.pendingMessages));
      const injection = await buildInjection(await takeDueRules(state, ctx.cwd), state);
      if (!injection) return;
      return { entries: [...event.entries, { type: "custom_message", ...injection }] };
    });

    pi.on("session_compact", async (_event, ctx) => {
      pendingRules.clear();
      await reloadConfig(ctx.cwd);
      if (!config.enabled) {
        rules = [];
        return;
      }
      rules = await reloadRules(ctx.cwd);
      // A compaction that retries the turn makes a model call before any turn boundary, so restore the rules now.
      const state = branchState(ctx);
      const injection = await buildInjection(await takeDueRules(state, ctx.cwd), state);
      if (!injection) return;
      inFlight.set(injection.details.injectionId, injection.details);
      pi.sendMessage(injection);
    });

    pi.on("agent_settled", () => {
      // By now pi has written every queued message or dropped it.
      inFlight.clear();
    });
  };
}

interface ToolCallContent {
  /** The files that the call reads or changes. */
  accesses: Array<{ target: ToolTarget; access: FileAccess }>;
  /** The simple commands of a `bash` call. */
  commands: BashCommand[];
}

async function inspectToolCall(event: ToolCallEvent, cwd: string): Promise<ToolCallContent> {
  if (event.toolName === "bash") {
    const command = (event.input as { command?: unknown }).command;
    if (typeof command !== "string") return { accesses: [], commands: [] };
    const { commands, writes, reads } = await extractBashTargets(command, cwd);
    return {
      commands,
      accesses: [
        ...writes.map((target) => ({ target, access: "change" as const })),
        ...reads.map((target) => ({ target, access: "read" as const })),
      ],
    };
  }
  const target = extractTarget(event, cwd);
  return { accesses: target ? [{ target, access: event.toolName as RuleToolName }] : [], commands: [] };
}

interface SkillBlock {
  name: string;
  content: string;
}

export function createInjection(
  entries: Array<PendingRule & { updated?: boolean }>,
  skillBlocks: SkillBlock[] = [],
  removed: RemovedRule[] = [],
): RuleInjection {
  const sorted = [...entries].sort(comparePendingRules);
  const sources = sorted.map((entry) => entry.rule.sourceLabel);
  const targets = Object.fromEntries(sorted.map((entry) => [entry.rule.sourceLabel, [...entry.targets].sort()]));
  const blocks = [
    ...sorted.map((entry) =>
      entry.updated
        ? `## Rule: ${entry.rule.sourceLabel} (updated)\n\nThis version replaces the earlier version of this rule.\n\n${entry.rule.body}`
        : `## Rule: ${entry.rule.sourceLabel}\n\n${entry.rule.body}`,
    ),
    ...removed.map((rule) => `## Rule removed: ${rule.label}\n\nThis rule no longer applies. Stop following its earlier version.`),
    ...skillBlocks.map((skill) => skill.content),
  ];

  return {
    customType: CUSTOM_MESSAGE_TYPE,
    content: blocks.join("\n\n---\n\n"),
    display: true,
    details: {
      injectionId: randomUUID(),
      rules: sorted.map((entry) => ({ id: entry.rule.id, hash: entry.rule.hash, label: entry.rule.sourceLabel })),
      removed,
      sources,
      updated: sorted.filter((entry) => entry.updated).map((entry) => entry.rule.sourceLabel),
      targets,
      skills: skillBlocks.map((skill) => skill.name),
    },
  };
}

async function loadSkillBlocks(
  entries: PendingRule[],
  availableSkills: Map<string, Skill>,
  injectedSkills: ReadonlySet<string>,
  reportWarning: (message: string) => void,
): Promise<SkillBlock[]> {
  const names = [...new Set(entries.flatMap((entry) => entry.rule.skills ?? []))]
    .filter((name) => !injectedSkills.has(name))
    .sort();
  const blocks: SkillBlock[] = [];
  for (const name of names) {
    const skill = availableSkills.get(name);
    if (!skill) {
      reportWarning(`[pi-rules] skill not found: ${name}`);
      continue;
    }
    try {
      const body = stripFrontmatter(await readFile(skill.filePath, "utf8")).trim();
      blocks.push({
        name,
        content: `<skill name="${skill.name}" location="${skill.filePath}">\nReferences are relative to ${skill.baseDir}.\n\n${body}\n</skill>`,
      });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      reportWarning(`[pi-rules] failed to load skill ${name}: ${reason}`);
    }
  }
  return blocks;
}

/** Only a missing file counts as gone. A file that cannot be read for another reason still exists. */
async function fileExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code !== "ENOENT" && code !== "ENOTDIR";
  }
}

function isScoped(rule: Rule): boolean {
  return Boolean(rule.paths || rule.commands || rule.events);
}

function comparePendingRules(left: PendingRule, right: PendingRule): number {
  return left.rule.sourceLabel.localeCompare(right.rule.sourceLabel);
}

export default makeExtension();
