/** Resolve with at most 30 seconds of mono PCM. Abort also covers late permission grants. */
export async function captureVoice(
  signal: AbortSignal,
  onStart: (finish: () => void) => void,
  onLevel: (level: number) => void,
): Promise<ArrayBuffer> {
  const stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
  let context: AudioContext | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const release = () => {
    clearTimeout(timer);
    for (const track of stream.getTracks()) track.stop();
    void context?.close().catch(() => {});
    context = undefined;
  };
  try {
    signal.throwIfAborted();
    signal.addEventListener('abort', release, { once: true });
    context = new AudioContext({ sampleRate: 16000 });
    if (context.sampleRate !== 16000) throw new Error('UNSUPPORTED');
    await context.audioWorklet.addModule('/voice-capture.js');
    await context.resume();
    signal.throwIfAborted();
    const source = context.createMediaStreamSource(stream);
    const worklet = new AudioWorkletNode(context, 'molio-voice', {
      channelCount: 1,
      channelCountMode: 'explicit',
      numberOfOutputs: 0,
    });
    return await new Promise<ArrayBuffer>((resolve, reject) => {
      const failed = () => reject(new Error('DEVICE'));
      signal.addEventListener('abort', failed, { once: true });
      worklet.onprocessorerror = failed;
      const track = stream.getAudioTracks()[0];
      if (!track || track.readyState === 'ended') return failed();
      track.onended = failed;
      worklet.port.onmessage = ({ data }) => {
        if (data instanceof ArrayBuffer) resolve(data);
        else onLevel(data);
      };
      source.connect(worklet);
      const finish = () => {
        clearTimeout(timer);
        worklet.port.postMessage('finish');
        timer = setTimeout(failed, 1500);
      };
      timer = setTimeout(finish, 30000);
      onStart(finish);
    });
  } finally {
    signal.removeEventListener('abort', release);
    release();
  }
}
