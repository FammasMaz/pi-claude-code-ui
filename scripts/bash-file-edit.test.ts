import assert from "node:assert/strict";
import test from "node:test";

import { detectBashFileEdit } from "../extensions/shared/bash-file-edit.ts";

test("sed -i in its GNU and BSD forms is an edit of the named files", () => {
	assert.deepEqual(detectBashFileEdit("sed -i 's/a/b/' stats.py"), { kind: "edit", via: "sed", paths: ["stats.py"] });
	assert.deepEqual(detectBashFileEdit("sed -i '' 's/a/b/' stats.py"), { kind: "edit", via: "sed", paths: ["stats.py"] });
	assert.deepEqual(detectBashFileEdit("sed -i.bak -e 's/a/b/' -e 's/c/d/' a.txt b.txt"), { kind: "edit", via: "sed", paths: ["a.txt", "b.txt"] });
	assert.deepEqual(detectBashFileEdit("sed -E -i 's/(x)/y/g' src/x.ts"), { kind: "edit", via: "sed", paths: ["src/x.ts"] });
	assert.deepEqual(
		detectBashFileEdit("cd pkg && sed -i 's/a/b/' x.ts && sed -i 's/c/d/' y.ts"),
		{ kind: "edit", via: "sed", paths: ["x.ts", "y.ts"], cd: "pkg" },
	);
});

test("a file named twice is one file", () => {
	assert.deepEqual(detectBashFileEdit("sed -i 's/a/b/' a.txt ./a.txt b.txt")?.paths, ["a.txt", "b.txt"]);
	assert.deepEqual(detectBashFileEdit("sed -i 's/a/b/' b link/../b ~/b ./~/b")?.paths, ["b", "link/../b", "~/b", "./~/b"], "these are not");
	const many = Array.from({ length: 8000 }, (_, i) => `file${i}.txt`), start = performance.now();
	assert.equal(detectBashFileEdit(`sed -i 's/a/b/' ${many.join(" ")}`)?.paths.length, 8000);
	assert.ok(performance.now() - start < 500);
});

test("perl -pi is an edit", () => {
	assert.deepEqual(detectBashFileEdit("perl -pi -e 's/a/b/' f.rb"), { kind: "edit", via: "perl", paths: ["f.rb"] });
	assert.deepEqual(detectBashFileEdit("perl -CSD -Mstrict -0pi -e 's/a/b/' f.rb"), { kind: "edit", via: "perl", paths: ["f.rb"] });
	assert.deepEqual(detectBashFileEdit("perl -f -Xpi -e 's/a/b/' f.rb"), { kind: "edit", via: "perl", paths: ["f.rb"] });
	assert.deepEqual(detectBashFileEdit("perl -i -pe 's/a/b/' f.rb g.rb"), { kind: "edit", via: "perl", paths: ["f.rb", "g.rb"] });
});

test("heredocs and echo/printf redirects write a file, appends edit it", () => {
	assert.deepEqual(
		detectBashFileEdit("cat > notes.md <<'EOF'\n# Notes\n\n$HOME stays literal\nEOF"),
		{ kind: "write", via: "heredoc", paths: ["notes.md"] },
	);
	assert.deepEqual(
		detectBashFileEdit("mkdir -p docs && cat <<EOF > docs/a.md\nhello\nEOF"),
		{ kind: "write", via: "heredoc", paths: ["docs/a.md"] },
	);
	assert.deepEqual(
		detectBashFileEdit("cat >> log.txt <<EOF\nmore\nEOF"),
		{ kind: "edit", via: "append", paths: ["log.txt"] },
	);
	assert.deepEqual(
		detectBashFileEdit("tee out.txt <<'EOF'\nx\nEOF"),
		{ kind: "write", via: "heredoc", paths: ["out.txt"] },
	);
	assert.deepEqual(detectBashFileEdit('echo "hi there" > a.txt'), { kind: "write", via: "echo", paths: ["a.txt"] });
	assert.deepEqual(detectBashFileEdit("printf 'x\\n' >> a.txt"), { kind: "edit", via: "append", paths: ["a.txt"] });
	// An unquoted delimiter expands $VAR in the body, so the written text is unknown here.
	assert.deepEqual(
		detectBashFileEdit("cat > a.sh <<EOF\necho $HOME\nEOF"),
		{ kind: "write", via: "heredoc", paths: ["a.sh"] },
	);
});

test("anything else stays a bash command", () => {
	for (const command of [
		"sed 's/a/b/' stats.py",
		"sed -n '1,5p' stats.py",
		"sed -i 's/a/b/' *.py",
		"sed -i 's/a/b/' $FILE",
		"echo x > '~/a'",
		"echo x > \"~/a\"",
		"echo x > \\~/a",
		"echo x > \"\"~/a",
		"echo x > ''\"~/a\"",
		"echo x > ~\"\"/a",
		"echo x > ~\"/a\"",
		"echo x > ~\\/a",
		"echo x > ~root/a",
		"sed -i 's/a/b/' stats.py && npm test",
		"grep -l foo . | xargs sed -i 's/a/b/'",
		"cat stats.py",
		"cat > a.txt <<'EOF'\nunterminated",
		"cat > a.txt <<'EOF'\nx\nEOF\nnpm test",
		"echo hi",
		"echo hi > /dev/null",
		"python3 - <<'EOF'\nopen('a','w').write('x')\nEOF",
		"echo \"$(date)\" > stamp.txt",
		"",
		"echo shown # > a.txt",
		"sed -i 's/a/b/' a.txt # b.txt",
		"echo shown 2> errors.txt",
		"tee <<EOF \\\n a.txt\nshown\nEOF",
		"echo x > \"\\\n~/a\"",
		"perl -Mwarnings -ne 'print if /a/' a.txt",
		"perl -Ilib -pe 's/a/b/' a.txt",
		"perl -wMstrict -pe 's/a/b/' a.txt",
		"perl -Ilib.v2 -pe 's/a/b/' a.txt",
		"perl -e'print' a.txt b.txt",
	]) {
		assert.equal(detectBashFileEdit(command), undefined, command);
	}
});

test("a continued line is one line", () => {
	for (const command of ["echo x > \\\n  a.txt", "echo x > a.\\\ntxt", "echo x > \"a.\\\ntxt\""]) assert.deepEqual(detectBashFileEdit(command)?.paths, ["a.txt"], command);
	assert.deepEqual(detectBashFileEdit("sed -i 's/a/b/' \\\n  a.txt \\\n  b.txt")?.paths, ["a.txt", "b.txt"]);
	assert.equal(detectBashFileEdit("echo a#b > a.txt")?.via, "echo");
});
