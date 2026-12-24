import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import {
  canonicalStringify,
  computeCanonicalAction,
  extractFilePathFromInput,
  extractResultContent,
  hashArgs,
  hashError,
  hashOutput,
  normalizeTargetPath,
  sha256Hex,
} from "../src/state.ts";

test("sha256Hex matches node:crypto and canonicalStringify ignores key order/undefined", () => {
  for (const s of ["", "hello", "pi-watchdog:αβγ", "a".repeat(200)]) {
    assert.equal(sha256Hex(s), createHash("sha256").update(s).digest("hex"));
  }
  assert.equal(canonicalStringify({ b: 2, a: 1, u: undefined }), canonicalStringify({ a: 1, b: 2 }));
  assert.equal(hashArgs("read", { path: "a.ts", limit: 10 }), hashArgs("read", { limit: 10, path: "a.ts" }));
  assert.notEqual(hashArgs("read", { path: "a.ts" }), hashArgs("write", { path: "a.ts" }));
});

test("canonicalStringify and extractResultContent bound binary buffers, deep nesting, circular refs, and huge array text blocks", () => {
  const circular: Record<string, unknown> = { ok: true };
  circular.self = circular;
  assert.ok(canonicalStringify(circular).includes("[Circular]"));

  let deep: Record<string, unknown> = { leaf: 1 };
  for (let i = 0; i < 24; i++) deep = { next: deep };
  assert.ok(canonicalStringify(deep).includes("[Truncated]"));

  const buf = new Uint8Array(64).fill(0xab);
  assert.ok(canonicalStringify({ data: buf }).includes("[binary:bytes=64"));
  const binRes = extractResultContent(buf);
  assert.equal(binRes.rawLength, 64);
  assert.ok(binRes.text.includes("[binary:bytes=64"));

  const huge = "x".repeat(600 * 1024);
  const strRes = extractResultContent(huge);
  assert.equal(strRes.rawLength, huge.length);
  assert.ok(strRes.text.length < huge.length && strRes.text.includes(`len=${huge.length}`));

  // Regression: a single huge text block inside a content array must NOT be dropped to ""
  const arrHugeRes = extractResultContent([{ type: "text", text: huge }]);
  assert.equal(arrHugeRes.rawLength, huge.length);
  assert.ok(arrHugeRes.text.length > 0 && arrHugeRes.text.includes(`len=${huge.length}`));
});

test("output/error normalization and extractResultContent handle ANSI, dynamic tokens, and images", () => {
  assert.equal(hashOutput("\u001b[32mline 12  \u001b[0m\r\n"), hashOutput("line 12"));
  assert.notEqual(hashOutput("line 12"), hashOutput("line 13"));

  const e1 = "Error at 2025-01-01T12:00:00Z id=12345678-1234-1234-1234-1234567890ab ptr=0xdeadbeef /tmp/run-1/file.ts line 42";
  const e2 = "Error at 2026-09-09T23:59:59Z id=abcdefab-abcd-abcd-abcd-abcdefabcdef ptr=0x1234 /tmp/run-99/other.ts line 99";
  assert.equal(hashError(e1), hashError(e2));

  assert.equal(extractResultContent("hello").text, "hello");
  assert.equal(extractResultContent([{ type: "text", text: "a" }, { type: "text", text: "b" }]).text, "a\nb");
  assert.equal(extractResultContent([{ type: "image", data: "xyz" }]).text, "[image:1]");
});

test("normalizeTargetPath and extractFilePathFromInput handle traversal, cwd, casing, and custom keys", () => {
  assert.equal(normalizeTargetPath("src/../src/./a.ts"), "src/a.ts");
  assert.equal(normalizeTargetPath("/repo/src/a.ts", "/repo"), "src/a.ts");
  assert.equal(normalizeTargetPath("src\\a.ts", "/repo"), "src/a.ts");
  assert.equal(normalizeTargetPath("/repo/Src/Comp.ts", "/repo", true), "src/comp.ts");
  assert.equal(normalizeTargetPath("/repo/Src/Comp.ts", "/repo", false), "Src/Comp.ts");

  assert.equal(extractFilePathFromInput({ file_path: "a.ts" }), "a.ts");
  assert.equal(extractFilePathFromInput({ targetPath: "b.ts" }), "b.ts");
  assert.equal(extractFilePathFromInput({ filename: "c.ts" }), "c.ts");
  assert.equal(extractFilePathFromInput({ command: "ls" }), undefined);
});

test("computeCanonicalAction aliases bash readers, cd prefixes, and read/grep pipelines while rejecting mutations", () => {
  const cwd = "/repo";
  const expected = "read:src/a.ts";
  for (const cmd of [
    "cat src/a.ts",
    "head -n 20 src/a.ts",
    "tail -n 10 src/a.ts",
    "sed -n '1,10p' src/a.ts",
    "awk '{print}' src/a.ts",
    "perl -ne 'print' src/a.ts",
    "dd if=src/a.ts bs=64 count=1",
    "python3 -c \"print(open('src/a.ts').read())\"",
    "node -e \"console.log(require('fs').readFileSync('src/a.ts','utf8'))\"",
    "cd src && cat a.ts",
    "cat src/a.ts 2>/dev/null | head -n 5 | wc -l",
  ]) {
    assert.equal(computeCanonicalAction("bash", { command: cmd }, cwd), expected, `failed for: ${cmd}`);
  }

  assert.equal(computeCanonicalAction("read", { path: "src/a.ts" }, cwd), expected);
  assert.equal(computeCanonicalAction("bash", { command: "grep foo src/a.ts" }, cwd), "grep:foo:src/a.ts");
  assert.equal(computeCanonicalAction("bash", { command: "cat src/a.ts | grep foo" }, cwd), "grep:foo:src/a.ts");

  // Mutating commands must not alias to reads
  for (const cmd of [
    "sed -i 's/a/b/' src/a.ts",
    "perl -pi -e 's/a/b/' src/a.ts",
    "awk -i inplace '{print}' src/a.ts",
    "dd if=src/a.ts of=src/b.ts",
    "cat src/a.ts > src/b.ts",
    "python3 -c \"open('src/a.ts','w').write('x')\"",
    "node -e \"const fs=require('fs');const s=fs.readFileSync('src/a.ts','utf8');fs.writeFileSync('src/b.ts',s)\"",
  ]) {
    assert.equal(computeCanonicalAction("bash", { command: cmd }, cwd), undefined, `should not alias: ${cmd}`);
  }

  // Quoted stderr redirection strings stay intact
  assert.equal(
    computeCanonicalAction("bash", { command: "grep 'foo 2>/dev/null' src/a.ts" }, cwd),
    "grep:foo 2>/dev/null:src/a.ts"
  );
});

test("canonicalStringify sorts Set items and marks truncated large objects and Maps", () => {
  assert.equal(canonicalStringify(new Set(["b", "a"])), canonicalStringify(new Set(["a", "b"])));

  const bigObjA: Record<string, number> = {};
  const bigObjB: Record<string, number> = {};
  for (let i = 0; i < 515; i++) {
    bigObjA[`k${String(i).padStart(4, "0")}`] = i;
    bigObjB[`k${String(i).padStart(4, "0")}`] = i;
  }
  bigObjB["z_extra"] = 999;
  assert.notEqual(canonicalStringify(bigObjA), canonicalStringify(bigObjB));
  assert.ok(canonicalStringify(bigObjA).includes("__truncated__"));

  const bigMap = new Map<string, number>();
  for (let i = 0; i < 515; i++) bigMap.set(`m${String(i).padStart(4, "0")}`, i);
  assert.ok(canonicalStringify(bigMap).includes("__truncated__"));
});

