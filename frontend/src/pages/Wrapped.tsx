/**
 * Setpoint Wrapped — year-end player recap, Spotify-Wrapped-inspired.
 *
 * Fetches /api/wrapped/:year/:player_id and renders a vertical sequence of bold
 * cards: hero, sessions played, gold medals, podium (with media gallery),
 * win rate + percentile, best teammate, top nemesis, and a share footer.
 *
 * The page is public — anyone with the URL can view it.
 */

import { useEffect, useState } from 'react'
import { Link, useParams } from 'react-router-dom'
import api from '../lib/api'

interface WrappedPlayer {
  id: string
  name: string
  last_name: string | null
  avatar_url: string | null
}

interface TeammateLike {
  id: string
  name: string
  games: number
  wins: number
  losses?: number
  win_pct: number
}

interface PodiumSessionMedia {
  url: string
  caption: string | null
  media_type: string       // 'image' | 'youtube' | 'link'
  is_featured: boolean
}

interface PodiumSession {
  session_id: string
  date: string
  place: number
  media: PodiumSessionMedia[]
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
  best_teammate: TeammateLike | null
  top_nemesis: TeammateLike | null
  podium_sessions: PodiumSession[]
}

// ── Shared card wrapper ──────────────────────────────────────────────────────

/**
 * Full-width Wrapped card. Alternates themes through the page via the `theme` prop.
 */
function WrappedCard({
  children,
  theme = 'cream',
}: {
  children: React.ReactNode
  theme?: 'cream' | 'primary' | 'gold' | 'rose'
}) {
  const themeClasses = {
    cream:   'bg-cream text-primary',
    primary: 'bg-primary text-cream-light',
    gold:    'bg-[#D4A24C] text-primary',
    rose:    'bg-[#C96A6A] text-cream-light',
  }
  return (
    <section className={`py-16 px-6 ${themeClasses[theme]}`}>
      <div className="max-w-2xl mx-auto">{children}</div>
    </section>
  )
}

// ── Helper formatters ────────────────────────────────────────────────────────

function ordinalSuffix(n: number): string {
  const j = n % 10, k = n % 100
  if (j === 1 && k !== 11) return `${n}st`
  if (j === 2 && k !== 12) return `${n}nd`
  if (j === 3 && k !== 13) return `${n}rd`
  return `${n}th`
}

const PLACE_EMOJI: Record<number, string> = { 1: '🥇', 2: '🥈', 3: '🥉', 4: '🏅' }

/**
 * Pulls the first image URL from a podium session's media list.
 * Returns null if the session only has non-image media (videos, links).
 */
function firstImage(media: PodiumSessionMedia[]): string | null {
  const img = media.find(m => m.media_type === 'image')
  return img?.url ?? null
}

// ── Page ─────────────────────────────────────────────────────────────────────

export default function Wrapped() {
  const { year, playerId } = useParams<{ year: string; playerId: string }>()
  const [data, setData] = useState<WrappedData | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [copied, setCopied] = useState(false)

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

  if (loading) {
    return <div className="p-8 text-center text-gray-400">Loading your Wrapped…</div>
  }
  if (error || !data) {
    return <div className="p-8 text-center text-red-500">{error ?? 'Not found.'}</div>
  }

  const displayName = [data.player.name, data.player.last_name].filter(Boolean).join(' ')
  const hasRevcoActivity = data.sessions_played > 0

  // Images pulled from podium sessions — the gallery sprinkles these behind text
  const podiumImages = data.podium_sessions
    .map(s => ({ url: firstImage(s.media), place: s.place, date: s.date, session_id: s.session_id }))
    .filter((p): p is { url: string; place: number; date: string; session_id: string } => !!p.url)

  // Percentile tagline: human-readable nudge based on percentile bucket
  function percentileTagline(p: number): string {
    if (p >= 90) return 'Top of the court.'
    if (p >= 75) return 'A regular closer.'
    if (p >= 50) return 'Above the pack.'
    if (p >= 25) return 'Mid-table grind.'
    return 'Humble season. Rebuild year.'
  }

  return (
    <div className="bg-cream">

      {/* ── Hero ── */}
      <WrappedCard theme="primary">
        <p className="text-xs uppercase tracking-[0.3em] text-cream-light/60 mb-4">Setpoint Wrapped</p>
        <h1 className="text-6xl font-extrabold leading-none mb-6">{data.year}</h1>
        <div className="flex items-center gap-4">
          {data.player.avatar_url ? (
            <img
              src={data.player.avatar_url}
              alt={displayName}
              className="w-16 h-16 rounded-full object-cover border-2 border-cream-light/40"
            />
          ) : (
            <div className="w-16 h-16 rounded-full bg-cream-light/10 border-2 border-cream-light/40 flex items-center justify-center text-2xl font-bold">
              {data.player.name.charAt(0).toUpperCase()}
            </div>
          )}
          <div>
            <p className="text-xs uppercase tracking-widest text-cream-light/60">This is</p>
            <p className="text-2xl font-bold">{displayName}</p>
          </div>
        </div>
      </WrappedCard>

      {!hasRevcoActivity ? (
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
            <p className="text-primary/60">
              {data.total_games} games played · {data.total_wins} wins
            </p>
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

          {/* ── Podium finishes ── */}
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
                        {new Date(s.date + 'T00:00:00').toLocaleDateString('en-US', {
                          month: 'short', day: 'numeric',
                        })}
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

          {/* ── Best teammate ── */}
          {data.best_teammate && (
            <WrappedCard theme="cream">
              <p className="text-sm uppercase tracking-widest text-primary/50 mb-6">
                Best teammate
              </p>
              <Link
                to={`/players/${data.best_teammate.id}`}
                className="inline-block hover:opacity-80 transition-opacity"
              >
                <p className="text-5xl font-extrabold mb-4 underline underline-offset-4 decoration-primary/30">
                  {data.best_teammate.name}
                </p>
              </Link>
              <p className="text-2xl font-semibold mb-2">
                {data.best_teammate.win_pct}% together
              </p>
              <p className="text-primary/60">
                {data.best_teammate.wins}W in {data.best_teammate.games} games on the same team
              </p>
            </WrappedCard>
          )}

          {/* ── Top nemesis ── */}
          {data.top_nemesis && (
            <WrappedCard theme="rose">
              <p className="text-sm uppercase tracking-widest text-cream-light/70 mb-6">
                Your nemesis
              </p>
              <Link
                to={`/players/${data.top_nemesis.id}`}
                className="inline-block hover:opacity-80 transition-opacity"
              >
                <p className="text-5xl font-extrabold mb-4 underline underline-offset-4 decoration-cream-light/40">
                  {data.top_nemesis.name}
                </p>
              </Link>
              <p className="text-2xl font-semibold mb-2">
                Only {data.top_nemesis.win_pct}% against
              </p>
              <p className="text-cream-light/80">
                {data.top_nemesis.losses ?? 0}L in {data.top_nemesis.games} head-to-head games
              </p>
            </WrappedCard>
          )}

          {/* ── Share ── */}
          <WrappedCard theme="primary">
            <p className="text-sm uppercase tracking-widest text-cream-light/60 mb-4">That's your {data.year}</p>
            <h2 className="text-4xl font-extrabold mb-8">See you on the court.</h2>
            <div className="flex flex-wrap gap-3">
              <button
                onClick={copyShareLink}
                className="bg-cream-light text-primary font-semibold px-6 py-3 rounded-lg hover:opacity-90 transition-opacity"
              >
                {copied ? 'Link copied ✓' : 'Share link'}
              </button>
              <Link
                to={`/players/${data.player.id}`}
                className="bg-transparent border-2 border-cream-light/40 text-cream-light font-semibold px-6 py-3 rounded-lg hover:bg-cream-light/10 transition-colors"
              >
                View full profile
              </Link>
            </div>
          </WrappedCard>
        </>
      )}
    </div>
  )
}
