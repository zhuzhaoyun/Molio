import { execFileSync } from 'node:child_process';
import { setTimeout } from 'node:timers/promises';

export const repo = 'zhuzhaoyun/Molio';

// The launcher sets a fixed PATH and runs outside the working tree. The VM
// never receives this environment, an Actions token, or an authenticated URL.
export function github(path, data) {
  const args = ['api', '--hostname', 'github.com', 'repos/' + repo + '/' + path];
  if (data) args.push('--method', 'POST', '--input', '-');
  const out = execFileSync('gh', args, {
    encoding: 'utf8', timeout: 20000, maxBuffer: 8 * 1024 * 1024,
    input: data ? JSON.stringify(data) : undefined,
  });
  return data && !out.trim() ? undefined : JSON.parse(out);
}

export async function retryRead(read, tries = 3, wait = setTimeout) {
  for (let i = 1; ; i++) {
    try { return read(); } catch (e) {
      if (i >= tries || e.code === 'ERR_ASSERTION') throw e;
      await wait(3000 * i);
    }
  }
}
