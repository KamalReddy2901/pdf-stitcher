---
name: "PDF Stitcher"
version: 1.0
colors:            # OKLCH; neutrals are tinted warm, never #000 / #fff / flat grey
  paper:      "oklch(0.972 0.012 85)"    # the bench (page background)
  sheet:      "oklch(0.992 0.006 85)"    # surfaces that hold content
  bench:      "oklch(0.935 0.014 82)"    # thumbnail wells, recessed areas
  ink:        "oklch(0.23 0.02 55)"
  ink-2:      "oklch(0.46 0.02 60)"      # secondary text (>= 6:1 on paper)
  rule:       "oklch(0.87 0.015 80)"     # hairlines
  rule-strong:"oklch(0.6 0.02 70)"   # >= 3:1 on paper, used for control borders
  thread:     "oklch(0.56 0.175 42)"     # the ONE accent: red-orange stitching thread. Text on it is sheet-coloured (>= 4.5:1)
  thread-tint:"oklch(0.94 0.035 50)"     # selected background
  ok:         "oklch(0.46 0.11 150)"
  warn:       "oklch(0.5 0.13 70)"
  danger:     "oklch(0.48 0.2 22)"
  dark:       { paper: "oklch(0.2 0.012 60)", sheet: "oklch(0.25 0.013 60)", ink: "oklch(0.94 0.012 85)", thread: "oklch(0.73 0.15 50)" }
typography:
  display: { family: "Fraunces", axes: "wght 300-900, opsz 9-144", use: "wordmark, step names, headlines, page numbers" }
  ui:      { family: "Instrument Sans", axes: "wght 400-700", use: "everything else" }
  scale:   [12, 13.5, 15, 18, 28, 44, 72]     # big jumps on purpose
spacing: [4, 8, 12, 16, 24, 32, 48, 72]
radius:  { sm: 3, md: 6 }                     # near-square; no pills except the status dot
shadow:  { page: "0 1px 0 rule-strong, 0 10px 18px -12px ink@45%" }   # only on page thumbnails; nothing else floats
motion:
  easing: "cubic-bezier(0.2, 0.7, 0.1, 1)"
  durations: { fast: 120ms, base: 240ms, slow: 600ms }
  signature: "the stitch: a dashed thread draws across the stepper when you advance, and down the gutter of every spread preview the first time it appears"
  reduced-motion: "no stitch animation, no transitions"
---

## Concept
A bindery bench. Loose leaves are gathered (Arrange), trued up and brightened (Enhance), then sewn into a book (Export).
Warm paper, ink, and one red thread. The user is doing handwork on their own notes; the tool should feel like a calm
workshop, not a SaaS dashboard.

Three adjectives: **warm, precise, hand-finished.** Anti-adjective: **corporate.**

## What the interface does, and why it is shaped this way
- **Three steps, not five.** Arrange → Enhance → Export. Adding files is the empty state of Arrange (no separate "Files"
  screen), "Clean up" and "Crop" are one step, and "Stitch & download" is Export. Every step can be skipped forward.
- **Choices are presets first.** Enhance offers three cumulative levels (Straighten / Straighten + tidy light /
  Crisp AI) instead of a bank of checkboxes. Export offers two layouts (One page per sheet / Two pages side by side)
  with the rare options folded into one "Fine tuning" disclosure.
- **Selection is the only mode.** Click pages to select; actions appear for exactly what is selected. No separate
  select-then-edit screens.
- **Nothing is hidden behind emoji.** Every control has a text label; icons are drawn, not typed.

## Layout
Header (wordmark · stitched stepper · AI status) over a single work area. Enhance and Export are a sticky 340 px panel
(left) plus a page grid (right); below 900 px the panel stacks above the grid. Max content width 1440.
No cards inside cards: page thumbnails sit directly on the bench; panels are separated by hairline rules, not boxes.

## Components
- **Buttons:** one primary per view (solid thread, sheet-coloured text). Secondary = ink text, 1px rule border.
  Tertiary = text with underline on hover. Min target 40 px high (44 on touch).
- **Page thumbnail:** paper-white page with `shadow.page` on a `bench` well, number in Fraunces beneath, rotate/delete
  appear on hover/focus. Selected = 2px thread outline + tint. Keyboard: focusable, Space toggles, Alt+Arrows moves.
- **Stepper:** three labelled stops joined by dashed rules; completed stretches are solid thread.
- **Selection bar:** solid ink bar with sheet-coloured text, fixed bottom-centre, only while pages are selected.
- **Dialogs:** native `<dialog>`; a sheet on an ink scrim. Esc closes.

## Imagery and icons
Hand-drawn 1.5px round-cap stroke icons in one inline sprite. No emoji, no stock imagery, no gradients, no glow.
The pages the user brings in *are* the imagery.

## Motion
One signature moment (the stitch). State changes 120-240 ms. No hover bounce, no scroll-fade, no looping.
`prefers-reduced-motion` removes the stitch animation and transitions.

## Voice
Plain, specific, short. "Bring in the loose pages." not "Unlock your documents". Say what will happen and how long it takes.

## Do / Don't
Do: one primary action per view; show time estimates for slow work; keep all page content on this Mac and say so.
Don't: indigo/purple, Inter/system font as display, gradients, glassmorphism, bento grids, pill clusters, stat strips,
emoji icons, nested cards, scroll-fade, bounce easing.
