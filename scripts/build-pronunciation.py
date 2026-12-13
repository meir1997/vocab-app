"""Build optional word packs on Linux with libflite1 (CMU US SLT), libmp3lame0 and numpy."""
import base64
import ctypes as c
import json
from multiprocessing import Pool
from pathlib import Path
import tempfile
import wave

import numpy as np

ROOT = Path(__file__).resolve().parents[1]
DEST = ROOT / 'audio' / 'v1'
flite = c.CDLL('libflite_cmu_us_slt.so.1')
flite.flite_init()
flite.register_cmu_us_slt.restype = c.c_void_p
voice = c.c_void_p(flite.register_cmu_us_slt(None))
flite.flite_text_to_speech.restype = c.c_float
lame = c.CDLL('libmp3lame.so.0')
lame.lame_init.restype = c.c_void_p


def pronounce(word, filename):
    duration = flite.flite_text_to_speech(word.encode(), voice, str(filename).encode())
    if duration <= 0:
        raise ValueError(word)
    with wave.open(str(filename)) as wav:
        assert (wav.getframerate(), wav.getnchannels(), wav.getsampwidth()) == (16000, 1, 2)
        samples = np.frombuffer(wav.readframes(wav.getnframes()), dtype='<i2').astype(float)
    # Keep soft consonants and a little silence around each isolated word.
    audible = np.flatnonzero(abs(samples) > 120)
    if not audible.size:
        raise ValueError(word)
    samples = samples[max(0, audible[0]-1120):audible[-1]+1440]
    pcm = (samples * (28500 / abs(samples).max())).astype('<i2')
    enc = c.c_void_p(lame.lame_init())
    try:
        for name, value in [('num_channels', 1), ('in_samplerate', 16000),
                            ('out_samplerate', 16000), ('brate', 24)]:
            if getattr(lame, 'lame_set_' + name)(enc, value) < 0:
                raise RuntimeError(name)
        if lame.lame_init_params(enc) < 0:
            raise RuntimeError('init')
        out = c.create_string_buffer(2*len(pcm)+8192)
        ptr = c.c_void_p(pcm.ctypes.data)
        size = lame.lame_encode_buffer(enc, ptr, ptr, len(pcm), out, len(out))
        if size < 0:
            raise RuntimeError('encode')
        tail = lame.lame_encode_flush(enc, c.byref(out, size), len(out)-size)
        if tail < 0:
            raise RuntimeError('flush')
        return base64.b64encode(out.raw[:size+tail]).decode()
    finally:
        lame.lame_close(enc)


def build_pack(pair):
    number, words = pair
    with tempfile.TemporaryDirectory() as tmp:
        pack = {word: pronounce(word, Path(tmp) / 'word.wav') for word in words}
    (DEST / f'{number}.json').write_text(json.dumps(pack, separators=(',', ':')) + '\n')
    return number


if __name__ == '__main__':
    DEST.mkdir(parents=True, exist_ok=True)
    packs = {}
    for name in ('book-vocab.json', 'vocab.json'):
        for entry in json.loads((ROOT / name).read_text()):
            packs.setdefault((entry['r'] - 1) // 200, []).append(entry['w'])
    with Pool(6) as pool:
        for number in pool.imap_unordered(build_pack, packs.items()):
            print(number, flush=True)
