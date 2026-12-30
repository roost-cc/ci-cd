#!/usr/bin/env node
import {
  access,
  copyFile,
  cp,
  mkdir,
  readFile,
  readdir,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { constants, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { homedir, constants as osConstants } from 'node:os';

import { RunnerError, fail, reportError } from './runner-error.mjs';
import { CHILD_OUTPUT_LIMIT } from './child-output.mjs';
import { canScope, spawnInScope, stopScopes } from './scope.mjs';
import { openRecorder } from './recorder.mjs';
import { safeAssetStem } from './file-name.mjs';
import { isObject } from './is-object.mjs';
import { realTempDir } from './temp-dir.mjs';
import { formatTotals, readRunLog, totals } from './run-log.mjs';
import { HOOK_GIT_VARS, baseCommit, git, withoutHookGitVars } from './git.mjs';
import { GATE_MODES, droppingGateResult, runStages, sampleCheckout, workingDirectory } from './stages.mjs';
// PROMOTIONS: `.ci-cd.json` `promotion`, how a commit reaches main (see runPromotionGate).
import { PROMOTIONS, validateV2 } from './schemas.mjs';
import { QUEUE_USAGE, queueCommand } from './queue/cli.mjs';
import { DAY_MS } from './time.mjs';
import {
  DEPLOYMENT_CONFIG_ENV,
  createFixStates,
  formatFix,
  loadDeploymentConfig,
  planFixes,
  runUpgrade,
  settleFix,
} from './vulns-fix.mjs';

// Version 2, the gate contract, is checked against its schema (schemas.mjs).
const SUPPORTED_VERSIONS = [1, 2];
const STANDARD_ACTIONS = new Set([
  'format',
  'lint',
  'typecheck',
  'test',
  'build',
  'package',
  'deploy',
  'release',
  'stack',
]);
// The pre-push gate runs this fast subset of standard actions, in this order.
// `format` is excluded (it rewrites files; a gate checks, it does not mutate)
// and build/package/release/deploy/stack are excluded (too slow or the wrong
// stage for pre-push). `ci gate` runs the intersection of this set with the
// actions the repo *explicitly declares* in .ci-cd.json — never auto-detected
// toolchain actions — so a detected-but-unwired `npm run lint` can never break
// the gate. When the intersection is empty, the gate exits 0. A version 2
// config declares its gate in `stages` instead (stages.mjs).
const GATE_ACTIONS = ['lint', 'typecheck', 'test'];
const VALID_LANGUAGES = new Set(['node', 'typescript', 'python', 'go']);
const ALLOWED_MANAGER = new Set(['npm', 'pnpm', 'yarn', 'bun']);
const ALLOWED_PYTHON_TOOLS = new Set(['uv', 'pip', 'ruff', 'mypy', 'pytest', 'python', 'python3']);
const ALLOWED_GO_TOOLS = new Set(['go', 'gofmt', 'go vet', 'staticcheck']);
const BUILT_IN_TOOLCHAINS = {
  'node:pnpm': {
    detect: { files: ['pnpm-lock.yaml'] },
    actions: {
      format: nodeScript('pnpm', 'format'),
      lint: nodeScript('pnpm', 'lint'),
      test: nodeScript('pnpm', 'test'),
      build: nodeScript('pnpm', 'build'),
    },
  },
  'node:yarn': {
    detect: { files: ['yarn.lock'] },
    actions: {
      format: nodeScript('yarn', 'format'),
      lint: nodeScript('yarn', 'lint'),
      test: nodeScript('yarn', 'test'),
      build: nodeScript('yarn', 'build'),
    },
  },
  'node:bun': {
    detect: { files: ['bun.lockb', 'bun.lock'] },
    actions: {
      format: nodeScript('bun', 'format'),
      lint: nodeScript('bun', 'lint'),
      test: nodeScript('bun', 'test'),
      build: nodeScript('bun', 'build'),
    },
  },
  'node:npm': {
    detect: { files: ['package.json'] },
    actions: {
      format: nodeScript('npm', 'format'),
      lint: nodeScript('npm', 'lint'),
      test: nodeScript('npm', 'test'),
      build: nodeScript('npm', 'build'),
    },
  },
  'python:uv-ruff-pytest': {
    detect: { files: ['uv.lock', 'pyproject.toml'] },
    actions: {
      format: commandAction('uv run ruff format .', ['uv']),
      lint: commandAction('uv run ruff check .', ['uv']),
      test: commandAction('uv run pytest', ['uv']),
    },
  },
  'go:standard': {
    detect: { files: ['go.mod'] },
    actions: {
      format: {
        required_tools: ['gofmt'],
        helpers: { go: [{ tool: 'gofmt', args: ['-w', '.'] }] },
      },
      lint: {
        required_tools: ['go'],
        helpers: { go: [{ tool: 'go', args: ['vet', './...'] }] },
      },
      test: {
        required_tools: ['go'],
        helpers: { go: [{ tool: 'go', args: ['test', './...'] }] },
      },
    },
  },
};

function usage() {
  return `Usage:
  bin/ci run <action> [--config <path>] [--target <name>] [--platform <name>] [--working-directory <path>]
  bin/ci gate [--mode full|fast] [--budget-seconds <n>] [--force] [--config <path>] [--target <name>] [--platform <name>] [--working-directory <path>]
  bin/ci check <commit> [--force] [--target <name>] [--platform <name>] [--working-directory <path>]
  bin/ci validate [--config <path>] [--target <name>] [--platform <name>] [--working-directory <path>]
  bin/ci list-actions [--config <path>] [--working-directory <path>]
  bin/ci explain <action> [--config <path>] [--target <name>] [--platform <name>] [--working-directory <path>]
  bin/ci vulns [--working-directory <path>] [--fail-on critical|high|medium|low] [--base <ref>] [--config <path>] [--json <path>] [--ages]
  bin/ci vulns --fix [--lockfile <path>] [--working-directory <path>] [--fail-on critical|high|medium|low] [--base <ref>] [--config <path>] [--json <path>]
  bin/ci stats [--since <YYYY-MM-DD>] [--json]
  ${QUEUE_USAGE}

--force on gate and check, or CI_CD_FORCE=1 in the environment, reads no stored
pass: every stage runs, and each pass is stored again.

With CI_CD_DEPLOYMENT_CONFIG set, each version 2 gate and check appends one
record to the run log, <cache.run_log>/<project name>.jsonl. stats prints, for
each repo and entry point, the runs, the stages that ran and their seconds, and
the stages reused and the seconds they saved; --since counts only the runs that
finished on or after the date (UTC), and --json prints the rows as JSON.`;
}

function parseArgs(argv) {
  const [command, maybeAction, ...rest] = argv;
  if (!command || command === '-h' || command === '--help') {
    return { command: 'help', options: {} };
  }

  const needsAction = command === 'run' || command === 'explain';
  const needsCommit = command === 'check';
  const action = needsAction ? maybeAction : undefined;
  // check's commit is its first word that is not an option, before or after the options.
  let commit;
  const args = needsAction ? rest : [maybeAction, ...rest].filter(Boolean);
  const options = {
    config: '.ci-cd.json',
    workingDirectory: '.',
    target: process.env.CI_TARGET || '',
    platform: process.env.CI_PLATFORM || '',
  };

  // stats reads the run log of the deployment config, and no checkout or .ci-cd.json.
  const checkoutOptions = command !== 'stats';
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--config' && checkoutOptions) {
      options.config = requireValue(args, ++i, arg);
      options.configExplicit = true;
    } else if (arg === '--target' && checkoutOptions) options.target = requireValue(args, ++i, arg);
    else if (arg === '--platform' && checkoutOptions) options.platform = requireValue(args, ++i, arg);
    else if (arg === '--working-directory' && checkoutOptions) options.workingDirectory = requireValue(args, ++i, arg);
    else if (arg === '--fail-on' && command === 'vulns') options.failOn = requireValue(args, ++i, arg);
    else if (arg === '--json' && command === 'vulns') options.json = requireValue(args, ++i, arg);
    else if (arg === '--base' && command === 'vulns') options.base = requireValue(args, ++i, arg);
    else if (arg === '--ages' && command === 'vulns') options.ages = true;
    else if (arg === '--fix' && command === 'vulns') options.fix = true;
    else if (arg === '--lockfile' && command === 'vulns') options.lockfile = requireValue(args, ++i, arg);
    else if (arg === '--mode' && command === 'gate') options.mode = requireValue(args, ++i, arg);
    else if (arg === '--budget-seconds' && command === 'gate') options.budgetSeconds = requireValue(args, ++i, arg);
    else if (arg === '--force' && (command === 'gate' || command === 'check')) options.force = true;
    else if (arg === '--since' && command === 'stats') options.since = sinceDate(requireValue(args, ++i, arg));
    else if (arg === '--json' && command === 'stats') options.json = true;
    else if (needsCommit && commit === undefined && !arg.startsWith('-')) commit = arg;
    else fail(`Unknown option: ${arg}\n\n${usage()}`);
  }
  // CI_CD_FORCE=1 asks for a forced run where an entry point has no option of its own (a git hook).
  if (command === 'gate' || command === 'check') {
    const force = process.env.CI_CD_FORCE;
    if (force === '1') options.force = true;
    else if (force !== undefined) fail(`CI_CD_FORCE must be 1 or unset; got '${force}'.`);
    // A set CI_CD_ENTRY_POINT names the entry point of gate.json and the run log.
    if (process.env.CI_CD_ENTRY_POINT === '')
      fail('CI_CD_ENTRY_POINT must name an entry point or be unset; got an empty value.');
  }
  if (options.lockfile !== undefined && !options.fix) fail('--lockfile needs --fix.');
  if (options.mode !== undefined && !GATE_MODES.includes(options.mode)) {
    fail(`--mode must be one of ${GATE_MODES.join(', ')}; got '${options.mode}'.`);
  }
  if (options.budgetSeconds !== undefined) {
    if (options.mode !== 'fast') fail('--budget-seconds needs --mode fast.');
    const seconds = Number(options.budgetSeconds);
    if (!(seconds > 0)) fail(`--budget-seconds must be a number of seconds above 0; got '${options.budgetSeconds}'.`);
    options.budgetSeconds = seconds;
  }

  if (!['run', 'gate', 'check', 'validate', 'list-actions', 'explain', 'vulns', 'stats', 'help'].includes(command)) {
    fail(`Unknown command: ${command}\n\n${usage()}`);
  }
  if (needsAction && !action) {
    fail(`Command '${command}' requires an action name.\n\n${usage()}`);
  }
  if (needsCommit && (!commit || commit.startsWith('-'))) {
    fail(`Command 'check' requires a commit.\n\n${usage()}`);
  }
  // A config from anywhere but the commit would check steps the commit does not declare.
  if (needsCommit && options.configExplicit) {
    fail(`Command 'check' reads the commit's own .ci-cd.json; it takes no --config.\n\n${usage()}`);
  }
  return { command, action, commit, options };
}

// `stats --since <date>`: a date YYYY-MM-DD, as the start of that day in UTC,
// the time zone of a run record's `finished`.
function sinceDate(value) {
  const date = new Date(`${value}T00:00:00.000Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== value) {
    fail(`--since must be a date YYYY-MM-DD; got '${value}'.`);
  }
  return date;
}

function requireValue(args, index, option) {
  if (index >= args.length || args[index].startsWith('--')) {
    fail(`${option} requires a value.`);
  }
  return args[index];
}

async function loadConfig(options) {
  const baseDir = resolve(options.workingDirectory);
  const configPath = isAbsolute(options.config) ? options.config : resolve(baseDir, options.config);
  let raw;
  try {
    raw = await readFile(configPath, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') {
      fail(`Config file not found: ${configPath}. Pass --config or create .ci-cd.json at the consumer repo root.`);
    }
    throw error;
  }

  try {
    return { config: JSON.parse(raw), configPath, baseDir };
  } catch (error) {
    fail(`Malformed JSON in ${configPath}: ${error.message}`);
  }
}

// Checks the config as the repo declares it, before anything uses it: a
// version 2 file against its schema, any other by the v1 rules; then, for both,
// the --target and --platform of the command. Fails with every error found.
async function validateConfig(config, options) {
  const errors = isObject(config) && config.version === 2 ? await validateV2(config) : v1ConfigErrors(config);
  if (options.target) {
    if (!isObject(config.targets) || !Object.hasOwn(config.targets, options.target)) {
      errors.push(`Unknown target '${options.target}'. Known targets: ${knownKeys(config.targets)}.`);
    }
  }
  if (options.platform) {
    if (!hasPlatform(config.platforms, options.platform)) {
      errors.push(`Unknown platform '${options.platform}'. Known platforms: ${knownPlatforms(config.platforms)}.`);
    }
  }
  if (errors.length > 0) fail(`Config validation failed:\n- ${errors.join('\n- ')}`);
}

function v1ConfigErrors(config) {
  const errors = [];
  if (!isObject(config)) errors.push('Config root must be an object.');
  if (!SUPPORTED_VERSIONS.includes(config.version)) {
    errors.push(
      `Unsupported schema version '${config.version ?? '(missing)'}'. Supported versions: ${SUPPORTED_VERSIONS.join(', ')}.`,
    );
  }
  if (!isObject(config.project) || !nonEmptyString(config.project.name)) {
    errors.push('project.name is required and must be a non-empty string.');
  }
  if (config.languages !== undefined) {
    if (!Array.isArray(config.languages)) errors.push('languages must be an array.');
    else {
      for (const language of config.languages) {
        if (!nonEmptyString(language) || !VALID_LANGUAGES.has(language)) {
          errors.push(
            `Unsupported language '${String(language)}'. Supported languages: ${[...VALID_LANGUAGES].join(', ')}.`,
          );
        }
      }
    }
  }
  if (config.use_toolchains !== undefined && !arrayOfStrings(config.use_toolchains)) {
    errors.push('use_toolchains must be an array of strings.');
  }
  if (config.auto_detect_toolchains !== undefined && typeof config.auto_detect_toolchains !== 'boolean') {
    errors.push('auto_detect_toolchains must be a boolean.');
  }
  if (config.toolchains !== undefined) {
    validateToolchains(config.toolchains, errors);
  }
  if (config.actions === undefined) {
    if (!hasToolchainSource(config))
      errors.push(
        'actions is required when toolchain auto-detection is explicitly disabled (auto_detect_toolchains: false) and use_toolchains is not configured.',
      );
  } else if (!isObject(config.actions)) {
    errors.push('actions must be an object.');
  } else {
    for (const [name, spec] of Object.entries(config.actions)) {
      validateAction(name, spec, errors);
    }
  }
  if (config.targets !== undefined && !isObject(config.targets)) errors.push('targets must be an object when present.');
  if (config.platforms !== undefined && !Array.isArray(config.platforms) && !isObject(config.platforms)) {
    errors.push('platforms must be an array or object when present.');
  }
  errors.push(...vulnsConfigErrors(config.vulns));
  if (config.promotion !== undefined && !PROMOTIONS.includes(config.promotion)) {
    errors.push(`promotion must be one of ${PROMOTIONS.join(', ')}; got '${String(config.promotion)}'.`);
  }
  return errors;
}

// The action the command runs, from the resolved config, needs a target when
// it deploys or says so.
function requireTarget(spec, action, options) {
  if ((spec.target_required === true || action === 'deploy' || action === 'stack') && !options.target) {
    fail(`Config validation failed:\n- Action '${action}' requires --target or CI_TARGET.`);
  }
}

function validateAction(name, spec, errors) {
  if (!nonEmptyString(name)) errors.push('Action names must be non-empty strings.');
  if (!isObject(spec)) {
    errors.push(`actions.${name} must be an object.`);
    return;
  }
  if (!STANDARD_ACTIONS.has(name) && spec.custom !== true) {
    errors.push(`actions.${name} is not a standard action. Set custom: true to declare custom actions.`);
  }
  if (spec.commands !== undefined && !Array.isArray(spec.commands))
    errors.push(`actions.${name}.commands must be an array.`);
  if (spec.commands) {
    for (const [index, command] of spec.commands.entries()) {
      if (typeof command === 'string') {
        if (!command.trim()) errors.push(`actions.${name}.commands[${index}] must not be empty.`);
      } else if (!isObject(command) || !nonEmptyString(command.command)) {
        errors.push(`actions.${name}.commands[${index}] must be a command string or an object with command.`);
      }
    }
  }
  if (spec.env !== undefined && !isObject(spec.env)) errors.push(`actions.${name}.env must be an object.`);
  if (spec.required_env !== undefined && !arrayOfStrings(spec.required_env))
    errors.push(`actions.${name}.required_env must be an array of strings.`);
  if (spec.required_tools !== undefined && !arrayOfStrings(spec.required_tools))
    errors.push(`actions.${name}.required_tools must be an array of strings.`);
  if (spec.artifacts !== undefined && !Array.isArray(spec.artifacts))
    errors.push(`actions.${name}.artifacts must be an array.`);
  if (spec.helpers !== undefined) validateHelpers(name, spec.helpers, errors);
}

function validateHelpers(action, helpers, errors) {
  if (!isObject(helpers)) {
    errors.push(`actions.${action}.helpers must be an object.`);
    return;
  }
  if (helpers.node !== undefined) {
    if (!Array.isArray(helpers.node)) errors.push(`actions.${action}.helpers.node must be an array.`);
    else {
      for (const [index, helper] of helpers.node.entries()) {
        if (!isObject(helper) || !nonEmptyString(helper.script)) {
          errors.push(`actions.${action}.helpers.node[${index}] requires script.`);
        }
        if (helper.manager !== undefined && !ALLOWED_MANAGER.has(helper.manager)) {
          errors.push(
            `actions.${action}.helpers.node[${index}].manager must be one of ${[...ALLOWED_MANAGER].join(', ')}.`,
          );
        }
      }
    }
  }
  if (helpers.python !== undefined) {
    if (!Array.isArray(helpers.python)) errors.push(`actions.${action}.helpers.python must be an array.`);
    else {
      for (const [index, helper] of helpers.python.entries()) {
        if (!isObject(helper) || !nonEmptyString(helper.tool) || !ALLOWED_PYTHON_TOOLS.has(helper.tool)) {
          errors.push(
            `actions.${action}.helpers.python[${index}].tool must be one of ${[...ALLOWED_PYTHON_TOOLS].join(', ')}.`,
          );
        }
      }
    }
  }
  if (helpers.go !== undefined) {
    if (!Array.isArray(helpers.go)) errors.push(`actions.${action}.helpers.go must be an array.`);
    else {
      for (const [index, helper] of helpers.go.entries()) {
        if (!isObject(helper) || !nonEmptyString(helper.tool) || !ALLOWED_GO_TOOLS.has(helper.tool)) {
          errors.push(
            `actions.${action}.helpers.go[${index}].tool must be one of ${[...ALLOWED_GO_TOOLS].join(', ')}.`,
          );
        }
      }
    }
  }
}

function validateToolchains(toolchains, errors) {
  if (!isObject(toolchains)) {
    errors.push('toolchains must be an object.');
    return;
  }
  for (const [name, spec] of Object.entries(toolchains)) {
    if (!nonEmptyString(name)) errors.push('toolchain names must be non-empty strings.');
    if (!isObject(spec)) {
      errors.push(`toolchains.${name} must be an object.`);
      continue;
    }
    if (spec.detect !== undefined) {
      if (!isObject(spec.detect)) errors.push(`toolchains.${name}.detect must be an object.`);
      else if (spec.detect.files !== undefined && !arrayOfStrings(spec.detect.files)) {
        errors.push(`toolchains.${name}.detect.files must be an array of strings.`);
      }
    }
    if (!isObject(spec.actions)) {
      errors.push(`toolchains.${name}.actions is required and must be an object.`);
      continue;
    }
    for (const [action, actionSpec] of Object.entries(spec.actions)) {
      validateAction(action, actionSpec, errors);
    }
  }
}

async function resolveToolchains(config, baseDir) {
  const configuredToolchains = isObject(config.toolchains) ? config.toolchains : {};
  const availableToolchains = {
    ...BUILT_IN_TOOLCHAINS,
    ...configuredToolchains,
  };
  const selected = [];

  const configuredSelections = Array.isArray(config.use_toolchains) ? config.use_toolchains : [];
  for (const name of configuredSelections) {
    if (!availableToolchains[name]) {
      fail(
        `Unknown toolchain '${name}'. Known toolchains: ${Object.keys(availableToolchains).sort().join(', ') || '(none)'}.`,
      );
    }
    selected.push(name);
  }

  if (config.auto_detect_toolchains !== false) {
    for (const [name, spec] of Object.entries(BUILT_IN_TOOLCHAINS)) {
      if (!selected.includes(name) && (await detectsToolchain(spec, baseDir))) selected.push(name);
    }
    for (const [name, spec] of Object.entries(configuredToolchains)) {
      if (!selected.includes(name) && (await detectsToolchain(spec, baseDir))) selected.push(name);
    }
  }

  const actions = {};
  for (const name of selected) {
    for (const [action, spec] of Object.entries(availableToolchains[name].actions || {})) {
      if (!actions[action]) actions[action] = withToolchain(spec, name);
    }
  }
  const configuredActions = isObject(config.actions) ? config.actions : {};
  for (const [action, spec] of Object.entries(configuredActions)) {
    actions[action] = spec;
  }

  return { ...config, actions };
}

async function detectsToolchain(spec, baseDir) {
  const files = spec.detect?.files || [];
  if (files.length === 0) return false;
  for (const file of files) {
    try {
      await access(resolve(baseDir, file), constants.F_OK);
      return true;
    } catch {
      // Try the next detection file.
    }
  }
  return false;
}

function withToolchain(spec, name) {
  return { ...deepClone(spec), __toolchain: name };
}

async function validateRuntime(config, actionName, env, actionDir) {
  const spec = config.actions[actionName];
  const missingEnv = (spec.required_env || []).filter((name) => !env[name]);
  if (missingEnv.length > 0) {
    fail(`Action '${actionName}' requires missing environment variable(s): ${missingEnv.join(', ')}.`);
  }
  const requiredTools = new Set(spec.required_tools || []);
  if (actionName === 'release') {
    requiredTools.add('syft');
    requiredTools.add('cosign');
    requiredTools.add('gh');
  }
  for (const command of commandPlan(spec)) {
    const tool = firstCommandWord(command.command);
    if (tool && !isShellBuiltin(tool)) requiredTools.add(tool);
  }
  const missingTools = [];
  for (const tool of requiredTools) {
    if (!(await hasTool(tool, actionDir))) missingTools.push(tool);
  }
  if (missingTools.length > 0) {
    if (spec.skip_if_missing === true) {
      console.log(`ci-cd: skipping '${actionName}' because required tool(s) are missing: ${missingTools.join(', ')}`);
      return false;
    }
    if (spec.__toolchain) {
      fail(
        `Action '${actionName}' selected toolchain '${spec.__toolchain}' but required tool(s) are missing: ${missingTools.join(', ')}.\n` +
          `Selected default command(s): ${commandPlan(spec)
            .map((step) => step.command)
            .join(' && ')}\n` +
          `To fix: install the missing default tool(s), add them to this repo's dev toolchain, select a different toolchain with use_toolchains, or override actions.${actionName} in .ci-cd.json.`,
      );
    }
    fail(`Action '${actionName}' requires missing tool(s): ${missingTools.join(', ')}.`);
  }
  if (commandPlan(spec).length === 0 && actionName !== 'release') {
    if (spec.skip_if_missing === true) {
      console.log(`ci-cd: skipping '${actionName}' because it has no commands or helpers.`);
      return false;
    }
    fail(`Action '${actionName}' has no commands or helper steps.`);
  }
  return true;
}

function normalizeEnv(actionName, options, actionEnv = {}) {
  const env = withoutHookGitVars();
  env.CI_ACTION = actionName;
  env.CI_EVENT = env.CI_EVENT || 'local';
  env.CI_BRANCH = env.CI_BRANCH || '';
  env.CI_REF = env.CI_REF || '';
  env.CI_REF_NAME = env.CI_REF_NAME || env.CI_BRANCH || '';
  env.CI_TAG = env.CI_TAG || '';
  env.CI_RELEASE_NAME = env.CI_RELEASE_NAME || env.CI_TAG || env.CI_REF_NAME || '';
  env.CI_RELEASE_DRY_RUN = env.CI_RELEASE_DRY_RUN || '';
  env.CI_OIDC_TOKEN = env.CI_OIDC_TOKEN || '';
  env.CI_COMMIT_SHA = env.CI_COMMIT_SHA || '';
  env.CI_PR_TITLE = env.CI_PR_TITLE || '';
  if (options.target) env.CI_TARGET = options.target;
  else env.CI_TARGET = env.CI_TARGET || '';
  if (options.platform) env.CI_PLATFORM = options.platform;
  else env.CI_PLATFORM = env.CI_PLATFORM || '';
  env.CI_ARTIFACTS_DIR = env.CI_ARTIFACTS_DIR || '';
  // pnpm refuses to purge node_modules without a TTY confirmation
  // (ERR_PNPM_ABORTED_REMOVE_MODULES_DIR_NO_TTY), which hard-fails the pre-push
  // gate. pnpm gates that prompt on its own `ci` setting: with `ci` true it
  // rebuilds silently (`confirmModulesPurge && !ci` collapses to false) instead
  // of aborting. We flip that pnpm-scoped setting rather than the global `CI`
  // env var, whose blast radius is wide (test runners, prettier, and other tools
  // change behavior under `CI`); `pnpm_config_ci` is read only by pnpm. There is
  // no env var for `confirmModulesPurge` itself — pnpm 11 keeps it out of its
  // config schema, so only the CLI `--config.confirmModulesPurge` form sets it
  // and that cannot be injected centrally. The `pnpm_config_` prefix is
  // pnpm-specific, so npm never sees it and emits no unknown-config warning. In a
  // headless context (git hook / CI) let pnpm rebuild silently; when a human is
  // at a terminal, leave its prompt intact. Don't clobber a value the caller
  // already set, in either the lower- or upper-snake form pnpm accepts (guard on
  // undefined so an inherited process.env value or an action-declared env below
  // still wins).
  if (!process.stdin.isTTY && env.pnpm_config_ci === undefined && env.PNPM_CONFIG_CI === undefined) {
    env.pnpm_config_ci = 'true';
  }
  for (const [key, value] of Object.entries(actionEnv)) env[key] = String(value);
  // Strip again after the merge: an action's env must not restore the hook's vars.
  for (const name of HOOK_GIT_VARS) delete env[name];
  return env;
}

function commandPlan(spec) {
  const plan = [];
  for (const command of spec.commands || []) {
    if (typeof command === 'string') plan.push({ command });
    else plan.push({ ...command });
  }
  const helpers = spec.helpers || {};
  for (const helper of helpers.node || []) {
    const manager = helper.manager || 'npm';
    const run = manager === 'yarn' ? 'yarn' : `${manager} run`;
    plan.push({
      name: `node:${helper.script}`,
      command: `${run} ${shellQuote(helper.script)}`,
    });
  }
  for (const helper of helpers.python || []) {
    const args = (helper.args || []).map(shellQuote).join(' ');
    plan.push({
      name: `python:${helper.tool}`,
      command: `${helper.tool}${args ? ` ${args}` : ''}`,
    });
  }
  for (const helper of helpers.go || []) {
    const args = (helper.args || []).map(shellQuote).join(' ');
    plan.push({
      name: `go:${helper.tool}`,
      command: `${helper.tool}${args ? ` ${args}` : ''}`,
    });
  }
  return plan;
}

// Runs the action and returns its exit code. `outcome.complete` says whether
// every step ran: it is true on a pass, and on a failure only when the last
// step failed.
async function runAction(config, actionName, options, baseDir, outcome = {}) {
  const spec = config.actions[actionName];
  const env = normalizeEnv(actionName, options, spec.env);
  const actionDir = workingDirectory(baseDir, spec);
  if (actionName === 'release') requireTagReleaseEnv(env);
  const shouldRun = await validateRuntime(config, actionName, env, actionDir);
  if (!shouldRun) return 0;

  const steps = commandPlan(spec);
  const summary = [];
  console.log(
    `ci-cd: project=${config.project.name} action=${actionName} target=${env.CI_TARGET || '(none)'} platform=${env.CI_PLATFORM || '(none)'}`,
  );

  for (const [index, step] of steps.entries()) {
    const name = step.name || `command ${index + 1}`;
    console.log(`ci-cd: running ${name}: ${step.command}`);
    const code = await runShell(step.command, actionDir, env);
    summary.push({ name, code });
    if (code !== 0) {
      outcome.complete = index === steps.length - 1;
      env.CI_STATUS = 'failure';
      env.CI_FAILED_STEP = name;
      env.CI_EXIT_CODE = String(code);
      printSummary(summary);
      return code;
    }
  }

  let stagedArtifacts = [];
  if (spec.artifacts?.length) {
    stagedArtifacts = await copyArtifacts(spec.artifacts, actionDir, env.CI_ARTIFACTS_DIR);
  }
  if (actionName === 'release') {
    await runReleaseFlow(config, spec, actionDir, env, stagedArtifacts);
  }
  env.CI_STATUS = 'success';
  printSummary(summary);
  outcome.complete = true;
  return 0;
}

// Pre-push gate: run the fast subset of the actions the repo *declares* in
// .ci-cd.json. Keys off the declared config (not the toolchain-resolved
// effective config) so an auto-detected-but-unwired action — e.g. a `node:npm`
// `lint` mapped from a package.json with no `lint` script — can never break the
// gate. Declared actions still run against the effective config, where a
// declared spec has already overridden any same-named toolchain default. Runs
// GATE_ACTIONS in order, stops at the first failure, and exits 0 when the repo
// declares none of them. `ci gate` and `ci check` both run these steps; each
// step's name goes in `run.steps` as it starts, and the vulns scan's
// ci-cd-vulns/v1 report in `run.vulns` (see recordedRun). A version 2 config
// runs its stages (runStages) in `mode`, which `ci check` sets to full.
async function runGateSteps(declaredConfig, effectiveConfig, options, baseDir, { place, run, checkout, mode }) {
  if (declaredConfig.version === 2)
    return runStages(declaredConfig, options, baseDir, { place, run, checkout, mode }, STAGE_RUNNER);
  if (options.mode !== undefined) fail('--mode needs a version 2 .ci-cd.json.');
  const declared = isObject(declaredConfig.actions) ? declaredConfig.actions : {};
  const gateActions = GATE_ACTIONS.filter((name) => Object.hasOwn(declared, name));
  // `vulns` is not an action: a top-level `vulns` block declares it, and it
  // runs after the declared actions, so a failing lint or test reports first.
  const gateVulns = isObject(declaredConfig.vulns);
  if (gateActions.length === 0 && !gateVulns) {
    console.log('ci-cd: no gate actions declared');
    return 0;
  }
  const steps = gateVulns ? [...gateActions, 'vulns'] : gateActions;
  console.log(`ci-cd: gate actions: ${steps.join(', ')}`);
  for (const actionName of gateActions) {
    run.steps.push(actionName);
    const code = await runAction(effectiveConfig, actionName, options, baseDir);
    if (code !== 0) {
      console.error(`ci-cd: gate failed on '${actionName}' (${code})`);
      return code;
    }
  }
  if (gateVulns) {
    run.steps.push('vulns');
    const code = await runGateVulns(run, baseDir, declaredConfig.vulns.fail_on || DEFAULT_VULNS_FAIL_ON);
    if (code !== 0) {
      console.error(`ci-cd: gate failed on 'vulns' (${code})`);
      return code;
    }
  }
  console.log('ci-cd: gate passed');
  return 0;
}

// The vulns scan of a gate, v1 step or v2 stage: its ci-cd-vulns/v1 report goes
// in `run.vulns`. A gate looks up a fix only where the deployment says so.
async function runGateVulns(run, baseDir, failOn) {
  run.vulns = newVulnsResult();
  return scanInto(run.vulns, async () => {
    const deployment = await loadDeploymentConfig();
    return runVulns({
      baseDir,
      failOn,
      deployment,
      fixStates: deployment ? createFixStates(deployment, baseDir) : undefined,
      agesFor: 'gate',
      result: run.vulns,
    });
  });
}

// Prepares the shell commands `commands` of the version 2 stage `name`, whose
// settings are `spec`: builds their environment and checks their tools and
// `required_env` once. Returns `run(command, vars, { scope })`, which runs one
// of them in the stage's working directory with the variables `vars` added, in
// the user scope `scope` when it is given, and resolves to
// `{ code, stdout, output, scope }` (runShell with `capture`).
async function stageCommands(name, spec, commands, options, baseDir) {
  const action = { ...spec, commands };
  const env = normalizeEnv(name, options, spec.env);
  const dir = workingDirectory(baseDir, spec);
  await validateRuntime({ actions: { [name]: action } }, name, env, dir);
  return (command, vars, { scope } = {}) =>
    runShell(command, dir, { ...env, ...vars }, { capture: true, scope });
}

// The record of opened files of a run whose stages run in the checkout at
// `baseDir` (README "The recorder"): `{ problem }` when the deployment config
// sets no recorder or the machine cannot start a user scope, else
// openRecorder of lib/recorder.mjs for this process's user, which keeps the
// opens inside the top of the checkout. The recorder's pipe closes when the
// process exits, also after a signal.
async function openRunRecorder(baseDir) {
  const deployment = await loadDeploymentConfig();
  if (!deployment?.recorder) return { problem: 'the deployment config sets no recorder' };
  const scopes = await canScope();
  if (!scopes.ok) return { problem: `a user scope cannot start: ${scopes.why}` };
  // The exact path: a directory's name may end in white space, so only git's
  // line break goes.
  const top = git(baseDir, ['rev-parse', '--show-toplevel'], { raw: true });
  if (!top.ok) return { problem: `git cannot name the top of the checkout: ${top.stderr}` };
  const root = top.stdout.replace(/\n$/, '');
  const recorder = await openRecorder({ command: deployment.recorder.command, uid: process.getuid(), root });
  if (typeof recorder.problem !== 'string') process.once('exit', () => recorder.close());
  return recorder;
}

// What a signal that ends the run awaits after it has stopped the steps
// (stoppedBySignal): each function that atSignal took.
const signalStops = new Set();

/** @param {() => Promise<void>} stop */
function atSignal(stop) {
  signalStops.add(stop);
}

// What the version 2 stages (runStages) run through.
const STAGE_RUNNER = {
  runAction,
  stageCommands,
  openRecorder: openRunRecorder,
  stopScopes,
  atSignal,
  copyArtifacts,
  gateVulns: runGateVulns,
  hasTool,
  whenRunning,
};

// `ci check <commit>`: the gate steps on exactly one commit, in a throwaway
// worktree detached at it, so uncommitted files of the checkout never count. It
// writes the check record <git-common-dir>/ci-cd/checks/<commit>.json and the
// output in <commit>.log beside it, for a pass and for a fail, and exits 0 only
// on a pass. Linked worktrees share the git common directory, so a check run
// from one worktree of a clone is found from any other.
async function runCheck(commitArg, options) {
  const clone = resolve(options.workingDirectory);
  const top = git(clone, ['rev-parse', '--show-toplevel']);
  if (!top.ok) fail(`check: not a git checkout: ${clone}`);
  const place = recordPlace(clone, commitArg);
  if (place.why) fail(`check: not a commit: ${commitArg}`);

  let tempDir = null;
  let worktree = null;
  // A removal that fails (a step left a read-only directory) is a warning: the
  // record and the exit code are already decided.
  const removeWorktree = () => {
    if (!tempDir) return;
    try {
      if (!git(clone, ['worktree', 'remove', '--force', worktree]).ok) git(clone, ['worktree', 'prune']);
      rmSync(tempDir, { recursive: true, force: true });
    } catch (error) {
      console.error(`ci-cd: warning: could not remove the check worktree ${tempDir}: ${error.message}`);
    }
  };
  const check = droppingGateResult(place, async (run) => {
    tempDir = realTempDir('ci-cd-check-');
    // Named as the checkout is, for tools that read the repo's directory name.
    worktree = join(tempDir, basename(top.stdout));
    console.log(`ci-cd: check ${place.commit} in ${worktree}`);
    const added = git(clone, ['worktree', 'add', '--quiet', '--detach', worktree, place.commit]);
    if (!added.ok) fail(`check: could not add a worktree at ${place.commit}: ${added.stderr}`);
    // The checkout's place in the repo, so a config below the root is found at the same place.
    const checkOptions = {
      ...options,
      workingDirectory: join(worktree, place.prefix),
    };
    // Before the config is read: the cache holds only what the run read from this tree.
    const checkout = sampleCheckout(resolve(checkOptions.workingDirectory));
    const { config, effectiveConfig, baseDir } = await resolvedConfig(checkOptions, { run });
    return runGateSteps(config, effectiveConfig, checkOptions, baseDir, {
      place,
      run,
      checkout,
      mode: 'full',
    });
  });
  return recordedRun({ place, by: 'check', cleanup: removeWorktree }, check);
}

// Where the record of the commit `name` goes in the clone at `cwd`, from one git
// call, so that a lookup takes at most one git timeout. Returns { commit, tree,
// prefix, recordPath, logPath, reportsDir }: `prefix` is the checkout's place in
// the repo, `recordPath` is <git-common-dir>/ci-cd/checks/<commit>.json, `logPath`
// the same with .log, and `reportsDir` <git-common-dir>/ci-cd/gate/<commit>, where
// a version 2 gate keeps its reports. When git cannot name them, returns { why }
// with git's message.
function recordPlace(cwd, name, gitOptions) {
  const found = git(
    cwd,
    ['rev-parse', '--path-format=absolute', '--git-common-dir', '--show-prefix', `${name}^{commit}`, `${name}^{tree}`],
    gitOptions,
  );
  const [common, prefix, commit, tree] = found.stdout.split('\n');
  if (!found.ok || !/^[0-9a-f]{40}$/.test(commit ?? '') || !/^[0-9a-f]{40}$/.test(tree ?? '')) {
    return { why: found.stderr.split('\n')[0] };
  }
  const checks = join(common, 'ci-cd', 'checks');
  return {
    commit,
    tree,
    prefix,
    recordPath: join(checks, `${commit}.json`),
    logPath: join(checks, `${commit}.log`),
    reportsDir: join(common, 'ci-cd', 'gate', commit),
  };
}

// Resolves to what `body()` resolves to. A SIGINT, SIGTERM or SIGHUP while it
// runs ends the run of `by` (a command's name): no step starts from then on,
// each step that runs is stopped (stopSteps), then what atSignal took (the
// run's unit scopes), `cleanup` runs, and the process
// exits with 128 and the signal's number. `body` then never resolves here. A
// signal that comes while the steps stop, the same one or another, changes
// nothing: one stop runs until every step has ended.
async function stoppedBySignal(by, cleanup, body) {
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'];
  let interrupted = false;
  const onSignal = async (signal) => {
    if (interrupted) return;
    interrupted = true;
    stopping = true;
    console.error(`ci-cd: ${by} interrupted (${signal})`);
    await stopSteps(signal);
    await Promise.all([...signalStops].map((stop) => stop()));
    cleanup();
    process.exit(128 + osConstants.signals[signal]);
  };
  for (const signal of signals) process.on(signal, onSignal);
  try {
    return await body();
  } finally {
    // The step that onSignal stopped has ended the steps: onSignal exits.
    if (interrupted) await NEVER;
    for (const signal of signals) process.off(signal, onSignal);
  }
}

// The run of `ci check`, and of `ci gate` in a clone, with its record at `place`
// (recordPlace): the one place for the output tee, the signal handling, the
// record's shape and its write. `body(run)` runs the steps, puts each step's
// name in `run.steps` and the vulns report in `run.vulns`, and returns the exit
// code. `by` names the command. `ci check` writes its record on a pass and on a
// fail. `ci gate` writes one only on a fail, and never over a record that `ci
// check` wrote. `cleanup` runs at the end, and on a signal.
async function recordedRun({ place, by, cleanup }, body) {
  const { commit, tree, recordPath, logPath } = place;
  const started = new Date().toISOString();
  // The log stays in memory until the record is written. So a run that writes
  // no record (a passing gate, an interrupted or killed run) makes no file, and
  // an older log stays beside its own record. The cost is memory: teeOutput
  // keeps at most LOG_CAP_BYTES of it, the head, and then one line that says
  // the log was cut. A log longer than that is past what people read.
  const log = [];
  const restoreOutput = teeOutput(log);
  const run = { steps: [], vulns: null };
  let code = 1;
  let error = null;
  // An interrupted run writes no record: it neither passed nor failed.
  try {
    code = await stoppedBySignal(by, cleanup, () => body(run));
  } catch (thrown) {
    // A thrown error is never a pass, whatever exit code it carries.
    code = reportError(thrown) || 1;
    error = thrown.message;
  }
  // The record first, then the cleanup.
  try {
    const verdict = code === 0 ? 'pass' : 'fail';
    if (by === 'check' || (verdict === 'fail' && !(await checkWroteRecord(recordPath)))) {
      const record = {
        commit,
        tree,
        by,
        verdict,
        steps: run.steps,
        started,
        finished: new Date().toISOString(),
        exit_code: code === 0 ? null : code,
        error,
        vulns: run.vulns,
      };
      writeRecord(recordPath, `${JSON.stringify(record, null, 2)}\n`, logPath, Buffer.concat(log));
      console.log(`ci-cd: ${by} ${verdict}: ${recordPath}`);
    } else if (verdict === 'fail') {
      console.error(`ci-cd: gate failed; the check record of ${commit} stays (ci check wrote it): ${recordPath}`);
    }
  } catch (thrown) {
    // The record is the product of `ci check`. For `ci gate` it is a by-product:
    // the gate keeps its own exit code.
    if (by === 'check') throw thrown;
    console.error(`ci-cd: gate wrote no record: ${thrown.message}`);
  } finally {
    cleanup();
    restoreOutput();
  }
  return code;
}

// Writes the record and its log, each whole under a temporary name and then
// renamed, so a reader never sees half a file. The temporary names are the
// process's own, so two runs of one commit never rename each other's file. The
// record is renamed last, so a write that fails leaves no new record, and no
// temporary file.
function writeRecord(recordPath, record, logPath, log) {
  mkdirSync(dirname(recordPath), { recursive: true });
  const recordTmp = `${recordPath}.${process.pid}.tmp`;
  const logTmp = `${logPath}.${process.pid}.tmp`;
  try {
    writeFileSync(recordTmp, record);
    writeFileSync(logTmp, log);
    renameSync(logTmp, logPath);
    renameSync(recordTmp, recordPath);
  } finally {
    rmSync(recordTmp, { force: true });
    rmSync(logTmp, { force: true });
  }
}

// Whether the file at `path` holds a record that `ci check` wrote
// (writtenByCheck), which a failing `ci gate` leaves. A missing file and one
// that is not a JSON object are not.
async function checkWroteRecord(path) {
  let record;
  try {
    record = JSON.parse(await readFile(path, 'utf8'));
  } catch {
    return false;
  }
  return writtenByCheck(record);
}

// The one rule for a stored record that `ci check` wrote: a JSON object whose
// `by` is `check`, or absent (a record from before `by`). A failing gate leaves
// such a record, and only such a record promotes (runPromotionGate).
function writtenByCheck(record) {
  return isObject(record) && (record.by === undefined || record.by === 'check');
}

// A git subprocess of the gate's record lookup that runs longer than this is
// killed; on a push to main that refuses the push.
const PROMOTION_GIT_TIMEOUT_MS = 10000;

// `ci gate`: the gate of the commit a push sends (PRE_COMMIT_TO_REF, when
// PRE_COMMIT_REMOTE_BRANCH says a push runs it), else of HEAD. A gate that fails
// leaves the record of that commit (recordedRun), and the process that pushed
// finds it from the commit. Without a place for the record (not a git checkout,
// an unknown commit, a git timeout) the gate still runs, and on a fail says why
// it wrote none.
async function runGate(options) {
  const name = process.env.PRE_COMMIT_REMOTE_BRANCH ? process.env.PRE_COMMIT_TO_REF || '' : 'HEAD';
  const place = recordPlace(resolve(options.workingDirectory), name, {
    timeout: PROMOTION_GIT_TIMEOUT_MS,
  });
  const gate = droppingGateResult(place, async (run) => {
    // Before the config is read: the cache holds only what the run read from this tree.
    const checkout = sampleCheckout(resolve(options.workingDirectory));
    const { config, effectiveConfig, baseDir } = await resolvedConfig(options, {
      run,
    });
    return runPromotionGate(config, effectiveConfig, options, baseDir, {
      place,
      run,
      checkout,
    });
  });
  if (!place.why) return recordedRun({ place, by: 'gate', cleanup: () => {} }, gate);
  let code = 1;
  try {
    code = await stoppedBySignal(
      'gate',
      () => {},
      () => gate({ steps: [], vulns: null }),
    );
  } catch (error) {
    code = reportError(error) || 1;
  }
  if (code !== 0) console.error(`ci-cd: gate wrote no record: ${place.why}`);
  return code;
}

// `ci gate` by the config's `promotion`. In a `check-record` repo a push to main
// passes only on a passing check record that `ci check` wrote for the pushed
// commit, and a push to any other branch runs no check. pre-commit sets
// PRE_COMMIT_REMOTE_BRANCH and PRE_COMMIT_TO_REF for the pre-push stage; without
// them nobody is pushing (a person, or `pre-commit run --hook-stage pre-push`),
// so the full gate runs. A refusal throws, so it is the gate record's `error`.
async function runPromotionGate(declaredConfig, effectiveConfig, options, baseDir, { place, run, checkout }) {
  const { promotion } = declaredConfig;
  if (promotion === undefined) {
    console.log('ci-cd: .ci-cd.json sets no "promotion"; the full gate runs in the hook');
  }
  const branch = process.env.PRE_COMMIT_REMOTE_BRANCH;
  if (promotion !== 'check-record' || !branch) {
    return runGateSteps(declaredConfig, effectiveConfig, options, baseDir, {
      place,
      run,
      checkout,
    });
  }
  // A push to a check-record repo runs no stage: the gate.json of `ci check` stays.
  run.noStages = true;
  if (branch !== 'refs/heads/main') {
    console.log(`ci-cd: promotion check-record: a push to ${branch} is not a promotion; no check runs`);
    return 0;
  }
  const commit = process.env.PRE_COMMIT_TO_REF || '';
  const refuse = (reason) =>
    fail(`push to main refused: ${reason}; run \`ci check ${commit || '<commit>'}\`, then push again`);
  if (!/^[0-9a-f]{40}$/.test(commit)) refuse(`PRE_COMMIT_TO_REF is not a commit ID: '${commit}'`);
  if (place.why) refuse('git cannot name the git common directory');
  let record;
  try {
    record = JSON.parse(await readFile(place.recordPath, 'utf8'));
  } catch (error) {
    refuse(`no readable check record for ${commit} (${error.code || error.message})`);
  }
  if (!isObject(record) || record.commit !== commit) refuse(`the check record is not for ${commit}`);
  if (!writtenByCheck(record)) {
    refuse(`the record of ${commit} was written by ci ${record.by}, not ci check`);
  }
  if (record.verdict !== 'pass') refuse(`the check of ${commit} did not pass (${String(record.verdict)})`);
  console.log(`ci-cd: check record for ${commit}: pass`);
  return 0;
}

// While a recorded run (recordedRun) keeps its log, everything this process and
// its steps print (see runShell) also goes to the list of buffers `log`, up to
// LOG_CAP_BYTES; after that, one line says the log was cut. Returns the undo.
const LOG_CAP_BYTES = 64 * 1024 * 1024;
let teeing = false;
function teeOutput(log) {
  const streams = [process.stdout, process.stderr];
  const writes = streams.map((stream) => stream.write);
  let room = LOG_CAP_BYTES;
  let cut = false;
  for (const [index, stream] of streams.entries()) {
    stream.write = (chunk, ...rest) => {
      if (!cut) {
        const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        log.push(bytes.subarray(0, room));
        cut = bytes.length > room;
        if (cut) log.push(Buffer.from(`\nci-cd: log truncated at ${LOG_CAP_BYTES / 1024 / 1024} MiB\n`));
        else room -= bytes.length;
      }
      return writes[index].call(stream, chunk, ...rest);
    };
  }
  teeing = true;
  return () => {
    teeing = false;
    for (const [index, stream] of streams.entries()) stream.write = writes[index];
  };
}

// --- vulns: lockfile vulnerability scan (osv-scanner) -----------------------
//
// `bin/ci vulns` scans every lockfile under a checkout with osv-scanner against
// a locally cached OSV database and fails on new findings at or above a
// severity threshold: a finding the merge base already has is reported and does
// not block. It works with or without a .ci-cd.json so any checkout can be
// scanned; `bin/ci gate` runs the same code when the config declares a
// top-level `vulns` block.
//
// `--ages` adds each finding's fix_state and `--fix` acts on it (vulns-fix.mjs).
// A gate looks up a fix only for a `gate_on_aged_fix` ecosystem of the deployment.

const DEFAULT_VULNS_FAIL_ON = 'high';
// Ascending. A finding's level index >= the threshold's index blocks.
const SEVERITY_LEVELS = ['low', 'medium', 'high', 'critical'];
const OSV_INSTALL_HINT =
  'go install github.com/google/osv-scanner/v2/cmd/osv-scanner@v2.6.0, or a release binary from https://github.com/google/osv-scanner/releases';
const OSV_DB_MAX_AGE_MS = DAY_MS;
const OSV_STAMP_FILE = 'last-download';
const OSV_IGNORE_FILE = 'osv-scanner.toml';
// osv-scanner reports both a failed download and a missing local ecosystem
// database (in offline mode) under this prefix, exiting 127.
const OSV_FETCH_FAILED = /unable to fetch OSV database/;
const OSV_OFFLINE = ['--offline'];
const OSV_REFRESH = ['--offline-vulnerabilities', '--download-offline-databases'];

function vulnsConfigErrors(vulns) {
  if (vulns === undefined) return [];
  if (!isObject(vulns)) return ['vulns must be an object when present.'];
  if (vulns.fail_on !== undefined && !SEVERITY_LEVELS.includes(vulns.fail_on)) {
    return [`vulns.fail_on must be one of ${SEVERITY_LEVELS.join(', ')}; got '${String(vulns.fail_on)}'.`];
  }
  return [];
}

// With --json, every outcome (errors included) is also written as one
// ci-cd-vulns/v1 result, for callers that must tell "vulnerable" from "scan
// broken". The text output and exit codes do not change.
async function vulnsCommand(options) {
  if (options.json === undefined) return vulnsScan(options);
  // Relative to the caller's directory, not --working-directory.
  const jsonPath = resolve(options.json);
  let parentIsDir = false;
  try {
    parentIsDir = (await stat(dirname(jsonPath))).isDirectory();
  } catch {
    // Reported below.
  }
  if (!parentIsDir) {
    fail(`vulns: --json: parent directory does not exist: ${dirname(jsonPath)}`);
  }
  const result = newVulnsResult();
  try {
    return await scanInto(result, () => vulnsScan(options, result));
  } finally {
    await writeFile(jsonPath, `${JSON.stringify(result, null, 2)}\n`);
  }
}

// A ci-cd-vulns/v1 result before its scan: runVulns fills it in.
function newVulnsResult() {
  return {
    schema: 'ci-cd-vulns/v1',
    status: 'error',
    fail_on: null,
    scanned_at: new Date().toISOString(),
    db_refreshed: false,
    db_age_hours: null,
    base: {
      ref: null,
      commit: null,
      compared: false,
      reason: 'no findings to compare',
    },
    findings: [],
    error: null,
  };
}

// Runs `scan`, which fills the ci-cd-vulns/v1 `result`, and returns its exit
// code. A scan that throws leaves `result` with status `error` and the message.
async function scanInto(result, scan) {
  try {
    return await scan();
  } catch (error) {
    result.status = 'error';
    result.error = error.message;
    throw error;
  }
}

async function vulnsScan(options, result) {
  const baseDir = resolve(options.workingDirectory);
  const configPath = isAbsolute(options.config) ? options.config : resolve(baseDir, options.config);
  let failOn = DEFAULT_VULNS_FAIL_ON;
  let raw;
  try {
    raw = await readFile(configPath, 'utf8');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    // No config is fine (any checkout can be scanned) unless one was asked for.
    if (options.configExplicit) fail(`Config file not found: ${configPath}.`);
  }
  if (raw !== undefined) {
    let config;
    try {
      config = JSON.parse(raw);
    } catch (error) {
      fail(`Malformed JSON in ${configPath}: ${error.message}`);
    }
    // Version 2 declares vulns as a stage. `ci vulns` scans when asked, so a
    // skipped stage leaves the default threshold.
    const vulns = isObject(config) ? (config.version === 2 ? config.stages?.vulns : config.vulns) : undefined;
    const errors = vulnsConfigErrors(vulns);
    if (errors.length > 0) fail(`Config validation failed:\n- ${errors.join('\n- ')}`);
    if (vulns?.fail_on) failOn = vulns.fail_on;
  }
  if (options.failOn !== undefined) {
    if (!SEVERITY_LEVELS.includes(options.failOn)) {
      fail(`--fail-on must be one of ${SEVERITY_LEVELS.join(', ')}; got '${options.failOn}'.`);
    }
    failOn = options.failOn;
  }
  const scan = { baseDir, failOn, baseRef: options.base, agesFor: 'all' };
  if (!options.ages && !options.fix) return runVulns({ ...scan, result });
  const deployment = await loadDeploymentConfig();
  if (!deployment) {
    fail(`vulns: ${options.fix ? '--fix' : '--ages'} needs a release age: set ${DEPLOYMENT_CONFIG_ENV}.`);
  }
  const aged = {
    ...scan,
    deployment,
    fixStates: createFixStates(deployment, baseDir),
  };
  return options.fix ? runVulnsFix(aged, options.lockfile, result) : runVulns({ ...aged, result });
}

// Scans, upgrades the `ready` findings, re-scans and reports each package. The
// scan's exit code means nothing here, since an `existing` finding never fails
// one: the exit says whether what it set out to fix went away.
async function runVulnsFix(scan, lockfile, result = {}) {
  await runVulns({ ...scan, result });
  // No findings from a scan that did not run is not "nothing to fix".
  if (result.status === 'skipped') fail('vulns: --fix: the scan did not run (no OSV database).');
  const { baseDir } = scan;
  const scope = lockfile === undefined ? null : relative(baseDir, resolve(baseDir, lockfile));
  const inScope = (result.findings ?? []).filter((finding) => scope === null || finding.lockfile === scope);
  const { targets, waiting } = planFixes(inScope);
  const fixes = waiting.map((item) => ({ outcome: 'waiting', ...item }));
  if (targets.length > 0) {
    const upgraded = targets.map((target) => runUpgrade(target, baseDir));
    console.log('ci-cd: vulns: re-scanning after the upgrades');
    const installed = new Map();
    await runVulns({ ...scan, installed, result });
    if (result.status !== 'findings' && result.status !== 'clean') {
      fail(`vulns: --fix: the re-scan did not run (${result.status}).`);
    }
    const settled = targets.map((target, index) =>
      settleFix(target, upgraded[index], result.findings ?? [], installed, baseDir),
    );
    fixes.unshift(...(await Promise.all(settled)));
  }
  result.fixes = fixes;
  if (fixes.length === 0) console.log('ci-cd: vulns: nothing to fix');
  for (const fix of fixes) console.log(`ci-cd: vulns: ${formatFix(fix)}`);
  const unfinished = fixes.filter((fix) => fix.outcome === 'failed' || fix.outcome === 'pinned');
  if (unfinished.length > 0) {
    console.error(`ci-cd: vulns: --fix failed: ${unfinished.length} package(s) still vulnerable.`);
    return 1;
  }
  return 0;
}

// `result`, when given, is filled in as a ci-cd-vulns/v1 result (see
// vulnsCommand). With `fixStates`, `agesFor` says which findings get a fix_state:
// 'all', or 'gate' for the ones whose state can decide a gate. `installed`, when
// given, is filled with each lockfile's package versions.
async function runVulns({ baseDir, failOn, baseRef, deployment, fixStates, agesFor, installed, result: outcome = {} }) {
  outcome.fail_on = failOn;
  let isDir = false;
  try {
    isDir = (await stat(baseDir)).isDirectory();
  } catch {
    // Reported below.
  }
  if (!isDir) fail(`vulns: not a directory: ${baseDir}`);
  await requireOsvScanner(baseDir);

  const ignoreFile = join(baseDir, OSV_IGNORE_FILE);
  const hasIgnoreFile = await fileExists(ignoreFile);
  if (hasIgnoreFile) await checkIgnoreFile(ignoreFile, baseDir);

  const cacheDir = osvCacheDir();
  await mkdir(cacheDir, { recursive: true });
  const stampPath = join(cacheDir, OSV_STAMP_FILE);
  const env = {
    ...process.env,
    OSV_SCANNER_LOCAL_DB_CACHE_DIRECTORY: cacheDir,
  };
  // One ignore file for the whole checkout: a per-directory osv-scanner.toml
  // only covers lockfiles in its own directory; --config covers every one.
  const baseArgs = [
    'scan',
    'source',
    '-r',
    '--format',
    'json',
    ...(hasIgnoreFile ? ['--config', ignoreFile] : []),
    ...(installed ? ['--all-packages'] : []),
  ];
  const scan = (dir, mode) => runOsv([...baseArgs, ...mode, dir], dir, env);
  const isFetchFailure = (result) => result.status === 127 && OSV_FETCH_FAILED.test(result.stderr);
  const stampAge = await fileAgeMs(stampPath);
  // Age of the database the scan used, as the stale-database warning reports it.
  let dbAgeMs = stampAge;

  const refreshScan = async (dir) => {
    const refreshed = scan(dir, OSV_REFRESH);
    if (!isFetchFailure(refreshed)) {
      if (refreshed.status === 0 || refreshed.status === 1) {
        await writeFile(stampPath, `${new Date().toISOString()}\n`);
        outcome.db_refreshed = true;
        dbAgeMs = 0;
      }
      return refreshed;
    }
    const dbAge = await newestOsvDbAgeMs(cacheDir);
    if (dbAge === null) return null;
    const age = Number.isFinite(stampAge) ? stampAge : dbAge;
    dbAgeMs = age;
    console.warn(`ci-cd: vulns: OSV database is ${Math.floor(age / 3600000)}h old (refresh failed)`);
    const offline = scan(dir, OSV_OFFLINE);
    // The cached database lacks an ecosystem this checkout needs.
    return isFetchFailure(offline) ? null : offline;
  };
  // A fresh stamp but no local database for an ecosystem seen for the first
  // time: download it.
  const offlineScan = async (dir) => {
    const offline = scan(dir, OSV_OFFLINE);
    return isFetchFailure(offline) ? refreshScan(dir) : offline;
  };

  const refresh = stampAge > OSV_DB_MAX_AGE_MS;
  console.log(
    `ci-cd: vulns: scanning ${baseDir} (fail on ${failOn}; ${refresh ? 'refreshing OSV database' : 'offline'})`,
  );
  const result = await (refresh ? refreshScan(baseDir) : offlineScan(baseDir));
  if (result !== null && Number.isFinite(dbAgeMs)) outcome.db_age_hours = Math.floor(dbAgeMs / 3600000);
  if (result === null) {
    console.warn('ci-cd: vulns: skipped, no OSV database');
    outcome.status = 'skipped';
    outcome.error = 'no OSV database';
    return 0;
  }
  if (result.status === 128) {
    console.log('ci-cd: vulns: no lockfiles found');
    outcome.status = 'no-lockfiles';
    return 0;
  }
  const branch = osvResultFindings(result, baseDir, installed);
  let onBase = [];
  if (branch.length > 0) {
    const scanBase = async (dir) => {
      const scanned = await offlineScan(dir);
      if (scanned === null) fail('no OSV database for the base scan');
      // The base had no lockfiles, so everything on the branch is new.
      return scanned.status === 128 ? [] : osvResultFindings(scanned, dir);
    };
    const base = {
      ref: baseRef ?? null,
      commit: null,
      compared: false,
      reason: null,
    };
    outcome.base = base;
    try {
      onBase = await baseFindings(baseDir, base, scanBase);
      base.compared = true;
      console.log(`ci-cd: vulns: compared with ${base.ref} (${base.commit})`);
    } catch (error) {
      base.reason = error.message;
      console.warn(`ci-cd: vulns: cannot compare with the base, every finding counts as new: ${error.message}`);
    }
  }
  const findings = classifyFindings(branch, onBase);
  const threshold = SEVERITY_LEVELS.indexOf(failOn);
  const atFailOn = (finding) => finding.rank >= threshold;
  // Otherwise two overdue findings fixed by two branches would hold each other red.
  const removesFinding = classifyFindings(onBase, branch).some((finding) => finding.status === 'new');
  const decidesGate = (finding) =>
    finding.status === 'existing' &&
    atFailOn(finding) &&
    !removesFinding &&
    deployment.gateOnAgedFix.has(finding.ecosystem);
  if (fixStates) {
    for (const finding of findings) {
      if (agesFor === 'all' || decidesGate(finding)) finding.fixState = await fixStates(finding, atFailOn(finding));
    }
  }
  const isOverdue = (finding) => finding.fixState === 'overdue';
  const isBlocking = (finding) =>
    (finding.status === 'new' && atFailOn(finding)) || (isOverdue(finding) && !removesFinding);
  const blocking = findings.filter(isBlocking);
  const overdue = blocking.filter(isOverdue);
  const blockingNew = blocking.filter((finding) => !isOverdue(finding));
  const reported = findings.filter((f) => f.status === 'new' && !atFailOn(f));
  const existing = findings.filter((f) => f.status === 'existing' && !isBlocking(f));
  outcome.findings = findings.map((finding) => ({
    lockfile: finding.path,
    package: finding.name,
    version: finding.version,
    ecosystem: finding.ecosystem,
    ids: finding.ids,
    max_severity: finding.maxSeverity,
    severity: finding.level,
    status: finding.status,
    at_fail_on: atFailOn(finding),
    blocking: isBlocking(finding),
    fixed: finding.fixed,
    advisory_published: finding.advisoryPublished,
    ...(finding.fixState
      ? {
          release_age_days: deployment.releaseAgeDays,
          fix_state: finding.fixState,
        }
      : {}),
  }));
  outcome.status = findings.some(atFailOn) ? 'findings' : 'clean';

  if (blockingNew.length > 0) {
    console.log(`ci-cd: vulns: ${blockingNew.length} new finding(s) at or above ${failOn}:`);
    for (const finding of blockingNew) console.log(`  ${formatFinding(finding)}`);
  }
  if (overdue.length > 0) {
    console.log(
      `ci-cd: vulns: ${overdue.length} overdue finding(s), with a fix at least ${deployment.releaseAgeDays} days old:`,
    );
    for (const finding of overdue) console.log(`  ${formatFinding(finding)}`);
  }
  if (reported.length > 0) {
    console.log(`ci-cd: vulns: reported, not blocking (below ${failOn}):`);
    for (const finding of reported) console.log(`  ${formatFinding(finding)}`);
  }
  if (existing.length > 0) {
    console.log('ci-cd: vulns: existing, already on the base, not blocking:');
    for (const finding of existing) console.log(`  ${formatFinding(finding)}`);
  }
  if (findings.length > 0) {
    const onBranchOnly = findings.filter((f) => f.status === 'new').length;
    console.log(`ci-cd: vulns: ${onBranchOnly} new, ${findings.length - onBranchOnly} existing`);
  }
  if (removesFinding && findings.some(isOverdue)) {
    console.log('ci-cd: vulns: overdue findings do not block: this branch removes a finding the base has');
  }
  if (blockingNew.length > 0) {
    console.error(
      `ci-cd: vulns: failed: ${blockingNew.length} new finding(s) at or above ${failOn}. Upgrade the package, or accept the finding in ${OSV_IGNORE_FILE} ([[IgnoredVulns]] with id, reason and ignoreUntil).`,
    );
  }
  if (overdue.length > 0) {
    console.error(
      `ci-cd: vulns: failed: ${overdue.length} overdue finding(s). Take the fix, or accept the finding in ${OSV_IGNORE_FILE} ([[IgnoredVulns]] with id, reason and ignoreUntil).`,
    );
  }
  if (blocking.length > 0) return 1;
  console.log(`ci-cd: vulns: no new findings at or above ${failOn}`);
  return 0;
}

// The findings of the merge base with `base.ref` (baseCommit), unpacked to a
// temporary directory: `git archive` from `baseDir` keeps a subdirectory scan a
// subdirectory. Fills in `base`; throws when the base cannot be compared.
async function baseFindings(baseDir, base, scanBase) {
  Object.assign(base, baseCommit(baseDir, { ref: base.ref ?? undefined }));

  const tempDir = realTempDir('ci-cd-vulns-');
  try {
    const archive = join(tempDir, 'base.tar');
    const tree = join(tempDir, 'tree');
    await mkdir(tree);
    const archived = git(baseDir, ['archive', '--format=tar', '-o', archive, base.commit]);
    if (!archived.ok) fail(`git archive of ${base.commit} failed: ${archived.stderr}`);
    const unpacked = spawnSync('tar', ['-xf', archive, '-C', tree], {
      encoding: 'utf8',
    });
    if (unpacked.status !== 0) {
      fail(`could not unpack the base: ${unpacked.error?.message || unpacked.stderr.trim() || '(no output)'}`);
    }
    // osv-scanner would pick the base's own file up when the branch has none.
    // The branch's ignore file is the only one that applies, on both sides.
    await rm(join(tree, OSV_IGNORE_FILE), { force: true });
    return await scanBase(tree);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

function osvResultFindings(result, dir, installed) {
  if (result.status !== 0 && result.status !== 1) {
    fail(`vulns: osv-scanner failed (${result.status ?? 'signal'}):\n${result.stderr.trim() || '(no output)'}`);
  }
  let report;
  try {
    report = result.stdout.trim() ? JSON.parse(result.stdout) : {};
  } catch (error) {
    fail(`vulns: could not parse osv-scanner JSON output: ${error.message}`);
  }
  if (installed) collectInstalled(report, dir, installed);
  return osvFindings(report, dir);
}

// Every package of a report made with --all-packages, by lockfile and name.
function collectInstalled(report, baseDir, installed) {
  for (const result of Array.isArray(report.results) ? report.results : []) {
    const lockfile = osvShownPath(result, baseDir);
    for (const { package: pkg } of result.packages || []) {
      const key = JSON.stringify([lockfile, pkg?.name]);
      installed.set(key, [...(installed.get(key) ?? []), pkg?.version]);
    }
  }
}

// A finding is `existing` when the base has its lock file and package and they
// share an id. The version is not part of it: moving between two versions under
// one advisory adds no exposure, and ids can group differently per version.
function classifyFindings(branch, base) {
  const key = (finding) => JSON.stringify([finding.path, finding.name]);
  const baseIds = new Map();
  for (const finding of base) {
    const ids = baseIds.get(key(finding)) ?? new Set();
    for (const id of finding.ids) ids.add(id);
    baseIds.set(key(finding), ids);
  }
  return branch.map((finding) => {
    const ids = baseIds.get(key(finding));
    return {
      ...finding,
      status: finding.ids.some((id) => ids?.has(id)) ? 'existing' : 'new',
    };
  });
}

async function requireOsvScanner(cwd) {
  if (!(await hasTool('osv-scanner', cwd))) {
    fail(`vulns: osv-scanner is not on PATH. Install it: ${OSV_INSTALL_HINT}.`);
  }
  const version = spawnSync('osv-scanner', ['--version'], {
    cwd,
    encoding: 'utf8',
  });
  const output = `${version.stdout || ''}${version.stderr || ''}`;
  const match = /version:\s*v?(\d+)\.\d+/.exec(output);
  if (!match || match[1] !== '2') {
    fail(
      `vulns: osv-scanner 2.x is required; 'osv-scanner --version' reported: ${output.trim().split('\n')[0] || '(nothing)'}. Install it: ${OSV_INSTALL_HINT}.`,
    );
  }
}

function runOsv(args, cwd, env) {
  const result = spawnSync('osv-scanner', args, {
    cwd,
    env,
    encoding: 'utf8',
    maxBuffer: CHILD_OUTPUT_LIMIT,
  });
  if (result.error) fail(`vulns: could not run osv-scanner: ${result.error.message}`);
  return {
    status: result.status,
    stdout: result.stdout || '',
    stderr: result.stderr || '',
  };
}

function osvCacheDir() {
  return join(process.env.XDG_CACHE_HOME || join(homedir(), '.cache'), 'ci-cd', 'osv');
}

async function fileExists(path) {
  try {
    await access(path, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

// Age in ms of a file's mtime; Infinity when it does not exist.
async function fileAgeMs(path) {
  try {
    return Date.now() - (await stat(path)).mtimeMs;
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

// osv-scanner keeps one <ecosystem>/all.zip per ecosystem under the cache.
async function newestOsvDbAgeMs(cacheDir) {
  let newest = null;
  for (const file of await sortedFiles(cacheDir)) {
    if (basename(file) !== 'all.zip') continue;
    const age = await fileAgeMs(file);
    if (newest === null || age < newest) newest = age;
  }
  return newest;
}

// Every accepted finding must say why and until when, so it comes back for
// review. osv-scanner itself accepts entries without either.
async function checkIgnoreFile(path, baseDir) {
  const entries = parseIgnoredVulns(await readFile(path, 'utf8'));
  const problems = [];
  for (const entry of entries) {
    const missing = ['reason', 'ignoreUntil'].filter((key) => !nonEmptyTomlValue(entry.keys[key]));
    if (missing.length > 0) {
      problems.push(`line ${entry.line} (id ${entry.keys.id || '(missing)'}): missing ${missing.join(', ')}`);
    }
  }
  if (problems.length > 0) {
    fail(
      `vulns: ${relative(baseDir, path)}: every [[IgnoredVulns]] entry needs a reason and an ignoreUntil date:\n- ${problems.join('\n- ')}`,
      2,
    );
  }
}

// Minimal reader for the [[IgnoredVulns]] tables of an osv-scanner.toml: one
// `key = value` per line, which is the shape osv-scanner documents.
function parseIgnoredVulns(text) {
  const entries = [];
  let current = null;
  for (const [index, rawLine] of text.split(/\r?\n/).entries()) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    if (line.startsWith('[')) {
      current = /^\[\[\s*IgnoredVulns\s*\]\]/.test(line) ? { line: index + 1, keys: {} } : null;
      if (current) entries.push(current);
      continue;
    }
    if (!current) continue;
    const match = /^("?)([A-Za-z0-9_-]+)\1\s*=\s*(.*)$/.exec(line);
    if (match) current.keys[match[2]] = unquoteToml(match[3]);
  }
  return entries;
}

function unquoteToml(value) {
  const text = value.trim();
  const quoted = /^"((?:[^"\\]|\\.)*)"|^'([^']*)'/.exec(text);
  if (quoted) return quoted[1] ?? quoted[2];
  return text.replace(/\s+#.*$/, '');
}

function nonEmptyTomlValue(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function osvShownPath(result, baseDir) {
  const sourcePath = result.source?.path || '(unknown source)';
  return isAbsolute(sourcePath) ? relative(baseDir, sourcePath) || sourcePath : sourcePath;
}

function osvFindings(report, baseDir) {
  const findings = [];
  for (const result of Array.isArray(report.results) ? report.results : []) {
    const shownPath = osvShownPath(result, baseDir);
    for (const pkg of result.packages || []) {
      const name = pkg.package?.name || '(unknown package)';
      const version = pkg.package?.version || '(unknown version)';
      for (const group of pkg.groups || []) {
        const ids = [...new Set([...(group.ids || []), ...(group.aliases || [])])];
        const severity = osvSeverity(group.max_severity);
        const maxSeverity = String(group.max_severity ?? '').trim();
        findings.push({
          path: shownPath,
          name,
          version,
          ecosystem: pkg.package?.ecosystem ?? null,
          ids,
          maxSeverity: maxSeverity || null,
          ...severity,
          fixed: osvFixedVersions(pkg, group.ids || [], name),
          advisoryPublished: osvEarliestPublished(pkg, group.ids || []),
        });
      }
    }
  }
  return findings;
}

// max_severity is a CVSS base-score string. No score counts as high, so it
// fails the default gate until it is triaged into the ignore file.
function osvSeverity(maxSeverity) {
  const text = String(maxSeverity ?? '').trim();
  const score = text ? Number(text) : Number.NaN;
  if (!Number.isFinite(score)) return { level: 'high', rank: 2, score: 'no score' };
  let level = 'none';
  if (score >= 9) level = 'critical';
  else if (score >= 7) level = 'high';
  else if (score >= 4) level = 'medium';
  else if (score > 0) level = 'low';
  return { level, rank: SEVERITY_LEVELS.indexOf(level), score: `CVSS ${text}` };
}

function osvFixedVersions(pkg, ids, name) {
  const fixed = new Set();
  for (const vuln of pkg.vulnerabilities || []) {
    if (!ids.includes(vuln.id)) continue;
    for (const affected of vuln.affected || []) {
      if (affected.package?.name !== name) continue;
      for (const range of affected.ranges || []) {
        // A GIT range's `fixed` is a commit, not a version.
        if (range.type === 'GIT') continue;
        for (const event of range.events || []) {
          if (event.fixed) fixed.add(event.fixed);
        }
      }
    }
  }
  return [...fixed];
}

// The earliest OSV `published` among a group's advisories, or null.
function osvEarliestPublished(pkg, ids) {
  const dates = (pkg.vulnerabilities || [])
    .filter((vuln) => ids.includes(vuln.id) && !Number.isNaN(Date.parse(vuln.published)))
    .map((vuln) => vuln.published);
  return (
    dates.reduce((earliest, date) => (Date.parse(date) < Date.parse(earliest) ? date : earliest), dates[0]) ?? null
  );
}

function formatFinding(finding) {
  return [
    `${finding.path}:`,
    `${finding.name}@${finding.version}`,
    finding.ids.join(' ') || '(no id)',
    `severity=${finding.level} (${finding.score})`,
    `fixed=${finding.fixed.join(', ') || 'unknown'}`,
    `advisory=${finding.advisoryPublished?.slice(0, 10) ?? 'unknown'}`,
    ...(finding.fixState ? [`fix_state=${finding.fixState}`] : []),
  ].join(' ');
}

// The steps that run now, so a signal that ends the run can stop them
// (stopSteps). A test stage with units runs several at once.
const activeSteps = new Set();
// The steps that lead a process group of their own (runShell).
const groupSteps = new WeakSet();
// Set when a signal ends a run (stoppedBySignal). From then on no step starts: runShell
// and whenRunning return NEVER, and the signal handler ends the process.
let stopping = false;
const NEVER = new Promise(() => {});

// What a version 2 stage, a diff-cover run and the write of gate.json await
// before they start (runStages). It first lets the event loop poll for I/O
// once after the call: a signal that arrived during a synchronous step (a
// spawnSync) then runs its handler before the check. Two setImmediate calls
// make sure of one poll, whatever phase of the loop the call comes from.
async function whenRunning() {
  await new Promise((resolveTurn) => setImmediate(() => setImmediate(resolveTurn)));
  return stopping ? NEVER : undefined;
}

// Runs the shell command `command` and resolves to its exit code. With
// `capture`, it holds the command's output back and resolves to
// `{ code, stdout, output, scope }`: `stdout` as bytes, `output`, stdout and
// stderr in the order they came, as text, and `scope`, the number of the
// command's scope or null. With `scope` (it needs `capture`), the command
// starts in the user scope of that name (spawnInScope); `systemd-run` execs
// it, so the child is the command's shell, as without a scope. A
// `systemd-run` that cannot start gives the code 1 and no scope number.
function runShell(command, cwd, env, { capture = false, scope } = {}) {
  if (stopping) return NEVER;
  return new Promise((resolveRun) => {
    // While a recorded run tees its output, a step's output goes through this
    // process, so the run's log gets it too; with `capture`, this process
    // holds it. The step then leads a process group of its own, which
    // stopSteps signals as a whole. A process group that is not the
    // terminal's is stopped when it reads the terminal, so the step gets no
    // stdin, as in a pre-push hook. A step with the terminal's output stays
    // in this process's group, and stopSteps signals its shell.
    const piped = teeing || capture;
    const stdio = piped ? ['ignore', 'pipe', 'pipe'] : 'inherit';
    const scoped = scope ? spawnInScope(scope, command, { cwd, env }) : null;
    // A scope whose `systemd-run` cannot start gives what a failed start of
    // it gives as an event: a failed run with no number (runUnit).
    if (scoped && !scoped.child) {
      return resolveRun({ code: 1, stdout: Buffer.alloc(0), output: `${scoped.error.message}\n`, scope: null });
    }
    const child =
      scoped?.child ??
      spawn(command, {
        cwd,
        env,
        shell: true,
        stdio,
        detached: piped,
      });
    const stdout = [];
    const output = [];
    let done = false;
    const finish = (exitCode) => {
      if (done) return;
      done = true;
      activeSteps.delete(child);
      const code = exitCode ?? 1;
      if (!capture) return resolveRun(code);
      const result = {
        code,
        stdout: Buffer.concat(stdout),
        output: Buffer.concat(output).toString(),
      };
      if (!scoped) return resolveRun({ ...result, scope: null });
      scoped.number.then((number) => resolveRun({ ...result, scope: number }));
    };
    activeSteps.add(child);
    if (piped) groupSteps.add(child);
    if (piped) {
      child.stdout.on('data', (chunk) => {
        if (!capture) return process.stdout.write(chunk);
        stdout.push(chunk);
        output.push(chunk);
      });
      child.stderr.on('data', (chunk) => (capture ? output.push(chunk) : process.stderr.write(chunk)));
      // A process the step left in the background can hold the pipes open
      // after the step's shell exits, as inherited output never waits for. So
      // the step ends at the exit: what is left in the pipes is read for
      // STEP_PIPE_DRAIN_MS, then the pipes are closed.
      child.on('exit', (code) => {
        setTimeout(() => {
          child.stdout.destroy();
          child.stderr.destroy();
          finish(code);
        }, STEP_PIPE_DRAIN_MS);
      });
    }
    child.on('close', (code) => finish(code));
    child.on('error', () => finish(1));
  });
}

// How long a recorded run reads a step's pipes after the step's shell exits.
const STEP_PIPE_DRAIN_MS = 100;

// How long stopSteps waits for a signalled step before it sends SIGKILL.
const STEP_STOP_GRACE_MS = 10000;

// How often stopChild looks whether a signalled step's process group is gone.
const STEP_STOP_POLL_MS = 50;

// Sends `signal` to each step that runs now, waits until each one has ended
// (SIGKILL after STEP_STOP_GRACE_MS), and resolves. Without a running step it
// resolves at once.
function stopSteps(signal) {
  return Promise.all([...activeSteps].map((child) => stopChild(child, signal)));
}

// Stops the step `child`. A step that leads a process group (runShell) ends
// when no process of the group is left, also after its shell has exited: a
// process that the shell started can ignore the signal and outlive the shell.
// Another step ends when its shell has exited.
function stopChild(child, signal) {
  const group = groupSteps.has(child);
  const send = (name) => {
    try {
      if (group) process.kill(-child.pid, name);
      else child.kill(name);
    } catch {
      // The step is gone.
    }
  };
  const ended = () => {
    if (!group) return child.exitCode !== null || child.signalCode !== null;
    try {
      process.kill(-child.pid, 0);
      return false;
    } catch (error) {
      return error.code === 'ESRCH';
    }
  };
  return new Promise((resolveStop) => {
    const killAt = Date.now() + STEP_STOP_GRACE_MS;
    let killed = false;
    send(signal);
    const look = () => {
      if (ended()) return resolveStop();
      if (!killed && Date.now() >= killAt) {
        killed = true;
        send('SIGKILL');
      }
      setTimeout(look, STEP_STOP_POLL_MS);
    };
    look();
  });
}

async function copyArtifacts(artifacts, actionDir, artifactsDir) {
  if (!artifactsDir) fail('Action declared artifacts, but CI_ARTIFACTS_DIR is not set.');
  await mkdir(artifactsDir, { recursive: true });
  const copied = [];
  for (const artifact of artifacts) {
    const item = typeof artifact === 'string' ? { path: artifact } : artifact;
    if (!isObject(item) || !nonEmptyString(item.path)) fail('Each artifact must be a path string or object with path.');
    const src = resolve(actionDir, item.path);
    try {
      await access(src, constants.F_OK);
    } catch {
      if (item.optional === true) continue;
      fail(`Declared artifact is missing after successful action: ${item.path}`);
    }
    const dest = join(artifactsDir, item.name || basename(src));
    const srcStat = await stat(src);
    if (srcStat.isDirectory()) await cp(src, dest, { recursive: true, force: true });
    else await copyFile(src, dest);
    console.log(`ci-cd: artifact ${item.path} -> ${dest}`);
    copied.push(dest);
  }
  return copied;
}

async function runReleaseFlow(config, spec, actionDir, env, stagedArtifacts) {
  if (!env.CI_ARTIFACTS_DIR) fail('Release action requires CI_ARTIFACTS_DIR so release assets can be staged.');
  if (stagedArtifacts.length === 0)
    fail(
      'Release action produced no release artifacts. Declare actions.release.artifacts with at least one existing file.',
    );

  const dryRun = env.CI_RELEASE_DRY_RUN === 'true' || env.CI_RELEASE_DRY_RUN === '1';
  const sbomPath = join(env.CI_ARTIFACTS_DIR, `${safeAssetStem(config.project.name)}-sbom.cdx.json`);
  const sbomSource = resolve(actionDir, spec.sbom_source || '.');
  await runTool('syft', [sbomSource, '-o', `cyclonedx-json=${sbomPath}`], actionDir, env, dryRun);
  if (!dryRun) {
    try {
      await access(sbomPath, constants.F_OK);
    } catch {
      fail(`Release SBOM was not created by syft: ${sbomPath}`);
    }
  }
  console.log(`ci-cd: release sbom -> ${sbomPath}`);

  const releaseAssets = [...(await expandReleaseAssets(stagedArtifacts)), sbomPath];
  const generatedAssets = [];
  for (const asset of releaseAssets) {
    const signature = `${asset}.sig`;
    const certificate = `${asset}.pem`;
    await runTool(
      'cosign',
      ['sign-blob', '--yes', '--output-signature', signature, '--output-certificate', certificate, asset],
      actionDir,
      env,
      dryRun,
    );
    generatedAssets.push(signature, certificate);
    console.log(`ci-cd: release signature -> ${signature}`);
    console.log(`ci-cd: release certificate -> ${certificate}`);
  }

  const uploadAssets = [...releaseAssets, ...generatedAssets];
  await runTool('gh', ['release', 'upload', env.CI_TAG, '--clobber', ...uploadAssets], actionDir, env, dryRun);
  console.log(`ci-cd: release uploaded ${uploadAssets.length} asset(s) to ${env.CI_TAG}`);
}

function requireTagReleaseEnv(env) {
  if (env.CI_EVENT !== 'tag') {
    fail(
      `Release action must run on a tag event. Set CI_EVENT=tag in the release shim; got '${env.CI_EVENT || '(missing)'}'.`,
    );
  }
  if (!env.CI_TAG) {
    fail('Release action requires CI_TAG, such as v1.2.3, mapped from the provider tag ref.');
  }
  const ref = env.CI_REF || (env.CI_REF_NAME ? `refs/tags/${env.CI_REF_NAME}` : '');
  if (!ref) {
    fail(
      `Release action requires CI_REF (refs/tags/${env.CI_TAG}) or CI_REF_NAME (${env.CI_TAG}) so the tag ref can be verified against CI_TAG.`,
    );
  }
  if (ref !== `refs/tags/${env.CI_TAG}`) {
    fail(`Release action requires CI_REF to match CI_TAG as refs/tags/${env.CI_TAG}; got '${ref}'.`);
  }
  if (!env.CI_OIDC_TOKEN) {
    fail(
      'Release action requires CI_OIDC_TOKEN from the caller so keyless Sigstore signing can request an OIDC identity token.',
    );
  }
}

async function expandReleaseAssets(paths) {
  const assets = [];
  for (const assetPath of paths) {
    const assetStat = await stat(assetPath);
    if (assetStat.isDirectory()) {
      for (const child of await sortedFiles(assetPath)) assets.push(child);
    } else {
      assets.push(assetPath);
    }
  }
  return assets;
}

async function sortedFiles(dir) {
  const entries = await readdir(dir, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...(await sortedFiles(fullPath)));
    else if (entry.isFile()) files.push(fullPath);
  }
  return files.sort((left, right) => relative(dir, left).localeCompare(relative(dir, right)));
}

function runTool(tool, args, cwd, env, dryRun) {
  const rendered = [tool, ...args].map(shellQuote).join(' ');
  if (dryRun) {
    console.log(`ci-cd: dry-run ${rendered}`);
    return Promise.resolve(0);
  }
  return new Promise((resolveCode, reject) => {
    const child = spawn(tool, args, { cwd, env, stdio: 'inherit' });
    child.on('close', (code) => {
      if (code === 0) resolveCode(0);
      else reject(new RunnerError(`Release command failed (${code}): ${rendered}`, code || 1));
    });
    child.on('error', () => reject(new RunnerError(`Release command failed to start: ${rendered}`)));
  });
}

function printSummary(summary) {
  console.log('ci-cd: phase summary');
  for (const step of summary) {
    console.log(`ci-cd: ${step.code === 0 ? 'ok' : 'fail'} ${step.name} (${step.code})`);
  }
}

function explain(config, actionName) {
  const spec = config.actions[actionName];
  console.log(`${actionName}`);
  console.log(`  working_directory: ${spec.working_directory || '.'}`);
  console.log(`  required_tools: ${(spec.required_tools || []).join(', ') || '(none)'}`);
  console.log(`  required_env: ${(spec.required_env || []).join(', ') || '(none)'}`);
  console.log('  commands:');
  for (const [index, step] of commandPlan(spec).entries()) {
    console.log(`    ${index + 1}. ${step.command}`);
  }
  if (actionName === 'release') {
    console.log('  release flow:');
    console.log('    1. stage actions.release.artifacts into CI_ARTIFACTS_DIR');
    console.log('    2. run syft to create <project>-sbom.cdx.json');
    console.log('    3. run cosign sign-blob --yes for each artifact and the SBOM');
    console.log('    4. run gh release upload <CI_TAG> --clobber with all assets');
  }
}

function listActions(config) {
  for (const name of Object.keys(config.actions || {}).sort()) console.log(name);
}

async function hasTool(tool, cwd) {
  const result = spawnSync('sh', ['-c', `command -v ${shellQuote(tool)} >/dev/null 2>&1`], { cwd });
  return result.status === 0;
}

function isShellBuiltin(tool) {
  return ['cd', 'echo', 'printf', 'test', '[', 'true', 'false', 'export', 'set', 'unset', 'mkdir'].includes(tool);
}

function firstCommandWord(command) {
  const trimmed = command.trim();
  if (!trimmed) return '';
  for (const word of leadingShellWords(trimmed)) {
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(word)) continue;
    return word.includes('/') ? word : word.split('/').pop();
  }
  return '';
}

function leadingShellWords(command) {
  const words = [];
  let word = '';
  let quote = '';
  let escaped = false;
  for (const char of command) {
    if (escaped) {
      word += char;
      escaped = false;
      continue;
    }
    if (char === '\\') {
      escaped = true;
      continue;
    }
    if (quote) {
      if (char === quote) quote = '';
      else word += char;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      continue;
    }
    if (/\s/.test(char)) {
      if (word) {
        words.push(word);
        if (!/^[A-Za-z_][A-Za-z0-9_]*=/.test(word)) return words;
        word = '';
      }
      continue;
    }
    if (!/[A-Za-z0-9_./=:@%+,-]/.test(char)) break;
    word += char;
  }
  if (word) words.push(word);
  return words;
}

function shellQuote(value) {
  const text = String(value);
  if (/^[A-Za-z0-9_./:@%+=,-]+$/.test(text)) return text;
  return `'${text.replaceAll("'", "'\\''")}'`;
}

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function arrayOfStrings(value) {
  return Array.isArray(value) && value.every(nonEmptyString);
}

function knownKeys(value) {
  return isObject(value) ? Object.keys(value).sort().join(', ') || '(none)' : '(none)';
}

function hasPlatform(platforms, platform) {
  if (Array.isArray(platforms)) return platforms.includes(platform);
  if (isObject(platforms)) return Object.hasOwn(platforms, platform);
  return false;
}

function knownPlatforms(platforms) {
  if (Array.isArray(platforms)) return platforms.join(', ') || '(none)';
  if (isObject(platforms)) return Object.keys(platforms).sort().join(', ') || '(none)';
  return '(none)';
}

function hasToolchainSource(config) {
  return Array.isArray(config.use_toolchains) || config.auto_detect_toolchains !== false;
}

function knownActionVocabulary(config) {
  const vocabulary = new Set(STANDARD_ACTIONS);
  if (isObject(config.actions)) {
    for (const name of Object.keys(config.actions)) vocabulary.add(name);
  }
  const availableToolchains = {
    ...BUILT_IN_TOOLCHAINS,
    ...(isObject(config.toolchains) ? config.toolchains : {}),
  };
  for (const toolchain of Object.values(availableToolchains)) {
    if (!isObject(toolchain) || !isObject(toolchain.actions)) continue;
    for (const name of Object.keys(toolchain.actions)) vocabulary.add(name);
  }
  return vocabulary;
}

function nodeScript(manager, script) {
  return {
    required_tools: [manager],
    helpers: { node: [{ manager, script }] },
  };
}

function commandAction(command, requiredTools) {
  return { required_tools: requiredTools, commands: [command] };
}

function deepClone(value) {
  return JSON.parse(JSON.stringify(value));
}

// `ci stats`: the totals of the run log (lib/run-log.mjs) of the deployment
// config, for each repo and entry point, as a table or, with --json, as JSON on
// stdout. The count of skipped lines goes to stderr, so the JSON stays whole.
async function statsCommand({ since, json }) {
  const deployment = await loadDeploymentConfig();
  if (!deployment) fail(`stats reads the run log that the deployment config names: set ${DEPLOYMENT_CONFIG_ENV}.`);
  const { records, skipped } = await readRunLog(deployment.cache.runLog);
  if (skipped > 0) {
    console.error(`ci-cd: stats: skipped ${skipped} line(s) of ${deployment.cache.runLog} that are not run records`);
  }
  const rows = totals(records, { since });
  if (json) console.log(JSON.stringify(rows, null, 2));
  else for (const line of formatTotals(rows)) console.log(line);
  return 0;
}

async function main() {
  const argv = process.argv.slice(2);
  // The queue has options of its own; the runner's do not apply to it.
  if (argv[0] === 'queue') return queueCommand(argv.slice(1));
  const parsed = parseArgs(argv);
  if (parsed.command === 'help') {
    console.log(usage());
    return 0;
  }
  if (parsed.command === 'vulns') return vulnsCommand(parsed.options);
  if (parsed.command === 'check') return runCheck(parsed.commit, parsed.options);
  if (parsed.command === 'gate') return runGate(parsed.options);
  if (parsed.command === 'stats') return statsCommand(parsed.options);

  const { config, configPath, baseDir, effectiveConfig, actionResolved } = await resolvedConfig(parsed.options, {
    action: parsed.action,
  });
  if (parsed.action && !actionResolved) {
    if (!knownActionVocabulary(config).has(parsed.action)) {
      fail(
        `Unknown action '${parsed.action}'. Known actions: ${Object.keys(effectiveConfig.actions).sort().join(', ') || '(none)'}.`,
      );
    }
    console.error(`ci-cd: no ${parsed.action} targets found`);
    return 0;
  }

  if (parsed.command === 'validate') {
    console.log(`ci-cd: config valid: ${configPath}`);
    return 0;
  }
  if (parsed.command === 'list-actions') {
    listActions(effectiveConfig);
    return 0;
  }
  if (parsed.command === 'explain') {
    explain(effectiveConfig, parsed.action);
    return 0;
  }
  if (parsed.command === 'run') return runAction(effectiveConfig, parsed.action, parsed.options, baseDir);
  return 0;
}

// Loads, validates and resolves the config at options.workingDirectory, as
// every config command does. `action` is the action the command names, if any.
// With the `run` of a gate, a version 1 file sets `run.noStages` (droppingGateResult).
async function resolvedConfig(options, { action, run } = {}) {
  const { config, configPath, baseDir } = await loadConfig(options);
  if (run && config?.version !== 2) run.noStages = true;
  await validateConfig(config, options);
  const effectiveConfig = await resolveToolchains(config, baseDir);
  const actionResolved = Boolean(action && effectiveConfig.actions[action]);
  if (actionResolved) requireTarget(effectiveConfig.actions[action], action, options);
  return { config, configPath, baseDir, effectiveConfig, actionResolved };
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error) => {
    process.exitCode = reportError(error);
  });
