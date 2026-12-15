# Phase 100 Summary: Sandbox home access (V17-HOME, SPE-49157)

## Live findings (2026-12-15)
1. Host gateway fault root-caused: stale v13-era daemon/driver dist (driver impl 0.12.16) registered with the Dec10 realm gateway published a mismatched create schema — every Realm create failed SCHEMA_INVALID (driver refusal check=create.image compounded by unit-env image digest absent from the driver-used podman storage). Fixed live by aligning builds: ff main checkout to v0.16.3+, rebuild dist, restart daemon (transient unit) + realm gateway, align image digest across config.json, driver unit env, and the user-podman storage the driver actually uses.
2. Baked HOME state unreadable in-realm: Landlock policy lacked /sandbox (#369 grant), then rootfs read-only made image-layer HOME unwritable, then boundary-exec env-clear forced HOME=/sandbox regardless of image ENV (#371 realm-home/XDG design defeated). Final design (#372): /sandbox symlinks to /scratch/home on the writable scratch volume; baked gitconfig+corepack cache seed it via podman volume copy-up (verified); Landlock grants /sandbox + /scratch.

## Shipped
- #369 /sandbox Landlock grant (superseded in part by #372 design) — Verify green, Muse 5/5.
- #370 pnpm store chain in image (superseded by #372 scratch-home design).
- #371 HOME scratch design (ship-amended to realm-home/XDG; superseded).
- #372 symlink home design — Verify 22.x+24.x green, Muse 5/5.

## Live proof (2026-12-15)
- Fresh fixture realm active on baked image: git status/log clean (no dubious ownership), pnpm 11.8.0, pnpm install succeeded over registry egress, is-odd executed, node_modules host-visible.
- React-Framework realm active again (session padad06f6d28d): git status/log/branch work, pnpm 11.8.0 (matches its packageManager pin). Repo tree was 770 root:root in subdirs; chmod -R a+rX applied (owner-session WIP untouched, 45 modified files theirs).

## Host stack state left behind
- Main checkout ff'd to current main + rebuilt dist; daemon runs as transient systemd unit realm-daemon; realm-root gateway as transient realm-root-gateway; driver unit env drop-in zz-baked-image.conf pins the baked digest. systemd openshell-gateway untouched except a removed debug drop-in.
