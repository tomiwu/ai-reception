# Local person detector (ONNX)

The optional CPU person pre-filter uses a small COCO detector in ONNX format. The model file must not live in this git repo and must not be in the Docker image build context.

## Recommended model

- Name: YOLOX-S (person class from COCO)
- Licence: Apache-2.0
- Runtime: `onnxruntime-node` 1.31.1 (MIT), CPU only (configurable thread count)
- Input and output: the official YOLOX ONNX export. Input `1×3×640×640` by default, BGR, values 0-255, grey padding at the right and bottom. Output `1×8400×85`, not decoded in the model. The service decodes the grid in `src/core/yolox.ts`. Another output shape gives a detector error, and the service then calls the LLM as before.

Download on the deploy host:

```bash
mkdir -p /opt/models
curl -L -o /opt/models/yolox-s.onnx \
  "https://github.com/Megvii-BaseDetection/YOLOX/releases/download/0.1.1rc0/yolox_s.onnx"
sha256sum /opt/models/yolox-s.onnx
```

SHA-256 for `yolox_s.onnx` from YOLOX release 0.1.1rc0:

```
c5c2d13e59ae883e6af3b45daea64af4833a4951c92d116ec270d9ddbe998063
```

Re-check after download:

```bash
sha256sum /opt/models/yolox-s.onnx
```

Set in the environment:

```
AI_RECEPTION_PERSON_FILTER=on
AI_RECEPTION_PERSON_MODEL_PATH=/opt/models/yolox-s.onnx
AI_RECEPTION_PERSON_INPUT_SIZE=640
AI_RECEPTION_PERSON_ONNX_THREADS=2
AI_RECEPTION_STAFF_MIN_CONFIDENCE=0.2
AI_RECEPTION_PERSON_MIN_CONFIDENCE=0.5
```

## YOLOX-Nano (optional)

YOLOX-Nano at input size 416 is still supported when you set `AI_RECEPTION_PERSON_INPUT_SIZE=416` and point `AI_RECEPTION_PERSON_MODEL_PATH` at `yolox_nano.onnx` from the same YOLOX release. SHA-256 for `yolox_nano.onnx`:

```
c789161ed43c8269fcd4e67c67eeeb4e80c622da2eb296a20bc6007bd18a0b7d
```

## Performance

On a typical hotel mini-PC CPU, expect about 90–200 ms inference per full frame at 640×640 input with two threads (measure on your host). The service logs `inference_ms` on every frame as `person_detector_frame`. On alert candidates only, it may run a second pass on the staff-zone crop.

## Notes

- Do not commit `.onnx` weights to this repository.
- Do not bake the file into the image; mount or copy it on the host only.
- AGPL/YOLOv8 or YOLO11 weights are not used (licence mismatch with MIT).

# Face blur (YuNet ONNX)

When `AI_RECEPTION_FACE_BLUR=on` (default), zone crops sent to the LLM are taken from a blurred copy of the frame. Staff Telegram photos and the local label store keep the original image.

## Recommended model

- Name: YuNet (`face_detection_yunet_2023mar` from OpenCV Zoo)
- Licence: MIT
- Runtime: `onnxruntime-node` 1.31.1 (MIT), CPU only
- Input `1×3×640×640`, BGR, values 0-255. The frame keeps its aspect ratio, with black padding at the right and bottom.
- Outputs `cls_8|16|32`, `obj_8|16|32`, `bbox_8|16|32` and `kps_8|16|32` (one row per grid cell). The service decodes them in `src/core/yunet.ts`, as OpenCV `FaceDetectorYN` does, then applies NMS.

Download on the deploy host (example URL — verify before use):

```bash
curl -L -o /opt/models/yunet.onnx \
  "https://github.com/opencv/opencv_zoo/raw/main/models/face_detection_yunet/face_detection_yunet_2023mar.onnx"
```

Set in the environment:

```
AI_RECEPTION_FACE_BLUR=on
AI_RECEPTION_FACE_MODEL_PATH=/opt/models/yunet.onnx
```

## Performance

Target below 300 ms blur step (detector plus sharp) per frame on 2 vCPU. The service logs `durationMs` on each LLM-bound frame.

## Notes

- Do not commit `.onnx` weights to this repository.
- AGPL face models are not used (licence mismatch with MIT).
