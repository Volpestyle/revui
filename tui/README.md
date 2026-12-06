# revui in the terminal, drawn with tui

The same guide as every other way of reading it, in three quiet columns: the contents, the
card you are on, and the code or the picture it is about. It is a TypeScript app on
[tui](https://tui-sdk.dev), and it reads and writes through the `revui` binary
(`revui json`, `state`, `list`, `publish`, `agent`, `open`), as the window and the browser do,
so the bundle's rules stay in one place.

![A finding: the contents, the card, and its code with the line marked](docs/finding.png)

It is an experiment beside the terminal viewer built into `revui`
([docs/terminal.md](../docs/terminal.md)), not a replacement for it yet: see
[what it leaves out](#what-it-leaves-out).

## Run it

Node.js 24 or later, and `revui` on your PATH (`REVUI_BIN` names another).

    cd tui && npm install
    node src/main.ts                  # your reviews; paste a link to start one
    node src/main.ts <dir>            # open a bundle
    node src/main.ts <mr or pr url>   # fetch that merge request and open its review

`bin/revui-tui` does the same from anywhere once it is linked (`npm link`).

### As one native executable

    npm install-scripts approve scriptc   # npm 11 asks before running its install step
    npm run build                         # dist/revui-tui, about 3 MB; needs clang
    dist/revui-tui <dir>

[scriptc](https://scriptc.dev) compiles the same source. Its warnings (SC6001) name places
where a native build copies an object that Node shares; `scripts/shot.ts` compiled the same
way draws the same screens as under Node for the demo bundle.

## Keys

`?` lists them in the app. Everything is also a click: a row of the contents, a tab above
the code.

| | |
| --- | --- |
| `l` `h` | next card, previous card |
| `j` `k`, `u` `U` | scroll the pane you are in, by a line or a page |
| `tab` | switch between the card and the code |
| `b` `d` | show or hide the contents, the code |
| `e` | the next map or picture this card has, then the code again |
| `[` `]`, `{` `}` | turn the map, tilt it |
| `+` `-`, `0` | bring the map closer or further, put it back |
| `N` `K` | on the map: name every block, show who calls whom |
| `a` `x` | agree or dismiss a finding, accept or push back on a decision |
| `c` `C` | comment on this finding, or on the whole merge request |
| `p` | publish your review, after reading the exact text |
| `R` `R` | discard your marks and unpublished comments |
| `t` `v` `i` `g` | ask the review's agent, have it verify, draw a diagram, write the guide |
| `o` `O` | open the line or the picture, or every file of this card |
| `q` | back |

## The map

The summary has the map the window has, as blocks you can turn: "This change" when the guide
wrote its flowchart beside the picture (`assets/map.mmd`), "Whole system" when the repo has a
system map, and "Folders" (the repo's folders from `revui tree`, or only where the change lands
when revui does not know the checkout). What is changed, new or removed is lit. Point at a block
and it keeps what it talks to and fades the rest; click one that holds a changed file to go to
that part of the guide. Drag turns and tilts, a right drag or alt-drag moves, the wheel zooms.

![The map in a terminal that shows pictures](docs/map.png)

It is one drawing on two surfaces. In kitty and Ghostty (`TERM` of `xterm-kitty` or
`xterm-ghostty`, outside tmux) it is painted in pixels and sent with the kitty graphics
protocol, a new picture each time the view changes and a smaller one while you drag. Everywhere
else it is painted in cells, in quarter blocks with calls in braille, and starts square on,
because a slanted edge in cells is a staircase:

![The same map in cells](docs/map-cells.png)

`REVUI_MAP=cells` keeps it in cells where pictures would work. The names are the terminal's own
text over either, placed by assuming a cell is twice as tall as it is wide. Diagrams on a
finding stay the pictures the guide rendered.

## Colors

The colors are tints over the terminal's own text and background. A terminal that says it is
light (`COLORFGBG`) gets the light ones; `REVUI_THEME=light` or `dark` picks.

## What it leaves out

- Comments on a line or a range of the diff, replies in a thread, and choosing whether a
  finding is quoted above your comment. Comments here are on a finding or on the whole change.
- The agent and the editor inside the app. `t`, `v`, `i` and `g` go through `revui agent`,
  which needs a pane of tmux, Herdr, Orca or Cursor ([config](../docs/config.md#in-your-app)).
- The queue of merge requests waiting for you (`w`), filtering your reviews, and settings.
- Pictures that are not PNG, and recordings: `o` hands those to the machine. A PNG is drawn
  with the kitty graphics protocol in kitty and Ghostty, and in half blocks elsewhere.

## Working on it

    npm run typecheck
    npm test          # drives the app with no terminal against a copy of examples/demo
    npm run shot -- ../examples/demo 150 34 l l            # print a screen after those keys
    npm run shot -- <dir> 150 34 --html out.html l l       # the same as a page, with its colors
    npm run shot -- <dir> 150 34 --graphics --html out.html  # as kitty or Ghostty would get it

`shot` presses keys, so point it at a copy of a bundle when the keys make marks.

| File | What it holds |
| --- | --- |
| `src/host.ts` | every call to the `revui` binary and the bundle's files |
| `src/model.ts` | the review as `revui json` prints it, and the order of the cards |
| `src/prose.ts`, `src/diff.ts`, `src/cards.ts` | text, hunks and cards laid out to a width |
| `src/review.ts`, `src/list.ts` | the two screens: a review, and your reviews |
| `src/map.ts` | the map's flowchart read into blocks and calls, and where each stands (from `gpu/src/map.rs`) |
| `src/mapview.ts` | the map drawn, in pixels or in cells |
| `src/png.ts` | PNG to pixels, for the pictures |
