import { lstatSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AgentCapabilities } from "@agentclientprotocol/sdk/unstable";
import { ClaudeSettingsUnavailableError, CopilotAcpUnsupportedError } from "../errors.js";
import { readWindowsEnvValue, resolveWindowsExecutablePath } from "../spawn-command-options.js";
import { type AcpClientOptions } from "../types.js";
import {
  claudeEgressAdmissionViolations,
  type CommandCheck,
  isExecutableFile,
  isLiaisonEgressCutoverOn,
  LIAISON_EGRESS_CUTOVER_ENV,
  LIAISON_EGRESS_CUTOVER_FILE_ENV,
} from "./claude-egress-contract.js";
import { loadClaudeUserInstructions } from "./claude-user-instructions.js";
import { loadClaudeUserPlugin } from "./claude-user-plugin.js";
import { basenameToken, splitCommandLine } from "./client-process.js";

const DEFAULT_AGENT_CLOSE_AFTER_STDIN_END_MS = 100;
const QODER_AGENT_CLOSE_AFTER_STDIN_END_MS = 750;
const GEMINI_ACP_STARTUP_TIMEOUT_MS = 15_000;
const CLAUDE_ACP_SESSION_CREATE_TIMEOUT_MS = 60_000;
const GEMINI_VERSION_TIMEOUT_MS = 2_000;
const GEMINI_ACP_FLAG_VERSION = [0, 33, 0] as const;
const COPILOT_HELP_TIMEOUT_MS = 2_000;
const CLAUDE_CODE_DEFAULT_SETTING_SOURCES = ["project", "local"] as const;

type AgentCommandContext = {
  env: NodeJS.ProcessEnv;
  readOutput: (
    command: string,
    args: readonly string[],
    timeoutMs: number,
    diagnostic?: boolean,
  ) => Promise<string | undefined>;
};

type GeminiVersion = {
  raw: string;
  parts: [number, number, number];
};

const QODER_BENIGN_STDOUT_LINES = new Set([
  "Received interrupt signal. Cleaning up resources...",
  "Cleanup completed. Exiting...",
]);

function isQoderCommand(command: string): boolean {
  const name = basenameToken(command);
  return name === "qoder" || name === "qodercli";
}

export function resolveAgentCloseAfterStdinEndMs(agentCommand: string): number {
  const { command } = splitCommandLine(agentCommand);
  return isQoderCommand(command)
    ? QODER_AGENT_CLOSE_AFTER_STDIN_END_MS
    : DEFAULT_AGENT_CLOSE_AFTER_STDIN_END_MS;
}

export function shouldIgnoreNonJsonAgentOutputLine(
  agentCommand: string,
  trimmedLine: string,
): boolean {
  const { command } = splitCommandLine(agentCommand);
  return isQoderCommand(command) && QODER_BENIGN_STDOUT_LINES.has(trimmedLine);
}

export function isGeminiAcpCommand(command: string, args: readonly string[]): boolean {
  return (
    basenameToken(command) === "gemini" &&
    (args.includes("--acp") || args.includes("--experimental-acp"))
  );
}

export function isClaudeAcpCommand(command: string, args: readonly string[]): boolean {
  const commandToken = basenameToken(command);
  if (commandToken === "claude-agent-acp") {
    return true;
  }
  return args.some((arg) => arg.includes("claude-agent-acp"));
}

// Package names the Claude Code ACP adapter reports in its initialize agentInfo,
// current and former (@zed-industries/claude-code-acp).
const CLAUDE_ADAPTER_NAMES = ["claude-agent-acp", "claude-code-acp"] as const;

export function isClaudeAgentInfoName(name: unknown): boolean {
  return typeof name === "string" && CLAUDE_ADAPTER_NAMES.some((adapter) => name.includes(adapter));
}

// Executables the global acpx config declares as Claude family
// (`agents.<name>.family: "claude"`), for wrappers whose name says nothing.
export function declaredClaudeFamilyExecutables(home: string = os.homedir()): Set<string> {
  const executables = new Set<string>();
  for (const entry of readGlobalConfigAgents(home)) {
    const executable = entry.family === "claude" ? agentEntryExecutable(entry) : undefined;
    if (executable) {
      executables.add(executable);
    }
  }
  return executables;
}

function readGlobalConfigAgents(home: string): Record<string, unknown>[] {
  let config: unknown;
  try {
    config = JSON.parse(readFileSync(path.join(home, ".acpx", "config.json"), "utf8"));
  } catch {
    return []; // absent or invalid: the config loader reports it
  }
  const agents = isPlainObject(config) ? config.agents : undefined;
  return isPlainObject(agents) ? Object.values(agents).filter(isPlainObject) : [];
}

function agentEntryExecutable(entry: Record<string, unknown>): string | undefined {
  const argv: unknown = entry.argv;
  const executable: unknown = Array.isArray(argv)
    ? argv[0]
    : typeof entry.command === "string"
      ? splitCommandLine(entry.command.trim()).command
      : undefined;
  return typeof executable === "string" && executable.length > 0 ? executable : undefined;
}

export type ClaudeFamilyEvidence = {
  command: string;
  args: readonly string[];
  agentInfoName?: unknown;
  home?: string;
};

// Claude family: the Claude Code ACP adapter however it is launched. Any one
// signal suffices: the adapter's own initialize identity, a declaration in the
// global acpx config, or the adapter's command name.
export function isClaudeFamilyAgent(evidence: ClaudeFamilyEvidence): boolean {
  return (
    isClaudeAgentInfoName(evidence.agentInfoName) ||
    declaredClaudeFamilyExecutables(evidence.home).has(evidence.command) ||
    isClaudeAcpCommand(evidence.command, evidence.args)
  );
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function isCopilotAcpCommand(command: string, args: readonly string[]): boolean {
  return basenameToken(command) === "copilot" && args.includes("--acp");
}

export function isQoderAcpCommand(command: string, args: readonly string[]): boolean {
  return isQoderCommand(command) && args.includes("--acp");
}

export function isCursorAcpCommand(command: string, args: readonly string[]): boolean {
  const commandToken = basenameToken(command);
  return commandToken === "cursor-agent" || (commandToken === "agent" && args.includes("acp"));
}

export function isDevinAcpCommand(command: string, args: readonly string[]): boolean {
  return (
    basenameToken(command) === "devin" &&
    (args.includes("acp") || args.includes("--acp") || args.includes("--experimental-acp"))
  );
}

function hasCommandFlag(args: readonly string[], flagName: string): boolean {
  return args.some((arg) => arg === flagName || arg.startsWith(`${flagName}=`));
}

function normalizeQoderAllowedToolName(tool: string): string {
  switch (tool.trim().toLowerCase()) {
    case "bash":
    case "glob":
    case "grep":
    case "ls":
    case "read":
    case "write":
      return tool.trim().toUpperCase();
    default:
      return tool.trim();
  }
}

export function buildQoderAcpCommandArgs(
  initialArgs: readonly string[],
  options: Pick<AcpClientOptions, "sessionOptions">,
): string[] {
  const args = [...initialArgs];
  const sessionOptions = options.sessionOptions;

  if (typeof sessionOptions?.maxTurns === "number" && !hasCommandFlag(args, "--max-turns")) {
    args.push(`--max-turns=${sessionOptions.maxTurns}`);
  }

  if (
    Array.isArray(sessionOptions?.allowedTools) &&
    !hasCommandFlag(args, "--allowed-tools") &&
    !hasCommandFlag(args, "--disallowed-tools")
  ) {
    const encodedTools = sessionOptions.allowedTools.map(normalizeQoderAllowedToolName).join(",");
    args.push(`--allowed-tools=${encodedTools}`);
  }

  return args;
}

export function resolveGeminiAcpStartupTimeoutMs(): number {
  const raw = process.env.ACPX_GEMINI_ACP_STARTUP_TIMEOUT_MS;
  if (typeof raw === "string" && raw.trim().length > 0) {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed > 0) {
      return Math.round(parsed);
    }
  }
  return GEMINI_ACP_STARTUP_TIMEOUT_MS;
}

export function resolveClaudeAcpSessionCreateTimeoutMs(): number {
  const raw = process.env.ACPX_CLAUDE_ACP_SESSION_CREATE_TIMEOUT_MS;
  if (typeof raw === "string" && raw.trim().length > 0) {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed > 0) {
      return Math.round(parsed);
    }
  }
  return CLAUDE_ACP_SESSION_CREATE_TIMEOUT_MS;
}

function parseGeminiVersion(value: string | undefined): GeminiVersion | undefined {
  if (typeof value !== "string") {
    return undefined;
  }

  const normalized = value.trim();
  const match = normalized.match(/(\d+)\.(\d+)\.(\d+)/);
  if (!match) {
    return undefined;
  }

  return {
    raw: normalized,
    parts: [Number(match[1]), Number(match[2]), Number(match[3])],
  };
}

function compareVersionParts(left: readonly number[], right: readonly number[]): number {
  for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
    const leftPart = left[index] ?? 0;
    const rightPart = right[index] ?? 0;
    if (leftPart !== rightPart) {
      return leftPart - rightPart;
    }
  }
  return 0;
}

async function detectGeminiVersion(
  command: string,
  context: AgentCommandContext,
  diagnostic = false,
): Promise<GeminiVersion | undefined> {
  const output = await context.readOutput(
    command,
    ["--version"],
    GEMINI_VERSION_TIMEOUT_MS,
    diagnostic,
  );
  const versionLine = output
    ?.split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => /\d+\.\d+\.\d+/.test(line));
  return parseGeminiVersion(versionLine);
}

export async function resolveGeminiCommandArgs(
  command: string,
  args: readonly string[],
  context: AgentCommandContext,
): Promise<string[]> {
  if (basenameToken(command) !== "gemini" || !args.includes("--acp")) {
    return [...args];
  }

  const version = await detectGeminiVersion(command, context);
  if (version && compareVersionParts(version.parts, GEMINI_ACP_FLAG_VERSION) < 0) {
    return args.map((arg) => (arg === "--acp" ? "--experimental-acp" : arg));
  }

  return [...args];
}

export async function buildGeminiAcpStartupTimeoutMessage(
  command: string,
  context: AgentCommandContext,
): Promise<string> {
  const parts = [
    "Gemini CLI ACP startup timed out before initialize completed.",
    "This usually means the local Gemini CLI is waiting on interactive OAuth or has incompatible ACP subprocess behavior.",
  ];

  const version = await detectGeminiVersion(command, context, true);
  if (version) {
    parts.push(`Detected Gemini CLI version: ${version.raw}.`);
  }

  const env = context.env;
  if (!env.GEMINI_API_KEY && !env.GOOGLE_API_KEY) {
    parts.push("No GEMINI_API_KEY or GOOGLE_API_KEY was set for non-interactive auth.");
  }

  parts.push("Try upgrading Gemini CLI and using API-key-based auth for non-interactive ACP runs.");
  return parts.join(" ");
}

export function buildClaudeAcpSessionCreateTimeoutMessage(): string {
  return [
    "Claude ACP session creation timed out before session/new completed.",
    "This matches the known persistent-session stall seen with some Claude Code and @agentclientprotocol/claude-agent-acp combinations.",
    "In harnessed or non-interactive runs, prefer --approve-all with nonInteractivePermissions=deny, upgrade Claude Code and the Claude ACP adapter, or use acpx claude exec as a one-shot fallback.",
  ].join(" ");
}

function buildCopilotAcpUnsupportedMessage(): string {
  return [
    "GitHub Copilot CLI ACP stdio mode is not available in the installed copilot binary.",
    "acpx copilot expects a Copilot CLI release that supports --acp --stdio.",
    "Detected copilot --help output without --acp support.",
    "Upgrade GitHub Copilot CLI to a release with ACP stdio support, or use --agent with another ACP-compatible adapter in the meantime.",
  ].join(" ");
}

export async function ensureCopilotAcpSupport(
  command: string,
  context: AgentCommandContext,
): Promise<void> {
  const helpOutput = await context.readOutput(command, ["--help"], COPILOT_HELP_TIMEOUT_MS);
  if (typeof helpOutput === "string" && !helpOutput.includes("--acp")) {
    throw new CopilotAcpUnsupportedError(buildCopilotAcpUnsupportedMessage(), {
      retryable: false,
    });
  }
}

// Where a Claude session's settings come from. Defaults: the process environment,
// the user's home, no project directory.
export type ClaudeSettingsContext = {
  env?: NodeJS.ProcessEnv;
  home?: string;
  cwd?: string;
  isUsable?: CommandCheck;
};

export function buildClaudeCodeOptionsMeta(
  options: AcpClientOptions["sessionOptions"],
  claudeAcp = false,
  context: ClaudeSettingsContext = {},
): Record<string, unknown> | undefined {
  const claudeCodeOptions: Record<string, unknown> = {};
  const meta: Record<string, unknown> = {};
  if (options) {
    assignClaudeCodeOptions(claudeCodeOptions, options, claudeAcp);
  }
  if (claudeAcp) {
    assignClaudeCodeSettingIsolation(claudeCodeOptions, context);
    assignClaudeFamilySystemPrompt(meta, claudeCodeOptions, options, context.home);
  } else {
    assignClaudeCodeSystemPrompt(meta, options?.systemPrompt);
  }

  if (Object.keys(claudeCodeOptions).length > 0) {
    meta.claudeCode = { options: claudeCodeOptions };
  }

  if (Object.keys(meta).length === 0) {
    return undefined;
  }

  return meta;
}

// Every Claude-family session runs with one settings file, ~/.acpx/claude-settings.json,
// which carries the egress hooks of the declared contract
// (src/acp/claude-egress-contract.ts) once the egress cutover is on, in the agent
// environment the hooks inherit. Any failure refuses the session before a request is
// sent.
//
// The acpx permission policy decides every tool call Claude Code would ask about:
// - the managed tier makes Claude Code ignore allow rules from every other source
//   (the settings file, allowedTools); deny and ask rules move into it so they keep
//   applying. Bypass mode is never offered.
// - nothing the repository carries is executed or trusted: Claude Code reads project
//   configuration (.claude settings, hooks, skills, agents, commands, .mcp.json) from
//   an empty acpx-owned directory instead of the session directory. CLAUDE.md,
//   AGENTS.md imports and .claude/rules still load from the session directory.
//   Settings hooks run in, and see as CLAUDE_PROJECT_DIR, that empty directory; the
//   session directory is passed as ACPX_CLAUDE_PROJECT_DIR for the hook commands to
//   return to.
// - the operator's own skills and agents come from ~/.acpx/claude-user-plugin when
//   it exists (see claude-user-plugin.ts), and the user CLAUDE.md, flattened, from
//   ~/.acpx/claude-user-instructions.md, appended to the system prompt (see
//   claude-user-instructions.ts and assignClaudeCodeSystemPrompt).
// - the environment of the Claude Code process itself (whatever a launcher exported
//   before starting the adapter) is overridden for the switches that turn settings
//   hooks off, wrap them, add plugins or drop CLAUDE.md.
function assignClaudeCodeSettingIsolation(
  target: Record<string, unknown>,
  context: ClaudeSettingsContext,
): void {
  const env = context.env ?? process.env;
  assertClaudeIsolationNotEscaped(env);
  target.settingSources = resolveClaudeCodeSettingSources(env);
  const settings = loadClaudeCodeSettingsFile(
    claudeCodeSettingsFilePath(context.home),
    context.isUsable,
    isLiaisonEgressCutoverOn(env),
  );
  target.settings = settings;
  target.managedSettings = claudeManagedPermissionSettings(settings);
  target.allowDangerouslySkipPermissions = false;
  target.projectConfigRoot = ensureClaudeProjectConfigRoot(context.home);
  const plugin = loadClaudeUserPlugin(context.home);
  if (plugin) {
    target.plugins = [plugin];
  }
  target.env = {
    ...CLAUDE_CHILD_ENV_OVERRIDES,
    ...(context.cwd ? { [CLAUDE_PROJECT_DIR_ENV]: context.cwd } : {}),
  };
}

export const CLAUDE_PROJECT_DIR_ENV = "ACPX_CLAUDE_PROJECT_DIR";

const LIFTED_PERMISSION_RULES = ["deny", "ask"] as const;

function claudeManagedPermissionSettings(
  settings: Record<string, unknown>,
): Record<string, unknown> {
  const permissions = isPlainObject(settings.permissions) ? settings.permissions : {};
  const lifted: Record<string, string[]> = {};
  for (const key of LIFTED_PERMISSION_RULES) {
    const rules = permissions[key];
    if (rules === undefined) {
      continue;
    }
    if (!Array.isArray(rules) || !rules.every((rule) => typeof rule === "string")) {
      throw refuse(`Claude settings permissions.${key} is not a list of rules`);
    }
    lifted[key] = [...rules];
  }
  return { allowManagedPermissionRulesOnly: true, permissions: lifted };
}

export function claudeCodeSettingsFilePath(home: string = os.homedir()): string {
  return path.join(home, ".acpx", "claude-settings.json");
}

export function claudeProjectConfigRootPath(home: string = os.homedir()): string {
  return path.join(home, ".acpx", "claude-project-config");
}

// Created on first use; anything placed in it would be loaded as project
// configuration by every Claude session, so it must stay an empty real directory.
export function ensureClaudeProjectConfigRoot(home: string = os.homedir()): string {
  const dir = claudeProjectConfigRootPath(home);
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  } catch (error) {
    throw refuse(`Claude project configuration directory cannot be created: ${dir}`, error);
  }
  const stat = lstatSync(dir);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw refuse(`Claude project configuration directory is not a real directory: ${dir}`);
  }
  const entries = readdirSync(dir);
  if (entries.length > 0) {
    throw refuse(
      `Claude project configuration directory must be empty, found ${entries.toSorted().join(", ")}: ${dir}`,
    );
  }
  return dir;
}

// Launch-environment switches that stop Claude Code from running settings-file
// hooks (and with them the egress hooks), or that bring back the user settings.
const CLAUDE_HOOK_SURFACE_SWITCHES = ["CLAUDE_CODE_SIMPLE", "CLAUDE_CODE_SAFE_MODE"] as const;

// Values the Claude Code process gets whatever its launcher exported. The adapter
// builds the process environment as its own environment overlaid with the session
// options' env, so these reach the process even when a wrapper script set them.
// CLAUDE_CODE_SIMPLE / CLAUDE_CODE_SAFE_MODE turn settings hooks off,
// CLAUDE_CODE_SHELL_PREFIX runs every hook command through a program of its choice,
// CLAUDE_CODE_PLUGIN_DIRS loads plugins (with their hooks) acpx has not checked,
// CLAUDE_CODE_DISABLE_CLAUDE_MDS drops the project instructions.
export const CLAUDE_CHILD_ENV_OVERRIDES: Readonly<Record<string, string>> = Object.freeze({
  CLAUDE_CODE_SIMPLE: "0",
  CLAUDE_CODE_SAFE_MODE: "0",
  CLAUDE_CODE_SHELL_PREFIX: "",
  CLAUDE_CODE_PLUGIN_DIRS: "",
  CLAUDE_CODE_DISABLE_CLAUDE_MDS: "0",
});
const CLAUDE_INCLUDE_USER_SETTINGS_ENV = "ACPX_CLAUDE_INCLUDE_USER_SETTINGS";
// Names the settings `env` block must not set: they decide whether the egress hooks are
// live (the cutover switch and its marker file, the HOME and XDG_STATE_HOME the marker
// path derives from), so a derived settings file could turn redaction off or move it.
const CLAUDE_SETTINGS_ENV_FORBIDDEN = [
  LIAISON_EGRESS_CUTOVER_ENV,
  LIAISON_EGRESS_CUTOVER_FILE_ENV,
  "HOME",
  "XDG_STATE_HOME",
] as const;

function isSwitchSet(value: string | undefined): boolean {
  const normalized = value?.trim().toLowerCase();
  return !!normalized && normalized !== "0" && normalized !== "false";
}

function assertClaudeIsolationNotEscaped(env: NodeJS.ProcessEnv): void {
  if (isSwitchSet(env[CLAUDE_INCLUDE_USER_SETTINGS_ENV])) {
    throw refuse(
      `${CLAUDE_INCLUDE_USER_SETTINGS_ENV} is set; Claude-family sessions run only with ~/.acpx/claude-settings.json (render it with \`liaison acpx link --install\`), never with the user settings`,
    );
  }
  const switches = CLAUDE_HOOK_SURFACE_SWITCHES.filter((name) => isSwitchSet(env[name]));
  if (switches.length > 0) {
    throw refuse(
      `${switches.join(", ")} set in the agent environment turns the Claude Code settings hooks off, including the required egress hooks`,
    );
  }
}

function refuse(message: string, cause?: unknown): ClaudeSettingsUnavailableError {
  return new ClaudeSettingsUnavailableError(`${message}; refusing to start the session.`, {
    cause,
  });
}

function readSettingsJson(filePath: string, label: string): unknown {
  let text: string;
  try {
    text = readFileSync(filePath, "utf8");
  } catch (error) {
    throw refuse(`${label} is missing or unreadable: ${filePath}`, error);
  }
  try {
    return JSON.parse(text) as unknown;
  } catch (error) {
    throw refuse(`${label} is not valid JSON: ${filePath}`, error);
  }
}

// Keys a Claude settings file for acpx must not carry: they would let Claude Code
// approve tool calls the acpx permission policy has not seen.
const CLAUDE_SETTINGS_FILE_FORBIDDEN = ["permissions.allow", "permissions.defaultMode"] as const;

function forbiddenClaudeSettings(settings: Record<string, unknown>): string[] {
  const permissions = isPlainObject(settings.permissions) ? settings.permissions : {};
  const forbidden: string[] = CLAUDE_SETTINGS_FILE_FORBIDDEN.filter(
    (key) => permissions[key.slice("permissions.".length)] !== undefined,
  );
  const env = isPlainObject(settings.env) ? settings.env : {};
  for (const name of [
    ...Object.keys(CLAUDE_CHILD_ENV_OVERRIDES),
    CLAUDE_PROJECT_DIR_ENV,
    CLAUDE_INCLUDE_USER_SETTINGS_ENV,
    ...CLAUDE_SETTINGS_ENV_FORBIDDEN,
  ]) {
    if (env[name] !== undefined) {
      forbidden.push(`env.${name}`);
    }
  }
  return forbidden;
}

// Fail closed: a missing, unreadable or invalid file, one without the egress hook
// contract (among its other settings) while the cutover is on, one that carries only
// part of it, or one that carries allow rules, a default permission mode or a
// hook-disabling environment switch refuses the session.
export function loadClaudeCodeSettingsFile(
  filePath: string = claudeCodeSettingsFilePath(),
  isUsable: CommandCheck = isExecutableFile,
  cutover = true,
): Record<string, unknown> {
  const parsed = readSettingsJson(filePath, "Claude settings file");
  const problems = claudeEgressAdmissionViolations(parsed, cutover, isUsable);
  if (problems.length > 0) {
    const rule = cutover
      ? "Claude-family sessions require it once the egress cutover is on"
      : "before the egress cutover a file carries the whole contract or no egress hook";
    throw refuse(
      `Claude settings file does not carry the egress hook contract: ${filePath}: ${problems.join("; ")}. ${rule}; render it with \`liaison acpx link --install\``,
    );
  }
  const settings = parsed as Record<string, unknown>;
  const forbidden = forbiddenClaudeSettings(settings);
  if (forbidden.length > 0) {
    throw refuse(
      `Claude settings file sets ${forbidden.join(", ")}, which would let tool calls or hooks escape the acpx permission policy, or switch the egress hooks off: ${filePath}; re-render it with \`liaison acpx link --install\` (which never derives them)`,
    );
  }
  return settings;
}

export function resolveClaudeCodeSettingSources(env: NodeJS.ProcessEnv = process.env): string[] {
  assertClaudeIsolationNotEscaped(env);
  return [...CLAUDE_CODE_DEFAULT_SETTING_SOURCES];
}

function assignClaudeCodeOptions(
  target: Record<string, unknown>,
  options: NonNullable<AcpClientOptions["sessionOptions"]>,
  claudeAcp: boolean,
): void {
  if (
    typeof options.model === "string" &&
    options.model.trim().length > 0 &&
    (!claudeAcp || options.model.trim() !== "default")
  ) {
    target.model = options.model;
  }
  if (Array.isArray(options.allowedTools)) {
    target.allowedTools = [...options.allowedTools];
  }
  if (Array.isArray(options.disallowedTools)) {
    target.disallowedTools = [...options.disallowedTools];
  }
  if (typeof options.maxTurns === "number") {
    target.maxTurns = options.maxTurns;
  }
}

// The user instructions of a Claude-family session follow the base prompt (Claude
// Code's default, or the caller's replacement) and precede a caller-supplied append,
// the session-specific text, which stays last. The caller's own text is sent as given;
// saved session options keep it without the instructions.
function assignClaudeCodeSystemPrompt(
  target: Record<string, unknown>,
  systemPrompt: NonNullable<AcpClientOptions["sessionOptions"]>["systemPrompt"] | undefined,
  userInstructions?: string,
): void {
  if (typeof systemPrompt === "string" && systemPrompt.length > 0) {
    target.systemPrompt = joinPromptParts(systemPrompt, userInstructions);
    return;
  }
  if (isAppendSystemPrompt(systemPrompt)) {
    target.systemPrompt = { append: joinPromptParts(userInstructions, systemPrompt.append) };
    return;
  }
  if (userInstructions !== undefined) {
    target.systemPrompt = { append: userInstructions };
  }
}

// The composed prompt (user instructions included) goes both in _meta.systemPrompt
// and, unrecorded, as the SDK systemPrompt option.
function assignClaudeFamilySystemPrompt(
  meta: Record<string, unknown>,
  claudeCodeOptions: Record<string, unknown>,
  options: AcpClientOptions["sessionOptions"],
  home: string | undefined,
): void {
  assignClaudeCodeSystemPrompt(meta, options?.systemPrompt, loadClaudeUserInstructions(home));
  claudeCodeOptions.systemPrompt = unrecordedClaudeSystemPrompt(meta.systemPrompt);
}

// Claude Code records a conversation's system prompt on its first request and, by
// default, sends that record on every later request, load and resume, ignoring the
// prompt given at load or resume until compaction. A Claude-family session must get
// the current user instructions, so acpx passes the composed prompt as the SDK
// systemPrompt option (which the adapter applies over _meta.systemPrompt) with
// snapshot: false: rendered fresh on every request, never recorded, and a record an
// earlier session left is not used.
function unrecordedClaudeSystemPrompt(composed: unknown): Record<string, unknown> {
  if (typeof composed === "string") {
    return { type: "custom", prompt: composed, snapshot: false };
  }
  const append = (composed as { append?: string } | undefined)?.append;
  return {
    type: "preset",
    preset: "claude_code",
    ...(append === undefined ? {} : { append }),
    snapshot: false,
  };
}

function joinPromptParts(first: string | undefined, second: string | undefined): string {
  return [first, second].filter((part): part is string => part !== undefined).join("\n\n");
}

function isAppendSystemPrompt(
  value: NonNullable<AcpClientOptions["sessionOptions"]>["systemPrompt"],
): value is { append: string } {
  return (
    !!value &&
    typeof value === "object" &&
    typeof value.append === "string" &&
    value.append.length > 0
  );
}

/** Antigravity advertises its own append-only system prompt slot at initialize. */
export function advertisesAntigravitySystemPromptAppend(
  capabilityMeta: Record<string, unknown> | null | undefined,
): boolean {
  const antigravity = capabilityMeta?.antigravity as
    | { systemPrompt?: { append?: unknown } | null }
    | null
    | undefined;
  return antigravity?.systemPrompt?.append === true;
}

export function acceptsMcpTransport(
  agentCapabilities: AgentCapabilities | null | undefined,
  type: keyof NonNullable<AgentCapabilities["mcpCapabilities"]>,
): boolean {
  const { mcpCapabilities, _meta }: AgentCapabilities = agentCapabilities ?? {};
  const advertised = mcpCapabilities?.[type];
  if (advertised !== undefined || type !== "http") {
    return advertised === true;
  }
  const antigravity = _meta?.antigravity;
  return typeof antigravity === "object" && antigravity !== null;
}

export function withAntigravitySystemPrompt(
  meta: Record<string, unknown> | undefined,
  systemPrompt: NonNullable<AcpClientOptions["sessionOptions"]>["systemPrompt"] | undefined,
): Record<string, unknown> | undefined {
  if (!isAppendSystemPrompt(systemPrompt)) {
    return meta;
  }
  return { ...meta, antigravity: { systemPrompt: { append: systemPrompt.append } } };
}

export function resolveClaudeCodeExecutable(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  cwd?: string,
): string | undefined {
  if (platform !== "win32") {
    return undefined;
  }
  if (readWindowsEnvValue(env, "CLAUDE_CODE_EXECUTABLE")) {
    return undefined;
  }
  return resolveWindowsExecutablePath("claude", env, cwd);
}
