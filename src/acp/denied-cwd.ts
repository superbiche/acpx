import { lstatSync, readFileSync, realpathSync, statSync, type Stats } from "node:fs";
import os from "node:os";
import path from "node:path";
import { AcpxOperationalError, DeniedCwdError } from "../errors.js";

// `deniedCwdRoots` names directories no agent may run in: a root and everything below
// it. Containment is physical, as `pwd -P` sees it, so a symlink cannot rename its way
// around a root. The global config is read again at every check, never cached: library
// hosts, saved session records and warm queue owners obey it without passing anything.

function parseRoot(entry: string, home: string): string | undefined {
  const segments = entry.split(path.sep === "\\" ? /[\\/]/u : "/");
  if (entry !== entry.trim() || entry.includes("\0") || segments.includes("..")) {
    return undefined;
  }
  const expanded = segments[0] === "~" ? path.join(home, entry.slice(1)) : entry;
  return path.isAbsolute(expanded) ? path.resolve(expanded) : undefined;
}

/**
 * Validates a deny list and returns absolute, lexically normalized roots. A bad entry
 * throws: dropping it would silently allow what the operator meant to deny. `..` is
 * refused because its meaning after a symlink differs between shells and Node.
 */
export function parseDeniedCwdRoots(
  value: unknown,
  source: string,
  home: string = os.homedir(),
): string[] {
  if (value == null) {
    return [];
  }
  if (!Array.isArray(value)) {
    throw new Error(`Invalid config deniedCwdRoots in ${source}: expected array of paths`);
  }
  const roots = value.map((entry: unknown, index) => {
    const root = typeof entry === "string" ? parseRoot(entry, home) : undefined;
    if (root === undefined) {
      throw new Error(
        `Invalid config deniedCwdRoots[${index}] in ${source}: expected an absolute or ~/ path without ".." segments or surrounding whitespace`,
      );
    }
    return root;
  });
  return [...new Set(roots)];
}

function readGlobalDeniedCwdRoots(home: string): string[] {
  const configPath = path.join(home, ".acpx", "config.json");
  const payload = readConfigText(configPath);
  if (payload === undefined) {
    return [];
  }
  let config: unknown;
  try {
    config = JSON.parse(payload);
  } catch {
    // The parser's message can quote credentials from the file.
    throw policyUnavailable(`${configPath} is not valid JSON`);
  }
  if (!config || typeof config !== "object" || Array.isArray(config)) {
    throw policyUnavailable(`${configPath} is not a JSON object`);
  }
  return parsePolicyRoots((config as Record<string, unknown>).deniedCwdRoots, configPath, home);
}

function readConfigText(configPath: string): string | undefined {
  try {
    return readFileSync(configPath, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      assertGlobalConfigAbsent(configPath);
      return undefined;
    }
    throw policyUnavailable(`cannot read ${configPath} (${code})`);
  }
}

/**
 * Accepts a failed read as "no global config" only when nothing is there. A dangling link,
 * or a config directory that is not a directory, leaves the deny list unknown, not empty.
 */
export function assertGlobalConfigAbsent(configPath: string): void {
  const configDir = path.dirname(configPath);
  if (isAbsent(configDir)) {
    return;
  }
  if (!statExisting(configDir).isDirectory()) {
    throw policyUnavailable(`${configDir} is not a directory`);
  }
  assertConfigFileAbsent(configPath);
}

/** Same rule for a project config, naming the directory when that is what is wrong. */
export function assertProjectConfigAbsent(configPath: string): void {
  assertConfigFileAbsent(
    configPath,
    `Working directory is unavailable: ${path.dirname(configPath)}. It is not a directory.`,
  );
}

function assertConfigFileAbsent(configPath: string, notDirectoryReason?: string): void {
  if (!isAbsent(configPath, notDirectoryReason)) {
    throw danglingLink(configPath);
  }
}

/** ENOTDIR is not absence: something that exists is in the way. */
function isAbsent(target: string, notDirectoryReason?: string): boolean {
  try {
    lstatSync(target);
    return false;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      return true;
    }
    const reason = code === "ENOTDIR" ? notDirectoryReason : undefined;
    throw policyUnavailable(reason ?? `cannot inspect ${target} (${code})`);
  }
}

function statExisting(target: string): Stats {
  try {
    return statSync(target);
  } catch {
    throw danglingLink(target);
  }
}

function danglingLink(target: string): AcpxOperationalError {
  return policyUnavailable(`${target} is a symlink whose target is missing or unreadable`);
}

function parsePolicyRoots(value: unknown, source: string, home: string): string[] {
  try {
    return parseDeniedCwdRoots(value, source, home);
  } catch (error) {
    throw policyUnavailable((error as Error).message);
  }
}

function policyUnavailable(reason: string): AcpxOperationalError {
  return new AcpxOperationalError(
    `Refusing to run an agent: the deniedCwdRoots policy cannot be established: ${reason}`,
    {
      outputCode: "RUNTIME",
      detailCode: "CWD_POLICY_UNAVAILABLE",
      origin: "runtime",
      retryable: false,
    },
  );
}

/** Resolves symlinks in the part of the path that exists and keeps the rest as written. */
function physicalPath(target: string): string {
  const missing: string[] = [];
  let existing = path.resolve(target);
  while (true) {
    try {
      return path.join(realpathSync.native(existing), ...missing);
    } catch {
      const parent = path.dirname(existing);
      if (parent === existing) {
        return path.join(existing, ...missing);
      }
      missing.unshift(path.basename(existing));
      existing = parent;
    }
  }
}

function isWithin(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

/**
 * Throws {@link DeniedCwdError} when `cwd` is a denied root or lies below one.
 * `additionalRoots` only extends the global config's list; nothing can shorten it.
 */
export function assertCwdAllowed(cwd: string, additionalRoots?: readonly string[]): void {
  const home = os.homedir();
  const roots = new Set([
    ...readGlobalDeniedCwdRoots(home),
    ...parsePolicyRoots(additionalRoots, "the deniedCwdRoots option", home),
  ]);
  if (roots.size === 0) {
    return;
  }
  const physicalCwd = physicalPath(cwd);
  for (const root of roots) {
    if (isWithin(physicalPath(root), physicalCwd)) {
      throw new DeniedCwdError(path.resolve(cwd), root, physicalCwd);
    }
  }
}
