// Live test of the writing tools against hearthis.at - only reversible changes on the test account (unpublished content,
// plus the caption of its profile), every change turned back in the same run. Nothing is created that would need deleting: hearthis.at
// has no staging, and test content is never deleted (no upload, no new set or group, no delete tools, no follow,
// no messages, no comments, no likes).
// node test/live-write.mjs <env file with HEARTHIS_TEST_EMAIL / HEARTHIS_TEST_PASSWORD of a Premium account> [key]
// With "key" the server signs in with a personal API key made for this run (all rights, revoked at the end) instead of
// the key pair - every step runs with either.
import fs from 'node:fs';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';

const env = Object.fromEntries(fs.readFileSync(process.argv[2], 'utf8').split('\n').filter((line) => /^[A-Z_]+=/.test(line))
  .map((line) => { const at = line.indexOf('='); return [line.slice(0, at), line.slice(at + 1).replace(/^["']|["']$/g, '')]; }));
const login = await fetch('https://api-v2.hearthis.at/login/', {
  method: 'POST',
  headers: { 'User-Agent': 'hearthis-mcp-test/0', 'Content-Type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams({ email: env.HEARTHIS_TEST_EMAIL, password: env.HEARTHIS_TEST_PASSWORD }),
}).then((response) => response.json());

const withKey = process.argv[3] === 'key';
const pair = new URLSearchParams({ key: login.key, secret: login.secret });
const apiKey = withKey
  ? (await fetch(`https://api-v2.hearthis.at/api-keys/?${pair}`, {
      method: 'POST',
      headers: { 'User-Agent': 'hearthis-mcp-test/0', 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: `hearthis-mcp live-write ${Date.now()}`, scopes: ['read', 'social', 'write', 'messages'], expires_in_days: 30 }),
    }).then((response) => response.json())).key
  : null;
if (withKey && !apiKey?.token) {
  console.log('No API key could be made - stopping.');
  process.exit(1);
}
const revokeKey = async () => {
  if (apiKey) {
    const response = await fetch(`https://api-v2.hearthis.at/api-keys/${apiKey.id}/?${pair}`, { method: 'POST', headers: { 'User-Agent': 'hearthis-mcp-test/0' } });
    console.log(response.status === 200 ? 'ok  ' : 'FAIL', `API key ${apiKey.id} revoked`);
  }
};
// A failed step ends the run - never without revoking the key made for it
for (const event of ['uncaughtException', 'unhandledRejection']) {
  process.on(event, async (error) => {
    console.log('FAIL', error?.message ?? error);
    await revokeKey();
    process.exit(1);
  });
}
const { HEARTHIS_KEY: unusedKey, HEARTHIS_SECRET: unusedSecret, HEARTHIS_API_KEY: unusedApiKey, ...cleanEnv } = process.env;
const client = new Client({ name: 'live-write', version: '0' }, { versionNegotiation: { mode: { pin: '2026-07-28' } } });
await client.connect(new StdioClientTransport({
  command: process.execPath,
  args: [new URL('../dist/index.js', import.meta.url).pathname],
  env: { ...cleanEnv, ...(apiKey ? { HEARTHIS_API_KEY: apiKey.token } : { HEARTHIS_KEY: login.key, HEARTHIS_SECRET: login.secret }) },
}));

let failed = 0;
const call = async (name, args) => {
  const result = await client.callTool({ name, arguments: args });
  const text = result.content?.[0]?.text ?? '';
  if (text.includes(login.key) || text.includes(login.secret) || (apiKey && text.includes(apiKey.token))) {
    throw new Error(`${name} returned the credentials`);
  }
  if (result.isError) {
    throw new Error(`${name}: ${text}`);
  }
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
};
const check = (label, ok, detail = '') => {
  console.log(ok ? 'ok  ' : 'FAIL', label, detail);
  if (!ok) {
    failed++;
  }
};

const me = await call('whoami', {});
check('whoami is Premium', me.premium === true, me.permalink);

let own = null;
for (let page = 1; page <= 5 && !own; page++) {
  const list = await call('get_user', { author: me.permalink, list: 'tracks', page, count: 50 });
  own = (Array.isArray(list) ? list : []).find((track) => String(track.private) === '1');
}
if (!own) {
  console.log('No unpublished track of the test account found - stopping.');
  process.exit(1);
}
const author = me.permalink;
console.log('test track:', own.id, own.permalink, '(private)');

// 1. edit_track: description changed and restored
{
  const before = await call('get_track', { author, track: own.permalink });
  check('track is private before', String(before.private) === '1');
  const original = before.description ?? '';
  // The API trims the description: no leading space when the original is empty
  const marker = (original + ' [mcp-live-test]').trim();
  await call('edit_track', { track_id: Number(own.id), description: marker });
  const changed = await call('get_track', { author, track: own.permalink });
  check('edit_track changed the description', changed.description === marker);
  check('edit_track left the track private', String(changed.private) === '1');
  await call('edit_track', { track_id: Number(own.id), description: original });
  const restored = await call('get_track', { author, track: own.permalink });
  check('description restored', (restored.description ?? '') === original);
}

// 2. streaming_quality: read only (no value)
{
  const quality = await call('streaming_quality', { author, track: own.permalink });
  check('streaming_quality answers', quality && typeof quality === 'object', JSON.stringify(quality).slice(0, 80));
}

// 3. set_listen_later: someone else's public track saved and removed
{
  const later = await call('get_listen_later', { count: 100 });
  const known = new Set((Array.isArray(later) ? later : []).map((track) => String(track.id)));
  const feed = await call('get_feed', { count: 10 });
  const foreign = feed.find((track) => track.user?.permalink !== author && !known.has(String(track.id)));
  await call('set_listen_later', { author: foreign.user.permalink, track: foreign.permalink, on: true });
  const saved = await call('get_listen_later', { count: 100 });
  check('set_listen_later saved', saved.some((track) => String(track.id) === String(foreign.id)));
  await call('set_listen_later', { author: foreign.user.permalink, track: foreign.permalink, on: false });
  const removed = await call('get_listen_later', { count: 100 });
  check('set_listen_later removed again', !removed.some((track) => String(track.id) === String(foreign.id)));
}

// 4. add_to_set / remove_from_set: the private track into a private own set and out again. The smallest such set: a long
// one comes back truncated (toText()), and a cut list is no JSON to look the track up in. A set that has the track already
// (put there by hand or by another test) is left alone, the next one is taken
{
  const sets = await call('list_my_sets', { count: 50 });
  const candidates = (Array.isArray(sets) ? sets : []).filter((entry) => String(entry.privat) === '1' && String(entry.user_id) === String(me.id))
    .sort((one, other) => Number(one.track_count ?? 0) - Number(other.track_count ?? 0)).slice(0, 5);
  const list = (value) => (Array.isArray(value) ? value : value?.tracks ?? []);
  const has = (value) => list(value).some((track) => String(track.id) === String(own.id));
  let set = null;
  let tracksBefore = null;
  for (const entry of candidates) {
    tracksBefore = await call('get_set', { permalink: entry.permalink });
    if (!has(tracksBefore)) {
      set = entry;
      break;
    }
  }
  if (!set) {
    check('private own set without the test track found', false, `${candidates.length} looked at`);
  } else {
    await call('add_to_set', { track_id: Number(own.id), set_id: Number(set.id) });
    const added = await call('get_set', { permalink: set.permalink });
    check('add_to_set added', has(added), set.permalink);
    await call('remove_from_set', { set_id: Number(set.id), track_id: Number(own.id) });
    const after = await call('get_set', { permalink: set.permalink });
    check('remove_from_set removed again', !has(after));
    check('set has its old length', list(after).length === list(tracksBefore).length, `${list(after).length}`);
  }
}

// 5. badge_settings: written with the values it already has
{
  const badges = await call('get_user', { author, list: 'badges' });
  const settings = badges.settings ?? badges;
  if (settings.badges_public === undefined || settings.email_badges === undefined) {
    check('badge settings readable', false, JSON.stringify(badges).slice(0, 120));
  } else {
    const isOn = (value) => value === true || Number(value) === 1;
    await call('badge_settings', { badges_public: isOn(settings.badges_public), email_badges: isOn(settings.email_badges) });
    const after = await call('get_user', { author, list: 'badges' });
    const now = after.settings ?? after;
    check('badge_settings kept the values', isOn(now.badges_public) === isOn(settings.badges_public) && isOn(now.email_badges) === isOn(settings.email_badges));
  }
}

// 6. edit_profile: the caption changed and restored, the e-mail never reaches the profile
{
  const before = await call('get_user', { author });
  const caption = String(before.caption ?? '');
  let restored = false;
  try {
    const saved = await call('edit_profile', { caption: (caption + ' [mcp-live-test]').slice(0, 100) });
    check('edit_profile changed the caption', saved.user?.caption === (caption + ' [mcp-live-test]').slice(0, 100));
    check('edit_profile kept name and address', saved.user?.username === before.username && saved.user?.permalink === before.permalink);
  } finally {
    const back = await call('edit_profile', { caption });
    restored = back.user?.caption === caption;
  }
  check('caption restored', restored);
  const invalid = await client.callTool({ name: 'edit_profile', arguments: { genres: ['no-such-genre-mcp'] } });
  check('edit_profile refuses an unknown genre', invalid.isError === true, (invalid.content?.[0]?.text ?? '').slice(0, 60));
}

// 7. edit_set: the description of the private own set changed and restored
{
  const sets = await call('list_my_sets', { count: 50 });
  const set = (Array.isArray(sets) ? sets : []).find((entry) => String(entry.privat) === '1' && String(entry.user_id) === String(me.id));
  if (!set) {
    check('private own set found', false);
  } else {
    const original = String(set.description ?? '');
    const marker = (original + ' [mcp-live-test]').trim();
    const find = async () => ((await call('list_my_sets', { count: 50 })) ?? []).find((entry) => String(entry.id) === String(set.id));
    try {
      await call('edit_set', { set_id: Number(set.id), description: marker });
      const changed = await find();
      check('edit_set changed the description', String(changed?.description ?? '') === marker);
      check('edit_set left the set private', String(changed?.privat) === '1');
    } finally {
      await call('edit_set', { set_id: Number(set.id), description: original });
    }
    check('set description restored', String((await find())?.description ?? '') === original);
  }
}

// 8. edit_group: the accepted genres of a hidden own group set, an unknown genre refused, the list restored. Only a
// group that is hidden and named "[audit] ..." - a list on a real group would turn its members' sounds away meanwhile.
{
  const groups = await call('list_groups', { type: 'user_groups', count: 50 });
  const group = (Array.isArray(groups) ? groups : []).find((entry) => entry.viewer_is_owner === true && Number(entry.privat) === 1 && String(entry.title).startsWith('[audit]'));
  if (!group) {
    console.log('skip edit_group allowed_genres: no hidden own group named "[audit] ..."');
  } else {
    const info = () => call('get_group', { group_id: Number(group.id), part: 'info' });
    const original = (await info()).allowed_genres ?? [];
    try {
      const saved = await call('edit_group', { group_id: Number(group.id), allowed_genres: ['techno', 'house'] });
      check('edit_group set the accepted genres', JSON.stringify(saved.group?.allowed_genres) === '["house","techno"]', JSON.stringify(saved.group?.allowed_genres));
      check('get_group names them', JSON.stringify((await info()).allowed_genres) === '["house","techno"]');
      const invalid = await client.callTool({ name: 'edit_group', arguments: { group_id: Number(group.id), allowed_genres: ['no-such-genre-mcp'] } });
      check('edit_group refuses an unknown genre', invalid.isError === true, (invalid.content?.[0]?.text ?? '').slice(0, 60));
      await call('edit_group', { group_id: Number(group.id), allowed_genres: [] });
      check('an empty list accepts every genre again', JSON.stringify((await info()).allowed_genres) === '[]');
    } finally {
      await call('edit_group', { group_id: Number(group.id), allowed_genres: original });
    }
    check('accepted genres restored', JSON.stringify((await info()).allowed_genres) === JSON.stringify(original));
    check('group still hidden', Number((await info()).privat) === 1);
  }
}

// 9. Workflows: a rule created off, tested on the unpublished sound (writes nothing), applied to that sound and taken
// back, renamed and deleted again - deleting keeps its history; a control tag set through edit_track and the list
// restored. The rule stays off, so the tag set by hand starts no workflow of its own; a switched-on tagged rule of the
// account could, so the tag part is skipped while one exists.
{
  const tagsOf = async () => (await call('get_track', { author, track: own.permalink })).control_tags ?? [];
  const finished = async (runId) => {
    for (let round = 0; round < 30; round++) {
      const run = (await call('get_workflow_run', { run_id: runId })).run;
      if (run && !['queued', 'running'].includes(run.status)) {
        return run;
      }
      await new Promise((resolve) => setTimeout(resolve, 2000));
    }
    return null;
  };
  const live = ((await call('list_workflows', {})).workflows ?? [])
    .filter((entry) => entry.state !== 'off' && entry.definition?.trigger === 'tagged');
  const rule = (await call('create_workflow', { name: 'MCP live test', state: 'off', definition: {
    trigger: 'tagged',
    conditions: [{ field: 'control_tags', op: 'any', value: ['+mcp-live-test'] }],
    actions: [{ type: 'control_tag_add', value: '+mcp-live-done' }],
  } })).workflow;
  const before = await tagsOf();
  try {
    check('create_workflow made it off', rule?.state === 'off' && rule?.definition?.trigger === 'tagged', String(rule?.id));
    check('list_workflows has it', ((await call('list_workflows', {})).workflows ?? []).some((entry) => entry.id === rule.id));
    const tested = await call('test_workflow', { workflow_id: rule.id, track_id: Number(own.id) });
    check('test_workflow checks one sound', Array.isArray(tested.sounds) && tested.sounds.length === 1, JSON.stringify(tested.sounds?.[0]?.match));
    const draft = await call('test_workflow', { definition: { trigger: 'ready', actions: [{ type: 'control_tag_add', value: '+mcp-draft' }] } });
    check('test_workflow takes a draft', typeof draft.total === 'number', String(draft.total));
    const refused = await client.callTool({ name: 'create_workflow', arguments: { name: 'MCP live test refused', definition: { trigger: 'ready', conditions: [{ field: 'plays', op: 'at_least', value: 1 }], actions: [{ type: 'mail', value: 'x' }] } } });
    try {
      check('create_workflow refuses counts with ready', refused.isError === true, (refused.content?.[0]?.text ?? '').slice(0, 80));
    } finally {
      const made = refused.isError ? null : JSON.parse(refused.content?.[0]?.text ?? '{}').workflow;
      if (made?.id) {
        await call('delete_workflow', { workflow_id: made.id });
      }
    }
    const hook = await call('workflow_webhook', { action: 'show' });
    check('workflow_webhook answers without the secret', hook.secret === undefined && hook.per_day === 500 && hook.secret_at === 'https://hearthis.at/workflows/', JSON.stringify(hook).slice(0, 100));
    const webhookDraft = await call('test_workflow', { definition: { trigger: 'ready', actions: [{ type: 'webhook', value: 'https://example.com/hook' }] } });
    check('a webhook is planned for new sounds only', webhookDraft.sounds?.[0]?.actions?.[0]?.reason === 'new_only', JSON.stringify(webhookDraft.sounds?.[0]?.actions?.[0]).slice(0, 100));
    const discordDraft = await call('test_workflow', { definition: { trigger: 'published', actions: [{ type: 'discord', value: `https://discord.com/api/webhooks/123456789012345678/${'t'.repeat(68)}`, text: 'Out now' }] } });
    check('a Discord post is planned for new sounds only', discordDraft.sounds?.[0]?.actions?.[0]?.reason === 'new_only', JSON.stringify(discordDraft.sounds?.[0]?.actions?.[0] ?? discordDraft).slice(0, 160).replace(/t{20,}/g, '…'));
    const featureDraft = await call('test_workflow', { definition: { trigger: 'ready', actions: [{ type: 'feature' }] } });
    check('a feature is planned for new sounds only', featureDraft.sounds?.[0]?.actions?.[0]?.reason === 'new_only', JSON.stringify(featureDraft.sounds?.[0]?.actions?.[0] ?? featureDraft).slice(0, 100));
    const stageDraft = await call('test_workflow', { track_id: Number(own.id), definition: { trigger: 'ready', actions: [{ type: 'stage' }] } });
    const stageStep = stageDraft.sounds?.[0]?.actions?.[0];
    check('the stage takes an existing sound, or has it already', stageStep?.result === 'apply' || stageStep?.reason === 'exists', JSON.stringify(stageStep ?? stageDraft).slice(0, 100));
    const renamed = (await call('edit_workflow', { workflow_id: rule.id, name: 'MCP live test renamed' })).workflow;
    check('edit_workflow renamed it', renamed?.name === 'MCP live test renamed' && renamed?.state === 'off');
    const order = ((await call('list_workflows', {})).workflows ?? []).map((entry) => entry.id);
    await call('order_workflows', { workflow_ids: order });
    check('order_workflows keeps the order it was given', JSON.stringify(((await call('list_workflows', {})).workflows ?? []).map((entry) => entry.id)) === JSON.stringify(order), order.join(','));

    if (live.length > 0) {
      console.log('skip', 'control tags and apply - switched-on tagged workflows on the account:', live.map((entry) => entry.id).join(','));
    } else {
      await call('edit_track', { track_id: Number(own.id), control_tags: [...before, '+mcp-live-test'] });
      check('edit_track set a control tag', (await tagsOf()).includes('+mcp-live-test'));
      const suggested = (await call('list_control_tags', { q: '+mcp' })).control_tags ?? [];
      check('list_control_tags suggests it', suggested.some((entry) => entry.tag === '+mcp-live-test'), JSON.stringify(suggested).slice(0, 80));

      const applied = (await call('apply_workflow', { workflow_id: rule.id, track_ids: [Number(own.id)] })).run;
      const done = applied?.id ? await finished(applied.id) : null;
      check('apply_workflow ran on the sound', done?.status === 'done', JSON.stringify(done ?? applied).slice(0, 120));
      check('apply_workflow added the control tag', (await tagsOf()).includes('+mcp-live-done'));
      const history = await call('workflow_history', { workflow_id: rule.id, run_id: applied?.id });
      check('workflow_history lists the run', (history.entries ?? []).length > 0, String((history.entries ?? []).length));
      const undone = applied?.id ? (await call('undo_workflow', { run_id: applied.id })).run : null;
      const back = undone?.id ? await finished(undone.id) : null;
      check('undo_workflow took the run back', back?.status === 'done' && !(await tagsOf()).includes('+mcp-live-done'), JSON.stringify(back ?? undone).slice(0, 120));
    }
  } finally {
    if (JSON.stringify(await tagsOf()) !== JSON.stringify(before)) {
      await call('edit_track', { track_id: Number(own.id), control_tags: before });
    }
    if (rule?.id) {
      await call('delete_workflow', { workflow_id: rule.id });
    }
  }
  check('delete_workflow removed it', !((await call('list_workflows', {})).workflows ?? []).some((entry) => entry.id === rule?.id));
  check('control tags restored', JSON.stringify(await tagsOf()) === JSON.stringify(before), JSON.stringify(before));
}

// 10. Link page: sound_mode changed and restored, links, tracks and sets written as they are
{
  const before = await call('get_link_page', {});
  if (before.available !== true) {
    check('the test account has a link page', false, JSON.stringify(before).slice(0, 120));
  } else {
    const other = before.sound_mode === 'play' ? 'open' : 'play';
    let restored = false;
    try {
      const saved = await call('edit_link_page', { sound_mode: other });
      check('edit_link_page changed sound_mode', saved.sound_mode === other);
      check('and kept the links', JSON.stringify(saved.links) === JSON.stringify(before.links));
    } finally {
      // the page is public: a second try, and the value to set by hand when both fail
      for (let attempt = 0; attempt < 2 && !restored; attempt++) {
        restored = await call('edit_link_page', { sound_mode: before.sound_mode }).then((back) => back.sound_mode === before.sound_mode, () => false);
      }
      if (!restored) {
        console.log(`RESTORE BY HAND: sound_mode of the link page was "${before.sound_mode}"`);
      }
    }
    check('sound_mode restored', restored);
    // the links exactly as get_link_page gave them - with type, title and url of a profile link too
    const written = await call('edit_link_page', { links: before.links, tracks: before.tracks.map((entry) => entry.id), sets: before.sets.map((entry) => entry.id) });
    check('nothing was left out', written.not_saved === undefined, JSON.stringify(written.not_saved ?? ''));
    const after = await call('get_link_page', {});
    check('the link page written as it was is the same page', JSON.stringify(after) === JSON.stringify(before), `${before.links.length} links`);
    const stats = await call('get_link_page_stats', { days: 7 });
    check('get_link_page_stats answers', stats.days === 7 && typeof stats.opens === 'number', `opens ${stats.opens}`);
  }
}

// 11. Refusals that never reach the API
for (const [name, args] of [
  ['get_user', { author: 'login' }],
  ['set_track_cover', { track_id: Number(own.id), image_path: '/etc/passwd' }],
  ['upload_track', { file_path: '/etc/hosts' }],
  ['test_workflow', {}],
  ['test_workflow', { workflow_id: 1, definition: { trigger: 'ready', actions: [{ type: 'mail', value: 'x' }] } }],
  ['apply_workflow', { workflow_id: 1, track_ids: [] }],
  ['undo_workflow', {}],
  ['create_workflow', { name: 'x', definition: { trigger: 'ready', actions: [{ value: 'x' }] } }],
  ['get_workflow_run', { run_id: 0 }],
  ['workflow_webhook', { action: 'test' }],
  ['workflow_webhook', { action: 'test', url: 'http://example.com/hook' }],
  ['workflow_webhook', { action: 'test', url: 'https://example.com/hook', type: 'discord' }],
  // only what writes nothing should the refusal ever fail - the refusals of its links are tested offline (test/api-key.mjs)
  ['edit_link_page', {}],
]) {
  const result = await client.callTool({ name, arguments: args });
  check(`${name} refused locally`, result.isError === true, (result.content?.[0]?.text ?? '').slice(0, 60));
}

await client.close();
await revokeKey();
console.log(failed ? `\n${failed} check(s) failed` : '\nall checks passed');
process.exit(failed ? 1 : 0);
