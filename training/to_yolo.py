#!/usr/bin/env python3
"""Optional: write a YOLO-style folder from a count-class export (weak full-frame boxes)."""

from __future__ import annotations

import argparse
import csv
import shutil
import sys
from pathlib import Path


def image_path(export_dir: Path, rel: str) -> Path:
    path = Path(rel)
    if path.is_absolute() or ".." in path.parts:
        raise ValueError(f"manifest path must stay in the export folder: {rel}")
    return export_dir / path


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
            src = image_path(export_dir, row["path"])
            if not src.is_file():
                continue
            persons = int(row["persons"])
            stem = f"{row['zone']}-{row['frameId']}-{index}"
            shutil.copy2(src, images / f"{stem}.jpg")
            text = "0 0.5 0.5 0.9 0.9\n" if persons >= 1 else ""
            (labels / f"{stem}.txt").write_text(text, encoding="utf-8")
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--export-dir", type=Path, required=True)
    parser.add_argument("--out-dir", type=Path, required=True)
    args = parser.parse_args(argv if argv is not None else sys.argv[1:])
    return export_yolo(args.export_dir.resolve(), args.out_dir.resolve())


if __name__ == "__main__":
    raise SystemExit(main())
