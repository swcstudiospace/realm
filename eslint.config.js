import js from "@eslint/js";
import tseslint from "typescript-eslint";

// Type-aware rules apply to TypeScript sources only. JavaScript modules (scripts) use the untyped preset,
// because type-aware rules need a TypeScript project to answer their questions.
const typeCheckedTs = tseslint.configs.strictTypeChecked.map((config) => ({ ...config, files: ["**/*.ts"] }));
const untypedJs = tseslint.configs.strict.map((config) => ({ ...config, files: ["**/*.mjs", "**/*.js"] }));

// Architecture invariants over src/**/*.ts. These replace source-scanning tests (child_process allowlist,
// D-99 guarded symbols, D-88 file functions, spawn sites), so the checks run as lint rules.
const CHILD_PROCESS_PATHS = ["child_process", "node:child_process"];
// The driver's two child_process modules (phase 9.5, owner decision 2). channel.ts runs openssl through execFile, with an argument
// array and no shell, to issue the runtime's TLS, and it never spawns. supervisor.ts is the only module that spawns, to start the
// host supervisor. Nothing else in the driver gains either right.
const DRIVER_CHILD_PROCESS_ALLOWED = ["src/runtime/driver/channel.ts", "src/runtime/driver/supervisor.ts"];
const CHILD_PROCESS_ALLOWED = [
  "src/daemon/launch.ts",
  "src/doctor/checks.ts",
  "src/runtime/session-execution.ts",
  "src/runtime/agentos-workload.ts",
  "src/cli/ssh-spawn.ts",
  "src/daemon/git-broker-host.ts",
  // Runs the swarm's command surface with an argument array and no shell; it never spawns.
  "src/daemon/swarm-receiver.ts",
  // Runs an operator-installed effect compensator (CF-REALM-09) with no arguments and no shell; it never spawns.
  "src/effects/compensators.ts",
  // Runs bendsql and the JetStream publisher for the opt-in continuum mirror with argument arrays, no shell and a named
  // environment; it never spawns (owner decision, PR 487).
  "src/session/graph-continuum-adapter.ts",
  ...DRIVER_CHILD_PROCESS_ALLOWED,
];
const GATE_MODULES = ["src/core/policy.ts", "src/core/states.ts", "src/core/errors.ts", "src/contract/validate.ts"];
const SPECIAL_SRC = [
  "src/tools/**/*.ts",
  "src/runtime/openshell.ts",
  "src/runtime/session-execution.ts",
  "src/fs/write.ts",
  "src/fs/read.ts",
  "src/fs/list.ts",
  "src/daemon/launch.ts",
  "src/cli/ssh-spawn.ts",
  "src/doctor/checks.ts",
  "src/runtime/driver/supervisor.ts",
  "src/daemon/git-broker-host.ts",
];
const SPAWN_MESSAGE =
  "P6-D1: spawn( is allowed only in src/runtime/session-execution.ts, src/runtime/agentos-workload.ts, src/daemon/launch.ts, src/cli/ssh-spawn.ts, src/daemon/git-broker-host.ts and src/runtime/driver/supervisor.ts. The driver's channel.ts holds child_process for openssl and never spawns (phase 9.5, owner decision 2).";
const GUARD_OWNER = {
  buildExecArgv: "src/runtime/openshell.ts",
  lockedWrite: "src/fs/write.ts",
  readFileCapped: "src/fs/read.ts",
  listDir: "src/fs/list.ts",
  spawnOpenShellRunner: "src/runtime/session-execution.ts",
};
/** @param {keyof typeof GUARD_OWNER} name */
const guard = (name) => ({
  selector: `Identifier[name="${name}"]`,
  message: `D-99: ${name} may be referenced only in ${GUARD_OWNER[name]}, src/tools/, and the shared runtime modules.`,
});
/** @param {string} name */
const fileFunction = (name) => ({
  selector: `Identifier[name="${name}"]`,
  message: `D-88: under src/tools/ only src/tools/workspace.ts may reference ${name}.`,
});
const SYNTAX = {
  cpDynamic: {
    selector: 'ImportExpression[source.value=/^(node:)?child_process$/]',
    message: "TOOL-02: child_process is never loaded with import(); only allowlisted modules import it, by named static import.",
  },
  cpRequire: {
    selector: 'CallExpression[callee.name="require"] > Literal[value=/^(node:)?child_process$/]',
    message: "TOOL-02: child_process is never loaded with require().",
  },
  cpReexport: {
    selector: 'ExportNamedDeclaration[source.value=/^(node:)?child_process$/]',
    message: "TOOL-02: child_process is never re-exported; allowlisted modules keep it private.",
  },
  cpReexportAll: {
    selector: 'ExportAllDeclaration[source.value=/^(node:)?child_process$/]',
    message: "TOOL-02: child_process is never re-exported with export *.",
  },
  shellTrue: {
    selector: 'Property[key.name="shell"][value.value=true], Property[key.value="shell"][value.value=true]',
    message: "TOOL-02: no source module enables a shell; spawn argv stays explicit and shell-free (AUD-02).",
  },
  cpSideEffect: {
    selector: 'ImportDeclaration[source.value=/^(node:)?child_process$/]:not(:has(ImportSpecifier))',
    message: "TOOL-02: an allowlisted module imports child_process by name; a side-effect import is refused.",
  },
  cpDefault: {
    selector: 'ImportDeclaration[source.value=/^(node:)?child_process$/] > ImportDefaultSpecifier',
    message: "TOOL-02: an allowlisted module imports child_process by name; a default import is refused.",
  },
  cpNamespace: {
    selector: 'ImportDeclaration[source.value=/^(node:)?child_process$/] > ImportNamespaceSpecifier',
    message: "TOOL-02: an allowlisted module imports child_process by name; a namespace import is refused.",
  },
  spawnCall: { selector: 'CallExpression[callee.name="spawn"]', message: SPAWN_MESSAGE },
  spawnMember: { selector: 'CallExpression[callee.property.name="spawn"]', message: SPAWN_MESSAGE },
  openshellBinary: {
    selector: 'Identifier[name="OPENSHELL_BINARY"]',
    message: "D-99/C-5: OPENSHELL_BINARY may be referenced only in src/tools/, src/runtime/openshell.ts, src/runtime/session-execution.ts, and src/doctor/checks.ts.",
  },
  "guard:buildExecArgv": guard("buildExecArgv"),
  "guard:lockedWrite": guard("lockedWrite"),
  "guard:readFileCapped": guard("readFileCapped"),
  "guard:listDir": guard("listDir"),
  "guard:spawnOpenShellRunner": guard("spawnOpenShellRunner"),
  "fileFn:lockedWrite": fileFunction("lockedWrite"),
  "fileFn:readFileCapped": fileFunction("readFileCapped"),
  "fileFn:listDir": fileFunction("listDir"),
};
/** @typedef {keyof typeof SYNTAX} SyntaxKey */
/**
 * @param {readonly SyntaxKey[]} keys
 * @returns {["error", ...object[]]}
 */
const syntaxRule = (keys) => ["error", ...keys.map((key) => SYNTAX[key])];
/** @type {SyntaxKey[]} */
const DYNAMIC = ["cpDynamic", "cpRequire", "cpReexport", "cpReexportAll", "shellTrue"];
/** @type {SyntaxKey[]} */
const NAMED_ONLY = ["cpSideEffect", "cpDefault", "cpNamespace"];
/** @type {SyntaxKey[]} */
const SPAWN = ["spawnCall", "spawnMember"];
/** @type {SyntaxKey[]} */
const GUARDS = ["guard:buildExecArgv", "guard:lockedWrite", "guard:readFileCapped", "guard:listDir", "guard:spawnOpenShellRunner"];
/** @type {SyntaxKey[]} */
const GENERIC = [...DYNAMIC, ...SPAWN, "openshellBinary", ...GUARDS];
/** @template {string} T @param {readonly T[]} keys @param {T} drop @returns {T[]} */
const withoutKey = (keys, drop) => keys.filter((key) => key !== drop);
const childProcessPaths = CHILD_PROCESS_PATHS.map((name) => ({
  name,
  message: "TOOL-02: only the allowlisted modules (src/daemon/launch.ts, src/doctor/checks.ts, src/runtime/session-execution.ts, src/runtime/agentos-workload.ts, src/cli/ssh-spawn.ts, src/daemon/git-broker-host.ts, src/daemon/swarm-receiver.ts, src/effects/compensators.ts, src/session/graph-continuum-adapter.ts, src/runtime/driver/channel.ts, src/runtime/driver/supervisor.ts) import child_process. The two driver modules are phase 9.5 owner decision 2: channel.ts runs openssl, supervisor.ts starts the host supervisor. agentos-workload.ts starts the AgentOS runner child. ssh-spawn.ts runs the confined ssh-session agent. git-broker-host.ts runs the host git credential command and starts the git credential relay child. graph-continuum-adapter.ts runs bendsql and the JetStream publisher when the continuum mirror is switched on.",
}));
// Dispatcher internals that host adapters (src/mcp, src/acp, src/omp) must never reference (P5-D11, P5-D12).
const ADAPTER_INTERNALS = [
  "ToolDispatcherDeps",
  "DispatcherController",
  "TOOL_CALL_TIMEOUT_MS",
  "runSandboxExec",
  "withTimeout",
  "appendAudit",
  "summarizeExec",
  "waitLeavingConnecting",
  "checkExecPolicy",
  "refuseRetryIn",
];
/** @param {string} name */
const adapterInternal = (name) => ({
  selector: `Identifier[name="${name}"]`,
  message: `Adapters route tool logic only through ToolDispatcher.call (P5-D11, P5-D12): ${name} is a dispatcher internal and must not be referenced from src/mcp, src/acp or src/omp.`,
});
// CLI-01 and P6-D7: the CLI builds no in-process daemon handle and passes no runtime input to the daemon.
const CLI_HANDLE_IDENTIFIERS = ["buildDaemonHandle", "BuildDaemonHandle", "buildHandle", "defaultBuildHandle", "runtimeInput"];
/** @param {string} name */
const cliIdentifier = (name) => ({
  selector: `Identifier[name="${name}"]`,
  message: `CLI-01: the CLI builds no in-process daemon handle and passes no runtime input to the daemon; ${name} must not be referenced from src/cli/main.ts.`,
});
// P6-D10: the control channel names no container runtime, no child_process and no socket path except control.sock.
const CHANNEL_MESSAGE = "P6-D10: the control channel names no container runtime (podman, docker, container) and no child_process.";
const CHANNEL_SOCKET_MESSAGE = "P6-D10: the control channel names no socket path except control.sock.";
const CHANNEL_SELECTORS = [
  { selector: "Identifier[name=/podman|docker|container|child_process/i]", message: CHANNEL_MESSAGE },
  { selector: "Literal[value=/podman|docker|container|child_process/i]", message: CHANNEL_MESSAGE },
  { selector: "TemplateElement[value.cooked=/podman|docker|container|child_process/i]", message: CHANNEL_MESSAGE },
  { selector: "Literal[value=/\\.sock/]:not([value=/control\\.sock/])", message: CHANNEL_SOCKET_MESSAGE },
];
// P6-D10: the control channel imports only node:fs, node:net, ../core/errors.js, ../core/timeout.js and ../session/paths.js.
// Anchored, so each specifier is compared whole: any other import text matches and is refused.
const CHANNEL_REFUSED_IMPORT = "^(?!(?:node:fs|node:net|\\.\\./core/errors\\.js|\\.\\./core/timeout\\.js|\\.\\./session/paths\\.js)$)";

export default tseslint.config(
  {
    // adapters/omp/index.js is an install template: its token is not valid JavaScript until `realm host install omp` expands it.
    ignores: ["dist/**", "coverage/**", "node_modules/**", "adapters/omp/index.js", "sandbox/*.cjs"],
  },
  js.configs.recommended,
  {
    // Release and check scripts are Node ESM; declare the Node globals they use.
    files: ["scripts/**/*.mjs"],
    languageOptions: {
      globals: {
        console: "readonly",
        process: "readonly",
      },
    },
  },
  ...typeCheckedTs,
  ...untypedJs,
  {
    files: ["**/*.ts"],
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
  },
  {
    files: ["**/*.ts"],
    rules: {
      // QUAL-01: no silent catch blocks. Empty catch blocks are errors.
      "no-empty": ["error", { allowEmptyCatch: false }],
      // D-08: no suppression comments of any kind for TypeScript.
      "@typescript-eslint/ban-ts-comment": [
        "error",
        {
          "ts-expect-error": true,
          "ts-ignore": true,
          "ts-nocheck": true,
        },
      ],
    },
  },
  {
    files: ["src/**/*.ts"],
    ignores: SPECIAL_SRC,
    rules: { "no-restricted-syntax": syntaxRule(GENERIC) },
  },
  {
    // summarizeExec records that a script-form exec ran. That summary field is audit data, not spawn options.
    files: ["src/audit/log.ts"],
    rules: { "no-restricted-syntax": syntaxRule(withoutKey(GENERIC, "shellTrue")) },
  },
  {
    files: ["src/tools/**/*.ts"],
    ignores: ["src/tools/workspace.ts"],
    rules: { "no-restricted-syntax": syntaxRule([...DYNAMIC, ...SPAWN, "fileFn:lockedWrite", "fileFn:readFileCapped", "fileFn:listDir"]) },
  },
  {
    files: ["src/tools/workspace.ts"],
    rules: { "no-restricted-syntax": syntaxRule([...DYNAMIC, ...SPAWN]) },
  },
  {
    files: ["src/runtime/openshell.ts"],
    rules: { "no-restricted-syntax": syntaxRule([...DYNAMIC, ...SPAWN]) },
  },
  {
    files: ["src/runtime/session-execution.ts"],
    rules: { "no-restricted-syntax": syntaxRule([...DYNAMIC, ...NAMED_ONLY]) },
  },
  {
    files: ["src/fs/write.ts"],
    rules: { "no-restricted-syntax": syntaxRule(withoutKey(GENERIC, "guard:lockedWrite")) },
  },
  {
    files: ["src/fs/read.ts"],
    rules: { "no-restricted-syntax": syntaxRule(withoutKey(GENERIC, "guard:readFileCapped")) },
  },
  {
    files: ["src/fs/list.ts"],
    rules: { "no-restricted-syntax": syntaxRule(withoutKey(GENERIC, "guard:listDir")) },
  },
  {
    // The daemon launch: the one module of the CLI and Omp wiring that spawns, so it omits the spawn rule.
    files: ["src/daemon/launch.ts"],
    rules: { "no-restricted-syntax": syntaxRule([...DYNAMIC, ...NAMED_ONLY, "openshellBinary", ...GUARDS]) },
  },
  {
    // The ssh-session confined spawn: the one module of the SSH forced-command entry that spawns the agent, so it omits the spawn rule.
    files: ["src/cli/ssh-spawn.ts"],
    rules: { "no-restricted-syntax": syntaxRule([...DYNAMIC, ...NAMED_ONLY, "openshellBinary", ...GUARDS]) },
  },
  {
    // The git credential broker's spawns (the host's git or gh, and the relay child): the one module of the broker that spawns, so it omits the spawn rule.
    files: ["src/daemon/git-broker-host.ts"],
    rules: { "no-restricted-syntax": syntaxRule([...DYNAMIC, ...NAMED_ONLY, "openshellBinary", ...GUARDS]) },
  },
  {
    files: ["src/doctor/checks.ts"],
    rules: { "no-restricted-syntax": syntaxRule([...DYNAMIC, ...NAMED_ONLY, ...SPAWN, ...GUARDS]) },
  },
  {
    files: ["src/runtime/driver/supervisor.ts"],
    rules: { "no-restricted-syntax": syntaxRule([...DYNAMIC, ...NAMED_ONLY, "openshellBinary", ...GUARDS]) },
  },
  {
    files: ["src/runtime/agentos-workload.ts"],
    rules: { "no-restricted-syntax": syntaxRule([...DYNAMIC, ...NAMED_ONLY]) },
  },
  {
    files: ["src/**/*.ts"],
    rules: {
      "no-restricted-imports": ["error", { paths: childProcessPaths }],
    },
  },
  {
    files: CHILD_PROCESS_ALLOWED,
    rules: { "no-restricted-imports": "off" },
  },
  {
    files: GATE_MODULES,
    rules: {
      "no-restricted-imports": [
        "error",
        {
          paths: childProcessPaths,
          patterns: [
            {
              group: ["../runtime/session-execution*", "../doctor/checks*", "../cli/main*", "../daemon/launch*"],
              message: "TOOL-02: exec gate modules must not import an allowlisted child_process module.",
            },
          ],
        },
      ],
    },
  },
  {
    files: ["src/**/*.ts"],
    rules: {
      "no-restricted-properties": [
        "error",
        {
          object: "process",
          property: "env",
          message: "process.env is read only at entry edges (src/cli/main.ts, src/daemon/main.ts, src/omp/extension.ts, src/runtime/driver/main.ts) and in src/daemon/launch.ts, whose startDetachedDaemon hands the host environment to the allowlist (spawn-env.ts). Pass the value in as a parameter.",
        },
      ],
    },
  },
  {
    files: ["src/cli/main.ts", "src/daemon/main.ts", "src/daemon/launch.ts", "src/omp/extension.ts", "src/runtime/driver/main.ts"],
    rules: { "no-restricted-properties": "off" },
  },
  {
    files: ["src/mcp/**/*.ts", "src/acp/**/*.ts", "src/omp/**/*.ts"],
    rules: {
      "no-restricted-syntax": ["error", ...GENERIC.map((key) => SYNTAX[key]), ...ADAPTER_INTERNALS.map(adapterInternal)],
      "no-restricted-imports": ["error", { paths: childProcessPaths }],
    },
  },
  {
    // host-tools.ts bounds Omp's setActiveTools host-API call with withTimeout. That is a host configuration
    // call, not tool logic, so the dispatcher-internal ban is lifted for this one file only.
    files: ["src/omp/host-tools.ts"],
    rules: {
      "no-restricted-syntax": ["error", ...GENERIC.map((key) => SYNTAX[key]), ...ADAPTER_INTERNALS.filter((name) => name !== "withTimeout").map(adapterInternal)],
    },
  },
  {
    files: ["src/omp/**/*.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          paths: childProcessPaths,
          patterns: [
            {
              group: ["../daemon/*", "!../daemon/client.js", "!../daemon/channel.js", "!../daemon/ensure.js", "!../daemon/launch.js"],
              message: "Adapters route tool logic only through ToolDispatcher.call (P5-D11, P5-D12): Omp reaches the daemon only through DaemonClient, so only ../daemon/client, ../daemon/channel, ../daemon/ensure and, for the detached daemon start, ../daemon/launch may be imported.",
            },
          ],
        },
      ],
    },
  },
  {
    // src/host reads Policy data and never calls a gate. It may use appendAudit and withTimeout (installer, boot hook).
    files: ["src/host/**/*.ts"],
    rules: {
      "no-restricted-syntax": [
        "error",
        ...GENERIC.map((key) => SYNTAX[key]),
        ...ADAPTER_INTERNALS.filter((name) => name !== "appendAudit" && name !== "withTimeout").map(adapterInternal),
      ],
      "no-restricted-imports": [
        "error",
        {
          paths: childProcessPaths,
          patterns: [
            {
              group: ["../daemon/*", "!../daemon/client.js", "!../daemon/channel.js", "!../daemon/ensure.js"],
              message: "Host adapters reach the daemon only through DaemonClient, so only ../daemon/client, ../daemon/channel and ../daemon/ensure may be imported.",
            },
          ],
        },
      ],
    },
  },
  {
    files: ["src/cli/main.ts"],
    rules: {
      "no-restricted-syntax": [...syntaxRule(GENERIC), ...CLI_HANDLE_IDENTIFIERS.map(cliIdentifier)],
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: ["node:*", "node:*/*", "!node:fs", "!node:net"],
              message: "CLI-01 and P6-D7: the CLI imports only node:fs and node:net from the runtime; the detached daemon spawn is in src/daemon/launch.ts.",
            },
          ],
        },
      ],
    },
  },
  {
    files: ["src/daemon/channel.ts"],
    rules: {
      "no-restricted-syntax": ["error", ...GENERIC.map((key) => SYNTAX[key]), ...CHANNEL_SELECTORS],
      "no-restricted-imports": [
        "error",
        {
          paths: childProcessPaths,
          patterns: [
            {
              regex: CHANNEL_REFUSED_IMPORT,
              message: "P6-D10: the control channel imports only node:fs, node:net, ../core/errors.js, ../core/timeout.js and ../session/paths.js.",
            },
          ],
        },
      ],
    },
  },
);
