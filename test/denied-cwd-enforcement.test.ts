import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { normalizeOutputError } from "../src/acp/error-normalization.js";
import { loadResolvedConfig, toConfigDisplay } from "../src/cli/config.js";
import { acp, defineFlow, FlowRunner } from "../src/flows.js";
import {
  createAcpRuntime,
  createAgentRegistry,
  createFileSessionStore,
  createSharedAcpRuntime,
  forkAgentSession,
  inspectAgentModels,
  listAgentSessions,
  type AcpRuntimeOptions,
} from "../src/runtime.js";
import { DISCARD_OUTPUT_FORMATTER } from "../src/session/execution/discard-output.js";
import {
  closeSession,
  createSession,
  ensureSession,
  listSessions,
  runOnce,
  sendSession,
  sendSessionDirect,
  setSessionConfigOption,
  setSessionMode,
  setSessionModel,
} from "../src/session/session.js";
import { fileExists, withTempHome } from "./runtime-test-helpers.js";

// These tests go through public entry points only and never name the guard module.

const CLI_PATH = fileURLToPath(new URL("../src/cli.js", import.meta.url));
const MOCK_AGENT_PATH = fileURLToPath(new URL("./mock-agent.js", import.meta.url));

type Fixture = {
  home: string;
  denied: string;
  allowed: string;
  pidFile: string;
  argv: string[];
  /** Raw, unguarded `--agent` value for the same adapter. */
  rawAgent: string;
  setPolicy: (roots: string[] | undefined) => Promise<void>;
  cli: (cwd: string, ...args: string[]) => Promise<CliResult>;
};

type CliResult = { code: number | null; stdout: string; stderr: string };

async function runCli(home: string, args: string[], stdin = ""): Promise<CliResult> {
  return await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI_PATH, ...args], {
      env: { ...process.env, HOME: home, USERPROFILE: home },
      cwd: home,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(stdin);
  });
}

async function withFixture(run: (fixture: Fixture) => Promise<void>): Promise<void> {
  await withTempHome("acpx-denied-cwd-", async (rawHome) => {
    const home = await fs.realpath(rawHome);
    const denied = path.join(home, "denied", "ws");
    const allowed = path.join(home, "denied-not", "ws");
    const pidFile = path.join(home, "agent.pid");
    await fs.mkdir(denied, { recursive: true });
    await fs.mkdir(allowed, { recursive: true });
    await fs.mkdir(path.join(home, ".acpx"));
    const argv = [
      process.execPath,
      MOCK_AGENT_PATH,
      "--supports-load-session",
      "--advertise-config-options",
      "--pid-file",
      pidFile,
    ];
    const setPolicy = async (deniedCwdRoots: string[] | undefined) =>
      await fs.writeFile(
        path.join(home, ".acpx", "config.json"),
        JSON.stringify({ deniedCwdRoots, agents: { mock: { argv } } }),
      );
    await setPolicy(["~/denied"]);
    try {
      await run({
        home,
        denied,
        allowed,
        pidFile,
        argv,
        rawAgent: argv.map((arg) => JSON.stringify(arg)).join(" "),
        setPolicy,
        cli: async (cwd, ...args) => await runCli(home, ["--cwd", cwd, "--approve-all", ...args]),
      });
    } finally {
      const configDir = path.join(home, ".acpx");
      if (!(await fs.stat(configDir).catch(() => undefined))?.isDirectory()) {
        // A test left something else there: no sessions to close, and listing them would throw.
        await fs.rm(configDir, { force: true });
      }
      for (const record of await listSessions()) {
        await closeSession(record.acpxRecordId);
      }
    }
  });
}

/** Session records, queue leases, locks and journals: anything acpx writes for a session. */
async function stateSnapshot(home: string): Promise<Record<string, string>> {
  const root = path.join(home, ".acpx");
  const files: Record<string, string> = {};
  for (const entry of await fs.readdir(root, { recursive: true, withFileTypes: true })) {
    if (entry.isFile()) {
      const file = path.join(entry.parentPath, entry.name);
      files[path.relative(root, file)] = await fs.readFile(file, "utf8");
    }
  }
  return files;
}

/** Runs an action that must be refused with no launch and no change to acpx state. */
async function assertInert<T>(fixture: Fixture, action: () => Promise<T>): Promise<T> {
  await fs.rm(fixture.pidFile, { force: true });
  const before = await stateSnapshot(fixture.home);
  const result = await action();
  assert.deepEqual(await stateSnapshot(fixture.home), before);
  assert.equal(await fileExists(fixture.pidFile), false, "an agent was launched");
  return result;
}

async function assertCliRefused(fixture: Fixture, cwd: string, ...args: string[]): Promise<void> {
  const label = args.slice(-4).join(" ");
  const result = await assertInert(fixture, async () => await fixture.cli(cwd, ...args));
  assert.equal(result.code, 1, `${label}: ${result.stdout}${result.stderr}`);
  assert.match(result.stderr, /Refusing to run an agent in /u, label);
  assert.ok(result.stderr.includes(path.join(fixture.home, "denied")), label);
}

async function assertRejected(fixture: Fixture, action: () => Promise<unknown>): Promise<void> {
  await assertInert(fixture, async () => {
    await assert.rejects(action, (error: unknown) => {
      assert.equal(normalizeOutputError(error).detailCode, "CWD_DENIED", String(error));
      return true;
    });
  });
}

function runtimeOptions(
  fixture: Fixture,
  overrides: Partial<AcpRuntimeOptions> = {},
): AcpRuntimeOptions {
  return {
    cwd: fixture.denied,
    sessionStore: createFileSessionStore({ stateDir: path.join(fixture.home, ".acpx") }),
    agentRegistry: createAgentRegistry({ overrides: { mock: fixture.argv } }),
    permissionMode: "deny-all",
    probeAgent: "mock",
    ...overrides,
  };
}

test("config: denied roots merge as a union that project config can only extend", async () => {
  await withTempHome("acpx-denied-config-", async (home) => {
    const cwd = path.join(home, "ws");
    const globalPath = path.join(home, ".acpx", "config.json");
    const projectPath = path.join(cwd, ".acpxrc.json");
    await fs.mkdir(cwd);
    await fs.mkdir(path.dirname(globalPath));
    assert.deepEqual((await loadResolvedConfig(cwd)).deniedCwdRoots, []);

    await fs.writeFile(globalPath, JSON.stringify({ deniedCwdRoots: ["~/sandbox/", "/srv/x"] }));
    const fromGlobal = [path.join(home, "sandbox"), path.resolve("/srv/x")];
    for (const attempt of [undefined, null, [], ["~/sandbox"]]) {
      await fs.writeFile(projectPath, JSON.stringify({ deniedCwdRoots: attempt }));
      assert.deepEqual((await loadResolvedConfig(cwd)).deniedCwdRoots, fromGlobal);
    }
    await fs.writeFile(projectPath, JSON.stringify({ deniedCwdRoots: ["~/ws/private"] }));
    const config = await loadResolvedConfig(cwd);
    assert.deepEqual(config.deniedCwdRoots, [...fromGlobal, path.join(cwd, "private")]);
    assert.deepEqual(toConfigDisplay(config).deniedCwdRoots, config.deniedCwdRoots);

    for (const [file, other] of [
      [projectPath, globalPath],
      [globalPath, projectPath],
    ]) {
      await fs.writeFile(other, "{}");
      for (const invalid of ["/srv", [""], ["relative"], [3]]) {
        await fs.writeFile(file, JSON.stringify({ deniedCwdRoots: invalid }));
        await assert.rejects(loadResolvedConfig(cwd), (error: Error) => {
          assert.match(error.message, /Invalid config deniedCwdRoots/u);
          assert.ok(error.message.includes(file));
          return true;
        });
      }
    }
  });
});

test("CLI: create, ensure, exec, list and compare refuse a denied cwd", async () => {
  await withFixture(async (fixture) => {
    const { home, denied, rawAgent } = fixture;
    const alias = path.join(home, "alias");
    await fs.symlink(path.join(home, "denied"), alias, "junction");

    for (const agent of [["mock"], ["--agent", rawAgent]]) {
      await assertCliRefused(fixture, denied, ...agent, "sessions", "new");
      await assertCliRefused(fixture, denied, ...agent, "sessions", "ensure");
      await assertCliRefused(fixture, denied, ...agent, "exec", "echo hi");
      await assertCliRefused(fixture, denied, ...agent, "sessions", "list");
    }
    await assertCliRefused(fixture, denied, "compare", "mock", "echo hi");
    await assertCliRefused(fixture, path.dirname(denied), "mock", "exec", "echo hi");
    await assertCliRefused(fixture, path.join(alias, "ws"), "--agent", rawAgent, "exec", "echo hi");
  });
});

test("CLI: json mode reports a structured refusal", async () => {
  await withFixture(async (fixture) => {
    const { denied, home, rawAgent } = fixture;
    const result = await assertInert(
      fixture,
      async () =>
        await fixture.cli(denied, "--format", "json", "--agent", rawAgent, "exec", "echo hi"),
    );
    assert.equal(result.code, 1);
    const payload = JSON.parse(result.stdout) as {
      error: { message: string; data: Record<string, unknown> };
    };
    assert.equal(payload.error.data.acpxCode, "RUNTIME");
    assert.equal(payload.error.data.detailCode, "CWD_DENIED");
    assert.ok(payload.error.message.includes(denied));
    assert.ok(payload.error.message.includes(path.join(home, "denied")));
  });
});

test("CLI: project config cannot lift a global root and can add its own", async () => {
  await withFixture(async (fixture) => {
    const { denied, allowed, argv } = fixture;
    await fs.writeFile(
      path.join(denied, ".acpxrc.json"),
      JSON.stringify({ deniedCwdRoots: [], agents: { own: { argv } } }),
    );
    await assertCliRefused(fixture, denied, "own", "exec", "echo hi");

    await fs.writeFile(
      path.join(allowed, ".acpxrc.json"),
      JSON.stringify({ deniedCwdRoots: [allowed] }),
    );
    const result = await assertInert(
      fixture,
      async () => await fixture.cli(allowed, "mock", "exec", "echo hi"),
    );
    assert.equal(result.code, 1, result.stderr);
    assert.match(result.stderr, /Refusing to run an agent in /u);
  });
});

test("a dangling config link refuses in the library and the CLI", async () => {
  await withFixture(async (fixture) => {
    const { home, allowed, argv, rawAgent, pidFile, cli } = fixture;
    const missing = path.join(home, "missing.json");
    const globalPath = path.join(home, ".acpx", "config.json");
    const refusedByCli = async () => {
      const result = await cli(allowed, "--format", "json", "--agent", rawAgent, "exec", "echo hi");
      assert.equal(result.code, 1, result.stdout + result.stderr);
      const payload = JSON.parse(result.stdout) as { error: { data: { detailCode?: string } } };
      assert.equal(payload.error.data.detailCode, "CWD_POLICY_UNAVAILABLE");
      assert.equal(await fileExists(pidFile), false, "an agent was launched");
    };

    await fs.rm(globalPath);
    await fs.symlink(missing, globalPath);
    await assert.rejects(inspectAgentModels({ agentCommand: argv, cwd: allowed }), (error) => {
      assert.equal(normalizeOutputError(error).detailCode, "CWD_POLICY_UNAVAILABLE");
      return true;
    });
    assert.equal(await fileExists(pidFile), false, "an agent was launched");
    await refusedByCli();

    // The project file may add roots, so losing it silently would drop them.
    await fs.rm(globalPath);
    await fs.symlink(missing, path.join(allowed, ".acpxrc.json"));
    await refusedByCli();
  });
});

test("a config directory that is not a directory refuses in the library and the CLI", async () => {
  await withFixture(async ({ home, allowed, argv, rawAgent, pidFile, cli }) => {
    const configDir = path.join(home, ".acpx");
    const file = path.join(home, "plain-file");
    const refused = (error: unknown) => {
      assert.equal(normalizeOutputError(error).detailCode, "CWD_POLICY_UNAVAILABLE");
      return true;
    };
    await fs.writeFile(file, "");

    for (const block of [() => fs.writeFile(configDir, ""), () => fs.symlink(file, configDir)]) {
      await fs.rm(configDir, { recursive: true, force: true });
      await block();
      await assert.rejects(inspectAgentModels({ agentCommand: argv, cwd: allowed }), refused);
      await assert.rejects(
        createSession({
          agentCommand: rawAgent,
          agentArgv: argv,
          cwd: allowed,
          permissionMode: "deny-all",
        }),
        refused,
      );
      const result = await cli(allowed, "--format", "json", "--agent", rawAgent, "exec", "echo hi");
      assert.equal(result.code, 1, result.stdout + result.stderr);
      const payload = JSON.parse(result.stdout) as { error: { data: { detailCode?: string } } };
      assert.equal(payload.error.data.detailCode, "CWD_POLICY_UNAVAILABLE");
      assert.equal(await fileExists(pidFile), false, "an agent was launched");
    }
  });
});

test("a regular file as the CLI working directory hides no project config silently", async () => {
  await withFixture(async ({ home, rawAgent, pidFile, cli }) => {
    const file = path.join(home, "plain-file");
    await fs.writeFile(file, "");
    const result = await cli(file, "--format", "json", "--agent", rawAgent, "exec", "echo hi");
    assert.equal(result.code, 1, result.stdout + result.stderr);
    const payload = JSON.parse(result.stdout) as { error: { data: { detailCode?: string } } };
    assert.equal(payload.error.data.detailCode, "CWD_POLICY_UNAVAILABLE");
    assert.equal(await fileExists(pidFile), false, "an agent was launched");
  });
});

test("CLI: a saved session with unguarded argv is refused cold and warm, and still closes", async () => {
  await withFixture(async (fixture) => {
    const { denied, rawAgent, setPolicy, cli } = fixture;
    const raw = ["--agent", rawAgent];
    await setPolicy(undefined);
    const created = await cli(denied, ...raw, "sessions", "new");
    assert.equal(created.code, 0, created.stderr);

    const assertAllRefused = async () => {
      await setPolicy(["~/denied"]);
      await assertCliRefused(fixture, denied, ...raw, "echo again");
      await assertCliRefused(fixture, denied, ...raw, "prompt", "--no-wait", "echo again");
      await assertCliRefused(fixture, denied, ...raw, "sessions", "ensure");
      await assertCliRefused(fixture, denied, ...raw, "set-mode", "plan");
      await assertCliRefused(fixture, denied, ...raw, "set", "reasoning_effort", "high");
      await assertCliRefused(fixture, denied, ...raw, "steer", "echo again");
    };
    await assertAllRefused();

    await setPolicy(undefined);
    const warm = await cli(denied, ...raw, "echo warm");
    assert.equal(warm.code, 0, warm.stderr);
    assert.match(warm.stdout, /warm/u);
    const [record] = await listSessions();
    // A live queue owner keeps its heartbeat lease fresh, so only the record is compared here.
    const before = JSON.stringify(record.messages);
    await setPolicy(["~/denied"]);
    for (const args of [["echo again"], ["set-mode", "plan"], ["steer", "echo again"]]) {
      const refused = await cli(denied, ...raw, ...args);
      assert.equal(refused.code, 1, refused.stderr);
      assert.match(refused.stderr, /Refusing to run an agent in /u);
    }
    assert.equal(JSON.stringify((await listSessions())[0].messages), before);

    const closed = await cli(denied, ...raw, "sessions", "close");
    assert.equal(closed.code, 0, closed.stderr);
    assert.equal((await listSessions())[0].closed, true);
  });
});

test("queue owner: a payload for a saved session in a denied cwd launches nothing", async () => {
  await withFixture(async (fixture) => {
    const { home, denied, argv, pidFile, setPolicy } = fixture;
    await setPolicy(undefined);
    const record = await createSession({
      agentCommand: fixture.rawAgent,
      agentArgv: argv,
      cwd: denied,
      permissionMode: "deny-all",
    });
    await fs.rm(pidFile);
    const payload = (extra: object) =>
      JSON.stringify({
        sessionId: record.acpxRecordId,
        permissionMode: "deny-all",
        ttlMs: 1,
        ...extra,
      });

    // Roots of the submitting client reach the owner; the global list needs no payload.
    const forwarded = await runCli(home, ["__queue-owner"], payload({ deniedCwdRoots: [denied] }));
    assert.notEqual(forwarded.code, 0);
    assert.match(forwarded.stderr, /Refusing to run an agent in /u);
    await setPolicy(["~/denied"]);
    const global = await runCli(home, ["__queue-owner"], payload({}));
    assert.notEqual(global.code, 0);
    assert.match(global.stderr, /Refusing to run an agent in /u);
    assert.equal(await fileExists(pidFile), false);
  });
});

test("session library: every entry point refuses without passing any option", async () => {
  await withFixture(async (fixture) => {
    const { denied, argv, rawAgent, setPolicy } = fixture;
    const agent = { agentCommand: rawAgent, agentArgv: argv, permissionMode: "deny-all" as const };
    const prompt = [{ type: "text" as const, text: "echo hi" }];
    const outputFormatter = DISCARD_OUTPUT_FORMATTER;
    await assertRejected(fixture, () => createSession({ ...agent, cwd: denied }));
    await assertRejected(fixture, () => ensureSession({ ...agent, cwd: denied }));
    await assertRejected(fixture, () =>
      runOnce({ ...agent, cwd: denied, prompt, outputFormatter }),
    );

    await setPolicy(undefined);
    const { acpxRecordId: sessionId } = await createSession({ ...agent, cwd: denied });
    await setPolicy(["~/denied"]);
    const send = { sessionId, prompt, outputFormatter, permissionMode: "deny-all" as const };
    await assertRejected(fixture, () => sendSession(send));
    await assertRejected(fixture, () => sendSessionDirect(send));
    await assertRejected(fixture, () => setSessionMode({ sessionId, modeId: "plan" }));
    await assertRejected(fixture, () => setSessionModel({ sessionId, modelId: "m" }));
    await assertRejected(fixture, () =>
      setSessionConfigOption({ sessionId, configId: "reasoning_effort", value: "high" }),
    );
    // Resuming into a denied cwd must not close the session it would have replaced.
    await assertRejected(fixture, () =>
      createSession({ ...agent, cwd: denied, resumeSessionId: sessionId }),
    );
  });
});

test("embedded runtime: ensure, saved sessions, controls and probes refuse", async () => {
  await withFixture(async (fixture) => {
    const { denied, argv, setPolicy } = fixture;
    const session = { sessionKey: "embedded", agent: "mock" };
    for (const mode of ["persistent", "oneshot"] as const) {
      const runtime = createAcpRuntime(runtimeOptions(fixture));
      await assertRejected(fixture, () => runtime.ensureSession({ ...session, mode }));
      await runtime.shutdown();
    }

    await setPolicy(undefined);
    const warm = createAcpRuntime(runtimeOptions(fixture));
    await warm.ensureSession({ ...session, mode: "persistent" });
    const cold = createAcpRuntime(runtimeOptions(fixture));
    await setPolicy(["~/denied"]);
    try {
      for (const runtime of [cold, warm]) {
        const handle = await runtime.findSession(session);
        assert.ok(handle);
        await assertRejected(fixture, () =>
          runtime.ensureSession({ ...session, mode: "persistent" }),
        );
        await assertRejected(fixture, () => runtime.setMode({ handle, mode: "plan" }));
        await assertRejected(fixture, () =>
          runtime.setConfigOption({ handle, key: "reasoning_effort", value: "high" }),
        );
        const outcome = await assertInert(
          fixture,
          async () =>
            await runtime.startTurn({ handle, text: "echo hi", mode: "prompt", requestId: "r" })
              .result,
        );
        assert.equal(outcome.status, "failed");
        assert.equal(outcome.status === "failed" && outcome.error.detailCode, "CWD_DENIED");
        const report = await assertInert(fixture, async () => await runtime.doctor());
        assert.equal(report.ok, false);
        assert.match(report.details?.join("\n") ?? "", /Refusing to run an agent in /u);
      }
    } finally {
      await Promise.all([cold.shutdown(), warm.shutdown()]);
    }

    const inspect = { agentCommand: argv, cwd: denied };
    await assertRejected(fixture, () => inspectAgentModels(inspect));
    await assertRejected(fixture, () => listAgentSessions(inspect));
    await assertRejected(fixture, () => forkAgentSession({ ...inspect, sessionId: "x" }));
  });
});

test("embedded runtime: a turn running when its cwd becomes denied takes no input but cancels", async () => {
  await withFixture(async (fixture) => {
    await fixture.setPolicy(undefined);
    const runtime = createAcpRuntime(runtimeOptions(fixture));
    const session = { sessionKey: "active", agent: "mock", mode: "persistent" as const };
    const handle = await runtime.ensureSession(session);
    const turn = runtime.startTurn({
      handle,
      text: "sleep 60000",
      mode: "prompt",
      requestId: "r",
    });
    await turn.promptStarted;
    await fixture.setPolicy(["~/denied"]);
    for (const action of [
      () => runtime.steerTurn({ handle, text: "echo hi", requestId: "s" }),
      () => runtime.setMode({ handle, mode: "plan" }),
      () => runtime.setConfigOption({ handle, key: "reasoning_effort", value: "high" }),
    ]) {
      await assert.rejects(action, /Refusing to run an agent in /u);
    }
    await turn.cancel();
    assert.equal((await turn.result).status, "cancelled");
    await runtime.close({ handle, reason: "test" });
    await runtime.shutdown();
  });
});

test("embedded runtime: its own deniedCwdRoots option adds to an empty global list", async () => {
  await withFixture(async (fixture) => {
    await fixture.setPolicy(undefined);
    const runtime = createAcpRuntime(runtimeOptions(fixture, { deniedCwdRoots: ["~/denied"] }));
    await assertRejected(fixture, () =>
      runtime.ensureSession({ sessionKey: "k", agent: "mock", mode: "persistent" }),
    );
    // The per-call directory is checked, not only the runtime's default.
    const handle = await runtime.ensureSession({
      sessionKey: "k",
      agent: "mock",
      mode: "persistent",
      cwd: fixture.allowed,
    });
    assert.equal(handle.cwd, fixture.allowed);
    await runtime.shutdown();
  });
});

test("shared runtime: ensure, turns and controls refuse", async () => {
  await withFixture(async (fixture) => {
    const { denied, argv, setPolicy } = fixture;
    const runtime = createSharedAcpRuntime({
      cwd: denied,
      agentRegistry: createAgentRegistry({ overrides: { mock: argv } }),
      permissionMode: "deny-all",
    });
    const session = { sessionKey: "shared", agent: "mock", mode: "persistent" as const };
    await assertRejected(fixture, () => runtime.ensureSession(session));

    await setPolicy(undefined);
    const handle = await runtime.ensureSession(session);
    await setPolicy(["~/denied"]);
    const outcome = await assertInert(
      fixture,
      async () =>
        await runtime.startTurn({ handle, text: "echo hi", mode: "prompt", requestId: "r" }).result,
    );
    assert.equal(outcome.status === "failed" && outcome.error.detailCode, "CWD_DENIED");
    await assertRejected(fixture, () => runtime.setMode({ handle, mode: "plan" }));
    await runtime.shutdown();
  });
});

test("flows: an ACP node that resolves to a denied cwd refuses", async () => {
  await withFixture(async (fixture) => {
    const { home, denied, allowed, pidFile, argv, rawAgent } = fixture;
    for (const isolated of [true, false]) {
      const runner = new FlowRunner({
        resolveAgent: () => ({
          agentName: "mock",
          agentCommand: rawAgent,
          agentArgv: argv,
          cwd: allowed,
        }),
        permissionMode: "deny-all",
        outputRoot: path.join(home, "runs"),
      });
      const flow = defineFlow({
        name: "denied",
        startAt: "ask",
        nodes: {
          ask: acp({ session: { isolated }, cwd: () => denied, prompt: () => "echo hi" }),
        },
        edges: [],
      });
      await assert.rejects(runner.run(flow, {}), /Refusing to run an agent in /u);
      assert.equal(await fileExists(pidFile), false);
      assert.deepEqual(await listSessions(), []);
    }
  });
});

test("allowed workspaces, including look-alike siblings, keep working", async () => {
  await withFixture(async (fixture) => {
    const { allowed, home, rawAgent, cli } = fixture;
    for (const agent of [["mock"], ["--agent", rawAgent]]) {
      const exec = await cli(allowed, ...agent, "exec", "echo exec-ok");
      assert.equal(exec.code, 0, exec.stderr);
      assert.match(exec.stdout, /exec-ok/u);
    }
    assert.equal((await cli(allowed, "mock", "sessions", "ensure")).code, 0);
    const prompt = await cli(allowed, "mock", "echo prompt-ok");
    assert.equal(prompt.code, 0, prompt.stderr);
    assert.match(prompt.stdout, /prompt-ok/u);
    assert.equal((await cli(home, "mock", "exec", "echo parent-ok")).code, 0);

    const runtime = createAcpRuntime(runtimeOptions(fixture, { cwd: allowed }));
    const handle = await runtime.ensureSession({
      sessionKey: "ok",
      agent: "mock",
      mode: "persistent",
    });
    const turn = runtime.startTurn({ handle, text: "echo hi", mode: "prompt", requestId: "r" });
    assert.equal((await turn.result).status, "completed");
    await runtime.shutdown();
  });
});
