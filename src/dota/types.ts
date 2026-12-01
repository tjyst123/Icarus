export interface OpenDotaPlayerResponse {
  profile:
    | {
        account_id?: number;
        personaname?: string;
        name?: string | null;
        avatarfull?: string;
        profileurl?: string;
        loccountrycode?: string | null;
        fh_unavailable?: boolean;
      }
    | null;
  rank_tier?: number | null;
  leaderboard_rank?: number | null;
  computed_mmr?: number | null;
}

export interface OpenDotaRecentMatch {
  match_id: number;
  player_slot: number;
  radiant_win: boolean;
  hero_id: number;
  start_time: number;
  duration: number;
  game_mode: number;
  lobby_type: number;
  kills: number;
  deaths: number;
  assists: number;
  xp_per_min: number | null;
  gold_per_min: number | null;
  hero_damage: number | null;
  tower_damage?: number | null;
  hero_healing?: number | null;
  last_hits: number | null;
  denies?: number | null;
  lane_role?: number | null;
  party_size?: number | null;
}

export interface OpenDotaWinLoss {
  win: number;
  lose: number;
}

export interface OpenDotaHeroPerformance {
  hero_id: number;
  games: number;
  win: number;
  last_played?: number | null;
}

export interface OpenDotaPlayerCounts {
  lobby_type?: Record<string, { games: number; win: number }>;
  lane_role?: Record<string, { games: number; win: number }>;
}

export interface OpenDotaPeerSummary {
  account_id: number;
  personaname?: string | null;
  with_games: number;
  with_win: number;
  against_games?: number;
  against_win?: number;
}

export interface OpenDotaMatchSummary {
  match_id: number;
  player_slot: number;
  radiant_win: boolean;
  hero_id: number;
  start_time: number;
  duration: number;
  game_mode: number;
  lobby_type: number;
  kills: number;
  deaths: number;
  assists: number;
  average_rank?: number | null;
  party_size?: number | null;
}

export interface OpenDotaHeroConstant {
  id: number;
  name: string;
  localized_name?: string;
  roles?: string[];
  img?: string;
}

export interface OpenDotaMatchPlayer {
  account_id?: number | null;
  player_slot: number;
  hero_id: number;
  isRadiant?: boolean;
  win?: number;
  kills: number;
  deaths: number;
  assists: number;
  gold_per_min?: number | null;
  xp_per_min?: number | null;
  net_worth?: number | null;
  hero_damage?: number | null;
  tower_damage?: number | null;
  hero_healing?: number | null;
  last_hits?: number | null;
  denies?: number | null;
  level?: number | null;
  lane_role?: number | null;
  is_roaming?: boolean | null;
  obs_placed?: number | null;
  sen_placed?: number | null;
  camps_stacked?: number | null;
  personaname?: string | null;
  name?: string | null;
}

export interface OpenDotaPickBan {
  is_pick: boolean;
  hero_id: number;
  team: number;
  order?: number;
}

export interface OpenDotaMatchResponse {
  match_id: number;
  start_time: number;
  duration: number;
  radiant_win: boolean;
  game_mode: number;
  lobby_type: number;
  region?: number | null;
  version?: number | null;
  players?: OpenDotaMatchPlayer[];
  picks_bans?: OpenDotaPickBan[] | null;
  objectives?: Array<{
    time?: number;
    type?: string;
    team?: number;
    key?: string | number;
    unit?: string;
  }> | null;
  radiant_gold_adv?: number[] | null;
  radiant_xp_adv?: number[] | null;
  tower_status_radiant?: number | null;
  tower_status_dire?: number | null;
}

export interface DataEnvelope<T> {
  value: T;
  fetchedAt: Date;
  cached: boolean;
  stale: boolean;
}

export interface DotaDataSource {
  getPlayer(accountId: number): Promise<DataEnvelope<OpenDotaPlayerResponse>>;
  getWinLoss(accountId: number): Promise<DataEnvelope<OpenDotaWinLoss>>;
  getRecentMatches(
    accountId: number,
    limit: number,
  ): Promise<DataEnvelope<OpenDotaRecentMatch[]>>;
  getPlayerHeroes(
    accountId: number,
  ): Promise<DataEnvelope<OpenDotaHeroPerformance[]>>;
  getPlayerCounts(
    accountId: number,
  ): Promise<DataEnvelope<OpenDotaPlayerCounts>>;
  getPlayerPeers(
    accountId: number,
  ): Promise<DataEnvelope<OpenDotaPeerSummary[]>>;
  getPlayerMatches(
    accountId: number,
    limit: number,
  ): Promise<DataEnvelope<OpenDotaMatchSummary[]>>;
  getMatch(matchId: number): Promise<DataEnvelope<OpenDotaMatchResponse>>;
  getHeroConstants(): Promise<DataEnvelope<Record<string, OpenDotaHeroConstant>>>;
  requestMatchParse(matchId: number): Promise<string>;
}
