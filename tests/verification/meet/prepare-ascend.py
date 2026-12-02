"""Prepare the 39.34-second CC BY-SA 4.0 ASCEND qualification sample in a local directory."""
import hashlib
import io
import json
import re
import sys
import time
import wave
from array import array
from pathlib import Path
from urllib.error import HTTPError
from urllib.parse import urlencode, urlparse
from urllib.request import urlopen

REVISION = "737e9800ae31be9932ba8464c80366559bd28424"
BASE = "https://datasets-server.huggingface.co"
START_MS, END_MS = 6960, 46300


def download(url):
    for attempt in range(4):
        try:
            with urlopen(url, timeout=30) as response:
                return response.read()
        except HTTPError as error:
            if attempt == 3 or (error.code != 429 and error.code < 500):
                raise
            time.sleep(max(2 ** attempt, min(int(error.headers.get("Retry-After", 0)), 60)))


def prepare(directory):
    # The dataset splits this conversation by speaker. Pick every utterance in the original interval.
    passages = []
    mix = [0] * ((END_MS - START_MS) * 16)
    for split, first, length in [("test", 0, 8), ("train", 1587, 13)]:
        query = urlencode(dict(dataset="CAiRE/ASCEND", config="main", split=split, offset=first, length=length))
        rows = json.loads(download(BASE + "/rows?" + query))["rows"]
        assert len(rows) == length
        for item in rows:
            row, index = item["row"], item["row_idx"]
            name = re.fullmatch(r"ses1_spk(17|18)_L(\d+)_([\d.]+)_([\d.]+)", Path(row["path"]).stem)
            assert name and first <= index < first + length
            start = round(float(name[3]) * 1000) - START_MS
            end = start + round(float(name[4]) * 1000)
            assert 0 <= start < end <= END_MS - START_MS
            src = next(link["src"] for link in row["audio"] if link["type"] == "audio/wav")
            expected = f"/cached-assets/CAiRE/ASCEND/--/{REVISION}/--/main/{split}/{index}/audio/audio.wav"
            assert urlparse(src)._replace(query="", fragment="").geturl() == BASE + expected
            with wave.open(io.BytesIO(download(src))) as wav:
                assert (wav.getnchannels(), wav.getsampwidth(), wav.getframerate()) == (1, 2, 16000)
                pcm = array("h", wav.readframes(wav.getnframes()))
                if sys.byteorder == "big":
                    pcm.byteswap()
            for at, value in enumerate(pcm[:(end - start) * 16], start * 16):
                mix[at] += value
            passages.append(dict(line=int(name[2]), startMs=start, endMs=end, speaker=name[1], language=row["language"],
                                 text=row["transcription"], split=split, index=index))
    # The two speaker tracks are independent. The fixed half gain keeps overlapping int16 samples in range.
    pcm = array("h", (round(value / 2) for value in mix))
    if sys.byteorder == "big":
        pcm.byteswap()
    sound = io.BytesIO()
    with wave.open(sound, "wb") as wav:
        wav.setparams((1, 2, 16000, 0, "NONE", ""))
        wav.writeframes(pcm.tobytes())
    references = sorted(passages, key=lambda passage: passage["line"])
    data = json.dumps(references, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode()
    assert hashlib.sha256(data).hexdigest() == "bf8acbc17e3783f733fc9ee2bd267213cb360103b5e593472d9cd3d5a87c0ef7"
    assert hashlib.sha256(sound.getvalue()).hexdigest() == "c5aa9a6b6b79c8763f69f6748dfa2f39f1a6390396d7ce30f96786006d5b1cb0"
    directory.mkdir(parents=True, exist_ok=True)
    (directory / "reference.json").write_bytes(data)
    (directory / "sample.wav").write_bytes(sound.getvalue())


if __name__ == "__main__":
    if len(sys.argv) != 2:
        raise SystemExit("Usage: python prepare-ascend.py LOCAL_DIRECTORY")
    prepare(Path(sys.argv[1]))
