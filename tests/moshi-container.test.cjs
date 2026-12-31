const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const test = require("node:test");

const image = process.env.AGENT_SANDBOX_TEST_IMAGE;

test("Moshi distinguishes Codex sessions with the shared server disabled", {
  skip: !image && "Set AGENT_SANDBOX_TEST_IMAGE to a freshly built sandbox image",
}, () => {
  const output = execFileSync("docker", [
    "run", "--rm", "--network", "none", "--user", "agent",
    "--entrypoint", "bash", image, "-ec",
    "codex features disable daemon_auto_start >&2; " +
      "moshi-hook install --target codex --target claude >&2; " +
      "moshi-hook doctor --json",
  ], { encoding: "utf8", timeout: 60000 });
  const agents = JSON.parse(output).checks.filter((item) => item.group === "Agents");
  for (const subject of ["claude", "codex"]) {
    assert.ok(agents.some((item) => item.subject === subject &&
      item.status === "ok" && item.detail === "hooks current"));
  }
  assert.ok(agents.some((item) => item.subject === "codex" &&
    item.status === "ok" && item.detail === "shared background server off"));
});
