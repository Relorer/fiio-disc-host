/* Synthetic SoundCloud web-player asset without a client_id literal.
   Used to exercise scanning past the first scripts on the page. */
(function () {
  var bootstrap = { api: "https://api-v2.soundcloud.com" };
  window.__scFixture = bootstrap;
})();
