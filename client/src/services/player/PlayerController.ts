
import assert from 'assert';

import DPlayer, { DPlayerType } from 'dplayer';
import Hls from 'hls.js';
import { Mpeg2TsPlayer } from 'mpeg2toh264/player';
import { Deinterlacer, probeDecoder, supportsDeinterlace, type DecoderProbe } from 'mpeg2toh264/yadif';
import mpegts from 'mpegts.js';
import { watch } from 'vue';

import APIClient from '@/services/APIClient';
import OfflineVideos from '@/services/OfflineVideos';
import CustomBufferController from '@/services/player/CustomBufferController';
import CaptureManager from '@/services/player/managers/CaptureManager';
import CMSkipManager from '@/services/player/managers/CMSkipManager';
import DocumentPiPManager from '@/services/player/managers/DocumentPiPManager';
import KeyboardShortcutManager from '@/services/player/managers/KeyboardShortcutManager';
import LiveCommentManager from '@/services/player/managers/LiveCommentManager';
import LiveDataBroadcastingManager from '@/services/player/managers/LiveDataBroadcastingManager';
import LiveEventManager from '@/services/player/managers/LiveEventManager';
import MediaSessionManager from '@/services/player/managers/MediaSessionManager';
import PlayerManager from '@/services/player/PlayerManager';
import Videos, { type IJikkyoComments } from '@/services/Videos';
import useChannelsStore from '@/stores/ChannelsStore';
import usePlayerStore from '@/stores/PlayerStore';
import useSettingsStore, { LiveStreamingQuality, LIVE_STREAMING_QUALITIES, VideoStreamingQuality, VIDEO_STREAMING_QUALITIES } from '@/stores/SettingsStore';
import Utils, { CommentUtils, dayjs, PlayerUtils } from '@/utils';


// デバイスのデコーダーが自動でのデインタレースに対応しているかを取得
// この判定はデバイス単位で不変のため、初回ロード時に1回だけ実行して共有する
const is_yadif_supported = supportsDeinterlace();  // WebGL2 で Deinterlacer を構築できるかを取得
let decoder_deinterlace_probe_result: DecoderProbe | null = null;
const decoder_deinterlace_probe_promise: Promise<DecoderProbe | null> = (async () => {
    // WebGL2 を利用できない端末では YADIF Deinterlacer を構築できないため、デコーダーの出力をそのまま表示する
    if (is_yadif_supported === false) {
        console.debug('[PlayerController] Decoder deinterlace probe:', {
            deinterlaces: null,
            survives: null,
            tookMs: 0,
            error: 'WebGL2 Deinterlacer is not supported.',
        });
        return null;
    }

    // 実際にデコーダーを通した結果の画素を図り、自動デインタレースに対応しているデバイスかを特定する
    decoder_deinterlace_probe_result = await probeDecoder();
    console.debug('[PlayerController] Decoder deinterlace probe:', decoder_deinterlace_probe_result);
    return decoder_deinterlace_probe_result;
})();


/**
 * 動画プレイヤーである DPlayer に関連するロジックを丸ごとラップするクラスで、再生系ロジックの中核を担う
 * DPlayer の初期化後は DPlayer が発行するイベントなどに合わせ、各イベントハンドラーや PlayerManager を管理する
 *
 * このクラスはコンストラクタで指定されたチャンネル or 録画番組の再生に責任を持つ
 * await destroy() 後に再度 await init() すると、コンストラクタに渡したのと同じチャンネル or 録画番組のプレイヤーを再起動できる
 * 再生対象が他のチャンネル or 録画番組に切り替えられた際は、既存の PlayerController を破棄し、新たに PlayerController を作り直す必要がある
 * 実装上、このクラスのインスタンスは必ずアプリケーション上で1つだけ存在するように実装する必要がある
 */
class PlayerController {

    // ライブ視聴: 低遅延モードオンでの再生バッファ (秒単位)
    // 0.9 秒程度余裕を持たせる
    private static readonly LIVE_PLAYBACK_BUFFER_SECONDS_LOW_LATENCY = 0.9;

    // ライブ視聴: 低遅延モードオフでの再生バッファ (秒単位)
    // 4 秒程度の遅延を許容する
    private static readonly LIVE_PLAYBACK_BUFFER_SECONDS = 4.0;

    // 何秒視聴したら視聴履歴に追加するかの閾値 (秒)
    private static readonly WATCHED_HISTORY_THRESHOLD_SECONDS = 30;

    // 視聴履歴の更新間隔 (秒)
    private static readonly WATCHED_HISTORY_UPDATE_INTERVAL = 10;

    // Original MPEG-TS 再生の先頭で発生した音声デコードエラーを再試行する回数
    private static readonly ORIGINAL_MPEGTS_DECODE_RECOVERY_MAX_ATTEMPTS = 3;

    // Original MPEG-TS 再生で破損した先頭音声を避けるために進める秒数
    private static readonly ORIGINAL_MPEGTS_DECODE_RECOVERY_SKIP_SECONDS = 2;

    // 録画先頭のデコードエラーを回復対象とする再生位置の上限
    private static readonly ORIGINAL_MPEGTS_DECODE_RECOVERY_START_WINDOW_SECONDS = 5;

    // DPlayer のインスタンス
    private player: DPlayer | null = null;

    // それぞれの PlayerManager のインスタンスのリスト
    private player_managers: PlayerManager[] = [];

    // 再生モード (Live: ライブ視聴, Video: ビデオ視聴)
    private readonly playback_mode: 'Live' | 'Video';

    // 画質プロファイル (Wi-Fi 回線時 / モバイル回線時)
    // デフォルトは自動判定だが、ユーザーによって手動変更されうる
    private quality_profile_type: 'Wi-Fi' | 'Cellular';

    // ライブ視聴: mpegts.js のバッファ詰まり対策で定期的に強制シークするインターバルをキャンセルする関数
    private live_force_seek_interval_timer_cancel: (() => void) | null = null;

    // ビデオ視聴: ビデオストリームのアクティブ状態を維持するために Keep-Alive API にリクエストを送るインターバルのキャンセルする関数
    private video_keep_alive_interval_timer_cancel: (() => void) | null = null;

    // ビデオ視聴: 追いかけ再生中に過去ログコメントを差分取得するインターバルのキャンセルする関数
    private chase_comment_interval_timer_cancel: (() => void) | null = null;

    // ビデオ視聴: オリジナル画質の再生時間表示を既知の録画時間へ揃えるインターバルをキャンセルする関数
    private original_duration_interval_timer_cancel: (() => void) | null = null;
    private original_duration_observer: MutationObserver | null = null;
    private chase_comment_close_sessions: (() => void) | null = null;

    // ビデオ視聴: 通信失敗時の保存版への切り替えが重複して走っているか
    private is_offline_fallback_in_progress = false;

    // Original MPEG-TS 再生の先頭で発生した音声デコードエラーに対する再試行状態
    private original_mpegts_decode_recovery_attempts = 0;
    private original_mpegts_decode_recovery_seek_seconds = 0;
    private is_original_mpegts_decode_recovery_in_progress = false;
    private is_original_mpegts_decode_recovery_exhausted = false;

    // setupPlayerContainerResizeHandler() で利用する ResizeObserver
    // 保持しておかないと disconnect() で ResizeObserver を止められない
    private player_container_resize_observer: ResizeObserver | null = null;

    // setControlDisplayTimer() で利用するタイマー ID
    // 保持しておかないと clearTimeout() でタイマーを止められない
    private player_control_ui_hide_timer_id: number = 0;

    // 視聴履歴に追加すべきかを判断するためのタイムアウトの ID
    private watched_history_threshold_timer_id: number = 0;

    // Screen Wake Lock API の WakeLockSentinel のインスタンス
    // 確保した起動ロックを解放するために保持しておく必要がある
    // Screen Wake Lock API がサポートされていない場合やリクエストに失敗した場合は null になる
    private screen_wake_lock: WakeLockSentinel | null = null;

    // RomSound の AudioContext と AudioBuffer のリスト
    private readonly romsounds_context: AudioContext = new AudioContext();
    private readonly romsounds_buffers: AudioBuffer[] = [];

    // L字画面のクロップ設定で使うウォッチャーを保持する配列
    private lshaped_screen_crop_watchers: (() => void)[] = [];

    // 破棄中かどうか
    // 破棄中は destroy() が呼ばれても何もしない
    private destroying = false;

    // 破棄済みかどうか
    private destroyed = false;

    // 録画視聴時の、チャプター (CM の境目) の位置 (秒) の昇順リスト
    // シークバー上のマーカー (CM / 本編) と同じ位置で、前後のチャプターへ移動するボタンが利用する
    private chapter_boundaries: number[] = [];

    // オリジナル再生のシーク中に直前の映像を表示するキャンバス
    // シークが完了するまで DPlayer の動画レイヤーの上に保持する
    private original_seek_frame_overlay: HTMLCanvasElement | null = null;

    // オリジナル再生のシーク中にコントロール UI を表示し続ける
    private is_original_seek_in_progress = false;

    // 連続したシークで古い動画要素のイベントが届いた場合に、最新の画面保持を維持する世代番号
    private original_seek_frame_generation = 0;

    // Original 再生のシーク後に ARIB 字幕を再描画するイベントを登録した動画要素
    private original_subtitle_seek_videos = new WeakSet<HTMLVideoElement>();

    // 現在の再生バックエンドに応じて、録画全体を基準とした再生開始位置を返す
    private getOriginalPlaybackStart(): number {
        if (this.player === null || (this.player.type !== 'mpegts' && this.player.type !== 'mpeg2toh264')) {
            return 0;
        }
        const original_start = Number(new URLSearchParams(window.location.search).get('original_start') ?? 0);
        return Number.isFinite(original_start) ? Math.max(original_start, 0) : 0;
    }

    // 録画全体を基準とした再生位置を返す
    private getPlaybackPosition(current_time: number): number {
        return this.getOriginalPlaybackStart() + current_time;
    }

    // 絶対位置 (番組先頭からの秒数) へシークする
    // オリジナル画質は読み込み済み範囲外だとサーバーオフセット配信へ切り替える
    private getOriginalAudioParam(): string {
        return new URLSearchParams(window.location.search).get('original_audio') === 'secondary' ? '&audio=secondary' : '';
    }

    private seekToAbsolute(target: number, force_offset: boolean = false): void {
        if (this.player === null) return;
        if (this.player.type !== 'mpegts' && this.player.type !== 'mpeg2toh264') {
            this.player.seek(target);
            return;
        }
        const original_start = Number(new URLSearchParams(window.location.search).get('original_start') ?? 0);
        if (Math.abs(target - (original_start + this.player.video.currentTime)) > 0.05) {
            this.preserveOriginalFrameDuringSeek();
        }
        const seekable_end = this.player.video.seekable.length > 0
            ? original_start + this.player.video.seekable.end(0) : original_start;
        if (force_offset === false && target >= original_start && target <= seekable_end) {
            this.player.video.currentTime = target - original_start;
            this.player.danmaku?.seek();
            this.player.play();
            return;
        }
        const url = new URL(window.location.href);
        url.searchParams.set('original_start', String(Math.floor(target)));
        this.player.video.addEventListener('canplay', () => {
            if (this.player === null || this.destroyed === true) return;
            const playback_rate = this.player.user.get('speed');
            if (playback_rate > 0) {
                this.player.speed(playback_rate);
            }
            this.player.danmaku?.seek();
        }, {once: true});
        this.player.switchVideo({
            url: `${Utils.api_base_url}/videos/${usePlayerStore().recorded_program.id}/download?start_seconds=${Math.floor(target)}${this.getOriginalAudioParam()}`,
            type: this.player.type,
        });
        window.history.replaceState(null, '', url.toString());
        this.player.play();
    }

    // オリジナル再生のシークが完了するまで、現在の映像を動画レイヤー上に表示する
    private preserveOriginalFrameDuringSeek(): void {
        if (this.player === null || this.playback_mode !== 'Video') return;

        const player_store = usePlayerStore();
        this.is_original_seek_in_progress = true;
        window.clearTimeout(this.player_control_ui_hide_timer_id);
        player_store.is_control_display = true;
        this.player.controller.show();

        const video = this.player.video;
        if (this.original_seek_frame_overlay === null) {
            if (video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA &&
                video.videoWidth > 0 && video.videoHeight > 0) {
                const overlay = document.createElement('canvas');
                overlay.className = 'konomitv-original-seek-frame';
                overlay.width = video.videoWidth;
                overlay.height = video.videoHeight;
                overlay.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;' +
                    'object-fit:contain;pointer-events:none;';

                const context = overlay.getContext('2d');
                if (context !== null) {
                    context.drawImage(video, 0, 0, overlay.width, overlay.height);
                    this.player.template.videoWrapAspect.appendChild(overlay);
                    this.original_seek_frame_overlay = overlay;
                }
            }
        }

        const generation = ++this.original_seek_frame_generation;
        let is_finished = false;
        const remove_overlay = () => {
            if (is_finished || generation !== this.original_seek_frame_generation) return;
            requestAnimationFrame(() => {
                if (is_finished || generation !== this.original_seek_frame_generation) return;
                is_finished = true;
                this.original_seek_frame_overlay?.remove();
                this.original_seek_frame_overlay = null;
                this.is_original_seek_in_progress = false;
                if (this.player !== null && this.destroyed === false) {
                    this.setControlDisplayTimer(null, false);
                }
            });
        };
        video.addEventListener('seeked', remove_overlay, {once: true});
        video.addEventListener('loadeddata', remove_overlay, {once: true});
        video.addEventListener('canplay', remove_overlay, {once: true});
    }

    // ライブ再生開始時の一時ミュートを、保存済みミュートと区別するフラグ
    // 一時ミュートで発火した volumechange を、ユーザー操作として保存しないために使う
    private is_live_startup_temporary_muted = false;


    /**
     * コンストラクタ
     * 実際の DPlayer の初期化処理は await init() で行われる
     */
    constructor(playback_mode: 'Live' | 'Video') {

        // 再生モードをセット
        this.playback_mode = playback_mode;

        const player_store = usePlayerStore();
        if (player_store.selected_quality_profile_type !== null) {
            // 視聴画面内で手動変更済みなら、プレイヤー再作成後もその選択を使う
            // 視聴画面を離れると PlayerStore.reset() で null に戻り、次回は回線種別から選び直す
            this.quality_profile_type = player_store.selected_quality_profile_type;
        } else {
            // 手動変更がない場合は、現在の回線種別から画質プロファイルを選ぶ
            // Wi-Fi 回線の場合や回線種別を取得できなかった場合は、Wi-Fi 向けの画質プロファイルを使う
            const network_circuit_type = PlayerUtils.getNetworkCircuitType();
            if (network_circuit_type === 'Cellular') {
                this.quality_profile_type = 'Cellular';
            } else {
                this.quality_profile_type = 'Wi-Fi';
            }
        }

        // 01 ~ 14 まですべての RomSound を読み込む
        (async () => {
            for (let index = 1; index <= 14; index++) {
                // ArrayBuffer をデコードして AudioBuffer にし、すぐ呼び出せるように貯めておく
                // ref: https://ics.media/entry/200427/
                const romsound_url = `/assets/romsounds/${index.toString().padStart(2, '0')}.wav`;
                const romsound_response = await APIClient.get<ArrayBuffer>(romsound_url, {
                    baseURL: '',  // BaseURL を明示的にクライアントのルートに設定
                    responseType: 'arraybuffer',
                });
                if (romsound_response.type === 'success') {
                    this.romsounds_buffers.push(await this.romsounds_context.decodeAudioData(romsound_response.data));
                }
            }
        })();
    }


    /**
     * 現在の画質プロファイルタイプに応じた画質プロファイル
     */
    private get quality_profile(): {
        tv_streaming_quality: LiveStreamingQuality;
        tv_data_saver_mode: boolean;
        tv_low_latency_mode: boolean;
        tv_24fps_mode: boolean;
        video_streaming_quality: VideoStreamingQuality;
        video_data_saver_mode: boolean;
        video_24fps_mode: boolean;
        video_chase_playback_original_quality: boolean;
    } {
        const settings_store = useSettingsStore();
        // モバイル回線向けの画質プロファイルを返す
        if (this.quality_profile_type === 'Cellular') {
            return {
                tv_streaming_quality: settings_store.settings.tv_streaming_quality_cellular,
                tv_data_saver_mode: settings_store.settings.tv_data_saver_mode_cellular,
                tv_low_latency_mode: settings_store.settings.tv_low_latency_mode_cellular,
                tv_24fps_mode: settings_store.settings.tv_24fps_mode_cellular,
                video_streaming_quality: settings_store.settings.video_streaming_quality_cellular,
                video_data_saver_mode: settings_store.settings.video_data_saver_mode_cellular,
                video_24fps_mode: settings_store.settings.video_24fps_mode_cellular,
                video_chase_playback_original_quality: settings_store.settings.video_chase_playback_original_quality,
            };
        // Wi-Fi 回線向けの画質プロファイルを返す
        } else {
            return {
                tv_streaming_quality: settings_store.settings.tv_streaming_quality,
                tv_data_saver_mode: settings_store.settings.tv_data_saver_mode,
                tv_low_latency_mode: settings_store.settings.tv_low_latency_mode,
                tv_24fps_mode: settings_store.settings.tv_24fps_mode,
                video_streaming_quality: settings_store.settings.video_streaming_quality,
                video_data_saver_mode: settings_store.settings.video_data_saver_mode,
                video_24fps_mode: settings_store.settings.video_24fps_mode,
                video_chase_playback_original_quality: settings_store.settings.video_chase_playback_original_quality,
            };
        }
    }


    /**
     * ライブ視聴: 許容する HTMLMediaElement の内部再生バッファの秒数
     */
    private get live_playback_buffer_seconds(): number {
        // 低遅延モードであれば低遅延向けの再生バッファを、そうでなければ通常の再生バッファ (秒単位)
        let live_playback_buffer_seconds = this.quality_profile.tv_low_latency_mode ?
            PlayerController.LIVE_PLAYBACK_BUFFER_SECONDS_LOW_LATENCY : PlayerController.LIVE_PLAYBACK_BUFFER_SECONDS;
        // Safari の Media Source Extensions API の実装はどうもバッファの揺らぎが大きい (?) ようなので、バッファ詰まり対策で
        // さらに 0.3 秒程度余裕を持たせる
        if (Utils.isSafari() === true) {
            live_playback_buffer_seconds += 0.3;
        }
        return live_playback_buffer_seconds;
    }


    /**
     * DPlayer と PlayerManager を初期化し、再生準備を行う
     */
    public async init(options: {
        default_quality: string | null;
        playback_rate: number | null;
        seek_seconds: number | null;
    } = {
        default_quality: null,
        playback_rate: null,
        seek_seconds: null,
    }): Promise<void> {
        const channels_store = useChannelsStore();
        const player_store = usePlayerStore();
        const settings_store = useSettingsStore();
        console.log('\u001b[31m[PlayerController] Initializing...');

        // 破棄済みかどうかのフラグを下ろす
        this.destroyed = false;
        this.is_live_startup_temporary_muted = false;
        this.is_offline_fallback_in_progress = false;

        // PlayerStore にプレイヤーを初期化したことを通知する
        // 実際にはこの時点ではプレイヤーの初期化は完了していないが、PlayerController.init() を実行したことが通知されることが重要
        // ライブ視聴かつザッピングを経てチャンネルが確定した場合、破棄を遅らせていた以前の PlayerController に紐づく
        // KeyboardShortcutManager がこのタイミングで破棄される
        player_store.is_player_initialized = true;

        // ブラウザが H.265 / HEVC の再生に対応していて、かつ通信節約モードが有効なとき、H.265 / HEVC で再生する
        let is_hevc_playback = false;
        if (PlayerUtils.isHEVCVideoSupported() &&
            ((this.playback_mode === 'Live' && this.quality_profile.tv_data_saver_mode === true) ||
             (this.playback_mode === 'Video' && this.quality_profile.video_data_saver_mode === true))) {
            is_hevc_playback = true;
        }

        // HEVC 10bit は通信節約モード中の対応環境にだけ透過的に要求する
        // MediaCapabilities で滑らかに再生できると判断できない場合は、通常の HEVC 8bit に留めて互換性を優先する
        const is_hevc_10bit_playback = is_hevc_playback === true && await PlayerUtils.isHEVC10bitVideoSupported();

        // ブラウザが MSE in Worker での H.265 / HEVC 再生に対応しているかどうか
        const is_hevc_video_supported_in_worker = await mpegts.supportWorkerForMSEH265Playback();

        // WebGL2 がサポートされていて、かつデバイスが自動デインタレースに対応していない場合は、
        // mpeg2toh264 で再生する際に YADIF Deinterlacer を有効にする
        // 万が一 decoder_deinterlace_probe_result がまだ取得できていない場合は、安全側に倒すために false が入る
        const is_yadif_enabled = is_yadif_supported === true &&
            decoder_deinterlace_probe_result?.deinterlaces !== true;

        // 文字スーパーの表示設定
        // ライブ視聴とビデオ視聴で設定キーが異なる
        const is_show_superimpose = this.playback_mode === 'Live' ?
            settings_store.settings.tv_show_superimpose : settings_store.settings.video_show_superimpose;

        // シーク秒数が指定されていない（初回ロード時）は、視聴履歴があればその位置から再生を開始する
        // なければ録画開始マージン + 2秒シークする
        // 2秒プラスしているのは、実際の放送波では EPG (EIT[p/f]) の変更より2〜4秒後に実際に番組が切り替わる場合が多いため
        // この誤差は放送局や TOT 精度によっておそらく異なるので、本編の最初が削れないように2秒のプラスに留めている
        // seek_seconds はこの後 DPlayer を初期化した後の初回シーク時に参照される
        let seek_seconds = options.seek_seconds;
        // URL で指定された再生位置から再生を始めるか (視聴履歴からの再開と区別し、続きからの通知を視聴履歴のときだけ出すため)
        let is_url_playback_position = false;
        if (seek_seconds === null) {
            if (this.playback_mode === 'Video') {
                const history = settings_store.settings.watched_history.find(
                    history => history.video_id === player_store.recorded_program.id
                );
                // URL で再生位置 (録画ファイルの先頭からの秒数) が指定されたときは、視聴履歴より優先してその位置から再生を開始する
                // キャプチャの「この場面から再生」などから使う
                const url_params = new URLSearchParams(window.location.search);
                const playback_position = Number(url_params.get('playback_position'));
                if (url_params.has('original_start')) {
                    seek_seconds = 0;
                    is_url_playback_position = true;
                } else if (url_params.has('playback_position') && Number.isFinite(playback_position)) {
                    seek_seconds = Math.max(0, playback_position);
                    is_url_playback_position = true;
                    console.log(`\u001b[31m[PlayerController] Seeking to ${seek_seconds} seconds. (URL Playback Position)`);
                } else if (history) {
                    seek_seconds = history.last_playback_position;
                    console.log(`\u001b[31m[PlayerController] Seeking to ${seek_seconds} seconds. (Watched History)`);
                } else {
                    seek_seconds = player_store.recorded_program.recording_start_margin + 2;
                    console.log(`\u001b[31m[PlayerController] Seeking to ${seek_seconds} seconds. (Recording Start Margin + 2)`);
                }
            } else {
                // ライブ再生時は使わない値だが、型エラー回避のために 0 を設定
                seek_seconds = 0;
            }
        }

        // 録画中は、開いた時点の保存済み末尾から安全余裕を差し引いた範囲までしか再生できない
        // 視聴履歴や URL で指定された位置がその範囲を超えている場合は、再生可能な末尾へ寄せる
        if (this.playback_mode === 'Video' && player_store.recorded_program.recorded_video.status === 'Recording') {
            const snapshot_duration = Math.max(player_store.recorded_program.recorded_video.duration - 12, 0);
            seek_seconds = Math.min(seek_seconds, snapshot_duration);
        }

        // この時点で LocalStorage に dplayer-danmaku-opacity キーが存在しなければ、コメントの透明度の既定値を設定する
        // DPlayer のデフォルトは 1.0 (全表示) だが映像が見づらくなるため、0.5 に設定する
        if (localStorage.getItem('dplayer-danmaku-opacity') === null) {
            localStorage.setItem('dplayer-danmaku-opacity', '0.5');
        }

        // CM 区間からハイライトマーカーを作成する
        // CM 区間の自動スキップは CMSkipManager が担当する
        // TODO: DPlayer のマーカー機能はまともに実装されていないため、将来的にはレコーダーのように CM 区間のシークバーを
        // 暗くして表示したい
        const highlights: Array<{text: string, time: number}> = [];
        this.chapter_boundaries = [];
        if (this.playback_mode === 'Video' && player_store.recorded_program?.recorded_video?.cm_sections) {
            const cm_sections = player_store.recorded_program.recorded_video.cm_sections;
            const videoDuration = player_store.recorded_program.recorded_video.duration;
            const endThreshold = videoDuration - 2;

            for (const section of cm_sections) {
                // CM 開始位置に「CM」マーカーを追加（動画終了2秒以内は除外）
                if (section.start_time <= endThreshold) {
                    highlights.push({
                        text: 'CM',
                        time: section.start_time
                    });
                }

                // CM 終了位置に「本編」マーカーを追加（動画終了2秒以内は除外）
                if (section.end_time <= endThreshold) {
                    highlights.push({
                        text: '本編',
                        time: section.end_time
                    });
                }
            }
            console.log('\u001b[31m[PlayerController] Added CM section markers:', highlights);

            // チャプター (CM の境目) の位置を、シークバー上のマーカーと同じ位置で保持する
            this.chapter_boundaries = [...new Set(highlights.map((highlight) => highlight.time))].sort((a, b) => a - b);
        }

        // DPlayer が mpegts.js / hls.js / mpeg2toh264 を検出できるように、実行時ライブラリを window 直下へ公開する
        (window as any).mpegts = mpegts;
        (window as any).Hls = Hls;
        Object.assign(window, {mpeg2toh264: {Mpeg2TsPlayer, Deinterlacer}});

        // DPlayer を初期化
        this.player = new DPlayer({
            // DPlayer を配置する要素
            container: document.querySelector<HTMLDivElement>('.watch-player__dplayer')!,
            // テーマカラー
            theme: '#E64F97',
            // 言語 (日本語固定)
            lang: 'ja-jp',
            // ライブモード (ビデオ視聴では無効)
            live: this.playback_mode === 'Live' ? true : false,
            // ライブモードで同期する際の最小バッファサイズ
            liveSyncMinBufferSize: this.live_playback_buffer_seconds - 0.1,
            // ループ再生 (ライブ視聴では無効)
            // 録画中はスナップショットの末尾で止め、続きが保存されていれば再読み込みして再生を続ける
            loop: this.playback_mode === 'Live' || player_store.recorded_program.recorded_video.status === 'Recording' ? false : true,
            // 自動再生
            autoplay: true,
            // AirPlay 機能 (うまく動かないため無効化)
            airplay: false,
            // ショートカットキー（こちらで制御するため無効化）
            hotkey: false,
            // スクリーンショット (こちらで制御するため無効化)
            screenshot: false,
            // CORS を有効化
            crossOrigin: 'anonymous',
            // 音量の初期値
            volume: 1.0,
            // 再生速度の設定 (x1.1 を追加)
            playbackSpeed: [0.25, 0.5, 0.75, 1, 1.1, 1.25, 1.5, 1.75, 2],
            // シークバー上のハイライトマーカー（CM区間など）
            highlight: highlights.length > 0 ? highlights : undefined,

            // 動画の設定
            video: (() => {
                // 画質リスト
                const qualities: DPlayerType.VideoQuality[] = [];
                // H.265 / HEVC 再生時のみ、API に渡す画質の末尾に -hevc を付ける
                const hevc_suffix = is_hevc_playback === true ? '-hevc' : '';
                // -10bit や -24fps は品質名の末尾に付けて API パスに含める
                // 録画再生では session_id が同じでも画質が違うリクエストはサーバー側でエラーになる
                const build_api_quality = (quality_name: Exclude<LiveStreamingQuality | VideoStreamingQuality, 'original'>): string => {
                    let api_quality = `${quality_name}${hevc_suffix}`;
                    if (is_hevc_10bit_playback === true) {
                        api_quality += '-10bit';
                    }
                    if (
                        quality_name !== '1080p-60fps' &&
                        (
                            this.playback_mode === 'Live' ?
                                this.quality_profile.tv_24fps_mode :
                                this.quality_profile.video_24fps_mode
                        ) === true
                    ) {
                        api_quality += '-24fps';
                    }
                    return api_quality;
                };

                // ライブ視聴: チャンネル情報がセットされているはず
                if (this.playback_mode === 'Live') {
                    // ライブストリーミング API のベース URL
                    const streaming_api_base_url = `${Utils.api_base_url}/streams/live/${channels_store.channel.current.display_channel_id}`;
                    // ラジオチャンネルの場合
                    // API が受け付ける画質の値は通常のチャンネルと同じだが (手抜き…)、実際の画質は 48KHz/192kbps で固定される
                    // ラジオチャンネルの場合は、1080p と渡しても 48kHz/192kbps 固定の音声だけの MPEG-TS が配信される
                    if (channels_store.channel.current.is_radiochannel === true) {
                        qualities.push({
                            name: '48kHz/192kbps',
                            type: 'mpegts',
                            url: `${streaming_api_base_url}/1080p/mpegts`,
                        });
                    // 通常のチャンネルの場合
                    } else {
                        // mpeg2toh264 によるオリジナル画質は常に画質リストの先頭に追加する
                        qualities.push({
                            name: 'Original (MPEG-2)',
                            type: 'mpeg2toh264',
                            url: `${streaming_api_base_url}/original/mpegts`,
                        });
                        // 画質リストを作成
                        for (const quality_name of LIVE_STREAMING_QUALITIES) {
                            qualities.push({
                                // 1080p-60fps のみ、見栄えの観点から表示上 "1080p (60fps)" と表示する
                                name: quality_name === '1080p-60fps' ? '1080p (60fps)' : quality_name,
                                type: 'mpegts',
                                url: `${streaming_api_base_url}/${build_api_quality(quality_name)}/mpegts`,
                            });
                        }
                    }
                    // デフォルトの画質
                    let default_quality: string;
                    // デフォルト画質に original が指定されている場合、ラジオチャンネルを除きデフォルト画質を "Original (MPEG-2)" に設定する
                    if (this.quality_profile.tv_streaming_quality === 'original') {
                        // ラジオチャンネルは mpeg2toh264 に対応していないため、1080p 固定 (実際には映像エンコードは行われない)
                        default_quality = channels_store.channel.current.is_radiochannel === true ? '1080p' : 'Original (MPEG-2)';
                    } else {
                        // DPlayer は表示名と完全一致する画質を選ぶため、1080p-60fps のみ表示名へ変換する
                        default_quality = this.quality_profile.tv_streaming_quality === '1080p-60fps' ?
                            '1080p (60fps)' : this.quality_profile.tv_streaming_quality;
                    }
                    if (options.default_quality !== null) {
                        // PlayerController.init() のオプションでデフォルト画質が指定されている場合は
                        // 画質プロファイルに記載の画質ではなく、指定された（前回再生時の）画質を使ってレジュームする
                        default_quality = options.default_quality;
                    }
                    // ラジオチャンネルのみ常に 48KHz/192kbps に固定する
                    if (channels_store.channel.current.is_radiochannel) {
                        default_quality = '48kHz/192kbps';
                    }
                    return {
                        quality: qualities,
                        defaultQuality: default_quality,
                    };

                // ビデオ視聴: 録画番組情報がセットされているはず
                } else {
                    // オフライン保存では保存済みの1画質だけを hls.js へ渡し、通常の配信セッションを一切作らない
                    if (player_store.is_offline_playback === true && player_store.offline_video !== null) {
                        const offlineQualityName = `オフライン保存 (${OfflineVideos.formatQualityLabel(player_store.offline_video.quality)})`;
                        const tileInfo = player_store.recorded_program.recorded_video.thumbnail_info?.tile ?? null;
                        // オリジナル画質 (HEVC) は hls.js が TS 内の H.265 を扱えないため、
                        // 保存セグメントを連結した仮想 TS ファイルを mpegts.js で再生する
                        const is_offline_original = player_store.offline_video.quality === 'original';
                        return {
                            quality: [{
                                name: offlineQualityName,
                                type: is_offline_original === true ? 'mpegts' : 'hls',
                                url: is_offline_original === true
                                    ? OfflineVideos.getOriginalURL(player_store.offline_video)
                                    : OfflineVideos.getPlaylistURL(player_store.offline_video),
                            }],
                            defaultQuality: offlineQualityName,
                            thumbnails: tileInfo !== null ? {
                                url: OfflineVideos.getAssetURL(player_store.offline_video, 'thumbnail-tiled.webp'),
                                totalCount: tileInfo.total_tiles,
                                width: tileInfo.tile_width,
                                height: tileInfo.tile_height,
                                columnCount: tileInfo.column_count,
                            } : undefined,
                        };
                    }

                    // ビデオストリーミング API のベース URL
                    const streaming_api_base_url = `${Utils.api_base_url}/streams/video/${player_store.recorded_program.id}`;
                    // MPEG-TS コンテナの映像はオリジナル画質を利用可能とする
                    // MPEG-2 は mpeg2toh264、H.264/H.265 は mpegts.js でそのまま再生する
                    // 録画中も、保存済み範囲だけを配信するスナップショットとして再生できる (終端は録画の進行に合わせて伸びる)
                    const recorded_video = player_store.recorded_program.recorded_video;
                    // H.265 はブラウザが HEVC の MSE 再生に対応している場合のみ利用可能とする
                    const is_hevc_mse_supported = PlayerUtils.isHEVCVideoSupported();
                    const is_original_quality_available = (
                        recorded_video.container_format === 'MPEG-TS' &&
                        (recorded_video.video_codec === 'MPEG-2' ||
                         recorded_video.video_codec === 'H.264' ||
                         (recorded_video.video_codec === 'H.265' && is_hevc_mse_supported === true))
                    );
                    const original_quality_name = recorded_video.video_codec === 'H.265' ? 'Original (HEVC)'
                        : recorded_video.video_codec === 'H.264' ? 'Original (H.264)'
                            : 'Original (MPEG-2)';
                    if (is_original_quality_available === true) {
                        // オリジナル画質は常に画質リストの先頭に追加する
                        // 録画中はスナップショットセッション ID を付ける
                        // サーバー側でセッションごとに終端位置を保持し、録画が進むたびに全体サイズを伸ばしていく
                        const original_start = Number(new URLSearchParams(window.location.search).get('original_start') ?? 0);
                        const start_byte = original_start > 0 && recorded_video.duration > 0
                            ? Math.floor(recorded_video.file_size * original_start / recorded_video.duration) : 0;
                        const original_audio = new URLSearchParams(window.location.search).get('original_audio') === 'secondary' ? 'audio=secondary' : '';
                        const original_quality_url = recorded_video.status === 'Recording'
                            ? `${Utils.api_base_url}/videos/${player_store.recorded_program.id}/download?snapshot_session=${crypto.randomUUID().split('-')[0]}`
                            : `${Utils.api_base_url}/videos/${player_store.recorded_program.id}/download?${[original_start > 0 ? `start_seconds=${Math.floor(original_start)}` : '', original_audio].filter(Boolean).join('&')}`;
                        qualities.push({
                            name: original_quality_name,
                            type: recorded_video.video_codec === 'MPEG-2' ? 'mpeg2toh264' : 'mpegts',
                            url: original_quality_url,
                        });
                    }
                    // 画質リストを作成
                    for (const quality_name of VIDEO_STREAMING_QUALITIES) {
                        // 画質ごとに異なるセッション ID を生成 (セッション ID は UUID の - で区切って一番左側のみを使う)
                        const session_id = crypto.randomUUID().split('-')[0];
                        // 画質設定を追加
                        qualities.push({
                            // 1080p-60fps のみ、見栄えの観点から表示上 "1080p (60fps)" と表示する
                            name: quality_name === '1080p-60fps' ? '1080p (60fps)' : quality_name,
                            type: 'hls',
                            url: `${streaming_api_base_url}/${build_api_quality(quality_name)}/playlist?session_id=${session_id}&type=master`,
                        });
                    }
                    // 録画ファイルのコンテナ・コーデック非対応などでオリジナル画質での再生ができない場合、
                    // 24fps モードがオンであれば 24fps で再生できる 1080p 、それ以外は最高画質でヌルヌルな 1080p (60fps) をデフォルト画質とする
                    const original_quality_fallback = this.quality_profile.video_24fps_mode === true ? '1080p' : '1080p (60fps)';
                    // デフォルトの画質
                    // ビデオ視聴時はラジオは考慮しない
                    let default_quality: string;
                    // デフォルト画質に original が指定されている場合、非対応の録画番組を除き、デフォルト画質をオリジナル画質に設定する
                    if (this.quality_profile.video_streaming_quality === 'original') {
                        default_quality = is_original_quality_available === true ? original_quality_name : original_quality_fallback;
                    } else {
                        // DPlayer は表示名と完全一致する画質を選ぶため、1080p-60fps のみ表示名へ変換する
                        default_quality = this.quality_profile.video_streaming_quality === '1080p-60fps' ?
                            '1080p (60fps)' : this.quality_profile.video_streaming_quality;
                    }
                    // 追いかけ再生では、設定がオンであればデフォルト画質によらずオリジナル画質で再生を開始する
                    // プレイヤーの再起動時 (options.default_quality 指定時) は、再生中の画質をそのまま引き継ぐ
                    if (options.default_quality === null &&
                        recorded_video.status === 'Recording' &&
                        is_original_quality_available === true &&
                        this.quality_profile.video_chase_playback_original_quality === true) {
                        default_quality = original_quality_name;
                    }
                    if (options.default_quality !== null) {
                        // PlayerController.init() のオプションでデフォルト画質が指定されている場合は
                        // 画質プロファイルに記載の画質ではなく、指定された（前回再生時の）画質を使ってレジュームする
                        if (options.default_quality.startsWith('Original (') && is_original_quality_available === false) {
                            // 明示的にオリジナル画質がデフォルト画質として指定されているが非対応の録画番組のとき、
                            // 通常の（内部的に再エンコードを挟む）最高画質に切り替える
                            default_quality = original_quality_fallback;
                        } else {
                            default_quality = options.default_quality;
                        }
                    }

                    const tile_info = player_store.recorded_program.recorded_video.thumbnail_info?.tile ?? null;
                    return {
                        quality: qualities,
                        defaultQuality: default_quality,
                        // 録画中はシークバー用サムネイルがまだ生成されていないため、デフォルト画像をタイルとして表示しない
                        thumbnails: recorded_video.status === 'Recording' ? undefined : tile_info !== null ? {
                            url: `${Utils.api_base_url}/videos/${player_store.recorded_program.id}/thumbnail/tiled`,
                            totalCount: tile_info.total_tiles,
                            width: tile_info.tile_width,
                            height: tile_info.tile_height,
                            columnCount: tile_info.column_count,
                        } : {
                            url: `${Utils.api_base_url}/videos/${player_store.recorded_program.id}/thumbnail/tiled`,
                            totalCount: (() => {
                                // 以下のロジックは server/app/metadata/ThumbnailGenerator.py の旧仕様と同一
                                // 録画番組の長さ (分単位で切り捨て)
                                const duration_min = Math.floor(player_store.recorded_program.recorded_video.duration / 60);
                                // 基準となる動画の長さ (30分)
                                const BASE_DURATION_MIN = 30;
                                // 基準となる間隔 (5秒)
                                const BASE_INTERVAL_SEC = 5.0;
                                // 最大間隔 (30秒)
                                const MAX_INTERVAL_SEC = 30.0;
                                let interval: number;
                                // 30分以下は一律5秒間隔
                                if (duration_min <= BASE_DURATION_MIN) {
                                    interval = BASE_INTERVAL_SEC;
                                } else {
                                    // 30分超の場合は対数関数的に増加を抑制
                                    // duration_ratio = 2 (1時間) の時に、increase_ratio が約1.5になるように調整
                                    const duration_ratio = duration_min / BASE_DURATION_MIN;
                                    // log(1 + x) の代わりに log(1 + x/2) を使うことで、1時間の時に1.5倍程度になるよう調整
                                    interval = Math.min(
                                        MAX_INTERVAL_SEC,
                                        BASE_INTERVAL_SEC * duration_ratio / Math.log2(1 + duration_ratio/2)
                                    );
                                }
                                return Math.max(
                                    1,
                                    Math.ceil(player_store.recorded_program.recorded_video.duration / interval),
                                );
                            })(),
                            width: 480,  // サムネイルの幅
                            height: 270,  // サムネイルの高さ
                            columnCount: 34,  // サムネイルの列数
                        }
                    };
                }
            })(),

            // コメントの設定
            danmaku: {
                // コメントするユーザー名: 便宜上 KonomiTV に固定 (実際には利用されない)
                user: 'KonomiTV',
                // コメントの流れる速度
                speedRate: settings_store.settings.comment_speed_rate,
                // コメントのフォントサイズ
                fontSize: settings_store.settings.comment_font_size,
                // コメント送信後にコメントフォームを閉じるかどうか
                closeCommentFormAfterSend: settings_store.settings.close_comment_form_after_sending,
            },

            // コメント API バックエンドの設定
            apiBackend: {
                // コメント取得時
                read: async (options) => {
                    if (this.playback_mode === 'Live') {
                        // ライブ視聴: 空の配列を返す
                        // ライブ視聴では LiveCommentManager 側でリアルタイムにコメントを受信して直接描画するため、ここでは一旦コメント0件として認識させる
                        options.success([]);
                    } else {
                        // ビデオ視聴: 過去ログコメントを取得して返す
                        // オフライン保存では保存時点の実況コメントを読み、通常再生では従来の API を利用する
                        let jikkyo_comments: IJikkyoComments;
                        if (player_store.is_offline_playback === true && player_store.offline_video !== null) {
                            const empty_jikkyo_comments: IJikkyoComments = {
                                is_success: true,
                                comments: [],
                                detail: '保存時点の過去ログコメントはありません。',
                                fetched_until_time: null,
                                jikkyo_channel_id: null,
                            };
                            try {
                                const response = await fetch(OfflineVideos.getAssetURL(player_store.offline_video, 'jikkyo.json'));
                                const saved_jikkyo_comments = response.ok === true ? await response.json() as unknown : null;

                                // 保存データが破損していても後続のコメント変換で例外を起こさず、コメントなしで再生を続ける
                                if (saved_jikkyo_comments !== null && typeof saved_jikkyo_comments === 'object' &&
                                    'is_success' in saved_jikkyo_comments && typeof saved_jikkyo_comments.is_success === 'boolean' &&
                                    'detail' in saved_jikkyo_comments && typeof saved_jikkyo_comments.detail === 'string' &&
                                    'comments' in saved_jikkyo_comments && Array.isArray(saved_jikkyo_comments.comments) &&
                                    saved_jikkyo_comments.comments.every(comment => comment !== null && typeof comment === 'object' &&
                                        typeof comment.time === 'number' && ['top', 'right', 'bottom'].includes(comment.type) &&
                                        ['big', 'medium', 'small'].includes(comment.size) && typeof comment.color === 'string' &&
                                        typeof comment.author === 'string' && typeof comment.text === 'string')) {
                                    jikkyo_comments = saved_jikkyo_comments as IJikkyoComments;
                                } else {
                                    jikkyo_comments = empty_jikkyo_comments;
                                }
                            } catch (error) {
                                // 付随データの欠損でプレイヤー初期化を止めず、コメントなしの保存映像として再生を続ける
                                console.warn('\u001b[31m[PlayerController] Failed to read the saved jikkyo comments:', error);
                                jikkyo_comments = empty_jikkyo_comments;
                            }
                        } else {
                            jikkyo_comments = await Videos.fetchVideoJikkyoComments(player_store.recorded_program.id);
                        }
                        // 追いかけ再生中は、録画が進むにつれて増えるコメントを定期的に差分取得して追加する
                        // 開いた時点までのコメントしか取得していないと、その先の再生でコメントが表示されなくなる
                        const start_chase_comment_fetch = (initial_comments: IJikkyoComments) => {
                            const recording_start_time = player_store.recorded_program.recorded_video.recording_start_time!;
                            const recording_start_epoch = dayjs(recording_start_time).unix();
                            const video_id = player_store.recorded_program.id;
                            // 過去ログ API の反映遅れで開いた時点の末尾付近が欠けているため、
                            // 差分取得は最後に取得できたコメントの時刻から開始して欠けを埋め直す
                            let fetched_until_time = initial_comments.comments.length > 0
                                ? initial_comments.comments[initial_comments.comments.length - 1].time
                                : initial_comments.fetched_until_time!;
                            let next_comment_id = initial_comments.comments.length;

                            // NicojCatch の vpos と NX-Jikkyo の date_usec では小数秒が異なるため、秒単位で同じコメントを照合する
                            const comment_key = (epoch: number, author: string, text: string): string =>
                                `${Math.floor(epoch)}|${author.replace('nicolive:', '')}|${text}`;
                            const known_comment_keys = new Set(initial_comments.comments.map((comment) =>
                                comment_key(recording_start_epoch + comment.time, comment.author, comment.text)));

                            // 新しいコメントを時刻順に保ちながらプレイヤーとコメントリストへ追加する
                            const append_comments = (new_comments: IJikkyoComments['comments']) => {
                                const unique_comments = new_comments
                                    .filter((comment) => {
                                        const key = comment_key(recording_start_epoch + comment.time, comment.author, comment.text);
                                        if (known_comment_keys.has(key)) return false;
                                        known_comment_keys.add(key);
                                        return true;
                                    })
                                    .sort((a, b) => a.time - b.time);
                                if (unique_comments.length === 0 || this.player === null) return;
                                const danmaku_comments = unique_comments.map((comment) => ({
                                    ...comment,
                                    time: comment.time - this.getOriginalPlaybackStart(),
                                }));
                                // DPlayer のコメント配列は時刻順であることが前提のため、挿入位置を探して差し込む
                                const dan = this.player.danmaku!.dan;
                                if (dan.length === 0 || danmaku_comments[0].time >= dan[dan.length - 1].time) {
                                    // 末尾への追加が大半のため、コメントが多い場合でも固まらないよう一括で追加する
                                    dan.push(...danmaku_comments);
                                } else {
                                    for (const comment of danmaku_comments) {
                                        let insert_index = dan.length;
                                        while (insert_index > 0 && dan[insert_index - 1].time > comment.time) insert_index--;
                                        dan.splice(insert_index, 0, comment);
                                    }
                                }
                                player_store.event_emitter.emit('CommentReceived', {
                                    is_initial_comments: false,
                                    comments: unique_comments.map((comment) => ({
                                        id: next_comment_id++,
                                        text: comment.text,
                                        time: Utils.apply28HourClock(dayjs(recording_start_time).add(comment.time, 'seconds').format('MM/DD HH:mm:ss')),
                                        playback_position: comment.time,
                                        user_id: comment.author,
                                        premium: null,
                                        my_post: false,
                                    })),
                                });
                                console.log(`\u001b[31m[PlayerController] Appended ${unique_comments.length} jikkyo comments.`);
                            };

                            // NX-Jikkyo へ先行接続し、リアルタイムコメントをバッファへ保持する
                            // 過去ログ API は放送から数分遅れて反映されるため、その遅れ分をここで埋める
                            const buffered_comments: IJikkyoComments['comments'] = [];
                            let watch_session: WebSocket | null = null;
                            let comment_session: WebSocket | null = null;
                            const close_sessions = () => {
                                watch_session?.close();
                                comment_session?.close();
                                watch_session = null;
                                comment_session = null;
                                this.chase_comment_close_sessions = null;
                            };
                            this.chase_comment_close_sessions = close_sessions;
                            if (initial_comments.jikkyo_channel_id !== null && initial_comments.is_local_log !== true) {
                                watch_session = new WebSocket(
                                    `wss://nx-jikkyo.tsukumijima.net/api/v1/channels/${initial_comments.jikkyo_channel_id}/ws/watch`);
                                watch_session.addEventListener('open', () => {
                                    watch_session?.send(JSON.stringify({
                                        type: 'startWatching',
                                        data: {stream: {quality: 'abr', protocol: 'hls', latency: 'low', chasePlay: false},
                                            room: {protocol: 'webSocket', commentable: true}, reconnect: false},
                                    }));
                                });
                                watch_session.addEventListener('message', (event) => {
                                    const message = JSON.parse(event.data as string);
                                    if (message.type === 'ping') {
                                        watch_session?.send(JSON.stringify({type: 'pong'}));
                                    } else if (message.type === 'seat') {
                                        const keep_interval = window.setInterval(() => {
                                            if (watch_session?.readyState === WebSocket.OPEN) {
                                                watch_session.send(JSON.stringify({type: 'keepSeat'}));
                                            } else {
                                                window.clearInterval(keep_interval);
                                            }
                                        }, message.data.keepIntervalSec * 1000);
                                    } else if (message.type === 'room' && comment_session === null) {
                                        comment_session = new WebSocket(message.data.messageServer.uri);
                                        comment_session.addEventListener('open', () => {
                                            comment_session?.send(JSON.stringify([
                                                {ping: {content: 'rs:0'}},
                                                {ping: {content: 'ps:0'}},
                                                {thread: {version: '20061206', thread: message.data.threadId,
                                                    threadkey: message.data.yourPostKey ?? null, user_id: '', res_from: -10000}},
                                                {ping: {content: 'pf:0'}},
                                                {ping: {content: 'rf:0'}},
                                            ]));
                                        });
                                        comment_session.addEventListener('message', (comment_event) => {
                                            const chat = JSON.parse(comment_event.data as string).chat;
                                            if (chat === undefined || typeof chat.content !== 'string' || chat.content === '' ||
                                                chat.deleted === 1 || chat.content.startsWith('/')) return;
                                            const {color, position, size} = CommentUtils.parseCommentCommand(chat.mail);
                                            if (CommentUtils.isMutedComment(chat.content, chat.user_id ?? '', color, position, size,
                                                chat.premium ?? null)) return;
                                            const epoch = Number(chat.date) + Number(chat.date_usec ?? 0) / 1000000;
                                            if (epoch < recording_start_epoch) return;
                                            buffered_comments.push({
                                                time: epoch - recording_start_epoch,
                                                type: position,
                                                size: size,
                                                color: color,
                                                author: chat.user_id ?? '',
                                                text: chat.content,
                                            });
                                        });
                                    }
                                });
                            }

                            // バッファ済みコメントのうち、再生位置の少し先までの分を定期的に解放する
                            // 過去ログ API の差分取得も併用し、先行取得で取りこぼした分を補う
                            let tick_count = 0;
                            this.chase_comment_interval_timer_cancel = Utils.setIntervalInWorker(async () => {
                                if (this.destroyed === true || this.player === null ||
                                    player_store.recorded_program.id !== video_id) {
                                    close_sessions();
                                    return;
                                }
                                tick_count++;
                                const release_until = this.player.video.currentTime + 180;
                                // コメントが多い番組で一括追加が固まらないよう、1回に解放する件数を制限する
                                const releasing = buffered_comments
                                    .filter((comment) => comment.time <= release_until)
                                    .sort((a, b) => a.time - b.time)
                                    .slice(0, 500);
                                const released_set = new Set(releasing);
                                buffered_comments.splice(0, buffered_comments.length,
                                    ...buffered_comments.filter((comment) => released_set.has(comment) === false));
                                append_comments(releasing);

                                // 30秒ごとに過去ログ API の差分取得と録画完了チェックを行う
                                if (tick_count % 6 !== 0) return;
                                const additional_comments = await Videos.fetchVideoJikkyoComments(
                                    video_id, fetched_until_time, false);
                                const is_destroyed = (): boolean => this.destroyed;
                                if (is_destroyed() === true || this.player === null ||
                                    player_store.recorded_program.id !== video_id) {
                                    close_sessions();
                                    return;
                                }
                                if (additional_comments.is_success === true &&
                                    additional_comments.fetched_until_time !== null) {
                                    // 反映遅れ分が埋まるまで差分取得を繰り返せるよう、
                                    // 取得済み位置は実際に取得できた最後のコメントの時刻までしか進めない
                                    if (additional_comments.comments.length > 0) {
                                        fetched_until_time = Math.max(fetched_until_time,
                                            additional_comments.comments[additional_comments.comments.length - 1].time);
                                    }
                                    append_comments(additional_comments.comments.filter(
                                        (comment) => comment.time <= release_until));
                                    // 再生位置より先の分はバッファへ戻し、追いついたら解放する
                                    buffered_comments.push(...additional_comments.comments.filter(
                                        (comment) => comment.time > release_until));
                                }
                                // 録画が完了していたら、最後の差分取得をもって定期取得を終了する
                                const latest_recorded_program = await Videos.fetchVideo(video_id);
                                if (latest_recorded_program !== null &&
                                    latest_recorded_program.recorded_video.status !== 'Recording' &&
                                    this.chase_comment_interval_timer_cancel !== null) {
                                    // 残りのバッファも全て解放してから終了する
                                    append_comments(buffered_comments.splice(0));
                                    close_sessions();
                                    this.chase_comment_interval_timer_cancel();
                                    this.chase_comment_interval_timer_cancel = null;
                                }
                            }, 5 * 1000);
                        };

                        if (jikkyo_comments.is_success === false) {
                            // 取得に失敗した場合はコメントリストにエラーメッセージを表示する
                            // ただし「この録画番組の過去ログコメントは存在しないか、現在取得中です。」の場合はエラー扱いしない
                            player_store.video_comment_init_failed_message = jikkyo_comments.detail;
                            if (jikkyo_comments.detail !== 'この録画番組の過去ログコメントは存在しないか、現在取得中です。') {
                                options.error(jikkyo_comments.detail);
                            } else {
                                options.success([]);
                                // 開いた時点でコメントがまだなくても、録画中は後から増えるコメントを差分取得する
                                if (player_store.recorded_program.recorded_video.status === 'Recording' &&
                                    player_store.is_offline_playback === false &&
                                    jikkyo_comments.fetched_until_time !== null) {
                                    start_chase_comment_fetch(jikkyo_comments);
                                }
                            }
                        } else {
                            // 過去ログコメントを取得できているということは、recording_start_time は null ではないはず
                            const recording_start_time = player_store.recorded_program.recorded_video.recording_start_time!;
                            // コメントリストに取得した過去ログコメントを送る
                            // コメ番は重複している可能性がないとも言い切れないので、別途連番を振る
                            let count = 0;
                            player_store.event_emitter.emit('CommentReceived', {
                                is_initial_comments: true,
                                comments: jikkyo_comments.comments.map((comment) => ({
                                    id: count++,
                                    text: comment.text,
                                    time: Utils.apply28HourClock(dayjs(recording_start_time).add(comment.time, 'seconds').format('MM/DD HH:mm:ss')),
                                    playback_position: comment.time,
                                    user_id: comment.author,
                                    premium: null,
                                    my_post: false,
                                })),
                            });
                            options.success(jikkyo_comments.comments);

                            if (player_store.recorded_program.recorded_video.status === 'Recording' &&
                                player_store.is_offline_playback === false &&
                                jikkyo_comments.fetched_until_time !== null) {
                                start_chase_comment_fetch(jikkyo_comments);
                            }
                        }
                        // コメント表示をシーク状態に同期する
                        // ここでシークしておかないと、DPlayer の初期化直後にシークした際にシーク位置より前のコメントが一斉に描画されてしまう
                        this.player!.danmaku!.seek();
                        // コメントリストもシークバーに合わせてスクロールさせておく（コメントリストコンポーネントに通知）
                        // この時点ではまだ映像の読み込みが完了していない可能性が高いので、currentTime がまだ 0 か非数の場合は seek_seconds をそのまま使う
                        let comment_seek_seconds = this.getPlaybackPosition(this.player!.video.currentTime);
                        if (comment_seek_seconds === this.getOriginalPlaybackStart() || isNaN(comment_seek_seconds)) {
                            comment_seek_seconds = this.getPlaybackPosition(seek_seconds);
                        }
                        await Utils.sleep(0.1);  // 仮想スクローラーの準備ができるまで少し待つ
                        player_store.event_emitter.emit('PlaybackPositionChanged', {
                            playback_position: comment_seek_seconds,
                        });
                        console.log(`\u001b[31m[PlayerController] Comment list seeking to ${comment_seek_seconds} seconds.`);
                    }
                },
                // コメント送信時
                send: async (options) => {
                    if (this.playback_mode === 'Live') {
                        // ライブ視聴: コメントを送信する
                        // PlayerManager に登録されているはずの LiveCommentManager を探し、コメントを送信する
                        for (const player_manager of this.player_managers) {
                            if (player_manager instanceof LiveCommentManager) {
                                player_manager.sendComment(options);  // options.success() は LiveCommentManager 側で呼ばれる
                                return;
                            }
                        }
                    } else {
                        // ビデオ視聴: 過去ログにはコメントできないのでエラーを返す
                        options.error('録画番組にはコメントできません。');
                    }
                },
            },

            // 字幕の設定
            subtitle: {
                type: 'aribb24',  // aribb24.js を有効化
            },

            // 再生プラグインの設定
            pluginOptions: {
                // mpeg2toh264
                mpeg2toh264: {
                    // 対応ブラウザでは変換処理と MediaSource を Web Worker 内へまとめ、メインスレッドの描画負荷から分離する
                    mediaSource: 'auto',
                    // MPEG-2 を直接デコードできるブラウザ環境…もあるらしいがデインタレースができるかは不明なため、パススルーモードは使わない
                    passthrough: false,
                    // 放送波の音声はもともと音量が小さく、通常の画質ではエンコード時に volume=2.0 で音量を2倍にしている
                    // オリジナル画質でも同じ音量で聞こえるよう、AAC の各チャンネルの global_gain を書き換えて再エンコードなしで音量を上げる
                    // 1段階あたり 2^(1/4) 倍 (約 1.5dB) なので、4段階でちょうど2倍になる
                    audioGainSteps: 4,
                    // 5.1ch はステレオで聞くとセンター・サラウンドが前方の左右に足し込まれ、同じ2倍でも音割れしやすい
                    // 通常の画質の FFmpeg の AAC エンコーダーは音割れしそうな箇所の音量を自動で抑えるが、global_gain の書き換えにはその処理がない
                    // 実録画で比べた結果、3段階 (約 1.68 倍) が通常の画質とほぼ同じ音量かつ音割れも同程度に収まったため、5.1ch はこちらを使う
                    surroundAudioGainSteps: 3,
                    // ライブ放送では選択中のサービスを明示する (tsreadex がすでに選択してくれているが念のため)
                    // 録画再生では、DB に記録済みのサービス ID がある場合だけ指定する
                    serviceId: this.playback_mode === 'Live' ?
                        channels_store.channel.current.service_id : player_store.recorded_program.service_id ?? undefined,
                    // デコーダーが自動でデインタレースしてくれない端末だけ、YADIF Deinterlacer を通した Canvas を実際の表示映像として利用する
                    // TODO: Document Picture-in-Picture API に対応した環境では問題ないが、Picture-in-Picture API のみに対応した環境、
                    // かつデコーダーが自動でデインタレースしてくれない環境では、Picture-in-Picture するとインタレ未解除の映像が
                    // ミニプレイヤーで表示されると思われるが、技術的に改善が難しいのと、ミニプレイヤーならジャギ気にならんやろと言うことで当面仕様とする
                    deinterlace: is_yadif_enabled,
                    deinterlacer: is_yadif_enabled === true ? (video: HTMLVideoElement) => {
                        // PinP 内の画質切り替えでも、最初のフレーム通知は閉じられない元画面の Document で登録する
                        const document_pip_manager = this.player_managers.find((manager) => manager instanceof DocumentPiPManager);
                        document_pip_manager?.prepareVideoElement(video);
                        return new Deinterlacer(video, {
                            // 常に MPEG-2 60i 映像を 60fps でぬるぬる再生する
                            doubleRate: true,
                            // 24fps モードがオンの場合のみ、実写区間では 60fps でぬるぬる描画しつつ、
                            // 映画・アニメなど 24fps で制作された映像を自動検出し、余分なフレームを間引いて本来の動きに近づける
                            film: this.playback_mode === 'Live' ? this.quality_profile.tv_24fps_mode : this.quality_profile.video_24fps_mode,
                        });
                    } : undefined,
                },
                // mpegts.js
                mpegts: {
                    // VOD シークに必要な全体の長さとファイルサイズを mpegts.js へ渡す
                    // これがないと読み込み済み範囲までしかシークできない
                    mediaDataSource: this.playback_mode === 'Video' ? {
                        type: 'mpegts',
                        duration: player_store.recorded_program.recorded_video.duration * 1000,
                        filesize: player_store.recorded_program.recorded_video.file_size,
                    } : undefined,
                    config: {
                        // Web Worker を有効にする
                        enableWorker: true,
                        // Media Source Extensions API 向けの Web Worker を有効にする
                        // メインスレッドから再生処理を分離することで、低スペック端末で DOM 描画の遅延が影響して映像再生が詰まる問題が解消される
                        // MSE in Worker が使えない環境では自動的に mpegts.js 側でフォールバックされるため、基本的に true を設定する
                        // ただし Windows 版 Microsoft Edge では MSE in Worker 有効時のみ H.265 / HEVC 再生が動作しないため、この場合のみ無効化する
                        enableWorkerForMSE: ((is_hevc_playback === true ||
                            (this.playback_mode === 'Video' &&
                             player_store.recorded_program.recorded_video.video_codec === 'H.265')) &&
                            is_hevc_video_supported_in_worker === false) ? false : true,
                        // HEVC オリジナル再生は字幕 PES の解析開始を早めるため、初期バッファを 256KB に抑える
                        // それ以外は再生開始時の安定性を優先し、初期バッファを 2048KB にする
                        enableStashBuffer: true,
                        stashInitialSize: this.playback_mode === 'Video' &&
                            player_store.recorded_program.recorded_video.container_format === 'MPEG-TS' &&
                            player_store.recorded_program.recorded_video.video_codec === 'H.265'
                            ? 256 * 1024 : Math.floor(2048 * 1024),
                        // HTMLMediaElement の内部バッファによるライブストリームの遅延を追跡する
                        // liveBufferLatencyChasing と異なり、いきなり再生時間をスキップするのではなく、
                        // 再生速度を少しだけ上げることで再生を途切れさせることなく遅延を追跡する
                        liveSync: this.quality_profile.tv_low_latency_mode,
                        // 許容する HTMLMediaElement の内部バッファの最大値 (秒単位, 3秒)
                        liveSyncMaxLatency: 3,
                        // HTMLMediaElement の内部バッファ (遅延) が liveSyncMaxLatency を超えたとき、ターゲットとする遅延時間 (秒単位)
                        liveSyncTargetLatency: this.live_playback_buffer_seconds,
                        // ライブストリームの遅延の追跡に利用する再生速度 (x1.1)
                        // 遅延が 3 秒を超えたとき、遅延が playback_buffer_sec を下回るまで再生速度が x1.1 に設定される
                        liveSyncPlaybackRate: 1.1,
                    }
                },
                // hls.js
                hls: {
                    ...Hls.DefaultConfig,
                    // Web Worker を有効にする
                    enableWorker: true,
                    // ManagedMediaSource が使える Safari では常に ManagedMediaSource を利用する
                    // iPadOS Safari や macOS Safari では通常の MediaSource も使えるが、Safari のシェアは iOS ユーザーが圧倒的なので、
                    // 動作確認上のパターンを iOS に揃えた方がバグなどの把握がしやすくなると考えられることから、ManagedMediaSource に統一する
                    preferManagedMediaSource: true,
                    // startPosition に視聴履歴などから求めた再生位置を渡し、ロード開始時点で正しい Media Sequence を選択させる
                    // これを指定しないと manifest 解析後に sequence=0 からフラグメント取得が始まってしまう
                    startPosition: seek_seconds,
                    // 通常の録画再生では先読みを30秒までに収め、再生位置の多重化 TS をサーバーの保持範囲内に残す
                    // VideoStream は約6秒の取得済みセグメントを最大9件保持するため、セグメント境界を含めても余裕がある
                    // これにより、その場で副音声へ切り替えた際に同じ TS を再利用できる (保存再生は hls.js の既定値を使う)
                    maxMaxBufferLength: player_store.is_offline_playback === true ? Hls.DefaultConfig.maxMaxBufferLength : 30,
                    // 通常再生ではサーバー側のエンコード済み範囲と連携し、保存再生では完結した HLS を標準実装で扱う
                    // 保存版には buffer.m3u8 の SSE がないため、CustomBufferController を使うとシーク時に存在しない URL へ接続してしまう
                    // @ts-ignore
                    bufferController: player_store.is_offline_playback === true ? Hls.DefaultConfig.bufferController : CustomBufferController,
                    // プレイリスト / セグメントのリクエスト時のタイムアウトを回避する
                    manifestLoadPolicy: {
                        default: {
                            maxTimeToFirstByteMs: 1000000,  // 適当に大きな値を設定
                            maxLoadTimeMs: 1000000,  // 適当に大きな値を設定
                            timeoutRetry: {
                                maxNumRetry: 2,
                                retryDelayMs: 0,
                                maxRetryDelayMs: 0,
                            },
                            errorRetry: {
                                maxNumRetry: 1,
                                retryDelayMs: 1000,
                                maxRetryDelayMs: 8000,
                            },
                        },
                    },
                    playlistLoadPolicy: {
                        default: {
                            maxTimeToFirstByteMs: 1000000,  // 適当に大きな値を設定
                            maxLoadTimeMs: 1000000,  // 適当に大きな値を設定
                            timeoutRetry: {
                                maxNumRetry: 2,
                                retryDelayMs: 0,
                                maxRetryDelayMs: 0,
                            },
                            errorRetry: {
                                maxNumRetry: 2,
                                retryDelayMs: 1000,
                                maxRetryDelayMs: 8000,
                            }
                        }
                    },
                    fragLoadPolicy: {
                        default: {
                            maxTimeToFirstByteMs: 1000000,  // 適当に大きな値を設定
                            maxLoadTimeMs: 1000000,  // 適当に大きな値を設定
                            timeoutRetry: {
                                maxNumRetry: 4,
                                retryDelayMs: 0,
                                maxRetryDelayMs: 0,
                            },
                            errorRetry: {
                                maxNumRetry: 6,
                                retryDelayMs: 1000,
                                maxRetryDelayMs: 8000,
                            }
                        }
                    }
                },
                // aribb24.js
                aribb24: {
                    // 文字スーパーレンダラーを無効にするかどうか
                    disableSuperimposeRenderer: is_show_superimpose === false,
                    // 描画フォント
                    normalFont: (() => {
                        let font = settings_store.settings.caption_font;
                        if (font === 'sans-serif') {
                            return 'sans-serif';
                        }
                        if (font === 'Yu Gothic') {
                            // 游ゴシックのみ、Windows と Mac で名前が異なる
                            font = 'Yu Gothic Medium","Yu Gothic","YuGothic';
                        }
                        return `"${font}", "Rounded M+ 1m for ARIB", sans-serif`;
                    })(),
                    // 縁取りする色
                    forceStrokeColor: settings_store.settings.always_border_caption_text,
                    // 背景色
                    forceBackgroundColor: (() => {
                        if (settings_store.settings.specify_caption_opacity === true) {
                            const opacity = settings_store.settings.caption_opacity;
                            return `rgba(0, 0, 0, ${opacity})`;
                        } else {
                            return undefined;
                        }
                    })(),
                    // DRCS 文字を対応する Unicode 文字に置換
                    drcsReplacement: true,
                    // 高解像度の字幕 Canvas を取得できるように
                    enableRawCanvas: true,
                    // 縁取りに strokeText API を利用
                    useStroke: true,
                    // Unicode 領域の代わりに私用面の領域を利用 (Windows TV 系フォントのみ)
                    usePUA: (() => {
                        const font = settings_store.settings.caption_font;
                        const context = document.createElement('canvas').getContext('2d')!;
                        context.font = '10px "Rounded M+ 1m for ARIB"';
                        context.fillText('Test', 0, 0);
                        context.font = `10px "${font}"`;
                        context.fillText('Test', 0, 0);
                        if (font.startsWith('Windows TV')) {
                            return true;
                        } else {
                            return false;
                        }
                    })(),
                    // 文字スーパーの PRA (内蔵音再生コマンド) のコールバックを指定
                    PRACallback: async (index: number) => {
                        // 設定で文字スーパーが無効なら実行しない
                        if (is_show_superimpose === false) return;
                        // index に応じた内蔵音を鳴らす
                        // ref: https://ics.media/entry/200427/
                        // ref: https://www.ipentec.com/document/javascript-web-audio-api-change-volume
                        // 自動再生ポリシーに引っかかったなどで AudioContext が一時停止されている場合、一度 resume() する必要がある
                        // resume() するまでに何らかのユーザーのジェスチャーが行われているはず…
                        // なくても動くこともあるみたいだけど、念のため
                        if (this.romsounds_context.state === 'suspended') {
                            await this.romsounds_context.resume();
                        }
                        // index で指定された音声データを読み込み
                        const buffer_source_node = this.romsounds_context.createBufferSource();
                        buffer_source_node.buffer = this.romsounds_buffers[index];
                        // GainNode につなげる
                        const gain_node = this.romsounds_context.createGain();
                        buffer_source_node.connect(gain_node);
                        // 出力につなげる
                        gain_node.connect(this.romsounds_context.destination);
                        // 音量を元の wav の3倍にする (1倍だと結構小さめ)
                        gain_node.gain.value = 3;
                        // 再生開始
                        buffer_source_node.start(0);
                    }
                }
            }
        });

        // デバッグ用にプレイヤーインスタンスも window 直下に入れる
        (window as any).player = this.player;

        // 万が一再生開始後にデバイスが自動デインタレースに対応していることが判明した場合は、再起動せず Deinterlacer の Canvas だけを停止する
        // この設定値も更新しておくことで、同じ DPlayer 内で後からオリジナル画質へ切り替えた場合にも判定結果を適用する
        void decoder_deinterlace_probe_promise.then((result) => {
            if (result?.deinterlaces !== true || this.player === null) return;
            this.player.options.pluginOptions!.mpeg2toh264!.deinterlace = false;
            this.player.options.pluginOptions!.mpeg2toh264!.deinterlacer = undefined;
            if (this.player.type === 'mpeg2toh264' && this.player.plugins.mpeg2toh264) {
                this.player.plugins.mpeg2toh264.deinterlace = false;
            }
        });

        // この時点で DPlayer のコンテナ要素に dplayer-mobile クラスが付与されている場合、
        // DPlayer は音量コントロールがないスマホ向けの UI になっている
        // 通常の UI で DPlayer の音量を 1.0 以外に設定した後スマホ向け UI になった場合、DPlayer の音量を変更できず OS の音量を上げるしかなくなる
        // そこで、スマホ向けの UI が表示されている場合のみ常に音量を 1.0 に設定する
        const is_dplayer_mobile = this.player.container.classList.contains('dplayer-mobile');
        if (is_dplayer_mobile === true) {
            // player.volume() を用いることで、単に音量を変更するだけでなく LocalStorage に音量を保存する処理も実行される
            // 第3引数を true に設定すると、通知を表示せずに音量を変更できる
            this.player.volume(1.0, undefined, true);
        }

        // PC 向け UI では、前回のミュート状態を戻す
        // DPlayer は音量だけを保存するため、ミュート状態だけ KonomiTV 側で補う
        // スマホ向け UI には音量ボタンがなく、ミュートで開始すると画面内で解除できない
        const is_saved_muted = is_dplayer_mobile === false && localStorage.getItem('dplayer-is-muted') === 'true';
        if (is_saved_muted === true) {
            this.player.muted(true);
        }

        // DPlayer 側で音量やミュート状態が変わったとき、次回起動時に使うミュート状態を保存する
        // スマホ向け UI ではミュートを解除する音量ボタンが表示されないため、PC 向け UI の状態だけを保存する
        this.player.on('volumechange', () => {
            if (this.player === null || this.player.container.classList.contains('dplayer-mobile') === true) return;
            if (this.is_live_startup_temporary_muted === true) return;
            localStorage.setItem('dplayer-is-muted', this.player.video.muted ? 'true' : 'false');
        });

        // DPlayer 側のコントロール UI 非表示タイマーを無効化（上書き）
        // 無効化しておかないと、PlayerController.setControlDisplayTimer() の処理と競合してしまう
        // 上書き元のコードは https://github.com/tsukumijima/DPlayer/blob/v1.30.2/src/ts/controller.ts#L397-L405 にある
        this.player.controller.setAutoHide = (time: number) => {};

        // DPlayer に動画再生系のイベントハンドラーを登録する
        this.setupVideoPlaybackHandler();

        // DPlayer のフルスクリーン関係のメソッドを無理やり上書きし、KonomiTV の UI と統合する
        this.setupFullscreenHandler();

        // DPlayer の設定パネルを無理やり拡張し、KonomiTV 独自の項目を追加する
        this.setupSettingPanelHandler();

        // L字画面のクロップ設定が変更されたときのイベントハンドラーを登録する
        this.setupLShapedScreenCropHandler();

        // KonomiTV 本体の UI を含むプレイヤー全体のコンテナ要素がリサイズされたときのイベントハンドラーを登録する
        this.setupPlayerContainerResizeHandler();

        // プレイヤーのコントロール UI を表示する (初回実行)
        this.setControlDisplayTimer();

        // ビデオ視聴時のみ、指定されている場合は再生速度をレジュームし、指定秒数シークする
        if (this.playback_mode === 'Video') {

            // DPlayer の画質切り替え時にも現在の再生位置から HLS セグメントをロードさせるためのモンキーパッチを適用
            const dplayer_instance = this.player;
            const originalSwitchVideo = dplayer_instance.switchVideo.bind(dplayer_instance);
            dplayer_instance.switchVideo = (...args: Parameters<typeof dplayer_instance.switchVideo>): void => {
                // DPlayer は新しい URL を設定してから旧バックエンドを破棄するため、mpegts.js の破棄処理で URL が消える
                // 先に旧バックエンドを解放し、新しい URL を保持した状態で次のバックエンドを初期化する
                dplayer_instance.destroyMediaBackend();
                originalSwitchVideo(...args);
                this.setupOriginalMpegtsSubtitleHandler();
            };
            const originalSeek = dplayer_instance.seek.bind(dplayer_instance);
            dplayer_instance.seek = (time: number, hide_notice = false): void => {
                const original_start = this.getOriginalPlaybackStart();
                if (time < 0 && original_start > 0) {
                    this.seekToAbsolute(Math.max(original_start + time, 0));
                    return;
                }
                if ((dplayer_instance.type === 'mpegts' || dplayer_instance.type === 'mpeg2toh264') &&
                    Math.abs(dplayer_instance.video.currentTime - time) > 0.05) {
                    this.preserveOriginalFrameDuringSeek();
                }
                originalSeek(time, hide_notice);
            };
            const originalSwitchQuality = dplayer_instance.switchQuality.bind(dplayer_instance);
            dplayer_instance.switchQuality = (index: number): void => {
                const target_quality = dplayer_instance.options.video.quality?.[index];
                if (target_quality?.type === 'hls' && dplayer_instance.options?.pluginOptions?.hls &&
                    dplayer_instance.video && dplayer_instance.options.live !== true) {
                    // 画質切り替え前の再生位置を hls.js の startPosition に指定して、無駄な HLS セグメントの取得を抑止する
                    dplayer_instance.options.pluginOptions.hls.startPosition = dplayer_instance.video.currentTime;
                }

                // DPlayer は新しい画質の読み込み直後に、旧動画の再生位置を video.currentTime へ直接設定する
                // 数十分先の位置を MPEG-TS の MSE に直接シークすると黒画面になるため、先にサーバー側でオフセットする
                const use_offset_original_playback = target_quality?.type === 'mpegts' &&
                    player_store.recorded_program.recorded_video.status === 'Recorded';
                if (use_offset_original_playback === true && target_quality !== undefined) {
                    const url_params = new URLSearchParams(window.location.search);
                    const original_start = Number(url_params.get('original_start') ?? 0);
                    const current_playback_position = dplayer_instance.type === 'mpegts' ||
                        dplayer_instance.type === 'mpeg2toh264'
                        ? original_start + dplayer_instance.video.currentTime
                        : dplayer_instance.video.currentTime;
                    const start_seconds = Math.max(Math.floor(current_playback_position), 0);

                    const original_url = new URL(target_quality.url, window.location.origin);
                    if (start_seconds > 0) {
                        original_url.searchParams.set('start_seconds', String(start_seconds));
                    } else {
                        original_url.searchParams.delete('start_seconds');
                    }
                    target_quality.url = original_url.toString();

                    const current_url = new URL(window.location.href);
                    current_url.searchParams.set('original_start', String(start_seconds));
                    window.history.replaceState(null, '', current_url.toString());

                    // オフセット済みの動画は再生位置 0 から始まるため、DPlayer の初回シークだけを 0 として扱う
                    const original_seek = dplayer_instance.seek;
                    let skip_initial_seek = true;
                    dplayer_instance.seek = (time, hide_notice) => {
                        if (skip_initial_seek === true) {
                            skip_initial_seek = false;
                            dplayer_instance.prevVideoCurrentTime = 0;
                            return;
                        }
                        original_seek.call(dplayer_instance, time, hide_notice);
                    };
                    try {
                        originalSwitchQuality(index);
                    } finally {
                        dplayer_instance.seek = original_seek;
                    }
                } else {
                    originalSwitchQuality(index);
                }

                // MSE は AAC のサンプル境界に合わせてシーク位置をわずかに補正する場合がある
                // DPlayer の画質切り替え完了判定が同じ位置へ戻し続けないよう、50ms 以内の補正値を現在位置として確定する
                if ((target_quality?.type === 'mpeg2toh264' || target_quality?.type === 'hls') && dplayer_instance.prevVideo !== null) {
                    const video = dplayer_instance.video;
                    const requested_time = dplayer_instance.prevVideoCurrentTime;
                    video.addEventListener('seeked', () => {
                        if (Math.abs(video.currentTime - requested_time) <= 0.05) {
                            dplayer_instance.prevVideoCurrentTime = video.currentTime;
                        }
                    }, {once: true});
                }
            };

            // 初回シークに付随するシークバーと通知を、再生バックエンドにかかわらず同じ状態へ揃える
            const apply_initial_seek = () => {
                if (this.player === null) return;

                // 初期化前に算出しておいた秒数分初回シークを実行
                // 録画マージン分シークするケースと、プレイヤー再起動前の再生位置を復元するケースの2通りある
                this.player.seek(seek_seconds);

                // 初回シーク時は確実にエンコーダーの起動が発生するため、ロードに若干時間がかかる
                // このため DPlayer.seek() 内部で実行されているシークバーの更新処理は動作せず、再生が開始されるまで再生済み範囲は反映されない
                // ここで再生済み範囲がシークバー上反映されていないとユーザーの認知的不協和を招くため、手動で再生済み範囲をシーク地点に移動する
                // この時点ではまだ HLS プレイリストのロードが完了していないため、API から取得済みの動画長を用いて割合を計算する
                this.player.bar.set('played', seek_seconds / player_store.recorded_program.recorded_video.duration, 'width');

                // 視聴履歴から再生を再開する場合のみ通知を表示
                // そうでない場合 (URL で指定された再生位置から始める場合を含む) は seek() 実行後に表示される通知を即座に非表示にする
                if (seek_seconds > player_store.recorded_program.recording_start_margin + 2 && is_url_playback_position === false) {
                    this.player.notice('前回視聴した続きから再生します');
                } else {
                    this.player.hideNotice();
                }
                this.player.play();
                console.log(`\u001b[31m[PlayerController] Seeking to ${seek_seconds} seconds.`);

                // 再生速度を設定の表示と実際の再生で一致させる
                // 初期化直後に設定しても、mpeg2toh264 / mpegts.js の読み込み完了時に実際の再生速度が1倍速へ戻ってしまうため、
                // 再生位置の復元と同じタイミングで設定する
                // プレイヤー再起動時は再起動前の速度、それ以外は前回再生時に DPlayer が保存した速度で開始する
                // (追いかけ再生でも1倍速へ強制しない)
                const playback_rate = options.playback_rate ?? this.player.user.get('speed');
                if (playback_rate > 0) {
                    this.player.speed(playback_rate);
                }

            };

            // 直接 TS 再生時は、ファイル全体のシーク範囲が判明した後に1回だけ位置を復元する
            // HLS は startPosition へ同じ値を渡しているため、初期化直後に UI と再生位置を同期する
            if (this.player.type === 'mpeg2toh264' && this.player.plugins.mpeg2toh264) {
                const mpeg2toh264_player = this.player.plugins.mpeg2toh264;
                mpeg2toh264_player.addEventListener('seekable', apply_initial_seek, {once: true});

                // 小さい録画ではリスナー登録前に seekable が確定するため、現在値でも復元できるようにする
                if (this.player.video.seekable.length > 0) {
                    mpeg2toh264_player.removeEventListener('seekable', apply_initial_seek);
                    apply_initial_seek();
                }
            } else if (this.player.type === 'mpegts' && this.playback_mode === 'Video') {
                // mpegts.js の VOD 再生 (H.264/H.265 オリジナル画質) では、メタデータ取得前のシークが
                // 再生時間の確定時にリセットされる場合があるため、loadedmetadata 後に位置を復元する
                if (this.player.video.readyState >= HTMLMediaElement.HAVE_METADATA) {
                    apply_initial_seek();
                } else {
                    this.player.video.addEventListener('loadedmetadata', apply_initial_seek, {once: true});
                }
                // mpegts.js が読み込み完了時に位置を先頭へ戻してしまった場合だけ、1回だけ初回シークをやり直す
                this.player.video.addEventListener('canplay', () => {
                    if (this.player !== null && seek_seconds > 2 && this.player.video.currentTime < 1) {
                        apply_initial_seek();
                    }
                }, {once: true});
            } else {
                apply_initial_seek();
            }

        }

        // UI コンポーネントからプレイヤーに通知メッセージの送信を要求されたときのイベントハンドラーを登録する
        // このイベントは常にアプリケーション上で1つだけ登録されていなければならない
        player_store.event_emitter.off('SendNotification');  // SendNotification イベントの全てのイベントハンドラーを削除
        player_store.event_emitter.on('SendNotification', (event) => {
            if (this.destroyed === true || this.player === null) return;
            this.player.notice(event.message, event.duration, event.opacity, event.color);
        });

        // PlayerManager からプレイヤーの再起動が必要になったことを通知されたときのイベントハンドラーを登録する
        // このイベントは常にアプリケーション上で1つだけ登録されていなければならない
        // さもなければ使い終わった破棄済みの PlayerController が再起動イベントにより復活し、現在利用中の PlayerController と競合してしまう
        let is_player_restarting = false;  // 現在再起動中かどうか
        player_store.event_emitter.off('PlayerRestartRequired');  // PlayerRestartRequired イベントの全てのイベントハンドラーを削除
        player_store.event_emitter.on('PlayerRestartRequired', async (event) => {

            // すでに破棄済みであれば何もしない
            if (this.destroyed === true || this.player === null) return;
            console.warn('\u001b[31m[PlayerController] PlayerRestartRequired event received. Message: ', event.message);

            // ライブ視聴: iOS 17.0 以下で mpegts.js がサポートされていない場合は再起動できない
            if (this.playback_mode === 'Live' && mpegts.isSupported() !== true) {  // mpegts.js 非対応環境では undefined が返る
                console.warn('\u001b[31m[PlayerController] PlayerRestartRequired event received, but mpegts.js is not supported. Ignored.');
                // iOS 17.0 以下は mpegts.js がサポートされていないため、再生できない
                this.player?.notice('iOS (Safari) 17.0 以下での視聴には対応していません。速やかに iOS を 17.1 以降に更新してください。', -1, undefined, '#FF6F6A');
                return;
            }

            // 既に再起動中であれば何もしない (再起動が重複して行われるのを防ぐ)
            if (is_player_restarting === true) {
                console.warn('\u001b[31m[PlayerController] PlayerRestartRequired event received, but already restarting. Ignored.');
                return;
            }
            is_player_restarting = true;

            // 現在の再生画質・再生速度・再生位置を取得
            // この情報がプレイヤー再起動後にレジュームされる
            const should_resume_quality = event.should_resume_quality !== false;
            const quality_index = this.player.qualityIndex ?? null;
            // 画質プロファイルの既定値を優先する場合は直前の画質を引き継がない
            const current_quality = should_resume_quality === true && this.player.options.video.quality && typeof quality_index === 'number'
                ? this.player.options.video.quality[quality_index]
                : null;
            const current_playback_rate = this.player.video.playbackRate ?? null;
            const current_time = event.seek_seconds ?? this.player.video.currentTime ?? null;

            // PlayerController 自身を破棄
            await this.destroy();

            // ライブ視聴時のみ即座に再起動すると諸々問題があるので、少し待つ
            if (this.playback_mode === 'Live') {
                await Utils.sleep(0.5);
            }

            // PlayerController 自身を再初期化
            // 再起動完了時点でこの PlayerRestartRequired のイベントハンドラーは再登録されているはず
            await this.init({
                // 現在の再生画質・再生速度 (ビデオ視聴時のみ)・再生位置 (ビデオ視聴時のみ) を引き継ぐ
                default_quality: current_quality ? current_quality.name : null,
                playback_rate: this.playback_mode === 'Video' ? current_playback_rate : null,
                seek_seconds: this.playback_mode === 'Video' ? current_time : null,
            });
            is_player_restarting = false;
            this.is_original_mpegts_decode_recovery_in_progress = false;

            // プレイヤー側にイベントの発火元から送られたメッセージ (プレイヤーを再起動中である旨) を通知する
            // 再初期化により、作り直した DPlayer が再び this.player にセットされているはず
            // 通知を表示してから PlayerController を破棄すると DPlayer の DOM 要素ごと消えてしまうので、DPlayer を作り直した後に通知を表示する
            assert(this.player !== null);
            if (event.message) {
                // 遅延時間が指定されていれば待つ
                await Utils.sleep(event.message_delay_seconds ?? 0);
                // 明示的にエラーメッセージではないことが指定されていればデフォルトの色で通知を表示する
                // デフォルトではメッセージは赤色で表示される
                const color = event.is_error_message === false ? undefined : '#FF6F6A';
                this.player.notice(event.message, undefined, undefined, color);
            }
        });

        // PlayerController.setControlDisplayTimer() の呼び出しを要求されたときのイベントハンドラーを登録する
        // このイベントは常にアプリケーション上で1つだけ登録されていなければならない
        player_store.event_emitter.off('SetControlDisplayTimer');  // SetControlDisplayTimer イベントの全てのイベントハンドラーを削除
        player_store.event_emitter.on('SetControlDisplayTimer', (event) => {
            this.setControlDisplayTimer(event.event, event.is_player_region_event, event.timeout_seconds);
        });

        // 録画再生時のみ: UI コンポーネントから指定秒数へのシークを要求されたときのイベントハンドラーを登録する
        // コメントリストからコメントをクリックした際などに利用される
        if (this.playback_mode === 'Video') {
            player_store.event_emitter.off('SeekRequest');  // SeekRequest イベントの全てのイベントハンドラーを削除
            player_store.event_emitter.on('SeekRequest', (event) => {
                if (this.destroyed === true || this.player === null) return;
                this.seekToAbsolute(event.playback_position);
                this.player.play();
            });
        }

        // プレイヤー再起動ボタンを DPlayer の UI に追加する (再生が止まった際などに利用する想定)
        // insertAdjacentHTML で .dplayer-icons-right の一番左側に配置する
        this.player.container.querySelector('.dplayer-icons.dplayer-icons-right')!.insertAdjacentHTML('afterbegin', `
            <div class="dplayer-icon dplayer-player-restart-icon" aria-label="プレイヤーを再起動"
                data-balloon-nofocus="" data-balloon-pos="up">
                <span class="dplayer-icon-content">
                <svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24"><path fill="currentColor" d="M12 5V3.21c0-.45-.54-.67-.85-.35l-2.8 2.79c-.2.2-.2.51 0 .71l2.79 2.79c.32.31.86.09.86-.36V7c3.31 0 6 2.69 6 6c0 2.72-1.83 5.02-4.31 5.75c-.42.12-.69.52-.69.95c0 .65.62 1.16 1.25.97A7.991 7.991 0 0 0 20 13c0-4.42-3.58-8-8-8zm-6 8c0-1.34.44-2.58 1.19-3.59c.3-.4.26-.95-.09-1.31c-.42-.42-1.14-.38-1.5.1a7.991 7.991 0 0 0 4.15 12.47c.63.19 1.25-.32 1.25-.97c0-.43-.27-.83-.69-.95C7.83 18.02 6 15.72 6 13z"/></svg>
                </span>
            </div>
        `);
        // PlayerRestartRequired イベントとは異なり、通知メッセージなしで即座に PlayerController を再起動する
        // Original 再生 (mpegts.js) は音声トラック切替に未対応のため、
        // 音声設定のクリックを拾ってサーバー側フィルタ付き URL へ切り替える
        this.player.container.addEventListener('click', (event) => {
            if (this.player === null || (this.player.type !== 'mpegts' && this.player.type !== 'mpeg2toh264')) return;
            const item = (event.target as HTMLElement).closest('.dplayer-setting-audio-item');
            if (item === null || item.classList.contains('dplayer-setting-audio-item--disabled')) return;
            const items = Array.from(this.player.container.querySelectorAll('.dplayer-setting-audio-item'));
            const is_secondary = items.indexOf(item) >= 1;
            const url = new URL(window.location.href);
            if (is_secondary) {
                url.searchParams.set('original_audio', 'secondary');
            } else {
                url.searchParams.delete('original_audio');
            }
            window.history.replaceState(null, '', url.toString());
            const original_start = Number(new URLSearchParams(window.location.search).get('original_start') ?? 0);
            this.seekToAbsolute(original_start + this.player.video.currentTime, true);
        });
        this.player.container.querySelector('.dplayer-player-restart-icon')!.addEventListener('click', async () => {

            // 現在の再生画質・再生速度・再生位置を取得
            // この情報がプレイヤー再起動後にレジュームされる
            const current_quality = this.player?.qualityIndex ? this.player.options.video.quality![this.player.qualityIndex] : null;
            const current_playback_rate = this.player?.video.playbackRate ?? null;
            const current_time = this.player?.video.currentTime ?? null;

            // PlayerController 自身を破棄
            // このイベントは手動で再起動した際に実行されるものなので、再初期化までは待たずに即座に再初期化する
            await this.destroy();

            // PlayerController 自身を再初期化
            await this.init({
                // 現在の再生画質・再生速度 (ビデオ視聴時のみ)・再生位置 (ビデオ視聴時のみ) を引き継ぐ
                default_quality: current_quality ? current_quality.name : null,
                playback_rate: this.playback_mode === 'Video' ? current_playback_rate : null,
                seek_seconds: this.playback_mode === 'Video' ? current_time : null,
            });

            // 通知を表示してから PlayerController を破棄すると DPlayer の DOM 要素ごと消えてしまうので、DPlayer を作り直した後に通知を表示する
            this.player?.notice('プレイヤーを再起動しました。', undefined, undefined, undefined);
        });

        // 録画視聴時のみ: 前後のチャプター (CM の境目) へ移動するボタンを追加する
        // チャプター (CM 区間) の情報が無い録画では、ボタンを追加しない
        if (this.playback_mode === 'Video' && this.chapter_boundaries.length > 0) {
            // 前のチャプター / 次のチャプターのボタンの SVG アイコン (Material Design Icons の skip_previous / skip_next)
            const previous_icon_path = 'M6 6h2v12H6zm3.5 6l8.5 6V6z';
            const next_icon_path = 'M6 18l8.5-6L6 6v12zM16 6v12h2V6h-2z';
            let previous_button_selector: string;
            let next_button_selector: string;
            if (this.player.container.classList.contains('dplayer-mobile')) {
                // スマホ表示: 画面下のバーには余裕が無いため、画面中央の「巻き戻し / 再生 / 早送り」ボタンの外側 (左右) に配置する
                this.player.container.querySelector('.dplayer-mobile-icon-backward')!.insertAdjacentHTML('beforebegin', `
                    <button class="dplayer-mobile-icon dplayer-mobile-icon-chapter-previous" aria-label="前のチャプターへ">
                        <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="${previous_icon_path}"></path></svg>
                    </button>
                `);
                this.player.container.querySelector('.dplayer-mobile-icon-forward')!.insertAdjacentHTML('afterend', `
                    <button class="dplayer-mobile-icon dplayer-mobile-icon-chapter-next" aria-label="次のチャプターへ">
                        <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="${next_icon_path}"></path></svg>
                    </button>
                `);
                previous_button_selector = '.dplayer-mobile-icon-chapter-previous';
                next_button_selector = '.dplayer-mobile-icon-chapter-next';
            } else {
                // PC・タブレット表示: 画面下のバーの、再生ボタンの左右に配置する
                const play_icon = this.player.container.querySelector('.dplayer-icon.dplayer-play-icon')!;
                play_icon.insertAdjacentHTML('beforebegin', `
                    <div class="dplayer-icon dplayer-chapter-previous-icon" aria-label="前のチャプターへ"
                        data-balloon-nofocus="" data-balloon-pos="up">
                        <span class="dplayer-icon-content">
                            <svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24"><path fill="currentColor" d="${previous_icon_path}"/></svg>
                        </span>
                    </div>
                `);
                play_icon.insertAdjacentHTML('afterend', `
                    <div class="dplayer-icon dplayer-chapter-next-icon" aria-label="次のチャプターへ"
                        data-balloon-nofocus="" data-balloon-pos="up">
                        <span class="dplayer-icon-content">
                            <svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24"><path fill="currentColor" d="${next_icon_path}"/></svg>
                        </span>
                    </div>
                `);
                previous_button_selector = '.dplayer-chapter-previous-icon';
                next_button_selector = '.dplayer-chapter-next-icon';
            }
            // 次のチャプター: 現在位置より後ろにある、最も近い境目へ移動する
            // (境目へシークした直後は、再生位置が境目より少し手前になることがあるため、0.5 秒以内の境目は現在位置とみなして飛ばす)
            this.player.container.querySelector(next_button_selector)!.addEventListener('click', () => {
                if (this.destroyed === true || this.player === null) return;
                const original_start = Number(new URLSearchParams(window.location.search).get('original_start') ?? 0);
                const current = (this.player.type === 'mpegts' || this.player.type === 'mpeg2toh264')
                    ? original_start + this.player!.video.currentTime : this.player!.video.currentTime;
                const next_boundary = this.chapter_boundaries.find((time) => time > current + 0.5);
                if (next_boundary === undefined) {
                    this.player.notice('これ以降のチャプターはありません。', undefined, undefined, undefined);
                    return;
                }
                this.seekToAbsolute(next_boundary);
            });
            // 前のチャプター: 現在のチャプターの先頭が 3 秒より前にあれば、その先頭へ戻る
            // (チャプターの先頭付近で押したときは、さらに 1 つ前のチャプターの先頭へ戻る。前のチャプターが無ければ先頭へ戻る)
            this.player.container.querySelector(previous_button_selector)!.addEventListener('click', () => {
                if (this.destroyed === true || this.player === null) return;
                const original_start = Number(new URLSearchParams(window.location.search).get('original_start') ?? 0);
                const current = (this.player.type === 'mpegts' || this.player.type === 'mpeg2toh264')
                    ? original_start + this.player!.video.currentTime : this.player!.video.currentTime;
                const previous_boundary = [...this.chapter_boundaries].reverse().find((time) => time < current - 3);
                this.seekToAbsolute(previous_boundary ?? 0);
            });
        }

        // Screen Wake Lock API を利用して画面の自動スリープを抑制する
        // 待つ必要はないので非同期で実行
        if ('wakeLock' in navigator) {
            navigator.wakeLock.request('screen').then((wake_lock) => {
                this.screen_wake_lock = wake_lock;  // 後で解除するために WakeLockSentinel を保持
                console.log('\u001b[31m[PlayerController] Screen Wake Lock API: Screen Wake Lock acquired.');
            });
        }

        // 各 PlayerManager を初期化・登録
        // ライブ視聴とビデオ視聴で必要な PlayerManager が異なる
        // この初期化順序は意図的 (入れ替えても動作するものもあるが、CaptureManager は KeyboardShortcutManager より先に初期化する必要がある)
        if (this.playback_mode === 'Live') {
            // ライブ視聴時に設定する PlayerManager
            this.player_managers = [
                new LiveEventManager(this.player),
                new LiveCommentManager(this.player),
                new LiveDataBroadcastingManager(this.player),
                new CaptureManager(this.player, this.playback_mode),
                new DocumentPiPManager(this.player, this.playback_mode),
                new KeyboardShortcutManager(this.player, this.playback_mode),
                new MediaSessionManager(this.player, this.playback_mode),
            ];
        } else {
            // ビデオ視聴時に設定する PlayerManager
            this.player_managers = [
                new CaptureManager(this.player, this.playback_mode),
                new DocumentPiPManager(this.player, this.playback_mode),
                new KeyboardShortcutManager(this.player, this.playback_mode),
                new MediaSessionManager(this.player, this.playback_mode),
                new CMSkipManager(this.player, this.playback_mode),
            ];
        }

        // 登録されている PlayerManager をすべて初期化
        // これにより各 PlayerManager での実際の処理が開始される
        // 同期処理すると時間が掛かるので、並行して実行する
        await Promise.all(this.player_managers.map((player_manager) => player_manager.init()));

        console.log('\u001b[31m[PlayerController] Initialized.');
    }


    /**
     * ライブ視聴: 現在の DPlayer の再生バッファを再生位置とバッファ秒数の差から取得する
     * ビデオ視聴時と、取得に失敗した場合は 0 を返す
     * @returns バッファ秒数
     */
    private getPlaybackBufferSeconds(): number {
        if (this.player === null) return 0;
        if (this.playback_mode === 'Live') {
            try {
                const buffered_range_count = this.player.video.buffered.length;
                const buffer_remain = this.player.video.buffered.end(buffered_range_count - 1) - this.player.video.currentTime;
                return Utils.mathFloor(buffer_remain, 3);
            } catch (error) {
                return 0;
            }
        } else {
            return 0;
        }
    }


    /**
     * まだ再生が開始できていない場合 (HTMLVideoElement.readyState < HAVE_FUTURE_DATA) に再生状態の復旧を試みる
     * 処理の完了を待つ必要はないので、基本 await せず非同期で実行すべき
     * 基本 Safari だとなぜか再生開始がうまく行かないことが多いので（自動再生まわりが影響してる？）、その対策として用意した処理
     */
    private async recoverPlayback(): Promise<void> {
        assert(this.player !== null);
        const player_store = usePlayerStore();

        // 1 秒待つ
        await Utils.sleep(1);

        // この時点で映像が停止していて、かつ readyState が HAVE_FUTURE_DATA な場合、復旧を試みる
        // Safari ではタイミングによっては this.player.video が null になる場合があるらしいので ? を付ける
        if (player_store.is_video_buffering === true && this.player?.video?.readyState < 3) {
            console.warn('\u001b[31m[PlayerController] Video still buffering. (HTMLVideoElement.readyState < HAVE_FUTURE_DATA) Trying to recover.');

            // 一旦停止して、0.25 秒間を置く
            this.player.video.pause();
            await Utils.sleep(0.25);

            // 再度再生を試みる
            try {
                await this.player.video.play();
            } catch (error) {
                assert(this.player !== null);
                console.warn('\u001b[31m[PlayerController] HTMLVideoElement.play() rejected. paused.');
                this.player.pause();
                return;  // 再生開始がリジェクトされた場合はここで終了
            }

            // さらに 0.5 秒待った時点で映像が停止している場合、復旧を試みる
            await Utils.sleep(0.5);
            if (player_store.is_video_buffering === true && this.player?.video?.readyState < 3) {
                console.warn('\u001b[31m[PlayerController] Video still buffering. (HTMLVideoElement.readyState < HAVE_FUTURE_DATA) Trying to recover.');

                // 一旦停止して、0.25 秒間を置く
                this.player.video.pause();
                await Utils.sleep(0.25);

                // 再度再生を試みる
                try {
                    await this.player.video.play();
                } catch (error) {
                    assert(this.player !== null);
                    console.warn('\u001b[31m[PlayerController] (retry) HTMLVideoElement.play() rejected. paused.');
                    this.player.pause();
                }
            }
        }
    }


    // オリジナル TS の private PES に含まれる ARIB 字幕を、現在の MPEG-TS 再生へ接続する
    private setupOriginalMpegtsSubtitleHandler(): void {
        if (this.playback_mode !== 'Video' || this.player === null || this.player.type !== 'mpegts') return;
        const player = this.player;
        const mpegts_player = player.plugins.mpegts;
        if (mpegts_player === undefined) return;

        // aribb24.js は seeking 時に字幕を消すが、seeked 時に表示中のキューを再確認しない
        // 既に読み込まれた字幕がシーク先でも有効なら、字幕トラックの cuechange を再発火して描画する
        const video = player.video;
        if (this.original_subtitle_seek_videos.has(video) === false) {
            this.original_subtitle_seek_videos.add(video);
            let needs_subtitle_refresh = false;
            let subtitle_refresh_attempts = 0;
            const refresh_active_subtitle = () => {
                if (needs_subtitle_refresh === false ||
                    this.player !== player || player.video !== video) {
                    return;
                }
                let has_active_subtitle = false;
                for (let index = 0; index < video.textTracks.length; index++) {
                    const track = video.textTracks[index];
                    if (track.kind !== 'metadata' || track.label.startsWith('ARIB B24 Japanese') === false) {
                        continue;
                    }
                    const active_cues = track.activeCues;
                    if (active_cues !== null) {
                        for (let cue_index = 0; cue_index < active_cues.length; cue_index++) {
                            const cue = active_cues[cue_index];
                            if (cue.startTime <= video.currentTime && video.currentTime <= cue.endTime) {
                                has_active_subtitle = true;
                                break;
                            }
                        }
                    }
                    track.dispatchEvent(new Event('cuechange'));
                }
                subtitle_refresh_attempts++;
                if (has_active_subtitle === true || subtitle_refresh_attempts >= 5) {
                    needs_subtitle_refresh = false;
                }
            };
            video.addEventListener('seeking', () => {
                needs_subtitle_refresh = true;
                subtitle_refresh_attempts = 0;
            });
            video.addEventListener('seeked', () => {
                window.requestAnimationFrame(() => {
                    refresh_active_subtitle();
                });
            });
            video.addEventListener('timeupdate', refresh_active_subtitle);
        }

        mpegts_player.on(mpegts.Events.PES_PRIVATE_DATA_ARRIVED, (data) => {
            if (this.player !== player || player.plugins.mpegts !== mpegts_player ||
                data.stream_id !== 0xBD || data.data[0] !== 0x80 || data.pts === undefined) {
                return;
            }
            player.plugins.aribb24Caption?.pushData(data.pid, data.data, data.pts / 1000);
        });
    }


    /**
     * DPlayer に動画再生系のイベントハンドラーを登録する
     * 特にライブ視聴ではここで適切に再生状態の管理 (再生可能かどうか、エラーが発生していないかなど) を行う必要がある
     */
    private setupVideoPlaybackHandler(): void {
        assert(this.player !== null);
        const channels_store = useChannelsStore();
        const player_store = usePlayerStore();
        const settings_store = useSettingsStore();

        // ライブ視聴: 再生停止状態かつ現在の再生位置からバッファが 30 秒以上離れていないかを 60 秒おきに監視し、そうなっていたら強制的にシークする
        // mpegts.js の仕様上、MSE 側に未再生のバッファが貯まり過ぎると新規に SourceBuffer が追加できなくなるため、強制的に接続が切断されてしまう
        // 再生停止状態でも定期的にシークすることで、バッファが貯まりすぎないように調節する
        if (this.playback_mode === 'Live') {
            this.live_force_seek_interval_timer_cancel = Utils.setIntervalInWorker(() => {
                if (this.player === null) return;
                // mpeg2toh264 は変換済みバッファを自身で管理するため、強制同期は mpegts.js の再生時だけ実行する
                if (this.player.type !== 'mpegts') return;
                if ((this.player.video.paused && this.player.video.buffered.length >= 1) &&
                    (this.player.video.buffered.end(0) - this.player.video.currentTime > 30)) {
                    this.player.sync();
                }
            }, 60 * 1000);
        }

        // ビデオ視聴: ビデオストリームのアクティブ状態を維持するために 5 秒おきに Keep-Alive API にリクエストを送る
        // HLS プレイリストやセグメントのリクエストが行われたタイミングでも Keep-Alive が行われるが、
        // それだけではタイミング次第では十分ではないため、定期的に Keep-Alive を行う
        // Keep-Alive が行われなくなったタイミングで、サーバー側で自動的にビデオストリームの終了処理 (エンコードタスクの停止) が行われる
        if (this.playback_mode === 'Video' && player_store.is_offline_playback === false) {
            this.video_keep_alive_interval_timer_cancel = Utils.setIntervalInWorker(async () => {
                // 画質切り替えでベース URL が変わることも想定し、あえて毎回 API URL を取得している
                if (this.player === null) return;
                // 維持リクエストはサーバー側に VideoStream セッションがある HLS 再生時だけ送る
                if (this.player.type !== 'hls') return;
                const api_quality = PlayerUtils.extractVideoAPIQualityFromDPlayer(this.player);
                const session_id = PlayerUtils.extractSessionIdFromDPlayer(this.player);
                await APIClient.put(`${Utils.api_base_url}/streams/video/${player_store.recorded_program.id}/${api_quality}/keep-alive?session_id=${session_id}`);
            }, 5 * 1000);
        }

        // チャプターマーカーを真円でバー中央に揃える (DPlayer 標準は縦長のピル状)
        if ((this.player.type === 'mpegts' || this.player.type === 'mpeg2toh264') &&
            this.player.container.querySelector('.konomitv-marker-style') === null) {
            const style = document.createElement('style');
            style.classList.add('konomitv-marker-style');
            style.textContent = '.dplayer-highlight { width: 8px !important; height: 8px !important; ' +
                'border-radius: 50% !important; top: 8px !important; transform: translate(-50%, -50%) !important; z-index: 20 !important; display: block !important; }';
            this.player.container.appendChild(style);
        }

        // オリジナル画質は読み込み範囲に応じて video.duration が変化するため、
        // 画質切り替え後も録画全体の時間を基準に再生時間とシークバーを表示する
        if (this.playback_mode === 'Video') {
            const is_original_playback = (): boolean => this.player !== null &&
                (this.player.type === 'mpegts' || this.player.type === 'mpeg2toh264');
            const known_duration = (): number => {
                const video = player_store.recorded_program.recorded_video;
                return video.status === 'Recording' ? Math.max(video.duration - 12, 0) : video.duration;
            };
            let is_seeking = false;
            let seek_ratio = 0;
            const format_time = (seconds: number): string => {
                const total = Math.max(Math.floor(seconds), 0);
                const hours = Math.floor(total / 3600);
                const minutes = Math.floor((total % 3600) / 60);
                const secs = total % 60;
                const mm = hours > 0 ? String(minutes).padStart(2, '0') : String(minutes).padStart(2, '0');
                const ss = String(secs).padStart(2, '0');
                return hours > 0 ? `${hours}:${mm}:${ss}` : `${mm}:${ss}`;
            };
            const update_duration_display = () => {
                if (this.player === null || is_original_playback() === false) return;
                if (new URLSearchParams(window.location.search).has('debug') === true) {
                    let debug_element = this.player.container.querySelector('.konomitv-debug') as HTMLElement | null;
                    if (debug_element === null) {
                        debug_element = document.createElement('div');
                        debug_element.classList.add('konomitv-debug');
                        debug_element.style.cssText = 'position:absolute;top:48px;left:8px;z-index:999;background:rgba(0,0,0,0.8);' +
                            'color:#0f0;font-size:12px;padding:6px;white-space:pre;pointer-events:none;';
                        this.player.container.appendChild(debug_element);
                    }
                    const video = this.player.video;
                    debug_element.textContent =
                        `type=${this.player.type} duration=${video.duration.toFixed(1)} current=${video.currentTime.toFixed(1)}\n` +
                        `known=${known_duration().toFixed(1)} seekable=${video.seekable.length > 0 ? video.seekable.end(0).toFixed(1) : '-'} ` +
                        `buffered=${video.buffered.length > 0 ? video.buffered.end(video.buffered.length - 1).toFixed(1) : '-'}\n` +
                        `highlights=${this.player.container.querySelectorAll('.dplayer-highlight').length} boundaries=${this.chapter_boundaries.length}`;
                }
                const duration = known_duration();
                if (duration <= 0) return;
                // 同じ値を再代入すると MutationObserver が無限ループして固まるため、変わるときだけ書く
                const dtime = this.player.container.querySelector('.dplayer-dtime');
                if (dtime !== null && dtime.textContent !== format_time(duration)) dtime.textContent = format_time(duration);
                const original_start = this.getOriginalPlaybackStart();
                const dan = this.player.danmaku?.dan;
                if (dan !== undefined && dan.length > 0) {
                    const applied = (this.player as any).__comment_offset_applied ?? 0;
                    if (applied !== original_start) {
                        for (const comment of dan) {
                            comment.time -= (original_start - applied);
                        }
                        (this.player as any).__comment_offset_applied = original_start;
                        this.player.danmaku?.seek();
                    }
                }
                const display_current = original_start + this.player.video.currentTime;
                const ptime = this.player.container.querySelector('.dplayer-ptime');
                if (ptime !== null && ptime.textContent !== format_time(display_current)) {
                    ptime.textContent = format_time(display_current);
                }
                const played_ratio = is_seeking ? seek_ratio : Math.min(display_current / duration, 1);
                const played_element = this.player.container.querySelector('.dplayer-played') as HTMLElement | null;
                if (played_element === null || Math.abs(parseFloat(played_element.style.width) / 100 - played_ratio) > 0.001) {
                    this.player.bar.set('played', played_ratio, 'width');
                }
                // チャプターマーカーも既知の録画時間のスケールへ揃える
                // DPlayer は初期化時点の video.duration (読み込み済み範囲) で配置するため、そのままだと画面外へ出てしまう
                // DPlayer は duration=Infinity のオリジナル再生ではマーカーを生成しないため自前で描く
                const bar_wrap_element = this.player.container.querySelector('.dplayer-bar-wrap');
                if (bar_wrap_element !== null && this.chapter_boundaries.length > 0) {
                    let marker_elements = bar_wrap_element.querySelectorAll('.konomitv-chapter-marker');
                    if (marker_elements.length !== this.chapter_boundaries.length) {
                        marker_elements.forEach((element) => element.remove());
                        for (const time of this.chapter_boundaries) {
                            const marker = document.createElement('div');
                            marker.classList.add('konomitv-chapter-marker');
                            marker.style.cssText = 'position:absolute;top:8px;width:6px;height:6px;border-radius:50%;' +
                                'background-color:#fff;transform:translate(-50%,-50%);z-index:20;pointer-events:none;';
                            marker.dataset.time = String(time);
                            bar_wrap_element.appendChild(marker);
                        }
                        marker_elements = bar_wrap_element.querySelectorAll('.konomitv-chapter-marker');
                    }
                    marker_elements.forEach((element) => {
                        const time = Number((element as HTMLElement).dataset.time);
                        (element as HTMLElement).style.left = `${Math.min(time / duration, 1) * 100}%`;
                    });
                }
                if (this.player.video.buffered.length > 0) {
                    const buffered_end = this.player.video.buffered.end(this.player.video.buffered.length - 1);
                    const loaded_ratio = Math.min((original_start + buffered_end) / duration, 1);
                    const loaded_element = this.player.container.querySelector('.dplayer-loaded') as HTMLElement | null;
                    if (loaded_element === null || Math.abs(parseFloat(loaded_element.style.width) / 100 - loaded_ratio) > 0.001) {
                        this.player.bar.set('loaded', loaded_ratio, 'width');
                    }
                }
            };
            update_duration_display();
            // DPlayer 標準の表示更新 (video.duration スケール) と競合してチラつかないよう、
            // 同じイベントで後から上書きする (リスナー登録順で DPlayer 内部より後に実行される)
            this.player.on('loadedmetadata', update_duration_display);
            this.player.on('durationchange', update_duration_display);
            this.player.on('timeupdate', update_duration_display);
            this.player.on('progress', update_duration_display);
            this.player.on('seeked', update_duration_display);
            this.player.on('seeking', update_duration_display);
            // DPlayer がシーク操作の瞬間に video.duration スケールで書き換えた表示を、描画前に即座に戻す
            const dtime_element = this.player.container.querySelector('.dplayer-dtime');
            if (dtime_element !== null) {
                const observer = new MutationObserver(() => {
                    if (is_original_playback() === false) return;
                    const duration = known_duration();
                    if (duration > 0 && dtime_element.textContent !== format_time(duration)) {
                        dtime_element.textContent = format_time(duration);
                    }
                    update_duration_display();
                });
                observer.observe(dtime_element, {childList: true, characterData: true, subtree: true});
                // 再生バーも DPlayer の書き換えを描画前に戻す (10秒スキップ時のチラつき対策)
                for (const selector of ['.dplayer-played', '.dplayer-loaded']) {
                    const bar_element = this.player.container.querySelector(selector);
                    if (bar_element !== null) {
                        observer.observe(bar_element, {attributes: true, attributeFilter: ['style']});
                    }
                }
                this.original_duration_observer = observer;
            }

            // チャプタージャンプ等のシーク後にバッファ待ちで止まったままになる場合の復旧
            // mpegts.js のシークはバイト位置推定のため、着地点次第で再生が再開しないことがある
            let stall_recovery_count = 0;
            this.player.on('waiting', () => {
                if (this.player === null) return;
                const waiting_position = this.player.video.currentTime;
                window.setTimeout(() => {
                    if (this.player === null || this.destroyed === true) return;
                    const video = this.player.video;
                    if (video.paused === false && video.readyState < HTMLMediaElement.HAVE_FUTURE_DATA &&
                        Math.abs(video.currentTime - waiting_position) < 0.5 && stall_recovery_count < 5) {
                        stall_recovery_count++;
                        console.log(`[PlayerController] Recovering stalled playback at ${video.currentTime} seconds.`);
                        this.player.seek(video.currentTime + 1);
                        this.player.play();
                    }
                }, 4000);
            });
            this.player.on('playing', () => {
                stall_recovery_count = 0;
            });

            // シークバーのタップ/ドラッグ: DPlayer.seek() は video.duration (読み込み済み範囲) で
            // 丸められてしまうため、既知の録画時間のスケールで currentTime を直接設定する
            const bar_wrap = this.player.container.querySelector<HTMLElement>('.dplayer-bar-wrap');
            if (bar_wrap !== null) {
                const default_touch_action = bar_wrap.style.touchAction;
                bar_wrap.style.touchAction = is_original_playback() === true ? 'none' : default_touch_action;
                bar_wrap.addEventListener('mousemove', (event) => {
                    if (is_original_playback() === false || is_seeking === true) return;
                    const rect = bar_wrap.getBoundingClientRect();
                    if (rect.width <= 0) return;
                    const relative_x = event.clientX - rect.left;
                    if (relative_x < 0 || relative_x > rect.width) return;
                    const target = relative_x / rect.width * known_duration();
                    const bar_time = this.player?.container.querySelector<HTMLElement>('.dplayer-bar-time');
                    if (bar_time !== null && bar_time !== undefined) {
                        bar_time.style.left = `${relative_x - (target >= 3600 ? 27.5 : 22.5)}px`;
                        bar_time.textContent = format_time(target);
                    }
                });
                this.player.on('quality_end', () => {
                    update_duration_display();
                    bar_wrap.style.touchAction =
                        is_original_playback() === true ? 'none' : default_touch_action;
                });
                bar_wrap.addEventListener('pointerdown', (event) => {
                    if (event.button !== 0 || this.player === null || is_original_playback() === false) return;
                    event.preventDefault();
                    event.stopPropagation();
                    const player = this.player;
                    is_seeking = true;
                    player.video.pause();
                    player.container.classList.add('dplayer-seeking');
                    let last_client_x = event.clientX;
                    const preview = (client_x: number) => {
                        last_client_x = client_x;
                        const rect = bar_wrap.getBoundingClientRect();
                        if (rect.width <= 0 || this.player !== player) return;
                        const relative_x = client_x - rect.left;
                        const ratio = Math.min(Math.max(relative_x / rect.width, 0), 1);
                        const target = ratio * known_duration();
                        seek_ratio = ratio;
                        player.bar.set('played', ratio, 'width');

                        // DPlayer の通常イベントは pointerdown の既定動作を止めると発火しないため、プレビューもここで追従させる
                        const preview_element = player.container.querySelector('.dplayer-bar-preview') as HTMLElement | null;
                        if (preview_element !== null) {
                            const preview_width = 180;
                            const preview_left = Math.min(
                                Math.max(relative_x - preview_width / 2, -10),
                                rect.width - (preview_width - 10),
                            );
                            preview_element.style.left = `${preview_left}px`;
                            preview_element.style.display = 'block';

                            const tile = player_store.recorded_program.recorded_video.thumbnail_info?.tile;
                            if (tile !== null && tile !== undefined) {
                                const index = Math.min(
                                    Math.floor(target / tile.interval_sec),
                                    tile.total_tiles - 1,
                                );
                                const column = index % tile.column_count;
                                const row = Math.floor(index / tile.column_count);
                                const preview_scale = preview_width / tile.tile_width;
                                preview_element.style.width = `${preview_width}px`;
                                preview_element.style.height = '101px';
                                preview_element.style.backgroundSize =
                                    `${tile.image_width * preview_scale}px ${tile.image_height * preview_scale}px`;
                                preview_element.style.backgroundPosition =
                                    `-${column * preview_width}px -${row * tile.tile_height * preview_scale}px`;
                            }
                        }

                        // シーク中の時刻表示も、操作中の位置へ同期する
                        const bar_time = player.container.querySelector('.dplayer-bar-time') as HTMLElement | null;
                        if (bar_time !== null) {
                            bar_time.style.left = `${relative_x - (target >= 3600 ? 27.5 : 22.5)}px`;
                            bar_time.textContent = format_time(target);
                            bar_time.classList.remove('hidden');
                        }
                        const playback_time = player.container.querySelector('.dplayer-ptime');
                        if (playback_time !== null) {
                            playback_time.textContent = format_time(target);
                        }
                    };
                    preview(last_client_x);
                    const on_move = (move_event: PointerEvent) => preview(move_event.clientX);
                    const on_up = () => {
                        window.removeEventListener('pointermove', on_move);
                        window.removeEventListener('pointerup', on_up);
                        window.removeEventListener('pointercancel', on_up);
                        is_seeking = false;
                        player.container.classList.remove('dplayer-seeking');
                        if (this.player !== player) return;
                        const rect = bar_wrap.getBoundingClientRect();
                        if (rect.width <= 0) return;
                        const ratio = Math.min(Math.max((last_client_x - rect.left) / rect.width, 0), 1);
                        const target = ratio * known_duration();
                        this.seekToAbsolute(target);
                        if (player.container.classList.contains('dplayer-mobile')) {
                            const preview_element = player.container.querySelector('.dplayer-bar-preview') as HTMLElement | null;
                            if (preview_element !== null) preview_element.style.display = 'none';
                        }
                    };
                    window.addEventListener('pointermove', on_move);
                    window.addEventListener('pointerup', on_up);
                    window.addEventListener('pointercancel', on_up);
                }, true);
            }

            // 追いかけ再生中は保存済み末尾が伸びていくため、定期的に最新の録画時間を取り直して表示へ反映する
            let tick_count = 0;
            this.original_duration_interval_timer_cancel = Utils.setIntervalInWorker(async () => {
                if (this.player === null || this.destroyed === true) return;
                tick_count++;
                if (player_store.recorded_program.recorded_video.status === 'Recording' && tick_count % 30 === 0) {
                    const video_id = player_store.recorded_program.id;
                    const latest = await Videos.fetchVideo(video_id);
                    if (latest !== null && this.destroyed === false && player_store.recorded_program.id === video_id) {
                        player_store.recorded_program = latest;
                    }
                }
                if (player_store.recorded_program.recorded_video.status === 'Recording') {
                    update_duration_display();
                }
            }, 500);
        }

        // 再生/停止されたときのイベント
        // デバイスの通知バーからの制御など、ブラウザの画面以外から動画の再生/停止が行われる事もあるため必要
        const on_play_or_pause = () => {
            if (this.player === null) return;
            player_store.is_video_paused = this.player.video.paused;
            // 停止された場合、ロード中でなければ Progress Circular を非表示にする
            if (this.player.video.paused === true && player_store.is_loading === false) {
                player_store.is_video_buffering = false;
            }
            // まだ設定パネルが表示されていたら非表示にする
            this.player.setting.hide();
            // プレイヤーのコントロール UI を表示する
            this.setControlDisplayTimer();
        };
        this.player.on('play', on_play_or_pause);
        this.player.on('pause', on_play_or_pause);

        // 再生が一時的に止まってバッファリングしているとき/再び再生されはじめたときのイベント
        // バッファリングの Progress Circular の表示を制御する
        this.player.on('waiting', () => {
            // Progress Circular を表示する
            player_store.is_video_buffering = true;
        });
        this.player.on('playing', () => {
            // ロード中 (映像が表示されていない) でなければ Progress Circular を非表示にする
            if (player_store.is_loading === false) {
                player_store.is_video_buffering = false;
            }
            // ライブ視聴: 再生が開始できていない場合に再生状態の復旧を試みる
            if (this.playback_mode === 'Live') {
                this.recoverPlayback();
            }
        });

        // DPlayer は画質切り替え完了時に再生速度を元へ戻すため、ライブ視聴のバッファ調整中は再度 0 にする
        // 必要なバッファが貯まった時点で on_canplay() が再生速度を 1 に戻し、背景写真を非表示にする
        this.player.on('quality_end', () => {
            if (this.playback_mode === 'Live' && this.player?.type === 'mpegts' && player_store.is_loading === true) {
                this.player.video.playbackRate = 0;
            }
        });

        // 今回 (DPlayer 初期化直後) と画質切り替え開始時の両方のタイミングで実行する必要がある処理
        // mpegts.js などの DPlayer のプラグインは画質切り替え時に一旦破棄されるため、再度イベントハンドラーを登録する必要がある
        const on_init_or_quality_change = async () => {
            assert(this.player !== null);
            this.setupOriginalMpegtsSubtitleHandler();

            // ローディング中の背景写真をランダムに変更
            player_store.background_url = PlayerUtils.generatePlayerBackgroundURL();

            // 実装上画質切り替え後にそのまま対応できない PlayerManager (LiveDataBroadcastingManager など) をここで再起動する
            // 初回実行時はそもそもまだ PlayerManager が一つも初期化されていないので、何も起こらない
            for (const player_manager of this.player_managers) {
                if (player_manager.restart_required_when_quality_switched === true) {
                    player_manager.destroy().then(() => player_manager.init());  // 非同期で実行
                }
            }

            // ライブ視聴時のみ
            if (this.playback_mode === 'Live') {

                // mpeg2toh264 によるオリジナル画質再生時のみの専用処理
                if (this.player.type === 'mpeg2toh264' && this.player.plugins.mpeg2toh264) {
                    player_store.is_loading = true;
                    player_store.is_background_display = true;

                    // 最初の映像が再生可能になった時点で背景と待機表示を解除する
                    let on_canplay_called = false;
                    const mpeg2toh264_player = this.player.plugins.mpeg2toh264;
                    const startup_timeout_id = window.setTimeout(() => {
                        if (this.destroyed === true || this.player?.plugins.mpeg2toh264 !== mpeg2toh264_player ||
                            on_canplay_called === true) return;
                        player_store.event_emitter.emit('PlayerRestartRequired', {
                            message: '再生開始までに時間が掛かっています。プレイヤーを再起動しています…',
                        });
                    }, 15 * 1000);  // 15 秒でタイムアウト
                    const on_canplay = () => {
                        if (this.player === null || on_canplay_called === true) return;
                        on_canplay_called = true;
                        window.clearTimeout(startup_timeout_id);
                        this.player.video.oncanplay = null;
                        this.player.video.oncanplaythrough = null;
                        player_store.is_loading = false;
                        player_store.is_video_buffering = false;
                        player_store.is_background_display = false;
                    };
                    this.player.video.oncanplay = on_canplay;
                    this.player.video.oncanplaythrough = on_canplay;

                    // 変換処理が失敗した場合は DPlayer のエラー表示を残し、プレイヤーを停止状態にする
                    mpeg2toh264_player.addEventListener('error', () => {
                        window.clearTimeout(startup_timeout_id);
                        this.player?.pause();
                    }, {once: true});
                    this.player.play();

                    // オリジナル画質では mpeg2toh264 自身がバッファを適切に管理してくれるため、mpegts.js 専用の同期処理はスキップする
                    return;
                }

                // mpegts.js のエラーログハンドラーを登録
                // 再生中に mpegts.js 内部でエラーが発生した際 (例: デバイスの通信が一時的に切断され、API からのストリーミングが途切れた際) に呼び出される
                // このエラーハンドラーでエラーをキャッチして、PlayerController の再起動を要求する
                // PlayerController 内部なので直接再起動してもいいのだが、PlayerController を再起動させる処理は共通化しておきたい
                this.player.plugins.mpegts?.on(mpegts.Events.ERROR, async (error_type: string, detail: string) => {

                    // DPlayer がすでに破棄されている場合は何もしない
                    if (this.player === null) {
                        return;
                    }

                    // すぐ再起動すると問題があるケースがあるので、少し待機する
                    await Utils.sleep(1);

                    // もしこの時点でオフラインの場合、ネットワーク接続の変更による接続切断の可能性が高いので、オンラインになるまで待機する
                    if (navigator.onLine === false) {
                        this.player.notice('現在ネットワーク接続がありません。オンラインになるまで待機しています…', undefined, undefined, '#FF6F6A');
                        console.warn('\u001b[31m[PlayerController] mpegts.js error event: Network error. Waiting for online...');
                        await Utils.waitUntilOnline();
                    }

                    // PlayerController の再起動を要求する
                    console.error('\u001b[31m[PlayerController] mpegts.js error event:', error_type, detail);
                    player_store.event_emitter.emit('PlayerRestartRequired', {
                        message: `再生中にエラーが発生しました。(${error_type}: ${detail}) プレイヤーを再起動しています…`,
                    });
                });

                // HTMLVideoElement ネイティブの再生時エラーのイベントハンドラーを登録
                // mpegts.js が予期せずクラッシュした場合など、意図せず発生してしまうことがある
                // Offline 以外であれば PlayerController の再起動を要求する
                this.player.on('error', async (event: MediaError) => {

                    // DPlayer がすでに破棄されているか、現在ライブストリームが Offline であれば何もしない
                    if (this.player === null || player_store.live_stream_status === 'Offline') {
                        return;
                    }
                    const failed_player = this.player;

                    // すぐ再起動すると問題があるケースがあるので、少し待機する
                    await Utils.sleep(1);

                    // 待機中にプレイヤーが切り替わった場合は、破棄済み動画のエラーを処理しない
                    if (this.destroyed === true || this.player !== failed_player) {
                        return;
                    }

                    if (this.player.video.error) {
                        const media_error = this.player.video.error;
                        console.error('\u001b[31m[PlayerController] HTMLVideoElement error event:', media_error);

                        // Chromium が報告する壊れた音声パケットのデコードエラーだけ、録画先頭から再試行する
                        const playback_position = this.getPlaybackPosition(failed_player.video.currentTime);
                        const recovery_start_window_seconds =
                            PlayerController.ORIGINAL_MPEGTS_DECODE_RECOVERY_START_WINDOW_SECONDS +
                            this.original_mpegts_decode_recovery_attempts *
                                PlayerController.ORIGINAL_MPEGTS_DECODE_RECOVERY_SKIP_SECONDS;
                        const is_original_mpegts_audio_decode_error = this.playback_mode === 'Video' &&
                            player_store.is_offline_playback === false &&
                            failed_player.type === 'mpegts' &&
                            media_error.code === 3 &&
                            media_error.message.includes('PIPELINE_ERROR_DECODE') &&
                            media_error.message.includes('Failed to send audio packet for decoding') &&
                            Number.isFinite(playback_position) &&
                            playback_position <= recovery_start_window_seconds;
                        if (is_original_mpegts_audio_decode_error === true) {
                            // 同じエラーイベントが複数回届いた場合は、実行中の復旧を重ねない
                            if (this.is_original_mpegts_decode_recovery_in_progress === true ||
                                this.is_original_mpegts_decode_recovery_exhausted === true) {
                                return;
                            }

                            // 規定回数を超えても再生できない場合は、停止して利用者に画質変更を案内する
                            if (this.original_mpegts_decode_recovery_attempts >=
                                PlayerController.ORIGINAL_MPEGTS_DECODE_RECOVERY_MAX_ATTEMPTS) {
                                this.is_original_mpegts_decode_recovery_exhausted = true;
                                failed_player.video.pause();
                                failed_player.notice(
                                    '動画の冒頭を読み飛ばしても再生できませんでした。別の画質を選択してください。',
                                    -1,
                                    undefined,
                                    '#FF6F6A',
                                );
                                return;
                            }

                            // 再試行ごとに読み飛ばす位置を進め、破損した先頭データを繰り返し読まないようにする
                            this.original_mpegts_decode_recovery_attempts++;
                            const recovery_seek_seconds = Math.max(
                                playback_position + PlayerController.ORIGINAL_MPEGTS_DECODE_RECOVERY_SKIP_SECONDS,
                                this.original_mpegts_decode_recovery_seek_seconds +
                                    PlayerController.ORIGINAL_MPEGTS_DECODE_RECOVERY_SKIP_SECONDS,
                            );
                            this.original_mpegts_decode_recovery_seek_seconds = recovery_seek_seconds;
                            this.is_original_mpegts_decode_recovery_in_progress = true;
                            player_store.event_emitter.emit('PlayerRestartRequired', {
                                message: '動画の冒頭でデコードエラーが発生しました。少し先から再生を再開しています…',
                                seek_seconds: recovery_seek_seconds,
                            });
                            return;
                        }

                        player_store.event_emitter.emit('PlayerRestartRequired', {
                            message: `再生中にエラーが発生しました。(Native: ${media_error.code}: ${media_error.message}) プレイヤーを再起動しています…`,
                        });
                    } else {
                        // MediaError オブジェクトは場合によっては存在しないことがあるらしい…
                        // 存在しない場合は unknown error として扱う
                        player_store.event_emitter.emit('PlayerRestartRequired', {
                            message: '再生中にエラーが発生しました。(Native: unknown error) プレイヤーを再起動しています…',
                        });
                    }
                });

                // 必ず最初はローディング状態とする
                player_store.is_loading = true;

                // DPlayer のスマホ向け UI ではミュート解除用の音量ボタンがないため、PC 向け UI の保存値だけ参照する
                const should_keep_muted_after_live_startup =
                    this.player.container.classList.contains('dplayer-mobile') === false &&
                    localStorage.getItem('dplayer-is-muted') === 'true';

                // 再生準備中の音声を出さないため、一時的にミュートする
                // 保存済みミュートと区別し、volumechange 側で保存値を上書きしないようにする
                this.is_live_startup_temporary_muted = this.player.video.muted === false;
                this.player.video.muted = true;

                // この時点で HTMLVideoElement.paused が true のとき、再生できるようになるまで 0.05 秒間を開けて 5 回試す
                if (this.player.video.paused === true) {
                    let attempts = 0;
                    const maxAttempts = 5;  // 試行回数
                    const attemptInterval = 0.05;  // 試行間隔 (秒)
                    const attemptPlay = async (): Promise<void> => {
                        if (attempts >= maxAttempts) {
                            console.warn(`\u001b[31m[PlayerController] Failed to start playback after ${maxAttempts} attempts.`);
                            return;
                        }
                        try {
                            await this.player?.video.play();
                            console.log('\u001b[31m[PlayerController] Playback started successfully.');
                        } catch (error) {
                            console.warn(`\u001b[31m[PlayerController] Attempt ${attempts + 1} to start playback failed:`, error);
                            attempts++;
                            await Utils.sleep(attemptInterval);
                            await attemptPlay();
                        }
                    };
                    await attemptPlay();
                }

                // 再生準備ができた段階で再生バッファを調整し、再生準備ができた段階でローディング中の背景写真を非表示にするイベントハンドラーを登録
                let on_canplay_called = false;
                const on_canplay = async () => {

                    // 重複実行を回避する
                    if (this.player === null) return;
                    if (on_canplay_called === true) return;
                    this.player.video.oncanplay = null;
                    this.player.video.oncanplaythrough = null;
                    on_canplay_called = true;

                    // 再生バッファ調整のため、一旦停止させる
                    // this.player.video.pause() を使うとプレイヤーの UI アイコンが停止してしまうので、代わりに playbackRate を使う
                    console.log('\u001b[31m[PlayerController] Buffering...');
                    this.player.video.playbackRate = 0;

                    // 再生バッファが live_playback_buffer_seconds を超えるまで 0.1 秒おきに再生バッファをチェックする
                    // 再生バッファが live_playback_buffer_seconds を切ると再生が途切れやすくなるので (特に動きの激しい映像)、
                    // 再生開始までの時間を若干犠牲にして、再生バッファの調整と同期に時間を割く
                    // live_playback_buffer_seconds の値は mpegts.js の liveSyncTargetLatency 設定に渡す値と共通
                    const live_playback_buffer_seconds = this.live_playback_buffer_seconds;  // 毎回取得すると負荷が掛かるのでキャッシュする
                    let current_playback_buffer_sec = this.getPlaybackBufferSeconds();
                    while (current_playback_buffer_sec < live_playback_buffer_seconds) {
                        await Utils.sleep(0.1);
                        current_playback_buffer_sec = this.getPlaybackBufferSeconds();
                    }

                    // 再生バッファ調整のため一旦停止していた再生を再び開始
                    this.player.video.playbackRate = 1;
                    console.log('\u001b[31m[PlayerController] Buffering completed.');

                    // ローディング状態を解除し、映像を表示する
                    player_store.is_loading = false;

                    // バッファリング中の Progress Circular を非表示にする
                    player_store.is_video_buffering = false;

                    // この時点で再生が開始できていない場合、再生状態の復旧を試みる
                    this.recoverPlayback();

                    if (channels_store.channel.current.is_radiochannel === true) {
                        // ラジオチャンネルでは引き続き映像の代わりとしてローディング中の背景写真を表示し続ける
                        player_store.is_background_display = true;
                    } else {
                        // ローディング中の背景写真をフェードアウト
                        player_store.is_background_display = false;
                    }

                    // ユーザーがミュートを保存している場合は、再生開始時のフェードインでミュートを解除しない
                    if (should_keep_muted_after_live_startup === true) {
                        this.is_live_startup_temporary_muted = false;
                    } else {
                        this.is_live_startup_temporary_muted = false;
                        this.player.video.muted = false;
                        // ミュート中でない場合だけフェードインする (いきなり再生されるよりも体験が良い)
                        // 開始音量を 0 に下げてから、保存されている音量まで徐々に上げる
                        this.player.video.volume = 0;
                        // 0.5 秒間かけて 0 から current_volume まで音量を上げる
                        const current_volume = this.player.user.get('volume');  // 0.0 ~ 1.0 の範囲
                        const volume_step = current_volume / 10;
                        for (let i = 0; i < 10; i++) {  // 10 回に分けて音量を上げる
                            await Utils.sleep(0.5 / 10);
                            // 音量が current_volume を超えないようにする
                            // 浮動小数点絡みの問題 (丸め誤差) が出るため小数第3位で切り捨てる
                            this.player.video.volume = Math.min(Utils.mathFloor(this.player.video.volume + volume_step, 3), current_volume);
                        }
                        // 最後に current_volume に設定し直す
                        // 上記ロジックでは丸め誤差の関係で完全に current_volume とは一致しないことがあるため
                        this.player.video.volume = current_volume;
                    }
                };
                this.player.video.oncanplay = on_canplay;
                this.player.video.oncanplaythrough = on_canplay;

                // 万が一 canplay(through) が発火しなかった場合のために (ほぼ Safari 向け) 、
                // mpegts.js 側でメディア情報が取得できたタイミングでも再生開始を試みる
                // 特に Safari 18 以降では MSE の canplay(through) が場合によっては発火しなかったり、発火が異常に遅かったりする…
                // Safari 18 以降、MSE において canplay(through) の発火タイミングと readyState の値は信頼できない
                this.player.plugins.mpegts?.on(mpegts.Events.MEDIA_INFO, async (info: {[key: string]: any}) => {
                    console.log('\u001b[31m[PlayerController] mpegts.js media info:', info);
                    // 一応ブラウザネイティブの canplay(through) を優先したいので、0.25 秒待ってから再生開始を試みる
                    // 既に再生開始処理を実行済みの場合は実行しない
                    await Utils.sleep(0.25);
                    if (on_canplay_called === false) {
                        console.warn('\u001b[31m[PlayerController] mpegts.js media info fired, but canplay(through) event not fired. Trying to manually start playback.');
                        on_canplay();
                    }
                });

                // 万が一 canplay(through) が発火しなかった場合のために (ほぼ Safari 向け) 、
                // 非同期で 0.05 秒おきに直接 readyState === HAVE_ENOUGH_DATA かどうかを確認する
                // ほとんどのケースでは 先に上記 mpegts.js の MEDIA_INFO イベントが発火するため、この処理は実行されない
                (async () => {
                    let have_future_data_count = 0;
                    while (this.player !== null && this.player.video.readyState < 4) {
                        // プレイヤーが充分と判断する基準はまちまちでブラウザによっては HAVE_FUTURE_DATA のままタイムアウトするので
                        // HAVE_FUTURE_DATA がおおむね 5 秒つづけば HAVE_ENOUGH_DATA 扱いする
                        if (this.player.video.readyState < 3) {
                            have_future_data_count = 0;
                        } else if (++have_future_data_count > 100) {
                            break;
                        }
                        await Utils.sleep(0.05);
                    }
                    // ループを終えた時点で readyState === HAVE_ENOUGH_DATA になっているので、再生開始を試みる
                    // 既に再生開始処理を実行済みの場合は実行しない
                    await Utils.sleep(0.1);
                    if (on_canplay_called === false) {
                        console.warn('\u001b[31m[PlayerController] canplay(through) event not fired. Trying to manually start playback.');
                        on_canplay();
                    }
                })();

                // もしライブストリームのステータスが ONAir にも関わらず 15 秒以上バッファリング中で canplaythrough が発火しない場合、
                // ロードに失敗したとみなし PlayerController の再起動を要求する
                await Utils.sleep(15);
                if (this.destroyed === true || this.player === null) return;
                if (player_store.live_stream_status === 'ONAir' && player_store.is_video_buffering === true && on_canplay_called === false) {
                    player_store.event_emitter.emit('PlayerRestartRequired', {
                        message: '再生開始までに時間が掛かっています。プレイヤーを再起動しています…',
                    });
                }

            // ビデオ視聴のみ
            } else {

                // hls.js の初期化時に startPosition を指定したことで、シーク時に常に startPosition に対応する HLS セグメントが
                // ロードされるようになってしまうため、画質切り替えが完了する前に startPosition をデフォルト値の -1 に無理やり戻す
                // こうすることで startPosition を指定しつつ、シーク時は従来通りシーク先のセグメントから先読みが開始されるようになる
                const hls_plugin = this.player.plugins.hls;
                if (hls_plugin !== undefined) {
                    const resetStartPosition = () => {
                        hls_plugin.off(Hls.Events.FRAG_BUFFERED, resetStartPosition);
                        hls_plugin.config.startPosition = -1;
                        const internal_hls = hls_plugin as unknown as {
                            streamController?: {
                                startPosition?: number;
                                nextLoadPosition?: number;
                            };
                        };
                        if (internal_hls.streamController) {
                            internal_hls.streamController.startPosition = -1;
                            if (hls_plugin.media) {
                                internal_hls.streamController.nextLoadPosition = hls_plugin.media.currentTime;
                            }
                        }
                    };
                    hls_plugin.on(Hls.Events.FRAG_BUFFERED, resetStartPosition);

                    // 通常の HLS 配信が通信エラーで復旧不能になった場合だけ、同じ録画の保存版へ現在位置を保って切り替える
                    hls_plugin.on(Hls.Events.ERROR, async (_event, data) => {
                        if (data.fatal !== true || data.type !== Hls.ErrorTypes.NETWORK_ERROR ||
                            player_store.is_offline_playback === true || this.is_offline_fallback_in_progress === true) {
                            return;
                        }
                        this.is_offline_fallback_in_progress = true;
                        const offlineVideo = await OfflineVideos.getVideo(player_store.recorded_program.id);
                        if (this.destroyed === true || this.player === null || offlineVideo === null) {
                            this.is_offline_fallback_in_progress = false;
                            return;
                        }

                        // 保存時点の番組情報と保存世代を同時に切り替え、オンライン側の別ファイル情報を保存映像へ混在させない
                        player_store.recorded_program = offlineVideo.program;
                        player_store.is_offline_playback = true;
                        player_store.offline_video = offlineVideo;
                        player_store.event_emitter.emit('PlayerRestartRequired', {
                            message: '通信できないため、オフライン保存した映像へ切り替えました。',
                            should_resume_quality: false,
                            is_error_message: false,
                        });
                    });
                } else if (this.player.type === 'hls') {
                    // 実はなぜか hls.js を使わずとも Safari では普通に Native HLS 再生できてしまうようなので、警告を出しつつ何もしない
                    // DPlayer 側の機能により、Native HLS 再生であっても字幕は表示される
                    console.warn('\u001b[31m[PlayerController] hls.js plugin not found. (Native HLS playback may be supported on Safari.)');
                    this.player.notice('お使いの iOS / iPadOS Safari は hls.js での再生に対応していません。代わりに Native HLS での再生を試みますが、正常に再生できない可能性があります。',
                        undefined, undefined, '#FFA86A');
                }

                // 必ず最初はローディング状態で、背景写真を表示する
                player_store.is_loading = true;
                player_store.is_background_display = true;

                // 再生準備ができた段階でローディング中の背景写真を非表示にするイベントハンドラーを登録
                let on_canplay_called = false;
                const on_canplay = async () => {

                    // 重複実行を回避する
                    if (this.player === null) return;
                    if (on_canplay_called === true) return;
                    this.player.video.oncanplay = null;
                    this.player.video.oncanplaythrough = null;
                    on_canplay_called = true;

                    // ローディング状態を解除し、映像を表示する
                    player_store.is_loading = false;

                    // バッファリング中の Progress Circular を非表示にする
                    player_store.is_video_buffering = false;

                    // ローディング中の背景写真をフェードアウト
                    player_store.is_background_display = false;
                };
                this.player.video.oncanplay = on_canplay;
                this.player.video.oncanplaythrough = on_canplay;

                // HTMLVideoElement ネイティブの再生時エラーのイベントハンドラーを登録
                // HLS 再生時にブラウザが呼び出す HW デコーダーがクラッシュした場合など、意図せず発生してしまうことがある
                // プレイヤー自体の破棄・再生成以外では基本復旧できないので、PlayerController の再起動を要求する
                if (this.player.type !== 'mpeg2toh264') this.player.on('error', async (event: MediaError) => {

                    // DPlayer がすでに破棄されていれば何もしない
                    if (this.player === null) {
                        return;
                    }

                    // ライブ視聴時とは異なり、録画なので待たなくても再起動できる
                    if (this.player.video.error) {
                        const media_error = this.player.video.error;
                        console.error('\u001b[31m[PlayerController] HTMLVideoElement error event:', media_error);
                        // Original再生で壊れた音声パケットを踏んだ場合は、サーバーオフセット配信で少し先から再開する
                        // クライアントシークだけでは壊れた先頭データが先にデコードされて再発するため
                        const is_audio_decode_error = this.player.type === 'mpegts' &&
                            player_store.is_offline_playback === false &&
                            media_error.code === 3 &&
                            media_error.message.includes('PIPELINE_ERROR_DECODE') &&
                            media_error.message.includes('Failed to send audio packet for decoding');
                        if (is_audio_decode_error === true &&
                            this.original_mpegts_decode_recovery_attempts <
                                PlayerController.ORIGINAL_MPEGTS_DECODE_RECOVERY_MAX_ATTEMPTS) {
                            this.original_mpegts_decode_recovery_attempts++;
                            const pos = this.getPlaybackPosition(this.player.video.currentTime);
                            const target = Math.max(pos, this.original_mpegts_decode_recovery_seek_seconds) +
                                PlayerController.ORIGINAL_MPEGTS_DECODE_RECOVERY_SKIP_SECONDS;
                            this.original_mpegts_decode_recovery_seek_seconds = target;
                            this.player.notice('デコードエラーが発生しました。少し先から再生を再開しています…');
                            this.seekToAbsolute(target, true);
                            return;
                        }
                        player_store.event_emitter.emit('PlayerRestartRequired', {
                            message: `再生中にエラーが発生しました。(Native: ${media_error.code}: ${media_error.message}) プレイヤーを再起動しています…`,
                        });
                    } else {
                        // MediaError オブジェクトは場合によっては存在しないことがあるらしい…
                        // 存在しない場合は unknown error として扱う
                        player_store.event_emitter.emit('PlayerRestartRequired', {
                            message: '再生中にエラーが発生しました。(Native: unknown error) プレイヤーを再起動しています…',
                        });
                    }
                });

                // mpeg2toh264 の再生中になんらかの再生エラーが発生した場合は、エラー状態を明示するために自動で HLS 画質へ切り替わらないようにする
                if (this.player.type === 'mpeg2toh264' && this.player.plugins.mpeg2toh264) {
                    this.player.plugins.mpeg2toh264.addEventListener('error', () => {
                        this.player?.pause();
                    }, {once: true});
                }
            }
        };

        // 初回実行
        on_init_or_quality_change();

        // 画質切り替え開始時のイベント
        this.player.on('quality_start', on_init_or_quality_change);

        // 動画の統計情報の表示/非表示を切り替える隠しコマンドのイベントハンドラーを登録
        // iOS / iPadOS Safari では DPlayer 側の contextmenu が長押ししても発火しないため、代替の表示手段として用意
        // 番組情報タブ内の NEXT >> を 500ms 以内に3回連続でタップすると統計情報の表示/非表示が切り替わる
        // イベントを重複定義しないように、あえて ontouchstart を使う
        let tap_count = 0;
        let last_tap = 0;
        const element = document.querySelector<HTMLDivElement>('.program-info__next');
        if (element !== null) {
            element.ontouchstart = () => {
                if (this.player === null) return;
                const current_time = new Date().getTime();
                const time_difference = current_time - last_tap;
                if (time_difference < 500 && time_difference > 0) {
                    tap_count++;
                    if (tap_count === 3) {
                        this.player.infoPanel.toggle();
                        tap_count = 0;
                    }
                }
                last_tap = current_time;
            };
        }

        // ビデオ視聴時のみ実行する処理
        if (this.playback_mode === 'Video') {

            // 再生位置の変更（再生の進行状況）を Comment.vue にイベントとして通知する
            this.player.on('timeupdate', () => {
                if (!this.player || !this.player.video) {
                    return;
                }
                player_store.event_emitter.emit('PlaybackPositionChanged', {
                    playback_position: this.getPlaybackPosition(this.player.video.currentTime),
                });
            });

            // 録画中のスナップショット末尾まで再生したときは、続きが保存されていれば読み直して再生を続ける
            // 続きがまだ安全余裕を超えていない場合は、少し待ってからプレイヤーを再起動するよう案内する
            this.player.on('ended', async () => {
                if (!this.player || !this.player.video || player_store.is_offline_playback === true) {
                    return;
                }
                if (player_store.recorded_program.recorded_video.status !== 'Recording') {
                    return;
                }
                const video_id = player_store.recorded_program.id;
                const current_time = this.player.video.currentTime;
                const latest_recorded_program = await Videos.fetchVideo(video_id);
                if (this.destroyed === true || !this.player || player_store.recorded_program.id !== video_id) {
                    return;
                }
                if (latest_recorded_program === null) {
                    this.player.notice('録画中の続きを取得できませんでした。少し待ってからプレイヤーを再起動してください。');
                    return;
                }
                player_store.recorded_program = latest_recorded_program;
                const latest_video = latest_recorded_program.recorded_video;
                const playable_duration = latest_video.status === 'Recording' ? latest_video.duration - 12 : latest_video.duration;
                if (playable_duration > current_time + 1) {
                    player_store.event_emitter.emit('PlayerRestartRequired', {
                        message: '録画中の続きを読み込みました。',
                        is_error_message: false,
                    });
                } else if (latest_video.status === 'Recording') {
                    this.player.notice('録画中です。続きは少し待ってからプレイヤーを再起動してください。');
                }
            });

            // 視聴履歴の更新処理
            // timeupdate イベントを間引いて処理
            // ここで登録したイベントは、destroy() を実行した際にプレイヤーごと破棄される
            let last_timeupdate_fired_at = 0;
            this.player.on('timeupdate', () => {
                if (!this.player || !this.player.video) {
                    return;
                }
                // 前回 timeupdate イベントが発火した時刻から WATCHED_HISTORY_UPDATE_INTERVAL 秒間は処理を実行しない（間引く）
                const now = new Date().getTime();
                if (now - last_timeupdate_fired_at < PlayerController.WATCHED_HISTORY_UPDATE_INTERVAL * 1000) {
                    return;
                }
                last_timeupdate_fired_at = now;
                const current_time = this.player.video.currentTime;
                const video_id = player_store.recorded_program.id;
                const history_index = settings_store.settings.watched_history.findIndex(
                    history => history.video_id === video_id
                );
                // 視聴履歴が既に登録されている場合のみ、現在の再生位置を更新
                if (history_index !== -1) {
                    settings_store.settings.watched_history[history_index].last_playback_position = current_time;
                    settings_store.settings.watched_history[history_index].updated_at = Utils.time();
                    console.log(`\u001b[31m[PlayerController] Last playback position updated. (Video ID: ${video_id}, last_playback_position: ${current_time})`);
                }
            });

            // 視聴開始から WATCHED_HISTORY_THRESHOLD_SECONDS 秒間このページが開かれ続けていたら、視聴履歴に追加する
            this.watched_history_threshold_timer_id = window.setTimeout(() => {
                if (!this.player || !this.player.video) {
                    return;
                }
                const video_id = player_store.recorded_program.id;
                const history_index = settings_store.settings.watched_history.findIndex(
                    history => history.video_id === video_id
                );
                // まだ視聴履歴に存在しない場合のみ追加
                if (history_index === -1) {
                    // 視聴履歴が最大件数に達している場合は、最も古い履歴を削除
                    if (settings_store.settings.watched_history.length >= settings_store.settings.video_watched_history_max_count) {
                        // 最も古い created_at のタイムスタンプを持つ履歴のインデックスを探す
                        const oldest_index = settings_store.settings.watched_history.reduce((oldest_idx, current, idx, arr) => {
                            return current.created_at < arr[oldest_idx].created_at ? idx : oldest_idx;
                        }, 0);
                        // 最も古い履歴を削除
                        settings_store.settings.watched_history.splice(oldest_index, 1);
                    }
                    settings_store.settings.watched_history.push({
                        video_id: video_id,
                        last_playback_position: this.player.video.currentTime,
                        created_at: Utils.time(),  // 秒単位
                        updated_at: Utils.time(),  // 秒単位
                    });
                    console.log(`\u001b[31m[PlayerController] Watched history added. (Video ID: ${video_id}, last_playback_position: ${this.player.video.currentTime})`);
                }
            }, PlayerController.WATCHED_HISTORY_THRESHOLD_SECONDS * 1000);
        }
    }


    /**
     * DPlayer のフルスクリーン関係のメソッドを無理やり上書きし、KonomiTV の UI と統合する
     * 上書き元のコードは https://github.com/tsukumijima/DPlayer/blob/master/src/ts/fullscreen.ts にある
     */
    private setupFullscreenHandler(): void {
        assert(this.player !== null);
        const player_store = usePlayerStore();

        // フルスクリーンにするコンテナ要素 (ページ全体)
        const fullscreen_container = document.body;

        // フルスクリーンかどうか
        this.player.fullScreen.isFullScreen = (type?: DPlayerType.FullscreenType) => {
            return !!(document.fullscreenElement || document.webkitFullscreenElement);
        };

        // フルスクリーンをリクエスト
        this.player.fullScreen.request = (type?: DPlayerType.FullscreenType) => {
            assert(this.player !== null);
            // すでにフルスクリーンだったらキャンセルする
            if (this.player.fullScreen.isFullScreen()) {
                this.player.fullScreen.cancel();
                return;
            }
            // フルスクリーンをリクエスト
            // Safari は webkit のベンダープレフィックスが必要
            fullscreen_container.requestFullscreen = fullscreen_container.requestFullscreen || fullscreen_container.webkitRequestFullscreen;
            if (fullscreen_container.requestFullscreen) {
                fullscreen_container.requestFullscreen();
            } else {
                // フルスクリーンがサポートされていない場合はエラーを表示
                this.player.notice('iPhone Safari は動画のフルスクリーン表示に対応していません。', undefined, undefined, '#FF6F6A');
                return;
            }
            // 画面の向きを横に固定 (Screen Orientation API がサポートされている場合)
            if (screen.orientation) {
                screen.orientation.lock('landscape').catch(() => {});
            }
        };

        // フルスクリーンをキャンセル
        this.player.fullScreen.cancel = (type?: DPlayerType.FullscreenType) => {
            // フルスクリーンを終了
            // Safari は webkit のベンダープレフィックスが必要
            document.exitFullscreen = document.exitFullscreen || document.webkitExitFullscreen;
            if (document.exitFullscreen) {
                document.exitFullscreen();
            }
            // 画面の向きの固定を解除
            if (screen.orientation) {
                screen.orientation.unlock();
            }
        };

        // フルスクリーン状態が変化した時のイベントハンドラーを登録
        // 複数のイベントを重複登録しないよう、あえて onfullscreenchange を使う
        const fullscreen_handler = () => {
            assert(this.player !== null);
            player_store.is_fullscreen = this.player.fullScreen.isFullScreen() === true;
        };
        if (fullscreen_container.onfullscreenchange !== undefined) {
            fullscreen_container.onfullscreenchange = fullscreen_handler;
        } else if (fullscreen_container.onwebkitfullscreenchange !== undefined) {
            fullscreen_container.onwebkitfullscreenchange = fullscreen_handler;
        }
    }


    /**
     * DPlayer の設定パネルを無理やり拡張し、KonomiTV 独自の項目を追加する
     */
    private setupSettingPanelHandler(): void {
        assert(this.player !== null);
        const player_store = usePlayerStore();

        // 設定パネルの開閉を把握するためモンキーパッチを追加し、PlayerStore に通知する
        const original_hide = this.player.setting.hide;
        const original_show = this.player.setting.show;
        this.player.setting.hide = () => {
            if (this.player === null) return;
            original_hide.call(this.player.setting);
            player_store.is_player_setting_panel_open = false;
        };
        this.player.setting.show = () => {
            if (this.player === null) return;
            original_show.call(this.player.setting);
            player_store.is_player_setting_panel_open = true;
        };

        const is_offline_playback = this.playback_mode === 'Video' && player_store.is_offline_playback === true;

        // オフライン再生では通信節約モードや画質プロファイル切り替えは無関係なので、該当スイッチを設定パネルへ追加しない
        if (is_offline_playback === false) {
            // モバイル回線プロファイルに切り替えるボタンを動的に追加する
            // DPlayer の設定パネルは画質・音声・再生速度の順なので、再生速度の直後へ挿入する
            // ライブでは再生速度項目が非表示のため、見た目上は音声の直下に出る
            this.player.template.speed.insertAdjacentHTML('afterend', `
                <div class="dplayer-setting-item dplayer-setting-mobile-profile">
                    <span class="dplayer-label">モバイル回線向け画質</span>
                    <div class="dplayer-toggle">
                        <input class="dplayer-mobile-profile-setting-input" type="checkbox" name="dplayer-toggle-mobile-profile">
                        <label for="dplayer-toggle-mobile-profile" style="--theme-color:#E64F97"></label>
                    </div>
                </div>
            `);

            // デフォルトのチェック状態を画質プロファイルタイプに合わせる
            const toggle_mobile_profile_input = this.player.container.querySelector<HTMLInputElement>('.dplayer-mobile-profile-setting-input')!;
            toggle_mobile_profile_input.checked = this.quality_profile_type === 'Cellular';

            // モバイル回線プロファイルに切り替えるボタンがクリックされた時のイベントハンドラーを登録
            const toggle_mobile_profile_button = this.player.container.querySelector('.dplayer-setting-mobile-profile')!;
            toggle_mobile_profile_button.addEventListener('click', () => {
                // チェックボックスの状態を切り替える
                toggle_mobile_profile_input.checked = !toggle_mobile_profile_input.checked;
                // 画質プロファイルをモバイル回線向けに切り替えてから、プレイヤーを再起動
                if (toggle_mobile_profile_input.checked) {
                    this.quality_profile_type = 'Cellular';
                    player_store.selected_quality_profile_type = this.quality_profile_type;
                    player_store.event_emitter.emit('PlayerRestartRequired', {
                        message: 'モバイル回線向けの画質プロファイルに切り替えました。',
                        // 他の通知と被らないように、メッセージを遅らせて表示する
                        message_delay_seconds: this.quality_profile.tv_low_latency_mode || this.playback_mode === 'Video' ? 2 : 4.5,
                        is_error_message: false,
                        // モバイル回線プロファイル切り替え時、切り替え後の画質プロファイルのデフォルト画質を優先する
                        should_resume_quality: false,
                    });
                // 画質プロファイルを Wi-Fi 回線向けに切り替えてから、プレイヤーを再起動
                } else {
                    this.quality_profile_type = 'Wi-Fi';
                    player_store.selected_quality_profile_type = this.quality_profile_type;
                    player_store.event_emitter.emit('PlayerRestartRequired', {
                        message: 'Wi-Fi 回線向けの画質プロファイルに切り替えました。',
                        // 他の通知と被らないように、メッセージを遅らせて表示する
                        message_delay_seconds: this.quality_profile.tv_low_latency_mode || this.playback_mode === 'Video' ? 2 : 4.5,
                        is_error_message: false,
                        // Wi-Fi プロファイル切り替え時、切り替え後の画質プロファイルのデフォルト画質を優先する
                        should_resume_quality: false,
                    });
                }
            });
        }

        // 設定パネルにL字画面のクロップ設定を表示するボタンを動的に追加する
        this.player.template.settingOriginPanel.insertAdjacentHTML('beforeend', `
            <div class="dplayer-setting-item dplayer-setting-lshaped-screen-crop">
                <span class="dplayer-label">Ｌ字画面のクロップ</span>
                <div class="dplayer-toggle">
                    <svg xmlns="http://www.w3.org/2000/svg" version="1.1" viewBox="0 0 32 32">
                        <path d="M22 16l-10.105-10.6-1.895 1.987 8.211 8.613-8.211 8.612 1.895 1.988 8.211-8.613z"></path>
                    </svg>
                </div>
            </div>
        `);

        // L字画面のクロップ設定モーダルを表示するボタンがクリックされたときのイベントハンドラーを登録
        this.player.template.settingOriginPanel.querySelector('.dplayer-setting-lshaped-screen-crop')!.addEventListener('click', () => {
            assert(this.player !== null);
            // 設定パネルを閉じる
            this.player.setting.hide();
            // L字画面のクロップ設定モーダルを表示する
            player_store.lshaped_screen_crop_settings_modal = true;
        });

        // 設定パネルにショートカット一覧を表示するボタンを動的に追加する
        // スマホなどのタッチデバイスでは基本キーボードが使えないため、タッチデバイスの場合はボタンを表示しない
        if (Utils.isTouchDevice() === false) {
            this.player.template.settingOriginPanel.insertAdjacentHTML('beforeend', `
                <div class="dplayer-setting-item dplayer-setting-keyboard-shortcut">
                    <span class="dplayer-label">キーボードショートカット</span>
                    <div class="dplayer-toggle">
                        <svg xmlns="http://www.w3.org/2000/svg" version="1.1" viewBox="0 0 32 32">
                            <path d="M22 16l-10.105-10.6-1.895 1.987 8.211 8.613-8.211 8.612 1.895 1.988 8.211-8.613z"></path>
                        </svg>
                    </div>
                </div>
            `);

            // ショートカット一覧モーダルを表示するボタンがクリックされたときのイベントハンドラーを登録
            this.player.template.settingOriginPanel.querySelector('.dplayer-setting-keyboard-shortcut')!.addEventListener('click', () => {
                assert(this.player !== null);
                // 設定パネルを閉じる
                this.player.setting.hide();
                // ショートカットキー一覧モーダルを表示する
                player_store.shortcut_key_modal = true;
            });
        }
    }


    /*
     * L字画面のクロップ設定に応じて映像のクロップを変更する
     */
    private setupLShapedScreenCropHandler(): void {
        assert(this.player !== null);
        const settings_store = useSettingsStore();

        // Deinterlacer の動作中は video と Canvas をまとめたコンテナへ同じクロップ変形を適用する
        const get_video_element = (): HTMLElement => {
            const deinterlacer = this.player?.plugins.mpeg2toh264?.deinterlacer;
            if (deinterlacer instanceof Deinterlacer && deinterlacer.running === true) {
                return deinterlacer.container;
            }
            return this.player!.video;
        };
        let video_element = get_video_element();
        // 画質切り替え後に新しい映像要素が生成されるため、画質切り替え後にリサイズ対象を更新する
        this.player.on('quality_end', () => {
            if (!this.player || !this.player.video) {
                return;
            }
            video_element.style.position = '';
            video_element.style.transform = '';
            video_element.style.transformOrigin = '';
            video_element = get_video_element();
            crop();
        });
        // デインタレース用 Canvas は映像の走査方式が判明した後に動き始めるため、再生可能時にも対象を更新する
        this.player.on('canplay', () => {
            const current_video_element = get_video_element();
            if (video_element !== current_video_element) {
                video_element.style.position = '';
                video_element.style.transform = '';
                video_element.style.transformOrigin = '';
                video_element = current_video_element;
                crop();
            }
        });

        // 現在の設定状態を DOM に反映する関数
        // 以前 TVRemotePlus で実装した際のコードをほぼそのまま移植した
        // ref: https://github.com/tsukumijima/TVRemotePlus/blob/master/htdocs/files/index.js#L410-L536
        const crop = () => {

            // L字画面のクロップが無効なときはスタイルを削除
            if (settings_store.settings.lshaped_screen_crop_enabled === false) {
                video_element.style.position = '';
                video_element.style.transform = '';
                video_element.style.transformOrigin = '';
                return;
            }

            // 現在の設定値を取得
            const lshaped_screen_crop_zoom_level = settings_store.settings.lshaped_screen_crop_zoom_level;
            const lshaped_screen_crop_x_position = settings_store.settings.lshaped_screen_crop_x_position;
            const lshaped_screen_crop_y_position = settings_store.settings.lshaped_screen_crop_y_position;
            const lshaped_screen_crop_zoom_origin = settings_store.settings.lshaped_screen_crop_zoom_origin;

            // 全てデフォルト（オフ）状態ならスタイルを削除
            // 空文字を入れると style 属性から当該スタイルが除去される
            if (lshaped_screen_crop_zoom_level === 100 && lshaped_screen_crop_x_position === 0 && lshaped_screen_crop_y_position === 0) {
                video_element.style.position = '';
                video_element.style.transform = '';
                video_element.style.transformOrigin = '';
            } else {
                // transform をクリア
                video_element.style.position = 'relative';
                video_element.style.transform = '';

                // 拡大起点別に
                switch (lshaped_screen_crop_zoom_origin) {
                    // 右上
                    case 'TopRight': {
                        // 拡大起点を右上に設定
                        video_element.style.transformOrigin = 'right top';
                        // 動画の表示サイズを 100% として、拡大率を超えない範囲で座標をずらす
                        video_element.style.transform += `translateX(${(lshaped_screen_crop_zoom_level - 100) * (lshaped_screen_crop_x_position / 100)}%) `;
                        video_element.style.transform += `translateY(-${(lshaped_screen_crop_zoom_level - 100) * (lshaped_screen_crop_y_position / 100)}%) `;
                        break;
                    }
                    // 右下
                    case 'BottomRight': {
                        // 拡大起点を右下に設定
                        video_element.style.transformOrigin = 'right bottom';
                        // 動画の表示サイズを 100% として、拡大率を超えない範囲で座標をずらす
                        video_element.style.transform += `translateX(${(lshaped_screen_crop_zoom_level - 100) * (lshaped_screen_crop_x_position / 100)}%) `;
                        video_element.style.transform += `translateY(${(lshaped_screen_crop_zoom_level - 100) * (lshaped_screen_crop_y_position / 100)}%) `;
                        break;
                    }
                    // 左上
                    case 'TopLeft': {
                        // 拡大起点を左上に設定
                        video_element.style.transformOrigin = 'left top';
                        // 動画の表示サイズを 100% として、拡大率を超えない範囲で座標をずらす
                        video_element.style.transform += `translateX(-${(lshaped_screen_crop_zoom_level - 100) * (lshaped_screen_crop_x_position / 100)}%) `;
                        video_element.style.transform += `translateY(-${(lshaped_screen_crop_zoom_level - 100) * (lshaped_screen_crop_y_position / 100)}%) `;
                        break;
                    }
                    // 左下
                    case 'BottomLeft': {
                        // 拡大起点を左下に設定
                        video_element.style.transformOrigin = 'left bottom';
                        // 動画の表示サイズを 100% として、拡大率を超えない範囲で座標をずらす
                        video_element.style.transform += `translateX(-${(lshaped_screen_crop_zoom_level - 100) * (lshaped_screen_crop_x_position / 100)}%) `;
                        video_element.style.transform += `translateY(${(lshaped_screen_crop_zoom_level - 100) * (lshaped_screen_crop_y_position / 100)}%) `;
                        break;
                    }
                }

                // video 要素を拡大
                // transform は後ろから適用されるため、先にリサイズしておかないと正しく座標をずらせない
                // ref: https://techblog.kayac.com/css-transform-tips
                video_element.style.transform += `scale(${lshaped_screen_crop_zoom_level / 100})`;
            }
        };

        // 初回実行
        crop();

        // 設定値が変更されたときに実行
        this.lshaped_screen_crop_watchers = [
            watch(() => settings_store.settings.lshaped_screen_crop_enabled, crop, { immediate: true }),
            watch(() => settings_store.settings.lshaped_screen_crop_zoom_level, crop, { immediate: true }),
            watch(() => settings_store.settings.lshaped_screen_crop_x_position, crop, { immediate: true }),
            watch(() => settings_store.settings.lshaped_screen_crop_y_position, crop, { immediate: true }),
            watch(() => settings_store.settings.lshaped_screen_crop_zoom_origin, crop, { immediate: true }),
        ];
    }


    /**
     * KonomiTV 本体の UI を含むプレイヤー全体のコンテナ要素がリサイズされたときのイベントハンドラーを登録する
     */
    private setupPlayerContainerResizeHandler(): void {

        // 監視対象のプレイヤー全体のコンテナ要素
        const player_container_element = document.querySelector('.watch-player')!;

        // プレイヤー全体のコンテナ要素がリサイズされた際に発火するイベント
        const resize_handler = () => {

            // コメント描画領域の要素
            if (this.player === null) return;
            const comment_area_element = this.player.danmaku!.container;

            // コメント描画領域の幅から算出した、映像の要素の幅/高さ (px)
            // 実際の映像の要素の幅は BML ブラウザの ShadowDOM 内に入ると正確な算出ができないため、代わりにコメント描画領域の幅を使って算出する
            const video_element_width = comment_area_element.clientWidth;
            const video_element_height = comment_area_element.clientWidth * (9 / 16);

            // プレイヤー全体と映像の高さの差（レターボックス）から、コメント描画領域の高さを狭める必要があるかを判定する
            // 2で割っているのは単体の差を測るため
            if (player_container_element === null || player_container_element.clientHeight === null) return;
            const letter_box_height = (player_container_element.clientHeight - video_element_height) / 2;

            // コメント描画領域の高さがしきい値より小さい場合、コメント描画領域のアスペクト比を狭める
            // しきい値はデバイスの画面サイズや向きによって異なる
            // スマホ縦画面ではコメント描画領域を狭める必要がある上部のヘッダーがないため、しきい値を 0 にする
            const threshold = Utils.isSmartphoneVertical() ? 0 : Utils.isSmartphoneHorizontal() ? 50 : 66;
            if (letter_box_height < threshold) {

                // コメント描画領域に必要な上下マージン
                const comment_area_vertical_margin = (threshold - letter_box_height) * 2;

                // 狭めるコメント描画領域の幅
                // 映像の要素の幅をそのまま利用する
                const comment_area_width = video_element_width;

                // 狭めるコメント描画領域の高さ
                const comment_area_height = video_element_height - comment_area_vertical_margin;

                // 狭めるコメント描画領域のアスペクト比を求める
                // https://tech.arc-one.jp/asepct-ratio/
                const gcd = (x: number, y: number) => {  // 最大公約数を求める関数
                    if (y === 0) return x;
                    return gcd(y, x % y);
                };
                // 幅と高さの最大公約数を求める
                const gcd_result = gcd(comment_area_width, comment_area_height);
                // 幅と高さをそれぞれ最大公約数で割ってアスペクト比を算出
                const comment_area_height_aspect = `${comment_area_width / gcd_result} / ${comment_area_height / gcd_result}`;

                // 一時的に transition を無効化する
                // アスペクト比の設定は連続して行われるが、その際に transition が適用されるとワンテンポ遅れたアニメーションになってしまう
                comment_area_element.style.transition = 'none';

                // コメント描画領域に算出したアスペクト比を設定する
                comment_area_element.style.setProperty('--comment-area-aspect-ratio', comment_area_height_aspect);

                // コメント描画領域に必要な上下マージンを設定する
                comment_area_element.style.setProperty('--comment-area-vertical-margin', `${comment_area_vertical_margin}px`);

                // 0.2秒後に再び transition を有効化する
                // 0.2秒より前にもう一度リサイズイベントが来た場合はタイマーがクリアされるため実行されない
                window.setTimeout(() => comment_area_element.style.transition = '', 0.2 * 1000);

            } else {

                // コメント描画領域に設定したアスペクト比・上下マージンを削除する
                comment_area_element.style.removeProperty('--comment-area-aspect-ratio');
                comment_area_element.style.removeProperty('--comment-area-vertical-margin');
            }
        };

        // 初回実行
        resize_handler();

        // 要素の監視を開始
        this.player_container_resize_observer = new ResizeObserver(resize_handler);
        this.player_container_resize_observer.observe(player_container_element);
    }


    /**
     * 一定の条件に基づいてプレイヤーのコントロール UI の表示状態を切り替える
     * マウスが動いたりタップされた時に実行するタイマー関数で、3秒間何も操作がなければプレイヤーのコントロール UI を非表示にする
     * 本来は View 側に実装すべきだが、プレイヤー側のロジックとも密接に関連しているため PlayerController に実装した
     * @param event マウスやタッチイベント (手動実行する際は省略する)
     * @param is_player_region_event プレイヤー画面の中で発火したイベントなら true に設定する
     * @param timeout_seconds 何も操作がない場合にコントロール UI を非表示にするまでの秒数
     */
    private setControlDisplayTimer(
        event: Event | null = null,
        is_player_region_event: boolean = false,
        timeout_seconds: number = 3,
    ): void {
        const player_store = usePlayerStore();

        // タッチデバイスで mousemove 、あるいはタッチデバイス以外で touchmove か click が発火した時は実行じない
        if (Utils.isTouchDevice() === true  && event !== null && (event.type === 'mousemove')) return;
        if (Utils.isTouchDevice() === false && event !== null && (event.type === 'touchmove' || event.type === 'click')) return;

        // 以前セットされたタイマーを止める
        window.clearTimeout(this.player_control_ui_hide_timer_id);

        // 実行された際にプレイヤーのコントロール UI を非表示にするタイマー関数 (setTimeout に渡すコールバック関数)
        const player_control_ui_hide_timer = () => {

            // 万が一実行されたタイミングですでに DPlayer が破棄されていたら何もしない
            if (this.player === null) return;

            // Original 再生のシーク中は、完了するまでコントロール UI を表示し続ける
            if (this.is_original_seek_in_progress === true) {
                this.player_control_ui_hide_timer_id =
                    window.setTimeout(player_control_ui_hide_timer, timeout_seconds * 1000);
                return;
            }

            // コメント入力フォームが表示されているときは実行しない
            // タイマーを掛け直してから抜ける
            if (this.player.template.controller.classList.contains('dplayer-controller-comment')) {
                this.player_control_ui_hide_timer_id =
                    window.setTimeout(player_control_ui_hide_timer, timeout_seconds * 1000);  // 3秒後に再実行
                return;
            }

            // 設定パネルが開いている間は、操作中にコントロール UI を閉じない
            // 画質や音声などの設定パネルはマウス移動やタッチ操作が止まっても、ユーザーが閉じるまで表示を続ける
            if (player_store.is_player_setting_panel_open === true) {
                this.player_control_ui_hide_timer_id =
                    window.setTimeout(player_control_ui_hide_timer, timeout_seconds * 1000);
                return;
            }

            // コントロールを非表示にする
            player_store.is_control_display = false;

            // プレイヤーのコントロールと設定パネルを非表示にする
            this.player.controller.hide();
            this.player.setting.hide();
        };

        // 万が一実行されたタイミングですでに DPlayer が破棄されていたら何もしない
        if (this.player === null) return;

        // シーク中の操作でタイマーが更新されても、コントロール UI を表示状態に保つ
        if (this.is_original_seek_in_progress === true) {
            player_store.is_control_display = true;
            this.player.controller.show();
            this.player_control_ui_hide_timer_id =
                window.setTimeout(player_control_ui_hide_timer, timeout_seconds * 1000);
            return;
        }

        // タッチデバイスかつプレイヤー画面の中がタップされたとき
        if (Utils.isTouchDevice() === true && is_player_region_event === true) {

            // DPlayer 側のコントロール UI の表示状態に合わせる
            if (this.player.controller.isShow()) {

                // コントロールを表示する
                player_store.is_control_display = true;

                // プレイヤーのコントロールを表示する
                this.player.controller.show();

                // 3秒間何も操作がなければコントロールを非表示にする
                // 3秒間の間一度でもタッチされればタイマーが解除されてやり直しになる
                this.player_control_ui_hide_timer_id =
                    window.setTimeout(player_control_ui_hide_timer, timeout_seconds * 1000);

            } else {

                // コントロール UI を非表示にする
                player_store.is_control_display = false;

                // DPlayer 側のコントロール UI と設定パネルを非表示にする
                this.player.controller.hide();
                this.player.setting.hide();
            }

        // それ以外の画面がクリックされたとき
        } else {

            // コントロール UI を表示する
            player_store.is_control_display = true;

            // DPlayer 側のコントロール UI を表示する
            this.player.controller.show();

            // 3秒間何も操作がなければコントロールを非表示にする
            // 3秒間の間一度でもマウスが動けばタイマーが解除されてやり直しになる
            this.player_control_ui_hide_timer_id =
                window.setTimeout(player_control_ui_hide_timer, timeout_seconds * 1000);
        }
    }


    /**
     * DPlayer と PlayerManager を破棄し、再生を終了する
     * 常に init() で作成したものが destroy() ですべてクリーンアップされるように実装すべき
     * PlayerController の再起動を行う場合、基本外部から直接 await destroy() と await init() は呼び出さず、代わりに
     * player_store.event_emitter.emit('PlayerRestartRequired', 'プレイヤーを再起動しています…') のようにイベントを発火させるべき
     */
    public async destroy(): Promise<void> {
        const settings_store = useSettingsStore();
        const player_store = usePlayerStore();

        // すでに破棄されているのに再度実行してはならない
        if (this.destroyed === true) {
            return;
        }
        // すでに破棄中なら何もしない
        if (this.destroying === true) {
            return;
        }
        this.destroying = true;

        // 再起動前に保持していた映像を外し、古い動画要素のイベントからの解除も無効にする
        this.original_seek_frame_generation++;
        this.original_seek_frame_overlay?.remove();
        this.original_seek_frame_overlay = null;
        this.is_original_seek_in_progress = false;

        // 非同期の終了処理を待つ間に視聴画面の DOM が外れるため、先に字幕と文字スーパーの描画を止める
        // aribb24.js がサイズ 0 の Canvas に字幕を再描画すると例外になる
        this.player?.plugins.aribb24Caption?.hide();
        this.player?.plugins.aribb24Superimpose?.hide();

        // 視聴履歴の最終位置を更新
        // 現在の再生位置を取得するため、プレイヤーの破棄前に実行する必要がある
        if (this.playback_mode === 'Video' && this.player && this.player.video) {
            const history_index = settings_store.settings.watched_history.findIndex(
                history => history.video_id === player_store.recorded_program.id
            );
            if (history_index !== -1) {
                // 次再生するときにスムーズに再開できるよう、現在の再生位置の10秒前の位置を記録する
                const current_time = this.player.video.currentTime - 10;
                settings_store.settings.watched_history[history_index].last_playback_position = current_time;
                settings_store.settings.watched_history[history_index].updated_at = Utils.time();
                console.log(`\u001b[31m[PlayerController] Last playback position updated. (Video ID: ${player_store.recorded_program.id}, last_playback_position: ${current_time})`);
            }
        }

        console.log('\u001b[31m[PlayerController] Destroying...');

        // 登録されている PlayerManager をすべて破棄
        // CSS アニメーションの関係上、ローディング状態にする前に破棄する必要がある (特に LiveDataBroadcastingManager)
        // 同期処理すると時間が掛かるので、並行して実行する
        await Promise.all(this.player_managers.map(async (player_manager) => player_manager.destroy()));
        this.player_managers = [];

        // Screen Wake Lock API で確保した起動ロックを解放
        // 起動ロックが確保できていない場合は何もしない
        if (this.screen_wake_lock !== null) {
            this.screen_wake_lock.release();
            this.screen_wake_lock = null;
            console.log('\u001b[31m[PlayerController] Screen Wake Lock API: Screen Wake Lock released.');
        }

        // ローディング中の背景写真を隠す
        player_store.is_background_display = false;

        // 再びローディング状態にする
        player_store.is_loading = true;

        // コメントの取得に失敗した際のエラーメッセージを削除
        player_store.live_comment_init_failed_message = null;
        player_store.video_comment_init_failed_message = null;

        // 映像がフェードアウトするアニメーション (0.2秒) 分待ってから実行
        // この 0.2 秒の間に音量をフェードアウトさせる
        if (this.player !== null) {
            // 0.2 秒間かけて current_volume から 0 まで音量を下げる
            const current_volume = this.player.user.get('volume');  // 0.0 ~ 1.0 の範囲
            const volume_step = current_volume / 10;
            for (let i = 0; i < 10; i++) {  // 10 回に分けて音量を下げる
                await Utils.sleep(0.2 / 10);
                // ごく稀に映像が既に破棄されている or まだ再生開始されていない場合がある (?) ので、その場合は実行しない
                if (this.player && this.player.video) {
                    // 音量が 0 より小さくならないようにする
                    // 浮動小数点絡みの問題 (丸め誤差) が出るため小数第3位で切り捨てる
                    this.player.video.volume = Math.max(Utils.mathFloor(this.player.video.volume - volume_step, 3), 0);
                }
            }
            // 最後に音量を 0 に設定
            // 上記ロジックでは丸め誤差の関係で完全に 0 とは一致しないことがあるため
            this.player.video.volume = 0;
        }

        // タイマーを破棄
        if (this.live_force_seek_interval_timer_cancel !== null) {
            this.live_force_seek_interval_timer_cancel();
            this.live_force_seek_interval_timer_cancel = null;
        }
        if (this.video_keep_alive_interval_timer_cancel !== null) {
            this.video_keep_alive_interval_timer_cancel();
            this.video_keep_alive_interval_timer_cancel = null;
        }
        if (this.chase_comment_interval_timer_cancel !== null) {
            this.chase_comment_interval_timer_cancel();
            this.chase_comment_interval_timer_cancel = null;
        }
        if (this.original_duration_interval_timer_cancel !== null) {
            this.original_duration_interval_timer_cancel();
            this.original_duration_interval_timer_cancel = null;
        }
        if (this.original_duration_observer !== null) {
            this.original_duration_observer.disconnect();
            this.original_duration_observer = null;
        }
        if (this.chase_comment_close_sessions !== null) {
            this.chase_comment_close_sessions();
        }
        window.clearTimeout(this.watched_history_threshold_timer_id);
        window.clearTimeout(this.player_control_ui_hide_timer_id);

        // プレイヤー全体のコンテナ要素の監視を停止
        if (this.player_container_resize_observer !== null) {
            this.player_container_resize_observer.disconnect();
            this.player_container_resize_observer = null;
        }

        // L字画面のクロップ設定で使うウォッチャーを破棄
        if (this.lshaped_screen_crop_watchers.length > 0) {
            this.lshaped_screen_crop_watchers.forEach((unwatcher) => unwatcher());
            this.lshaped_screen_crop_watchers = [];
        }

        // DPlayer 本体を破棄
        // なぜか例外が出ることがあるので try-catch で囲む
        if (this.player !== null) {
            // プレイヤーの破棄を実行する前に、DPlayer 側に登録された HTMLVideoElement の error イベントハンドラーを全て削除
            // Safari のみ、削除しておかないと「動画の読み込みに失敗しました」というエラーが発生する
            if (this.player.events.events['error']) {
                this.player.events.events['error'] = [];
            }
            // 通常 this.player.destroy() が実行された後 mpegts.js も自動的に破棄されるのだが、Safari のみ
            // なぜか video.src = '' を実行した後に mpegts.js を破棄するとエラーというか挙動不審になるので、
            // あえて mpegts.js を明示的に先に破棄しておいて Safari の地雷を回避する
            if (this.player.plugins.mpegts) {
                try {
                    this.player.destroyMediaBackend();
                } catch (e) {
                    // 何もしない
                }
            }
            // 引数に true を指定して、破棄後も DPlayer 側の HTML 要素を保持する
            // これにより、チャンネルを切り替えるなどして再度初期化されるまでの僅かな間もプレイヤーのコントロール UI が表示される (動作はしない)
            // ここで HTML 要素を削除してしまうと、プレイヤーのコントロール UI が一瞬削除されることでちらつきが発生して見栄えが悪い
            // HTML 要素を保持する分、破棄中に描画されていたコメントも残ってしまうので、破棄前にコメントを全て削除する
            this.player.danmaku!.clear();
            try {
                this.player.destroy(true);
            } catch (e) {
                // 何もしない
            }
            this.player = null;
        }

        // 破棄済みかどうかのフラグを立てる
        this.destroying = false;
        this.destroyed = true;

        // PlayerStore にプレイヤーを破棄したことを通知
        player_store.is_player_initialized = false;

        console.log('\u001b[31m[PlayerController] Destroyed.');
    }
}

export default PlayerController;
