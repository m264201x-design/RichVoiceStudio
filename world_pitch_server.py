"""Local-only PyWORLD bridge for RichVoiceStudio's experimental WORLD pitch mode.

Launch on the user's own Windows PC; the GitHub Pages UI sends only short
Azure-synthesized bold chunks to http://127.0.0.1:8765 for pitch processing.
No audio is sent to any third-party server by this bridge.
"""
from __future__ import annotations

import io
import math
import struct
import sys
import wave
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlsplit

try:
    import numpy as np
    import pyworld as pw
except ImportError as exc:
    print("必要なライブラリがありません。次を実行してください:")
    print(r' "%LOCALAPPDATA%\\Programs\\Python\\Python313\\python.exe" -m pip install numpy pyworld-prebuilt==0.3.6.post1')
    raise SystemExit(1) from exc

HOST = "127.0.0.1"
PORT = 8765
MAX_WAV_BYTES = 12 * 1024 * 1024
ALLOWED_ORIGINS = {
    "https://m264201x-design.github.io",
    "http://localhost:8000",
    "http://127.0.0.1:8000",
}


def transform(wav_bytes: bytes, semitones: float) -> tuple[bytes, float]:
    if not (0 <= semitones <= 7) or not math.isfinite(semitones):
        raise ValueError("音高変化は0〜7半音で設定してください。")
    with wave.open(io.BytesIO(wav_bytes), "rb") as audio:
        channels = audio.getnchannels()
        sample_width = audio.getsampwidth()
        rate = audio.getframerate()
        frames = audio.getnframes()
        if channels != 1 or sample_width != 2 or rate < 16000:
            raise ValueError("24kHzなどの16-bit・モノラルPCM WAVが必要です。")
        if frames < round(rate * 0.09):
            raise ValueError("短すぎる強調区間です。少なくとも90ms必要です。")
        samples = np.frombuffer(audio.readframes(frames), dtype="<i2").astype(np.float64) / 32768.0

    f0, t = pw.dio(samples, rate, frame_period=5.0)
    f0 = pw.stonemask(samples, f0, t, rate)
    voiced = np.count_nonzero(f0 > 0.0)
    if voiced < 3:
        raise ValueError("強調区間の有声音を検出できませんでした。")
    sp = pw.cheaptrick(samples, f0, t, rate)
    ap = pw.d4c(samples, f0, t, rate)
    shifted = f0.copy()
    shifted[shifted > 0] *= 2.0 ** (semitones / 12.0)
    result = pw.synthesize(shifted, sp, ap, rate, frame_period=5.0)

    # WORLD may differ by a few samples. Keep the source chunk's exact duration.
    result = np.asarray(result, dtype=np.float64)
    if len(result) < frames:
        result = np.pad(result, (0, frames - len(result)))
    else:
        result = result[:frames]

    # Keep the overall level close to the original, without changing pitch.
    ref_rms = float(np.sqrt(np.mean(samples * samples)))
    out_rms = float(np.sqrt(np.mean(result * result)))
    if ref_rms > 1e-7 and out_rms > 1e-7:
        result *= min(3.0, ref_rms / out_rms)

    # Small crossfade at chunk edges to avoid clicks when concatenating.
    fade = min(round(rate * 0.012), frames // 4)
    if fade > 0:
        mix = np.linspace(0.0, 1.0, fade, endpoint=False, dtype=np.float64)
        result[:fade] = samples[:fade] * (1.0 - mix) + result[:fade] * mix
        result[-fade:] = result[-fade:] * mix[::-1] + samples[-fade:] * (1.0 - mix[::-1])
    peak = float(np.max(np.abs(result)))
    if peak > 0.98:
        result *= 0.98 / peak

    output = io.BytesIO()
    with wave.open(output, "wb") as wav:
        wav.setnchannels(1)
        wav.setsampwidth(2)
        wav.setframerate(rate)
        pcm = np.round(np.clip(result, -1.0, 32767 / 32768) * 32768.0).astype("<i2")
        wav.writeframes(pcm.tobytes())
    # Measure realized F0 in the actual output; do not rely on requested shift alone.
    measured_shift = float("nan")
    try:
        out_f0, out_t = pw.dio(result, rate, frame_period=5.0)
        out_f0 = pw.stonemask(result, out_f0, out_t, rate)
        common = min(len(f0), len(out_f0))
        edge = min(4, common // 8)
        valid = (f0[:common] > 0) & (out_f0[:common] > 0)
        if edge:
            valid[:edge] = False
            valid[-edge:] = False
        if np.count_nonzero(valid) >= 3:
            ratios = out_f0[:common][valid] / f0[:common][valid]
            measured_shift = float(np.median(12.0 * np.log2(ratios)))
    except Exception as exc:
        print("F0 verification unavailable:", repr(exc), file=sys.stderr)
    return output.getvalue(), measured_shift


class Handler(BaseHTTPRequestHandler):
    def end_headers(self):
        origin = self.headers.get("Origin")
        if origin in ALLOWED_ORIGINS:
            self.send_header("Access-Control-Allow-Origin", origin)
            self.send_header("Vary", "Origin")
            self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
            self.send_header("Access-Control-Allow-Headers", "Content-Type")
            self.send_header("Access-Control-Expose-Headers", "X-RichWorld-Effective-Semitones")
            self.send_header("Access-Control-Allow-Private-Network", "true")
        self.send_header("Cache-Control", "no-store")
        super().end_headers()

    def do_OPTIONS(self):
        if self.headers.get("Origin") not in ALLOWED_ORIGINS:
            self.send_error(403, "Origin not allowed")
            return
        self.send_response(204)
        self.end_headers()

    def do_GET(self):
        if urlsplit(self.path).path != "/health":
            self.send_error(404)
            return
        body=b'{"world":true,"algorithm":"PyWORLD","status":"ready"}'
        self.send_response(200)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_POST(self):
        if urlsplit(self.path).path != "/pitch":
            self.send_error(404)
            return
        if self.headers.get("Origin") not in ALLOWED_ORIGINS:
            self.send_error(403, "Origin not allowed")
            return
        try:
            length = int(self.headers.get("Content-Length", "0"))
            if not 44 <= length <= MAX_WAV_BYTES:
                raise ValueError("音声データのサイズが不正です。")
            semitones = float(parse_qs(urlsplit(self.path).query).get("semitones", ["1.2"])[0])
            wav_data = self.rfile.read(length)
            if len(wav_data) != length:
                raise ValueError("WAVを完全に受信できませんでした。")
            output, measured_shift = transform(wav_data, semitones)
        except (ValueError, wave.Error, OSError) as exc:
            body = str(exc).encode("utf-8", "replace")
            self.send_response(422)
            self.send_header("Content-Type", "text/plain; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        except Exception as exc:
            print("WORLD error:", repr(exc), file=sys.stderr)
            body = "WORLD処理に失敗しました。コンソールのエラーをご確認ください。".encode("utf-8")
            self.send_response(500)
            self.send_header("Content-Type", "text/plain; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        self.send_response(200)
        self.send_header("Content-Type", "audio/wav")
        if math.isfinite(measured_shift):
            self.send_header("X-RichWorld-Effective-Semitones", f"{measured_shift:.3f}")
        self.send_header("Content-Length", str(len(output)))
        self.end_headers()
        self.wfile.write(output)


if __name__ == "__main__":
    print("RichVoiceStudio WORLD補助プログラム")
    print("http://127.0.0.1:8765/health")
    print("このウィンドウは音声生成が終わるまで閉じないでください。")
    with ThreadingHTTPServer((HOST, PORT), Handler) as server:
        server.serve_forever()
