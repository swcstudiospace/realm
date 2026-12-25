// node:test reporter for CI: one GitHub Actions error annotation per failing test, so a failed run names the test and
// its location instead of only an exit code. Used next to the spec reporter by run-tests.mjs and coverage.mjs.
import { relative } from "node:path";

/** @param {string} text */
const escapeData = (text) => text.replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A");

/** @param {string} text */
const escapeProperty = (text) => escapeData(text).replaceAll(":", "%3A").replaceAll(",", "%2C");

/** @param {AsyncIterable<{ type: string, data: any }>} source */
export default async function* annotate(source) {
  for await (const { type, data } of source) {
    // A parent reports "subtestsFailed" on top of the subtest's own event; a todo failure does not fail the run.
    if (type !== "test:fail" || data.todo !== undefined || data.details.error?.failureType === "subtestsFailed") {
      continue;
    }
    const error = data.details.error;
    const message = String(error?.cause?.message ?? error?.cause ?? error?.message ?? "test failed");
    const location = data.file === undefined ? "" : `file=${escapeProperty(relative(process.cwd(), data.file))},line=${String(data.line ?? 1)},`;
    yield `::error ${location}title=${escapeProperty(data.name)}::${escapeData(message)}\n`;
  }
}
