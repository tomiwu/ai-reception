#!/usr/bin/env python3
"""Optional: write a YOLO-style folder from a count-class export (weak full-frame boxes)."""

from __future__ import annotations

import argparse
import csv
import shutil
import sys
from pathlib import Path


def class_id(class_name: str, persons: int) -> int:
    if class_name in ("0", "empty") or persons <= 0:
        return 0
    return 0


def export_yolo(export_dir: Path, out_dir: Path) -> int:
    manifest_path = export_dir / "manifest.csv"
    if not manifest_path.is_file():
        raise FileNotFoundError(f"missing manifest.csv in {export_dir}")
    images = out_dir / "images"
    labels = out_dir / "labels"
    images.mkdir(parents=True, exist_ok=True)
    labels.mkdir(parents=True, exist_ok=True)

    with manifest_path.open(encoding="utf-8", newline="") as handle:
        reader = csv.DictReader(handle)
        for index, row in enumerate(reader):
            persons = int(row["persons"])
            stem = f"{row['zone']}-{row['frameId']}-{index}"
            image_name = f"{stem}.jpg"
            src = export_dir / row["path"]
            if not src.is_file():
                continue
            shutil.copy2(src, images / image_name)
            label_path = labels / f"{stem}.txt"
            if persons >= 1:
                label_path.write_text(
                    f"{class_id(row['class'], persons)} 0.5 0.5 0.9 0.9\n",
                    encoding="utf-8",
                )
            else:
                label_path.write_text("", encoding="utf-8")
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--export-dir", type=Path, required=True)
    parser.add_argument("--out-dir", type=Path, required=True)
    args = parser.parse_args(argv if argv is not None else sys.argv[1:])
    return export_yolo(args.export_dir.resolve(), args.out_dir.resolve())


if __name__ == "__main__":
    raise SystemExit(main())