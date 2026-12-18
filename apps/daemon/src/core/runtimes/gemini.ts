import type { RuntimeAgentDef } from '@molio/contracts';

export const geminiAgentDef: RuntimeAgentDef = {
  id: 'gemini',
  name: 'Gemini CLI',
  bin: 'gemini',
  versionArgs: ['--version'],

  permissionModes: ['full'],

  fallbackModels: [
    { id: 'default', label: 'Default' },
    { id: 'gemini-2.5-pro', label: 'Gemini 2.5 Pro' },
    { id: 'gemini-2.5-flash', label: 'Gemini 2.5 Flash' },
  ],

  buildArgs: (_prompt, options = {}) => {
    const args: string[] = [
      '-p', '.', // headless (non-interactive) mode; actual prompt arrives via stdin
      '--output-format', 'stream-json', // JSONL events on stdout
    ];
    if (options.model && options.model !== 'default') {
      args.push('--model', options.model);
    }
    return args;
  },

  promptViaStdin: true,
  streamFormat: 'json-event-stream',
  eventParser: 'gemini',

  installUrl: 'https://github.com/google-gemini/gemini-cli',
};
