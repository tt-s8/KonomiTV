import { defineStore } from 'pinia';


/**
 * 録画番組一覧 (ビデオをみる) の絞り込みの状態を共有するストア
 * 設定には保存せず、メモリ上だけで持つ。再生ページなど「ビデオをみる」の中での移動では保持し、
 * 「ビデオをみる」の外へ移動したとき (router/index.ts) と、ページや端末を閉じたときに破棄して、絞り込み無しに戻す
 */
const useVideoFilterStore = defineStore('video-filter', {
    state: () => ({

        // 絞り込むチャンネルの ID のリスト (空のときは、すべてのチャンネル)
        channel_ids: [] as string[],

        // 絞り込むジャンルのリスト (空のときは、すべてのジャンル)
        // "大分類" (その大分類の配下のすべて) か、"大分類|中分類" の形式
        genres: [] as string[],
    }),
    getters: {

        /**
         * 絞り込みが有効 (チャンネルかジャンルが 1 つでも選択されている) かどうか
         */
        is_active: (state): boolean => state.channel_ids.length > 0 || state.genres.length > 0,
    },
    actions: {

        /**
         * 絞り込みを解除する (絞り込み無しに戻す)
         */
        reset(): void {
            this.channel_ids = [];
            this.genres = [];
        },
    },
});

export default useVideoFilterStore;
