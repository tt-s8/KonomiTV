
import pytest

from app.metadata.ThumbnailGenerator import ThumbnailGenerator


def test_calculate_candidates_from_chapters__anime_with_sponsor_credits() -> None:
    """ CM 明け直後の提供クレジットが候補に入らないよう、境界の前後30秒と全体の前後5%を除いた候補になること """

    # 30分アニメの実際のチャプター (本編 A 0:05-1:16, B 3:43-10:49, C 12:34-20:35, D 21:35-28:35)
    chapters: list[tuple[int, str, float]] = [
        (1, 'CM?', 0.0),
        (2, 'A', 5.539),
        (3, 'A', 10.544),
        (4, 'A12Sec', 76.543),
        (5, 'CM', 88.555),
        (6, 'B', 223.557),
        (7, 'B', 231.498),
        (8, 'B', 238.905),
        (9, 'B', 246.079),
        (10, 'B', 529.863),
        (11, 'B', 620.620),
        (12, 'B', 634.534),
        (13, 'B', 639.539),
        (14, 'CM', 649.549),
        (15, 'C', 754.554),
        (16, 'C', 760.526),
        (17, 'C', 1218.517),
        (18, 'C', 1223.522),
        (19, 'CM', 1235.568),
        (20, 'D', 1295.561),
        (21, 'D10Sec', 1715.480),
        (22, 'D5Sec', 1725.490),
        (23, 'D25Sec', 1730.495),
        (24, 'CM?', 1755.554),
        (25, 'CM', 1760.559),
    ]

    result = ThumbnailGenerator.calculateCandidatesFromChapters(chapters, 1806.0, (0.0, 1806.0))

    assert result is not None
    candidate_ranges, _ = result
    # 候補は約 5:00-10:19, 13:04-20:05, 22:05-27:07 (合計約17.4分) になる
    expected_ranges = [(300.45, 619.55), (784.55, 1205.57), (1325.56, 1627.58)]
    assert len(candidate_ranges) == len(expected_ranges)
    for (start, end), (expected_start, expected_end) in zip(candidate_ranges, expected_ranges, strict=True):
        assert start == pytest.approx(expected_start, abs=1.0)
        assert end == pytest.approx(expected_end, abs=1.0)


def test_calculate_candidates_from_chapters__too_short_main_falls_back() -> None:
    """ 本編が短すぎるチャプターでは None を返し、従来の候補区間にフォールバックすること """

    # 本編 A が87秒しかなく、番組全体のごく一部しか占めていないためチャプターを信用しない
    chapters: list[tuple[int, str, float]] = [
        (1, 'A', 0.0),
        (2, 'CM?', 87.321),
    ]

    result = ThumbnailGenerator.calculateCandidatesFromChapters(chapters, 1800.0, (0.0, 1800.0))

    assert result is None


def test_calculate_candidates_from_chapters__margin_shrinks_when_main_is_short() -> None:
    """ 余白30秒では本編が足りない場合、余白を縮めてチャプターを使い続けること """

    # 本編が100秒の区間1つだけの場合、余白30秒では40秒しか残らないため余白15秒 (残り70秒) で成立する
    chapters: list[tuple[int, str, float]] = [
        (1, 'CM', 0.0),
        (2, 'A', 60.0),
        (3, 'CM', 160.0),
    ]

    result = ThumbnailGenerator.calculateCandidatesFromChapters(chapters, 220.0, (0.0, 220.0))

    assert result is not None
    candidate_ranges, main_sections = result
    assert main_sections == [(75.0, 145.0)]
    # 連結本編70秒の5~95%が候補になる
    assert candidate_ranges == [(pytest.approx(78.5), pytest.approx(141.5))]
