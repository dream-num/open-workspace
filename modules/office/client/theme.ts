import { defaultTheme } from "@univerjs/themes";

/**
 * The Univer theme every editor starts with, so the SDK's own interface (selection, buttons, panels,
 * the Base and Board layouts) uses Google's blue and neutral tones like the application shell does.
 * Univer writes theme variables to the document root, so all editors must share one theme.
 */
export const googleTheme: typeof defaultTheme = {
  ...defaultTheme,
  primary: {
    50: "#e8f0fe", 100: "#d3e3fd", 200: "#a8c7fa", 300: "#7cacf8", 400: "#4285f4",
    500: "#1a73e8", 600: "#0b57d0", 700: "#0842a0", 800: "#062e6f", 900: "#041e49",
  },
  gray: {
    0: "#ffffff", 50: "#f8fafd", 100: "#f0f4f9", 200: "#e3e3e3", 300: "#c4c7c5", 400: "#747775",
    500: "#5f6368", 600: "#444746", 700: "#303030", 800: "#1f1f1f", 900: "#1f1f1f", 1000: "#000000",
  },
};
