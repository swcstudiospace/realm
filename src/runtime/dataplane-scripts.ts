// The in-sandbox scripts of the data plane runtime: signalling one exec's or one service's processes (CF-REALM-02, 06),
// cutting open connections (CF-REALM-04) and probing a service. Inside the sandbox a signal to a process group is denied
// and there is no ps or pkill (see exec-watchdog.ts), so every script reads /proc and signals one pid at a time.
// A process group here is every process carrying the marker variable in its environment, plus their descendants.
// This module is pure.

const BASH = "/usr/bin/bash";

export const SERVICE_MARKER = "REALM_SERVICE";
export const EXEC_MARKER = "REALM_EXEC_ID";

const MEMBERS = [
  "declare -A PP HIT",
  "members() {",
  "  local d p st state ppid kv changed",
  "  PP=(); HIT=()",
  "  for d in /proc/[0-9]*; do",
  "    p=${d#/proc/}",
  "    [[ $p == $$ || $p == 1 ]] && continue",
  '    { read -r st < "$d/stat"; } 2>/dev/null || continue',
  "    st=${st##*) }",
  '    read -r state ppid _ <<<"$st"',
  "    [[ $state == Z || $state == X ]] && continue",
  "    PP[$p]=$ppid",
  "    { while IFS= read -r -d '' kv; do [[ $kv == \"$MARK\" ]] && { HIT[$p]=1; break; }; done < \"$d/environ\"; } 2>/dev/null",
  "  done",
  "  changed=1",
  "  while [[ -n $changed ]]; do",
  "    changed=",
  '    for p in "${!PP[@]}"; do [[ -z ${HIT[$p]} && -n ${HIT[${PP[$p]}]} ]] && { HIT[$p]=1; changed=1; }; done',
  "  done",
  "}",
].join("\n");

// Signals the members twice, so a process forked during the first round is caught, then prints one state letter per
// member still alive.
const SIGNAL_SCRIPT = [
  "MARK=$1; SIG=$2",
  MEMBERS,
  "for round in 1 2; do",
  "  members",
  '  (( ${#HIT[@]} )) && [[ $SIG != NONE ]] && kill -"$SIG" "${!HIT[@]}" 2>/dev/null',
  "  sleep 0.05",
  "done",
  "members",
  'for p in "${!HIT[@]}"; do { read -r st < /proc/$p/stat; } 2>/dev/null || continue; st=${st##*) }; echo "${st%% *}"; done',
].join("\n");

export type GroupSignal = "STOP" | "CONT" | "KILL" | "NONE";

export function signalWorkload(marker: string, signal: GroupSignal): readonly string[] {
  return [BASH, "-c", SIGNAL_SCRIPT, "realm-signal", marker, signal];
}

// The state letters SIGNAL_SCRIPT printed.
export function parseStates(stdout: string): string[] {
  return stdout.split("\n").filter((line) => /^[A-Za-z]$/.test(line)).slice(0, 1024);
}

// Kills every process holding an established TCP connection to the destination, and prints how many. An IPv4 literal
// matches exactly. A host name resolves inside the sandbox to a synthetic 198.18.0.0/15 address that differs per lookup,
// so for a name every connection to that port on a synthetic address is cut: a connection to another allowed name on the
// same port goes with it and can be opened again, a revoked one cannot.
const CUT_SCRIPT = [
  "HOST=$1; printf -v HP '%04X' \"$2\"",
  "WANT=",
  "if [[ $HOST =~ ^([0-9]+)\\.([0-9]+)\\.([0-9]+)\\.([0-9]+)$ ]]; then printf -v WANT '%02X%02X%02X%02X' \"${BASH_REMATCH[4]}\" \"${BASH_REMATCH[3]}\" \"${BASH_REMATCH[2]}\" \"${BASH_REMATCH[1]}\"; fi",
  "declare -A INODE HIT",
  "for f in /proc/net/tcp /proc/net/tcp6; do",
  "  [[ -r $f ]] || continue",
  "  while read -r _ _ rem state _ _ _ _ _ inode _; do",
  '    [[ $state == 01 && ${rem##*:} == "$HP" ]] || continue',
  "    addr=${rem%:*}; addr=${addr: -8}",
  '    if [[ -n $WANT ]]; then [[ $addr == "$WANT" ]] || continue; else [[ $addr =~ (12|13)C6$ ]] || continue; fi',
  '    INODE["socket:[$inode]"]=1',
  '  done < "$f"',
  "done",
  "for d in /proc/[0-9]*; do",
  "  p=${d#/proc/}",
  "  [[ $p == $$ || $p == 1 ]] && continue",
  '  for fd in "$d"/fd/*; do',
  '    link=$(readlink "$fd" 2>/dev/null) || continue',
  "    [[ -n $link && -n ${INODE[$link]} ]] && { HIT[$p]=1; break; }",
  "  done",
  "done",
  '(( ${#HIT[@]} )) && kill -KILL "${!HIT[@]}" 2>/dev/null',
  'echo "${#HIT[@]}"',
].join("\n");

export function cutWorkload(host: string, port: number): readonly string[] {
  return [BASH, "-c", CUT_SCRIPT, "realm-cut", host, String(port)];
}

// Starts a service detached from the exec that starts it. Its exit code is left in /tmp/realm-svc-<name>.exit.
const START_SCRIPT = [
  "n=$1; shift; f=/tmp/realm-svc-$n",
  'rm -f "$f.exit"',
  `${SERVICE_MARKER}="$n" ${BASH} -c '"$@"; echo $? > "$0"' "$f.exit" "$@" > "$f.log" 2>&1 < /dev/null &`,
].join("\n");

export function startServiceWorkload(name: string, argv: readonly string[]): readonly string[] {
  return [BASH, "-c", START_SCRIPT, "realm-service", name, ...argv];
}

// Prints `alive exit open`: the live member count, the recorded exit code or -, and whether the port answers.
const PROBE_SCRIPT = [
  "n=$1; PORT=$2",
  `MARK="${SERVICE_MARKER}=$n"`,
  MEMBERS,
  "members",
  "exit=-; [[ -r /tmp/realm-svc-$n.exit ]] && read -r exit < /tmp/realm-svc-$n.exit",
  'open=0; [[ $PORT != - ]] && (exec 3<>"/dev/tcp/127.0.0.1/$PORT") 2>/dev/null && open=1',
  'echo "${#HIT[@]} ${exit:--} $open"',
].join("\n");

export function probeServiceWorkload(name: string, port: number | null): readonly string[] {
  return [BASH, "-c", PROBE_SCRIPT, "realm-probe", name, port === null ? "-" : String(port)];
}

export interface ServiceProbe {
  readonly alive: boolean;
  readonly exitCode: number | null;
  readonly portOpen: boolean;
}

export function parseProbe(stdout: string): ServiceProbe | undefined {
  const match = /^(\d+) (-|\d+) ([01])$/m.exec(stdout);
  if (match === null) {
    return undefined;
  }
  return { alive: match[1] !== "0", exitCode: match[2] === "-" ? null : Number(match[2]), portOpen: match[3] === "1" };
}
