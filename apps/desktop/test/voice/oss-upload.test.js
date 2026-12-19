import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// Exercise the real upload loop without invoking STS or writing to OSS.
const root = fileURLToPath(new URL('../../../../', import.meta.url));
test('voice publisher retries individual parts, preserves ordering and aborts incomplete uploads', {
  skip: spawnSync('python3', ['--version']).status !== 0,
}, () => {
  const result = spawnSync('python3', ['-c', `
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import Mock
from types import SimpleNamespace
import sys
sys.path.insert(0, "scripts")
from voice_multipart import upload_model

with TemporaryDirectory() as temp:
    path = Path(temp) / "model"
    path.write_bytes(b"abcdefg")
    bucket = Mock()
    bucket.init_multipart_upload.return_value.upload_id = "new"
    chunks = {}
    calls = []
    def send(key, uid, number, data):
        assert (key, uid) == ("model", "new")
        calls.append(number)
        if number == 2 and calls.count(2) == 1:
            raise TimeoutError()
        chunks[number] = data
        return SimpleNamespace(etag=str(number))
    bucket.upload_part.side_effect = send
    def run():
        upload_model(bucket, "model", path, lambda n, etag: (n, etag), part_size=3, delay=lambda _: None)
    run()
    assert sorted(calls) == [1, 2, 2, 3]
    assert chunks == {1: b"abc", 2: b"def", 3: b"g"}
    bucket.complete_multipart_upload.assert_called_once_with(
        "model", "new", [(1, "1"), (2, "2"), (3, "3")], headers={"x-oss-forbid-overwrite": "true"})
    bucket.abort_multipart_upload.assert_not_called()
    bucket.reset_mock()
    bucket.upload_part.side_effect = TimeoutError()
    try:
        run()
        raise AssertionError("failed upload was accepted")
    except TimeoutError:
        pass
    assert bucket.upload_part.call_count <= 9
    bucket.abort_multipart_upload.assert_called_once_with("model", "new")
    bucket.complete_multipart_upload.assert_not_called()
`], { cwd: root, encoding: 'utf8', timeout: 15000, env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' } });
  assert.equal(result.status, 0, result.stderr);
});
