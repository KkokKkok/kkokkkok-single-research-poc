"""Keypoints of one photo, for comparing photos with each other later (the cumulative analysis asks
whether two photos taken within 50 m show the same spot; the comparison itself is not done here).

ALIKED (Zhao et al. 2023, model aliked-n16) as kornia implements it, default settings, at most 2048
keypoints, on the photo shrunk to a long side of 1024: the settings the same-spot threshold was
measured with (kkokkkok-multi-research-poc, scripts/street-match.py --matcher aliked). No language
model, and nothing is read from the photo: the answer is positions and descriptor numbers only.

    python features.py < photo.jpg      prints the answer as JSON
    extract(bytes) -> {"version", "model", "width", "height", "count", "dim", "keypoints", "descriptors"}
        keypoints   base64 of count x 2 float32 (x, y in pixels of the shrunk photo, little-endian)
        descriptors base64 of count x dim float32

The weights (aliked-n16.pth, 2.7 MB, BSD-3) are read from the torch cache. They are not fetched from
here: a missing file is an error unless KKOK_FEATURES_DOWNLOAD=1 allows the download.
"""
import base64, json, os, sys

VERSION = "aliked-n16-k2048-s1024-v1"
MODEL, KEYPOINTS, LONG_SIDE = "aliked-n16", 2048, 1024
_extractor = None

def extractor():
    global _extractor
    if _extractor is None:
        import torch
        import kornia.feature as KF
        weights = os.path.join(torch.hub.get_dir(), "checkpoints", f"{MODEL}.pth")
        if not os.path.exists(weights) and os.environ.get("KKOK_FEATURES_DOWNLOAD") != "1":
            raise FileNotFoundError("ALIKED weights are not in the torch cache; set KKOK_FEATURES_DOWNLOAD=1 to fetch them")
        _extractor = KF.ALIKED.from_pretrained(MODEL, max_num_keypoints=KEYPOINTS).eval()
    return _extractor

def extract(content):
    import cv2, numpy as np, torch
    image = cv2.imdecode(np.frombuffer(content, np.uint8), cv2.IMREAD_COLOR)
    if image is None:
        raise ValueError("Not an image")
    h, w = image.shape[:2]
    scale = LONG_SIDE / max(h, w)
    if scale < 1:
        image = cv2.resize(image, (round(w * scale), round(h * scale)), interpolation=cv2.INTER_AREA)
    h, w = image.shape[:2]
    tensor = torch.from_numpy(cv2.cvtColor(image, cv2.COLOR_BGR2RGB)).permute(2, 0, 1).float()[None] / 255
    with torch.inference_mode():
        found = extractor()(tensor)[0]
    keypoints = found.keypoints.numpy().astype("<f4")
    descriptors = found.descriptors.numpy().astype("<f4")
    encode = lambda array: base64.b64encode(array.tobytes()).decode("ascii")
    return {"version": VERSION, "model": MODEL, "width": w, "height": h, "count": int(keypoints.shape[0]),
            "dim": int(descriptors.shape[1]) if descriptors.ndim == 2 else 0,
            "keypoints": encode(keypoints), "descriptors": encode(descriptors)}

if __name__ == "__main__":
    try:
        content = sys.stdin.buffer.read(10 * 1024 * 1024 + 1)
        if len(content) > 10 * 1024 * 1024:
            raise ValueError("Too large")
        sys.stdout.write(json.dumps(extract(content), ensure_ascii=True, allow_nan=False))
    except Exception as error:
        sys.stderr.write("Feature extraction failed; check local runtime and model installation.\n")
        sys.stderr.write("KKOK_ERROR " + " ".join(f"{type(error).__name__}: {error}".split())[:300] + "\n")
        sys.exit(1)
