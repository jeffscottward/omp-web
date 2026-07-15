import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { PluginRegistry } from "./plugins/registry";
import { themePackPlugin } from "./plugins/themes";

const indexHtml = readFileSync(new URL("../index.html", import.meta.url), "utf8");
const manifest: unknown = JSON.parse(readFileSync(new URL("../public/manifest.webmanifest", import.meta.url), "utf8"));
const favicon = readFileSync(new URL("../public/favicon.svg", import.meta.url), "utf8");

describe("OMP Web branding", () => {
  it("uses the downstream product name without changing app-relative PWA URLs", () => {
    expect(indexHtml).toContain("<title>OMP Web</title>");
    expect(indexHtml).toContain('<meta name="application-name" content="OMP Web" />');
    expect(indexHtml).toContain('<meta name="apple-mobile-web-app-title" content="OMP Web" />');
    expect(indexHtml).toContain('href="%BASE_URL%favicon.svg"');
    expect(indexHtml).toContain('href="%BASE_URL%manifest.webmanifest"');

    expect(manifest).toMatchObject({
      name: "OMP Web",
      short_name: "OMP Web",
      description: "Remote web UI and browser control plane for persistent OMP coding-agent sessions.",
      start_url: "./",
      scope: "./",
      background_color: "#050608",
      theme_color: "#050608",
      icons: [
        { src: "./pwa-icon-192.png", sizes: "192x192", type: "image/png", purpose: "any maskable" },
        { src: "./pwa-icon-512.png", sizes: "512x512", type: "image/png", purpose: "any maskable" },
      ],
    });
  });

  it("provides an accessible, restrained vector mark", () => {
    expect(favicon).toContain('role="img" aria-labelledby="title desc"');
    expect(favicon).toContain("<title id=\"title\">OMP Web mark</title>");
    expect(favicon).toContain("<desc id=\"desc\">A blue command prompt chevron and orange cursor on a dark square.</desc>");
    expect(favicon).toContain('stroke="#60a5fa"');
    expect(favicon).toContain('fill="#fb923c"');
    expect(favicon).not.toContain("Gradient");
  });

  it("registers branded light and OLED-first dark themes without changing stable IDs", () => {
    const registry = new PluginRegistry();
    registry.register({ id: "themes", plugin: themePackPlugin });

    expect(themePackPlugin.name).toBe("OMP Web Themes");
    expect(registry.getThemes().map(({ id, name, colorScheme }) => ({ id, name, colorScheme }))).toEqual([
      { id: "themes:pi-web-dark", name: "OMP Web Dark", colorScheme: "dark" },
      { id: "themes:pi-web-light", name: "OMP Web Light", colorScheme: "light" },
      { id: "themes:classic", name: "Classic Dark", colorScheme: "dark" },
    ]);

    expect(registry.getThemes().find(({ id }) => id === "themes:pi-web-dark")?.tokens).toMatchObject({
      "--pi-bg": "#050608",
      "--pi-border": "#4b5f78",
      "--pi-accent": "#60a5fa",
      "--pi-accent-border": "#2563eb",
      "--pi-warning": "#fb923c",
    });
    expect(registry.getThemes().find(({ id }) => id === "themes:pi-web-light")?.tokens).toMatchObject({
      "--pi-bg": "#f4f7fb",
      "--pi-border": "#8290a3",
      "--pi-accent": "#1d4ed8",
      "--pi-accent-border": "#1e40af",
      "--pi-warning": "#b45309",
    });
    expect(registry.getThemePairs().map(({ id, name, light, dark }) => ({ id, name, light, dark }))).toEqual([
      { id: "themes:pi-web", name: "OMP Web", light: "themes:pi-web-light", dark: "themes:pi-web-dark" },
    ]);
  });
});
