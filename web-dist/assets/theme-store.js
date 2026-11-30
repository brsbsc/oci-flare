export const STORAGE_KEYS = Object.freeze({
  theme: "oci_mini_theme",
  width: "oci_mini_width",
  cfgView: "oci_mini_cfg_view",
  sidebar: "oci_mini_sidebar",
});

export const VALID_THEMES = Object.freeze(["dark", "light"]);
export const VALID_WIDTHS = Object.freeze(["boxed", "wide"]);
export const VALID_CFG_VIEWS = Object.freeze(["card", "list"]);

function readStorage(key) {
  try {
    return typeof localStorage !== "undefined" ? localStorage.getItem(key) : null;
  } catch {
    return null;
  }
}

function writeStorage(key, value) {
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(key, value);
    }
  } catch {}
}

function pickValid(value, allowed, fallback) {
  return allowed.includes(value) ? value : fallback;
}

export function getTheme() {
  return pickValid(readStorage(STORAGE_KEYS.theme), VALID_THEMES, "dark");
}

export function getWidth() {
  return pickValid(readStorage(STORAGE_KEYS.width), VALID_WIDTHS, "boxed");
}

export function getCfgView() {
  return pickValid(readStorage(STORAGE_KEYS.cfgView), VALID_CFG_VIEWS, "card");
}

export function applyPrefs(partial = {}) {
  const theme = pickValid(
    partial.theme !== undefined ? partial.theme : getTheme(),
    VALID_THEMES,
    "dark"
  );
  const width = pickValid(
    partial.width !== undefined ? partial.width : getWidth(),
    VALID_WIDTHS,
    "boxed"
  );

  writeStorage(STORAGE_KEYS.theme, theme);
  writeStorage(STORAGE_KEYS.width, width);

  if (typeof document !== "undefined" && document.documentElement) {
    const el = document.documentElement;
    el.dataset.width = width;
    el.classList.toggle("light", theme === "light");
    el.classList.toggle("dark", theme === "dark");
    el.style.colorScheme = theme;
  }

  const detail = { theme, width };
  if (typeof window !== "undefined" && typeof window.dispatchEvent === "function") {
    try {
      window.dispatchEvent(new CustomEvent("oci-theme-change", { detail }));
    } catch {}
  }
  return detail;
}

export function setTheme(theme) {
  return applyPrefs({ theme });
}

export function toggleTheme() {
  return applyPrefs({ theme: getTheme() === "dark" ? "light" : "dark" });
}

export function setWidth(width) {
  return applyPrefs({ width });
}

export function toggleWidth() {
  return applyPrefs({ width: getWidth() === "boxed" ? "wide" : "boxed" });
}

export function setCfgView(mode) {
  const valid = pickValid(mode, VALID_CFG_VIEWS, "card");
  writeStorage(STORAGE_KEYS.cfgView, valid);
  return valid;
}

export function onThemeChange(callback) {
  if (typeof window === "undefined" || typeof window.addEventListener !== "function") {
    return () => {};
  }
  const handler = (event) => {
    callback(event?.detail || { theme: getTheme(), width: getWidth() });
  };
  window.addEventListener("oci-theme-change", handler);
  return () => window.removeEventListener("oci-theme-change", handler);
}

const FALLBACK_SERIES = [
  "#3B82F6",
  "#22C55E",
  "#F59E0B",
  "#EC4899",
  "#A78BFA",
  "#06B6D4",
  "#F97316",
  "#14B8A6",
];

export function getChartTheme() {
  const isLight = getTheme() === "light";
  const defaults = isLight
    ? {
        textPrimary: "#0F172A",
        textSecondary: "#334155",
        textMuted: "#475569",
        border: "#CBD5E1",
        gridLine: "rgba(15, 23, 42, 0.08)",
        surface: "#FFFFFF",
      }
    : {
        textPrimary: "#F8FAFC",
        textSecondary: "#CBD5E1",
        textMuted: "#94A3B8",
        border: "#334155",
        gridLine: "rgba(148, 163, 184, 0.14)",
        surface: "#111827",
      };

  if (
    typeof document === "undefined" ||
    !document.documentElement ||
    typeof getComputedStyle !== "function"
  ) {
    return { ...defaults, series: [...FALLBACK_SERIES] };
  }

  const cs = getComputedStyle(document.documentElement);
  const readVar = (name, fallback) => {
    const val = cs.getPropertyValue(name)?.trim();
    return val || fallback;
  };

  return {
    textPrimary: readVar("--text-primary", defaults.textPrimary),
    textSecondary: readVar("--text-secondary", defaults.textSecondary),
    textMuted: readVar("--text-muted", defaults.textMuted),
    border: readVar("--border", defaults.border),
    gridLine: readVar("--chart-grid", defaults.gridLine),
    surface: readVar("--surface", defaults.surface),
    series: FALLBACK_SERIES.map((fallback, idx) => readVar(`--chart-${idx + 1}`, fallback)),
  };
}
