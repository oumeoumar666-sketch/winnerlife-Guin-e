/* Pilote localement les 4 manches d'un tournoi IA (à supprimer). */
const racingId = process.argv[2];
if (!racingId) {
  console.error('usage: node tmp_full_race.js <racingId>');
  process.exit(2);
}
const base = 'http://127.0.0.1:3000/api/admin/racing/tournaments/' + racingId;
const headers = { 'content-type': 'application/json', 'x-admin-token': 'admin-test' };

async function get(path) {
  const response = await fetch(base + path, { headers });
  return response.json();
}

async function post(path) {
  const response = await fetch(base + path, { method: 'POST', headers });
  return response.json();
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function main() {
  const deadline = Date.now() + 10 * 60 * 1000;
  while (Date.now() < deadline) {
    const live = await get('/live');
    const stage = live.stage ?? 0;
    const race = live.race;
    const lastRound = live.lastRound;
    console.log(
      new Date().toISOString().slice(11, 19),
      'status=' + live.status,
      'stage=' + stage,
      'race=' + (race?.status ?? '-'),
      'lastRound=' + (lastRound?.status ?? '-'),
    );
    if (live.status === 'finished') {
      const detail = await get('');
      const r = detail.racing ?? {};
      console.log('CHAMPION', JSON.stringify(r.champion));
      console.log('PAYOUTS', JSON.stringify(r.payouts));
      console.log('SETTLED', r.settled, 'ROUNDS', r.rounds?.length);
      console.log('BRACKET', (r.rounds ?? []).map((round) => `${round.name}:${round.qualified?.length ?? 0}`).join(' | '));
      return;
    }
    if (!race && lastRound?.status === 'finished') {
      const launched = await post('/launch');
      console.log('LAUNCH', launched.success, launched.message ?? launched.code, launched.race?.name ?? '');
    }
    await sleep(3000);
  }
  console.log('TIMEOUT');
  process.exitCode = 1;
}

main().catch((error) => {
  console.error('ERR', error.message);
  process.exit(1);
});
