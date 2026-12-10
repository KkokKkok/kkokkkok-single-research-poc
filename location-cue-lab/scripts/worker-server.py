"""Keeps one model process running and answers requests over HTTP, so the model is loaded once.

    python worker-server.py ocr        [--host 0.0.0.0] [--port 8000]
    python worker-server.py grounding  [--host 0.0.0.0] [--port 8000]
    python worker-server.py features   [--host 0.0.0.0] [--port 8000]

    GET  /health  {"kind": ..., "ready": true}
    POST /run     JSON body, JSON answer in the same shape the one-shot script prints:
        ocr        {"image": base64 JPEG, "settings": {"KKOK_OCR_LANGS": "korean", ...}?}
        grounding  {"image": base64 JPEG, "queries": [{"cueId", "query"}], "threshold"?, "textThreshold"?}
                or {"image": base64 JPEG, "boxes": [{"id", "bbox"}], "maskSide"?}   (Segment Anything, segment.py)
        features   {"image": base64 JPEG}   (keypoints for comparing photos, features.py)

The worker keeps nothing between requests and never calls another worker: the caller decides the order.
Standard library only, so the image needs nothing beyond the model's own requirements.
"""
import argparse, base64, importlib, json, os, sys, threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

LIMIT = 16 * 1024 * 1024
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

def runner(kind):
    if kind == "ocr":
        module = importlib.import_module("ocr")
        def run(payload):
            settings = payload.get("settings") or {}
            if not isinstance(settings, dict) or any(not str(name).startswith("KKOK_OCR_") for name in settings):
                raise ValueError("Invalid settings")
            return module.extract(base64.b64decode(payload["image"], validate=True), settings)
        return run
    if kind == "features":
        module = importlib.import_module("features")
        return lambda payload: module.extract(base64.b64decode(payload["image"], validate=True))
    # The grounding worker answers two kinds of request, told apart by their fields: detector queries
    # (detect.py) and boxes to cut out (segment.py). Each model is loaded on its first request.
    detect = importlib.import_module("detect").detect
    def run(payload):
        if "boxes" in payload: return importlib.import_module("segment").segment(payload)
        return detect(payload)
    return run

def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("kind", choices=["ocr", "grounding", "features"])
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8000)
    # Set by a parent that starts the worker itself (lib/tool-workers.mjs): the worker ends when that
    # process ends, however it ends. (Waiting on standard input instead made the first request hang on
    # Windows, 2026-12-03: a blocked read of the pipe holds up whatever else touches that handle.)
    parser.add_argument("--parent-pid", type=int, default=0)
    args = parser.parse_args()
    if args.parent_pid:
        def watch():
            try:
                if os.name == "nt":
                    import ctypes
                    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
                    kernel.OpenProcess.restype = ctypes.c_void_p
                    handle = kernel.OpenProcess(0x00100000, False, args.parent_pid)   # SYNCHRONIZE
                    if handle: kernel.WaitForSingleObject(ctypes.c_void_p(handle), 0xFFFFFFFF)
                else:
                    import time
                    while os.getppid() == args.parent_pid: time.sleep(1)
            finally: os._exit(0)
        threading.Thread(target=watch, daemon=True).start()
    run = runner(args.kind)
    # One inference at a time: the models are not safe to call from two threads and would share the CPU anyway.
    busy = threading.Lock()

    class Handler(BaseHTTPRequestHandler):
        def answer(self, status, body):
            data = json.dumps(body, ensure_ascii=True, allow_nan=False).encode("ascii")
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)
        def do_GET(self):
            if self.path == "/health": self.answer(200, {"kind": args.kind, "ready": True})
            else: self.answer(404, {"error": "NOT_FOUND"})
        def do_POST(self):
            if self.path != "/run": return self.answer(404, {"error": "NOT_FOUND"})
            try:
                length = int(self.headers.get("Content-Length") or 0)
                if not 0 < length <= LIMIT: return self.answer(413, {"error": "REQUEST_TOO_LARGE"})
                payload = json.loads(self.rfile.read(length))
                with busy: result = run(payload)
            except Exception:
                # Photos and their text stay out of the log: the kind of failure is enough.
                sys.stderr.write(f"{args.kind} request failed.\n")
                return self.answer(500, {"error": f"{args.kind.upper()}_FAILED"})
            self.answer(200, result)
        def log_message(self, *_): pass

    server = ThreadingHTTPServer((args.host, args.port), Handler)
    sys.stderr.write(f"{args.kind} worker: http://{args.host}:{args.port}\n")
    server.serve_forever()

if __name__ == "__main__":
    main()
