// The panel <-> worker contract, declared once: panel/app.js and src/worker.ts both read it.
import type { Maker } from './pricing'

export type { Maker }
export type Period = 'day' | 'week' | 'month'
/** A leaderboard: every model, or one maker's. */
export type Family = 'all' | Maker
export type Metric = 'tokens' | 'commits'

export type Totals = { tokens: number; cost: number; commits: number }

/** The services an account can sign in with. */
export type SignInProvider = 'github' | 'google'
/** One sign-in of an account: its GitHub login or Google name, for the owner to recognise. */
export type SignInIdentity = { provider: SignInProvider; subject: string; name: string | null }

export type FamilyUsage = { tokens: number; cost: number }
/** Usage per maker; makers without usage are left out. */
export type FamilySplit = Partial<Record<Maker, FamilyUsage>>
export type DayUsage = { day: string; families: FamilySplit }

export type ModelUsage = { model: string; family: Maker; tokens: number; cost: number }

export type Account = {
  login: string
  /** 'generated' while the login is one the server made up at sign-up; the panel asks for a real one. */
  loginSource: 'github' | 'chosen' | 'generated'
  identities: SignInIdentity[]
  avatarUrl: string | null
  listed: boolean
  shareCommits: boolean
  /** Whether the account counts toward its country's totals. */
  shareCountry: boolean
  /** ISO 3166-1 alpha-2 code the server recorded from the latest upload, or null. */
  country: string | null
  /** Whether the account shows its country's flag beside its login on the leaderboard. */
  showFlag: boolean
  /** Which picture others see: the GitHub avatar, an uploaded one, or the initial. */
  avatarChoice: 'github' | 'custom' | 'initials'
  hasCustomAvatar: boolean
  /** The sign-in picture (GitHub's, else Google's), offered in Settings even while another is shown. */
  githubAvatarUrl: string | null
  /**
   * Everything uploaded for the account, from the server's monthly totals, and the first month ("YYYY-MM") with usage;
   * null before the first upload and on servers from before lifetime totals.
   */
  lifetime: { tokens: number; cost: number; since: string } | null
}

export type Overview = {
  /** Null until the first scan finishes. */
  scannedAt: number | null
  scanning: boolean
  /** Log files still waiting to be read; a large first history takes several runs. */
  pendingFiles: number
  /** The last scan or upload failure, shown instead of numbers it could not produce. */
  error: string | null
  today: Totals
  week: Totals
  month: Totals
  /** The last 30 UTC days. */
  last30: Totals
  /** The last 30 UTC days, oldest first, split by family. */
  recent: DayUsage[]
  /** The most used models over the last 30 days. */
  topModels: ModelUsage[]
  /** Each maker's share of the last 30 days, most used first. */
  mix: (FamilyUsage & { family: Maker })[]
  account: Account | null
  /** This week's rank on the all-models token board, once signed in. */
  weekRank: number | null
  rival: Rival | null
  explorer: Explorer
  /** Whether rank changes and newly used AIs raise a desktop notification. */
  alerts: boolean
  uploadedAt: number | null
  /** Set while a sign-in waits for its code to be entered; `link` adds it to the signed-in account. */
  signIn: { provider: SignInProvider; userCode: string; url: string; link: boolean } | null
  /** The providers the server offers sign-in with. */
  signInProviders: SignInProvider[]
  /** A linked sign-in that already had its own account, waiting for the owner to merge it in or not. */
  pendingMerge: { login: string } | null
  /** A newer version Orca can install, and whether the server asks for it now; null when this one is current. */
  update: { version: string; required: boolean } | null
}

/** The person just above and just below on this week's all-model token board. */
export type Rival = {
  rank: number
  /** Tokens still needed to pass the person above. */
  above: { login: string; gap: number } | null
  /** Tokens the person below is behind. */
  below: { login: string; gap: number } | null
}

/** The AI makers used this month (other excluded), out of the named ones. */
export type Explorer = { used: Maker[]; total: number }

/**
 * `country` (ISO 3166-1 alpha-2) narrows the board to the people in it who show their flag.
 * `league` shows that league's board instead, for its members only.
 */
export type BoardQuery = { period: Period; family: Family; metric: Metric; date?: string; country?: string; league?: number }

/** A private league the signed-in user is in; `owner` says whether they made it. */
export type League = { id: number; name: string; members: number; inviteCode: string; owner: boolean }

export type BoardEntry = {
  rank: number
  previousRank: number | null
  login: string
  /** The account's country, only when it chose to show its flag. */
  country: string | null
  /** The picture the account shows, or null for its initial. */
  avatarUrl: string | null
  /** The GitHub login when the account signed in with GitHub, for a link to its GitHub profile. */
  github: string | null
  tokens: number
  cost: number
  commits: number
}

export type Board = {
  periodFrom: string
  periodTo: string
  participants: number
  entries: BoardEntry[]
  /** Countries with people showing their flag on this board, most people first, for picking one. */
  countries: { country: string; participants: number }[]
  mine: { rank: number | null; tokens: number; cost: number; commits: number } | null
  /**
   * On a month's board, that season's token minimums for Iron to Diamond ([0, bronze, …, diamond]); null when the
   * season goes by place alone, as December 2026 does, and on other boards.
   */
  thresholds: number[] | null
}

export type CountryEntry = {
  rank: number
  /** ISO 3166-1 alpha-2. */
  country: string
  members: number
  tokens: number
  cost: number
  families: FamilySplit
}

export type CountryBoard = {
  periodFrom: string
  periodTo: string
  /** Countries with fewer public members than this are not listed. */
  minMembers: number
  countries: CountryEntry[]
}

declare module 'orca' {
  interface PluginRequests {
    /** What the worker already knows. */
    'overview.get': { output: Overview }
    /** Scans the logs again and uploads when signed in. */
    'overview.refresh': { output: Overview }
    'board.get': { input: BoardQuery; output: Board }
    /** Usage summed per country, with the Claude/Codex split. */
    'countries.get': { input: { period: Period; date?: string }; output: CountryBoard }
    /** The leagues the signed-in user is in. */
    'leagues.get': { output: League[] }
    /**
     * The user's past seasons as the server saved them on the 3rd of the next month, newest first; [] on servers
     * from before seasons were saved. A season is a UTC month ("YYYY-MM"), December 2026 the first.
     */
    'seasons.get': { output: { season: string; rank: number; participants: number; tier: number | null }[] }
    'league.create': { input: { name: string }; output: League }
    /** Joins with an invite code or invite link; fails with "no_league", "league_full" or "too_many_leagues". */
    'league.join': { input: { code: string }; output: League }
    /** Renames the league; only its owner can, others get "not_owner". */
    'league.rename': { input: { id: number; name: string }; output: League }
    /** Leaves the league; for its owner this deletes it. */
    'league.leave': { input: { id: number }; output: null }
    /** Starts a provider's device flow; with `link`, the sign-in is added to the signed-in account. */
    'auth.start': { input: { provider: SignInProvider; link?: boolean }; output: Overview }
    'auth.cancel': { output: Overview }
    'auth.signOut': { output: Overview }
    /** Merges the account behind a linked sign-in into this one, or drops the offer. */
    'merge.confirm': { output: Overview }
    'merge.cancel': { output: Overview }
    /** Sets the login others see; fails with "login_taken" or "bad_login". */
    'login.set': { input: { login: string }; output: Overview }
    /** Removes one sign-in from the account; its last one cannot go. */
    'identity.remove': { input: { provider: SignInProvider; subject: string }; output: Overview }
    'account.set': { input: { listed?: boolean; shareCommits?: boolean; shareCountry?: boolean; showFlag?: boolean }; output: Overview }
    'account.delete': { output: Overview }
    'alerts.set': { input: { on: boolean }; output: Overview }
    /** Picks which picture others see. */
    'avatar.set': { input: { choice: 'github' | 'custom' | 'initials' }; output: Overview }
    /** Uploads a picture (a 128x128 data URL) and shows it. */
    'avatar.upload': { input: { image: string }; output: Overview }
    /** Pictures as data URLs, by their URL; panels cannot load remote images themselves. Failed ones are left out. */
    'avatars.get': { input: { urls: string[] }; output: Record<string, string> }
    /** The language the panel shows, for the status bar and notifications. */
    'language.set': { input: { language: string }; output: null }
  }
  interface PluginPanelEvents {
    /** Posted to every open panel when the overview changed. */
    'overview.changed': Overview
  }
}








