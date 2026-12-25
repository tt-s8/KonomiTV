"""Range を含む録画ファイル配信レスポンスのテスト。"""


from pathlib import Path

import pytest
from starlette.types import Message, Scope

from app.utils.DisconnectAwareFileResponse import DisconnectAwareFileResponse


async def GetResponse(
    file_path: Path,
    file_offset: int,
    range_header: str,
) -> tuple[int, dict[bytes, bytes], bytes]:
    """
    ASGI リクエストをレスポンスへ渡し、ステータス・ヘッダー・本文を取得する

    Args:
        file_path (Path): 配信するファイルのパス
        file_offset (int): 仮想ファイル先頭に対応する物理ファイル位置
        range_header (str): リクエストに指定する Range ヘッダー

    Returns:
        tuple[int, dict[bytes, bytes], bytes]: ステータスコード・レスポンスヘッダー・本文
    """

    stat_result = file_path.stat()
    file_size = stat_result.st_size - file_offset
    response = DisconnectAwareFileResponse(
        path = file_path,
        stat_result = stat_result,
        file_size = file_size,
        file_offset = file_offset,
    )
    response_messages: list[Message] = []

    async def ReceiveMessage() -> Message:
        return {'type': 'http.request', 'body': b'', 'more_body': False}

    async def SendMessage(message: Message) -> None:
        response_messages.append(message)

    scope: Scope = {
        'type': 'http',
        'asgi': {'version': '3.0', 'spec_version': '2.4'},
        'extensions': {'http.response.pathsend': {}},
        'http_version': '1.1',
        'method': 'GET',
        'scheme': 'http',
        'path': '/recording.ts',
        'raw_path': b'/recording.ts',
        'query_string': b'',
        'root_path': '',
        'headers': [(b'range', range_header.encode('ascii'))],
        'client': ('127.0.0.1', 12345),
        'server': ('127.0.0.1', 80),
    }
    await response(scope, ReceiveMessage, SendMessage)

    status_code = 0
    response_headers: dict[bytes, bytes] = {}
    response_body: list[bytes] = []
    for message in response_messages:
        if message['type'] == 'http.response.start':
            status_code = message['status']
            response_headers = dict(message['headers'])
        elif message['type'] == 'http.response.body':
            response_body.append(message.get('body', b''))

    return status_code, response_headers, b''.join(response_body)


@pytest.mark.asyncio
async def test_offset_single_range_reads_from_virtual_file_start(tmp_path: Path) -> None:
    """
    単一 Range の本文と Content-Range が仮想ファイル基準になる
    """

    file_bytes = bytes(range(256)) * 8
    file_path = tmp_path / 'recording.ts'
    file_path.write_bytes(file_bytes)
    file_offset = 512
    range_start = 188
    range_end = range_start + 188

    status_code, headers, body = await GetResponse(
        file_path,
        file_offset,
        f'bytes={range_start}-{range_end - 1}',
    )

    assert status_code == 206
    assert headers[b'content-range'] == (
        f'bytes {range_start}-{range_end - 1}/{len(file_bytes) - file_offset}'.encode('ascii')
    )
    assert body == file_bytes[file_offset + range_start:file_offset + range_end]


@pytest.mark.asyncio
async def test_offset_multiple_ranges_read_from_virtual_file_start(tmp_path: Path) -> None:
    """
    複数 Range の各本文を仮想ファイル基準の位置から読み出す
    """

    file_bytes = bytes(range(256)) * 8
    file_path = tmp_path / 'recording.ts'
    file_path.write_bytes(file_bytes)
    file_offset = 512
    first_range = (188, 376)
    second_range = (564, 752)

    status_code, headers, body = await GetResponse(
        file_path,
        file_offset,
        f'bytes={first_range[0]}-{first_range[1] - 1},{second_range[0]}-{second_range[1] - 1}',
    )

    assert status_code == 206
    assert headers[b'content-type'].startswith(b'multipart/byteranges; boundary=')
    assert file_bytes[file_offset + first_range[0]:file_offset + first_range[1]] in body
    assert file_bytes[file_offset + second_range[0]:file_offset + second_range[1]] in body
