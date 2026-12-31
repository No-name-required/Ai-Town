"""Pixelton runner job bootstrap (Phase 3B).

Reads {"script": "<id>", "args": {...}} from stdin, applies hard resource limits, loads the
registered job module from ./jobs/<id>.py and prints {"ok": true, "result": ...} as JSON.
Only scripts registered in runner/jobs.mjs can be requested; nothing is eval'd, and the
bootstrap never imports anything named by the request other than a fixed, validated job file.
"""
import importlib.util
import json
import os
import resource
import sys

MAX_ADDRESS_SPACE = 256 * 1024 * 1024
MAX_CPU_SECONDS = 18
MAX_FILE_BYTES = 8 * 1024 * 1024
MAX_OPEN_FILES = 64


def apply_limits():
    for name, value in (
        ("RLIMIT_AS", MAX_ADDRESS_SPACE),
        ("RLIMIT_CPU", MAX_CPU_SECONDS),
        ("RLIMIT_FSIZE", MAX_FILE_BYTES),
        ("RLIMIT_NOFILE", MAX_OPEN_FILES),
        ("RLIMIT_NPROC", 0),
    ):
        limit = getattr(resource, name, None)
        if limit is None:
            continue
        try:
            resource.setrlimit(limit, (value, value))
        except (ValueError, OSError):
            pass


def emit(payload):
    sys.stdout.write(json.dumps(payload, separators=(",", ":"), allow_nan=False))
    sys.stdout.flush()


def main():
    apply_limits()
    try:
        request = json.loads(sys.stdin.read())
        script = request.get("script")
        args = request.get("args")
    except Exception:
        emit({"ok": False, "error": "invalid_args", "message": "The job input was not valid JSON."})
        return
    if not isinstance(script, str) or not script.isidentifier():
        emit({"ok": False, "error": "invalid_args", "message": "Unknown script."})
        return
    if not isinstance(args, dict):
        emit({"ok": False, "error": "invalid_args", "message": "Script arguments must be a JSON object."})
        return
    path = os.path.join(os.path.dirname(os.path.abspath(__file__)), "jobs", script + ".py")
    if not os.path.isfile(path):
        emit({"ok": False, "error": "invalid_args", "message": "Unknown script."})
        return
    try:
        spec = importlib.util.spec_from_file_location("runner_job_" + script, path)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        result = module.run(args)
        emit({"ok": True, "result": result})
    except ValueError as exc:
        emit({"ok": False, "error": "invalid_args", "message": str(exc)[:400]})
    except MemoryError:
        emit({"ok": False, "error": "runner_job_error", "message": "The job ran out of memory."})
    except Exception as exc:  # noqa: BLE001 - report a short generic message, never a traceback
        emit({"ok": False, "error": "runner_job_error", "message": type(exc).__name__ + ": " + str(exc)[:300]})


if __name__ == "__main__":
    main()
