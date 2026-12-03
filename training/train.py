#!/usr/bin/env python3
"""Train zone count classifiers from a dataset export folder and write ONNX files."""

from __future__ import annotations

import argparse
import csv
import json
import random
import sys
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path

import onnx
import torch
import torch.nn as nn
import torchvision
from PIL import Image
from torch.utils.data import DataLoader, Dataset
from torchvision import transforms
from torchvision.models import MobileNet_V3_Small_Weights, mobilenet_v3_small

COUNT_CLASSES = ("0", "1", "2+")
TEACHER_LLM = "llm"
FALSE_ALARM_FLAG = "yes"
ZONES = ("guest", "staff")
INPUT_SIZE = 224
IMAGENET_MEAN = (0.485, 0.456, 0.406)
IMAGENET_STD = (0.229, 0.224, 0.225)


@dataclass(frozen=True)
class Sample:
    path: Path
    zone: str
    split: str
    class_name: str
    label_source: str
    at: int
    false_alarm: bool
    sample_weight: float


def image_path(export_dir: Path, rel: str) -> Path:
    path = Path(rel)
    if path.is_absolute() or ".." in path.parts:
        raise ValueError(f"manifest path must stay in the export folder: {rel}")
    return export_dir / path


def read_summary(export_dir: Path) -> dict:
    summary_path = export_dir / "summary.json"
    if not summary_path.is_file():
        return {}
    return json.loads(summary_path.read_text(encoding="utf-8"))


def load_manifest(export_dir: Path) -> list[Sample]:
    manifest_path = export_dir / "manifest.csv"
    if not manifest_path.is_file():
        raise FileNotFoundError(f"missing manifest.csv in {export_dir}")
    rows: list[Sample] = []
    with manifest_path.open(encoding="utf-8", newline="") as handle:
        reader = csv.DictReader(handle)
        for row in reader:
            class_name = row["class"]
            if class_name not in COUNT_CLASSES:
                raise ValueError(
                    f"manifest class {class_name!r} is not a count bucket; "
                    "re-export with: npm run dataset:export -- --out <dir> --classes 0,1,2+"
                )
            weight_text = row.get("sampleWeight", "1") or "1"
            rows.append(
                Sample(
                    path=image_path(export_dir, row["path"]),
                    zone=row["zone"],
                    split=row["split"],
                    class_name=class_name,
                    label_source=row["labelSource"],
                    at=int(row["at"]),
                    false_alarm=row.get("falseAlarm", "") == FALSE_ALARM_FLAG,
                    sample_weight=float(weight_text),
                )
            )
    return rows


class CropDataset(Dataset):
    def __init__(self, samples: list[Sample], transform: transforms.Compose) -> None:
        self.samples = samples
        self.transform = transform

    def __len__(self) -> int:
        return len(self.samples)

    def __getitem__(self, index: int) -> tuple[torch.Tensor, int, float]:
        sample = self.samples[index]
        with Image.open(sample.path) as image:
            tensor = self.transform(image.convert("RGB"))
        return tensor, COUNT_CLASSES.index(sample.class_name), sample.sample_weight


def build_transform() -> transforms.Compose:
    return transforms.Compose(
        [
            transforms.Resize((INPUT_SIZE, INPUT_SIZE)),
            transforms.ToTensor(),
            transforms.Normalize(IMAGENET_MEAN, IMAGENET_STD),
        ]
    )


def make_model(num_classes: int, dry_run: bool) -> nn.Module:
    weights = None if dry_run else MobileNet_V3_Small_Weights.IMAGENET1K_V1
    model = mobilenet_v3_small(weights=weights)
    head = model.classifier[-1]
    model.classifier[-1] = nn.Linear(head.in_features, num_classes)
    return model


def weighted_loss(
    logits: torch.Tensor, targets: torch.Tensor, weights: torch.Tensor
) -> torch.Tensor:
    """Cross entropy of each row times its sample weight, then the batch mean."""
    per_row = nn.functional.cross_entropy(logits, targets, reduction="none")
    return (per_row * weights.to(per_row.dtype)).mean()


def train_one_epoch(
    model: nn.Module,
    loader: DataLoader,
    device: torch.device,
    optimizer: torch.optim.Optimizer,
) -> float:
    model.train()
    total_loss = 0.0
    count = 0
    for batch_x, batch_y, batch_w in loader:
        batch_x = batch_x.to(device)
        batch_y = batch_y.to(device)
        batch_w = batch_w.to(device)
        optimizer.zero_grad()
        loss = weighted_loss(model(batch_x), batch_y, batch_w)
        loss.backward()
        optimizer.step()
        total_loss += float(loss.item()) * batch_x.size(0)
        count += batch_x.size(0)
    return total_loss / max(count, 1)


def accuracy_on_loader(model: nn.Module, loader: DataLoader, device: torch.device) -> float:
    model.eval()
    correct = 0
    count = 0
    with torch.no_grad():
        for batch_x, batch_y, _batch_w in loader:
            batch_x = batch_x.to(device)
            batch_y = batch_y.to(device)
            preds = model(batch_x).argmax(dim=1)
            correct += int((preds == batch_y).sum().item())
            count += batch_x.size(0)
    return correct / count if count else 0.0


def export_onnx(model: nn.Module, onnx_path: Path) -> None:
    model.eval()
    onnx_path.parent.mkdir(parents=True, exist_ok=True)
    dummy = torch.randn(1, 3, INPUT_SIZE, INPUT_SIZE)
    torch.onnx.export(
        model,
        (dummy,),
        onnx_path,
        input_names=["input"],
        output_names=["logits"],
        opset_version=18,
        dynamo=True,
        external_data=False,
        artifacts_dir=onnx_path.parent,
    )


def is_teacher_row(row: Sample) -> bool:
    if row.label_source == TEACHER_LLM:
        return True
    return row.false_alarm and row.label_source == "human_explicit"


def zone_rows(manifest: list[Sample], zone: str) -> tuple[list[Sample], list[Sample]]:
    rows = [row for row in manifest if row.zone == zone and is_teacher_row(row)]
    train_rows = [row for row in rows if row.split == "train"]
    val_rows = [row for row in rows if row.split == "val"]
    return train_rows, val_rows


def train_zone(
    zone: str,
    manifest: list[Sample],
    out_dir: Path,
    *,
    dry_run: bool,
    device: torch.device,
    epochs: int,
    batch_size: int,
    seed: int,
) -> dict:
    train_rows, val_rows = zone_rows(manifest, zone)
    if not train_rows:
        raise RuntimeError(f"no train rows for zone {zone}")

    random.seed(seed)
    torch.manual_seed(seed)
    transform = build_transform()
    train_loader = DataLoader(
        CropDataset(train_rows, transform),
        batch_size=batch_size,
        shuffle=True,
        num_workers=0,
    )
    val_loader = (
        DataLoader(
            CropDataset(val_rows, transform),
            batch_size=batch_size,
            shuffle=False,
            num_workers=0,
        )
        if val_rows
        else None
    )

    model = make_model(len(COUNT_CLASSES), dry_run).to(device)
    optimizer = torch.optim.Adam(model.parameters(), lr=1e-3 if not dry_run else 1e-2)
    for _ in range(epochs):
        train_one_epoch(model, train_loader, device, optimizer)

    train_acc = accuracy_on_loader(model, train_loader, device)
    val_acc = accuracy_on_loader(model, val_loader, device) if val_loader is not None else None
    onnx_path = out_dir / f"{zone}.onnx"
    export_onnx(model.cpu(), onnx_path)
    return {
        "zone": zone,
        "onnx": onnx_path.name,
        "trainRows": len(train_rows),
        "valRows": len(val_rows),
        "metrics": {
            "trainAccuracy": round(train_acc, 4),
            "valAccuracy": None if val_acc is None else round(val_acc, 4),
        },
    }


def metadata_payload(export_dir: Path, zones_meta: list[dict], *, dry_run: bool) -> dict:
    summary = read_summary(export_dir)
    return {
        "schemaVersion": 1,
        "classes": list(COUNT_CLASSES),
        "input": {
            "name": "input",
            "layout": "NCHW",
            "batch": 1,
            "size": [INPUT_SIZE, INPUT_SIZE],
            "channels": 3,
            "dtype": "float32",
            "range": "(pixel / 255 - mean) / std",
            "normalize": {"mean": list(IMAGENET_MEAN), "std": list(IMAGENET_STD)},
        },
        "output": {
            "name": "logits",
            "type": "logits",
            "softmax": "apply in the runtime if probabilities are needed",
            "classOrder": list(COUNT_CLASSES),
        },
        "zones": {entry["zone"]: entry for entry in zones_meta},
        "modelArchitecture": "mobilenet_v3_small",
        "framework": {
            "torch": torch.__version__,
            "torchvision": torchvision.__version__,
            "onnx": onnx.__version__,
        },
        "trainedAt": datetime.now(UTC).isoformat(),
        "dryRun": dry_run,
        "exportSource": {
            "path": str(export_dir.resolve()),
            "dateFrom": summary.get("dateFrom"),
            "dateTo": summary.get("dateTo"),
            "totalRows": summary.get("total"),
            "seed": summary.get("seed"),
            "blockMs": summary.get("blockMs"),
        },
    }


def resolve_device(name: str) -> torch.device:
    if name == "cpu" or not torch.cuda.is_available():
        return torch.device("cpu")
    return torch.device(name)


def parse_args(argv: list[str]) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--export-dir",
        type=Path,
        required=True,
        help="Folder from npm run dataset:export with --classes 0,1,2+",
    )
    parser.add_argument(
        "--out-dir",
        type=Path,
        default=Path("training/output"),
        help="Folder for guest.onnx, staff.onnx and metadata.json",
    )
    parser.add_argument("--epochs", type=int, default=15)
    parser.add_argument("--batch-size", type=int, default=16)
    parser.add_argument("--seed", type=int, default=42)
    parser.add_argument("--device", default="cpu", help="cpu or cuda; default cpu")
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="Random init, one short run, no ImageNet weight download",
    )
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv if argv is not None else sys.argv[1:])
    export_dir = args.export_dir.resolve()
    out_dir = args.out_dir.resolve()
    out_dir.mkdir(parents=True, exist_ok=True)

    epochs = 1 if args.dry_run else args.epochs
    batch_size = min(args.batch_size, 4) if args.dry_run else args.batch_size
    manifest = load_manifest(export_dir)
    zone_results: list[dict] = []
    for zone in ZONES:
        if not any(row.zone == zone and is_teacher_row(row) for row in manifest):
            continue
        zone_results.append(
            train_zone(
                zone,
                manifest,
                out_dir,
                dry_run=args.dry_run,
                device=resolve_device(args.device),
                epochs=epochs,
                batch_size=batch_size,
                seed=args.seed,
            )
        )

    if not zone_results:
        raise RuntimeError("manifest has no guest or staff rows")

    meta = metadata_payload(export_dir, zone_results, dry_run=args.dry_run)
    (out_dir / "metadata.json").write_text(json.dumps(meta, indent=2) + "\n", encoding="utf-8")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
