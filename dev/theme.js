// Harness-only stand-in for the theme VS Code gives its webviews: the variables
// our styles use, with the values of four of its themes, and the class it puts
// on the body. Add ?theme=light, ?theme=hc, or ?theme=hcl to the address for
// another one than dark.
(() => {
  // Dark 2026, Light 2026, Dark High Contrast, Light High Contrast.
  const THEMES = { dark: 0, light: 1, hc: 2, hcl: 3 };
  const CLASSES = ['vscode-dark', 'vscode-light', 'vscode-high-contrast', 'vscode-high-contrast-light vscode-high-contrast'];

  // One value when all four agree; null where a theme does not set it.
  const VARIABLES = {
    'badge-background': ['#307e9f', '#0069cc', '#000000', '#0f4a85'],
    'badge-foreground': '#ffffff',
    'button-background': ['#297aa0', '#0069cc', '#000000', '#0f4a85'],
    'button-border': ['#297aa0', '#0069cc', '#6fc3df', '#0f4a85'],
    'button-foreground': '#ffffff',
    'button-hoverBackground': ['#2b7da3', '#0063c1', '#000000', '#0f4a85'],
    'button-secondaryBackground': ['rgba(0, 0, 0, 0)', '#eaeaea', null, '#ffffff'],
    'button-secondaryBorder': ['#333536', '#eaeaea', '#6fc3df', '#0f4a85'],
    'button-secondaryForeground': ['#cccccc', '#202020', '#ffffff', '#292929'],
    'button-secondaryHoverBackground': ['rgba(255, 255, 255, 0.06)', '#f2f3f4', null, null],
    'charts-green': ['#86cf86', '#388a34', '#89d185', '#374e06'],
    'charts-red': ['#ef8773', '#ad0707', '#f48771', '#b5200d'],
    'charts-yellow': ['#e0b97f', '#667309', '#ffd370', '#895503'],
    contrastActiveBorder: [null, null, '#f38518', '#006bbd'],
    descriptionForeground: ['#8c8c8c', '#606060', 'rgba(255, 255, 255, 0.7)', 'rgba(41, 41, 41, 0.7)'],
    'dropdown-background': ['#191a1b', '#ffffff', '#000000', '#ffffff'],
    'dropdown-border': ['#333536', '#d8d8d8', '#6fc3df', '#0f4a85'],
    'dropdown-foreground': ['#bfbfbf', '#202020', '#ffffff', '#292929'],
    'editor-background': ['#121314', '#ffffff', '#000000', '#ffffff'],
    'editor-font-family': "'Droid Sans Mono', monospace",
    'editorWarning-foreground': ['#cca700', '#bf8803', '#ffd370', '#895503'],
    'editorWidget-background': ['#202122', '#fafafd', '#0c141f', '#ffffff'],
    errorForeground: ['#f48771', '#ad0707', '#f48771', '#b5200d'],
    focusBorder: ['rgba(57, 148, 188, 0.7)', '#0069cc', '#f38518', '#006bbd'],
    'font-family': 'system-ui, "Ubuntu", "Droid Sans", sans-serif',
    'font-size': '13px',
    foreground: ['#bfbfbf', '#202020', '#ffffff', '#292929'],
    'icon-foreground': ['#8c8c8c', '#606060', '#ffffff', '#292929'],
    'input-background': ['#191a1b', '#ffffff', '#000000', '#ffffff'],
    'input-border': ['#333536', 'rgba(216, 216, 216, 0.4)', '#6fc3df', '#0f4a85'],
    'input-foreground': ['#bfbfbf', '#202020', '#ffffff', '#292929'],
    'input-placeholderForeground': ['#555555', '#999999', 'rgba(255, 255, 255, 0.7)', 'rgba(41, 41, 41, 0.7)'],
    'inputOption-activeBackground': ['#313233', '#d6d6d6', 'rgba(0, 0, 0, 0)', 'rgba(0, 0, 0, 0)'],
    'inputOption-activeBorder': ['#2a2b2c', '#f0f1f2', '#6fc3df', '#0f4a85'],
    'inputOption-activeForeground': ['#bfbfbf', '#202020', '#ffffff', '#292929'],
    'list-activeSelectionBackground': ['rgba(255, 255, 255, 0.13)', 'rgba(0, 0, 0, 0.14)', null, 'rgba(15, 74, 133, 0.1)'],
    'list-activeSelectionForeground': ['#ededed', '#202020', null, null],
    'list-dropBackground': ['rgba(57, 148, 188, 0.1)', 'rgba(0, 105, 204, 0.08)', null, null],
    'list-hoverBackground': ['rgba(255, 255, 255, 0.08)', 'rgba(0, 0, 0, 0.08)', 'rgba(255, 255, 255, 0.1)', 'rgba(15, 74, 133, 0.1)'],
    'menu-background': ['#202122', '#fafafd', '#000000', '#ffffff'],
    'menu-border': ['#2a2b2c', '#e4e5e6', '#6fc3df', '#0f4a85'],
    'menu-foreground': ['#bfbfbf', '#202020', '#ffffff', '#292929'],
    'menu-selectionBackground': ['rgba(57, 148, 188, 0.15)', 'rgba(0, 105, 204, 0.1)', null, 'rgba(15, 74, 133, 0.1)'],
    'menu-selectionBorder': ['#3994bc', '#0069cc', '#f38518', '#006bbd'],
    'menu-selectionForeground': ['#bfbfbf', '#202020', null, null],
    'menu-separatorBackground': ['#2a2b2c', '#eeeef1', '#6fc3df', '#0f4a85'],
    'panel-border': ['#2a2b2c', '#f0f1f2', '#6fc3df', '#0f4a85'],
    'scrollbarSlider-background': ['rgba(168, 169, 170, 0.52)', 'rgba(100, 100, 100, 0.75)', 'rgba(111, 195, 223, 0.6)', 'rgba(15, 74, 133, 0.4)'],
    'scrollbarSlider-hoverBackground': ['rgba(168, 169, 170, 0.56)', 'rgba(100, 100, 100, 0.82)', 'rgba(111, 195, 223, 0.8)', 'rgba(15, 74, 133, 0.8)'],
    'settings-textInputBorder': ['#333536', '#cecece', '#6fc3df', '#0f4a85'],
    'sideBar-background': ['#191a1b', '#fafafd', '#000000', '#ffffff'],
    'statusBarItem-errorBackground': ['#c72e0f', '#c72e0f', null, '#b5200d'],
    'statusBarItem-errorForeground': '#ffffff',
    'testing-iconFailed': ['#f48771', '#ad0707', null, null],
    'testing-iconPassed': ['#73c991', '#73c991', '#73c991', '#007100'],
    'textLink-foreground': ['#48a0c7', '#0069cc', '#21a6ff', '#0f4a85'],
    'toolbar-hoverBackground': ['rgba(90, 93, 94, 0.31)', 'rgba(0, 0, 0, 0.12)', null, null],
    'widget-border': ['#2a2b2c', '#e2e2e5', '#6fc3df', '#0f4a85'],
    'widget-shadow': ['rgba(0, 0, 0, 0.36)', 'rgba(0, 0, 0, 0)', null, null],
  };

  const theme = THEMES[new URLSearchParams(location.search).get('theme')] ?? 0;
  document.body.className = CLASSES[theme];
  for (const [name, values] of Object.entries(VARIABLES)) {
    const value = Array.isArray(values) ? values[theme] : values;
    if (value) {
      document.documentElement.style.setProperty(`--vscode-${name}`, value);
    }
  }
})();
