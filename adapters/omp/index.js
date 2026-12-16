// Realm Omp extension shim. Managed by `realm host install omp`: do not edit.
// `realm host install omp` replaces the single token below with the file URL of the built Realm extension,
// as a JSON string literal; Omp loads this file from its extensions directory and calls the default export.
// installedBoot is the boot setting the install persists and hands to the extension: the plugin is on unless REALM_OMP_ENABLED=0.
const installedBoot = { enabled: true };

export default async function realmExtension(pi) {
  const { default: factory } = await import(@realm:extension-url@);
  await factory(pi, installedBoot);
}
