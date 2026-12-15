// Standalone entry outside app.asar. Never log audio or recognition output.
const { join } = require('node:path');
const { OfflineRecognizer, Vad } = require('sherpa-onnx-node');
const model = (name) => join(process.argv[2], name);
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
    sampleRate: 16000,
    numThreads: 1,
    provider: 'cpu',
  },
  32,
);
let recognizer;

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
  // VAD gates the whole recording, so natural pauses never cut off words.
  recognizer ??= new OfflineRecognizer({
    featConfig: { sampleRate: 16000, featureDim: 80 },
    modelConfig: {
      senseVoice: { model: model('model.int8.onnx'), language: 'auto', useInverseTextNormalization: 1 },
      tokens: model('tokens.txt'),
      provider: 'cpu',
      numThreads: 2,
    },
  });
  const stream = recognizer.createStream();
  stream.acceptWaveform({ sampleRate: 16000, samples });
  recognizer.decode(stream);
  return recognizer.getResult(stream).text.trim();
}

process.on('message', (pcm) => process.send({ text: transcribe(pcm) }));
process.on('disconnect', () => process.exit(0));
