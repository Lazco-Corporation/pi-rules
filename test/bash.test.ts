import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { extractBashTargets } from "../src/bash.ts";

async function inProject(run: (cwd: string, home: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(path.join(os.tmpdir(), "pi-rules-bash-"));
  const cwd = path.join(root, "project");
  const home = path.join(root, "home");
  await mkdir(path.join(cwd, "sub"), { recursive: true });
  await mkdir(path.join(cwd, "dir"), { recursive: true });
  await mkdir(home, { recursive: true });
  for (const file of ["a.ts", "a.sh", "x.js", "sub/y.go", "z.pl"]) await writeFile(path.join(cwd, file), "", "utf8");
  try {
    await run(cwd, home);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function targets(command: string, cwd: string, home: string) {
  const result = await extractBashTargets(command, cwd, home);
  const show = (absolutePath: string) =>
    absolutePath.startsWith(`${cwd}/`) ? absolutePath.slice(cwd.length + 1) : absolutePath.replace(home, "~");
  return {
    writes: result.writes.map((target) => show(target.absolutePath)),
    reads: result.reads.map((target) => show(target.absolutePath)),
  };
}

test("finds the files that a command writes", async () => {
  await inProject(async (cwd, home) => {
    const cases: Array<[string, string[]]> = [
      ["sed -i 's/a/b/' a.ts", ["a.ts"]],
      ["sed -i '' 's/a/b/' a.ts", ["a.ts"]],
      ["sed -i '' -e 's/a/b/' a.ts sub/y.go", ["a.ts", "sub/y.go"]],
      ["sed -i.bak -e 's/a/b/' a.ts sub/y.go", ["a.ts", "sub/y.go"]],
      ["cd sub && sed -i 's/a/b/' y.go", ["sub/y.go"]],
      ["echo hi >> ~/.zshrc", ["~/.zshrc"]],
      ["cat a.sh | tee -a /tmp/pi-rules-b.sh", ["/tmp/pi-rules-b.sh"]],
      ["cp a.ts dir", ["dir/a.ts"]],
      ["cp a.ts x.js sub/", ["sub/a.ts", "sub/x.js"]],
      ["mv a.ts renamed.ts", ["renamed.ts"]],
      ["perl -pi -e 's/a/b/' z.pl", ["z.pl"]],
      ["perl -i -ne '' z.pl", ["z.pl"]],
      ["sudo FOO=1 touch new.md", ["new.md"]],
      ["printf 'x' > out.txt 2>&1", ["out.txt"]],
      ["node x.js &> log.txt", ["log.txt"]],
      ["cat > notes.md <<EOF\n> not a redirect\nrm -rf /\nEOF", ["notes.md"]],
      ["cat > notes.md <<EOF-1\n> body.txt\nEOF-1", ["notes.md"]],
      ["install -m 644 a.ts dir/b.ts", ["dir/b.ts"]],
      ["cp -t dir a.ts x.js", ["dir/a.ts", "dir/x.js"]],
      ["mv --target-directory=sub a.ts", ["sub/a.ts"]],
      ["touch -r a.ts -d 2026-11-12 stamped.md", ["stamped.md"]],
      ["sudo -u root touch new.md", ["new.md"]],
      ["echo ok # comment\nprintf x > after-comment.txt", ["after-comment.txt"]],
      ["(cd sub; touch inner.go); touch outer.go", ["sub/inner.go", "outer.go"]],
      ["cat <<<word\necho > after-here-string.txt", ["after-here-string.txt"]],
      ["sed -l 80 -i 's/a/b/' a.ts", ["a.ts"]],
      ["touch '[a].md' -- -out", ["[a].md", "-out"]],
      ["constructor -x > ok.txt", ["ok.txt"]],
      ["if true; then cp a.ts b.ts; fi", ["b.ts"]],
      ["for f in a.ts; do touch loop.txt; done", ["loop.txt"]],
      ["cp $(echo a.ts) dir/copy.ts", ["dir/copy.ts"]],
      ['echo "one\ntwo" > out.txt', ["out.txt"]],
      ["ls # don't count this quote\ntouch new.md", ["new.md"]],
      ["echo $'it\\'s\nfine'\ntouch new.md", ["new.md"]],
      ["echo \\$'a\\'\ntouch new.md", ["new.md"]],
      ['VERSION="$(jq .version package.json | tr -d \'"\')"\ncp a.ts b.ts', ["b.ts"]],
      ['echo "$(printf "it\'s")"\ntouch new.md', ["new.md"]],
      ['echo "`printf "it\'s"`"\ntouch new.md', ["new.md"]],
      ["(\n  cd sub\n  touch gen.ts\n)", ["sub/gen.ts"]],
      ['echo ${x:-"}"}\ntouch new.md', ["new.md"]],
      ["echo ${x:-'}'} ${#x}\ntouch new.md", ["new.md"]],
      // `<<` in quotes, in a comment, or in arithmetic starts no heredoc.
      ['echo "docs: x << y\nbody"\ntouch new.md', ["new.md"]],
      ["echo 'a << b'\ntouch new.md", ["new.md"]],
      ["# cat <<EOF\ntouch new.md", ["new.md"]],
      ["echo $(( 1 << 3 )) $((1<<(2+1)))\ntouch new.md", ["new.md"]],
      ["((n = 1 << 3))\ntouch new.md", ["new.md"]],
      ["for ((i = 0; i < (n << 1); i++)); do touch loop.txt; done", ["loop.txt"]],
      [`echo $(( ${"1 + ".repeat(400)}1 << 2 ))\ntouch new.md`, ["new.md"]],
      ["echo $[1 << 3] $[ a[1] << 2 ]\ntouch new.md", ["new.md"]],
      // `((` that opens two subshells, and a substitution inside arithmetic, can hold a heredoc.
      ["((cd sub && cat <<EOF) | wc -l)\nit's\nEOF\ntouch new.md", ["new.md"]],
      ["(( $(cat <<EOF\n> body.txt\nEOF\n) > 0 ))\ntouch new.md", ["new.md"]],
      // The lines after a heredoc count, for each form of its delimiter and each text in its body.
      ["cat <<\\EOF\n> body.txt\nEOF\ntouch new.md", ["new.md"]],
      ['cat <<E"OF"\n> body.txt\nEOF\ntouch new.md', ["new.md"]],
      ["cat <<'E\\OF'\n> body.txt\nE\\OF\ntouch new.md", ["new.md"]],
      ["cat <<'E OF'\n> body.txt\nE OF\ntouch new.md", ["new.md"]],
      ["cat > notes.md <<'EOF'\nit's one \\\nEOF\ntouch new.md", ["notes.md", "new.md"]],
      ['gh pr create --body "$(cat <<\'EOF\'\nit\'s "one\nEOF\n)"\ntouch new.md', ["new.md"]],
      ["(cat <<EOF\n> body.txt\nEOF\n) | wc -l; touch new.md", ["new.md"]],
      // `#` inside a word starts no comment.
      ["echo a#b; touch new.md", ["new.md"]],
      ["curl -s https://example.com/page#top && touch new.md", ["new.md"]],
      ["echo $(date)#c `date`#c $$#c; touch new.md", ["new.md"]],
      // In `[[ … ]]`, a `(` or a `|` belongs to the pattern, so a `#` after it starts no comment.
      ["[[ $l =~ ^(#|$) ]] && cat <<EOF\nit's\nEOF\ntouch new.md", ["new.md"]],
      ["[[ $l =~ ^(a|#b)$ ]] || touch new.md", ["new.md"]],
      ["[[ -f a.ts ]] # it's a comment; touch gone.md\ntouch new.md", ["new.md"]],
      ['y="$(echo [[ ok)"\ntouch n1.md\necho "z" > n2.md', ["n1.md", "n2.md"]],
      // A `\\` at the end of a line joins the next line with no space, so a `#` there can be inside a word.
      ["echo foo\\\n#bar; touch new.md", ["new.md"]],
      ["echo foo \\\n# it's a comment; touch gone.md\ntouch new.md", ["new.md"]],
      ["touch new\\\n.md", ["new.md"]],
      ["cp a.ts \\\n  dir/copy.ts", ["dir/copy.ts"]],
      ["cat <<\\\nEOF\ntouch gone.md\nEOF\ntouch new.md", ["new.md"]],
    ];
    for (const [command, writes] of cases) {
      assert.deepEqual((await targets(command, cwd, home)).writes, writes, command);
    }
  });
});

test("does not count text, file descriptors, or heredoc code as writes", async () => {
  await inProject(async (cwd, home) => {
    const commands = [
      "node x.js 2>&1 >/dev/null",
      'git commit -m "fix > x"',
      'git commit -m "fix\n\ncp a.ts b.ts"',
      "git commit -m 'fix\necho x > out.txt'",
      // `[[` with no `]]` is a plain word, and a substitution in `[[ … ]]` has its own comments.
      "echo [[ ok;#c; touch gone.md",
      "[[ -n $(ls;#c > gone.md\n) ]] && ls",
      'if [ ${#files[@]} -gt 0 ]; then git commit -m "fix\n\ncp a.ts b.ts"; fi',
      "sed -n 1,5p a.ts",
      "python3 - <<'PY'\nopen('a.ts', 'w').write('x')\nPY",
      "cat <<< 'a > b'",
      "ls *.ts # > comment",
      "perl -Mstrict script.pl a.ts",
      "install -d build",
      "cp *.ts dir/",
      "cp sub/*.ts dir/",
      "mv -t dir sub/*.go",
    ];
    for (const command of commands) {
      assert.deepEqual((await targets(command, cwd, home)).writes, [], command);
    }
  });
});

test("finds existing files that a command reads", async () => {
  await inProject(async (cwd, home) => {
    assert.deepEqual(await targets("cat a.sh | tee -a /tmp/pi-rules-b.sh", cwd, home), {
      writes: ["/tmp/pi-rules-b.sh"],
      reads: ["a.sh"],
    });
    assert.deepEqual((await targets("node x.js missing.js --flag", cwd, home)).reads, ["x.js"]);
    assert.deepEqual((await targets("cd sub; wc -l y.go < ../a.ts", cwd, home)).reads, ["a.ts", "sub/y.go"]);
    assert.deepEqual((await targets("sed -i 's/a/b/' a.ts", cwd, home)).reads, []);
  });
});

test("a command that the parser rejects has no targets", async () => {
  await inProject(async (cwd, home) => {
    assert.deepEqual(await targets("echo ${name/ b} > out.txt", cwd, home), { writes: [], reads: [] });
  });
});
