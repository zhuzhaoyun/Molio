/**
 * 写入类命令（kb write / kb append）的文本内容读取辅助：
 * 支持 --content <文本>、--file <本地路径>、以及管道 stdin 三种来源。
 */
import { readFileSync } from 'node:fs';
import { CliError } from '../errors.js';
import { EXIT_FILE_NOT_FOUND, EXIT_USAGE } from '../exit-codes.js';

async function readStreamUtf8(stream: NodeJS.ReadableStream): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf-8') : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString('utf-8');
}

export async function resolveTextInput(opts: {
  content?: string;
  file?: string;
  stdin?: NodeJS.ReadableStream;
}): Promise<string> {
  if (opts.content !== undefined && opts.file !== undefined) {
    throw new CliError(EXIT_USAGE, '--content 与 --file 不能同时使用');
  }
  if (opts.content !== undefined) {
    return opts.content;
  }
  if (opts.file !== undefined) {
    try {
      return readFileSync(opts.file, 'utf-8');
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT') {
        throw new CliError(EXIT_FILE_NOT_FOUND, `本地文件不存在: ${opts.file}`);
      }
      throw new CliError(
        EXIT_USAGE,
        `无法读取本地文件 ${opts.file}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  if (opts.stdin) {
    return readStreamUtf8(opts.stdin);
  }
  if (!process.stdin.isTTY) {
    return readStreamUtf8(process.stdin);
  }
  throw new CliError(
    EXIT_USAGE,
    '缺少写入内容：请通过 --content <文本>、--file <本地路径> 或管道 stdin 提供内容',
  );
}
