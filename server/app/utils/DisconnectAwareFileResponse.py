
import hashlib
import os
from collections.abc import Mapping
from email.utils import formatdate
from secrets import token_hex

from starlette._utils import create_collapsing_task_group
from starlette.background import BackgroundTask
from starlette.datastructures import MutableHeaders
from starlette.responses import FileResponse
from starlette.types import Message, Receive, Scope, Send


class DisconnectAwareFileResponse(FileResponse):
    """
    mpeg2toh264 を利用したオリジナル画質での録画再生時にシークを繰り返すと、
    切断済みのリクエストによる読み出しが残り、シークが遅くなる問題への対策

    Starlette 1.6.0 の FileResponse は http.disconnect を監視せず、Uvicorn 0.52.4 は切断後の send() を正常終了させるため、
    ブラウザが取得を中止しても指定範囲の末尾までファイルを読み続けてしまう
    Range の解析や配信処理は Starlette に任せ、切断を検出した後の送信時に例外で読み出しを終了させる
    通常の例外でファイルのコンテキストを抜けるため、キャンセルによって非同期のクローズまで中断される問題も回避できる
    Starlette の更新時には上流の対応状況を確認し、切断時の読み出し停止が実装されたら標準の FileResponse へ戻す

    ref: https://github.com/tsukumijima/KonomiTV/issues/279
    ref: https://github.com/Kludex/starlette/pull/3390
    ref: https://github.com/libratechw/starlette/commit/17e3955f997c2f271a08057fe649abadcc482f77

    file_size を指定した場合は、その長さの範囲を仮想ファイルとして配信する
    file_offset を指定した場合は、仮想ファイル先頭に対応する物理ファイル位置を指定する
    Range の解析や Content-Range の生成は Starlette に任せ、ファイルの読み出し位置だけを補正する
    """

    def __init__(
        self,
        path: str | os.PathLike[str],
        status_code: int = 200,
        headers: Mapping[str, str] | None = None,
        media_type: str | None = None,
        background: BackgroundTask | None = None,
        filename: str | None = None,
        stat_result: os.stat_result | None = None,
        content_disposition_type: str = 'attachment',
        file_size: int | None = None,
        etag_seed: str | None = None,
        file_offset: int = 0,
    ) -> None:
        """
        Args:
            path (str | os.PathLike[str]): 配信するファイルのパス
            status_code (int): レスポンスのステータスコード
            headers (Mapping[str, str] | None): 追加のレスポンスヘッダー
            media_type (str | None): コンテンツの MIME タイプ
            background (BackgroundTask | None): レスポンス送信後に実行するバックグラウンド処理
            filename (str | None): Content-Disposition に設定するファイル名
            stat_result (os.stat_result | None): ファイルの stat 結果 (file_size 指定時は必須)
            content_disposition_type (str): Content-Disposition の種別
            file_size (int | None): 仮想ファイルとして配信する範囲の長さ
            etag_seed (str | None): ETag の生成に使う文字列 (仮想ファイルサイズが変わっても ETag を固定したい場合に指定する)
            file_offset (int): 仮想ファイルの先頭に対応する物理ファイル位置
        """

        # 配信する範囲の長さを保持する (None の場合は物理ファイル全体を配信する)
        self.file_size = file_size
        self.etag_seed = etag_seed
        self.file_offset = file_offset

        # Starlette は stat_result.st_size をファイルサイズとして Range を解析するため、
        # スナップショット配信では st_size だけを仮想ファイルサイズに差し替えた stat 結果を渡す
        if file_size is not None:
            assert stat_result is not None
            stat_result = os.stat_result((
                stat_result.st_mode,
                stat_result.st_ino,
                stat_result.st_dev,
                stat_result.st_nlink,
                stat_result.st_uid,
                stat_result.st_gid,
                file_size,
                stat_result.st_atime,
                stat_result.st_mtime,
                stat_result.st_ctime,
            ))

        super().__init__(
            path = path,
            status_code = status_code,
            headers = headers,
            media_type = media_type,
            background = background,
            filename = filename,
            stat_result = stat_result,
            content_disposition_type = content_disposition_type,
        )


    def set_stat_headers(self, stat_result: os.stat_result) -> None:
        """
        ファイルサイズや更新日時からレスポンスヘッダーを設定する

        Args:
            stat_result (os.stat_result): ファイルの stat 結果

        Returns:
            None
        """

        if self.file_size is None:
            super().set_stat_headers(stat_result)
            return

        # 録画中ファイルは更新日時が変わり続けるため、そのままでは ETag や Last-Modified が
        # リクエストごとに変わってしまい、If-Range 付きの Range リクエストが効かなくなる
        # スナップショットは録画の進行に合わせて仮想ファイルサイズが伸びていくため、
        # サイズではなくセッションを識別する文字列から ETag を作り、検証子を固定する
        etag_base = self.etag_seed if self.etag_seed is not None else f'{self.path}-{self.file_size}'
        self.headers['content-length'] = str(self.file_size)
        self.headers['last-modified'] = formatdate(0, usegmt=True)
        self.headers['etag'] = f'"{hashlib.md5(etag_base.encode(), usedforsecurity=False).hexdigest()}"'


    async def _handle_simple(self, send: Send, send_header_only: bool, send_pathsend: bool) -> None:
        """
        Range 指定のないリクエストに対してファイル全体を配信する

        Args:
            send (Send): レスポンスを送信する関数
            send_header_only (bool): ヘッダーだけを送信するかどうか (HEAD リクエスト)
            send_pathsend (bool): サーバーへファイル送信を委譲できるかどうか

        Returns:
            None
        """

        if self.file_size is None:
            await super()._handle_simple(send, send_header_only, send_pathsend)
            return

        # Starlette の実装は物理ファイルの末尾まで読んでしまうため、
        # スナップショット配信では仮想ファイルサイズの範囲だけを読み出して送信する
        # サーバーへの送信委譲 (pathsend) では範囲を限定できないため、常にこちらで読み出す
        await send({'type': 'http.response.start', 'status': self.status_code, 'headers': self.raw_headers})
        if send_header_only is True:
            await send({'type': 'http.response.body', 'body': b'', 'more_body': False})
            return
        async with self._open_file() as file:
            if self.file_offset > 0:
                await file.seek(self.file_offset)
            remaining_bytes = self.file_size
            while remaining_bytes > 0:
                chunk = await file.read(min(self.chunk_size, remaining_bytes))
                if len(chunk) == 0:
                    break
                remaining_bytes -= len(chunk)
                await send({
                    'type': 'http.response.body',
                    'body': chunk,
                    'more_body': remaining_bytes > 0,
                })
            if remaining_bytes > 0:
                # 物理ファイルが仮想ファイルサイズより短い場合は、空の最終チャンクで応答を閉じる
                await send({'type': 'http.response.body', 'body': b'', 'more_body': False})


    async def _handle_single_range(
        self,
        send: Send,
        start: int,
        end: int,
        file_size: int,
        send_header_only: bool,
    ) -> None:
        """
        単一 Range を仮想ファイル上の位置で応答し、物理ファイルの読み出し位置だけを補正する

        Args:
            send (Send): レスポンスを送信する関数
            start (int): 仮想ファイル上の読み出し開始位置
            end (int): 仮想ファイル上の読み出し終了位置 (含まない)
            file_size (int): 仮想ファイルのサイズ
            send_header_only (bool): ヘッダーだけを送信するかどうか (HEAD リクエスト)

        Returns:
            None
        """

        if self.file_offset == 0:
            await super()._handle_single_range(send, start, end, file_size, send_header_only)
            return

        # Range の応答ヘッダーは仮想ファイル基準で生成し、実ファイルの読み出しだけオフセットする
        headers = MutableHeaders(raw=list(self.raw_headers))
        headers['content-range'] = f'bytes {start}-{end - 1}/{file_size}'
        headers['content-length'] = str(end - start)
        await send({'type': 'http.response.start', 'status': 206, 'headers': headers.raw})
        if send_header_only is True:
            await send({'type': 'http.response.body', 'body': b'', 'more_body': False})
            return

        async with self._open_file() as file:
            await file.seek(self.file_offset + start)
            remaining_bytes = end - start
            while remaining_bytes > 0:
                chunk = await file.read(min(self.chunk_size, remaining_bytes))
                if len(chunk) == 0:
                    raise RuntimeError(f'File at path {self.path} is shorter than expected.')
                remaining_bytes -= len(chunk)
                await send({
                    'type': 'http.response.body',
                    'body': chunk,
                    'more_body': remaining_bytes > 0,
                })


    async def _handle_multiple_ranges(
        self,
        send: Send,
        ranges: list[tuple[int, int]],
        file_size: int,
        send_header_only: bool,
    ) -> None:
        """
        複数 Range を仮想ファイル上の位置で応答し、物理ファイルの読み出し位置だけを補正する

        Args:
            send (Send): レスポンスを送信する関数
            ranges (list[tuple[int, int]]): 仮想ファイル上の読み出し範囲
            file_size (int): 仮想ファイルのサイズ
            send_header_only (bool): ヘッダーだけを送信するかどうか (HEAD リクエスト)

        Returns:
            None
        """

        if self.file_offset == 0:
            await super()._handle_multiple_ranges(send, ranges, file_size, send_header_only)
            return

        # マルチパートのヘッダーと Content-Range は Starlette に生成させる
        boundary = token_hex(13)
        content_length, header_generator = self.generate_multipart(
            ranges,
            boundary,
            file_size,
            self.headers['content-type'],
        )
        headers = MutableHeaders(raw=list(self.raw_headers))
        headers['content-type'] = f'multipart/byteranges; boundary={boundary}'
        headers['content-length'] = str(content_length)
        await send({'type': 'http.response.start', 'status': 206, 'headers': headers.raw})
        if send_header_only is True:
            await send({'type': 'http.response.body', 'body': b'', 'more_body': False})
            return

        async with self._open_file() as file:
            for start, end in ranges:
                await send({
                    'type': 'http.response.body',
                    'body': header_generator(start, end),
                    'more_body': True,
                })
                await file.seek(self.file_offset + start)
                while start < end:
                    chunk = await file.read(min(self.chunk_size, end - start))
                    if len(chunk) == 0:
                        raise RuntimeError(f'File at path {self.path} is shorter than expected.')
                    start += len(chunk)
                    await send({
                        'type': 'http.response.body',
                        'body': chunk,
                        'more_body': True,
                    })
                await send({'type': 'http.response.body', 'body': b'\r\n', 'more_body': True})
            await send({
                'type': 'http.response.body',
                'body': f'--{boundary}--'.encode('latin-1'),
                'more_body': False,
            })


    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        """
        ファイルを配信し、接続が切れた場合は次の送信時に読み出しを終了する。

        Args:
            scope (Scope): ASGI リクエストの情報
            receive (Receive): リクエストや切断通知を受け取る関数
            send (Send): レスポンスを送信する関数

        Returns:
            None: 配信または切断後の後処理が完了した時点で終了
        """

        # ASGI 2.4 以降ではサーバーが切断後の送信を例外にするため、標準の処理を利用する
        # HEAD とサーバーへファイル送信を委譲する経路、および HTTP 以外の応答も標準の処理に任せる
        spec_version = tuple(map(int, scope.get('asgi', {}).get('spec_version', '2.0').split('.')))
        if (scope['type'] != 'http' or scope['method'].upper() == 'HEAD' or spec_version >= (2, 4)
            or ('http.response.pathsend' in scope.get('extensions', {}) and b'range' not in dict(scope['headers']))):
            await super().__call__(scope, receive, send)
            return

        class ClientDisconnected(Exception):
            """ ファイルのクローズを実行しながら配信処理を抜けるための内部例外。 """

        is_disconnected = False
        is_interrupted = False

        async def ListenForDisconnect() -> None:
            """
            接続の切断通知を受け取り、送信処理へ通知する。

            Returns:
                None: 切断通知を受け取った時点で終了
            """

            nonlocal is_disconnected
            # リクエスト本文の通知を読み進め、接続が切れた時点で監視を終了する
            while True:
                if (await receive())['type'] == 'http.disconnect':
                    is_disconnected = True
                    return

        async def SendWithDisconnectCheck(message: Message) -> None:
            """
            切断済みなら配信を終了し、接続中ならレスポンスを送信する。

            Args:
                message (Message): Starlette が生成したレスポンスメッセージ

            Returns:
                None: メッセージの送信が完了した時点で終了
            """

            # 読み出しタスク自体はキャンセルせず、Starlette の async with にファイルを閉じさせる
            if is_disconnected is True:
                raise ClientDisconnected
            await send(message)

        # 監視と配信を並行させ、配信終了時には待機中の監視も終了する
        # タスクグループによる例外の包装を解き、標準の FileResponse と同じ例外を呼び出し元へ返す
        async with create_collapsing_task_group() as task_group:
            task_group.start_soon(ListenForDisconnect)
            try:
                await super().__call__(scope, receive, SendWithDisconnectCheck)
            except ClientDisconnected:
                is_interrupted = True
            finally:
                task_group.cancel_scope.cancel()

        # 切断で中断した場合も、ファイルのクローズが終わってからバックグラウンド処理を実行する
        # 正常終了時は親クラスが実行済みなので、ここでは切断による中断時だけ補う
        if is_interrupted is True and self.background is not None:
            await self.background()
