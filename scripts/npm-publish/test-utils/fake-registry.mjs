// 测试用假 npm registry：真实 HTTP 服务，用来模拟「上传被接受后，要过一段时间才可见」。
// 只给测试用，不参与发布。
import { createServer } from 'node:http';

export const PKG = 'dsh-plugin-molio';

// 对照 npmjs 上 dsh-plugin-molio@0.2.6 的版本文档，只保留发布脚本会读的字段。
export function versionDoc(base, version) {
  return {
    _id: `${PKG}@${version}`,
    name: PKG,
    version,
    dist: {
      tarball: `${base}/${PKG}/-/${PKG}-${version}.tgz`,
      shasum: '67be781808d9e77d25ff032a396ff22ab025578f',
      integrity: 'sha512-7WkBAw88DJUxRcPClSIrPYEhDdZviaUknF+FrSYQDBu5KAA84fBoyQ5jBSS7qAEthnGR5iKyckRH8alp1YVm5A==',
    },
  };
}

export async function startFakeRegistry() {
  const state = {
    version: '0.2.6',
    servedVersion: null,
    requests: [],
    isVersionVisible: () => false,
    isTarballAvailable: () => true,
    syncStatus: 201,
    onSync: null,
    scanMs: 0,
  };
  let base = '';
  const server = createServer((req, res) => {
    req.resume();
    const url = new URL(req.url, 'http://localhost');
    state.requests.push({ method: req.method, path: url.pathname, search: url.search });
    const sendJson = (code, body) => {
      res.writeHead(code, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    // 永不应答的地址：用来检验「对方不回话时，脚本自己会放弃这次请求」。
    if (req.method === 'GET' && url.pathname.startsWith('/_hang/')) return;
    // 控制端点：假装 npm 完成扫描——scanMs 毫秒之后该版本才可见。
    if (req.method === 'POST' && url.pathname === '/_ctl/publish') {
      const visibleAt = Date.now() + state.scanMs;
      state.isVersionVisible = () => Date.now() >= visibleAt;
      res.writeHead(204);
      return res.end();
    }
    if (req.method === 'GET' && url.pathname === `/${PKG}/${state.version}`) {
      if (!state.isVersionVisible()) return sendJson(404, { error: 'not found' });
      // servedVersion：故意在这个地址上返回别的版本的文档
      return sendJson(200, versionDoc(base, state.servedVersion ?? state.version));
    }
    if (req.method === 'HEAD' && url.pathname === `/${PKG}/-/${PKG}-${state.version}.tgz`) {
      res.writeHead(state.isTarballAvailable() ? 200 : 404);
      return res.end();
    }
    if (req.method === 'PUT' && url.pathname === `/${PKG}/sync`) {
      state.onSync?.();
      if (state.syncStatus >= 400) return sendJson(state.syncStatus, { error: 'internal' });
      return sendJson(201, { ok: true, logId: 'log-1' });
    }
    return sendJson(404, { error: 'not found' });
  });
  server.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
  return {
    url: base,
    state,
    close: () => new Promise((resolve) => {
      server.closeAllConnections();
      server.close(resolve);
    }),
  };
}
