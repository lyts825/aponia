/** Apply the saved appearance before the first paint, independently of the API. */
(() => {
  const key = "posixloom:theme";
  let theme = "light";
  try { if (localStorage.getItem(key) === "dark") theme = "dark"; } catch { /* Appearance also works without storage. */ }

  function applyTheme() {
    document.documentElement.dataset.theme = theme;
    document.querySelector('meta[name="theme-color"]')?.setAttribute("content", theme === "dark" ? "#141719" : "#f7f8fa");
    const button = document.getElementById("themeButton");
    if (!button) return;
    button.setAttribute("aria-pressed", String(theme === "dark"));
    button.setAttribute("aria-label", theme === "dark" ? "切换到浅色外观" : "切换到深色外观");
    button.title = theme === "dark" ? "切换到浅色外观" : "切换到深色外观";
  }

  applyTheme();
  document.addEventListener("DOMContentLoaded", () => {
    applyTheme();
    document.getElementById("themeButton")?.addEventListener("click", () => {
      theme = theme === "dark" ? "light" : "dark";
      applyTheme();
      try { localStorage.setItem(key, theme); } catch { /* Keep the choice for this page when storage is unavailable. */ }
    });
  }, { once: true });
})();
