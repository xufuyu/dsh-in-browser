import { readFile } from "node:fs/promises";
import { join } from "node:path";
import assert from "node:assert/strict";
import test from "node:test";

const ROOT = join(import.meta.dirname, "..", "..", "..");

async function readPins() {
  const text = await readFile(
    join(ROOT, "packages", "image", "distro", "alpine-extra-apks.txt"),
    "utf8",
  );
  return text
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("#"));
}

test("Alpine extra apks are pinned by filename and sha256", async () => {
  const pins = await readPins();
  assert.ok(pins.length > 0);
  const names = new Set();
  for (const line of pins) {
    const [file, hash, ...rest] = line.split(/\s+/u);
    assert.equal(rest.length, 0, `unexpected extra fields: ${line}`);
    assert.match(file, /^[A-Za-z0-9+_.-]+\.apk$/u, `invalid apk filename: ${file}`);
    assert.match(hash, /^[0-9a-f]{64}$/u, `invalid sha256 for ${file}`);
    assert.equal(names.has(file), false, `duplicate pin: ${file}`);
    names.add(file);
  }
});

test("rootfs includes the dev toolset and Python + pip without extra Python packages", async () => {
  const names = (await readPins()).map((line) => line.split(/\s+/u)[0]);
  for (const tool of [
    "git",
    "ca-certificates",
    "curl",
    "jq",
    "unzip",
    "zip",
    "file",
    "less",
    "htop",
    "ncdu",
    "tree",
  ]) {
    assert.ok(
      names.some((name) => name.startsWith(`${tool}-`)),
      `${tool} is not pinned`,
    );
  }
  assert.ok(names.some((name) => name.startsWith("python3-")));
  assert.ok(names.some((name) => name.startsWith("py3-pip-")));
  const pythonPackages = names.filter(
    (name) => name.startsWith("py3-") && !name.startsWith("py3-pip-"),
  );
  assert.deepEqual(pythonPackages, [], "no Python packages may be installed by default");
});
