// Runs each item in turn. One that fails does not keep the rest from running; the first failure is thrown once all have.
export async function eachInTurn<T>(items: Iterable<T>, run: (item: T) => Promise<void>): Promise<void> {
  let failed: Error | undefined;
  for (const item of items) {
    try {
      await run(item);
    } catch (error: unknown) {
      failed ??= error instanceof Error ? error : new Error("a step failed", { cause: error });
    }
  }
  if (failed !== undefined) {
    throw failed;
  }
}
