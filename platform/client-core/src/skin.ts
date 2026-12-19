/*
 * The skin's contract (U2, docs/design/interface.md, section 4). The components keep their behavior and their class
 * names; a skin is a stylesheet over those names that takes its values from the pack's tokens. These are the names a
 * skin may style, and the data attributes it may select on: a stylesheet that styles another fails the check
 * (skin.test.ts), so that a skin cannot come to depend on how a component happens to be built. A component that gives
 * itself a new name for a skin to style lists it here.
 *
 * The check reads the client core's stylesheets (base.css and setup/setup.css) and the stylesheets of every pack's
 * `skin/` folder, Google's shell, home and chunk-loaded component stylesheets among them.
 */

/** The class names of the components, as a skin styles them. */
export const skinClasses: readonly string[] = [
  "ac-body", "ac-content", "ac-drawer", "ac-drawer-toggle", "ac-nav", "ac-nav-foot", "ac-nav-head", "ac-nav-label",
  "ac-nav-link", "ac-nav-section", "ac-rail", "ac-shell", "account", "account-app-mark",
  "account-appearance-locked", "account-appearance-palettes", "account-appearance-row", "account-appearance-swatch", "account-appearance-swatches", "account-appearance-theme",
  "account-brand",
  "account-brand-logo", "account-brand-mark", "account-brand-name", "account-card", "account-chevron", "account-close",
  "account-footer", "account-footer-action", "account-group", "account-invitation", "account-named", "account-note",
  "account-organization", "account-panel", "account-person", "account-person-details", "account-person-head", "account-person-meta",
  "account-pill", "account-quick", "account-quick-tile", "account-row", "account-row-label", "account-section",
  "account-section-label", "account-setup-count", "account-text", "account-tooltip", "account-tooltip-line", "account-tooltip-org", "account-tooltip-person",
  "account-trigger-name", "active", "agent", "app-dialog", "app-dialog-backdrop", "apps", "apps-card",
  "apps-count", "apps-group", "apps-group-grid", "apps-group-title", "apps-link-mark", "apps-links",
  "apps-panel-actions", "apps-panel-full", "apps-panel-open", "apps-panel-pin", "apps-panel-row", "apps-panels",
  "apps-pin-row", "apps-pin-toggle", "apps-pinned-head", "apps-pinned-label", "apps-pinned-reset", "apps-pinned-row",
  "at-actions", "at-badge", "at-badge-p0", "at-badge-p1", "at-badge-p2", "at-badge-p3", "at-btn", "at-btn-primary", "at-drawer", "at-drawer-body", "at-drawer-close", "at-drawer-head", "at-facts", "at-history", "at-links", "at-note", "at-section", "at-snackbar", "at-snackbar-undo", "at-warn",
  "atmo-aurora", "atmo-aurora-alive", "atmo-aurora-field", "atmo-aurora-field-a", "atmo-aurora-field-b",
  "atmo-aurora-field-c", "atmo-aurora-grid", "atmo-aurora-subtle", "atmo-aurora-vivid", "atmo-blur-title",
  "atmo-blur-word", "atmo-hairline", "atmo-hairline-alive", "atmo-hairline-compact", "atmo-hairline-fallback",
  "atmo-hairline-frameless", "atmo-hairline-layer", "atmo-hairline-node", "atmo-hairline-pulse", "atmo-hairline-svg", "atmo-spotlight",
  "atmo-spotlight-active", "atmo-spotlight-flush", "avatar", "bare", "branded", "consent",
  "consent-actions", "consent-code", "consent-duration", "consent-everything", "consent-grants", "consent-items", "consent-note", "consent-notice", "consent-organization", "consent-other", "consent-scopes", "consent-wide",
  "current", "destructive", "dialog-actions", "disabled", "done", "dr-card-thumb", "dr-details", "draft-actions", "draft-compare", "draft-dialog", "draft-error", "draft-note", "editor-action-caret", "editor-action-main", "editor-action-split", "editor-caret",
  "editor-desktop", "editor-draft", "editor-error", "editor-freshness", "editor-header", "editor-header-actions", "editor-home", "editor-lost", "editor-message",
  "editor-mobile", "editor-name", "editor-people", "editor-return", "editor-round", "editor-share", "editor-shell", "editor-titleblock",
  "editor-titlerow", "editor-toast", "editor-tool", "editor-view-only", "emb-back", "emb-canvas", "emb-editor", "emb-file",
  "emb-files", "emb-message", "emb-picker", "emb-primary", "emb-search", "emb-tabs", "error", "expanded", "file-cover",
  "file-cover-icon",
  "fp-access", "fp-actions", "fp-again", "fp-body", "fp-check", "fp-choices", "fp-close", "fp-count", "fp-dialog", "fp-error", "fp-folder", "fp-foot",
  "fp-head", "fp-icon", "fp-lacking", "fp-link", "fp-list", "fp-name", "fp-note", "fp-open", "fp-over", "fp-path",
  "fp-primary", "fp-radio", "fp-role", "fp-row", "fp-search", "fp-sent", "fp-status", "fp-tab", "fp-tabs", "fp-text", "fp-tone-doc", "fp-tone-media", "fp-tone-sheet", "fp-tone-slide",
  "fp-upload", "fp-warning", "fp-when", "fp-where", "fp-why",
  "gc-card", "gc-count", "gc-description", "gc-hidden", "gc-member", "gc-members", "gc-name", "group", "icon-button", "is-chosen", "is-disabled", "is-dragging", "label", "labeled", "list", "me", "mention-notice", "mention-notice-text", "mention-notice-undo", "menus-hidden", "message", "move-list",
  "move-place", "nested", "ob-avatar-actions", "ob-avatar-panel", "ob-avatar-preview", "ob-badge", "ob-button",
  "ob-button-danger", "ob-email", "ob-field", "ob-guest-banner", "ob-header-meta", "ob-lock-badge", "ob-no-model",
  "ob-profile-grid", "ob-skills-card", "ob-skills-list", "ob-status", "ob-step-stack", "ob-welcome-line",
  "ob-welcome-shell", "open",
  "ow-agent-avatar", "ow-agent-avatar-badge", "ow-agent-avatar-departed", "ow-agent-avatar-img", "ow-agent-avatar-org", "ow-agent-avatar-owner",
  "ow-annot", "ow-annot-bar", "ow-annot-cancel", "ow-annot-done", "ow-annot-group", "ow-annot-grow", "ow-annot-hint", "ow-annot-holder", "ow-annot-stage", "ow-annot-swatch", "ow-annot-text", "ow-annot-width", "ow-app", "ow-app-aside", "ow-app-bar", "ow-app-body", "ow-app-notices", "ow-app-progress", "ow-app-rail", "ow-checkbox", "ow-color-bar", "ow-color-button", "ow-colors", "ow-connecting", "ow-emoji-picker", "ow-estop-banner", "ow-estop-link", "ow-estop-reason", "ow-estop-text",
  "ow-fb-ack", "ow-fb-active", "ow-fb-backdrop", "ow-fb-badge", "ow-fb-body", "ow-fb-btn", "ow-fb-canvas", "ow-fb-canvas-hint", "ow-fb-canvas-wrap", "ow-fb-checkbox", "ow-fb-chip", "ow-fb-chips", "ow-fb-close", "ow-fb-confirm", "ow-fb-confirm-head", "ow-fb-controls", "ow-fb-dialog", "ow-fb-dismiss", "ow-fb-error", "ow-fb-field", "ow-fb-footer", "ow-fb-header", "ow-fb-input", "ow-fb-labels", "ow-fb-lead",
  "ow-fb-more", "ow-fb-more-btn", "ow-fb-more-menu", "ow-fb-more-menu-above", "ow-fb-note", "ow-fb-note-row", "ow-fb-panel", "ow-fb-panel-title", "ow-fb-privacy", "ow-fb-privacy-list",
  "ow-fb-report-item", "ow-fb-req-actions", "ow-fb-req-bar", "ow-fb-req-btn", "ow-fb-req-close", "ow-fb-req-line",
  "ow-fb-req-text", "ow-fb-row", "ow-fb-screenshot-card", "ow-fb-screenshot-head", "ow-fb-select", "ow-fb-submit", "ow-fb-textarea", "ow-fb-title-icon", "ow-fb-title-wrap", "ow-fb-tool", "ow-fb-tools",
  "ow-file-notif", "ow-file-notif-actions", "ow-file-notif-footer", "ow-file-notif-form", "ow-file-notif-group", "ow-file-notif-link", "ow-file-notif-option", "ow-file-notif-option-text",
  "ow-goal-indicator", "ow-help-action-btn", "ow-help-audience-badge", "ow-help-back", "ow-help-brand", "ow-help-bullets", "ow-help-card", "ow-help-card-head", "ow-help-card-icon", "ow-help-card-link", "ow-help-cards", "ow-help-checklist", "ow-help-chip", "ow-help-controls", "ow-help-empty", "ow-help-filters", "ow-help-guide-card", "ow-help-guide-head", "ow-help-guides-grid", "ow-help-hero", "ow-help-main", "ow-help-page", "ow-help-progress", "ow-help-search", "ow-help-section", "ow-help-section-head", "ow-help-step", "ow-help-step-action", "ow-help-step-check", "ow-help-step-text", "ow-help-topbar", "ow-help-topbar-actions", "ow-help-topbar-left", "ow-help-trigger", "ow-interface-reload",
  "ow-iw", "ow-iw-actions", "ow-iw-alert", "ow-iw-badges",
  "ow-iw-btn", "ow-iw-card", "ow-iw-check", "ow-iw-code", "ow-iw-dialog", "ow-iw-err", "ow-iw-field", "ow-iw-grid",
  "ow-iw-hint", "ow-iw-info", "ow-iw-job-head", "ow-iw-job-title", "ow-iw-lead", "ow-iw-ok", "ow-iw-pill",
  "ow-iw-section-head", "ow-iw-stat", "ow-iw-stats", "ow-iw-tab", "ow-iw-table", "ow-iw-table-wrap", "ow-iw-tabs",
  "ow-iw-warn", "ow-kept", "ow-kept-dock", "ow-kept-place", "ow-layer", "ow-list", "ow-list-item", "ow-list-mark", "ow-list-shortcut", "ow-loading-bar",
  "ow-loading-dialog", "ow-loading-list", "ow-loading-overlay", "ow-menu",
  "ow-menu-arrow", "ow-menu-item", "ow-menu-mark", "ow-menu-panel", "ow-menu-separator", "ow-menubar", "ow-menubar-button", "ow-mirror",
  "ow-mode", "ow-mode-item", "ow-panel", "ow-panel-body", "ow-panel-button", "ow-panel-close", "ow-panel-head",
  "ow-popover-custom", "ow-popover-reset", "ow-popup", "ow-preset-grid", "ow-preset-line", "ow-preset-marker", "ow-preset-preview", "ow-preset-row", "ow-preset-tile",
  "ow-rc", "ow-rc-access", "ow-rc-actions", "ow-rc-activity-icon", "ow-rc-avatar", "ow-rc-copied", "ow-rc-copy", "ow-rc-copy-wrap", "ow-rc-cover-img",
  "ow-rc-footer", "ow-rc-head", "ow-rc-icon", "ow-rc-meta", "ow-rc-miniature", "ow-rc-owner-text", "ow-rc-restricted", "ow-rc-row",
  "ow-rc-skel", "ow-rc-skel-icon", "ow-rc-skel-title", "ow-rc-state", "ow-rc-state-action", "ow-rc-state-text",
  "ow-rc-summarize", "ow-rc-title", "ow-rc-well", "ow-rc-well-empty", "ow-restricted-file-cover", "ow-row-item",
  "ow-search", "ow-search-path", "ow-search-results",
  "ow-slack-app", "ow-slack-bar", "ow-slack-bar-btn", "ow-slack-bar-end", "ow-slack-bar-home", "ow-slack-bar-search", "ow-slack-bar-start",
  "ow-slack-body", "ow-slack-compact-body", "ow-slack-drawer", "ow-slack-drawer-brand", "ow-slack-drawer-foot", "ow-slack-drawer-head", "ow-slack-drawer-list",
  "ow-slack-flyout", "ow-slack-flyout-empty", "ow-slack-flyout-foot", "ow-slack-flyout-head",
  "ow-slack-flyout-label", "ow-slack-flyout-link", "ow-slack-flyout-list", "ow-slack-flyout-section", "ow-slack-flyout-unpin",
  "ow-slack-home", "ow-slack-inner-bar", "ow-slack-main", "ow-slack-rail", "ow-slack-rail-foot",
  "ow-slack-rail-item", "ow-slack-rail-items", "ow-slack-rail-label", "ow-slack-rail-tile", "ow-slack-root",
  "ow-slack-sheet", "ow-slack-sheet-body", "ow-slack-sheet-end", "ow-slack-sheet-head", "ow-slack-sheet-nav", "ow-slack-sheet-start",
  "ow-slack-sheet-title", "ow-slack-side-action", "ow-slack-sidebar", "ow-slack-sidebar-body", "ow-slack-sidebar-head", "ow-slack-sidebar-title",
  "ow-slack-stage", "ow-slack-surface", "ow-slack-workspace-badge",
  "ow-split",
  "ow-split-arrow", "ow-step", "ow-step-value", "ow-stepper", "ow-stepper-group", "ow-style-option", "ow-swatch", "ow-swatches", "ow-theme-popover",
  "ow-tool", "ow-tool-arrow", "ow-tool-caret", "ow-tool-row", "ow-tool-select", "ow-tool-value", "ow-toolbar", "ow-toolbar-bar",
  "ow-toolbar-separator", "ow-toolbar-side", "ow-tooltip",
  "ow-ui-badge", "ow-ui-banner", "ow-ui-banner-actions", "ow-ui-banner-body", "ow-ui-btn",
  "ow-ui-card", "ow-ui-card-interactive", "ow-ui-chip",
  "ow-ui-dialog", "ow-ui-dialog-actions", "ow-ui-dialog-backdrop", "ow-ui-dialog-body", "ow-ui-dialog-desc", "ow-ui-dialog-head", "ow-ui-dialog-title",
  "ow-ui-field", "ow-ui-field-error", "ow-ui-field-hint", "ow-ui-field-label",
  "ow-ui-icon-btn", "ow-ui-input",
  "ow-ui-list-item", "ow-ui-list-item-body", "ow-ui-list-item-sub", "ow-ui-list-item-title",
  "ow-ui-menu", "ow-ui-menu-item", "ow-ui-menu-positioner", "ow-ui-menu-sep", "ow-ui-menu-trigger",
  "ow-ui-nav-badge", "ow-ui-nav-item", "ow-ui-nav-label",
  "ow-ui-popover", "ow-ui-popover-positioner", "ow-ui-popover-trigger",
  "ow-ui-radio", "ow-ui-radio-input", "ow-ui-select",
  "ow-ui-snackbar", "ow-ui-snackbar-action", "ow-ui-snackbar-text",
  "ow-ui-switch", "ow-ui-switch-label", "ow-ui-switch-row", "ow-ui-switch-thumb",
  "ow-ui-tab", "ow-ui-tabs", "ow-ui-tabs-list", "ow-ui-tabs-panel", "ow-ui-textarea",
  "ow-ui-tooltip", "ow-ui-tooltip-positioner",
  "ow-voice", "ow-voice-install", "ow-voice-meter", "ow-voice-mic",
  "ow-voice-send", "ow-voice-settings", "ow-voice-status", "ow-voice-time", "ow-voice-words", "own", "panel-button",
  "panel-expanded", "panel-open", "parts-ask", "parts-list", "parts-name",
  "pc-action", "pc-actions", "pc-bio", "pc-card", "pc-chip", "pc-chip-name", "pc-departed", "pc-detail", "pc-email", "pc-face", "pc-fact", "pc-facts", "pc-head", "pc-heading", "pc-holder", "pc-item",
  "pc-label", "pc-line", "pc-link", "pc-mark", "pc-member",
  "pc-mention", "pc-name", "pc-names", "pc-owner-link", "pc-owner-row", "pc-popup", "pc-sections", "pc-time", "pc-trigger", "pc-unavailable", "ph", "ph-bar", "ph-bar-end",
  "ph-bar-navigation", "ph-bar-start", "ph-brand-logo", "ph-card", "ph-card-meta", "ph-card-row", "ph-card-thumb",
  "ph-card-title", "ph-check", "ph-drawer", "ph-drawer-foot", "ph-drawer-head", "ph-empty", "ph-fab", "ph-file-home",
  "ph-file-menu", "ph-frame-sheet", "ph-frame-slide", "ph-gallery-button", "ph-grid", "ph-help", "ph-icon-button",
  "ph-language", "ph-list", "ph-list-more", "ph-list-owner", "ph-list-row", "ph-logo", "ph-margins", "ph-menu",
  "ph-menu-button", "ph-owner", "ph-planned-body", "ph-planned-note", "ph-policy-note",
  "ph-recent", "ph-recent-head", "ph-recent-tools", "ph-scrim", "ph-search", "ph-select", "ph-separator",
  "ph-settings", "ph-sort-label", "ph-switch", "ph-template", "ph-template-badge", "ph-template-blank", "ph-template-caption",
  "ph-template-choice", "ph-template-dialog", "ph-template-empty", "ph-template-filters", "ph-template-peek", "ph-template-picture", "ph-template-preview", "ph-template-row", "ph-template-tab", "ph-template-tabs", "ph-templates", "ph-templates-head", "ph-templates-inner", "ph-thumb",
  "ph-thumb-doc", "ph-thumb-plain", "ph-thumb-sheet", "ph-thumb-slide", "ph-thumb-tabs", "ph-width", "phone-drawer",
  "phone-drawer-head", "pinned", "placed", "planned", "popover", "popover-items", "popover-positioner", "popover-trigger", "pp-avatar", "pp-avatar-departed", "pp-badge",
  "pp-detail", "pp-end", "pp-field", "pp-heading", "pp-list", "pp-mentions", "pp-name", "pp-name-row", "pp-option", "pp-popup",
  "pp-who", "primary", "product-icon", "profile-avatar-actions", "profile-avatar-collections", "profile-avatar-controls",
  "profile-avatar-gallery", "profile-avatar-row", "rp-box", "rp-chip", "rp-disabled", "rp-field", "rp-space", "save-status", "secondary", "setup", "setup-actions", "setup-alive",
  "setup-capabilities", "setup-content", "setup-done", "setup-error", "setup-facts", "setup-field", "setup-fold", "setup-frame",
  "setup-hero", "setup-hero-kicker", "setup-hero-lead", "setup-hero-pillars",
  "setup-lead", "setup-list", "setup-note", "setup-page", "setup-product", "setup-progress", "setup-progress-fill",
  "setup-progress-track", "setup-rail", "setup-rail-bar", "setup-rail-head", "setup-rail-stage", "setup-spotlight", "setup-stage", "setup-step",
  "setup-step-dot", "setup-step-form", "setup-step-later", "setup-step-meta", "setup-step-waiting", "setup-tabs",
  "setup-text", "setup-track", "setup-track-label", "setup-tracks", "setup-typed",
  "setup-typed-rest", "sh-add", "sh-avatar", "sh-check", "sh-chip",
  "sh-dialog", "sh-error", "sh-field", "sh-filled", "sh-fixed", "sh-foot", "sh-general", "sh-head", "sh-icon",
  "sh-locked", "sh-note", "sh-outlined", "sh-people", "sh-plain", "sh-role", "sh-setting", "sh-settings", "sh-small",
  "sh-suggestions", "sh-text", "sh-toast", "sh-who", "side-panel", "side-panel-error", "side-panel-loading", "side-panel-resizer", "side-panel-resizing", "sign-in", "sign-in-actions",
  "sign-in-brand", "sign-in-brand-name", "sign-in-card", "sign-in-check", "sign-in-chip", "sign-in-error", "sign-in-field", "sign-in-foot",
  "sign-in-head", "sign-in-invitation", "sign-in-lead", "sign-in-or", "sign-in-out", "sign-in-person",
  "sign-in-pillars", "sign-in-shell", "sign-in-showcase", "sign-in-stage", "sign-in-staged", "sign-in-tagline",
  "sign-in-text", "sign-in-ways", "small",
  "source-contact", "source-directory", "source-external", "source-group", "source-label", "source-other",
  "sr-only", "starred", "styled", "template-cover-inset", "text-button", "toast", "univer-host", "univer-mount", "whole", "with-arrow", "workspace-help",
  "ws-ask", "ws-chip", "ws-chip-row", "ws-filters", "ws-knowledge", "ws-options", "ws-owner-filter", "ws-query",
  "ws-result-badge", "ws-result-card", "ws-result-head", "ws-result-meta", "ws-result-snippet", "ws-search-close", "ws-search-page", "ws-sources",
];

/**
 * The data attributes a skin may select on: the form factor and the print restriction the frames set, and the states
 * the behavior kit (Base UI) sets on its parts.
 */
export const skinAttributes: readonly string[] = ["data-active", "data-after", "data-app", "data-before", "data-checked", "data-compact", "data-disabled", "data-ending-style", "data-form-factor", "data-frame", "data-highlighted", "data-initial", "data-panel", "data-panel-expanded", "data-phone-review", "data-popup-open", "data-print-restricted", "data-rail-collapsed", "data-selected", "data-shell-mode", "data-size", "data-starting-style", "data-state", "data-template", "data-theme", "data-tone", "data-tool", "data-tools-only", "data-variant", "data-width"];

/** The rule preludes of a stylesheet: what stands before each block, without comments and quoted text. */
function preludes(css: string): string[] {
  const text = css.replace(/\/\*[\s\S]*?\*\//g, "").replace(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/g, '""');
  return [...text.matchAll(/([^{};]*)\{/g)].map((match) => match[1].trim()).filter((prelude) => !prelude.startsWith("@"));
}

/** The class names a stylesheet's selectors name. */
export function styledClasses(css: string): Set<string> {
  return new Set(preludes(css).flatMap((prelude) => [...prelude.matchAll(/\.(-?[_a-zA-Z][\w-]*)/g)].map((match) => match[1])));
}

/** The data attributes a stylesheet's selectors name. */
export function styledAttributes(css: string): Set<string> {
  return new Set(preludes(css).flatMap((prelude) => [...prelude.matchAll(/\[(data-[\w-]+)/g)].map((match) => match[1])));
}

/** What a stylesheet styles that the contract does not list: empty for a skin that keeps to it. */
export function offContract(css: string): string[] {
  const classes = new Set(skinClasses);
  const attributes = new Set(skinAttributes);
  return [
    ...[...styledClasses(css)].filter((name) => !classes.has(name)).map((name) => `.${name}`),
    ...[...styledAttributes(css)].filter((name) => !attributes.has(name)).map((name) => `[${name}]`),
  ];
}
