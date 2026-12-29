// ebb for pi: the card above the editor, graded with shortcuts, and the /ebb command.
// The session itself is `core/ebb.ts`, shared with the Claude Code mod.

import { homedir } from 'node:os'

import type { ExtensionAPI, ExtensionContext, Theme } from '@earendil-works/pi-coding-agent'
import {
  type KeyId,
  MouseRegion,
  matchesKey,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
} from '@earendil-works/pi-tui'

import {
  type BandView,
  candidateLine,
  createSession,
  dataDir,
  type Host,
  type NewDeck,
  tickedCount,
  toggleCandidate,
  type View,
} from '../core/ebb'
import type { Deck } from '../core/model'
import { fileHost } from './host'

const WIDGET = 'ebb'

type Keys = Record<'forgot' | 'got' | 'skip' | 'toggle', KeyId>

// Modified keys, so the editor keeps every key it types; the same letters as the band of Claude Code.
// `super` is cmd: Ghostty passes cmd chords it does not bind through the kitty keyboard protocol, and
// binds cmd with a digit, e, w and most other letters itself. pi binds ctrl with nearly every letter,
// and Option types a character on a Mac. Other terminals click the band or set `keys` in pi.json.
const DEFAULT_KEYS: Keys = { forgot: 'super+y', got: 'super+u', skip: 'super+i', toggle: 'ctrl+0' }

/** How a key reads in the band: `cmd+y` on a Mac, as the person presses it. */
const keyLabel = (key: KeyId) => (process.platform === 'darwin' ? key.replace('super+', 'cmd+') : key)

type Action = 'forgot' | 'got' | 'skip' | 'next'

/** A button of the band, pressed by its key or a click. */
type Button = { text: string; action: Action }

/** The text of the card and, on the last row under it, the buttons: the length of the text does not move them. */
type Band = { text: string; buttons: Button[] }

const files = fileHost(homedir(), dataDir(homedir(), process.env.XDG_DATA_HOME))
// The person's settings of the extension, beside the data: whether they hid the band, and their own keys.
const SETTINGS = `${files.dir}/pi.json`

type Settings = { hidden?: boolean; keys?: Partial<Keys> }

/** The settings file, or none when it is missing or not JSON. */
const readSettings = async (): Promise<Settings> => {
  try {
    return JSON.parse(await files.read(SETTINGS)) as Settings
  } catch {
    return {}
  }
}

const textOf = (content: { type: string; text?: string }[]) =>
  content
    .filter(c => c.type === 'text')
    .map(c => c.text)
    .join('')

/** What the band shows; nothing while it is paused or without a card. */
const bandOf = (v: BandView, theme: Theme, keys: Keys): Band | undefined => {
  if (v.kind === 'error') return { text: theme.fg('error', `ebb: cannot read the data: ${v.error}`), buttons: [] }
  if (v.kind === 'no-deck')
    return { text: theme.fg('dim', 'ebb: /ebb add <topic> or /ebb install <file or URL> to get cards'), buttons: [] }
  if (v.kind === 'none') return undefined

  const f = v.face
  const button = (key: KeyId, label: string, action: Action): Button => ({
    text: `${theme.fg('accent', keyLabel(key))} ${label}`,
    action,
  })
  if (v.isRevealed) {
    const hint = f.hint ? theme.fg('dim', ` (${f.hint})`) : ''
    return {
      text: `${theme.bold(f.ask)} — ${f.answer}${hint}`,
      buttons: [button(keys.forgot, 'Next', 'next')],
    }
  }

  return {
    text: theme.bold(f.ask),
    buttons: [
      button(keys.forgot, 'Forgot', 'forgot'),
      button(keys.got, 'Got it', 'got'),
      button(keys.skip, 'Skip', 'skip'),
    ],
  }
}

const BUTTON_GAP = '  '
// Hangs the buttons under the text, as Claude Code hangs a tip under its spinner.
const BUTTON_LEAD = `⎿${BUTTON_GAP}`

/**
 * The band as the text and the row of buttons, indented as pi indents a widget. pi passes a click only in
 * its fullscreen mode, so every button also has a key.
 */
const bandWidget =
  ({ text, buttons }: Band, press: (action: Action) => void) =>
  (_tui: unknown, theme: Theme) => {
    let column = 1 + visibleWidth(BUTTON_LEAD)
    const spans = buttons.map(({ text: label, action }) => {
      const from = column
      const to = from + visibleWidth(label)
      column = to + visibleWidth(BUTTON_GAP)
      return { from, to, action }
    })
    const buttonRow = buttons.length ? [theme.fg('dim', BUTTON_LEAD) + buttons.map(b => b.text).join(BUTTON_GAP)] : []

    const lines = {
      render: (width: number) => {
        const textRows = wrapTextWithAnsi(text, Math.max(1, width - 1))
        return [...textRows, ...buttonRow].map(row => truncateToWidth(` ${row}`, width))
      },
      invalidate: () => undefined,
    }

    return new MouseRegion(lines, event => {
      const hit = event.y === event.height - 1 && spans.find(s => event.x >= s.from && event.x < s.to)
      if (event.type !== 'click' || event.button !== 'left' || !hit) return undefined
      press(hit.action)
      return { handled: true }
    })
  }

export default async function ebb(pi: ExtensionAPI) {
  // Shortcuts are registered while pi loads the extension, so the keys are read here, once.
  const keys: Keys = { ...DEFAULT_KEYS, ...(await readSettings()).keys }
  const session = createSession()
  let ctx: ExtensionContext | undefined
  let isHidden = false

  const draw = async () => {
    if (!ctx?.hasUI) return
    const ui = ctx.ui
    const band = isHidden ? undefined : bandOf(await session.bandView(host), ui.theme, keys)
    ui.setWidget(WIDGET, band && bandWidget(band, action => void press(action)))
  }

  const host: Host = {
    ...files,
    complete: async ({ system, prompt, maxTokens, timeoutMs }) => {
      const model = ctx?.model
      if (!ctx || !model) return { error: 'no model is selected' }
      const reply = await ctx.modelRegistry.complete(
        model,
        {
          systemPrompt: system,
          messages: [{ role: 'user', content: [{ type: 'text', text: prompt }], timestamp: Date.now() }],
        },
        { maxTokens, signal: AbortSignal.timeout(timeoutMs) },
      )
      if (reply.stopReason === 'error' || reply.stopReason === 'aborted')
        return { error: reply.errorMessage ?? reply.stopReason }

      return { text: textOf(reply.content) }
    },
    showBand: draw,
  }

  const notify = (text: string, level: 'info' | 'error' = 'info') => ctx?.ui.notify(text, level)

  /** Runs a shortcut; a failure says what went wrong. */
  const act = (work: () => Promise<unknown>) => async (shortcutCtx: ExtensionContext) => {
    ctx = shortcutCtx
    try {
      await work()
    } catch (error) {
      notify(`ebb: ${String(error)}`, 'error')
    }
  }

  /** What a button of the band does, from its key or a click; only on a card the band shows. */
  const run = async (action: Action) => {
    const v = await session.bandView(host)
    if (isHidden || v.kind !== 'card') return
    if (v.isRevealed) {
      if (action === 'forgot' || action === 'next') await session.next(host)
      return
    }
    if (action === 'forgot') await session.gradeCard(host, 1)
    if (action === 'got') await session.gradeCard(host, 3)
    if (action === 'skip') await session.skip(host)
  }

  const press = async (action: Action) => {
    try {
      await run(action)
    } catch (error) {
      notify(`ebb: ${String(error)}`, 'error')
    }
  }

  const showNextCard = async () => {
    const error = await session.showNextCard(host)
    if (error) notify(`ebb: ${error}`, 'error')
  }

  /** `/ebb add`: the deck, its languages, then the list of new notes to tick. */
  const add = async (command: ExtensionContext, args: string): Promise<string> => {
    if (command.mode !== 'tui') return '/ebb add needs the interactive mode'
    const plan = await session.planAdd(host, args)
    if ('text' in plan) return plan.text

    let view = plan.view
    let deck: Deck | NewDeck | undefined = plan.deck
    if (!deck) {
      command.ui.setStatus(WIDGET, 'ebb: reading the request…')
      const newDeck = await session
        .askDeck(host, args, plan.named)
        .finally(() => command.ui.setStatus(WIDGET, undefined))
      if (newDeck.learn && !newDeck.native) {
        const native = (
          await command.ui.input(`Translate ${newDeck.learn} into which language?`, 'for example: English')
        )?.trim()
        if (!native) return 'Nothing added.'
        newDeck.native = native
      }
      view = { ...view, deck: newDeck.id, newDeck }
      deck = newDeck
    }
    const drafted = deck

    const chosen = await command.ui.custom<View | undefined>((tui, theme, _keys, done) => {
      let current = view
      const redraw = async (change: Partial<View>) => {
        current = { ...current, ...change }
        tui.requestRender()
      }
      void session
        .draftNotes(host, drafted, current.topic, status => redraw({ status }))
        .then(redraw, (error: unknown) => redraw({ status: `Error: ${String(error)}` }))

      return {
        render: (width: number) => {
          const rows = current.candidates.map((c, i) => `${theme.fg('accent', String(i + 1))} ${candidateLine(c)}`)
          const actions = current.candidates.length
            ? `${theme.fg('accent', 'a')} add ticked (${tickedCount(current)})  ${theme.fg('accent', 'x')} cancel`
            : `${theme.fg('accent', 'x')} cancel`
          const lines = [
            theme.bold(`New notes: ${current.topic}`),
            ...(current.status ? [theme.fg('dim', current.status)] : []),
            ...rows,
            actions,
          ]
          return lines.map(line => truncateToWidth(line, width))
        },
        handleInput: (data: string) => {
          const digit = Number(data)
          if (Number.isInteger(digit) && digit >= 1 && digit <= current.candidates.length) {
            current = toggleCandidate(current, digit - 1)
            tui.requestRender()
            return
          }
          if (data === 'a' && current.candidates.length) done(current)
          if (data === 'x' || matchesKey(data, 'escape')) done(undefined)
        },
        invalidate: () => undefined,
      }
    })
    if (!chosen) return 'Nothing added.'

    return `ebb: notes added: ${await session.commitAdd(host, chosen)}`
  }

  pi.on('session_start', async (_event, startCtx) => {
    ctx = startCtx
    isHidden = (await readSettings()).hidden === true
    await showNextCard()
  })

  pi.on('input', (event, inputCtx) => {
    ctx = inputCtx
    if (event.source === 'interactive') session.notePrompt(event.text)
  })

  // A card may have come due while the agent worked; an open answer stays as it is.
  pi.on('agent_end', async (_event, endCtx) => {
    ctx = endCtx
    await session.endTurn(host)
  })

  pi.registerCommand('ebb', {
    description: 'Spaced repetition above the editor: add, install, decks, use, pause, stats',
    handler: async (args, command) => {
      ctx = command
      const text = await session
        .runCommand(host, args, tail => add(command, tail))
        .catch((error: unknown) => `ebb: ${String(error)}`)
      notify(text)
    },
  })

  pi.registerShortcut(keys.forgot, {
    description: 'ebb: Forgot, or Next after the answer',
    handler: act(() => run('forgot')),
  })
  pi.registerShortcut(keys.got, {
    description: 'ebb: Got it',
    handler: act(() => run('got')),
  })
  pi.registerShortcut(keys.skip, {
    description: 'ebb: skip the card',
    handler: act(() => run('skip')),
  })
  pi.registerShortcut(keys.toggle, {
    description: 'ebb: hide or show the card above the editor',
    handler: act(async () => {
      isHidden = !isHidden
      await files.write(SETTINGS, JSON.stringify({ ...(await readSettings()), hidden: isHidden }))
      await draw()
    }),
  })
}
