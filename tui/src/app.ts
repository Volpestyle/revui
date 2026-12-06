// The app: your reviews, or one of them open. `createApp` is what both the terminal and the tests run.

import type { AppOptions, Frame, Key } from "tui"
import * as host from "./host.ts"
import { keysList, openList, refreshList, type Reviews, viewList } from "./list.ts"
import { keysReview, type Open, openReview, refresh, viewReview } from "./review.ts"
import { theme, tones } from "./theme.ts"
import { text } from "tui"

interface Runner {
  redraw: () => void
  exit: (code?: number) => void
}

function createApp(named: string | null) {
  let runner: Runner | null = null
  let reviews: Reviews | null = null
  let open: Open | null = null
  let problem = ""
  let ticks = 0

  const redraw = () => runner?.redraw()
  const quit = () => runner?.exit(0)
  const show = (dir: string) => {
    const opened = openReview(dir)
    if (opened.open) {
      open = opened.open
      problem = ""
    } else if (reviews) {
      reviews.note = opened.problem
    } else {
      problem = opened.problem
    }
  }
  const back = () => {
    if (named !== null && !reviews) {
      quit()
      return
    }
    open = null
    reviews = reviews ?? openList()
    refreshList(reviews)
  }
  const listHooks = { open: show, quit, redraw }
  const reviewHooks = { back, redraw }

  if (named === null) {
    reviews = openList()
  } else if (host.isBundle(named)) {
    show(named)
  } else {
    problem = `${named} is not a review: it has no review.json. Pass a bundle's folder, or run with no argument for your reviews.`
  }

  const options: AppOptions = {
    theme,
    mouse: true,
    view: (frame: Frame) => {
      if (open) {
        viewReview(frame, open, reviewHooks)
      } else if (reviews) {
        viewList(frame, reviews)
      } else {
        text(frame, 1, 0, problem, tones(frame.styles).red)
        text(frame, 1, 2, "q leaves", tones(frame.styles).faint)
      }
    },
    keys: (key: Key, frame: Frame) => {
      if (open) {
        return keysReview(key, frame, open, reviewHooks)
      }
      if (reviews) {
        return keysList(key, reviews, listHooks)
      }
      if (key.name === "escape" || (key.name === "char" && key.text === "q") || (key.ctrl && key.base === "c")) {
        quit()
        return true
      }
      return false
    },
  }

  /** Called a few times a second: picks up a guide that is still being written, and keeps a spinner turning. */
  const tick = () => {
    ticks++
    if (open) {
      const changed = ticks % 6 === 0 && !open.sheet && refresh(open)
      if (changed || open.busy || open.data.review.working.trim()) {
        redraw()
      }
    } else if (reviews) {
      if (ticks % 40 === 0 && !reviews.busy) {
        refreshList(reviews)
        redraw()
      }
    }
  }

  return {
    options,
    tick,
    attach: (next: Runner) => {
      runner = next
    },
    state: () => ({ open, reviews, problem }),
  }
}

export { createApp }
