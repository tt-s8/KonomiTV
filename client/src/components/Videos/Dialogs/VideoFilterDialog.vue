<template>
    <v-dialog max-width="640" transition="slide-y-transition" :model-value="show" @update:model-value="$emit('update:show', $event)">
        <v-card class="video-filter">
            <v-card-title class="px-5 pt-6 pb-3 d-flex align-center font-weight-bold" style="height: 60px;">
                <Icon icon="fluent:filter-20-filled" height="26px" />
                <span class="ml-3">録画番組を絞り込む</span>
                <v-spacer></v-spacer>
                <div v-ripple class="d-flex align-center rounded-circle cursor-pointer px-2 py-2" @click="$emit('update:show', false)">
                    <Icon icon="fluent:dismiss-12-filled" width="23px" height="23px" />
                </div>
            </v-card-title>
            <v-tabs v-model="tab" color="primary" grow>
                <v-tab value="channel">
                    チャンネル
                    <span v-if="draft_channel_ids.length > 0" class="video-filter__tab-count">{{draft_channel_ids.length}}</span>
                </v-tab>
                <v-tab value="genre">
                    ジャンル
                    <span v-if="draft_genres.length > 0" class="video-filter__tab-count">{{draft_genres.length}}</span>
                </v-tab>
            </v-tabs>
            <div class="video-filter__body">
                <!-- チャンネル (録画番組があるチャンネルのみ。放送種別ごとにまとめる) -->
                <template v-if="tab === 'channel'">
                    <div v-if="is_loading" class="video-filter__message">読み込み中…</div>
                    <div v-else-if="channel_groups.length === 0" class="video-filter__message">録画番組があるチャンネルがありません。</div>
                    <div v-else v-for="group in channel_groups" :key="group.type" class="video-filter__group">
                        <div v-ripple class="video-filter__row video-filter__row--parent" @click="toggleChannelGroup(group.channels)">
                            <v-checkbox-btn class="video-filter__checkbox" color="primary" density="compact" tabindex="-1"
                                :model-value="getChannelGroupState(group.channels) === 'all'"
                                :indeterminate="getChannelGroupState(group.channels) === 'some'" />
                            <span class="video-filter__row-label">{{group.label}}</span>
                        </div>
                        <div v-for="channel in group.channels" :key="channel.id" v-ripple
                            class="video-filter__row video-filter__row--child" @click="toggleChannel(channel.id)">
                            <v-checkbox-btn class="video-filter__checkbox" color="primary" density="compact" tabindex="-1"
                                :model-value="draft_channel_ids.includes(channel.id)" />
                            <span class="video-filter__row-label">{{channel.name}}</span>
                            <span class="video-filter__row-count">{{channel.count}}件</span>
                        </div>
                    </div>
                </template>
                <!-- ジャンル (大分類を選ぶとその配下のすべて、中分類を選ぶとその中分類だけが対象になる) -->
                <template v-else>
                    <div v-for="genre in genre_options" :key="genre.major" class="video-filter__group">
                        <div v-ripple class="video-filter__row video-filter__row--parent" @click="toggleMajor(genre.major)">
                            <v-checkbox-btn class="video-filter__checkbox" color="primary" density="compact" tabindex="-1"
                                :model-value="getMajorState(genre.major, genre.middles) === 'all'"
                                :indeterminate="getMajorState(genre.major, genre.middles) === 'some'" />
                            <span class="video-filter__row-label">{{genre.major}}</span>
                            <div v-ripple class="video-filter__expand" :aria-label="`${genre.major}の中分類を${expanded_majors.includes(genre.major) ? '閉じる' : '開く'}`"
                                @click.stop="toggleExpanded(genre.major)">
                                <Icon :icon="expanded_majors.includes(genre.major) ? 'fluent:chevron-up-20-regular' : 'fluent:chevron-down-20-regular'"
                                    width="20px" height="20px" />
                            </div>
                        </div>
                        <template v-if="expanded_majors.includes(genre.major)">
                            <div v-for="middle in genre.middles" :key="middle" v-ripple
                                class="video-filter__row video-filter__row--child" @click="toggleMiddle(genre.major, genre.middles, middle)">
                                <v-checkbox-btn class="video-filter__checkbox" color="primary" density="compact" tabindex="-1"
                                    :model-value="isMiddleSelected(genre.major, middle)" />
                                <span class="video-filter__row-label">{{middle}}</span>
                            </div>
                        </template>
                    </div>
                </template>
            </div>
            <v-card-actions class="video-filter__actions px-5 pb-5 pt-3">
                <v-btn variant="text" :disabled="draft_channel_ids.length === 0 && draft_genres.length === 0" @click="clearDraft">すべて解除</v-btn>
                <v-spacer></v-spacer>
                <v-btn variant="text" @click="$emit('update:show', false)">キャンセル</v-btn>
                <v-btn color="primary" variant="flat" @click="apply">適用</v-btn>
            </v-card-actions>
        </v-card>
    </v-dialog>
</template>
<script lang="ts" setup>

import { computed, ref, watch } from 'vue';

import type { ChannelType } from '@/services/Channels';

import Videos, { type IVideoChannel } from '@/services/Videos';
import useVideoFilterStore from '@/stores/VideoFilterStore';
import { ProgramUtils } from '@/utils';

// Props
const props = defineProps<{
    show: boolean;
}>();

// Emits
const emit = defineEmits<{
    (e: 'update:show', value: boolean): void;
}>();

const filterStore = useVideoFilterStore();

// 選択中の内容 (「適用」を押すまでは、ストアには反映しない)
const draft_channel_ids = ref<string[]>([]);
const draft_genres = ref<string[]>([]);

// 表示中のタブ
const tab = ref<'channel' | 'genre'>('channel');

// 録画番組があるチャンネル
const channels = ref<IVideoChannel[]>([]);
const is_loading = ref(false);

// 放送種別ごとのチャンネル (録画番組があるものだけ)
const CHANNEL_TYPES: ChannelType[] = ['GR', 'BS', 'CS', 'BS4K', 'CATV', 'SKY'];
const CHANNEL_TYPE_LABELS: Record<ChannelType, string> = {GR: '地デジ', BS: 'BS', CS: 'CS', BS4K: 'BS4K', CATV: 'CATV', SKY: 'SKY'};
const channel_groups = computed(() => CHANNEL_TYPES
    .map((type) => ({type, label: CHANNEL_TYPE_LABELS[type], channels: channels.value.filter((channel) => channel.type === type)}))
    .filter((group) => group.channels.length > 0));

// ジャンルの選択肢 (大分類と、その配下の中分類)
const genre_options = Object.values(ProgramUtils.CONTENT_TYPE).map(([major, middles]) => ({
    major: major as string,
    middles: Object.values(middles) as string[],
}));

// 中分類を開いている大分類
const expanded_majors = ref<string[]>([]);

// ダイアログを開いたときに、現在の絞り込みを選択中の内容にコピーし、録画番組があるチャンネルを取得する
watch(() => props.show, async (show) => {
    if (show === false) return;
    draft_channel_ids.value = [...filterStore.channel_ids];
    draft_genres.value = [...filterStore.genres];
    tab.value = 'channel';
    // 選択中の中分類がある大分類は、最初から開いておく
    expanded_majors.value = genre_options
        .filter((genre) => draft_genres.value.some((selected) => selected.startsWith(`${genre.major}|`)))
        .map((genre) => genre.major);
    is_loading.value = true;
    channels.value = await Videos.fetchVideoChannels() ?? [];
    is_loading.value = false;
});

// ***** チャンネル *****

// チャンネルの選択を切り替える
const toggleChannel = (channel_id: string) => {
    draft_channel_ids.value = draft_channel_ids.value.includes(channel_id)
        ? draft_channel_ids.value.filter((id) => id !== channel_id)
        : [...draft_channel_ids.value, channel_id];
};

// 放送種別のグループ内のチャンネルが、すべて選択・一部選択・未選択のどれかを取得する
const getChannelGroupState = (group_channels: IVideoChannel[]): 'all' | 'some' | 'none' => {
    const selected_count = group_channels.filter((channel) => draft_channel_ids.value.includes(channel.id)).length;
    if (selected_count === 0) return 'none';
    return selected_count === group_channels.length ? 'all' : 'some';
};

// 放送種別のグループ内のチャンネルを、まとめて選択・解除する (すべて選択済みなら解除し、そうでなければすべて選択する)
const toggleChannelGroup = (group_channels: IVideoChannel[]) => {
    const group_ids = group_channels.map((channel) => channel.id);
    draft_channel_ids.value = getChannelGroupState(group_channels) === 'all'
        ? draft_channel_ids.value.filter((id) => group_ids.includes(id) === false)
        : [...new Set([...draft_channel_ids.value, ...group_ids])];
};

// ***** ジャンル *****
// 選択は、"大分類" (その大分類の配下のすべて) か "大分類|中分類" のリストで持つ
// 大分類を選ぶと、番組が持つ中分類が表にないもの (未定義など) も含めて、その大分類の配下のすべてが対象になる

// 中分類が選択されているかどうか (大分類ごと選択されているときも、選択されているものとして扱う)
const isMiddleSelected = (major: string, middle: string): boolean => {
    return draft_genres.value.includes(major) || draft_genres.value.includes(`${major}|${middle}`);
};

// 大分類が、すべて選択・一部選択・未選択のどれかを取得する
const getMajorState = (major: string, middles: string[]): 'all' | 'some' | 'none' => {
    if (draft_genres.value.includes(major)) return 'all';
    const selected_count = middles.filter((middle) => draft_genres.value.includes(`${major}|${middle}`)).length;
    return selected_count === 0 ? 'none' : 'some';
};

// 大分類の選択を切り替える (すべて選択済みなら解除し、そうでなければ、配下のすべてを選択する)
const toggleMajor = (major: string) => {
    const others = draft_genres.value.filter((genre) => genre !== major && genre.startsWith(`${major}|`) === false);
    draft_genres.value = draft_genres.value.includes(major) ? others : [...others, major];
};

// 中分類の選択を切り替える
const toggleMiddle = (major: string, middles: string[], middle: string) => {
    let selected_middles: string[];
    if (draft_genres.value.includes(major)) {
        // 大分類ごと選択されていたときは、クリックした中分類だけを外した状態にする
        selected_middles = middles.filter((current_middle) => current_middle !== middle);
    } else {
        const current = middles.filter((current_middle) => draft_genres.value.includes(`${major}|${current_middle}`));
        selected_middles = current.includes(middle) ? current.filter((current_middle) => current_middle !== middle) : [...current, middle];
    }
    const others = draft_genres.value.filter((genre) => genre !== major && genre.startsWith(`${major}|`) === false);
    // 中分類がすべて選択されたときは、大分類ごと選択した状態にまとめる
    draft_genres.value = selected_middles.length === middles.length
        ? [...others, major]
        : [...others, ...selected_middles.map((current_middle) => `${major}|${current_middle}`)];
};

// 大分類の中分類の表示を開閉する
const toggleExpanded = (major: string) => {
    expanded_majors.value = expanded_majors.value.includes(major)
        ? expanded_majors.value.filter((expanded) => expanded !== major)
        : [...expanded_majors.value, major];
};

// ***** 共通 *****

// 選択中の内容をすべて解除する
const clearDraft = () => {
    draft_channel_ids.value = [];
    draft_genres.value = [];
};

// 選択中の内容を絞り込みに反映して、ダイアログを閉じる
const apply = () => {
    filterStore.channel_ids = [...draft_channel_ids.value];
    filterStore.genres = [...draft_genres.value];
    emit('update:show', false);
};

</script>
<style lang="scss" scoped>

.video-filter {
    &__tab-count {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        min-width: 20px;
        height: 20px;
        margin-left: 6px;
        padding: 0 6px;
        border-radius: 10px;
        background: rgb(var(--v-theme-primary));
        color: rgb(var(--v-theme-on-primary, 255, 255, 255));
        font-size: 12px;
        font-weight: 700;
    }

    &__body {
        max-height: min(52vh, 520px);
        overflow-y: auto;
        padding: 6px 0px;
    }

    &__message {
        padding: 28px 20px;
        text-align: center;
        font-size: 14px;
        color: rgb(var(--v-theme-text-darken-1));
    }

    &__row {
        display: flex;
        align-items: center;
        min-height: 40px;
        padding: 0px 20px;
        font-size: 14px;
        text-align: left;
        cursor: pointer;
        user-select: none;
        &:hover {
            background: rgba(255, 255, 255, 0.05);
        }

        &--parent {
            font-weight: 700;
        }
        &--child {
            padding-left: 52px;
        }

        &-label {
            flex-grow: 1;
            min-width: 0;
            overflow: hidden;
            text-overflow: ellipsis;
            white-space: nowrap;
        }

        &-count {
            flex-shrink: 0;
            margin-left: 12px;
            font-size: 12px;
            color: rgb(var(--v-theme-text-darken-1));
        }
    }

    // チェックボックスは、行全体のクリックで切り替えるため、チェックボックス自体はクリックを受け付けない
    &__checkbox {
        // Vuetify のチェックボックスは余白いっぱいに広がる (flex: 1 0) ので、広がらないようにして、ラベルを左に寄せる
        flex: 0 0 auto;
        margin-right: 8px;
        pointer-events: none;
    }

    &__expand {
        display: flex;
        align-items: center;
        justify-content: center;
        flex-shrink: 0;
        width: 36px;
        height: 36px;
        margin-right: -8px;
        border-radius: 50%;
        color: rgb(var(--v-theme-text-darken-1));
    }
}

</style>
