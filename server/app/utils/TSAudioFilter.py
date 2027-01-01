import pathlib

AUDIO_TYPES = {0x03, 0x04, 0x0F, 0x11, 0x1C, 0x81, 0x87}

def find_audio_pids(path: pathlib.Path) -> list[int]:
    data = path.open('rb').read(2 * 1024 * 1024)
    pmt_pids = set()
    audio_pids: list[int] = []
    for i in range(0, len(data) - 188, 188):
        pkt = data[i:i + 188]
        if pkt[0] != 0x47:
            continue
        pid = ((pkt[1] & 0x1F) << 8) | pkt[2]
        if not (pkt[1] & 0x40):
            continue
        afc = (pkt[3] >> 4) & 0x3
        off = 4 + (pkt[4] + 1 if afc in (2, 3) else 0)
        if off >= 188:
            continue
        payload = pkt[off:]
        pointer = payload[0]
        section = payload[1 + pointer:]
        if len(section) < 12:
            continue
        if pid == 0 and section[0] == 0x00:  # PAT
            section_length = ((section[1] & 0x0F) << 8) | section[2]
            for j in range(8, min(3 + section_length - 4, len(section) - 3), 4):
                program = (section[j] << 8) | section[j + 1]
                if program != 0:
                    pmt_pids.add(((section[j + 2] & 0x1F) << 8) | section[j + 3])
        elif pid in pmt_pids and section[0] == 0x02:  # PMT
            section_length = ((section[1] & 0x0F) << 8) | section[2]
            program_info_length = ((section[10] & 0x0F) << 8) | section[11]
            j = 12 + program_info_length
            end = min(3 + section_length - 4, len(section))
            while j + 5 <= end:
                stream_type = section[j]
                es_pid = ((section[j + 1] & 0x1F) << 8) | section[j + 2]
                es_info_length = ((section[j + 3] & 0x0F) << 8) | section[j + 4]
                if stream_type in AUDIO_TYPES and es_pid not in audio_pids:
                    audio_pids.append(es_pid)
                j += 5 + es_info_length
            if len(audio_pids) >= 2:
                return audio_pids
    return audio_pids

def filter_secondary_audio(path: pathlib.Path, offset: int = 0):
    """副音声パケットの PID を主音声 PID に書き換え、主音声を落として配信する"""
    audio_pids = find_audio_pids(path)
    if len(audio_pids) < 2:
        with path.open('rb') as f:
            f.seek(offset)
            while chunk := f.read(188 * 4096):
                yield chunk
        return
    primary, secondary = audio_pids[0], audio_pids[1]
    with path.open('rb') as f:
        f.seek(offset - offset % 188)
        while chunk := f.read(188 * 4096):
            out = bytearray()
            for i in range(0, len(chunk) - 187, 188):
                pkt = bytearray(chunk[i:i + 188])
                if pkt[0] != 0x47:
                    continue
                pid = ((pkt[1] & 0x1F) << 8) | pkt[2]
                if pid == primary:
                    continue
                if pid == secondary:
                    pkt[1] = (pkt[1] & 0xE0) | (primary >> 8)
                    pkt[2] = primary & 0xFF
                out += pkt
            if out:
                yield bytes(out)
