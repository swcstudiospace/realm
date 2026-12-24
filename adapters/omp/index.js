// Realm Omp extension shim. Managed by `realm host install omp`: do not edit.
// `realm host install omp` replaces the single token below with the file URL of the built Realm extension,
// as a JSON string literal; Omp loads this file from its extensions directory and calls the default export.
// installedBoot is the boot setting the install persists and hands to the extension: the plugin is on unless REALM_OMP_ENABLED=0.
const installedBoot = { enabled: true };

// The only tools left callable when the extension cannot be loaded: none of them changes anything.
const READ_ONLY_TOOLS = ["ask", "glob", "grep", "read", "todo", "wait", "yield"];

export default async function realmExtension(pi) {
  try {
    const { default: factory } = await import(@realm:extension-url@);
    await factory(pi, installedBoot);
  } catch (error) {
    const wanted = process.env.REALM_OMP_ENABLED ?? (installedBoot.enabled ? "1" : "0");
    if (wanted === "0" || process.env.REALM_OMP_SANDBOX === "off") {
      throw error;
    }
    // Omp carries on without an extension that fails to load, so the failure is held here as a guard over every other tool.
    // A code or an error name only: never a message, which can carry a path.
    const cause = typeof error?.code === "string" ? error.code : (error?.name ?? "unknown error");
    const notice =
      `realm: REALM_NOT_ACTIVE: the Realm extension failed to load (${cause}), so only read-only tools are allowed. ` +
      "Run realm doctor, then realm host install omp, and restart Omp; REALM_OMP_SANDBOX=off starts Omp without the sandbox.";
    process.stderr.write(`${notice}\n`);
    pi.on("session_start", (_event, ctx) => {
      ctx?.ui?.notify?.(notice);
    });
    pi.on("tool_call", (call) => (READ_ONLY_TOOLS.includes(call?.toolName) ? undefined : { block: true, reason: notice }));
  }
}
