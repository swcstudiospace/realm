/* SPDX-License-Identifier: AGPL-3.0-only */
/*
 * The mainline Landlock syscalls at a chosen ABI, standing in for syscall(2) in
 * a launcher compiled with -Dsyscall=realm_fake_syscall, so its probes and the
 * ruleset it builds can be checked against kernels the test host does not run.
 * REALM_FAKE_LANDLOCK_ABI picks the ABI. Each accepted call is reported on
 * stderr; nothing is confined.
 */

#define _GNU_SOURCE 1

#include "errno.h"
#include "fcntl.h"
#include "linux/landlock.h"
#include "stdarg.h"
#include "stddef.h"
#include "stdint.h"
#include "stdio.h"
#include "stdlib.h"
#include "string.h"
#include "sys/prctl.h"
#include "sys/stat.h"
#include "sys/syscall.h"
#include "unistd.h"

long realm_fake_syscall(long number, ...);

/* The rights a regular file or socket takes: EXECUTE, WRITE_FILE, READ_FILE,
 * TRUNCATE, IOCTL_DEV and RESOLVE_UNIX. */
#define FILE_ACCESS 0x1c007ULL

struct ruleset {
	uint64_t fs;
	uint64_t net;
	uint64_t scoped;
};

static struct ruleset handled;

static int fake_abi(void) {
	const char *value = getenv("REALM_FAKE_LANDLOCK_ABI");
	return value == NULL ? 0 : atoi(value);
}

/* The bits each mainline ABI knows. */
static struct ruleset known(int abi) {
	struct ruleset bits = {
		.fs = abi >= 9 ? 0x1ffff : abi >= 5 ? 0xffff : abi >= 3 ? 0x7fff : abi >= 2 ? 0x3fff : 0x1fff,
		.net = abi >= 10 ? 0xf : abi >= 4 ? 0x3 : 0,
		.scoped = abi >= 6 ? 0x3 : 0,
	};
	return bits;
}

static long refuse(int error) {
	errno = error;
	return -1;
}

static long create_ruleset(const void *attr, size_t size) {
	struct ruleset requested = {0};
	struct ruleset bits = known(fake_abi());
	if (size > sizeof(requested)) {
		return refuse(E2BIG);
	}
	memcpy(&requested, attr, size);
	if ((requested.fs & ~bits.fs) != 0 || (requested.net & ~bits.net) != 0 || (requested.scoped & ~bits.scoped) != 0) {
		return refuse(EINVAL);
	}
	handled = requested;
	fprintf(stderr, "ruleset fs=0x%llx net=0x%llx scoped=0x%llx\n", (unsigned long long)handled.fs,
		(unsigned long long)handled.net, (unsigned long long)handled.scoped);
	return open("/dev/null", O_RDONLY | O_CLOEXEC);
}

static long add_rule(int type, const void *attr) {
	if (type != 1) {
		/* A port rule: {allowed_access, port}. */
		const uint64_t *port_rule = attr;
		if ((port_rule[0] & ~handled.net) != 0 || port_rule[1] > 65535) {
			return refuse(EINVAL);
		}
		return 0;
	}
	const struct landlock_path_beneath_attr *rule = attr;
	struct stat st;
	if (fstat(rule->parent_fd, &st) == -1) {
		return -1;
	}
	if ((rule->allowed_access & ~handled.fs) != 0 ||
		(!S_ISDIR(st.st_mode) && (rule->allowed_access & ~FILE_ACCESS) != 0)) {
		return refuse(EINVAL);
	}
	char link[64];
	char path[4096];
	snprintf(link, sizeof(link), "/proc/self/fd/%d", (int)rule->parent_fd);
	ssize_t length = readlink(link, path, sizeof(path) - 1);
	if (length == -1) {
		return -1;
	}
	path[length] = '\0';
	fprintf(stderr, "rule access=0x%llx path=%s\n", (unsigned long long)rule->allowed_access, path);
	return 0;
}

long realm_fake_syscall(long number, ...) {
	va_list args;
	va_start(args, number);
	long result;
	if (number == SYS_landlock_create_ruleset) {
		const void *attr = va_arg(args, const void *);
		/* A NULL attr is the version query. */
		result = attr == NULL ? fake_abi() : create_ruleset(attr, va_arg(args, size_t));
	} else if (number == SYS_landlock_add_rule) {
		(void)va_arg(args, int);
		int type = va_arg(args, int);
		result = add_rule(type, va_arg(args, const void *));
	} else if (number == SYS_landlock_restrict_self) {
		result = prctl(PR_GET_NO_NEW_PRIVS, 0, 0, 0, 0) == 1 ? 0 : refuse(EPERM);
	} else {
		result = refuse(ENOSYS);
	}
	va_end(args);
	return result;
}
