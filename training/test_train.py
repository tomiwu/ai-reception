#!/usr/bin/env python3
"""Local check: synthetic export folder, then train.py --dry-run writes ONNX and metadata."""

from __future__ import annotations

import csv
import json
import tempfile
from pathlib import Path

import onnx
import torch
from PIL import Image

from to_yolo import export_yolo
from train import (
    COUNT_CLASSES,
    IMAGENET_MEAN,
    IMAGENET_STD,
    Sample,
    is_teacher_row,
    load_manifest,
    main as train_main,
    weighted_loss,
)

MANIFEST_HEADER = [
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
    "staffArrivalSeconds",
    "outcomeWeight",
    "falseAlarm",
    "sampleWeight",
]


def write_jpeg(path: Path, color: tuple[int, int, int]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    Image.new("RGB", (32, 32), color).save(path, format="JPEG")


def write_export(root: Path, rows: list[tuple], date_from: int, date_to: int) -> None:
    with (root / "manifest.csv").open("w", encoding="utf-8", newline="") as handle:
        writer = csv.writer(handle)
        writer.writerow(MANIFEST_HEADER)
        for row in rows:
            rel, zone, split, class_name, persons, at, source, *extra = row
            false_alarm, sample_weight = (*extra, "", "")[:2]
            write_jpeg(root / rel, (persons * 40 % 255, 80, 120))
            writer.writerow(
                [
                    rel,
                    zone,
                    split,
                    class_name,
                    persons,
                    source,
                    "",
                    "",
                    "synthetic",
                    at,
                    str(at),
                    "",
                    "",
                    "",
                    false_alarm,
                    sample_weight,
                ]
            )
    summary = {
        "total": len(rows),
        "dateFrom": date_from,
        "dateTo": date_to,
        "seed": 1,
        "blockMs": 60_000,
        "models": ["synthetic"],
        "byZoneSplitClass": [],
        "byZoneSplitSource": [],
    }
    (root / "summary.json").write_text(json.dumps(summary, indent=2) + "\n", encoding="utf-8")


def assert_onnx_file(path: Path) -> None:
    model = onnx.load(path)
    onnx.checker.check_model(model)
    if model.graph.input[0].name != "input" or model.graph.output[0].name != "logits":
        raise AssertionError(f"onnx names mismatch in {path.name}")


def assert_contract(meta: dict, date_from: int, date_to: int) -> None:
    if meta.get("classes") != list(COUNT_CLASSES):
        raise AssertionError("metadata classes mismatch")
    model_input = meta.get("input", {})
    if model_input.get("name") != "input" or model_input.get("layout") != "NCHW":
        raise AssertionError("metadata input mismatch")
    if model_input.get("batch") != 1 or model_input.get("size") != [224, 224]:
        raise AssertionError("metadata input size mismatch")
    if model_input.get("range") != "(pixel / 255 - mean) / std":
        raise AssertionError("metadata range mismatch")
    normalize = model_input.get("normalize", {})
    if normalize.get("mean") != list(IMAGENET_MEAN) or normalize.get("std") != list(IMAGENET_STD):
        raise AssertionError("metadata normalize mismatch")
    model_output = meta.get("output", {})
    if model_output.get("name") != "logits" or model_output.get("type") != "logits":
        raise AssertionError("metadata output mismatch")
    if model_output.get("classOrder") != list(COUNT_CLASSES):
        raise AssertionError("metadata class order mismatch")
    framework = meta.get("framework", {})
    if not framework.get("torch") or not framework.get("torchvision") or not framework.get("onnx"):
        raise AssertionError("metadata framework mismatch")
    if not meta.get("trainedAt"):
        raise AssertionError("metadata trainedAt missing")
    source = meta.get("exportSource", {})
    if source.get("dateFrom") != date_from or source.get("dateTo") != date_to:
        raise AssertionError("metadata export range mismatch")


def sample(label_source: str, false_alarm: bool) -> Sample:
    return Sample(
        path=Path("a.jpg"),
        zone="guest",
        split="train",
        class_name="0",
        label_source=label_source,
        at=1,
        false_alarm=false_alarm,
        sample_weight=3.0 if false_alarm else 1.0,
    )


def test_teacher_rows_are_llm_and_false_alarm_overrides_only() -> None:
    cases = [
        (sample("llm", False), True),
        (sample("human_explicit", True), True),
        (sample("human_explicit", False), False),
        (sample("human_implicit", False), False),
        (sample("human_implicit", True), False),
    ]
    for row, expected in cases:
        if is_teacher_row(row) != expected:
            raise AssertionError(f"teacher filter mismatch for {row}")


def test_sample_weight_scales_the_loss_of_each_row() -> None:
    logits = torch.tensor([[2.0, 0.0, 0.0], [0.0, 2.0, 0.0]])
    targets = torch.tensor([0, 0])
    per_row = torch.nn.functional.cross_entropy(logits, targets, reduction="none")
    loss = weighted_loss(logits, targets, torch.tensor([1.0, 3.0], dtype=torch.float64))
    expected = (per_row[0] + 3 * per_row[1]) / 2
    if not torch.isclose(loss, expected):
        raise AssertionError(f"weighted loss {loss} is not {expected}")


def test_dry_run_writes_onnx_and_metadata() -> None:
    rows = [
        ("guest/train/0/a-guest.jpg", "guest", "train", "0", 0, 10_000, "llm"),
        ("guest/train/1/b-guest.jpg", "guest", "train", "1", 1, 20_000, "llm"),
        ("guest/train/0/fa-guest.jpg", "guest", "train", "0", 0, 25_000, "human_explicit", "yes", "3"),
        ("guest/val/2+/c-guest.jpg", "guest", "val", "2+", 2, 30_000, "llm"),
        ("staff/train/0/a-staff.jpg", "staff", "train", "0", 0, 40_000, "llm"),
        ("staff/val/1/b-staff.jpg", "staff", "val", "1", 1, 50_000, "llm"),
    ]
    with tempfile.TemporaryDirectory() as tmp:
        export_dir = Path(tmp) / "export"
        out_dir = Path(tmp) / "out"
        write_export(export_dir, rows, 10_000, 50_000)
        code = train_main(["--export-dir", str(export_dir), "--out-dir", str(out_dir), "--dry-run"])
        if code != 0:
            raise AssertionError(f"train main returned {code}")
        names = sorted(path.name for path in out_dir.iterdir())
        if names != ["guest.onnx", "metadata.json", "staff.onnx"]:
            raise AssertionError(f"unexpected output files: {names}")
        assert_onnx_file(out_dir / "guest.onnx")
        assert_onnx_file(out_dir / "staff.onnx")
        meta = json.loads((out_dir / "metadata.json").read_text(encoding="utf-8"))
        assert_contract(meta, 10_000, 50_000)
        guest = meta["zones"]["guest"]
        staff = meta["zones"]["staff"]
        if guest["trainRows"] != 3 or guest["valRows"] != 1:
            raise AssertionError(f"guest rows ignore teacher filter: {guest}")
        if staff["trainRows"] != 1 or staff["valRows"] != 1:
            raise AssertionError(f"staff rows mismatch: {staff}")
        if not isinstance(guest["metrics"]["valAccuracy"], float):
            raise AssertionError("val accuracy missing")


def test_val_score_uses_only_the_val_split() -> None:
    rows = [
        ("guest/train/0/a.jpg", "guest", "train", "0", 0, 10_000, "llm"),
        ("guest/test/1/b.jpg", "guest", "test", "1", 1, 20_000, "llm"),
    ]
    with tempfile.TemporaryDirectory() as tmp:
        export_dir = Path(tmp) / "export"
        out_dir = Path(tmp) / "out"
        write_export(export_dir, rows, 10_000, 20_000)
        code = train_main(["--export-dir", str(export_dir), "--out-dir", str(out_dir), "--dry-run"])
        if code != 0:
            raise AssertionError(f"train main returned {code}")
        meta = json.loads((out_dir / "metadata.json").read_text(encoding="utf-8"))
        guest = meta["zones"]["guest"]
        if guest["trainRows"] != 1 or guest["valRows"] != 0:
            raise AssertionError(f"test split was used as val: {guest}")
        if guest["metrics"]["valAccuracy"] is not None:
            raise AssertionError("empty val copied another score")


def test_manifest_path_stays_in_the_export_folder() -> None:
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        with (root / "manifest.csv").open("w", encoding="utf-8", newline="") as handle:
            writer = csv.writer(handle)
            writer.writerow(MANIFEST_HEADER)
            writer.writerow(
                [
                    "../outside.jpg",
                    "guest",
                    "train",
                    "0",
                    0,
                    "llm",
                    "",
                    "",
                    "synthetic",
                    1,
                    "1",
                    "",
                    "",
                    "",
                    "",
                    "",
                ]
            )
        try:
            load_manifest(root)
        except ValueError:
            return
        raise AssertionError("path outside the export folder was accepted")


def test_yolo_writes_a_weak_box_for_a_person_crop() -> None:
    rows = [
        ("guest/train/0/empty.jpg", "guest", "train", "0", 0, 10_000, "human_explicit"),
        ("guest/train/2+/crowd.jpg", "guest", "train", "2+", 3, 20_000, "llm"),
    ]
    with tempfile.TemporaryDirectory() as tmp:
        export_dir = Path(tmp) / "export"
        out_dir = Path(tmp) / "yolo"
        write_export(export_dir, rows, 10_000, 20_000)
        if export_yolo(export_dir, out_dir) != 0:
            raise AssertionError("yolo export failed")
        labels = sorted((out_dir / "labels").glob("*.txt"))
        texts = [path.read_text(encoding="utf-8") for path in labels]
        if texts != ["", "0 0.5 0.5 0.9 0.9\n"]:
            raise AssertionError(f"yolo labels mismatch: {texts}")
        if len(list((out_dir / "images").glob("*.jpg"))) != 2:
            raise AssertionError("yolo images mismatch")


def test_yolo_rejects_a_path_outside_the_export() -> None:
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp) / "export"
        root.mkdir()
        outside = Path(tmp) / "outside.jpg"
        write_jpeg(outside, (1, 2, 3))
        with (root / "manifest.csv").open("w", encoding="utf-8", newline="") as handle:
            writer = csv.writer(handle)
            writer.writerow(MANIFEST_HEADER)
            writer.writerow(
                ["../outside.jpg", "guest", "train", "1", 1, "llm", "", "", "synthetic", 1, "1", ""]
            )
        try:
            export_yolo(root, Path(tmp) / "yolo")
        except ValueError:
            return
        raise AssertionError("yolo accepted a path outside the export folder")


if __name__ == "__main__":
    test_teacher_rows_are_llm_and_false_alarm_overrides_only()
    test_sample_weight_scales_the_loss_of_each_row()
    test_manifest_path_stays_in_the_export_folder()
    test_yolo_writes_a_weak_box_for_a_person_crop()
    test_yolo_rejects_a_path_outside_the_export()
    test_dry_run_writes_onnx_and_metadata()
    test_val_score_uses_only_the_val_split()
    print("training dry-run: ok")
