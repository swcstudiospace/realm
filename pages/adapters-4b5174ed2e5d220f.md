<!-- openwiki:v1 {"module":"adapters","sourcesHash":"40f2c63194b785729a90599db9b046b5d777421e3f4927fef0a0a41b68456854","sourceSha":"58247bcf2a2bcfb4386a1b17a9251a3778df4522","sources":["adapters/omp/index.js"]} -->
# adapters

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module in `adapters/omp/index.js` is a shim that loads the built Realm extension for Omp and restricts tool calls if that load fails.

## Interface

The file has one export: an `async` default function `realmExtension(pi)`. No caller is shown in this file. `installedBoot` (`{ enabled: true }`) and `READ_ONLY_TOOLS` are module-private constants, not exported.

Inside the `try` block, `realmExtension` dynamically imports the module at the placeholder `@​realm:extension-url@​`, takes its `default` export as `factory`, and awaits `factory(pi, installedBoot)`.

## Contracts

If the import or `factory(pi, installedBoot)` throws, the `catch` block computes `wanted` as `process.env.REALM_OMP_ENABLED` if set, otherwise `"1"` when `installedBoot.enabled` is true and `"0"` otherwise. If `wanted === "0"` or `process.env.REALM_OMP_SANDBOX === "off"`, the original error is rethrown.

Otherwise the error is not rethrown. The code derives `cause` from `error.code` when it is a string, else `error.name`, else `"unknown error"`; the error `message` is not interpolated. It builds a `notice` string beginning `realm: REALM_NOT_ACTIVE:`, writes it with a trailing newline to `process.stderr`, registers a `session_start` handler that calls `ctx?.ui?.notify?.(notice)`, and registers a `tool_call` handler. That handler returns `undefined` when `call?.toolName` is an element of `READ_ONLY_TOOLS` (`"ask"`, `"glob"`, `"grep"`, `"read"`, `"todo"`, `"wait"`, `"yield"`), and `{ block: true, reason: notice }` otherwise, including when `toolName` is missing.

## Connections

The file depends on the replacement of the `@​realm:extension-url@​` token in its dynamic `import()` with the built extension module, whose default export it calls. It uses the globals `process.env` and `process.stderr`, and the passed-in `pi` object's `on` method to register `session_start` and `tool_call` handlers. No other imports, files, or services are referenced.

## Review notes

Check any change to `READ_ONLY_TOOLS` against the exact `includes` match in the `tool_call` handler, since names not listed are blocked. Check the rethrow conditions: `REALM_OMP_ENABLED` uses nullish coalescing, so only `null`/`undefined` fall back to `installedBoot.enabled`, and the sandbox bypass requires the exact value `"off"`. Check that `cause` still comes only from `code` or `name`, and that both handlers are registered only in the non-rethrow failure branch. Check that the `@​realm:extension-url@​` placeholder remains a single replaceable token in the `import()` call.

<!-- openwiki:generated -->

## Files

- `adapters/omp/index.js`
