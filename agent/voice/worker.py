#!/usr/bin/env python3
"""Turns the owner's evening voice note into text and a draft of tomorrow, on this Mac.

Checks Tally for a waiting recording, transcribes it with local Whisper, asks a local
Ollama model to pull out tomorrow's blocks if one is installed, and sends the result
back. Nothing but the plain text goes back: the audio stays between the page's private
hand-off and this Mac, and Tally deletes it as soon as this reports in. Standard
library only, so launchd can run it with the system Python.
"""
import json
import os
import subprocess
import tempfile
import time
import urllib.error
import urllib.request

BASE = os.environ.get("TALLY_BASE_URL", "https://tally-focus.vercel.app")
TOKEN_FILE = os.environ.get(
    "TALLY_TOKEN_FILE", os.path.expanduser("~/.config/work-live/app-token")
)
WHISPER = os.environ.get("TALLY_WHISPER", os.path.expanduser("~/.local/bin/whisper"))
WHISPER_MODEL = os.environ.get("TALLY_WHISPER_MODEL", "base")
OLLAMA = os.environ.get("TALLY_OLLAMA", "http://127.0.0.1:11434")
POLL_SECONDS = int(os.environ.get("TALLY_VOICE_POLL_SECONDS", "20"))
PLANNER_TIMEOUT_SECONDS = 300
# Whisper hears these better when told they're coming: it wrote "cordal" and "Fugitsu".
OWNER_WORDS = "Cortal, Tally, jiu-jitsu, LinkedIn, outreach, follow-ups, merged PRs."


def call(method, path, body=None):
    with open(TOKEN_FILE, encoding="utf-8") as handle:
        token = handle.read().strip()
    data = None if body is None else json.dumps(body).encode()
    request = urllib.request.Request(
        f"{BASE}/api/plan/voice{path}", data=data, method=method
    )
    request.add_header("Authorization", f"Bearer {token}")
    request.add_header("Content-Type", "application/json")
    with urllib.request.urlopen(request, timeout=60) as response:
        return response.read()


def transcribe(wav_path, folder):
    subprocess.run(
        [
            WHISPER,
            wav_path,
            "--model",
            WHISPER_MODEL,
            "--language",
            "en",
            "--initial_prompt",
            OWNER_WORDS,
            "--output_format",
            "txt",
            "--output_dir",
            folder,
            "--fp16",
            "False",
            "--verbose",
            "False",
        ],
        check=True,
        capture_output=True,
        timeout=600,
    )
    with open(os.path.splitext(wav_path)[0] + ".txt", encoding="utf-8") as handle:
        return " ".join(handle.read().split())


def planner_model():
    """The installed model to plan with: the one named in TALLY_PLAN_MODEL, or the only one there is."""
    named = os.environ.get("TALLY_PLAN_MODEL")
    try:
        with urllib.request.urlopen(f"{OLLAMA}/api/tags", timeout=5) as response:
            models = [model["name"] for model in json.load(response).get("models", [])]
    except (urllib.error.URLError, OSError, ValueError):
        return None
    if named:
        return named if named in models else None
    return models[0] if models else None


def plan(prompt, transcript):
    """Tomorrow's draft as the model's raw JSON text, or None if there's no working model."""
    model = planner_model()
    if not model:
        return None
    body = json.dumps(
        {
            "model": model,
            "stream": False,
            "format": "json",
            "options": {"temperature": 0},
            "messages": [
                {"role": "user", "content": f"{prompt}\n\nTranscript:\n{transcript}"}
            ],
        }
    ).encode()
    request = urllib.request.Request(
        f"{OLLAMA}/api/chat", data=body, headers={"Content-Type": "application/json"}
    )
    try:
        with urllib.request.urlopen(
            request, timeout=PLANNER_TIMEOUT_SECONDS
        ) as response:
            return json.load(response)["message"]["content"]
    except (urllib.error.URLError, OSError, ValueError, KeyError) as error:
        print(f"planner failed: {error}", flush=True)
        return None


def handle(job):
    day = job["day"]
    with tempfile.TemporaryDirectory() as folder:
        wav_path = os.path.join(folder, "note.wav")
        with open(wav_path, "wb") as handle_out:
            handle_out.write(call("GET", f"?audio={day}"))
        try:
            transcript = transcribe(wav_path, folder)
        except (subprocess.SubprocessError, OSError) as error:
            print(f"transcription failed: {error}", flush=True)
            call("PUT", "", {"day": day, "failed": True})
            return
    if not transcript:
        call("PUT", "", {"day": day, "failed": True})
        return
    call(
        "PUT",
        "",
        {
            "day": day,
            "transcript": transcript,
            "reply": plan(job["prompt"], transcript),
        },
    )


def main():
    while True:
        # A network or server failure just means trying again: the recording stays waiting.
        try:
            job = json.loads(call("GET", "")).get("job")
            if job:
                handle(job)
        except (urllib.error.URLError, OSError, ValueError) as error:
            print(f"will retry: {error}", flush=True)
        time.sleep(POLL_SECONDS)


if __name__ == "__main__":
    main()
