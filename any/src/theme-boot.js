// Applies the saved theme before the first paint. Kept as a separate file so the page
// needs no inline script and the CSP can drop 'unsafe-inline' for scripts.
(() => {
  try {
    const saved = localStorage.getItem('anyrouter-console:theme:v1');
    const theme = saved === 'dark' || saved === 'light'
      ? saved
      : matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
    document.documentElement.dataset.theme = theme;
    document.documentElement.style.colorScheme = theme;
    document.querySelector('meta[name="theme-color"]').content = theme === 'dark' ? '#0d1320' : '#f5f7fb';
  } catch {}
})();
