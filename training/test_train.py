#!/usr/bin/env python3
"""Local check: synthetic export folder, then train.py --dry-run writes ONNX and metadata."""

from __future__ import annotations

import csv
import json
import subprocess
import sys
import tempfile
from pathlib import Path

from PIL import Image

from train import COUNT_CLASSES, main as train_main


def write_jpeg(path: Path, color: tuple[int, int, int]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    Image.new("RGB", (32, 32), color).save(path, format="JPEG")


def build_synthetic_export(root: Path) -> None:
    rows = [
        ("guest/train/0/a-guest.jpg", "guest", "train", "0", 0, 10_000),
        ("guest/train/1/b-guest.jpg", "guest", "train", "1", 1, 20_000),
        ("guest/val/2+/c-guest.jpg", "guest", "val", "2+", 2, 30_000),
        ("staff/train/0/a-staff.jpg", "staff", "train", "0", 0, 40_000),
        ("staff/val/1/b-staff.jpg", "staff", "val", "1", 1, 50_000),
    ]
    for rel, zone, _split, class_name, persons, at in rows:
        path = root / rel
        color = (persons * 40 % 255, 80, 120)
        write_jpeg(path, color)
    with (root / "manifest.csv").open("w", encoding="utf-8", newline="") as handle:
        writer = csv.writer(handle)
        writer.writerow(
            [
                "path",
                "zone",
                "split",
                "class",
                "persons",
                "labelSource",
                "llmPersons",
                "llmConfidence",
                "model",
                "at",
                "frameId",
                "alertOutcome",
            ]
        )
        for rel, zone, split, class_name, persons, at in rows:
            writer.writerow(
                [
                    rel,
                    zone,
                    split,
                    class_name,
                    persons,
                    "human_explicit",
                    "",
                    "",
                    "synthetic",
                    at,
                    str(at),
                    "",
                ]
            )
    summary = {
        "total": len(rows),
        "dateFrom": 10_000,
        "dateTo": 50_000,
        "seed": 1,
        "blockMs": 60_000,
        "models": ["synthetic"],
        "byZoneSplitClass": [],
        "byZoneSplitSource": [],
    }
    (root / "summary.json").write_text(json.dumps(summary, indent=2) + "\n", encoding="utf-8")


def assert_artifacts(out_dir: Path) -> None:
    for name in ("guest.onnx", "staff.onnx", "metadata.json"):
        path = out_dir / name
        if not path.is_file():
            raise AssertionError(f"missing {path}")
    meta = json.loads((out_dir / "metadata.json").read_text(encoding="utf-8"))
    if meta.get("classes") != list(COUNT_CLASSES):
        raise AssertionError("metadata classes mismatch")
    if meta.get("input", {}).get("layout") != "NCHW":
        raise AssertionError("metadata input layout mismatch")


def test_dry_run_in_process() -> None:
    with tempfile.TemporaryDirectory() as tmp:
        export_dir = Path(tmp) / "export"
        out_dir = Path(tmp) / "out"
        build_synthetic_export(export_dir)
        code = train_main(["--export-dir", str(export_dir), "--out-dir", str(out_dir), "--dry-run"])
        if code != 0:
            raise AssertionError(f"train main returned {code}")
        assert_artifacts(out_dir)


def test_cli_entry_point() -> None:
    with tempfile.TemporaryDirectory() as tmp:
        export_dir = Path(tmp) / "export"
        out_dir = Path(tmp) / "out"
        build_synthetic_export(export_dir)
        script = Path(__file__).resolve().parent / "train.py"
        completed = subprocess.run(
            [sys.executable, str(script), "--export-dir", str(export_dir), "--out-dir", str(out_dir), "--dry-run"],
            check=False,
            capture_output=True,
            text=True,
        )
        if completed.returncode != 0:
            raise AssertionError(completed.stderr or completed.stdout)
        assert_artifacts(out_dir)


if __name__ == "__main__":
    test_dry_run_in_process()
    test_cli_entry_point()
    print("training dry-run: ok")