undefined
it('prefers article content and removes non-semantic navigation and cookie banners', () => {
  const doc = extractReadable(
    '<body><div role="navigation">Menu</div><article><div class="cookie-banner">Accept all cookies</div><p>HTTP 503 means service unavailable.</p></article><div>Unrelated sidebar</div></body>',
    'https://example.test/page',
  );
  expect(doc?.body).toBe('HTTP 503 means service unavailable.');
});
