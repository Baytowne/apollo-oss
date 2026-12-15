"""Apollo's dictation final pass: Whisper large-v3-turbo on this Mac (MLX), far more accurate than Apple's live engine.

Resident helper, started by the core on the first take (dictation.ts whisperRunner) and run with `python -I`.
stdin: per request one JSON line {"id": "...", "bytes": N, "language": "en"} followed by N bytes of 16 kHz mono s16le PCM.
stdout: one JSON line per request, {"id": "...", "text": "..."} or {"id": "...", "error": "..."}; {"ready": true} at start.
Audio stays in memory. The model loads on the first request and the helper exits after IDLE_S without one, so the
~1.6 GB it holds is given back to the Mac between dictation sessions.
"""
import json
import os
import select
import sys

IDLE_S = int(os.environ.get("APOLLO_WHISPER_IDLE_S", "600"))
MODEL = os.environ.get("APOLLO_WHISPER_MODEL", "mlx-community/whisper-large-v3-turbo")
# Words Whisper otherwise spells as common English; a short prompt nudges it without forcing them.
PROMPT = "Apollo, Claude, Opus, Sonnet, Grok, DeepSeek, Gemini, subagent, pgrep, Roblox, Gaia, Euclid, Vesuvius."

out = sys.stdout


def emit(obj):
    out.write(json.dumps(obj) + "\n")
    out.flush()


def main():
    import numpy as np
    import mlx_whisper

    stdin = sys.stdin.buffer
    emit({"ready": True})
    while True:
        r, _, _ = select.select([stdin], [], [], IDLE_S)
        if not r:
            return  # idle: exit and free the model
        line = stdin.readline()
        if not line:
            return
        try:
            req = json.loads(line)
            n = int(req["bytes"])
            rid = req.get("id")
        except Exception as e:  # a broken header leaves the stream unreadable: stop, the core starts a new helper
            emit({"error": f"bad request: {e}"})
            return
        if req.get("warm"):
            # Sent when a take starts, so the model loads while the owner is still talking.
            try:
                import mlx.core as mx
                from mlx_whisper.transcribe import ModelHolder
                ModelHolder.get_model(MODEL, mx.float16)
                emit({"id": rid, "text": ""})
            except Exception as e:
                emit({"id": rid, "error": str(e).split("\n")[0][:300]})
            continue
        data = b""
        while len(data) < n:
            chunk = stdin.read(n - len(data))
            if not chunk:
                return
            data += chunk
        try:
            audio = np.frombuffer(data[: len(data) - len(data) % 2], dtype=np.int16).astype(np.float32) / 32768.0
            # Silence makes Whisper invent words ("Thank you."): nothing audible, nothing written.
            if audio.size < 1600 or float(np.abs(audio).max()) < 0.01:
                emit({"id": rid, "text": ""})
                continue
            res = mlx_whisper.transcribe(
                audio,
                path_or_hf_repo=MODEL,
                language=req.get("language") or None,
                initial_prompt=PROMPT,
                condition_on_previous_text=False,
                temperature=(0.0, 0.2, 0.4),
            )
            emit({"id": rid, "text": str(res.get("text", "")).strip()})
        except Exception as e:
            emit({"id": rid, "error": str(e).split("\n")[0][:300]})


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        pass
