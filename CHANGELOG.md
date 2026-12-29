# Changelog

All releases of `@lazco/pi-rules` are in this file.
The newest release is at the top.
Releases up to 0.6.0 are from the original package `@tigorhutasuhut/pi-rules`.

## [0.13.1] - 2026-12-30

### Fixed

- When you start pi in a git worktree, a file of the main checkout now loads the rules of the main checkout, when pi trusts the main checkout.
  Before, such a file loaded no project rule, because the worktree is inside the main checkout.
  The same holds for a nested repository and a submodule, with a file of the project around it.

## [0.13.0] - 2026-12-26

### Added

- A rule with `commands` frontmatter, such as `commands: "git worktree"`, loads when the agent runs a matching `bash` command.
  With the default `timing: before`, the command stops until the rule loads. With `timing: after`, it runs first.

### Fixed

- A file in a git worktree no longer loads a second copy of each rule of its project.
  A rule that the branch of the worktree changed still loads.
- A `bash` command inside a loop, a condition, a group, or `<(…)` now counts for `paths` rules too.
  For example, `if <test>; then cp a.ts b.ts; fi` loads the rules for `b.ts` before it runs.
- A later line of a quoted text, such as the body of a commit message, no longer counts as a command.
  Before, a body line such as `cp a.ts b.ts` paused the commit to load the rules for `b.ts`.
- The commands after a `<<` in quotes, in a comment, or in arithmetic now count.
  Before, such a `<<` was read as the start of a heredoc, and each later line of the call was dropped.
- The commands after a `#` inside a word, such as a URL that ends in `#top`, now count.
  Before, such a `#` was read as the start of a comment.
- `sed -i '' '<script>' <file>` no longer counts the script as a changed file.
- A `\` at the end of a line joins the next line with no space, as in bash.
  `touch new\` with `.md` on the next line now counts as a change to `new.md`.

## [0.12.1] - 2026-11-19

### Docs

- The README shows a demo GIF, a 60-second demo video, and screenshots of the loaded rules message, the expanded rule, and a paused write.
- The pi package manifest has a demo video and an image.

## [0.12.0] - 2026-11-12

### Added

- When the agent reads or changes a file in another git project that pi trusts, the project rules of that project load too.
  Their globs are relative to that project.
  A rule of that project without `paths` loads with the first file of that project, not before the first model call.

### Fixed

- A rule of the working project or a user rule that pi-rules skips, for example after you break its frontmatter, now also gets the notice that it no longer applies.
  A rule of another project gets the notice only when its file is gone.

## [0.11.0] - 2026-11-12

### Added

- A `bash` command that changes a matching file loads the rule like an `edit`.
  pi-rules finds redirections, `tee`, `touch`, `sed -i`, `perl -i`, and the destination of `cp`, `mv`, and `install`, and it follows `cd` in the same command.
  With the default `timing: before`, the command stops until the rule loads. With `timing: after`, it runs first.
- A `bash` command that names an existing matching file loads the rule like a `read`.
- A `bash` change matches a rule whose `events` list `edit` or `write`.

## [0.10.0] - 2026-11-12

### Added

- The `timing` frontmatter field.
  With `timing: after`, an edit or a write of a matching file runs at once, and the rule loads before the next model call.
  The default, `before`, keeps the pause.

## [0.9.0] - 2026-11-12

### Added

- When you change a rule file that already loaded, the new version loads before the next model call, marked `(updated)`.
  Before, the model kept the old version until the next compaction.
- When you delete a rule file that already loaded, the model gets a short notice that the rule no longer applies.

### Changed

- A change to the frontmatter of a rule also counts as a change.
  In a session from 0.7.0 or 0.8.0, each rule loads once more, marked `(updated)`.

## [0.8.0] - 2026-11-12

### Added

- A user rule now loads for a file outside the project, such as `/tmp/build.sh` or `~/.zshrc`.
  In a user rule, a glob that starts with `/` is an absolute path, and a glob that starts with `~/` starts at the home directory.

### Fixed

- When you start pi in the home directory, the rules in `~/.agents/rules/` count as user rules, not project rules.

## [0.7.0] - 2026-11-12

### Changed

- The package is now `@lazco/pi-rules`, a fork of `@tigorhutasuhut/pi-rules`, under `AGPL-3.0-or-later`.
  Remove `npm:@tigorhutasuhut/pi-rules` before you install it, or every rule loads twice.
- pi-rules now reads which rules the model has from the messages on the current branch, not from memory.
  In a session from an older version, each rule loads one more time.

### Fixed

- After you go back to an earlier message with `/tree`, or send a message again after you stop an answer, the new branch gets its rules.
  Before, rules that loaded on the old branch did not load on the new branch.
- After a resume, `/reload`, or a fork, rules that the session already has do not load again.

### Removed

- Commit nudges and the `nudges` field in `rules.json`.
- The `pi-rules:config` event and the `emitPiRulesConfig` export.

[0.13.1]: https://github.com/Lazco-Corporation/pi-rules/compare/v0.13.0...v0.13.1
[0.13.0]: https://github.com/Lazco-Corporation/pi-rules/compare/v0.12.1...v0.13.0
[0.12.1]: https://github.com/Lazco-Corporation/pi-rules/compare/v0.12.0...v0.12.1
[0.12.0]: https://github.com/Lazco-Corporation/pi-rules/compare/v0.11.0...v0.12.0
[0.11.0]: https://github.com/Lazco-Corporation/pi-rules/compare/v0.10.0...v0.11.0
[0.10.0]: https://github.com/Lazco-Corporation/pi-rules/compare/v0.9.0...v0.10.0
[0.9.0]: https://github.com/Lazco-Corporation/pi-rules/compare/v0.8.0...v0.9.0
[0.8.0]: https://github.com/Lazco-Corporation/pi-rules/compare/v0.7.0...v0.8.0
[0.7.0]: https://github.com/Lazco-Corporation/pi-rules/releases/tag/v0.7.0
