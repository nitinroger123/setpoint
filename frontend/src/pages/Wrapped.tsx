/**
 * Setpoint Wrapped — year-end player recap (public).
 *
 * Fetches /api/wrapped/:year/:player_id. Renders a vertical sequence of bold
 * cards Spotify-Wrapped-style, plus hidden 1080x1920 "story" templates for
 * each shareable card — tapping "Share" snapshots the story template to PNG
 * via html-to-image and triggers a download, ready for Instagram Stories.
 *
 * New in this iteration:
 *   - Top 3 teammates and top 3 nemeses (with avatars)
 *   - Context lines + a special "both ally and nemesis" callout
 *   - Five fun stats: favorite team, clutch round, best session,
 *     most-faced opponent, perfect-round count
 *   - Per-card Instagram story download via html-to-image
 */

import { useEffect, useRef, useState } from 'react'
import { Link, useParams } from 'react-router-dom'
import { toPng } from 'html-to-image'
import api from '../lib/api'

// ── Types ─────────────────────────────────────────────────────────────────────

interface WrappedPlayer {
  id: string
  name: string
  last_name: string | null
  avatar_url: string | null
}

interface TeammateLike {
  id: string
  name: string
  avatar_url: string | null
  games: number
  wins: number
  losses: number
  win_pct: number
}

interface FavoriteTeam { team: string; games: number; wins: number; win_pct: number }
interface ClutchRound { round_number: number; games: number; wins: number; win_pct: number }
interface BestSession {
  session_id: string
  date: string
  total_wins: number
  total_diff: number
  place: number
}
interface PerfectRounds { count: number; total_rounds: number }

interface PodiumMedia {
  url: string
  caption: string | null
  media_type: string
  is_featured: boolean
}

interface PodiumSession {
  session_id: string
  date: string
  place: number
  media: PodiumMedia[]
}

interface WrappedData {
  player: WrappedPlayer
  year: number
  sessions_played: number
  gold_medals: number
  podium_finishes: number
  total_wins: number
  total_games: number
  win_rate: number
  win_rate_percentile: number
  peer_count: number
  best_teammates: TeammateLike[]
  top_nemeses: TeammateLike[]
  fun_stats: {
    favorite_team: FavoriteTeam | null
    clutch_round: ClutchRound | null
    best_session: BestSession | null
    most_faced: TeammateLike | null
    perfect_rounds: PerfectRounds
  }
  podium_sessions: PodiumSession[]
}

// ── Theme constants (shared between visible + story templates) ────────────────

type Theme = 'cream' | 'primary' | 'gold' | 'rose' | 'aces' | 'kings' | 'queens'

const THEME_CLASSES: Record<Theme, string> = {
  cream:   'bg-cream text-primary',
  primary: 'bg-primary text-cream-light',
  gold:    'bg-[#D4A24C] text-primary',
  rose:    'bg-[#C96A6A] text-cream-light',
  aces:    'bg-[#E3B23C] text-primary',       // yellow
  kings:   'bg-[#2E6EB5] text-cream-light',   // blue
  queens:  'bg-[#7A3E9D] text-cream-light',   // purple
}

/** Map a team name string (Aces/Kings/Queens) to its theme key. */
function teamTheme(team: string): Theme {
  const t = team.toLowerCase()
  if (t === 'aces')   return 'aces'
  if (t === 'kings')  return 'kings'
  if (t === 'queens') return 'queens'
  return 'cream'
}

// ── Formatting helpers ────────────────────────────────────────────────────────

function ordinalSuffix(n: number): string {
  const j = n % 10, k = n % 100
  if (j === 1 && k !== 11) return `${n}st`
  if (j === 2 && k !== 12) return `${n}nd`
  if (j === 3 && k !== 13) return `${n}rd`
  return `${n}th`
}

const PLACE_EMOJI: Record<number, string> = { 1: '🥇', 2: '🥈', 3: '🥉', 4: '🏅' }

function firstImage(media: PodiumMedia[]): string | null {
  return media.find(m => m.media_type === 'image')?.url ?? null
}

function percentileTagline(p: number): string {
  if (p >= 90) return 'Top of the court.'
  if (p >= 75) return 'A regular closer.'
  if (p >= 50) return 'Above the pack.'
  if (p >= 25) return 'Mid-table grind.'
  return 'Humble season. Rebuild year.'
}

// ── Small UI atoms ────────────────────────────────────────────────────────────

/** Avatar with fallback to a colored circle + initial. */
function Avatar({ url, name, size = 'md' }: { url: string | null; name: string; size?: 'sm' | 'md' | 'lg' }) {
  const dims = { sm: 'w-8 h-8 text-sm', md: 'w-12 h-12 text-base', lg: 'w-20 h-20 text-2xl' }[size]
  if (url) {
    return <img src={url} alt={name} className={`${dims} rounded-full object-cover border-2 border-black/10`} />
  }
  return (
    <div className={`${dims} rounded-full bg-black/10 border-2 border-black/10 flex items-center justify-center font-bold`}>
      {name.charAt(0).toUpperCase()}
    </div>
  )
}

/** Normal full-width Wrapped section. */
function WrappedCard({
  children, theme = 'cream',
}: { children: React.ReactNode; theme?: Theme }) {
  return (
    <section className={`py-16 px-6 ${THEME_CLASSES[theme]}`}>
      <div className="max-w-2xl mx-auto">{children}</div>
    </section>
  )
}

// ── Story export plumbing ─────────────────────────────────────────────────────

/**
 * Hidden 1080x1920 story template placed far off-screen. Used as a snapshot
 * source for Instagram Stories export. Content inside is sized to feel at home
 * on a 9:16 phone canvas — big type, generous padding.
 */
function StoryTemplate({
  innerRef, theme, children,
}: {
  innerRef: React.RefObject<HTMLDivElement | null>
  theme: Theme
  children: React.ReactNode
}) {
  return (
    <div
      ref={innerRef}
      style={{
        position: 'absolute',
        left: '-10000px',
        top: '0',
        width: '1080px',
        height: '1920px',
        padding: '100px 90px',
        display: 'flex',
        flexDirection: 'column',
        justifyContent: 'center',
        fontFamily: 'system-ui, -apple-system, Segoe UI, Roboto, sans-serif',
      }}
      className={THEME_CLASSES[theme]}
    >
      {children}
    </div>
  )
}

/**
 * Download every available story card in sequence as individual PNGs.
 * The user then picks which ones to post in Instagram's story composer
 * (IG lets you multi-select from camera roll).
 */
function DownloadAllButton({
  refs, year, theme = 'light',
}: {
  refs: { ref: React.RefObject<HTMLDivElement | null>; name: string }[]
  year: number
  theme?: 'light' | 'dark'
}) {
  const [busy, setBusy] = useState(false)
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null)
  const [done, setDone] = useState(false)

  async function handleClick() {
    if (busy) return
    const active = refs.filter(r => r.ref.current)
    if (!active.length) return

    setBusy(true)
    setProgress({ done: 0, total: active.length })

    for (let i = 0; i < active.length; i++) {
      const { ref, name } = active[i]
      if (!ref.current) continue
      try {
        const dataUrl = await toPng(ref.current, { pixelRatio: 1, cacheBust: true })
        const link = document.createElement('a')
        link.download = `setpoint-wrapped-${year}-${String(i + 1).padStart(2, '0')}-${name}.png`
        link.href = dataUrl
        link.click()
        // Small delay so the browser handles each download cleanly (and doesn't block the batch)
        await new Promise(resolve => setTimeout(resolve, 250))
        setProgress({ done: i + 1, total: active.length })
      } catch {
        // Skip failures silently; the user can retry
      }
    }

    setBusy(false)
    setProgress(null)
    setDone(true)
    setTimeout(() => setDone(false), 3000)
  }

  const styles = theme === 'light'
    ? 'bg-primary text-cream-light hover:opacity-90'
    : 'bg-cream-light text-primary hover:opacity-90'

  return (
    <button
      onClick={handleClick}
      disabled={busy}
      className={`${styles} font-semibold px-6 py-3 rounded-lg transition-opacity disabled:opacity-60`}
    >
      {busy && progress ? `Saving ${progress.done} of ${progress.total}…`
        : done ? 'Downloaded ✓ Open your Photos to share'
        : '📸 Download all story cards'}
    </button>
  )
}

// ── Story content building blocks ─────────────────────────────────────────────

/** A big centered stat on a story card. */
function StoryHeadline({
  kicker, big, sub, extra,
}: { kicker: string; big: React.ReactNode; sub?: string; extra?: React.ReactNode }) {
  return (
    <div style={{ textAlign: 'left' }}>
      <p style={{ fontSize: '32px', letterSpacing: '0.25em', textTransform: 'uppercase', opacity: 0.6, marginBottom: '40px' }}>
        {kicker}
      </p>
      <div style={{ fontSize: '240px', fontWeight: 900, lineHeight: 0.95, marginBottom: '32px' }}>
        {big}
      </div>
      {sub && (
        <p style={{ fontSize: '56px', fontWeight: 700, lineHeight: 1.1 }}>{sub}</p>
      )}
      {extra && <div style={{ marginTop: '32px', fontSize: '36px', fontWeight: 500, opacity: 0.85 }}>{extra}</div>}
      <p style={{ marginTop: '80px', fontSize: '28px', opacity: 0.5, letterSpacing: '0.2em', textTransform: 'uppercase' }}>
        Setpoint Wrapped · 2026
      </p>
    </div>
  )
}

// ── Page ──────────────────────────────────────────────────────────────────────

export default function Wrapped() {
  const { year, playerId } = useParams<{ year: string; playerId: string }>()
  const [data, setData] = useState<WrappedData | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [copied, setCopied] = useState(false)

  // Story refs — one per shareable card
  const heroStory       = useRef<HTMLDivElement>(null)
  const sessionsStory   = useRef<HTMLDivElement>(null)
  const goldStory       = useRef<HTMLDivElement>(null)
  const podiumStory     = useRef<HTMLDivElement>(null)
  const winRateStory    = useRef<HTMLDivElement>(null)
  const teammatesStory  = useRef<HTMLDivElement>(null)
  const nemesisStory    = useRef<HTMLDivElement>(null)
  const favTeamStory    = useRef<HTMLDivElement>(null)
  const clutchStory     = useRef<HTMLDivElement>(null)
  const bestSessionStory = useRef<HTMLDivElement>(null)
  const mostFacedStory  = useRef<HTMLDivElement>(null)
  const perfectStory    = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!year || !playerId) return
    api.get(`/api/wrapped/${year}/${playerId}`)
      .then(res => setData(res.data))
      .catch(() => setError('Could not load Wrapped.'))
      .finally(() => setLoading(false))
  }, [year, playerId])

  function copyShareLink() {
    navigator.clipboard.writeText(window.location.href).then(() => {
      setCopied(true)
      setTimeout(() => setCopied(false), 2000)
    })
  }

  if (loading) return <div className="p-8 text-center text-gray-400">Loading your Wrapped…</div>
  if (error || !data) return <div className="p-8 text-center text-red-500">{error ?? 'Not found.'}</div>

  const displayName = [data.player.name, data.player.last_name].filter(Boolean).join(' ')
  const hasActivity = data.sessions_played > 0

  // Detect the "same person is both ally and nemesis" scenario for a special callout
  const topTeammate = data.best_teammates[0] ?? null
  const topNemesis  = data.top_nemeses[0] ?? null
  const dualRole = topTeammate && topNemesis && topTeammate.id === topNemesis.id ? topTeammate : null

  const podiumImages = data.podium_sessions
    .map(s => ({ url: firstImage(s.media), place: s.place, date: s.date, session_id: s.session_id }))
    .filter((p): p is { url: string; place: number; date: string; session_id: string } => !!p.url)

  const fs = data.fun_stats
  const favTheme: Theme = fs.favorite_team ? teamTheme(fs.favorite_team.team) : 'cream'

  // Ordered list of every story card that can be exported. Entries whose data is
  // missing just render null refs and get skipped at download time.
  const storyCards = [
    { ref: heroStory,        name: 'hero' },
    { ref: sessionsStory,    name: 'sessions' },
    { ref: goldStory,        name: 'gold-medals' },
    { ref: podiumStory,      name: 'podium' },
    { ref: winRateStory,     name: 'win-rate' },
    { ref: teammatesStory,   name: 'best-teammate' },
    { ref: nemesisStory,     name: 'nemesis' },
    { ref: favTeamStory,     name: 'favorite-team' },
    { ref: clutchStory,      name: 'clutch-round' },
    { ref: bestSessionStory, name: 'best-session' },
    { ref: mostFacedStory,   name: 'most-faced' },
    { ref: perfectStory,     name: 'perfect-rounds' },
  ]

  return (
    <div className="bg-cream">

      {/* ── Hero ── */}
      <WrappedCard theme="primary">
        <p className="text-xs uppercase tracking-[0.3em] text-cream-light/60 mb-4">Setpoint Wrapped</p>
        <h1 className="text-6xl font-extrabold leading-none mb-6">{data.year}</h1>
        <div className="flex items-center gap-4">
          <Avatar url={data.player.avatar_url} name={data.player.name} size="lg" />
          <div>
            <p className="text-xs uppercase tracking-widest text-cream-light/60">This is</p>
            <p className="text-2xl font-bold">{displayName}</p>
          </div>
        </div>
        {hasActivity && (
          <div className="mt-8">
            <DownloadAllButton refs={storyCards} year={data.year} theme="dark" />
            <p className="text-xs text-cream-light/50 mt-3">
              Downloads every card as a PNG. Pick what you want in Instagram Stories.
            </p>
          </div>
        )}
      </WrappedCard>

      {!hasActivity ? (
        <WrappedCard theme="cream">
          <h2 className="text-3xl font-bold mb-2">No revco sessions in {data.year}</h2>
          <p className="text-primary/60">Nothing to recap yet. See you on the court.</p>
        </WrappedCard>
      ) : (
        <>
          {/* ── Sessions played ── */}
          <WrappedCard theme="cream">
            <p className="text-sm uppercase tracking-widest text-primary/50 mb-6">You showed up</p>
            <p className="text-8xl font-extrabold leading-none mb-4">{data.sessions_played}</p>
            <p className="text-2xl font-semibold mb-2">
              {data.sessions_played === 1 ? 'session' : 'Saturday sessions'}
            </p>
            <p className="text-primary/60">{data.total_games} games played · {data.total_wins} wins</p>
          </WrappedCard>

          {/* ── Gold medals ── */}
          <WrappedCard theme="gold">
            <p className="text-sm uppercase tracking-widest text-primary/60 mb-6">Gold medals</p>
            <div className="flex items-baseline gap-4 mb-4">
              <p className="text-8xl font-extrabold leading-none">{data.gold_medals}</p>
              <p className="text-4xl">🥇</p>
            </div>
            <p className="text-xl font-semibold">
              {data.gold_medals === 0 && 'Chasing the top this year.'}
              {data.gold_medals === 1 && 'One for the trophy case.'}
              {data.gold_medals >= 2 && data.gold_medals < 5 && 'Winning habit.'}
              {data.gold_medals >= 5 && 'Standing at the top. Often.'}
            </p>
          </WrappedCard>

          {/* ── Podium finishes + gallery ── */}
          <WrappedCard theme="cream">
            <p className="text-sm uppercase tracking-widest text-primary/50 mb-6">On the podium</p>
            <p className="text-8xl font-extrabold leading-none mb-4">{data.podium_finishes}</p>
            <p className="text-xl font-semibold mb-6">top-4 finishes</p>

            {data.podium_sessions.length > 0 && (
              <div className="space-y-2 mb-6">
                {data.podium_sessions.map(s => (
                  <Link
                    key={s.session_id}
                    to={`/sessions/${s.session_id}`}
                    className="flex items-center gap-3 bg-white/70 hover:bg-white rounded-lg px-4 py-2 transition-colors"
                  >
                    <span className="text-2xl">{PLACE_EMOJI[s.place] ?? '🏅'}</span>
                    <div className="flex-1">
                      <p className="font-semibold">
                        {new Date(s.date + 'T00:00:00').toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}
                      </p>
                      <p className="text-xs text-primary/60">{ordinalSuffix(s.place)} place</p>
                    </div>
                    {s.media.length > 0 && (
                      <span className="text-xs text-primary/50">{s.media.length} 📷</span>
                    )}
                  </Link>
                ))}
              </div>
            )}

            {podiumImages.length > 0 && (
              <div className="grid grid-cols-3 gap-2">
                {podiumImages.slice(0, 6).map(p => (
                  <Link key={p.session_id} to={`/sessions/${p.session_id}`} className="block">
                    <img
                      src={p.url}
                      alt={`Podium ${p.date}`}
                      className="w-full aspect-square object-cover rounded-lg hover:opacity-90 transition-opacity"
                    />
                  </Link>
                ))}
              </div>
            )}
          </WrappedCard>

          {/* ── Win rate + percentile ── */}
          <WrappedCard theme="primary">
            <p className="text-sm uppercase tracking-widest text-cream-light/60 mb-6">Win rate</p>
            <p className="text-8xl font-extrabold leading-none mb-6">{data.win_rate}%</p>
            <div className="h-px bg-cream-light/20 my-6" />
            <p className="text-sm uppercase tracking-widest text-cream-light/60 mb-4">You outranked</p>
            <p className="text-6xl font-extrabold leading-none mb-4">{data.win_rate_percentile}%</p>
            <p className="text-lg text-cream-light/80 mb-2">
              of the {data.peer_count} players who showed up this year.
            </p>
            <p className="text-lg font-semibold">{percentileTagline(data.win_rate_percentile)}</p>
          </WrappedCard>

          {/* ── Best teammates (top 3) ── */}
          {data.best_teammates.length > 0 && (
            <WrappedCard theme="cream">
              <p className="text-sm uppercase tracking-widest text-primary/50 mb-6">Best teammates</p>

              {/* #1 — big featured */}
              <Link
                to={`/players/${data.best_teammates[0].id}`}
                className="flex items-center gap-4 hover:opacity-80 transition-opacity mb-4"
              >
                <Avatar url={data.best_teammates[0].avatar_url} name={data.best_teammates[0].name} size="lg" />
                <div>
                  <p className="text-4xl font-extrabold underline underline-offset-4 decoration-primary/30">
                    {data.best_teammates[0].name}
                  </p>
                  <p className="text-xl font-semibold mt-1">{data.best_teammates[0].win_pct}% win rate together</p>
                </div>
              </Link>
              <p className="text-primary/70 mb-6">
                {data.best_teammates[0].wins}W–{data.best_teammates[0].losses}L in {data.best_teammates[0].games} games
                on the same team. Carry energy.
              </p>

              {/* #2 and #3 */}
              {data.best_teammates.length > 1 && (
                <div className="space-y-2 border-t border-primary/10 pt-4">
                  <p className="text-xs uppercase tracking-widest text-primary/50 mb-2">Also clicked with</p>
                  {data.best_teammates.slice(1).map((t, idx) => (
                    <Link
                      key={t.id}
                      to={`/players/${t.id}`}
                      className="flex items-center gap-3 bg-white/70 hover:bg-white rounded-lg px-3 py-2 transition-colors"
                    >
                      <span className="text-sm font-bold text-primary/40 w-5">{idx + 2}</span>
                      <Avatar url={t.avatar_url} name={t.name} size="sm" />
                      <p className="flex-1 font-semibold">{t.name}</p>
                      <p className="text-sm font-bold text-green-700">{t.win_pct}%</p>
                      <p className="text-xs text-primary/50 w-16 text-right">{t.wins}W / {t.games}G</p>
                    </Link>
                  ))}
                </div>
              )}
            </WrappedCard>
          )}

          {/* ── Top nemeses (top 3) ── */}
          {data.top_nemeses.length > 0 && (
            <WrappedCard theme="rose">
              <p className="text-sm uppercase tracking-widest text-cream-light/70 mb-6">Your nemesis</p>

              <Link
                to={`/players/${data.top_nemeses[0].id}`}
                className="flex items-center gap-4 hover:opacity-80 transition-opacity mb-4"
              >
                <Avatar url={data.top_nemeses[0].avatar_url} name={data.top_nemeses[0].name} size="lg" />
                <div>
                  <p className="text-4xl font-extrabold underline underline-offset-4 decoration-cream-light/40">
                    {data.top_nemeses[0].name}
                  </p>
                  <p className="text-xl font-semibold mt-1">Only {data.top_nemeses[0].win_pct}% against</p>
                </div>
              </Link>
              <p className="text-cream-light/80 mb-6">
                They've beaten you {data.top_nemeses[0].losses} times. You've only taken {data.top_nemeses[0].wins}
                {' '}off them. Study the tape.
              </p>

              {data.top_nemeses.length > 1 && (
                <div className="space-y-2 border-t border-cream-light/20 pt-4">
                  <p className="text-xs uppercase tracking-widest text-cream-light/70 mb-2">Also tough</p>
                  {data.top_nemeses.slice(1).map((n, idx) => (
                    <Link
                      key={n.id}
                      to={`/players/${n.id}`}
                      className="flex items-center gap-3 bg-black/10 hover:bg-black/20 rounded-lg px-3 py-2 transition-colors"
                    >
                      <span className="text-sm font-bold text-cream-light/60 w-5">{idx + 2}</span>
                      <Avatar url={n.avatar_url} name={n.name} size="sm" />
                      <p className="flex-1 font-semibold">{n.name}</p>
                      <p className="text-sm font-bold">{n.win_pct}%</p>
                      <p className="text-xs opacity-70 w-16 text-right">{n.losses}L / {n.games}G</p>
                    </Link>
                  ))}
                </div>
              )}
            </WrappedCard>
          )}

          {/* ── Dual role callout: same person is both top teammate AND top nemesis ── */}
          {dualRole && (
            <WrappedCard theme="gold">
              <p className="text-sm uppercase tracking-widest text-primary/60 mb-6">The plot twist</p>
              <p className="text-3xl font-extrabold leading-tight mb-4">
                {dualRole.name} is your biggest ally <em>and</em> your biggest headache.
              </p>
              <div className="grid grid-cols-2 gap-4 mt-4">
                <div>
                  <p className="text-xs uppercase tracking-widest text-primary/60 mb-1">Together</p>
                  <p className="text-3xl font-extrabold">{topTeammate!.wins}–{topTeammate!.losses}</p>
                  <p className="text-sm text-primary/60">{topTeammate!.win_pct}%</p>
                </div>
                <div>
                  <p className="text-xs uppercase tracking-widest text-primary/60 mb-1">Head-to-head</p>
                  <p className="text-3xl font-extrabold">{topNemesis!.wins}–{topNemesis!.losses}</p>
                  <p className="text-sm text-primary/60">{topNemesis!.win_pct}%</p>
                </div>
              </div>
            </WrappedCard>
          )}

          {/* ── Fun stat: favorite team ── */}
          {fs.favorite_team && (
            <WrappedCard theme={favTheme}>
              <p className="text-sm uppercase tracking-widest opacity-70 mb-6">Your favorite team</p>
              <p className="text-7xl font-extrabold leading-none mb-6">{fs.favorite_team.team}</p>
              <p className="text-2xl font-semibold mb-2">{fs.favorite_team.win_pct}% win rate on this team</p>
              <p className="opacity-80">
                {fs.favorite_team.wins} wins in {fs.favorite_team.games} games wearing {fs.favorite_team.team}.
              </p>
            </WrappedCard>
          )}

          {/* ── Fun stat: clutch round ── */}
          {fs.clutch_round && (
            <WrappedCard theme="primary">
              <p className="text-sm uppercase tracking-widest text-cream-light/60 mb-6">Your clutch round</p>
              <p className="text-8xl font-extrabold leading-none mb-4">R{fs.clutch_round.round_number}</p>
              <p className="text-2xl font-semibold mb-2">{fs.clutch_round.win_pct}% win rate</p>
              <p className="text-cream-light/70">
                Round {fs.clutch_round.round_number} is where your best self shows up —
                {' '}{fs.clutch_round.wins}W in {fs.clutch_round.games} games.
              </p>
            </WrappedCard>
          )}

          {/* ── Fun stat: best session ── */}
          {fs.best_session && (
            <WrappedCard theme="cream">
              <p className="text-sm uppercase tracking-widest text-primary/50 mb-6">Best session</p>
              <Link
                to={`/sessions/${fs.best_session.session_id}`}
                className="inline-block hover:opacity-80 transition-opacity"
              >
                <p className="text-4xl font-extrabold mb-3 underline underline-offset-4 decoration-primary/30">
                  {new Date(fs.best_session.date + 'T00:00:00').toLocaleDateString('en-US', {
                    weekday: 'long', month: 'long', day: 'numeric',
                  })}
                </p>
              </Link>
              <div className="grid grid-cols-3 gap-4 mt-4">
                <div>
                  <p className="text-4xl font-extrabold">{fs.best_session.total_wins}</p>
                  <p className="text-xs uppercase tracking-widest text-primary/60">wins</p>
                </div>
                <div>
                  <p className="text-4xl font-extrabold">
                    {fs.best_session.total_diff >= 0 ? '+' : ''}{fs.best_session.total_diff}
                  </p>
                  <p className="text-xs uppercase tracking-widest text-primary/60">point diff</p>
                </div>
                <div>
                  <p className="text-4xl font-extrabold">{PLACE_EMOJI[fs.best_session.place] ?? fs.best_session.place}</p>
                  <p className="text-xs uppercase tracking-widest text-primary/60">{ordinalSuffix(fs.best_session.place)}</p>
                </div>
              </div>
            </WrappedCard>
          )}

          {/* ── Fun stat: most faced ── */}
          {fs.most_faced && (
            <WrappedCard theme="rose">
              <p className="text-sm uppercase tracking-widest text-cream-light/70 mb-6">Most-faced opponent</p>
              <Link
                to={`/players/${fs.most_faced.id}`}
                className="flex items-center gap-4 hover:opacity-80 transition-opacity mb-4"
              >
                <Avatar url={fs.most_faced.avatar_url} name={fs.most_faced.name} size="lg" />
                <div>
                  <p className="text-4xl font-extrabold underline underline-offset-4 decoration-cream-light/40">
                    {fs.most_faced.name}
                  </p>
                  <p className="text-xl font-semibold mt-1">{fs.most_faced.games} head-to-head games</p>
                </div>
              </Link>
              <p className="text-cream-light/80">
                Your most frequent rival across the net. Record: {fs.most_faced.wins}W–{fs.most_faced.losses}L
                ({fs.most_faced.win_pct}%).
              </p>
            </WrappedCard>
          )}

          {/* ── Fun stat: perfect rounds ── */}
          {fs.perfect_rounds.total_rounds > 0 && (
            <WrappedCard theme="gold">
              <p className="text-sm uppercase tracking-widest text-primary/60 mb-6">Perfect rounds</p>
              <p className="text-8xl font-extrabold leading-none mb-4">{fs.perfect_rounds.count}</p>
              <p className="text-xl font-semibold mb-2">2-0 round sweeps</p>
              <p className="text-primary/70">
                Out of {fs.perfect_rounds.total_rounds} rounds, you went flawless in {fs.perfect_rounds.count}.
                {' '}
                {fs.perfect_rounds.count === 0 && 'Elusive. Next year.'}
                {fs.perfect_rounds.count > 0 && fs.perfect_rounds.count < 5 && 'The rare sweep.'}
                {fs.perfect_rounds.count >= 5 && fs.perfect_rounds.count < 15 && 'A knack for closing rounds.'}
                {fs.perfect_rounds.count >= 15 && 'Serial finisher.'}
              </p>
            </WrappedCard>
          )}

          {/* ── Share footer ── */}
          <WrappedCard theme="primary">
            <p className="text-sm uppercase tracking-widest text-cream-light/60 mb-4">That's your {data.year}</p>
            <h2 className="text-4xl font-extrabold mb-8">See you on the court.</h2>
            <div className="flex flex-wrap gap-3 items-start">
              <DownloadAllButton refs={storyCards} year={data.year} theme="dark" />
              <button
                onClick={copyShareLink}
                className="bg-transparent border-2 border-cream-light/40 text-cream-light font-semibold px-6 py-3 rounded-lg hover:bg-cream-light/10 transition-colors"
              >
                {copied ? 'Link copied ✓' : 'Copy link'}
              </button>
              <Link
                to={`/players/${data.player.id}`}
                className="bg-transparent border-2 border-cream-light/40 text-cream-light font-semibold px-6 py-3 rounded-lg hover:bg-cream-light/10 transition-colors"
              >
                Full profile
              </Link>
            </div>
          </WrappedCard>
        </>
      )}

      {/* ─── Hidden story templates (1080x1920, used as snapshot sources) ─── */}

      <StoryTemplate innerRef={heroStory} theme="primary">
        <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: '48px' }}>
          <p style={{ fontSize: '36px', letterSpacing: '0.3em', textTransform: 'uppercase', opacity: 0.6 }}>
            Setpoint Wrapped
          </p>
          <p style={{ fontSize: '360px', fontWeight: 900, lineHeight: 0.9 }}>{data.year}</p>
          <div style={{ display: 'flex', alignItems: 'center', gap: '32px', marginTop: '32px' }}>
            {data.player.avatar_url ? (
              <img
                src={data.player.avatar_url}
                alt=""
                crossOrigin="anonymous"
                style={{ width: '140px', height: '140px', borderRadius: '50%', objectFit: 'cover' }}
              />
            ) : null}
            <div>
              <p style={{ fontSize: '32px', opacity: 0.6, textTransform: 'uppercase', letterSpacing: '0.2em' }}>This is</p>
              <p style={{ fontSize: '72px', fontWeight: 800, marginTop: '8px' }}>{displayName}</p>
            </div>
          </div>
        </div>
      </StoryTemplate>

      {hasActivity && (
        <>
          <StoryTemplate innerRef={sessionsStory} theme="cream">
            <StoryHeadline
              kicker="You showed up for"
              big={data.sessions_played}
              sub="Saturday sessions"
              extra={<>{data.total_games} games · {data.total_wins} wins</>}
            />
          </StoryTemplate>

          <StoryTemplate innerRef={goldStory} theme="gold">
            <StoryHeadline
              kicker="Gold medals"
              big={<>{data.gold_medals} 🥇</>}
              sub={
                data.gold_medals === 0 ? 'Chasing the top.' :
                data.gold_medals === 1 ? 'One for the case.' :
                data.gold_medals < 5 ? 'Winning habit.' :
                'Standing at the top. Often.'
              }
            />
          </StoryTemplate>

          <StoryTemplate innerRef={podiumStory} theme="cream">
            <StoryHeadline
              kicker="On the podium"
              big={data.podium_finishes}
              sub="top-4 finishes"
            />
          </StoryTemplate>

          <StoryTemplate innerRef={winRateStory} theme="primary">
            <StoryHeadline
              kicker="Win rate"
              big={<>{data.win_rate}%</>}
              sub={`Beat ${data.win_rate_percentile}% of players this year`}
              extra={percentileTagline(data.win_rate_percentile)}
            />
          </StoryTemplate>

          {data.best_teammates.length > 0 && (
            <StoryTemplate innerRef={teammatesStory} theme="cream">
              <div>
                <p style={{ fontSize: '32px', letterSpacing: '0.25em', textTransform: 'uppercase', opacity: 0.6, marginBottom: '40px' }}>
                  Best teammate
                </p>
                <div style={{ display: 'flex', alignItems: 'center', gap: '36px', marginBottom: '48px' }}>
                  {data.best_teammates[0].avatar_url ? (
                    <img
                      src={data.best_teammates[0].avatar_url}
                      alt=""
                      crossOrigin="anonymous"
                      style={{ width: '160px', height: '160px', borderRadius: '50%', objectFit: 'cover' }}
                    />
                  ) : null}
                  <p style={{ fontSize: '96px', fontWeight: 900, lineHeight: 1 }}>{data.best_teammates[0].name}</p>
                </div>
                <p style={{ fontSize: '140px', fontWeight: 900, lineHeight: 1, marginBottom: '16px' }}>
                  {data.best_teammates[0].win_pct}%
                </p>
                <p style={{ fontSize: '40px', fontWeight: 600, opacity: 0.8 }}>
                  {data.best_teammates[0].wins}W–{data.best_teammates[0].losses}L together ({data.best_teammates[0].games} games)
                </p>
                <p style={{ marginTop: '80px', fontSize: '28px', opacity: 0.5, letterSpacing: '0.2em', textTransform: 'uppercase' }}>
                  Setpoint Wrapped · {data.year}
                </p>
              </div>
            </StoryTemplate>
          )}

          {data.top_nemeses.length > 0 && (
            <StoryTemplate innerRef={nemesisStory} theme="rose">
              <div>
                <p style={{ fontSize: '32px', letterSpacing: '0.25em', textTransform: 'uppercase', opacity: 0.6, marginBottom: '40px' }}>
                  Your nemesis
                </p>
                <div style={{ display: 'flex', alignItems: 'center', gap: '36px', marginBottom: '48px' }}>
                  {data.top_nemeses[0].avatar_url ? (
                    <img
                      src={data.top_nemeses[0].avatar_url}
                      alt=""
                      crossOrigin="anonymous"
                      style={{ width: '160px', height: '160px', borderRadius: '50%', objectFit: 'cover' }}
                    />
                  ) : null}
                  <p style={{ fontSize: '96px', fontWeight: 900, lineHeight: 1 }}>{data.top_nemeses[0].name}</p>
                </div>
                <p style={{ fontSize: '140px', fontWeight: 900, lineHeight: 1, marginBottom: '16px' }}>
                  {data.top_nemeses[0].win_pct}%
                </p>
                <p style={{ fontSize: '40px', fontWeight: 600, opacity: 0.85 }}>
                  Only {data.top_nemeses[0].wins}W against them in {data.top_nemeses[0].games} games
                </p>
                <p style={{ marginTop: '80px', fontSize: '28px', opacity: 0.6, letterSpacing: '0.2em', textTransform: 'uppercase' }}>
                  Setpoint Wrapped · {data.year}
                </p>
              </div>
            </StoryTemplate>
          )}

          {fs.favorite_team && (
            <StoryTemplate innerRef={favTeamStory} theme={favTheme}>
              <StoryHeadline
                kicker="Your favorite team"
                big={fs.favorite_team.team}
                sub={`${fs.favorite_team.win_pct}% win rate`}
                extra={<>{fs.favorite_team.wins} wins in {fs.favorite_team.games} games</>}
              />
            </StoryTemplate>
          )}

          {fs.clutch_round && (
            <StoryTemplate innerRef={clutchStory} theme="primary">
              <StoryHeadline
                kicker="Your clutch round"
                big={<>Round {fs.clutch_round.round_number}</>}
                sub={`${fs.clutch_round.win_pct}% win rate`}
                extra={<>{fs.clutch_round.wins}W in {fs.clutch_round.games} games</>}
              />
            </StoryTemplate>
          )}

          {fs.best_session && (
            <StoryTemplate innerRef={bestSessionStory} theme="cream">
              <StoryHeadline
                kicker="Best session"
                big={
                  <span style={{ fontSize: '140px' }}>
                    {new Date(fs.best_session.date + 'T00:00:00').toLocaleDateString('en-US', {
                      month: 'long', day: 'numeric',
                    })}
                  </span>
                }
                sub={`${fs.best_session.total_wins} wins · ${fs.best_session.total_diff >= 0 ? '+' : ''}${fs.best_session.total_diff} point diff`}
                extra={<>{PLACE_EMOJI[fs.best_session.place] ?? ''} {ordinalSuffix(fs.best_session.place)} place</>}
              />
            </StoryTemplate>
          )}

          {fs.most_faced && (
            <StoryTemplate innerRef={mostFacedStory} theme="rose">
              <div>
                <p style={{ fontSize: '32px', letterSpacing: '0.25em', textTransform: 'uppercase', opacity: 0.6, marginBottom: '40px' }}>
                  Most-faced opponent
                </p>
                <div style={{ display: 'flex', alignItems: 'center', gap: '36px', marginBottom: '48px' }}>
                  {fs.most_faced.avatar_url ? (
                    <img
                      src={fs.most_faced.avatar_url}
                      alt=""
                      crossOrigin="anonymous"
                      style={{ width: '160px', height: '160px', borderRadius: '50%', objectFit: 'cover' }}
                    />
                  ) : null}
                  <p style={{ fontSize: '96px', fontWeight: 900, lineHeight: 1 }}>{fs.most_faced.name}</p>
                </div>
                <p style={{ fontSize: '200px', fontWeight: 900, lineHeight: 1, marginBottom: '16px' }}>
                  {fs.most_faced.games}
                </p>
                <p style={{ fontSize: '40px', fontWeight: 600, opacity: 0.85 }}>head-to-head games</p>
                <p style={{ marginTop: '80px', fontSize: '28px', opacity: 0.6, letterSpacing: '0.2em', textTransform: 'uppercase' }}>
                  Setpoint Wrapped · {data.year}
                </p>
              </div>
            </StoryTemplate>
          )}

          {fs.perfect_rounds.total_rounds > 0 && (
            <StoryTemplate innerRef={perfectStory} theme="gold">
              <StoryHeadline
                kicker="Perfect rounds"
                big={fs.perfect_rounds.count}
                sub="2-0 round sweeps"
                extra={<>Out of {fs.perfect_rounds.total_rounds} rounds played</>}
              />
            </StoryTemplate>
          )}
        </>
      )}

    </div>
  )
}
