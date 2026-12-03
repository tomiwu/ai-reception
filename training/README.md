# Zone classifier training (issue #58)

Fine-tune a small MobileNetV3-Small classifier per zone (`guest`, `staff`) on crops from the
label store export (#33). Classes match count buckets: `0`, `1`, `2+`.

Weights and ONNX output stay on disk only. The folder `training/output/` is gitignored.

## Licence

Stack: PyTorch and TorchVision (BSD-style), ONNX (Apache-2.0), ONNX Script (MIT).
No AGPL packages (no Ultralytics).

Pinned versions are in `requirements.txt` (`torch==2.15.0`, `torchvision==0.29.2`, `onnxscript==0.7.2`).

## Prepare data

From the repo root, with a configured label store:

```bash
npm run dataset:export -- --out /path/to/export --classes 0,1,2+
```

Train, val and test splits use **LLM labels** as the teacher. Tomasz does not label frames in
Telegram review by default (`AI_RECEPTION_TELEGRAM_REVIEW=off`).

The only human override is a **False alarm** tap on a guest alert. That sets guest `0` for the
alert frames, keeps them in train and test (not val), and uses sample weight `3` (hard negatives).

`train.py` trains on `llm` rows and `human_explicit` rows with `falseAlarm=yes` only.

Evaluation (`npm run dataset:eval`) compares the local model with held-out **LLM** labels on the
test split and prints a separate score on false-alarm frames for each split. Only the test
split score is held out.

## Install (Python 3.12+)

```bash
cd training
python3.12 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt
```

CPU is the default. For a CUDA machine, install the matching `torch` wheel from PyTorch, then
install the rest of `requirements.txt`.

## Train

```bash
python train.py --export-dir /path/to/export --out-dir training/output
```

Options:

- `--device cuda` when a GPU is present.
- `--epochs 15` (default) for a small run on a few thousand crops.
- `--dry-run` uses random weights, one epoch, no ImageNet download (for quick checks).

On a CPU box, a dry run on a dozen crops finishes in under a minute. A full 15-epoch run on
~2k crops is often 20–40 minutes on CPU (depends on crop count and hardware).

Outputs:

- `guest.onnx`
- `staff.onnx`
- `metadata.json`

### ONNX contract

| Item         | Value                                                                      |
| ------------ | -------------------------------------------------------------------------- |
| Input name   | `input`                                                                    |
| Input layout | `NCHW`, fixed batch 1, shape `1 x 3 x 224 x 224`                           |
| Input dtype  | `float32`                                                                  |
| Input range  | `(pixel / 255 - mean) / std` with ImageNet mean and std                    |
| Mean         | `0.485, 0.456, 0.406`                                                      |
| Std          | `0.229, 0.224, 0.225`                                                      |
| Output name  | `logits`                                                                   |
| Output       | Raw logits length 3. Apply softmax in the runtime for class probabilities. |
| Class order  | `0`, `1`, `2+` (index 0, 1, 2)                                             |

Each ONNX file holds its own weights. There is no sidecar weight file.

The same fields are in `metadata.json` under `classes`, `input`, and `output`, plus per-zone
train/val accuracy and export source dates from `summary.json`.

## Local dry-run test (not CI)

```bash
cd training
pip install -r requirements.txt
python test_train.py
```

This builds a tiny synthetic export (fake JPEGs), runs `train.py --dry-run`, and checks ONNX
and `metadata.json`. CI does not install Python deps or run training.

## Optional YOLO-style export

For later detection experiments (weak boxes only):

```bash
python to_yolo.py --export-dir /path/to/export --out-dir /path/to/yolo
```

When `persons >= 1`, one box covers most of the crop. This path is optional and does not
block classifier training.
