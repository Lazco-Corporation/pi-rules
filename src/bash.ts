import { stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parse, type ParseEntry } from "shell-quote";
import { resolveTarget, type ToolTarget } from "./matching.ts";

/** One simple command, without variable assignments, wrappers such as `sudo`, and shell keywords. */
export interface BashCommand {
  words: string[];
  /** The directory that the command runs in, after each `cd` before it. */
  directory: string;
}

export interface BashTargets {
  /** The simple commands, in order. */
  commands: BashCommand[];
  /** Files that the command changes. */
  writes: ToolTarget[];
  /** Existing files that the command names and does not change. */
  reads: ToolTarget[];
}

const COMMAND_SEPARATORS = new Set(["&&", "||", ";", ";;", "|", "|&", "&"]);
const WRITE_REDIRECTS = new Set([">", ">>", ">|", "&>", "&>>"]);
// A command line can name many words. Checking each one on disk costs a stat call.
export const MAX_READ_CANDIDATES = 64;

/** Commands that run another command, with their options that take a value. */
const WRAPPERS = new Map<string, string[]>([
  ["sudo", ["-u", "-g", "-U", "-C", "-h", "-p", "-r", "-t", "-D", "-R", "-T"]],
  ["env", ["-u", "-C", "-S", "--unset", "--chdir", "--split-string"]],
  ["command", []],
  ["nohup", []],
  ["time", ["-f", "-o", "--format", "--output"]],
  ["rtk", []],
]);
/** Words of a loop, a condition, or a group that are not a command. A command can follow the opening ones. */
const SHELL_KEYWORDS = new Set(["if", "then", "elif", "else", "fi", "while", "until", "do", "done", "esac", "!", "{", "}"]);
// Marks a word that shell-quote parsed as an unquoted glob, so it never counts as a literal path.
const GLOB_MARK = "\u0000";

const COPY_VALUE_OPTIONS = ["-t", "-S", "--target-directory", "--suffix"];
const INSTALL_VALUE_OPTIONS = [...COPY_VALUE_OPTIONS, "-m", "-o", "-g", "--mode", "--owner", "--group"];
const TOUCH_VALUE_OPTIONS = ["-r", "-d", "-t", "--reference", "--date"];

/**
 * Find the simple commands in a bash command, and the files that it changes or reads, without running it.
 * Write detection covers only explicit forms: redirections, `tee`, `touch`, `sed -i`, `perl -i`, `cp`, `mv`, and `install`.
 * A miss is better than a false write, because a write can pause the whole command.
 * Code inside a heredoc, or in a script that the command runs, is not read.
 */
export async function extractBashTargets(command: string, cwd: string, home = os.homedir()): Promise<BashTargets> {
  const tokens: ParseEntry[] = [];
  // shell-quote reads `#` to the end of its input, so each line is parsed alone to keep the commands after a comment line.
  for (const line of logicalLines(command)) {
    try {
      tokens.push(...parse(line, (name) => process.env[name] ?? `$${name}`), { op: ";" });
    } catch {
      // shell-quote rejects some expansions, such as `${}`. The command then counts as unknown.
      return { commands: [], writes: [], reads: [] };
    }
  }

  const commands: BashCommand[] = [];
  const writes = new Map<string, ToolTarget>();
  const readCandidates: Array<{ word: string; base: string }> = [];
  let directory = cwd;
  // The words before a `$(` or a `<(` belong to a command that goes on after the `)`.
  const subshells: Array<{ directory: string; outerWords: string[] }> = [];
  let words: string[] = [];

  const addWrite = (word: string, base: string) => {
    if (!isPathWord(word) || word.startsWith("/dev/")) return;
    const target = resolveTarget(word, cwd, home, base);
    writes.set(target.absolutePath, target);
  };

  const finishCommand = async () => {
    const [name, ...args] = withoutWrappers(words);
    words = [];
    if (name === undefined) return;
    commands.push({ words: [name, ...args], directory });
    if (name === "cd") {
      const destination = args.find((arg) => !arg.startsWith("-"));
      if (args.length === 0) directory = home;
      else if (destination) directory = resolveTarget(destination, cwd, home, directory).absolutePath;
      return;
    }
    const { written, readOnly } = await commandFiles(path.basename(name), args, directory, home);
    for (const word of written) addWrite(word, directory);
    for (const word of readOnly) {
      if (isPathWord(word) && !word.startsWith("-")) readCandidates.push({ word, base: directory });
    }
  };

  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index];
    if (typeof token === "string") {
      words.push(token);
      continue;
    }
    if (!token || "comment" in token) continue;
    if (!("op" in token)) continue;
    if (token.op === "glob") {
      words.push(`${GLOB_MARK}${token.pattern}`);
      continue;
    }
    const next = tokens[index + 1];
    if (token.op === "(" || token.op === "<(") {
      const isSubstitution = token.op === "<(" || words.at(-1)?.endsWith("$") === true;
      const outerWords = isSubstitution ? words : [];
      if (isSubstitution) words = [];
      else await finishCommand();
      subshells.push({ directory, outerWords });
    } else if (token.op === ")") {
      await finishCommand();
      const subshell = subshells.pop();
      // A `cd` inside a subshell does not move the commands after it.
      directory = subshell?.directory ?? directory;
      words = subshell?.outerWords ?? [];
    } else if (COMMAND_SEPARATORS.has(token.op)) {
      await finishCommand();
    } else if (WRITE_REDIRECTS.has(token.op) && typeof next === "string") {
      addWrite(next, directory);
      index++;
    } else if (token.op === "<" && typeof next === "string") {
      readCandidates.push({ word: next, base: directory });
      index++;
    } else if (token.op === ">&" && typeof next === "string") {
      if (!/^\d+$/.test(next)) addWrite(next, directory);
      index++;
    } else if ((token.op === "<<" || token.op === "<<<") && typeof next === "string") {
      // The heredoc delimiter or the here-string is text, not a file.
      index++;
    }
  }
  await finishCommand();

  const reads = new Map<string, ToolTarget>();
  for (const { word, base } of readCandidates.slice(0, MAX_READ_CANDIDATES)) {
    const target = resolveTarget(word, cwd, home, base);
    if (writes.has(target.absolutePath) || reads.has(target.absolutePath)) continue;
    if (await isFile(target.absolutePath)) reads.set(target.absolutePath, target);
  }
  return { commands, writes: [...writes.values()], reads: [...reads.values()] };
}

/** The files that one simple command changes, and the other arguments that can name files that it reads. */
async function commandFiles(
  name: string,
  args: string[],
  directory: string,
  home: string,
): Promise<{ written: string[]; readOnly: string[] }> {
  const notWritten = (written: string[]) => ({ written, readOnly: args.filter((arg) => !written.includes(arg)) });
  switch (name) {
    case "tee":
      return notWritten(operands(args, []).files);
    case "touch":
      return notWritten(operands(args, TOUCH_VALUE_OPTIONS).files);
    case "sed": {
      // BSD sed takes the backup suffix as its own word. In `sed -i '' <script> <file>` it is empty, and it is not the script.
      const withoutSuffix = args.filter((arg, index) => !(arg === "" && args[index - 1] === "-i"));
      return notWritten(inPlaceFiles(withoutSuffix, (arg) => arg.startsWith("-i") || arg.startsWith("--in-place"), ["-e", "-f"], ["-l"]));
    }
    case "perl":
      // `-M` and `-I` take an attached value, so `-Mstrict` is not `-i`.
      return notWritten(inPlaceFiles(args, (arg) => /^-[a-zA-HJ-LN-Z]*i/.test(arg), ["-e", "-E"], []));
    case "cp":
    case "mv":
      return notWritten(await copyDestinations(args, COPY_VALUE_OPTIONS, directory, home));
    case "install":
      if (args.includes("-d") || args.includes("--directory")) return notWritten([]);
      return notWritten(await copyDestinations(args, INSTALL_VALUE_OPTIONS, directory, home));
    default:
      return notWritten([]);
  }
}

/** Split arguments into option values and operands. `valueOptions` take the next argument as their value. */
function operands(args: string[], valueOptions: string[]): { files: string[]; values: Map<string, string> } {
  const files: string[] = [];
  const values = new Map<string, string>();
  for (let index = 0; index < args.length; index++) {
    const arg = args[index] ?? "";
    if (arg === "--") {
      files.push(...args.slice(index + 1));
      break;
    }
    if (valueOptions.includes(arg)) {
      values.set(arg, args[index + 1] ?? "");
      index++;
      continue;
    }
    const [longName, longValue] = arg.split("=", 2);
    if (longValue !== undefined && longName && valueOptions.includes(longName)) {
      values.set(longName, longValue);
      continue;
    }
    if (!arg.startsWith("-")) files.push(arg);
  }
  return { files, values };
}

/** Files of an in-place editor. Without a script option, the first operand is the script. */
function inPlaceFiles(
  args: string[],
  isInPlaceFlag: (arg: string) => boolean,
  scriptOptions: string[],
  otherValueOptions: string[],
): string[] {
  if (!args.some(isInPlaceFlag)) return [];
  const { files, values } = operands(args, [...scriptOptions, ...otherValueOptions]);
  return scriptOptions.some((option) => values.has(option)) ? files : files.slice(1);
}

/** The files that `cp`, `mv`, or `install` creates: inside a target directory, or the last operand. */
async function copyDestinations(args: string[], valueOptions: string[], directory: string, home: string): Promise<string[]> {
  const { files, values } = operands(args, valueOptions);
  // The names that a glob source expands to are not known before the command runs.
  const known = (sources: string[]) => sources.filter((source) => !source.includes(GLOB_MARK));
  const targetDirectory = values.get("-t") ?? values.get("--target-directory");
  if (targetDirectory !== undefined) {
    return known(files).map((source) => path.posix.join(targetDirectory, path.posix.basename(source)));
  }
  if (files.length < 2) return [];
  const destination = files.at(-1) ?? "";
  const sources = files.slice(0, -1);
  const intoDirectory =
    destination.endsWith("/") ||
    sources.length > 1 ||
    (await isDirectory(path.resolve(directory, destination.replace(/^~(?=\/|$)/, home))));
  if (!intoDirectory) return [destination];
  return known(sources).map((source) => path.posix.join(destination, path.posix.basename(source)));
}

/** Drop shell keywords, variable assignments, and commands such as `sudo -u root`, to reach the command that runs. */
function withoutWrappers(words: string[]): string[] {
  let index = 0;
  while (index < words.length) {
    const word = words[index] ?? "";
    if (SHELL_KEYWORDS.has(word) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(word)) {
      index++;
      continue;
    }
    const valueOptions = WRAPPERS.get(word);
    if (valueOptions === undefined) break;
    index++;
    while (index < words.length && (words[index] ?? "").startsWith("-")) {
      index += valueOptions.includes(words[index] ?? "") ? 2 : 1;
    }
  }
  return words.slice(index);
}

/** A word that can be a literal path. `$` stays in a word only when the variable is unknown. */
function isPathWord(word: string): boolean {
  return word.length > 0 && !word.includes(GLOB_MARK) && !word.includes("$") && !/^\d+$/.test(word);
}

async function isDirectory(absolutePath: string): Promise<boolean> {
  try {
    return (await stat(absolutePath)).isDirectory();
  } catch {
    return false;
  }
}

async function isFile(absolutePath: string): Promise<boolean> {
  try {
    return (await stat(absolutePath)).isFile();
  } catch {
    return false;
  }
}

interface Heredoc {
  /** The line that ends the body. */
  word: string;
  /** `<<-` allows tabs before that line. */
  stripTabs: boolean;
}

/** A heredoc operator with its delimiter, such as `<<-'EOF'`, `<<\EOF`, or `<<E"OF"`. */
const HEREDOC_START = /<<(-?)(?:[ \t]|\\\n)*((?:'[^']*'|"[^"]*"|\\.|[^\s'"\\<>|;&()])+)/y;
// A `((` that never ends is read to the end of the call. The limit keeps a call with many of them fast.
const MAX_UNCLOSED_ARITHMETIC = 100;
/** A `#` at the start, or after one of these characters, starts a comment. */
const WORD_BREAKS = " \t\n;&|()<>`";

/**
 * Lines of the command, without heredoc bodies, and with `\` line continuations joined.
 * A newline inside quotes does not end a line, so the later lines of a quoted message are not read as commands.
 * `<<` and `#` are read as bash reads them: in quotes they are text, `<<` in arithmetic is a shift, and `#` inside a word belongs to the word.
 */
function logicalLines(command: string): string[] {
  const lines: string[] = [];
  // The line so far, and the start of the text that is not in it yet.
  let line = "";
  let pendingFrom = 0;
  const take = (end: number, resumeAt: number, joint = "") => {
    line += command.slice(pendingFrom, end) + joint;
    pendingFrom = resumeAt;
  };
  // The character before `index` in the line, where each `\` + newline is gone.
  const previous = (index: number) => (index > pendingFrom ? command[index - 1] : line.at(-1));
  // The open `"`, `$(`, `(`, `((`, `$[`, `[`, `[[`, `${`, and backticks, innermost last. A substitution in a quote starts new quoting, as in `"$(tr -d '"')"`.
  const open: string[] = [];
  // A command substitution inside `[[ … ]]` or inside arithmetic is read as commands again.
  const isNearest = (...frames: string[]) =>
    Math.max(...frames.map((frame) => open.lastIndexOf(frame))) > Math.max(open.lastIndexOf("$("), open.lastIndexOf("`"));
  // A `[[` with no ` ]]` after it is a plain word, such as an argument of `echo`. The last ` ]]` is found once, to keep a call with many `[[` fast.
  let lastPatternEnd: number | undefined;
  const hasPatternEnd = (from: number): boolean => {
    lastPatternEnd ??= Math.max(...[" ]]", "\t]]", "\n]]"].map((end) => command.lastIndexOf(end)));
    return lastPatternEnd >= from;
  };
  const startsWord = (index: number): boolean => {
    const before = previous(index);
    // In `[[ … ]]`, a `(` or a `|` belongs to the pattern, so only white space ends a word there.
    return before === undefined || (isNearest("[[") ? " \t\n" : WORD_BREAKS).includes(before);
  };
  const endAt = (found: number) => (found === -1 ? command.length : found);
  // bash reads `((` as arithmetic only when a `)` follows the `)` that closes the second `(`. If not, the `((` opens two subshells.
  let unclosed = 0;
  const closesAsArithmetic = (at: number): boolean => {
    if (unclosed >= MAX_UNCLOSED_ARITHMETIC) return false;
    let depth = 1;
    for (let index = at + 2; index < command.length; index++) {
      const char = command[index];
      if (char === "\\") index++;
      else if (char === "'" || char === '"') index = endAt(command.indexOf(char, index + 1));
      else if (char === "(") depth++;
      else if (char === ")" && --depth === 0) return command[index + 1] === ")";
    }
    unclosed++;
    return false;
  };
  const openParenthesis = (at: number, frame: "(" | "$("): number => {
    const isArithmetic = command[at + 1] === "(" && closesAsArithmetic(at);
    open.push(isArithmetic ? "((" : frame);
    return isArithmetic ? at + 1 : at;
  };
  // The heredocs of the current line. Their bodies start after the next newline.
  const heredocs: Heredoc[] = [];
  // The position after a `$(…)` or after a pair of backticks. A `#` there goes on with the word.
  let wordContinuesAt = -1;

  for (let index = 0; index < command.length; index++) {
    const char = command[index];
    const next = command[index + 1];
    const inQuote = open.at(-1) === '"';
    if (char === "\\") {
      // bash joins the next line with no space, so `new\` + newline + `.md` is one word.
      if (next === "\n") take(index, index + 2);
      index++;
    } else if (char === "`") {
      if (open.at(-1) !== "`") {
        open.push("`");
      } else {
        open.pop();
        wordContinuesAt = index + 1;
      }
    } else if (char === "$" && next === "(") {
      index = openParenthesis(index + 1, "$(");
    } else if (char === '"') {
      if (inQuote) open.pop();
      else open.push('"');
    } else if (inQuote) {
      // Each other character in a quote is text.
    } else if (char === "\n") {
      let resumeAt = index + 1;
      for (const heredoc of heredocs.splice(0)) resumeAt = afterHeredocBody(command, resumeAt, heredoc);
      if (open.includes('"')) {
        // A line of a quote is text, also in a substitution of that quote.
        take(index + 1, resumeAt);
      } else {
        // A line of a subshell or a function is a command.
        take(index, resumeAt);
        lines.push(line);
        line = "";
      }
      index = resumeAt - 1;
    } else if (char === "'") {
      index = endAt(command.indexOf("'", index + 1));
    } else if (char === "$" && next === "'") {
      // In `$'…'`, a backslash escapes the next character.
      index += 2;
      while (index < command.length && command[index] !== "'") index += command[index] === "\\" ? 2 : 1;
    } else if (char === "$" && next === "{") {
      open.push("{");
      index++;
    } else if (char === "}" && open.at(-1) === "{") {
      open.pop();
    } else if (char === "$" && (next === "#" || next === "$")) {
      index++;
    } else if (char === "#" && open.at(-1) !== "{") {
      if (index !== wordContinuesAt && startsWord(index)) {
        // A quote character in a comment opens nothing.
        index = endAt(command.indexOf("\n", index)) - 1;
      } else if (!open.includes('"')) {
        // shell-quote starts a comment at each unquoted `#`. bash does not inside a word, so this `#` gets a `\`.
        take(index, index, "\\");
      }
    } else if (char === "<" && next === "<") {
      const isHereString = command[index + 2] === "<";
      HEREDOC_START.lastIndex = index;
      // In `((…))` and `$[…]` arithmetic, `<<` is a shift.
      const match = isHereString || isNearest("((", "$[") ? null : HEREDOC_START.exec(command);
      if (match) heredocs.push({ word: withoutQuotes(match[2] ?? ""), stripTabs: match[1] === "-" });
      index += match ? match[0].length - 1 : isHereString ? 2 : 1;
    } else if (char === "$" && next === "[") {
      open.push("$[");
      index++;
    } else if (char === "[" && (open.at(-1) === "$[" || open.at(-1) === "[")) {
      open.push("[");
    } else if (char === "]" && (open.at(-1) === "$[" || open.at(-1) === "[")) {
      open.pop();
    } else if (char === "[" && next === "[" && startsWord(index) && /\s/.test(command[index + 2] ?? "") && hasPatternEnd(index + 2)) {
      open.push("[[");
      index++;
    } else if (char === "]" && next === "]" && isNearest("[[") && /\s/.test(previous(index) ?? "")) {
      // A pattern can hold a `(` with no `)`, so `]]` also closes what is open inside.
      open.length = open.lastIndexOf("[[");
      index++;
    } else if (char === "(") {
      index = openParenthesis(index, "(");
    } else if (char === ")" && (open.at(-1) === "(" || open.at(-1) === "$(")) {
      if (open.pop() === "$(") wordContinuesAt = index + 1;
    } else if (char === ")" && next === ")" && open.at(-1) === "((") {
      open.pop();
      index++;
    }
  }
  take(command.length, command.length);
  lines.push(line);
  return lines.filter((text) => text.trim().length > 0);
}

/** The delimiter as the end line shows it: without its quotes, and without a `\` that is not in single quotes. */
function withoutQuotes(delimiter: string): string {
  return delimiter.replace(/'([^']*)'|"([^"]*)"|\\(.)/g, (_match, single, double, escaped) => single ?? double ?? escaped);
}

/** The position after the body of a heredoc that starts at `start`. It is the end of the command when no line closes the body. */
function afterHeredocBody(command: string, start: number, heredoc: Heredoc): number {
  let lineStart = start;
  while (lineStart < command.length) {
    const lineEnd = endOfLine(command, lineStart);
    const text = command.slice(lineStart, lineEnd);
    lineStart = Math.min(lineEnd + 1, command.length);
    if ((heredoc.stripTabs ? text.replace(/^\t+/, "") : text) === heredoc.word) break;
  }
  return lineStart;
}

function endOfLine(command: string, from: number): number {
  const found = command.indexOf("\n", from);
  return found === -1 ? command.length : found;
}
