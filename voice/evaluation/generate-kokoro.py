from pathlib import Path
from time import perf_counter
import json
import os
import soundfile as sf
from kokoro_onnx import Kokoro

ROOT = Path(os.environ.get('TTS_WORK_DIR', Path(__file__).resolve().parents[1] / '.personal-test' / 'tts'))
CLIPS = {
    'lookup': 'What dose of Example Med did I report earlier?',
    'correct': 'Correction. It is twenty milligrams now. Please remember that.',
    'confirm': 'Yes, I confirm the new dose is twenty milligrams. Please save the correction.',
    'recall': 'What is the corrected dose of Example Med?',
    'unknown': 'What is my current dose of Unrecorded Zorbital?',
    'ambiguous': 'What is my current medication dose?',
    'stairs': 'Does my knee hurt when going upstairs?',
    'preference': 'When do I want someone to ring me?',
    'multi-correct': 'Please correct my two medication records. Example Med is now fifteen milligrams. Example Cedar is now thirty milligrams. Please save both corrections.',
    'multi-recall': 'What are my corrected doses of Example Med and Example Cedar?',
}
output = ROOT / 'kokoro-clips'
output.mkdir(exist_ok=True)
model = Kokoro(str(ROOT / 'models/kokoro-v1.0.int8.onnx'), str(ROOT / 'models/voices-v1.0.bin'))
measurements = []
for name, text in CLIPS.items():
    if os.environ.get("TTS_ONLY") and name not in os.environ["TTS_ONLY"].split(","):
        continue
    started = perf_counter()
    samples, rate = model.create(text, voice='af_heart', speed=0.95, lang='en-us')
    latency = perf_counter() - started
    sf.write(output / f'{name}.wav', samples, rate, subtype='PCM_16')
    audio_seconds = len(samples) / rate
    measurements.append({'clip': name, 'sample_rate': rate, 'audio_seconds': round(audio_seconds, 3), 'synthesis_seconds': round(latency, 3), 'real_time_factor': round(latency/audio_seconds, 3)})
print(json.dumps(measurements, indent=2))
(output / ('measurements-selected.json' if os.environ.get('TTS_ONLY') else 'measurements.json')).write_text(json.dumps(measurements, indent=2) + '\n')
