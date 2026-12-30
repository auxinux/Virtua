import type { Config } from "tailwindcss";

const token = (name: string) => `rgb(var(--${name}) / <alpha-value>)`;

// Same palette as the Virtua panel (apps/ui). `vdm-*` names the roles used by the
// pages; both themes come from the variables of index.css.
export default {
  content: ["./index.html", "./src/**/*.{js,ts,jsx,tsx}"],
  theme: {
    extend: {
      colors: {
        surface: {
          950: token("surface-950"), 900: token("surface-900"), 800: token("surface-800"), 700: token("surface-700"),
          600: token("surface-600"), 500: token("surface-500"), 400: token("surface-400"),
        },
        text: { 100: token("text-100"), 200: token("text-200"), 300: token("text-300"), 400: token("text-400"), 500: token("text-500") },
        accent: { blue: "#2384e8", "blue-hover": "#1c76d0", "blue-light": token("accent-light") },
        state: { running: "#40c057", stopped: "#fa5252", paused: "#fab005" },
        vdm: {
          bg: token("surface-800"),
          surface: token("surface-700"),
          surfaceHover: token("surface-600"),
          border: token("surface-500"),
          borderHover: token("surface-400"),
          text: token("text-100"),
          textMuted: token("text-400"),
          accent: token("accent-light"),
          accentHover: token("accent-light"),
          success: token("success"),
          warning: token("warning"),
          danger: token("danger"),
          online: token("success"),
          offline: token("danger"),
          unknown: token("text-400"),
        },
      },
      fontFamily: {
        sans: ["Space Grotesk", "Segoe UI", "system-ui", "sans-serif"],
        mono: ["JetBrains Mono", "Fira Code", "monospace"],
      },
      fontSize: { "2xs": "0.6875rem", xs: "0.8125rem", sm: "0.875rem" },
    },
  },
  plugins: [],
} satisfies Config;
