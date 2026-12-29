/**
 * A disposable Orca host built from an Orca checkout, for tests that must run
 * against the real thing. Everything it writes is in one scratch directory:
 * home, profile, project, provider. Nothing here talks to an installed Orca.
 */
const assert = require("node:assert/strict");
const { spawn, spawnSync, execFileSync } = require("node:child_process");
const { once } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createInterface } = require("node:readline");

const START_TIMEOUT_MS = 60_000;
const STOP_TIMEOUT_MS = 15_000;
const PROVIDER = path.join(__dirname, "scripted-acp-agent.cjs");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** The built server in `checkout`, refusing anything that resolves outside it. */
function trunkBuild(checkout) {
  const root = fs.realpathSync(checkout);
  const git = (...args) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();
  const inside = (relative) => {
    const file = fs.realpathSync(path.join(root, relative));
    assert.ok(file.startsWith(root + path.sep), relative + " is not from the checkout");
    return file;
  };
  const runtime = fs.readFileSync(path.join(root, "out/orcad/.runtime-node"), "utf8").trim();
  return {
    root,
    revision: git("rev-parse", "HEAD"),
    modified: git("status", "--porcelain", "--untracked-files=no") !== "",
    server: inside("out/orcad/orcad.js"),
    node: inside(path.join("out/runtimes", "node-" + runtime, "bin/node")),
  };
}

/**
 * Orca's terminal daemon detaches from the server's process group. Signal one
 * only when its live command line carries this profile's pid record and nonce.
 */
async function stopDaemons(profile) {
  const folder = path.join(profile, "daemon");
  if (!fs.existsSync(folder)) return;
  for (const name of fs.readdirSync(folder).filter((file) => /^daemon-v\d+\.pid$/.test(file))) {
    const recordPath = path.join(folder, name);
    const { pid, launchNonce } = JSON.parse(fs.readFileSync(recordPath, "utf8"));
    assert.ok(Number.isSafeInteger(pid) && pid > 1 && launchNonce, "Unreadable scratch daemon record");
    const ours = () => {
      const { stdout } = spawnSync("ps", ["-ww", "-o", "command=", "-p", String(pid)], { encoding: "utf8" });
      return stdout.includes(recordPath) && stdout.includes(launchNonce);
    };
    if (!ours()) continue;
    process.kill(pid, "SIGTERM");
    for (const deadline = Date.now() + STOP_TIMEOUT_MS; ours(); await sleep(100)) {
      assert.ok(Date.now() < deadline, "Scratch terminal daemon did not stop");
    }
  }
}

async function startTrunkHost(checkout, { name = "Build-Box" } = {}) {
  const build = trunkBuild(checkout);
  // Unix socket paths are short on macOS, so this stays near the filesystem root.
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "fc-orca-")));
  const bin = path.join(dir, "bin");
  const profile = path.join(dir, "profile");
  const project = path.join(dir, "project");
  for (const folder of [bin, project, path.join(bin, "release")]) fs.mkdirSync(folder, { recursive: true });
  fs.copyFileSync(PROVIDER, path.join(bin, "qwen"));
  fs.chmodSync(path.join(bin, "qwen"), 0o755);
  const env = {
    PATH: [bin, path.dirname(process.execPath), "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(":"),
    HOME: dir, TMPDIR: dir, ORCA_USER_DATA: profile, ORCA_USER_DATA_PATH: profile, SHELL: "/bin/sh", LANG: "en_US.UTF-8",
  };
  const git = (...args) => execFileSync("git", ["-C", project, "-c", "user.name=Fixture", "-c", "user.email=fixture@localhost", ...args], { env, encoding: "utf8" });
  execFileSync("git", ["init", "-q", "-b", "main", project], { env });
  fs.writeFileSync(path.join(project, "README.md"), "fixture\n");
  git("add", ".");
  git("commit", "-qm", "fixture");

  const log = fs.openSync(path.join(dir, "host.log"), "a");
  let child, exited, lines, stopped = false;
  async function start(port) {
    // Orca refuses to offer mobile pairing on a loopback bind. The offer names only
    // loopback, but private-network peers can reach the (authenticated) port during a run.
    child = spawn(build.node, [build.server, "--bind", "0.0.0.0", "--mobile-pairing",
      "--pairing-address", "127.0.0.1", "--refuse-public", "--json", ...(port ? ["--port", String(port)] : [])],
    { cwd: dir, env, detached: true, stdio: ["ignore", "pipe", log] });
    exited = once(child, "exit");
    lines = createInterface({ input: child.stdout });
    let timer;
    const offer = await Promise.race([
      new Promise((resolve, reject) => {
        lines.on("line", (line) => {
          const link = line.match(/orca:\/\/pair\?code=[\w-]+/);
          if (link) resolve(link[0]);
        });
        exited.then(() => reject(Error("The scratch host exited before offering to pair. See " + path.join(dir, "host.log"))));
      }),
      new Promise((_, reject) => { timer = setTimeout(() => reject(Error("The scratch host did not start in time")), START_TIMEOUT_MS); }),
    ]).finally(() => clearTimeout(timer));
    return offer;
  }
  async function halt() {
    lines?.close();
    if (child?.pid && child.exitCode === null && child.signalCode === null) {
      try { process.kill(-child.pid, "SIGTERM"); } catch { /* already gone */ }
      await exited;
    }
  }
  const host = {
    name, build, dir, profile, project, env, git,
    offer: "",
    get pid() { return child?.pid; },
    /** What the provider itself saw, counted apart from anything the client did. */
    ledger(kind) {
      const file = path.join(bin, "ledger.jsonl");
      const rows = fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];
      return kind ? rows.filter((row) => row.kind === kind) : rows;
    },
    /** Let a `work <name>` turn finish. */
    release: (scene) => fs.writeFileSync(path.join(bin, "release", scene), ""),
    async stop({ keep = false } = {}) {
      if (stopped) return;
      stopped = true;
      await halt();
      await stopDaemons(profile);
      fs.closeSync(log);
      if (!keep) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    },
  };
  try {
    host.offer = await start();
    assert.ok(fs.existsSync(profile), "The host did not use the scratch profile");
  }
  catch (error) { await host.stop({ keep: true }); throw error; }
  return host;
}

module.exports = { startTrunkHost, trunkBuild, sleep };
