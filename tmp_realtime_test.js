/* Test local du canal temps réel (à supprimer). */
const tournamentId = process.argv[2] || '';
const token = process.argv[3] || 'test-token-1';
const url = 'ws://127.0.0.1:3000/socket.io/?EIO=4&transport=websocket';

const ws = new WebSocket(url);
let joined = false;
let snapshots = 0;
const timer = setTimeout(() => {
  console.log('TIMEOUT snapshots=' + snapshots);
  ws.close();
  process.exit(snapshots > 0 ? 0 : 1);
}, 15000);

ws.onopen = () => console.log('WS OPEN');

ws.onmessage = (event) => {
  const data = String(event.data);
  console.log('WS MSG', data.slice(0, 160));
  if (data.startsWith('0')) {
    ws.send('40' + JSON.stringify({ token }));
    return;
  }
  if (data.startsWith('40')) {
    ws.send('42' + JSON.stringify(['racing_join', { tournamentId }]));
    return;
  }
  if (data.startsWith('42')) {
    try {
      const [name, payload] = JSON.parse(data.slice(2));
      if (name === 'racing_joined') {
        joined = true;
        console.log('JOINED', JSON.stringify(payload).slice(0, 250));
      }
      if (name === 'racing_snapshot') snapshots += 1;
      if (name === 'racing_race') console.log('RACE', payload?.race?.status, payload?.race?.laps);
      if (name === 'racing_error') console.log('RACING ERROR', JSON.stringify(payload));
    } catch (error) {
      console.log('PARSE ERR', error.message);
    }
    if (joined && snapshots >= 3) {
      clearTimeout(timer);
      console.log('OK joined with', snapshots, 'snapshots');
      ws.close();
      process.exit(0);
    }
  }
};

ws.onerror = (error) => {
  console.log('WS ERROR', error.message || error.type || 'unknown');
};
