<template>
    <div class="route-container">
        <HeaderBar />
        <main>
            <Navigation />
            <div class="recorded-programs-container-wrapper">
                <SPHeaderBar />
                <div class="recorded-programs-container">
                    <Breadcrumbs :crumbs="[
                        { name: 'ホーム', path: '/' },
                        { name: 'ビデオをみる', path: '/videos/' },
                        { name: '録画番組一覧', path: '/videos/programs', disabled: true },
                    ]" />
                    <RecordedProgramList
                        :title="Utils.isSmartphoneVertical() ? '録画番組' : '録画番組一覧'"
                        :programs="programs"
                        :total="total_programs"
                        :page="current_page"
                        :sortOrder="sort_order"
                        :isLoading="is_loading"
                        :showBackButton="true"
                        :showEmptyMessage="!is_loading"
                        @update:page="updatePage"
                        @update:sortOrder="updateSortOrder($event as SortOrder)">
                        <!-- 絞り込みのボタン (絞り込み中は色が変わる) -->
                        <template #actions>
                            <v-btn icon variant="text" density="comfortable" class="recorded-programs-filter-button"
                                :class="{'recorded-programs-filter-button--active': filterStore.is_active}"
                                aria-label="録画番組を絞り込む" v-ftooltip="'録画番組を絞り込む'" @click="is_filter_dialog_show = true">
                                <Icon :icon="filterStore.is_active ? 'fluent:filter-20-filled' : 'fluent:filter-20-regular'" width="22px" height="22px" />
                            </v-btn>
                        </template>
                        <template #after-header>
                            <!-- 「ビデオをみる」の最初の画面を録画番組一覧にしているときだけ、ホーム画面と同じ容量バーを表示する -->
                            <StorageUsage v-if="settingsStore.settings.video_start_page === 'Programs'" />
                            <!-- 絞り込み中の内容 (チップの×でその種類の絞り込みを解除する) -->
                            <div v-if="filterStore.is_active" class="recorded-programs-filter-summary">
                                <v-chip v-if="filterStore.channel_ids.length > 0" size="small" color="primary" variant="tonal" closable
                                    @click="is_filter_dialog_show = true" @click:close="filterStore.channel_ids = []">
                                    チャンネル: {{filterStore.channel_ids.length}}件
                                </v-chip>
                                <v-chip v-if="filterStore.genres.length > 0" size="small" color="primary" variant="tonal" closable
                                    @click="is_filter_dialog_show = true" @click:close="filterStore.genres = []">
                                    ジャンル: {{filterStore.genres.length}}件
                                </v-chip>
                                <v-btn size="small" variant="text" @click="filterStore.reset()">すべて解除</v-btn>
                            </div>
                        </template>
                    </RecordedProgramList>
                    <VideoFilterDialog v-model:show="is_filter_dialog_show" />
                </div>
            </div>
        </main>
    </div>
</template>
<script lang="ts" setup>

import { onMounted, onUnmounted, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';

import Breadcrumbs from '@/components/Breadcrumbs.vue';
import HeaderBar from '@/components/HeaderBar.vue';
import Navigation from '@/components/Navigation.vue';
import SPHeaderBar from '@/components/SPHeaderBar.vue';
import VideoFilterDialog from '@/components/Videos/Dialogs/VideoFilterDialog.vue';
import RecordedProgramList from '@/components/Videos/RecordedProgramList.vue';
import StorageUsage from '@/components/Videos/StorageUsage.vue';
import { IRecordedProgram, SortOrder } from '@/services/Videos';
import Videos from '@/services/Videos';
import useSettingsStore from '@/stores/SettingsStore';
import useUserStore from '@/stores/UserStore';
import useVideoFilterStore from '@/stores/VideoFilterStore';
import Utils from '@/utils';

// ルーター
const route = useRoute();
const router = useRouter();
const settingsStore = useSettingsStore();

// 絞り込み (チャンネル・ジャンル) の状態と、絞り込みダイアログの表示状態
const filterStore = useVideoFilterStore();
const is_filter_dialog_show = ref(false);

// 録画番組のリスト
const programs = ref<IRecordedProgram[]>([]);
const total_programs = ref(0);
const is_loading = ref(true);

// 現在のページ番号
const current_page = ref(1);

// 並び順
const sort_order = ref<SortOrder>('desc');

// 録画番組を取得
const fetchPrograms = async () => {
    const result = await Videos.fetchVideos(sort_order.value, current_page.value, null, {
        // 設定で非表示にしているキーワード (設定でオフのときは、何も非表示にしない)
        excludeKeywords: settingsStore.settings.video_hidden_keywords_enabled ? settingsStore.settings.video_hidden_keywords : [],
        channelIds: filterStore.channel_ids,
        genres: filterStore.genres,
    });
    if (result) {
        programs.value = result.recorded_programs;
        total_programs.value = result.total;
    }
    is_loading.value = false;
};

// ページを更新
const updatePage = async (page: number) => {
    current_page.value = page;
    is_loading.value = true;
    await router.replace({
        query: {
            ...route.query,
            page: page.toString(),
        },
    });
};

// 並び順を更新
const updateSortOrder = async (order: SortOrder) => {
    sort_order.value = order;
    current_page.value = 1;  // ページを1に戻す
    is_loading.value = true;
    await router.replace({
        query: {
            ...route.query,
            order,
            page: '1',
        },
    });
};

// クエリパラメータが変更されたら録画番組を再取得
watch(() => route.query, async (newQuery) => {
    // ページ番号を同期
    if (newQuery.page) {
        current_page.value = parseInt(newQuery.page as string);
    }
    // ソート順を同期
    if (newQuery.order) {
        sort_order.value = newQuery.order as SortOrder;
    }
    await fetchPrograms();
}, { deep: true });

// 絞り込みや、非表示にするキーワードが変更されたら、1 ページ目から録画番組を再取得する
watch([
    () => filterStore.channel_ids,
    () => filterStore.genres,
    () => settingsStore.settings.video_hidden_keywords_enabled,
    () => settingsStore.settings.video_hidden_keywords,
], async () => {
    is_loading.value = true;
    if (current_page.value !== 1) {
        // ページを 1 に戻す (クエリパラメータの変更を検知する上の watch が、録画番組を再取得する)
        current_page.value = 1;
        await router.replace({
            query: {
                ...route.query,
                page: '1',
            },
        });
    } else {
        await fetchPrograms();
    }
}, { deep: true });

// 録画中番組の表示と再生時間を反映するため、ホーム画面と同じ間隔で一覧を自動更新する
const AUTO_REFRESH_INTERVAL = 30 * 1000;  // 30秒
let autoRefreshInterval: number | null = null;

// 開始時に実行
onMounted(async () => {
    // 事前にログイン状態を同期（トークンがあればユーザー情報を取得）
    const userStore = useUserStore();
    await userStore.fetchUser();

    // クエリパラメータから初期値を設定
    if (route.query.page) {
        current_page.value = parseInt(route.query.page as string);
    }
    if (route.query.order) {
        sort_order.value = route.query.order as SortOrder;
    }

    // 録画番組を取得
    await fetchPrograms();

    // 録画中番組が追加されたり再生時間が伸びたりしたときに、一覧へ自動で反映する
    autoRefreshInterval = window.setInterval(async () => {
        if (is_loading.value === false) {
            await fetchPrograms();
        }
    }, AUTO_REFRESH_INTERVAL);
});

// 終了時に実行
onUnmounted(() => {
    if (autoRefreshInterval !== null) {
        window.clearInterval(autoRefreshInterval);
        autoRefreshInterval = null;
    }
});

</script>
<style lang="scss" scoped>

.recorded-programs-container-wrapper {
    display: flex;
    flex-direction: column;
    width: 100%;
    min-width: 0;  // サイドナビゲーション横のフレックス子要素を親幅内で縮め、タブレット縦画面でのはみ出しを防ぐ
}

.recorded-programs-container {
    display: flex;
    flex-direction: column;
    width: 100%;
    height: 100%;
    padding: 20px;
    margin: 0 auto;
    min-width: 0;
    max-width: 1000px;
    @include smartphone-horizontal {
        padding: 16px 20px !important;
    }
    @include smartphone-horizontal-short {
        padding: 16px 16px !important;
    }
    @include smartphone-vertical {
        padding: 16px 8px !important;
        padding-top: 8px !important;
    }
}


// 絞り込みのボタン (絞り込み中はプライマリ色にする)
.recorded-programs-filter-button {
    flex-shrink: 0;
    color: rgb(var(--v-theme-text-darken-1));
    @include smartphone-vertical {
        width: 32px;
        height: 32px;
    }
    &--active {
        color: rgb(var(--v-theme-primary));
    }
}

// 絞り込み中の内容を示すチップ
.recorded-programs-filter-summary {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
    margin-top: -6px;
    margin-bottom: 14px;
    @include smartphone-vertical {
        padding: 0px 8px;
    }
}

</style>
