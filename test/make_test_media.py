"""Gera mídia sintética de teste (sem material de cliente).

Uso: <python com PyAV+numpy> -I make_test_media.py <pasta_saida>
- clip_A/B/C.mov: 2160x3840, 23.976 fps, 8 s, H.264 + AAC (tom de 220/330/440 Hz).
  Cada clipe tem cor própria, grade, círculo central e barra de progresso por segundo.
  clip_C tem timecode inicial 01:00:00:00 (testa mídia com TC != 0).
- music.wav: 30 s, estéreo 48 kHz, acorde simples.
"""
import sys, os, math, wave, fractions
import numpy as np
import av

out = sys.argv[1]
os.makedirs(out, exist_ok=True)
W, H, SEC = 2160, 3840, 8
RATE = fractions.Fraction(24000, 1001)

def frame_img(color, i, total):
    img = np.zeros((H, W, 3), dtype=np.uint8)
    img[:] = color
    img[::240, :, :] = 255  # grade horizontal
    img[:, ::240, :] = 255  # grade vertical
    yy, xx = np.ogrid[:H, :W]
    r = np.sqrt((xx - W / 2) ** 2 + (yy - H / 2) ** 2)
    img[(r > 380) & (r < 420)] = (255, 255, 255)
    img[(r < 60)] = (0, 0, 0)
    # barra de progresso (segundos)
    prog = int(W * (i + 1) / total)
    img[H - 200:H - 80, :prog] = (255, 255, 0)
    # marca de segundos (blocos no topo)
    s = int(i / float(RATE))
    for k in range(s + 1):
        img[120:300, 120 + k * 230:300 + k * 230] = (0, 0, 0)
    return img

def make_clip(name, color, freq, timecode=None):
    path = os.path.join(out, name)
    c = av.open(path, "w")
    if timecode:
        c.metadata["timecode"] = timecode
    v = c.add_stream("libx264", rate=RATE)
    v.width, v.height, v.pix_fmt = W, H, "yuv420p"
    v.options = {"preset": "ultrafast", "crf": "23"}
    if timecode:
        v.metadata["timecode"] = timecode
    a = c.add_stream("aac", rate=48000)
    a.layout = "stereo"
    total = int(round(SEC * float(RATE)))
    for i in range(total):
        fr = av.VideoFrame.from_ndarray(frame_img(color, i, total), format="rgb24")
        for p in v.encode(fr):
            c.mux(p)
    for p in v.encode():
        c.mux(p)
    n = 1024
    t = 0
    for k in range(int(SEC * 48000 / n)):
        ts = (np.arange(n) + t) / 48000.0
        s = (0.2 * np.sin(2 * math.pi * freq * ts)).astype(np.float32)
        fr = av.AudioFrame.from_ndarray(np.vstack([s, s]), format="fltp", layout="stereo")
        fr.sample_rate = 48000
        fr.pts = t
        t += n
        for p in a.encode(fr):
            c.mux(p)
    for p in a.encode():
        c.mux(p)
    c.close()
    print("ok", path)

make_clip("clip_A.mov", (180, 40, 40), 220)
make_clip("clip_B.mov", (40, 150, 60), 330)
make_clip("clip_C.mov", (40, 70, 180), 440, timecode="01:00:00:00")

sr, dur = 48000, 30
ts = np.arange(sr * dur) / sr
sig = sum(np.sin(2 * math.pi * f * ts) for f in (261.63, 329.63, 392.0)) / 3 * 0.5
pcm = (np.clip(sig, -1, 1) * 32767).astype("<i2")
st = np.repeat(pcm[:, None], 2, axis=1).tobytes()
with wave.open(os.path.join(out, "music.wav"), "wb") as w:
    w.setnchannels(2); w.setsampwidth(2); w.setframerate(sr); w.writeframes(st)
print("ok music.wav")
