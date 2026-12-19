"""Bounded, create-only upload for the verified SenseVoice model."""
from concurrent.futures import ThreadPoolExecutor, as_completed
from time import sleep


def upload_model(bucket, key, path, part_info, *, part_size=4 * 1024 * 1024, delay=sleep):
    size = path.stat().st_size
    count = (size + part_size - 1) // part_size
    upload_id = bucket.init_multipart_upload(key).upload_id

    def send(number):
        offset = (number - 1) * part_size
        with path.open("rb") as src:
            src.seek(offset)
            data = src.read(part_size)
        if len(data) != min(part_size, size - offset):
            raise IOError("Incomplete local model part")
        for attempt in range(3):
            try:
                result = bucket.upload_part(key, upload_id, number, data)
                return part_info(number, result.etag)
            except Exception as exc:
                status = getattr(exc, "status", None)
                if attempt == 2 or (status and 400 <= status < 500 and status not in (408, 429)):
                    raise
                delay(2 ** attempt)

    try:
        parts = [None] * count
        with ThreadPoolExecutor(max_workers=8) as pool:
            jobs = {pool.submit(send, n): n for n in range(1, count + 1)}
            try:
                for done, job in enumerate(as_completed(jobs), 1):
                    parts[jobs[job] - 1] = job.result()
                    print(f"Uploaded {done}/{count} parts", flush=True)
            finally:
                for job in jobs:
                    job.cancel()
        bucket.complete_multipart_upload(
            key, upload_id, parts, headers={"x-oss-forbid-overwrite": "true"})
    except BaseException:
        bucket.abort_multipart_upload(key, upload_id)
        raise
