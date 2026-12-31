const test = require("node:test");
const assert = require("node:assert/strict");
const {
  newer,
  hashes,
  replacePins,
  transaction,
  checkService,
  localEnvironment,
  deploy,
  differences,
  checkHooks,
} = require("../scripts/update.cjs");
test("stable versions advance numerically and never downgrade", () => {
  assert.ok(newer("0.9.0", "0.10.0"));
  assert.equal(newer("v0.4.93", "v0.4.28"), false);
  assert.ok(newer("3.8", "3.8b", true));
  assert.throws(() => newer("1.0.0", "1.1.0-rc.1"));
});
test("each architecture needs an upstream SHA-256", () => {
  const release = {
    tag_name: "v0.13.0",
    assets: ["arm64", "x86_64"].map((arch, i) => ({
      name: "nvim-linux-" + arch + ".tar.gz",
      digest: "sha256:" + String(i).repeat(64),
    })),
  };
  assert.deepEqual(hashes("NEOVIM", release), {
    NEOVIM_SHA256_ARM64: "0".repeat(64),
    NEOVIM_SHA256_AMD64: "1".repeat(64),
  });
  release.assets.pop();
  assert.throws(() => hashes("NEOVIM", release), /Missing SHA-256/);
});
test("pin replacement preserves unrelated preferences and rejects duplicate keys", () => {
  const pins = { PI_CLI_VERSION: "1.12.0", MOSHI_HOOK_VERSION: "v0.4.93" };
  const result = replacePins("TZ=UTC\n# test\nPI_CLI_VERSION=1.2.0", pins);
  assert.equal(
    result,
    "TZ=UTC\n# test\nPI_CLI_VERSION=1.12.0\nMOSHI_HOOK_VERSION=v0.4.93\n",
  );
  assert.equal(replacePins(result, pins), result);
  assert.throws(
    () => replacePins(result + "PI_CLI_VERSION=duplicate", pins),
    /Duplicate/,
  );
});
test("runtime checks catch stale tools and accept a newer persistent Claude install", () => {
  const pins = Object.fromEntries(
    ["PI_CLI", "CLAUDE_CODE", "CODEX_CLI", "MOSHI_HOOK", "HERDR", "C8CTL"].map(
      (name) => [name + "_VERSION", "1.0.0"],
    ),
  );
  const command = (bin) =>
    ({ claude: "1.1.0 (Claude Code)", pi: "0.9.0", node: "0.2.0" })[bin] ||
    bin + " v1.0.0";
  assert.deepEqual(
    differences(command, pins, { "pi-subagents": "0.3.0" }, true),
    [
      "pi installed 0.9.0, expected 1.0.0",
      "pi-subagents installed 0.2.0, expected 0.3.0",
    ],
  );
  assert.equal(differences(command, pins, {}, false).length, 2);
});
test("hook checks require each expected agent and preserve the shared Pi exclusion", () => {
  const current = (subject) => ({
    group: "Agents",
    subject,
    status: "ok",
    detail: "hooks current",
  });
  const absent = (subject) => ({
    group: "Agents",
    subject,
    status: "info",
    detail: "hooks not installed",
  });
  const report = {
    checks: [current("codex"), current("claude"), absent("pi")],
  };
  checkHooks(report, true);
  assert.throws(() => checkHooks(report, false), /pi/);
  report.checks[2] = current("pi");
  checkHooks(report, false);
  assert.throws(() => checkHooks(report, true), /pi/);
  report.checks[0] = absent("codex");
  assert.throws(() => checkHooks(report, false, true), /codex/);
  report.checks[0] = {
    ...current("codex"),
    status: "fail",
    detail: "hooks out of date",
  };
  checkHooks(report, false, true);
  assert.throws(() => checkHooks(report, false), /codex/);
  assert.throws(() => checkHooks({ checks: [] }, true), /codex/);
});

test("only the running Compose configuration can be deployed", () => {
  const hash = "1".repeat(64);
  checkService(hash, "sandbox " + hash);
  assert.throws(
    () => checkService("0".repeat(64), "sandbox " + hash),
    /Pending Compose/,
  );
  assert.throws(() => checkService("", "sandbox "), /Pending Compose/);
});

test("the updater refuses an environment link to the tracked template", (t) => {
  const fs = require("node:fs");
  const { join } = require("node:path");
  const dir = fs.mkdtempSync(
    join(require("node:os").tmpdir(), "sandbox-template-"),
  );
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const sample = join(dir, ".env.example");
  fs.writeFileSync(sample, "TZ=UTC\n");
  fs.symlinkSync(sample, join(dir, ".env"));
  assert.throws(() => localEnvironment(sample), /local environment/);
  assert.throws(() => localEnvironment(join(dir, ".env")), /local environment/);
});

test("failed verification restores the pin file and requests the previous image and Claude link", (t) => {
  const fs = require("node:fs");
  const { join } = require("node:path");
  const dir = fs.mkdtempSync(
    join(require("node:os").tmpdir(), "sandbox-rollback-"),
  );
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const envFile = join(dir, "sandbox.env");
  const before = "TZ=UTC\nPI_CLI_VERSION=1.2.0\n";
  const after = replacePins(before, { PI_CLI_VERSION: "1.12.0" });
  fs.writeFileSync(envFile, before);
  const steps = [];
  const options = {
    envFile,
    before,
    after,
    old: "previous",
    image: "candidate",
    previousClaude: "initial",
    switchImage(ref) {
      steps.push([ref, fs.readFileSync(envFile, "utf8")]);
    },
    verify() {
      throw Error("failed hook check");
    },
    restoreClaude(link) {
      steps.push(["link", link]);
    },
  };
  assert.throws(() => deploy(options), /Restored.*hook check/);
  assert.deepEqual(steps, [
    ["candidate", after],
    ["previous", before],
    ["link", "initial"],
  ]);
  assert.equal(fs.readFileSync(envFile, "utf8"), before);
  steps.length = 0;
  fs.writeFileSync(envFile, "other settings");
  assert.throws(() => deploy(options), /settings changed/);
  assert.deepEqual(steps, []);
  assert.equal(fs.readFileSync(envFile, "utf8"), "other settings");
});

test("a failed health check restores the previous deployment", () => {
  let live = "old";
  assert.throws(
    () =>
      transaction(
        () => {
          live = "new";
          throw Error("unhealthy");
        },
        () => {
          live = "old";
        },
      ),
    /Restored.*unhealthy/,
  );
  assert.equal(live, "old");
  transaction(
    () => {
      live = "new";
    },
    () => assert.fail("unexpected rollback"),
  );
  assert.equal(live, "new");
});
