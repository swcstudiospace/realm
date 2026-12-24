// Reads the build inputs out of a Dockerfile as plain data: the base images, the ARG
// defaults, the apt packages and their version pins, the corepack package specs, the files
// COPYed from the build context and any remote ADD. It parses text only: nothing runs,
// nothing is fetched. The determinism manifest and its checker (determinism-manifest.mjs)
// build on it.
//
// The parser understands the subset the sandbox Dockerfile uses: comment lines, line
// continuations, FROM [--platform] ref [AS name], ARG name[=default], RUN, COPY and ADD.
// It is an audit of structural inputs, not a Dockerfile interpreter: a download command
// inside a RUN is not analysed, so the checksum build arguments of the toolchain stages
// stay with parseExpected and the Dockerfile's own gates.

const VARIABLE = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g;
const PINNED_REF = /@sha256:[0-9a-f]{64}$/;
const HASHED_SPEC = /\+sha(?:256|512)\.[0-9a-f]+$/;
const GLOB = /[*?[]/;
// A RUN body that refreshes apt lists (`apt-get update`, `apt update`, with any options before the verb), and one that
// points apt at a snapshot.debian.org archive. The two are checked in the same RUN: lists refreshed in a RUN that did not
// replace the sources read the live archive, whatever another RUN did.
const APT_UPDATE = /(?:^|[\s;&|(])apt(?:-get)?\s+(?:-[-\w]+\s+(?:[\w:.-]+=[^\s;&|]+\s+)?)*update\b/;
const SNAPSHOT_ARCHIVE = /snapshot\.debian\.org\/archive\//;

// The logical lines of a Dockerfile: comment lines and blank lines dropped, a trailing
// backslash joined to the next line.
export function logicalLines(text) {
  const lines = [];
  let current = "";
  for (const raw of text.split(/\r?\n/)) {
    if (/^\s*#/.test(raw) || raw.trim().length === 0) {
      continue;
    }
    const line = raw.trimEnd();
    if (line.endsWith("\\")) {
      current += `${line.slice(0, -1)} `;
      continue;
    }
    lines.push(`${current}${line}`.trim());
    current = "";
  }
  if (current.trim().length > 0) {
    lines.push(current.trim());
  }
  return lines;
}

function unquote(value) {
  return value.length >= 2 && /^(["']).*\1$/.test(value) ? value.slice(1, -1) : value;
}

// Substitutes ${NAME} and $NAME from defaults. `unresolved` is true when a variable has no
// default, and the text then keeps the variable.
export function substitute(text, defaults) {
  let unresolved = false;
  const value = text.replace(VARIABLE, (match, braced, bare) => {
    const name = braced ?? bare;
    if (Object.hasOwn(defaults, name) && defaults[name] !== null) {
      return defaults[name];
    }
    unresolved = true;
    return match;
  });
  return { value, unresolved };
}

function parseFrom(rest, stageNames, defaults, index) {
  const tokens = rest.split(/\s+/).filter((token) => !token.startsWith("--"));
  const ref = tokens[0] ?? "";
  const asIndex = tokens.findIndex((token) => token.toUpperCase() === "AS");
  const name = asIndex >= 0 ? (tokens[asIndex + 1] ?? null) : null;
  const { value, unresolved } = substitute(ref, defaults);
  const inherits = stageNames.some((stage) => stage.toLowerCase() === value.toLowerCase());
  const pinned = value === "scratch" || inherits || (!unresolved && PINNED_REF.test(value));
  return {
    stage: name ?? `stage-${index}`,
    name,
    ref,
    resolved: value,
    kind: inherits ? "stage" : "image",
    pinned,
  };
}

// Every `apt-get install` of a RUN body as name and version (null when the token carries no
// =version pin). Option tokens are skipped.
function aptPackages(body, stage) {
  const found = [];
  for (const match of body.matchAll(/\bapt-get\s+install\b([^;&|]*)/g)) {
    for (const token of match[1].split(/\s+/)) {
      if (token.length === 0 || token.startsWith("-")) {
        continue;
      }
      const separator = token.indexOf("=");
      found.push(
        separator < 0
          ? { stage, name: token, version: null }
          : { stage, name: token.slice(0, separator), version: token.slice(separator + 1) },
      );
    }
  }
  return found;
}

function corepackSpecs(body, defaults) {
  const specs = [];
  for (const match of body.matchAll(/\bcorepack\s+prepare\s+(\S+)/g)) {
    const { value } = substitute(unquote(match[1]), defaults);
    const at = value.lastIndexOf("@");
    specs.push({ name: at > 0 ? value.slice(0, at) : value, spec: value, hashed: HASHED_SPEC.test(value) });
  }
  return specs;
}

// The sources of a COPY or ADD (the instruction's last operand is its destination). A COPY
// from another stage has no source in the build context.
function copySources(rest) {
  const tokens = rest.split(/\s+/).filter((token) => token.length > 0);
  if (tokens.some((token) => token.startsWith("--from"))) {
    return [];
  }
  const operands = tokens.filter((token) => !token.startsWith("--"));
  return operands.slice(0, -1);
}

export function parseDockerfile(text) {
  const globalArgs = {};
  const allArgs = {};
  const stages = [];
  const stageNames = [];
  const apt = [];
  const corepack = [];
  const contextFiles = new Set();
  const remoteAdds = [];
  const aptUpdates = [];
  const updatesInStage = {};
  let current = "stage-0";
  for (const line of logicalLines(text)) {
    const split = line.match(/^([A-Za-z]+)\s+([\s\S]*)$/);
    if (split === null) {
      continue;
    }
    const keyword = split[1].toUpperCase();
    const rest = split[2];
    if (keyword === "FROM") {
      const stage = parseFrom(rest, stageNames, globalArgs, stages.length);
      stages.push(stage);
      stageNames.push(stage.name ?? stage.stage);
      current = stage.stage;
    } else if (keyword === "ARG") {
      for (const token of rest.split(/\s+/)) {
        const separator = token.indexOf("=");
        const name = separator < 0 ? token : token.slice(0, separator);
        if (name.length === 0) {
          continue;
        }
        if (separator >= 0) {
          const value = unquote(token.slice(separator + 1));
          allArgs[name] ??= value;
          if (stages.length === 0) {
            globalArgs[name] = value;
          }
        } else if (stages.length === 0) {
          globalArgs[name] = null;
        }
      }
    } else if (keyword === "RUN") {
      apt.push(...aptPackages(rest, current));
      corepack.push(...corepackSpecs(rest, allArgs));
      if (APT_UPDATE.test(rest)) {
        updatesInStage[current] = (updatesInStage[current] ?? 0) + 1;
        aptUpdates.push({ stage: current, run: updatesInStage[current], snapshot: SNAPSHOT_ARCHIVE.test(rest) });
      }
    } else if (keyword === "COPY" || keyword === "ADD") {
      for (const source of copySources(rest)) {
        if (/^https?:\/\//.test(source)) {
          remoteAdds.push(source);
        } else if (!GLOB.test(source)) {
          contextFiles.add(source);
        }
      }
    }
  }
  return {
    args: allArgs,
    stages,
    apt,
    corepack,
    contextFiles: [...contextFiles].sort(),
    remoteAdds,
    aptUpdates,
  };
}
