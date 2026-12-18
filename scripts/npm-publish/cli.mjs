// 两个命令行入口共用的部分。
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

// 读要发布的包的 package.json。缺 name 或 version 就停：带着 undefined 去上传、去轮询，
// 只会得到更难懂的错误。
export function readManifest(packageDir) {
  const file = join(packageDir, 'package.json');
  const { name, version } = JSON.parse(readFileSync(file, 'utf8')) ?? {};
  if (!name || !version) throw new Error(`${file} 缺少 name 或 version，无法发布`);
  return { name, version };
}

// 只有被当作命令直接执行（node xxx.mjs）时才为真；被 import 时不为真。
export function isEntryPoint(moduleUrl) {
  return Boolean(process.argv[1]) && moduleUrl === pathToFileURL(process.argv[1]).href;
}
