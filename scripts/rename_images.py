#!/usr/bin/env python3
"""
Bulk-rename unrenamed image files in a single mixed folder to consecutive
zero-padded names (default: IMG_0001.jpg, IMG_0002.jpg, ...) without touching
files that are already named.

Usage:
  python scripts/rename_images.py <images_folder>
  python scripts/rename_images.py <images_folder> --dry-run
  python scripts/rename_images.py <images_folder> --sort name --yes
  python scripts/rename_images.py <images_folder> --prefix IMG_ --digits 4
  python scripts/rename_images.py <images_folder> --undo
"""

from __future__ import annotations

import argparse
import csv
import re
import sys
import uuid
from datetime import datetime, timezone
from pathlib import Path

IMAGE_EXTENSIONS = {".jpg", ".jpeg", ".png", ".webp", ".bmp", ".gif"}
LOG_FILENAME = "rename_log.csv"
LOG_FIELDS = ["batch_id", "timestamp", "old_name", "new_name"]


def build_pattern(prefix: str) -> re.Pattern[str]:
    return re.compile(rf"^{re.escape(prefix)}(\d+)$", re.IGNORECASE)


def scan_folder(
    folder: Path,
    *,
    prefix: str = "IMG_",
    sort_by: str = "mtime",
) -> tuple[list[Path], list[Path], int]:
    """Return (already_renamed, to_rename, max_existing_number)."""
    pattern = build_pattern(prefix)
    already: list[Path] = []
    pending: list[Path] = []
    max_num = 0

    for entry in folder.iterdir():
        if not entry.is_file():
            continue
        if entry.suffix.lower() not in IMAGE_EXTENSIONS:
            continue
        m = pattern.match(entry.stem)
        if m:
            already.append(entry)
            num = int(m.group(1))
            if num > max_num:
                max_num = num
        else:
            pending.append(entry)

    if sort_by == "name":
        pending.sort(key=lambda p: p.name.lower())
    else:
        pending.sort(key=lambda p: (p.stat().st_mtime, p.name.lower()))

    return already, pending, max_num


def plan_renames(
    pending: list[Path],
    *,
    prefix: str,
    digits: int,
    start_num: int,
    existing_names_lower: set[str],
) -> list[tuple[Path, Path]]:
    plan: list[tuple[Path, Path]] = []
    num = start_num
    reserved = set(existing_names_lower)

    for src in pending:
        ext = src.suffix.lower()
        while True:
            new_name = f"{prefix}{num:0{digits}d}{ext}"
            num += 1
            if new_name.lower() not in reserved:
                reserved.add(new_name.lower())
                plan.append((src, src.parent / new_name))
                break

    return plan


def append_log(log_path: Path, batch_id: str, rows: list[tuple[str, str]]) -> None:
    write_header = not log_path.exists() or log_path.stat().st_size == 0
    ts = datetime.now(timezone.utc).isoformat(timespec="seconds")
    with log_path.open("a", encoding="utf-8-sig", newline="") as f:
        writer = csv.DictWriter(f, fieldnames=LOG_FIELDS)
        if write_header:
            writer.writeheader()
        for old_name, new_name in rows:
            writer.writerow(
                {
                    "batch_id": batch_id,
                    "timestamp": ts,
                    "old_name": old_name,
                    "new_name": new_name,
                }
            )


def undo_last_batch(folder: Path, *, yes: bool = False) -> int:
    log_path = folder / LOG_FILENAME
    if not log_path.exists():
        print(f"No {LOG_FILENAME} found in {folder}.")
        return 1

    with log_path.open("r", encoding="utf-8-sig", newline="") as f:
        rows = list(csv.DictReader(f))

    if not rows:
        print(f"{LOG_FILENAME} is empty; nothing to undo.")
        return 1

    last_batch_id = rows[-1]["batch_id"]
    batch_rows = [r for r in rows if r["batch_id"] == last_batch_id]
    remaining_rows = [r for r in rows if r["batch_id"] != last_batch_id]

    print(f"Last batch ({last_batch_id}, {len(batch_rows)} file(s)):")
    for r in batch_rows[:20]:
        print(f"  {r['new_name']}  ->  {r['old_name']}")
    if len(batch_rows) > 20:
        print(f"  ... and {len(batch_rows) - 20} more")

    missing = [r["new_name"] for r in batch_rows if not (folder / r["new_name"]).exists()]
    if missing:
        print(f"Warning: {len(missing)} file(s) from this batch no longer exist and will be skipped.")

    if not yes:
        reply = input("Undo this batch? [y/N]: ").strip().lower()
        if reply not in {"y", "yes"}:
            print("Cancelled.")
            return 0

    # Two-phase rename prevents collisions if names overlap within the batch
    active: list[tuple[Path, Path, Path]] = []
    for r in batch_rows:
        src = folder / r["new_name"]
        dst = folder / r["old_name"]
        if not src.exists():
            continue
        tmp = folder / f".undo_tmp_{uuid.uuid4().hex}{src.suffix}"
        active.append((src, tmp, dst))

    for src, tmp, _ in active:
        src.rename(tmp)

    conflicts = 0
    for src, tmp, dst in active:
        if dst.exists():
            print(f"Skipped (target already exists): {dst.name}")
            tmp.rename(src)
            conflicts += 1
        else:
            tmp.rename(dst)

    with log_path.open("w", encoding="utf-8-sig", newline="") as f:
        writer = csv.DictWriter(f, fieldnames=LOG_FIELDS)
        writer.writeheader()
        writer.writerows(remaining_rows)

    print(f"Undid {len(active) - conflicts} file(s).")
    return 0


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Bulk-rename unrenamed images in a mixed folder to IMG_0001.jpg, IMG_0002.jpg, ..."
    )
    parser.add_argument("folder", type=Path, help="Folder containing renamed and unrenamed images")
    parser.add_argument("--prefix", default="IMG_", help="Filename prefix (default: IMG_)")
    parser.add_argument("--digits", type=int, default=4, help="Zero-padding width (default: 4)")
    parser.add_argument("--start", type=int, default=None, help="Override starting number (default: max existing + 1)")
    parser.add_argument("--sort", choices=["mtime", "name"], default="mtime", help="Sort order for new files (default: mtime)")
    parser.add_argument("--dry-run", action="store_true", help="Preview renames without changing any files")
    parser.add_argument("--yes", "-y", action="store_true", help="Rename without confirmation prompt")
    parser.add_argument("--undo", action="store_true", help="Undo the last rename batch using rename_log.csv")
    return parser.parse_args()


def main() -> int:
    args = parse_args()
    folder = args.folder.expanduser().resolve()

    if not folder.exists() or not folder.is_dir():
        print(f"Error: folder not found: {folder}", file=sys.stderr)
        return 1

    if args.digits < 1 or args.digits > 10:
        print("Error: --digits must be between 1 and 10.", file=sys.stderr)
        return 1

    if args.undo:
        return undo_last_batch(folder, yes=args.yes)

    already, pending, max_num = scan_folder(folder, prefix=args.prefix, sort_by=args.sort)
    start_num = args.start if args.start is not None else max_num + 1

    print(f"Folder:           {folder}")
    print(f"Already renamed:  {len(already)}" + (f" (highest: {args.prefix}{max_num:0{args.digits}d})" if max_num else ""))
    print(f"New files found:  {len(pending)}")

    if not pending:
        print("Nothing to rename.")
        return 0

    existing_names_lower = {p.name.lower() for p in already} | {p.name.lower() for p in pending}
    plan = plan_renames(
        pending,
        prefix=args.prefix,
        digits=args.digits,
        start_num=start_num,
        existing_names_lower=existing_names_lower,
    )

    print(f"\nPreview ({len(plan)} file(s), sorted by {args.sort}):")
    for src, dst in plan:
        print(f"  {src.name}  ->  {dst.name}")

    if args.dry_run:
        print("\nDry run only — no files were changed.")
        return 0

    if not args.yes:
        reply = input("\nProceed with renaming? [y/N]: ").strip().lower()
        if reply not in {"y", "yes"}:
            print("Cancelled — no files were changed.")
            return 0

    completed: list[tuple[str, str]] = []
    for src, dst in plan:
        if dst.exists():
            print(f"Skipped (target exists): {src.name} -> {dst.name}")
            continue
        src.rename(dst)
        completed.append((src.name, dst.name))

    if completed:
        batch_id = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ") + "-" + uuid.uuid4().hex[:6]
        append_log(folder / LOG_FILENAME, batch_id, completed)

    print(f"\nDone! Renamed {len(completed)} file(s).")
    if completed:
        print(f"Log saved to: {folder / LOG_FILENAME}")
        print(f"To undo this batch: python scripts/rename_images.py \"{folder}\" --undo")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
