import { execFileSync } from 'child_process';
import { resolve } from 'path';
import {
  buildProposal,
  channelToDb,
  contentPlanningEnabled,
  day,
  instant,
  localText,
  weightToShare,
  zonedToUtc,
} from './content-planning.rules';

const PILLARS = [
  { id: 'p-a', name: 'A', objective: 'awareness', target_share: 0.5 },
  { id: 'p-b', name: 'B', objective: 'lead', target_share: 0.3 },
  { id: 'p-c', name: 'C', objective: 'sales', target_share: 0.2 },
];
const BASE = {
  date_from: '2027-03-01',
  date_to: '2027-03-14',
  timezone: 'Asia/Ho_Chi_Minh',
  channels: ['facebook_page'],
  posts_per_week: { facebook_page: 3 },
  post_times: ['09:00'],
  weekdays: [1, 2, 3, 4, 5],
  pillars: PILLARS,
};

describe('content planning rules', () => {
  const saved = process.env.PTT_META_AGENT_CONTENT_PLANNING_ENABLED;
  afterEach(() => {
    if (saved === undefined) delete process.env.PTT_META_AGENT_CONTENT_PLANNING_ENABLED;
    else process.env.PTT_META_AGENT_CONTENT_PLANNING_ENABLED = saved;
  });

  it('flag is off unless set to 1/true/yes/on', () => {
    delete process.env.PTT_META_AGENT_CONTENT_PLANNING_ENABLED;
    expect(contentPlanningEnabled()).toBe(false);
    for (const raw of ['0', 'false', '', 'off']) {
      process.env.PTT_META_AGENT_CONTENT_PLANNING_ENABLED = raw;
      expect(contentPlanningEnabled()).toBe(false);
    }
    process.env.PTT_META_AGENT_CONTENT_PLANNING_ENABLED = '1';
    expect(contentPlanningEnabled()).toBe(true);
  });

  it('accepts only facebook_page and instagram', () => {
    expect(channelToDb('facebook_page')).toBe('fb_page');
    expect(channelToDb('instagram')).toBe('ig');
    for (const bad of ['facebook_group', 'group', 'threads', 'tiktok', 'youtube', 'fb_page', 'ig', '']) {
      expect(() => channelToDb(bad)).toThrow('channel_not_supported');
    }
  });

  it('maps weight_pct to target_share', () => {
    expect(weightToShare(40)).toBe(0.4);
    expect(weightToShare('12.5')).toBe(0.125);
    expect(weightToShare(null)).toBeNull();
    for (const bad of [-1, 100.01, 'abc', 12.345]) expect(() => weightToShare(bad)).toThrow('invalid_weight');
    for (let hundredths = 0; hundredths <= 10000; hundredths += 1) {
      const pct = hundredths / 100;
      expect(weightToShare(pct)).toBe(hundredths / 10000);
      expect(weightToShare(pct.toFixed(2))).toBe(hundredths / 10000);
    }
  });

  it('refuses impossible calendar dates and keeps 29 Feb 2028', () => {
    for (const bad of ['2027-02-30', '2027-04-31', '2027-02-29']) {
      expect(() => day('date_from', bad)).toThrow('invalid_date');
      expect(() => instant('planned_at', `${bad}T09:00:00+07:00`)).toThrow('invalid_datetime');
      expect(() => buildProposal({ ...BASE, date_from: bad })).toThrow('invalid_date');
    }
    expect(day('date_from', '2028-02-29')).toBe('2028-02-29');
    expect(instant('planned_at', '2028-02-29T09:00:00+07:00').toISOString()).toBe('2028-02-29T02:00:00.000Z');
  });

  it('keeps the client local time and stores UTC', () => {
    const utc = zonedToUtc('2027-03-01', 9, 0, 'Asia/Ho_Chi_Minh');
    expect(utc.toISOString()).toBe('2027-03-01T02:00:00.000Z');
    expect(localText(utc, 'Asia/Ho_Chi_Minh')).toBe('2027-03-01T09:00:00+07:00');
    expect(zonedToUtc('2027-07-01', 9, 0, 'America/New_York').toISOString()).toBe('2027-07-01T13:00:00.000Z');
  });

  it('proposal: count follows the frequency, every slot is proposed, pillars follow the weights', () => {
    const slots = buildProposal(BASE);
    expect(slots).toHaveLength(6);
    expect(slots.every((s) => s.status === 'proposed')).toBe(true);
    expect(slots[0].planned_local).toBe('2027-03-01T09:00:00+07:00');
    const ten = buildProposal({ ...BASE, posts_per_week: { facebook_page: 5 } });
    const count = (name: string) => ten.filter((s) => s.pillar_name === name).length;
    expect([count('A'), count('B'), count('C')]).toEqual([5, 3, 2]);
  });

  it('proposal refuses bad parameters', () => {
    expect(() => buildProposal({ ...BASE, channels: ['tiktok'], posts_per_week: { tiktok: 1 } })).toThrow('channel_not_supported');
    expect(() => buildProposal({ ...BASE, post_times: [] })).toThrow('required');
    expect(() => buildProposal({ ...BASE, date_to: '2027-12-31' })).toThrow('range_too_long');
    expect(() => buildProposal({ ...BASE, timezone: 'Mars/Base' })).toThrow('invalid_timezone');
  });

  it('gives the same slots as ptt_meta.content_planning.build_proposal', () => {
    const cases = [
      BASE,
      { ...BASE, channels: ['facebook_page', 'instagram'], posts_per_week: { facebook_page: 2, instagram: 9 }, post_times: ['08:30', '19:00'] },
      { ...BASE, date_from: '2027-03-03', date_to: '2027-03-20', weekdays: [2, 4, 6, 7], posts_per_week: { facebook_page: 4 },
        timezone: 'America/New_York', seasonality: [{ date_from: '2027-03-08', date_to: '2027-03-09', label: 'FAKE' }] },
      { ...BASE, pillars: [PILLARS[0], { id: 'p-x', name: 'X', objective: 'lead', target_share: null }] },
    ];
    const script = [
      'import json, sys',
      'from datetime import date',
      'from decimal import Decimal',
      'from ptt_meta.content_planning import build_proposal',
      'out = []',
      'for c in json.load(sys.stdin):',
      '    pillars = [dict(p, target_share=None if p["target_share"] is None else Decimal(str(p["target_share"]))) for p in c["pillars"]]',
      '    season = [dict(s, date_from=date.fromisoformat(s["date_from"]), date_to=date.fromisoformat(s["date_to"])) for s in c.get("seasonality", [])]',
      '    slots = build_proposal(date_from=date.fromisoformat(c["date_from"]), date_to=date.fromisoformat(c["date_to"]), timezone_name=c["timezone"],',
      '        channels=c["channels"], posts_per_week=c["posts_per_week"], post_times=c["post_times"], weekdays=c["weekdays"], pillars=pillars,',
      '        seasonality=season, campaign_ref=c.get("campaign_ref"))',
      '    out.append([[s["channel"], s["planned_at"].isoformat(), s["planned_local"], s["pillar_id"], s["seasonality"], s["status"]] for s in slots])',
      'print(json.dumps(out))',
    ].join('\n');
    const root = resolve(__dirname, '../../../../..');
    let stdout: string;
    try {
      stdout = execFileSync(process.env.PTT_META_PYTHON ?? 'python3', ['-c', script], {
        input: JSON.stringify(cases), cwd: root, encoding: 'utf8', env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
      });
    } catch (error) {
      throw new Error(`python build_proposal did not run: ${(error as Error).message}`);
    }
    const python = JSON.parse(stdout) as string[][][];
    const ts = cases.map((c) =>
      buildProposal(c).map((s) => [s.channel, s.planned_at.replace('.000Z', '+00:00'), s.planned_local, s.pillar_id, s.seasonality, s.status]),
    );
    expect(ts).toEqual(python);
  });
});
