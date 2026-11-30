
#!/usr/bin/env python3
import asyncio, json, os, sys
from pathlib import Path
async def main():
    from shazamio import Shazam
    path = Path(sys.argv[1])
    if os.environ.get('WIZARD_MUSIC_SHAZAM_ONE_TRY') == '1':
        # Identify retries Shazam itself (wizard-music#130): one request here, so a 429 comes back at once and the
        # hub waits as long as Shazam's retryms asks, instead of shazamio's own 20-try loop running into the timeout.
        from aiohttp_retry import ExponentialRetry
        from shazamio.client import HTTPClient
        shazam = Shazam(http_client=HTTPClient(retry_options=ExponentialRetry(attempts=1)))
    else:
        shazam = Shazam()
    try:
        if hasattr(shazam, 'recognize'):
            data = await shazam.recognize(str(path))
        else:
            data = await shazam.recognize_song(str(path))
        print(json.dumps(data, ensure_ascii=False))
    except Exception as exc:
        print(json.dumps({'error': type(exc).__name__, 'message': str(exc)}, ensure_ascii=False))
        raise
if __name__ == '__main__': asyncio.run(main())
