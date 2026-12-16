// Standalone entry outside app.asar. Never log audio or recognition output.
const { join } = require('node:path');
const { OfflineRecognizer, Vad } = require('sherpa-onnx-node');
const model = (name) => join(process.argv[2], name);
const rate = 16000;
const vad = new Vad(
  {
    sileroVad: {
      model: model('silero_vad.onnx'),
      threshold: 0.5,
      windowSize: 512,
      minSpeechDuration: 0.2,
      minSilenceDuration: 0.3,
      maxSpeechDuration: 30,
    },
    sampleRate: rate,
    numThreads: 1,
    provider: 'cpu',
  },
  32,
);
let recognizer;

function decode(samples) {
  recognizer ??= new OfflineRecognizer({
    featConfig: { sampleRate: rate, featureDim: 80 },
    modelConfig: {
      senseVoice: { model: model('model.int8.onnx'), language: 'auto', useInverseTextNormalization: 1 },
      tokens: model('tokens.txt'),
      provider: 'cpu',
      numThreads: 2,
    },
  });
  const stream = recognizer.createStream();
  stream.acceptWaveform({ sampleRate: rate, samples });
  recognizer.decode(stream);
  return recognizer.getResult(stream);
}

function joinText(parts) {
  // Keep deliberate repeats. Adjacent Latin words need a separator, Chinese doesn't.
  return parts.reduce((left, right) =>
    left && /[a-z0-9.!?]$/i.test(left) && /^[a-z0-9]/i.test(right)
      ? left + ' ' + right : left + right, '');
}

// A much quieter opening sentence can be missed by both Silero and SenseVoice.
// Look for activity followed by a pause before the first strong onset. Keep
// 400ms of lead-in with the latter so its initial consonant stays intact.
function openingCut(samples, firstSpeech) {
  const end = firstSpeech - 0.4 * rate;
  if (end < rate) return 0;

  // Require at least five 80ms windows above the local background and a
  // quiet boundary. Don't decode a long stretch of steady room noise alone.
  const power = [];
  const frame = 0.08 * rate;
  for (let i = 0; i + frame <= end + frame; i += frame) {
    let sum = 0;
    for (let j = i; j < i + frame; j++) sum += samples[j] ** 2;
    power.push(sum / frame);
  }
  const boundary = Math.max(...power.slice(-3));
  power.sort((a, b) => a - b);
  const floor = power[Math.floor(power.length * 0.15)];
  const threshold = Math.max(0.001 ** 2, floor * 1.44);
  return power.at(-5) >= threshold && boundary < threshold ? end : 0;
}

function decodeFirst(samples, firstSpeech) {
  const cut = openingCut(samples, firstSpeech);
  if (cut) {
    const head = decode(samples.subarray(0, cut));
    // Speculative split only. Reject noise, isolated filler and inconsistent
    // language guesses. Never prepend a retry to an overlapping transcript.
    if (head.event === '<|Speech|>' && head.timestamps?.length >= 4 && head.text.trim()) {
      const rest = decode(samples.subarray(cut));
      if (rest.lang === head.lang && rest.text.trim()) {
        return joinText([head.text.trim(), rest.text.trim()]);
      }
    }
  }
  return decode(samples).text.trim();
}

function transcribe(pcm) {
  if (pcm.length < 6400) return '';
  const samples = new Float32Array(pcm.length / 2);
  for (let i = 0; i < samples.length; i++) samples[i] = pcm.readInt16LE(2 * i) / 32768;
  vad.reset();
  for (let i = 0; i < samples.length; i += 512) {
    vad.acceptWaveform(samples.subarray(i, i + 512));
  }
  vad.flush();
  if (vad.isEmpty()) return '';

  // Use VAD for boundaries, not cropping. Partition the original PCM once,
  // preserving soft onsets, the final syllable and every sample between them.
  const cuts = [];
  let firstSpeech, previousEnd;
  while (!vad.isEmpty()) {
    // Electron requires V8-owned memory for typed arrays returned by native addons.
    const { start, samples: segment } = vad.front(false);
    firstSpeech ??= start;
    if (previousEnd !== undefined && start - previousEnd >= 0.4 * rate) {
      cuts.push(Math.floor((previousEnd + start) / 2));
    }
    previousEnd = start + segment.length;
    vad.pop();
  }

  const parts = [];
  let start = 0;
  for (const end of [...cuts, samples.length]) {
    const chunk = samples.subarray(start, end);
    const text = start === 0 ? decodeFirst(chunk, firstSpeech) : decode(chunk).text.trim();
    // Never return only the successful chunks if a separate decode failed.
    if (!text) return cuts.length ? decode(samples).text.trim() : '';
    parts.push(text);
    start = end;
  }
  return joinText(parts);
}

process.on('message', (pcm) => process.send({ text: transcribe(pcm) }));
process.on('disconnect', () => process.exit(0));
