from datetime import datetime, timedelta

from app.constants import JST
from app.routers.ProgramsRouter import IsReservationCoveringProgram


# 30分番組 (20:00-20:30) を基準にする
PROGRAM_START = datetime(2026, 12, 23, 20, 0, tzinfo=JST)
PROGRAM_END = PROGRAM_START + timedelta(minutes=30)


def test_is_reservation_covering_program__exact_match() -> None:
    """ 番組とまったく同じ時間帯の予約は全体カバーと判定されること """

    assert IsReservationCoveringProgram(PROGRAM_START, PROGRAM_END, PROGRAM_START, PROGRAM_END) is True


def test_is_reservation_covering_program__with_margin() -> None:
    """ 録画マージンで前後に広い予約は全体カバーと判定されること """

    assert IsReservationCoveringProgram(
        PROGRAM_START,
        PROGRAM_END,
        PROGRAM_START - timedelta(minutes=1),
        PROGRAM_END + timedelta(minutes=2),
    ) is True


def test_is_reservation_covering_program__small_shift() -> None:
    """ EIT のずれ程度 (2分以内) の開始・終了のずれは全体カバーと判定されること """

    assert IsReservationCoveringProgram(
        PROGRAM_START,
        PROGRAM_END,
        PROGRAM_START + timedelta(minutes=2),
        PROGRAM_END - timedelta(minutes=2),
    ) is True


def test_is_reservation_covering_program__partial_first_half() -> None:
    """ 番組の前半だけのプログラム予約は全体カバーと判定されないこと """

    assert IsReservationCoveringProgram(
        PROGRAM_START,
        PROGRAM_END,
        PROGRAM_START,
        PROGRAM_START + timedelta(minutes=15),
    ) is False


def test_is_reservation_covering_program__partial_second_half() -> None:
    """ 番組の後半だけのプログラム予約は全体カバーと判定されないこと """

    assert IsReservationCoveringProgram(
        PROGRAM_START,
        PROGRAM_END,
        PROGRAM_START + timedelta(minutes=15),
        PROGRAM_END,
    ) is False


def test_is_reservation_covering_program__partial_middle() -> None:
    """ 番組の中ほどだけのプログラム予約は全体カバーと判定されないこと """

    assert IsReservationCoveringProgram(
        PROGRAM_START,
        PROGRAM_END,
        PROGRAM_START + timedelta(minutes=10),
        PROGRAM_END - timedelta(minutes=10),
    ) is False


def test_is_reservation_covering_program__short_program() -> None:
    """ 短い番組では許容誤差が番組長の1割に制限されること """

    # 5分番組のうち中ほど3分だけの予約は全体カバーと判定されない
    short_start = PROGRAM_START
    short_end = PROGRAM_START + timedelta(minutes=5)
    assert IsReservationCoveringProgram(
        short_start,
        short_end,
        short_start + timedelta(minutes=1),
        short_end - timedelta(minutes=1),
    ) is False

    # 5分番組とほぼ同じ時間帯の予約は全体カバーと判定される
    assert IsReservationCoveringProgram(short_start, short_end, short_start, short_end) is True
