#!/usr/bin/env node
"use strict";
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { execFileSync } = require("node:child_process");
const { join } = path;
const read = (file) => fs.readFileSync(file, "utf8");
const pretty = (value) => JSON.stringify(value, null, 2) + "\n";
const stable = /^(?:0|[1-9]\d*)\.\d+\.\d+$/;
const packages = {
  CODEX_CLI: "@openai/codex",
  CLAUDE_CODE: "@anthropic-ai/claude-code",
  PI_CLI: "@earendil-works/pi-coding-agent",
  C8CTL: "@camunda8/cli",
};
const tools = {
  GH: "cli/cli",
  UV: "astral-sh/uv",
  TREE_SITTER_CLI: "tree-sitter/tree-sitter",
  EZA: "eza-community/eza",
  ZOXIDE: "ajeetdsouza/zoxide",
  TMUX: "tmux/tmux",
  NEOVIM: "neovim/neovim",
  STARSHIP: "starship/starship",
  FD: "sharkdp/fd",
};
const versions = (text) =>
  Object.fromEntries(
    [...text.matchAll(/^([A-Z0-9_]+)=(\S+)$/gm)].map((m) => [m[1], m[2]]),
  );
function newer(current, target, tmux = false) {
  const parts = (value) => {
    const clean = value.replace(/^v/, "");
    if (!(tmux ? /^\d+\.\d+[a-z]?$/ : stable).test(clean))
      throw Error("Unexpected release " + value);
    const [a, b, c] = clean.split(".");
    return [
      +a,
      parseInt(b, 10),
      tmux ? (b.match(/[a-z]/)?.[0]?.charCodeAt(0) ?? 0) : +c,
    ];
  };
  const a = parts(current),
    b = parts(target);
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return b[i] > a[i];
  return false;
}
function hashes(key, release) {
  const names = {
    TMUX: { "": "tmux-" + release.tag_name + ".tar.gz" },
    FD: {
      AMD64: "fd-" + release.tag_name + "-x86_64-unknown-linux-musl.tar.gz",
      ARM64: "fd-" + release.tag_name + "-aarch64-unknown-linux-musl.tar.gz",
    },
    NEOVIM: {
      AMD64: "nvim-linux-x86_64.tar.gz",
      ARM64: "nvim-linux-arm64.tar.gz",
    },
    STARSHIP: {
      AMD64: "starship-x86_64-unknown-linux-musl.tar.gz",
      ARM64: "starship-aarch64-unknown-linux-musl.tar.gz",
    },
  };
  const result = {};
  for (const [arch, name] of Object.entries(names[key] || {})) {
    const digest = release.assets.find((a) => a.name === name)?.digest;
    if (!/^sha256:[0-9a-f]{64}$/.test(digest))
      throw Error("Missing SHA-256 for " + name);
    result[[key, "SHA256", arch].filter(Boolean).join("_")] = digest.slice(7);
  }
  return result;
}
function replacePins(text, pins) {
  for (const [key, value] of Object.entries(pins)) {
    const re = new RegExp("^" + key + "=.*$", "gm");
    const count = text.match(re)?.length ?? 0;
    if (count > 1) throw Error("Duplicate pin " + key);
    text = count
      ? text.replace(re, key + "=" + value)
      : text.replace(/\n?$/, "\n" + key + "=" + value + "\n");
  }
  return text;
}
function transaction(apply, rollback) {
  try {
    apply();
  } catch (e) {
    try {
      rollback();
    } catch (other) {
      throw new AggregateError(
        [e, other],
        e.message + "\nRollback failed: " + other.message,
      );
    }
    throw Error("Restored previous image and configuration. " + e.message);
  }
}
const programs = [
  ["PI_CLI", "pi"],
  ["CODEX_CLI", "codex"],
  ["CLAUDE_CODE", "claude"],
  ["MOSHI_HOOK", "moshi-hook", "version"],
  ["HERDR", "herdr"],
  ["C8CTL", "c8ctl"],
];
function differences(run, pins, addons, live) {
  const mismatches = [];
  for (const [key, binary, flag] of programs) {
    const expected = pins[key + "_VERSION"].replace(/^v/, "");
    const output = run(binary, flag || "--version");
    const actual = output.match(/(?:^|\s)v?(\d+\.\d+\.\d+)(?:\s|$)/)?.[1];
    if (!actual) throw Error("Cannot read version of " + binary);
    if (
      actual === expected ||
      (live && key === "CLAUDE_CODE" && newer(expected, actual))
    )
      continue;
    mismatches.push(binary + " installed " + actual + ", expected " + expected);
  }
  for (const [name, expected] of Object.entries(addons)) {
    const version = run(
      "node",
      "-p",
      'require("/opt/pi-packages/node_modules/' +
        name +
        '/package.json").version',
    );
    if (version !== expected)
      mismatches.push(
        name + " installed " + version + ", expected " + expected,
      );
  }
  return mismatches;
}
function checkHooks(report, shared, allowStale = false) {
  const checks = report.checks.filter((c) => c.group === "Agents");
  for (const subject of ["codex", "claude", "pi"]) {
    const hook = checks.find(
      (c) => c.subject === subject && /^hooks /.test(c.detail),
    );
    const disabled = shared && subject === "pi";
    if (
      disabled &&
      hook?.status === "info" &&
      hook.detail === "hooks not installed"
    )
      continue;
    if (!disabled && hook?.status === "ok" && hook.detail === "hooks current")
      continue;
    if (!disabled && allowStale && hook?.detail === "hooks out of date")
      continue;
    throw Error(
      "Moshi hook mismatch for " +
        subject +
        ": " +
        (hook?.detail || "no result"),
    );
  }
}

function checkService(runningHash, plannedHash) {
  const [, hash] = plannedHash.match(/^sandbox\s+([a-f0-9]{64})$/) || [];
  if (!hash || hash !== runningHash)
    throw Error(
      "Pending Compose settings. Review and apply them separately before updating.",
    );
}

function localEnvironment(file) {
  const resolved = fs.realpathSync(file);
  if (resolved.endsWith(".example"))
    throw Error(
      "Select a local environment file instead of the tracked example",
    );
  return resolved;
}

function replaceFile(file, text) {
  const temp = file + ".update-" + process.pid;
  fs.writeFileSync(temp, text, { flag: "wx", mode: 0o600 });
  try {
    fs.renameSync(temp, file);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

// Save only sandbox pins. A shared Pi mount can point at a read-only dotfiles checkout.
function deploy({
  envFile,
  before,
  after,
  image,
  old,
  previousClaude,
  switchImage,
  verify,
  restoreClaude,
}) {
  if (read(envFile) !== before)
    throw Error("Sandbox settings changed during the build");
  if (before !== after) replaceFile(envFile, after);
  transaction(
    () => {
      switchImage(image);
      verify();
    },
    () => {
      if (before !== after) replaceFile(envFile, before);
      switchImage(old);
      restoreClaude(previousClaude);
    },
  );
}

function main(args) {
  const modes = ["--check", "--test", "--rebuild"];
  const usage = "sandbox-update [--check | --test | --rebuild] [--tools]";
  if (args.includes("--help")) {
    console.log(
      usage +
        "\nDefault: update agents and Pi add-ons. --tools includes shell and development tools.\n--check lists updates. --test builds and verifies without deploying. --rebuild forces a refresh.",
    );
    return;
  }
  if (
    args.some((a) => ![...modes, "--tools"].includes(a)) ||
    args.filter((a) => modes.includes(a)).length > 1
  )
    throw Error(usage);
  const repo = path.resolve(
    process.env.AGENT_SANDBOX_DIR ||
      (fs.existsSync(join(__dirname, "../compose.yaml"))
        ? join(__dirname, "..")
        : join(os.homedir(), "Github/agent-sandbox")),
  );
  const dir = join(
    process.env.XDG_CONFIG_HOME || join(os.homedir(), ".config"),
    "agent-sandbox",
  );
  const config = (variable, name, local) =>
    path.resolve(
      process.env[variable] ||
        (fs.existsSync(join(dir, name)) ? join(dir, name) : join(repo, local)),
    );
  const envFile = localEnvironment(
    config("AGENT_SANDBOX_ENV_FILE", "agent-sandbox.env", ".env"),
  );
  const mounts = config(
    "AGENT_SANDBOX_MOUNTS_FILE",
    "compose.mounts.yaml",
    "compose.mounts.yaml",
  );
  const run = (cmd, argv, stream = false, env = {}) =>
    execFileSync(cmd, argv, {
      encoding: "utf8",
      cwd: repo,
      stdio: stream ? "inherit" : ["ignore", "pipe", "inherit"],
      timeout: stream ? 1800000 : 90000,
      env: { ...process.env, ...env },
    })?.trim();
  const docker = (...a) => run("docker", a);
  const inside = (...a) =>
    docker("exec", "--user", "agent", "agent-sandbox", ...a);
  const registry = (name) =>
    run("npm", ["view", name, "version", "--fetch-retries=1"]);
  const release = (slug) =>
    JSON.parse(
      run("gh", [
        "api",
        "repos/" + slug + "/releases/latest",
        "--jq",
        "{tag_name,assets:[.assets[]|{name,digest}]}",
      ]),
    );
  run("node", ["scripts/manage-mounts.cjs", "validate", mounts]);
  const envText = read(envFile);
  const mountText = read(mounts);
  const service = JSON.parse(mountText).services.sandbox;
  const pi = service.volumes.find((v) => v.target === "/opt/pi-config")?.source;
  const template = pi && read(join(pi, "settings.json.example"));
  const original = {
    ...versions(read(join(repo, ".env.example"))),
    ...versions(envText),
  };
  const pins = {},
    changes = [];
  function consider(key, target, rel) {
    const name = key + "_VERSION",
      current = original[name];
    if (!current) throw Error("No pin for " + name);
    if (!newer(current, target, key === "TMUX")) return;
    changes.push(key + " " + current + " -> " + target);
    Object.assign(pins, rel ? hashes(key, rel) : {});
    pins[name] = target;
  }
  for (const [key, name] of Object.entries(packages))
    consider(key, registry(name));
  const moshi = run("curl", [
    "-fsSL",
    "--max-time",
    "20",
    "https://cdn.getmoshi.app/hook/latest/version.txt",
  ]).replace(/^v/, "");
  consider("MOSHI_HOOK", "v" + moshi);
  for (const [key, slug] of Object.entries({
    HERDR: "herdrdev/herdr",
    ...(args.includes("--tools") ? tools : {}),
  })) {
    const rel = release(slug);
    consider(key, rel.tag_name.replace(/^v/, ""), rel);
  }
  const addons = {};
  const target = pins.PI_CLI_VERSION || original.PI_CLI_VERSION;
  const settings = pi && JSON.parse(template);
  const envPins = { ...pins };
  if (pi) {
    settings.packages = settings.packages.map((spec) => {
      if (typeof spec !== "string") return spec;
      const match = /^npm:(pi-subagents|pi-web-access)@(.+)$/.exec(spec);
      if (!match) return spec;
      const [, name, shared] = match;
      const key = name.toUpperCase().replaceAll("-", "_") + "_VERSION";
      const current = original[key] || shared;
      const latest = registry(name);
      addons[name] = newer(current, latest) ? latest : current;
      if (addons[name] !== current) {
        changes.push(name + " " + current + " -> " + latest);
        envPins[key] = latest;
      }
      return "npm:" + name + "@" + addons[name];
    });
  }
  const nextEnv = replacePins(envText, envPins);
  const wanted = { ...original, ...pins };
  const list = () =>
    docker("ps", "--filter", "name=^/agent-sandbox$", "--format", "{{.Names}}");
  let running = false;
  try {
    running = list() === "agent-sandbox";
  } catch (error) {
    if (!args.includes("--check")) {
      if (
        process.platform !== "darwin" ||
        !docker("desktop", "status").includes("stopped")
      )
        throw error;
      run("docker", ["desktop", "start", "--timeout", "90"], true);
      running = list() === "agent-sandbox";
    }
  }
  const drift = running ? differences(inside, wanted, addons, true) : [];
  if (!running)
    console.log("No running sandbox detected. Comparing configured pins only.");
  if (drift.length) console.log(drift.join("\n"));
  console.log(changes.join("\n") || "No newer releases for the selected pins.");
  if (args.includes("--check")) return;
  if (
    !drift.length &&
    nextEnv === envText &&
    !args.includes("--rebuild") &&
    !args.includes("--test")
  )
    return;
  if (!running && !args.includes("--test"))
    throw Error("Start the sandbox with ./sandbox up before deployment");
  const tag = "agent-sandbox:update-" + require("node:crypto").randomUUID();

  const lock = envFile + ".update-lock";
  function build(stage, output, lines) {
    fs.writeFileSync(join(stage, "Dockerfile"), lines.join("\n") + "\n");
    run("docker", ["build", "--pull=false", "-t", output, stage], true);
  }
  const compose = [
    "compose",
    "--project-directory",
    repo,
    "--env-file",
    envFile,
    "-f",
    join(repo, "compose.yaml"),
    "-f",
    mounts,
  ];
  const checkLive = () => {
    checkService(
      docker(
        "inspect",
        "agent-sandbox",
        "-f",
        '{{index .Config.Labels "com.docker.compose.config-hash"}}',
      ),
      docker(...compose, "config", "--hash", "sandbox"),
    );
    checkHooks(
      JSON.parse(inside("moshi-hook", "doctor", "--json")),
      Boolean(pi),
      true,
    );
  };
  if (running) checkLive();
  const up = () =>
    run(
      "docker",
      [
        ...compose,
        "up",
        "-d",
        "--no-build",
        "--force-recreate",
        "--wait",
        "--wait-timeout",
        "90",
        "sandbox",
      ],
      true,
    );
  // Check the same read-only skill layout without mounting personal files.
  const scratch = fs.mkdtempSync(join(os.tmpdir(), "sandbox-update-"));
  const cleanup = [];
  let locked = false;
  try {
    fs.mkdirSync(lock, { mode: 0o700 });
    locked = true;
    const skillTargets = service.volumes.filter((v) =>
      /^\/home\/agent\/\.(codex|claude|agents)\/skills$/.test(v.target),
    );
    const mountsForTest = [];
    if (skillTargets.length) {
      const empty = join(scratch, "skills");
      fs.mkdirSync(empty);
      fs.chmodSync(empty, 0o755);
      fs.mkdirSync(join(empty, "moshi-visuals"));
      for (const { target } of skillTargets)
        mountsForTest.push(
          "--mount",
          "type=bind,source=" + empty + ",target=" + target + ",readonly",
        );
      for (const value of JSON.parse(
        docker(...compose, "config", "--format", "json"),
      ).services.sandbox.tmpfs || [])
        if (
          /^\/home\/agent\/\.(codex|claude)\/skills\/moshi-visuals:/.test(value)
        )
          mountsForTest.push("--tmpfs", value);
    }
    const override = join(scratch, "candidate.json");
    fs.writeFileSync(
      override,
      pretty({ services: { sandbox: { image: tag, build: { args: pins } } } }),
    );
    run("docker", [...compose, "-f", override, "build", "sandbox"], true);
    cleanup.push(tag);
    let image = tag,
      testImage = tag;
    if (pi) {
      const stage = join(scratch, "pi");
      fs.mkdirSync(stage);
      for (const name of [
        "checks",
        "extensions",
        "themes",
        "settings.json.example",
        "pi-version",
        "prepare-sandbox.cjs",
        "profile.cjs",
        "manage.cjs",
        "sandbox-entrypoint.sh",
        "Dockerfile",
        ".dockerignore",
      ]) {
        const src = join(pi, name),
          dst = join(stage, name);
        if (name === "settings.json.example")
          fs.writeFileSync(dst, pretty(settings));
        else if (name === "pi-version") fs.writeFileSync(dst, target + "\n");
        else fs.cpSync(src, dst, { recursive: true });
      }
      // The container reads its own version and package pins. Extensions and
      // themes stay on the original read-only mount so client changes still work.
      fs.appendFileSync(join(stage, ".dockerignore"), "\n!pi-version\n");
      fs.appendFileSync(
        join(stage, "Dockerfile"),
        [
          "",
          "USER root",
          "COPY pi-version settings.json.example /opt/sandbox/pi/",
          "RUN ln -s /opt/pi-config/extensions /opt/sandbox/pi/extensions && ln -s /opt/pi-config/themes /opt/sandbox/pi/themes",
          "RUN sed -i 's|--config-dir /opt/pi-config |--config-dir /opt/sandbox/pi |' /usr/local/bin/agent-sandbox-entrypoint && grep -q -- '--config-dir /opt/sandbox/pi ' /usr/local/bin/agent-sandbox-entrypoint",
          "",
        ].join("\n"),
      );
      image = tag + "-pi";
      testImage = tag + "-verify";
      run(
        "docker",
        [
          "build",
          "--build-arg",
          "BASE_IMAGE=" + tag,
          "--build-arg",
          "PI_VERSION=" + target,
          "-t",
          image,
          stage,
        ],
        true,
      );
      cleanup.push(image);
      const verify = join(scratch, "verify");
      fs.mkdirSync(verify);
      // Expose exactly the same template as the live host, including its older pins.
      fs.writeFileSync(join(stage, "settings.json.example"), template);
      fs.copyFileSync(join(pi, "pi-version"), join(stage, "pi-version"));
      fs.renameSync(stage, join(verify, "profile"));
      build(verify, testImage, [
        "FROM " + image,
        "COPY profile /opt/pi-config",
        'ENTRYPOINT ["/usr/bin/tini","--","/opt/pi-config/sandbox-entrypoint.sh"]',
      ]);
      cleanup.push(testImage);
    }
    // Only remove the container created by this invocation, even if startup fails.
    const box = docker(
      "create",
      "--network",
      "none",
      ...mountsForTest,
      testImage,
    );
    try {
      docker("start", box);
      docker(
        "exec",
        box,
        "bash",
        "-ec",
        "for i in {1..120}; do if nc -z 127.0.0.1 22; then /usr/sbin/sshd -t; exit; fi; sleep .25; done; exit 1",
      );
      const check = (...a) =>
        run("docker", [
          "exec",
          "--user",
          "agent",
          "-e",
          "PI_OFFLINE=1",
          "-e",
          "PI_CODING_AGENT_DIR=/home/agent/.pi/agent",
          "-e",
          "PI_PACKAGE_ROOT=/opt/agent-tools/node_modules/@earendil-works/pi-coding-agent",
          box,
          ...a,
        ]);
      const failures = differences(check, wanted, addons, false);
      if (failures.length) throw Error(failures.join("\n"));
      if (pi)
        for (const name of ["renderer", "profile"])
          console.log(
            check("node", "/opt/pi-config/checks/" + name + "-check.mjs"),
          );
      const report = JSON.parse(check("moshi-hook", "doctor", "--json"));
      checkHooks(report, Boolean(pi));
    } finally {
      try {
        docker("rm", "-f", box);
      } catch {
        console.warn("Could not remove temporary container " + box);
      }
    }
    if (args.includes("--test")) {
      console.log("Candidate passed. No deployment.");
      return;
    }
    const old = docker("inspect", "agent-sandbox", "-f", "{{.Image}}");
    if (
      docker("inspect", "agent-sandbox", "-f", "{{.Config.Image}}") !==
      "agent-sandbox:local"
    )
      throw Error("Expected the standard sandbox image");
    if (read(envFile) !== envText || read(mounts) !== mountText)
      throw Error("Sandbox settings changed during the build");
    if (pi && read(join(pi, "settings.json.example")) !== template)
      throw Error("Shared Pi settings changed during the build");
    checkLive();
    const sharedServerDisabled = /^daemon_auto_start\s+\S+\s+false$/m.test(
      inside("codex", "features", "list"),
    );
    const previousClaude = inside("readlink", "/home/agent/.local/bin/claude");
    const processes = inside("ps", "-eo", "comm=").split(/\s+/);
    if (
      processes.filter((x) => x === "sshd").length > 1 ||
      processes.some((x) =>
        /^(codex|claude|node|pi|herdr|tmux.*|mosh-server|zsh)$/.test(x),
      )
    )
      throw Error("Close active sandbox sessions before deployment");
    docker("tag", old, "agent-sandbox:previous");
    const switchImage = (ref) => {
      docker("tag", ref, "agent-sandbox:local");
      up();
      const expected = docker("image", "inspect", ref, "-f", "{{.Id}}");
      if (docker("inspect", "agent-sandbox", "-f", "{{.Image}}") !== expected)
        throw Error("The sandbox started from a different image");
    };
    deploy({
      envFile,
      before: envText,
      after: nextEnv,
      image,
      old,
      previousClaude,
      switchImage,
      verify() {
        if (
          sharedServerDisabled &&
          !/^daemon_auto_start\s+\S+\s+false$/m.test(
            inside("codex", "features", "list"),
          )
        )
          throw Error("Codex changed the shared server preference");
        checkHooks(
          JSON.parse(inside("moshi-hook", "doctor", "--json")),
          Boolean(pi),
        );
        const installed = inside("claude", "--version").split(" ")[0];
        if (newer(installed, wanted.CLAUDE_CODE_VERSION)) {
          // Copy the exact tested seed only when the persistent installation is older.
          inside(
            "bash",
            "-ec",
            'dest="$HOME/.local/share/claude/versions/$1"; install -m 755 /opt/claude-seed/claude "$dest"; ln -sfn "$dest" "$HOME/.local/bin/claude"',
            "upgrade",
            wanted.CLAUDE_CODE_VERSION,
          );
        }
        const failures = differences(inside, wanted, addons, true);
        if (failures.length) throw Error(failures.join("\n"));
      },
      restoreClaude(link) {
        inside("ln", "-sfn", link, "/home/agent/.local/bin/claude");
      },
    });
    console.log(
      "Sandbox updated. Previous image retained as agent-sandbox:previous.",
    );
  } finally {
    for (const ref of cleanup.reverse())
      try {
        docker("image", "rm", ref);
      } catch {
        console.warn("Kept " + ref);
      }
    if (locked) fs.rmdirSync(lock);
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}
module.exports = {
  newer,
  hashes,
  replacePins,
  transaction,
  checkService,
  localEnvironment,
  deploy,
  differences,
  checkHooks,
};
if (require.main === module)
  try {
    main(process.argv.slice(2));
  } catch (e) {
    console.error(e.message);
    process.exitCode = 1;
  }
