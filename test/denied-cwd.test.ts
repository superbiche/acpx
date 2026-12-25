import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { assertCwdAllowed, parseDeniedCwdRoots } from "../src/acp/denied-cwd.js";
import { normalizeOutputError } from "../src/acp/error-normalization.js";
import { DeniedCwdError } from "../src/runtime.js";
import { parseQueueOwnerPayload } from "../src/session/queue/owner-input.js";
import { withTempHome } from "./runtime-test-helpers.js";

const HOME = path.resolve("/home/someone");

async function writeGlobalConfig(home: string, content: unknown): Promise<void> {
  await fs.mkdir(path.join(home, ".acpx"), { recursive: true });
  await fs.writeFile(
    path.join(home, ".acpx", "config.json"),
    typeof content === "string" ? content : JSON.stringify(content),
  );
}

test("denied roots expand the home directory and normalize separators", () => {
  assert.deepEqual(
    parseDeniedCwdRoots(["~", "~/", "~/sandbox/", "/srv//x/./y/", "/srv/x/y"], "test", HOME),
    [HOME, path.join(HOME, "sandbox"), path.resolve("/srv/x/y")],
  );
  assert.deepEqual(parseDeniedCwdRoots(undefined, "test", HOME), []);
  assert.deepEqual(parseDeniedCwdRoots(null, "test", HOME), []);
  assert.deepEqual(parseDeniedCwdRoots([], "test", HOME), []);
});

test("denied roots reject every entry that could silently match nothing", () => {
  for (const entry of [
    "",
    " ",
    ".",
    "relative",
    "./relative",
    "../up",
    "/srv/../etc",
    "~/..",
    "~other/x",
    "$HOME/x",
    " /srv",
    "/srv ",
    "/srv\0",
    7,
    null,
    {},
  ]) {
    assert.throws(
      () => parseDeniedCwdRoots(["/ok", entry], "the-file", HOME),
      /Invalid config deniedCwdRoots\[1\] in the-file/u,
      `accepted ${JSON.stringify(entry)}`,
    );
  }
  for (const value of ["/srv", {}, true, 0]) {
    assert.throws(
      () => parseDeniedCwdRoots(value, "the-file", HOME),
      /Invalid config deniedCwdRoots in the-file: expected array/u,
    );
  }
});

test("a denied root covers itself and its subtree, not siblings, parents or look-alikes", async () => {
  await withTempHome("acpx-denied-", async (home) => {
    const root = path.join(home, "foo");
    await fs.mkdir(path.join(root, "a", "b"), { recursive: true });
    await fs.mkdir(path.join(home, "foobar"));
    const check = (cwd: string) => () => assertCwdAllowed(cwd, [root]);

    for (const cwd of [
      root,
      `${root}${path.sep}`,
      path.join(root, "a", "b"),
      path.join(root, "not-created", "yet"),
      path.join(root, "..hidden"),
      `${home}/foobar/../foo`,
    ]) {
      assert.throws(check(cwd), DeniedCwdError, cwd);
    }
    for (const cwd of [home, path.join(home, "foobar"), path.join(home, "fo"), `${root}/..`]) {
      assert.doesNotThrow(check(cwd), cwd);
    }
    assert.throws(() => assertCwdAllowed(home, [path.parse(home).root]), DeniedCwdError);
  });
});

test("containment is physical on both sides", async () => {
  await withTempHome("acpx-denied-", async (home) => {
    const real = path.join(home, "real");
    const outside = path.join(home, "outside");
    const alias = path.join(home, "alias");
    await fs.mkdir(path.join(real, "ws"), { recursive: true });
    await fs.mkdir(outside);
    await fs.symlink(real, alias, "junction");
    await fs.symlink(outside, path.join(real, "exit"), "junction");

    // An alias of the root, and a root that is itself an alias.
    assert.throws(() => assertCwdAllowed(path.join(alias, "ws"), [real]), DeniedCwdError);
    assert.throws(() => assertCwdAllowed(path.join(alias, "new"), [real]), DeniedCwdError);
    assert.throws(() => assertCwdAllowed(path.join(real, "ws"), [alias]), DeniedCwdError);
    // Like `pwd -P`: a link that leaves the root runs outside it.
    assert.doesNotThrow(() => assertCwdAllowed(path.join(real, "exit"), [real]));
  });
});

test("the refusal names the directory, its physical path and the denied root", async () => {
  await withTempHome("acpx-denied-", async (rawHome) => {
    const home = await fs.realpath(rawHome);
    const root = path.join(home, "root");
    const alias = path.join(home, "alias");
    await fs.mkdir(root);
    await fs.symlink(root, alias, "junction");
    assert.throws(
      () => assertCwdAllowed(alias, [root]),
      (error: unknown) => {
        assert.ok(error instanceof DeniedCwdError);
        assert.equal(error.cwd, alias);
        assert.equal(error.deniedRoot, root);
        assert.equal(
          error.message,
          `Refusing to run an agent in ${alias} (resolves to ${root}): deniedCwdRoots denies ${root} and everything below it`,
        );
        const { code, detailCode, origin, retryable } = normalizeOutputError(error);
        assert.deepEqual(
          { code, detailCode, origin, retryable },
          { code: "RUNTIME", detailCode: "CWD_DENIED", origin: "runtime", retryable: false },
        );
        return true;
      },
    );
  });
});

test("the global list always applies, is read afresh and cannot be shortened by options", async () => {
  await withTempHome("acpx-denied-", async (home) => {
    const cwd = path.join(home, "root");
    await fs.mkdir(cwd);
    assert.doesNotThrow(() => assertCwdAllowed(cwd));
    await writeGlobalConfig(home, { deniedCwdRoots: ["~/root"] });
    assert.throws(() => assertCwdAllowed(cwd), DeniedCwdError);
    assert.throws(() => assertCwdAllowed(cwd, []), DeniedCwdError);
    assert.throws(() => assertCwdAllowed(cwd, ["/elsewhere"]), DeniedCwdError);
    await writeGlobalConfig(home, {});
    assert.doesNotThrow(() => assertCwdAllowed(cwd));
  });
});

test("an unusable policy refuses instead of allowing, without quoting the config", async () => {
  await withTempHome("acpx-denied-", async (home) => {
    for (const content of [
      '{"auth":{"k":"s3cret"} oops',
      "[]",
      '{"deniedCwdRoots":["relative"]}',
      '{"deniedCwdRoots":"~/root"}',
    ]) {
      await writeGlobalConfig(home, content);
      assert.throws(
        () => assertCwdAllowed(home),
        (error: unknown) => {
          assert.equal(normalizeOutputError(error).detailCode, "CWD_POLICY_UNAVAILABLE");
          assert.doesNotMatch(String(error), /s3cret/u);
          return true;
        },
        content,
      );
    }
    await fs.rm(path.join(home, ".acpx", "config.json"));
    await fs.mkdir(path.join(home, ".acpx", "config.json"));
    assert.throws(() => assertCwdAllowed(home), /cannot read .*EISDIR/u);
    await fs.rm(path.join(home, ".acpx"), { recursive: true });
    assert.throws(() => assertCwdAllowed(home, ["relative"]), /the deniedCwdRoots option/u);
  });
});

test("a dangling config link is an unavailable policy, not an absent one", async () => {
  await withTempHome("acpx-denied-", async (home) => {
    const configDir = path.join(home, ".acpx");
    const config = path.join(configDir, "config.json");
    const target = path.join(home, "dotfiles");
    const refused = (error: unknown) => {
      assert.equal(normalizeOutputError(error).detailCode, "CWD_POLICY_UNAVAILABLE");
      assert.match(String(error), /is a symlink whose target is missing or unreadable/u);
      return true;
    };

    // The directory is linked: nothing is found at config.json either way.
    await fs.symlink(target, configDir, "junction");
    assert.throws(() => assertCwdAllowed(home), refused);
    await fs.mkdir(target);
    assert.doesNotThrow(() => assertCwdAllowed(home));

    // The file is linked, directly and through a second link.
    const hop = path.join(target, "hop.json");
    await fs.symlink(path.join(target, "missing.json"), hop);
    await fs.symlink(hop, config);
    assert.throws(() => assertCwdAllowed(home), refused);
    await fs.writeFile(path.join(target, "missing.json"), '{"deniedCwdRoots":["~"]}');
    assert.throws(() => assertCwdAllowed(home), DeniedCwdError);
  });
});

test("a config directory that is not a directory is an unavailable policy", async () => {
  await withTempHome("acpx-denied-", async (home) => {
    const configDir = path.join(home, ".acpx");
    const file = path.join(home, "plain-file");
    const refused = (error: unknown) => {
      assert.equal(normalizeOutputError(error).detailCode, "CWD_POLICY_UNAVAILABLE");
      assert.match(String(error), /\.acpx is not a directory/u);
      return true;
    };
    await fs.writeFile(file, "");

    // Controls: no directory, then a directory without a config.
    assert.doesNotThrow(() => assertCwdAllowed(home));
    await fs.mkdir(configDir);
    assert.doesNotThrow(() => assertCwdAllowed(home));
    await fs.rmdir(configDir);

    await fs.writeFile(configDir, "");
    assert.throws(() => assertCwdAllowed(home), refused);
    await fs.rm(configDir);
    await fs.symlink(file, configDir);
    assert.throws(() => assertCwdAllowed(home), refused);
  });
});

test("queue owner payloads carry denied roots and reject malformed ones", () => {
  const payload = { sessionId: "s", permissionMode: "deny-all" };
  assert.equal(parseQueueOwnerPayload(JSON.stringify(payload)).deniedCwdRoots, undefined);
  assert.deepEqual(
    parseQueueOwnerPayload(JSON.stringify({ ...payload, deniedCwdRoots: ["/srv/x"] }))
      .deniedCwdRoots,
    [path.resolve("/srv/x")],
  );
  assert.throws(
    () => parseQueueOwnerPayload(JSON.stringify({ ...payload, deniedCwdRoots: ["/x", 1] })),
    /deniedCwdRoots\[1\] in queue owner payload/u,
  );
});
