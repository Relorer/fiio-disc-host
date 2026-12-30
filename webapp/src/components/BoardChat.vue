<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import { t } from '../i18n'
import BoardAvatar from './BoardAvatar.vue'

export type Message = { id: string; time: number; by: string; name: string; text: string }
const props = defineProps<{ open: boolean; self: string; messages: Map<string, Message> }>()
const emit = defineEmits<{ close: []; send: [text: string] }>()
const history = computed(() => [...props.messages.values()].sort((a, b) => a.time - b.time || a.id.localeCompare(b.id)))
const entry = ref('')
const log = ref<HTMLElement>()
const composer = ref<HTMLTextAreaElement>()

async function scrollToLatest() {
  await nextTick()
  if (log.value) log.value.scrollTop = log.value.scrollHeight
}
watch(
  () => props.open,
  (open) => {
    if (open) void scrollToLatest()
  },
)
watch(
  () => props.messages.size,
  () => {
    const el = log.value
    if (el && el.scrollHeight - el.scrollTop - el.clientHeight < 48) void scrollToLatest()
  },
)
function send() {
  if (!entry.value.trim()) return
  emit('send', entry.value)
  entry.value = ''
  composer.value?.focus()
  void scrollToLatest()
}
function key(e: KeyboardEvent) {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
    e.preventDefault()
    send()
  }
}
</script>
<template>
  <Transition name="slide">
    <aside v-if="open" class="chat" :aria-label="t('board_chat')" @keydown.esc="emit('close')">
      <header>
        <h2>{{ t('board_chat') }}</h2>
        <button :aria-label="t('close')" @click="emit('close')">×</button>
      </header>
      <div ref="log" class="chat-log" role="log">
        <p v-if="!messages.size">{{ t('board_empty_chat') }}</p>
        <article v-for="m in history" :key="m.id" :class="{ mine: m.by === self }">
          <div class="author"><BoardAvatar :id="m.by" :name="m.name" />{{ m.name }}</div>
          <div class="bubble">{{ m.text }}</div>
        </article>
      </div>
      <form @submit.prevent="send">
        <textarea
          ref="composer"
          v-model="entry"
          rows="2"
          :placeholder="t('board_message')"
          :aria-label="t('board_message')"
          @keydown="key"
        ></textarea>
        <button :disabled="!entry.trim()">{{ t('board_send') }}</button>
      </form>
    </aside>
  </Transition>
</template>
<style scoped>
.chat {
  position: absolute;
  right: 14px;
  top: calc(max(14px, env(safe-area-inset-top)) + 58px);
  bottom: max(14px, env(safe-area-inset-bottom));
  width: min(360px, calc(100% - 28px));
  z-index: 3;
  display: flex;
  flex-direction: column;
  background: var(--panel);
  border: 1px solid var(--line);
  box-shadow: var(--shadow);
  border-radius: 16px;
  backdrop-filter: blur(16px);
  overflow: hidden;
}
header,
form,
.author {
  display: flex;
  align-items: center;
  gap: 8px;
}
header,
form {
  padding: 12px;
  justify-content: space-between;
}
h2 {
  margin: 0;
  font-size: 18px;
}
button {
  background: var(--soft);
  border: 0;
  border-radius: 10px;
  padding: 8px 12px;
  font: inherit;
  color: inherit;
  cursor: pointer;
}
header button {
  font-size: 22px;
  line-height: 1;
}
.chat-log {
  padding: 12px;
  flex: 1;
  overflow: auto;
  overscroll-behavior: contain;
  border-block: 1px solid var(--line);
  user-select: text;
}
p {
  color: var(--muted);
  text-align: center;
}
article {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 5px;
  margin-bottom: 14px;
  overflow-wrap: anywhere;
}
.author {
  color: var(--muted);
  font-size: 12px;
}
.avatar {
  width: 23px;
  height: 23px;
  flex: none;
}
.bubble {
  max-width: 94%;
  box-sizing: border-box;
  background: var(--soft);
  border-radius: 3px 14px 14px;
  padding: 9px 13px;
  white-space: pre-wrap;
}
.mine {
  align-items: flex-end;
}
.mine .bubble,
form button {
  color: white;
  background: var(--accent);
}
.mine .bubble {
  border-radius: 14px 3px 14px 14px;
}
form button:disabled {
  opacity: 0.55;
}
textarea {
  min-width: 0;
  flex: 1;
  padding: 8px;
  font: inherit;
  font-size: 16px;
  color: inherit;
  resize: none;
  user-select: text;
  background: var(--bg);
  border: 1px solid var(--line);
  border-radius: 10px;
}
.slide-enter-active,
.slide-leave-active {
  transition: transform 0.2s ease;
}
.slide-enter-from,
.slide-leave-to {
  transform: translateX(calc(100% + 16px));
}
@media (prefers-reduced-motion: reduce) {
  .slide-enter-active,
  .slide-leave-active {
    transition: none;
  }
}
</style>
