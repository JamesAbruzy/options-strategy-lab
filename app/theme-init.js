// Runs before the page paints: apply the saved light/dark choice (otherwise the OS setting decides).
try {
  const t = localStorage.getItem("opt-theme");
  if (t === "light" || t === "dark") document.documentElement.dataset.theme = t;
} catch {}
