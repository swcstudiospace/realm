/* SPDX-License-Identifier: AGPL-3.0-only */
/*
 * landlock-launch - apply a Landlock ruleset, then exec a command under it.
 *
 * Usage: landlock-launch RULES_FILE COMMAND [ARGS...]
 *        landlock-launch --no-exec RULES_FILE COMMAND [ARGS...]
 *        landlock-launch --probe-abi   (print the host Landlock ABI, exit 0)
 *        landlock-launch --probe-connect-unix
 *          (print 1 when the kernel can restrict unix-socket CONNECT by path,
 *           0 when it cannot, exit 0 either way)
 *
 * Reads rules from RULES_FILE, one per line: a kind token (RW, RO, REFER,
 * LIST, FILE_RO or CONNECT), a space, then an absolute path. It creates a Landlock ruleset
 * (deny-by-default for every handled filesystem right; when CONNECT lines are
 * present, also for connecting to unix sockets, by path and by abstract name),
 * adds one rule per line, sets no_new_privs, calls landlock_restrict_self, and
 * execvp(3)s the remaining arguments. The restrictions are inherited by every
 * descendant of the wrapped command.
 *
 * With --no-exec a seccomp filter also lets COMMAND start and then refuses
 * every further execve(2) and execveat(2) (EPERM), so neither it nor anything
 * it forks can run a program.
 *
 * Fail-closed: any error (bad usage, unreadable or malformed rules file,
 * ruleset creation or rule failure, a CONNECT line on a kernel below
 * Landlock ABI 9 or naming anything but a socket, no_new_privs or
 * restrict_self failure, execvp failure) prints the reason to stderr and
 * exits 97. The command is never exec'd unconfined. The one
 * tolerated miss is an RO, REFER, LIST or FILE_RO path that does not exist: granting
 * nothing for a missing system path is safe, and minimal hosts lack some.
 */

#define _GNU_SOURCE 1
#define _POSIX_C_SOURCE 200809L

#include "errno.h"
#include "fcntl.h"
#include "linux/audit.h"
#include "linux/filter.h"
#include "linux/landlock.h"
#include "linux/seccomp.h"
#include "stdbool.h"
#include "stddef.h"
#include "stdint.h"
#include "stdio.h"
#include "stdlib.h"
#include "string.h"
#include "sys/prctl.h"
#include "sys/stat.h"
#include "sys/syscall.h"
#include "sys/types.h"
#include "unistd.h"

/* Exit status for every confinement failure (never an exec failure alias). */
#define EXIT_CONFINEMENT_FAILURE 97

/* Rule kinds, as they appear at the start of a rules-file line. */
#define KIND_RW 0
#define KIND_RO 1
#define KIND_REFER 2
#define KIND_CONNECT 3
#define KIND_LIST 4
#define KIND_FILE_RO 5

/* enum landlock_rule_type value, spelled as a literal so older headers work. */
#define REALM_RULE_PATH_BENEATH 1

/* Fallbacks for headers older than the rights used below (bit values are the
 * stable kernel ABI assignments). */
#ifndef LANDLOCK_ACCESS_FS_MAKE_SYM
#define LANDLOCK_ACCESS_FS_MAKE_SYM 0x1000ULL
#endif
#ifndef LANDLOCK_ACCESS_FS_REFER
#define LANDLOCK_ACCESS_FS_REFER 0x2000ULL
#endif
#ifndef LANDLOCK_ACCESS_FS_TRUNCATE
#define LANDLOCK_ACCESS_FS_TRUNCATE 0x4000ULL
#endif
#ifndef LANDLOCK_ACCESS_FS_RESOLVE_UNIX
#define LANDLOCK_ACCESS_FS_RESOLVE_UNIX 0x10000ULL
#endif
#ifndef LANDLOCK_SCOPE_ABSTRACT_UNIX_SOCKET
#define LANDLOCK_SCOPE_ABSTRACT_UNIX_SOCKET 0x1ULL
#endif

/*
 * First Landlock ABI with LANDLOCK_ACCESS_FS_RESOLVE_UNIX (Linux 7.1), the
 * right that restricts connecting to a unix socket by path. It is a file
 * right: the Landlock network rights are port rights and never cover unix
 * sockets (net bit 0x4 is UDP bind from ABI 10).
 */
#define REALM_ABI_RESOLVE_UNIX 9

/*
 * struct landlock_ruleset_attr up to `scoped`, spelled here so this file builds
 * against headers that predate that member. Older kernels accept the longer
 * struct while the members they do not know are zero.
 */
struct realm_ruleset_attr {
	uint64_t handled_access_fs;
	uint64_t handled_access_net;
	uint64_t scoped;
};

/* Every failure path ends here: reason on stderr, exit 97, no exec. */
static _Noreturn void fail(const char *message) {
	fprintf(stderr, "landlock-launch: %s\n", message);
	exit(EXIT_CONFINEMENT_FAILURE);
}

static _Noreturn void fail_with_errno(const char *what) {
	fprintf(stderr, "landlock-launch: %s: %s\n", what, strerror(errno));
	exit(EXIT_CONFINEMENT_FAILURE);
}

struct realm_rule {
	int kind;
	char *path;
};

static int kind_from_token(const char *token) {
	if (strcmp(token, "RW") == 0) {
		return KIND_RW;
	}
	if (strcmp(token, "RO") == 0) {
		return KIND_RO;
	}
	if (strcmp(token, "REFER") == 0) {
		return KIND_REFER;
	}
	if (strcmp(token, "LIST") == 0) {
		return KIND_LIST;
	}
	if (strcmp(token, "FILE_RO") == 0) {
		return KIND_FILE_RO;
	}
	if (strcmp(token, "CONNECT") == 0) {
		return KIND_CONNECT;
	}
	return -1;
}

/*
 * Parses the rules file. Blank lines are skipped; every other line must be
 * a known kind token, one space, and an absolute path. Anything else is a
 * hard failure: a rules file this launcher cannot read exactly is not a
 * rules file to guess at.
 */
static struct realm_rule *read_rules(const char *path, size_t *count_out) {
	FILE *file = fopen(path, "r");
	if (file == NULL) {
		fail_with_errno("cannot open rules file");
	}
	struct realm_rule *rules = NULL;
	size_t count = 0;
	size_t capacity = 0;
	char *line = NULL;
	size_t line_cap = 0;
	ssize_t len;
	while ((len = getline(&line, &line_cap, file)) != -1) {
		while (len > 0 && (line[len - 1] == '\n' || line[len - 1] == '\r')) {
			line[len - 1] = '\0';
			len--;
		}
		if (len == 0) {
			continue;
		}
		char *space = strchr(line, ' ');
		if (space == NULL) {
			fail("malformed rules line (expected KIND then absolute path)");
		}
		*space = '\0';
		const char *rule_path = space + 1;
		if (rule_path[0] != '/') {
			fail("rules line path must be absolute");
		}
		int kind = kind_from_token(line);
		if (kind == -1) {
			fail("unknown rule kind in rules file");
		}
		if (count == capacity) {
			size_t next = capacity == 0 ? 16 : capacity * 2;
			struct realm_rule *grown = realloc(rules, next * sizeof(*grown));
			if (grown == NULL) {
				fail("out of memory reading rules file");
			}
			rules = grown;
			capacity = next;
		}
		rules[count].kind = kind;
		rules[count].path = strdup(rule_path);
		if (rules[count].path == NULL) {
			fail("out of memory reading rules file");
		}
		count++;
	}
	if (ferror(file)) {
		fail_with_errno("cannot read rules file");
	}
	free(line);
	fclose(file);
	*count_out = count;
	return rules;
}

/*
 * Filesystem rights granted per rule kind. REFER also carries EXECUTE so the
 * confined process can traverse ancestor directories to reach granted paths;
 * it never carries read or write. REFER and TRUNCATE rights are only added
 * on ABIs that know them (ABI 2 and 3 respectively): naming a right the
 * kernel does not know makes landlock_add_rule fail with EINVAL. A read-write
 * grant on a non-directory (the /dev/null device file) carries only file
 * rights: the kernel rejects directory-only rights (READ_DIR, REMOVE_DIR,
 * MAKE_* and REFER) on a non-directory path with EINVAL. LIST is directory
 * listing + traversal only (READ_DIR | EXECUTE, plus REFER on ABI > 1) —
 * never file contents; file reads still need their own grants. FILE_RO is
 * the inverse shape: READ_FILE on one exact file, no directory rights at
 * all, so it is the only read kind the kernel accepts on a regular file.
 */
static uint64_t fs_access_for(const struct realm_rule *rule, int abi, bool is_dir) {
	switch (rule->kind) {
	case KIND_RW: {
		if (!is_dir) {
			uint64_t access = LANDLOCK_ACCESS_FS_READ_FILE | LANDLOCK_ACCESS_FS_WRITE_FILE;
			if (abi > 2) {
				access |= LANDLOCK_ACCESS_FS_TRUNCATE;
			}
			return access;
		}
		uint64_t access = LANDLOCK_ACCESS_FS_READ_FILE | LANDLOCK_ACCESS_FS_WRITE_FILE |
			LANDLOCK_ACCESS_FS_READ_DIR | LANDLOCK_ACCESS_FS_EXECUTE |
			LANDLOCK_ACCESS_FS_REMOVE_DIR |
			LANDLOCK_ACCESS_FS_REMOVE_FILE | LANDLOCK_ACCESS_FS_MAKE_CHAR |
			LANDLOCK_ACCESS_FS_MAKE_DIR | LANDLOCK_ACCESS_FS_MAKE_REG |
			LANDLOCK_ACCESS_FS_MAKE_SOCK | LANDLOCK_ACCESS_FS_MAKE_FIFO |
			LANDLOCK_ACCESS_FS_MAKE_BLOCK | LANDLOCK_ACCESS_FS_MAKE_SYM;
		if (abi > 1) {
			access |= LANDLOCK_ACCESS_FS_REFER;
		}
		if (abi > 2) {
			access |= LANDLOCK_ACCESS_FS_TRUNCATE;
		}
		return access;
	}
	case KIND_RO:
		return LANDLOCK_ACCESS_FS_READ_FILE | LANDLOCK_ACCESS_FS_READ_DIR |
			LANDLOCK_ACCESS_FS_EXECUTE;
	case KIND_REFER: {
		uint64_t access = LANDLOCK_ACCESS_FS_EXECUTE;
		if (abi > 1) {
			access |= LANDLOCK_ACCESS_FS_REFER;
		}
		return access;
	}
	case KIND_LIST: {
		uint64_t access = LANDLOCK_ACCESS_FS_READ_DIR | LANDLOCK_ACCESS_FS_EXECUTE;
		if (abi > 1) {
			access |= LANDLOCK_ACCESS_FS_REFER;
		}
		return access;
	}
	case KIND_FILE_RO:
		return LANDLOCK_ACCESS_FS_READ_FILE;
	default:
		fail("internal error: bad rule kind");
	}
}

/*
 * Every filesystem right this kernel's ABI knows, as the handled set:
 * deny-by-default for all of them, then re-grant per path through rules.
 * REFER is omitted on ABI 1, where the kernel handles it implicitly anyway.
 */
static uint64_t handled_fs_access(int abi) {
	uint64_t handled = LANDLOCK_ACCESS_FS_READ_FILE | LANDLOCK_ACCESS_FS_WRITE_FILE |
		LANDLOCK_ACCESS_FS_READ_DIR | LANDLOCK_ACCESS_FS_EXECUTE |
		LANDLOCK_ACCESS_FS_REMOVE_DIR | LANDLOCK_ACCESS_FS_REMOVE_FILE |
		LANDLOCK_ACCESS_FS_MAKE_CHAR | LANDLOCK_ACCESS_FS_MAKE_DIR |
		LANDLOCK_ACCESS_FS_MAKE_REG | LANDLOCK_ACCESS_FS_MAKE_SOCK |
		LANDLOCK_ACCESS_FS_MAKE_FIFO | LANDLOCK_ACCESS_FS_MAKE_BLOCK |
		LANDLOCK_ACCESS_FS_MAKE_SYM;
	if (abi > 1) {
		handled |= LANDLOCK_ACCESS_FS_REFER;
	}
	if (abi > 2) {
		handled |= LANDLOCK_ACCESS_FS_TRUNCATE;
	}
	return handled;
}

static void add_path_rule(int ruleset_fd, const struct realm_rule *rule, int abi) {
	int fd = open(rule->path, O_PATH | O_CLOEXEC);
	if (fd == -1) {
		if (errno == ENOENT && rule->kind != KIND_RW) {
			/* Missing RO, REFER, LIST or FILE_RO path: granting nothing is safe. */
			return;
		}
		fail_with_errno("cannot open path named in rules file");
	}
	struct stat st;
	if (fstat(fd, &st) == -1) {
		fail_with_errno("cannot stat path named in rules file");
	}
	struct landlock_path_beneath_attr attr = {
		.allowed_access = fs_access_for(rule, abi, S_ISDIR(st.st_mode)),
		.parent_fd = fd,
	};
	if (syscall(SYS_landlock_add_rule, ruleset_fd, REALM_RULE_PATH_BENEATH, &attr, 0) == -1) {
		fail_with_errno("landlock_add_rule (path) failed");
	}
	close(fd);
}

/*
 * Grants connecting to one unix socket: a file right on the socket itself.
 * Anything but a socket is refused, because the same right on a directory
 * would open every socket beneath it. The caller has already refused CONNECT
 * rules on kernels below REALM_ABI_RESOLVE_UNIX.
 */
static void add_connect_rule(int ruleset_fd, const char *path) {
	int fd = open(path, O_PATH | O_CLOEXEC);
	if (fd == -1) {
		fail_with_errno("cannot open connect path named in rules file");
	}
	struct stat st;
	if (fstat(fd, &st) == -1) {
		fail_with_errno("cannot stat connect path named in rules file");
	}
	if (!S_ISSOCK(st.st_mode)) {
		fail("connect path in rules file is not a unix socket");
	}
	struct landlock_path_beneath_attr attr = {
		.allowed_access = LANDLOCK_ACCESS_FS_RESOLVE_UNIX,
		.parent_fd = fd,
	};
	if (syscall(SYS_landlock_add_rule, ruleset_fd, REALM_RULE_PATH_BENEATH, &attr, 0) == -1) {
		fail_with_errno("landlock_add_rule (unix connect) failed");
	}
	close(fd);
}

/*
 * The one Landlock ABI probe: sys_landlock_create_ruleset with
 * LANDLOCK_CREATE_RULESET_VERSION. Fail-closed like every other path here.
 */
static int probe_abi(void) {
	long abi_long = syscall(SYS_landlock_create_ruleset, NULL, 0, LANDLOCK_CREATE_RULESET_VERSION);
	if (abi_long == -1) {
		fail_with_errno("Landlock version probe failed (Landlock unavailable on this kernel?)");
	}
	return (int)abi_long;
}

/*
 * The CONNECT-right probe: attempts to create a ruleset whose only handled
 * access is LANDLOCK_ACCESS_FS_RESOLVE_UNIX, and reports whether the kernel
 * accepted it. Returns 1 when creation succeeds and 0 when the kernel refuses
 * it with EINVAL, its answer for an unknown access right (kernels before 7.1):
 * the caller then drops the CONNECT leg, visibly, on its own record. Any other
 * error says nothing about the right, so it fails the probe and no reduced
 * profile is chosen on it.
 */
static int probe_connect_unix(void) {
	struct realm_ruleset_attr attr = {
		.handled_access_fs = LANDLOCK_ACCESS_FS_RESOLVE_UNIX,
	};
	int ruleset_fd = (int)syscall(SYS_landlock_create_ruleset, &attr, sizeof(attr), 0);
	if (ruleset_fd == -1) {
		if (errno != EINVAL) {
			fail_with_errno("unix CONNECT probe failed");
		}
		return 0;
	}
	close(ruleset_fd);
	return 1;
}

#if defined(__x86_64__)
#define REALM_AUDIT_ARCH AUDIT_ARCH_X86_64
/* x32 syscalls share the arch value and carry this bit in the number. */
#define REALM_FOREIGN_NR_BIT 0x40000000U
#elif defined(__aarch64__)
#define REALM_AUDIT_ARCH AUDIT_ARCH_AARCH64
#endif

/* The descriptor number the one permitted exec goes through. */
#define REALM_EXEC_FD 700

/* Opens the file execvp would run for command, on a high close-on-exec descriptor. */
static int open_command(const char *command) {
	int fd = -1;
	if (strchr(command, '/') != NULL) {
		fd = open(command, O_PATH | O_CLOEXEC);
	} else {
		const char *search = getenv("PATH");
		for (const char *entry = search == NULL ? "/usr/bin:/bin" : search; fd == -1 && *entry != '\0';) {
			size_t length = strcspn(entry, ":");
			char candidate[4096];
			int written = snprintf(candidate, sizeof(candidate), "%.*s/%s", (int)length, entry, command);
			if (length > 0 && written > 0 && (size_t)written < sizeof(candidate) && access(candidate, X_OK) == 0) {
				fd = open(candidate, O_PATH | O_CLOEXEC);
			}
			entry += length + (entry[length] == ':' ? 1 : 0);
		}
	}
	if (fd == -1) {
		fail("cannot open the command to execute");
	}
	int high = fcntl(fd, F_DUPFD_CLOEXEC, REALM_EXEC_FD);
	if (high == -1) {
		fail_with_errno("cannot move the command descriptor");
	}
	close(fd);
	return high;
}

/*
 * Runs argv[0] as the only program this process tree may ever execute: the
 * filter admits execveat on the already-open descriptor (which closes on that
 * exec) and refuses every other exec.
 */
static _Noreturn void exec_once(char **argv) {
#ifdef REALM_AUDIT_ARCH
	int fd = open_command(argv[0]);
	struct sock_filter filter[] = {
		BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, arch)),
		BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, REALM_AUDIT_ARCH, 1, 0),
		BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_KILL_PROCESS),
		BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, nr)),
#ifdef REALM_FOREIGN_NR_BIT
		BPF_JUMP(BPF_JMP | BPF_JSET | BPF_K, REALM_FOREIGN_NR_BIT, 0, 1),
		BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_KILL_PROCESS),
#endif
		BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, SYS_execve, 6, 0),
		BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, SYS_execveat, 0, 4),
		/* Little-endian: the low word of each 64-bit argument comes first. */
		BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, args[0])),
		BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, (uint32_t)fd, 0, 3),
		BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, args[4])),
		BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, AT_EMPTY_PATH, 0, 1),
		BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ALLOW),
		BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | EPERM),
	};
	struct sock_fprog program = {
		.len = (unsigned short)(sizeof(filter) / sizeof(filter[0])),
		.filter = filter,
	};
	if (prctl(PR_SET_SECCOMP, SECCOMP_MODE_FILTER, &program) == -1) {
		fail_with_errno("cannot install the exec filter");
	}
	syscall(SYS_execveat, fd, "", argv, environ, AT_EMPTY_PATH);
	fail_with_errno("execveat failed");
#else
	(void)argv;
	fail("--no-exec is not supported on this architecture");
#endif
}

int main(int argc, char **argv) {
	/*
	 * Probe mode: `landlock-launch --probe-abi` prints the host Landlock ABI
	 * as a decimal integer on stdout and exits 0, applying no ruleset and
	 * exec'ing nothing. This is the seam the TypeScript entry probes through:
	 * Node has no Landlock syscall, so the ABI value the rules are built
	 * from comes from the same syscall this launcher already makes.
	 */
	if (argc == 2 && strcmp(argv[1], "--probe-abi") == 0) {
		printf("%d\n", probe_abi());
		return 0;
	}
	/*
	 * Probe mode: `landlock-launch --probe-connect-unix` prints 1 when the
	 * running kernel can restrict unix-socket CONNECT by path (a ruleset
	 * handling only that right can be created) and 0 when it cannot,
	 * exiting 0 either way: absence of the right is an answer, not a
	 * failure. The TypeScript entry probes through this mode for the same
	 * reason it probes the ABI here — Node has no Landlock syscall — and
	 * builds its rules without the CONNECT leg when the answer is 0.
	 */
	if (argc == 2 && strcmp(argv[1], "--probe-connect-unix") == 0) {
		printf("%d\n", probe_connect_unix());
		return 0;
	}
	bool no_exec = argc > 1 && strcmp(argv[1], "--no-exec") == 0;
	if (no_exec) {
		argc--;
		argv++;
	}
	if (3 > argc) {
		fail("usage: landlock-launch RULES_FILE COMMAND [ARGS...]");
	}
	int abi = probe_abi();
	size_t count = 0;
	struct realm_rule *rules = read_rules(argv[1], &count);
	bool has_connect = false;
	for (size_t i = 0; count > i; i++) {
		if (rules[i].kind == KIND_CONNECT) {
			has_connect = true;
		}
	}
	if (has_connect && REALM_ABI_RESOLVE_UNIX > abi) {
		char reason[160];
		snprintf(reason, sizeof(reason), "rules require unix CONNECT (Landlock ABI >= %d), host ABI is %d",
			REALM_ABI_RESOLVE_UNIX, abi);
		fail(reason);
	}
	struct realm_ruleset_attr attr = {
		.handled_access_fs = handled_fs_access(abi),
	};
	if (has_connect) {
		/* Only the listed sockets: by path through their rules, and no abstract
		 * socket made outside the sandbox. */
		attr.handled_access_fs |= LANDLOCK_ACCESS_FS_RESOLVE_UNIX;
		attr.scoped = LANDLOCK_SCOPE_ABSTRACT_UNIX_SOCKET;
	}
	int ruleset_fd = (int)syscall(SYS_landlock_create_ruleset, &attr, sizeof(attr), 0);
	if (ruleset_fd == -1) {
		fail_with_errno("landlock_create_ruleset failed");
	}
	for (size_t i = 0; count > i; i++) {
		if (rules[i].kind == KIND_CONNECT) {
			add_connect_rule(ruleset_fd, rules[i].path);
		} else {
			add_path_rule(ruleset_fd, &rules[i], abi);
		}
	}
	/* restrict_self and the --no-exec seccomp filter both fail for an
	 * unprivileged caller without no_new_privs, which also stops any confined
	 * process from gaining privilege through a setuid or file-capability exec. */
	if (prctl(PR_SET_NO_NEW_PRIVS, 1UL, 0UL, 0UL, 0UL) == -1) {
		fail_with_errno("prctl(PR_SET_NO_NEW_PRIVS) failed");
	}
	if (syscall(SYS_landlock_restrict_self, ruleset_fd, 0) == -1) {
		fail_with_errno("landlock_restrict_self failed");
	}
	close(ruleset_fd);
	if (no_exec) {
		exec_once(&argv[2]);
	}
	execvp(argv[2], &argv[2]);
	fail_with_errno("execvp failed");
}