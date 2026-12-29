// Keep the music application's background tasks out of board sessions.
if (new URLSearchParams(location.search).has('board')) {
  void import('./views/BoardView.vue').then(async ({ default: Board }) => {
    const { createApp } = await import('vue')
    createApp(Board).mount('#app')
  })
} else {
  void import('./player')
}
