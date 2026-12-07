# Latchworks design language

How the app looks, moves and speaks. Read this before adding a panel, dialog, control or
message. New UI should look like it was always there.

The tokens live in `app/src/styles.css` (`:root` and `:root[data-theme="dark"]`). Shared
components are in `app/src/ui/`. If this document and the code disagree, fix one of them in
the same change.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/editor-dark.png">
  <img src="docs/screenshots/editor-light.png" alt="The schematic editor: title row, ribbon, browser, canvas and the waveform panel" width="900">
</picture>

The images in this document are drawn from the app's own stylesheets and icons by
`app/test/design-images.ts` (`cd app && node test/design-images.ts`), in the theme your viewer
uses. Rerun it after changing tokens or component CSS.

## 1. Principles

1. **A professional CAD tool first.** Every function is reachable from the ribbon, the menus
   or command search (Ctrl K). Never hide a function to make a screen look simpler. Use
   grouping, folding and good defaults to keep it intuitive.
2. **The design is the canvas.** The chrome is quiet, neutral and greyscale. Colour is for
   meaning: the circuit, the results, status. The chrome never uses colour for decoration.
3. **One system, two themes.** Every colour comes from a token. Both themes are designed
   together, and canvas code reads the same tokens (§10).
4. **Dense but calm.** The body text is 13 px, controls are compact, and spacing comes from a
   small fixed scale. Hairlines and soft elevation separate things. Heavy borders and fills
   don't.
5. **Every message says what to do next** (also in AGENTS.md). Checks carry a fix. Errors say
   what happened and how to recover.
6. **Nothing blanks the window.** Each panel, workspace and dialog is mounted in a
   `PanelBoundary`.
7. **Status appears when it needs attention.** A healthy state shows as an absence: no badge,
   no count, no notice. Don't keep a permanent green "all good" line in a view ("Matches the
   schematic", "DRC clean."). When something needs attention, say what changed and offer the fix
   in the same place: "The schematic has 3 changes · Update". The exception is a view whose
   content *is* the status, such as the Verify list, where each check shows its result, clean
   ones included.

## 2. Colour

### Neutrals and surfaces

Surfaces stack in this order. Each layer sits on the one before it:

| Token | Light | Dark | Use |
|---|---|---|---|
| `--bg` | `#ededed` | `#111111` | Window behind the panels |
| `--shell` | `#f5f5f5` | `#161616` | Panel frame: headers, tab strips, table heads, segmented-control track |
| `--panel` | `#ffffff` | `#1c1c1c` | Content cards, menus, dialogs |
| `--sheet` | `#fcfcfc` | `#181818` | Drawing surfaces (schematic, layout, plots) |
| `--raised` | `#ffffff` | `#2a2a2a` | Selected tab or segment, ghost button |
| `--field` | `#ffffff` | `#232323` | Text inputs and selects |
| `--hover` / `--press` | 4.5% / 7.5% ink | same, inverted | Hover and pressed overlays. Never use a solid grey. |
| `--line` / `--line-strong` | `#e5e5e5` / `#d4d4d4` | `#2a2a2a` / `#383838` | Hairlines; `strong` for hover borders and separators in the title row |
| `--grid` | `#d7d7d7` | `#2f2f2f` | Canvas grid dots |

Text uses three inks and nothing in between:

| Token | Use |
|---|---|
| `--ink` | Primary text, active icons |
| `--ink-dim` | Secondary text, labels, inactive tabs, icons at rest |
| `--ink-faint` | Placeholders, units, hints, counts in a tree, disabled meta |

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/design/surfaces-dark.png">
  <img src="docs/design/surfaces-light.png" alt="How the surfaces stack, and every neutral token" width="634">
</picture>

### Accent

The accent is **charcoal** (`--accent`, inverted in dark mode). It is used for focus borders,
`--ring`, checkmarks and `.tag.accent`. The app has no brand hue. Don't add a blue or purple
"primary" colour.

The primary button is "pressed metal": `--btn`, `--btn-ink`, `--btn-edge`, `--btn-stroke` and
`--btn-shadow`, styled by `.primary`. Toasts and on-canvas hints reuse `--btn` as their
background.

### Status

| Meaning | Strong | Soft background |
|---|---|---|
| Pass, ready, saturation | `--good` | `--good-soft` |
| Warning, unsaved, not signed off | `--warn` | `--warn-soft` |
| Error, failed, danger | `--error` | `--error-soft` |

Status text uses the strong token, on `--panel` or on its own soft background. Status colour
always comes with a word or an icon, never colour alone.

### Domain colours

These have one fixed meaning each. Don't reuse them for anything else.

| Token | Meaning |
|---|---|
| `--wire` | Schematic wires (teal) |
| `--pin` | Pins and ports |
| `--match-a`, `--match-b` | The two sides of a matched group: device chips and pattern glyphs (A blue, B orange) |
| `--sheet-select` | Selected parts and wires on a drawing |
| `--select` | Cursors, markers and the live probe (orange) |
| `--op-ink` | Operating-point annotations |
| `--region-saturation`, `-triode`, `-subthreshold`, `-cutoff` | MOS operating region |

- **Plot traces** use `traceColor(i)` from `app/src/ui/colors.ts`. Its 8 hues stay distinct in
  both themes. Use it for every series, in plots, readout chips and legends.
- **Layout layers** use the colours each PDK package defines. The app adds none.
- **Collaborators** use the presence colours from `app/src/collab/presence.ts`.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/design/colors-dark.png">
  <img src="docs/design/colors-light.png" alt="Accent, status and domain colours, and the eight plot trace colours" width="634">
</picture>

### Rules

- Don't put hex or `rgb()` in TSX or new CSS. Use a token. If you need a new colour, add it as
  a token in both theme blocks and give it a comment that says what it means.
- Don't write `var(--x, #fallback)`. A fallback hides a token that doesn't exist.
- For tints, use `color-mix(in srgb, var(--token) N%, transparent)`, not new hex values.

## 3. Typography

Inter (variable, bundled) is the UI typeface, canvas text included. Use `font-variant-numeric: tabular-nums` wherever figures should line up: columns of numbers, logs and netlists, readouts. Code editors (Verilog RTL) use `--mono` (`ui-monospace`, Cascadia Code, SF Mono, Menlo, Consolas, monospace) so column-aligned HDL lines up cleanly.

### Size scale

Use only these sizes:

| Size | Role |
|---|---|
| 10.5 px | Badges, counts, tags, `kbd` (Inter, 550) |
| 11.5 px | Field labels, captions, table heads, ribbon button captions, notes |
| 12 px | Secondary and dense text: toolbars, segmented controls, small buttons, menus' sub-lines |
| 13 px | Body. The default for everything else. |
| 15 px | `h2`: dialog and section titles; the command-palette input |
| 26 px | `h1`: start screen only |

14 px is allowed only for `.primary.big`.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/design/type-dark.png">
  <img src="docs/design/type-light.png" alt="The type scale with each size's role, and the three inks" width="644">
</picture>

### Weights

| Weight | Use |
|---|---|
| 450 | Ribbon captions |
| 500 | Menu items, labels |
| 550 | Buttons, tabs, controls, emphasis in a row |
| 600 | Headings, `b`, the project and cell names |

Don't use 700 or heavier.

Headings use slightly negative letter-spacing (already set on `h1` and `h2`). Labels are never
all caps.

## 4. Spacing and sizing

- **Spacing scale:** 2, 4, 6, 8, 10, 12, 16, 20 px. If a value sits between two steps, round it
  to the nearer one.
- **Gutters:** 8 px between panels (the splitters fill them). Inside a panel, the content card
  sits 3 px inside the shell (`margin: 0 3px 3px`).
- **Hit targets:** at least 24 × 24 px (`.icon.small`, `.x`). Standard icon buttons are
  28–30 px. Ribbon buttons are 52 px tall.
- **Fixed heights:** title row 40 px; workspace switcher 28 px; ribbon button 52 px.

## 5. Shape

| Radius | Use |
|---|---|
| 5 px | Tags, badges, counts, `kbd`, tab close buttons |
| 7 px | Text inputs, buttons inside a segmented control, title-row menu buttons |
| 8 px (`--radius`) | List and menu rows, tabs, ribbon buttons, selects, icon buttons, small buttons |
| 9 px | Ghost and primary buttons, the segmented-control track, a content card inset in a shell |
| 12 px (`--radius-lg`) | Panels (`.card`, `.rb-main`), menus, popovers, the select list |
| 16 px | Dialogs |
| 999 px | Toasts, floating hints on the canvas, thin bars (progress, meters) |
| 2 px | Colour swatches under 15 px (legend keys, layer chips) |

Nested corners follow one rule: **inner radius = outer radius − inset**. For example, a 12 px
panel with a 3 px inset holds a 9 px card.

## 6. Elevation

| Token | Use |
|---|---|
| none | Rows, tabs at rest, the start screen (flat by design: hairlines only) |
| `--shadow-xs` | Fields, ghost buttons, the search box |
| `--raised-shadow` | The selected tab or segment, standing out of its track |
| `--shadow-sm` | Docked panels (`.card`, ribbon, workspaces) |
| `--shadow` | Everything that floats: menus, the select list, dialogs, the review dock, floating tool windows, toasts |

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/design/shape-dark.png">
  <img src="docs/design/shape-light.png" alt="The corner radii and the four elevation levels" width="634">
</picture>

The modal scrim is `.scrim`: dimmed, with a 3 px blur. Modeless tool windows (`floating`) get
no scrim, and the canvas stays live behind them.

### Stacking order

Use these layers instead of inventing new z-index values:

| z-index | Layer |
|---|---|
| 1–6 | Inside a component (sticky columns, overlays on a canvas) |
| 20–31 | Docked floating UI (review dock) |
| 40 | Menus |
| 42 | Floating tool windows |
| 50 | Modal scrim and dialog, the floating panel-crash notice |
| 80 | Toast |
| 400 | Select list (`position: fixed`, above any dialog) |

## 7. Components

Reuse these before writing new CSS. If none fits, extend one with a modifier class.

### Buttons

| Class | When |
|---|---|
| `.primary` | The single main action of a view or dialog (Simulate, Create, Apply). **At most one per view.** Use `.small` or `.big` for size. |
| `.ghost` | Every other button with a text label. Add `.danger` for destructive actions (red text, no red fill). |
| `.icon` / `.icon.small` | Icon-only buttons. Always give them a `title` (or an `aria-label` for screen readers). |
| `.x` | Close, in a header |
| `.link` | An action inside running text |

- Order buttons the way platform dialogs do: secondary on the left, primary on the far right
  (`.dialog-foot`).
- A destructive confirmation names the action ("Delete cell"). Never "OK".
- Disabled buttons are shown at 45 % opacity with a `title` that says why.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/design/buttons-dark.png">
  <img src="docs/design/buttons-light.png" alt="Primary, ghost, danger and icon buttons; segmented control, tabs, tags, counts, badges and ribbon buttons" width="582">
</picture>

### Selection controls

- **`.seg`:** a segmented control for 2–5 views or modes that switch in place, such as
  Time / FFT / Eye / XY.
- **`.tab`:** document tabs (title row). **`.rb-tab`:** ribbon tabs. Both mark the selected
  one with `--raised` and `--raised-shadow`.
- **`Select` (`ui/Select.tsx`)**, not a native `<select>`, for drop-downs, so they look the same
  on every OS.
- **`Dropdown`** for button menus. Menu rows that toggle something use `aria-checked`.
  A ⋯ overflow menu is only for two or more rare actions. Never hide a single action in
  one: put it where it belongs, often as a choice in an existing drop-down.
- **Switch** for every on/off option: a label on the left and the switch at the right end of the
  row. It is 30 × 18 px. Off is a `--shell` well with a hairline and a white raised knob, like a
  selected segment. On is the charcoal pressed-metal fill of the primary button (`--btn`,
  `--btn-shadow`) with a light knob. The knob slides in 0.14 s. Don't use the browser's native
  checkbox. `Switch` (`ui/Switch.tsx`) renders it; `className="lead"` puts the label after the
  switch, for the first cell of a table row.
- **Toggle chips** (`.toggle-chips` > `label.toggle-chip` with a checkbox inside) for picking
  several of a short list at once: what a bundle includes, the layers a diff shows, the circles
  on a Smith chart. A chosen chip is filled with `--ink`.
- **Choice rows** (`.choice-list` > `label.choice` with a radio inside) for one pick from a short
  list whose options carry a value or a second line.
- **Choice tiles** (a pick of 2–4 options with a small picture each, such as a matching
  pattern) are a large segmented control: the same `--shell` track, and the selected tile raised
  with `--line` and `--raised-shadow`. Unselected tiles show their picture in grey at 45 %, and
  only the chosen one is in colour. Never mark a selection with the focus ring (`--ring`) or a
  dark border. Those mean focus.
- **Segmented controls are not settings.** A setting is a label-and-value row ("Parasitics ·
  Lumped per net ▾"): `.set-rows` > `.set-row` with `.set-label` and `.set-value` (and `.unit`),
  or `.set-grid` for two columns of them in a wide dialog. Don't put a segmented control directly above action buttons, where it
  reads as more navigation.

### Fields

`NumberField` and the other components in `ui/Fields.tsx` build the `.field`, `.field-label` and
`.field-input` structure. Number entry:

- accepts engineering suffixes (`5n`) and shows values with `eng()` from `core/format.ts`;
- commits on Enter or blur, and the arrow keys nudge the value.

An invalid value gets `.field.bad`: a red border, `--error-soft` ring, and a `.field-note.bad`
that says the limit ("Minimum is 10 nm"). Units appear in the field (`.si-unit i`) or in the
label, never only in a tooltip.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/design/fields-dark.png">
  <img src="docs/design/fields-light.png" alt="Fields at rest, focused, invalid with its note, a drop-down, a unit field and a search input" width="560">
</picture>

### Panels

A panel is a `.card` (shell) with a `.card-head`, holding a `--panel` card inset by 3 px. Tab
strips sit on the shell. The panel's title is `b`, with a `--ink-faint` count beside it
(Browser … 8 parts).

**Side panes** (the layout workspace's Inspect, Verify, PEX and Export) follow one structure,
`.si-pane` in `app/src/ui/silicon.css`:

- **Tabs on top.** The top-level tabs are a `.seg`. A tab with something to fix carries a red
  count (`.si-tab-n`).
- **Content scrolls** (`.si-scroll`), in sections (`.si-sec`) divided by hairlines. A section
  header (`.si-sec-h`) is 11.5 px, 600 weight, `--ink-dim`, and may carry a `.si-n` count.
- **Actions sit in a pinned footer** (`.si-foot`): a hairline above it and the `--shell`
  background. The one `.primary` goes at the right end; secondary `.ghost` actions sit to its
  left. Actions that belong to one item (Run on one check, Apply and Remove on one constraint)
  stay inline on that item. A segmented control never sits directly above a row of buttons.
- **A setting is a row** (`.si-prow`): the label on the left in `--ink-dim`, the value on the
  right (a `Select`, a unit field or a `Switch`). Do not stack a label over a full-width control.
- **One list of checks** (`.si-checks`): a summary ("N of M clean" with a pip per check) and
  then one row per check. Each row has a status mark, a title and a result, and opens in place to
  show its findings. A clean check with nothing to show does not open.
- **Empty states** are one line with an icon (`.si-none`: "Nothing selected"), not a card.
- **Disclosures** for detail that most people skip (layer map, netlist, coupled nets) are
  `.si-disc`: a chevron that turns, a label and a count.

### Dialogs

Always use `Dialog` (`ui/Dialog.tsx`). It handles focus trap, Escape, focus restore, dragging and
pop-out. The default width is 440 px; `wide` is 820 px. The title is the dialog's `h2`. Actions go
in `.dialog-foot`, which stays pinned to the bottom when the dialog scrolls, behind a hairline:
one primary at the right end, its secondaries just left of it, and a `.spacer` before them so
anything else (a status, a count, an export) sits at the left. The dialog's × closes it; don't add
a Close or Cancel button that does the same. Sections inside a dialog start with a `.sec-h` row
(title, `.n` count, `.spacer`, then a small action or a segmented control). Results are
`.figures` (label and value pairs in a grid); a command or prompt to copy is a `.cmd-block`.

| Kind | Use for |
|---|---|
| Modal | Decisions that block: new cell, export, confirmations |
| `floating` | Tools you use while working on the canvas (assistants, the array tool). It can pop out to its own window. |

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/design/overlays-dark.png">
  <img src="docs/design/overlays-light.png" alt="A menu with a title, shortcut, check and danger row, and a confirmation dialog" width="642">
</picture>

### Feedback

| Pattern | Use |
|---|---|
| `actions.toast()` | A one-line result of an action ("Version kept. Compare with it from Edit → Compare."). Never use a toast for errors that need reading or action; put those in the panel, or in Checks. It sits 16 px above the bottom of the drawing area in view (the schematic sheet or the layout canvas), centred on it, and never over a status bar, the results or the console. |
| `.badge`, `.count` (`.error`, `.warn`, `.ok`) | Status counts on tabs and in lists |
| `.tag` | Neutral metadata (PDK name, region) |
| `.note` (`.warn`, `.bad`, `.good`) | Inline notices: the status's soft background, a 1 px hairline of the same hue all round, 8 px radius, `--ink` text, an `Icon` first and the text in `.note-text`; an optional small button at the end. `.signoff-note` is the same look for the sign-off status. |
| `.to-st` (`.good`, `.bad`, `.warn`) | A status pill in a table cell or a heading ("Pass", "Installed 0.0.36") |
| Empty state | One `--ink-dim` sentence that says how to fill it ("Run a simulation to see waveforms here."), plus the button that does it |

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/design/feedback-dark.png">
  <img src="docs/design/feedback-light.png" alt="Sign-off notices, the checks list with badges and a fix button, and a toast" width="568">
</picture>

**Never use a coloured left border** (a "left rule" or "callout bar") on a notice, card, row
or list item. Status shows through a soft tint, a hairline all round, a status icon or a badge.

### Tables

Readout tables (`.trace-table` inside `.wave-side`) are the model for every table, and
`.data-table` is the same in a dialog (a `--sheet` header band, a rounded hairline frame, `.num`
cells right-aligned, `tr.warn` / `tr.bad` tinted):

- a `--shell` header band in 11.5 px `--ink-dim`;
- ruled rows (a 60 % `--line` hairline);
- figures right-aligned in tabular numbers;
- the first column sticky when the table scrolls sideways.

## 8. Icons

- Draw every icon in `app/src/ui/Icon.tsx`. Don't use icon fonts, emoji or a different stroke
  weight.
- **SMALL** icons use a 16 px grid and are for chrome. **TOOL** icons use a 24 px grid and are
  drawn at 22 px in the ribbon and 16 px in menus and the browser.
- The style is a 1.3 stroke, round caps and joins, `currentColor`, and no fill (only play and
  stop are filled, and the pane of a panel toggle while its panel is shown: `PANE` in `Icon.tsx`).
- Icons take their colour from the text. They are `--ink-dim` at rest and `--ink` on hover or
  when on.
- A new icon is a single path in the matching grid, drawn to the same optical weight as its
  neighbours in the ribbon.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/design/icons-dark.png">
  <img src="docs/design/icons-light.png" alt="Every icon in Icon.tsx: the 16 px chrome set and the 24 px tool set" width="724">
</picture>

## 9. Motion

| Duration | Use |
|---|---|
| 0.12 s | State changes (background, border, colour, shadow) |
| 0.10–0.12 s | Menus and lists appearing (`pop-in`: fade plus a 3 px rise) |
| 0.16 s | Dialogs (`dialog-in`, with a slight overshoot) |
| 0.2 s | Toast |

- Splitter lines appear after a 0.15 s hover delay.
- Motion only confirms what happened. Nothing loops in the chrome; progress uses the job queue
  and `RunStatus`.
- Every animation is turned off under `prefers-reduced-motion: reduce`.

## 10. Canvases and plots

Schematic, layout, waveform and Smith-chart drawing reads the theme with `getComputedStyle`
(see `SchematicCanvas.tsx`), and redraws when the theme changes. Map each element to a token:

| Element | Token |
|---|---|
| Wires | `--wire` |
| Selection | `--sheet-select` |
| Cursors and markers | `--select` |
| Grid | `--grid` |
| Labels | `--ink`, `--ink-dim` |
| Plot series | `traceColor` |
| Mask layers | The PDK package's colours |

Canvas text is Inter at 11.5–13 px. Hints over the canvas (`.si-route-hint`) are `--btn` pills at
the top centre.

## 11. Layout of the window

```
title row   mark · project + PDK · File · document tabs ·············· Share · Simulate
ribbon      workspace ▾ | tabs ················ panel toggles ◧ ⬓ ◨ · Search commands Ctrl K
            [ group | group | group ······························· More ]
work        Browser (left) | canvas / workspace | floating panels and docks
            bottom panel: Waveforms · Checks · Operating point · Specs
```

- **Ribbon:** every function lives in a named group. When the window narrows, `Ribbon.tsx`
  tightens the buttons, then switches them to icons with tooltips, then folds whole groups
  into "More". It never wraps to a second row. A new command goes into an existing group if it
  fits there, and into command search in either case.
- **Narrow panels:** handle them with container queries (`@container`). Shorten labels before
  dropping controls.
- **The start screen** is flat: no shadows, hairlines only.

<img src="docs/screenshots/layout-dark.png" alt="The layout workspace in the dark theme" width="900">

## 12. Writing

- **Sentence case** for every label, button, menu item, tab and title: "Run specs", "Operating
  point", "Update from schematic". Keep acronyms and proper names as they are (DRC, LVS, PEX,
  gm/ID, SKY130, Monte Carlo).
- **Ribbon captions** are one or two words. The `title` tooltip says what the button does in
  full.
- **Menu paths** use →: "Verify → Chip finishing → Pad ring".
- **Keyboard shortcuts** are written Ctrl+Z (the app maps Ctrl to ⌘ on macOS), and shown with
  `kbd` in menus.
- **Numbers** carry their unit and use engineering notation through `eng()`: 1.8 V, 15.244 ns,
  2/0.15 for W/L in µm.
- **Messages:** state what happened, then what to do: "Could not read the earlier run's
  results: …. Remove the overlay and simulate again." Don't apologise, don't use exclamation
  marks, and don't blame the user. Say "Could not", not "Failed to" or "Error:".
- **Device and net names** appear exactly as in the design (M1, VDD, `ground`).
- **No explanatory grey lines.** Don't put a dim sub-line under a control, row, title or
  section to explain it ("One R and C per net. Fast; good for sizing…", "grid 5 nm",
  "70.28 × 16.12 µm · 443 shapes · 9 pins"). Explanations go in the `title` tooltip or the
  docs. A label that needs a sentence of help is the wrong label, so rename it. Put the tool's
  name in the title ("KLayout DRC"), not in a sub-line. Secondary text is allowed only when it is
  a result the user acted for (a count, a measured value, a state like "Not run"), or in an
  empty state, which says in one line how to fill it.

## 13. Accessibility

- Keep `:focus-visible` outlines. Never remove an outline without a replacement ring.
- Every icon-only control has a `title` or an `aria-label`.
- Every dialog goes through `Dialog`.
- Text meets 4.5:1 contrast on its surface in both themes. `--ink-faint` is only for text that
  is not essential.
- Every canvas tool is reachable from the keyboard: shortcuts are listed in the shortcut sheet
  and in command search.

## 14. Checklist for new UI

- [ ] Only tokens; no hex, `rgb()` or fallbacks in TSX or CSS.
- [ ] Font sizes, radii, spacing and z-index all come from the scales above.
- [ ] Uses the existing components (`Dialog`, `Select`, `.seg`, `.ghost`/`.primary`, `Icon`,
      `.card`).
- [ ] At most one `.primary` in view.
- [ ] In a side pane, actions are in the pinned footer and settings are label–value rows.
- [ ] Looks right in light and dark mode, and in a narrow window.
- [ ] Mounted inside a `PanelBoundary`.
- [ ] Copy is in sentence case, and every message says what to do next.
- [ ] Reachable from the ribbon or a menu, and from command search.

## 15. Known drift

These places break the rules above. Fix them when you touch the code.

- **Hard-coded colours.** Canvas code (`SchematicCanvas`, `LayoutCanvas`, `layout-draw.ts`,
  `wave-smith.ts`), the presence colours and the spec plot colours still use hex values outside
  `colors.ts`. Move them to tokens.
- **Inline styles.** About 30 inline `style={{…}}` set colour, size or padding; move them to
  classes.
- **Field styling.** `.si-field` inputs restyle fields themselves instead of using
  `.field-input`.
