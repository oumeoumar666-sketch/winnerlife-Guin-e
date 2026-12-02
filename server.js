const express = require('express');
const http = require('http');
const { Server } = require('socket.io');

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: {
    origin: "*",
    methods: ["GET", "POST"]
  }
});

app.use(express.json());

// In-Memory store for demonstration (Use PostgreSQL/MongoDB in production)
const users = new Map(); // userId -> { username, balanceGNF }
users.set('user_123', { username: 'JoueurGuinee', balanceGNF: 50000 });

// API to check balance
app.get('/api/wallet/:userId', (req, res) => {
  const user = users.get(req.params.userId);
  if (!user) return res.status(404).json({ error: 'User not found' });
  res.json({ userId: req.params.userId, balanceGNF: user.balanceGNF });
});

// API for Mobile Money Deposit (Orange Money / MTN Money Guinée)
app.post('/api/wallet/deposit', (req, res) => {
  const { userId, amountGNF, operator, phoneNumber } = req.body;
  const user = users.get(userId || 'user_123');

  if (!user) return res.status(404).json({ error: 'User not found' });
  const amount = Number(amountGNF);
  if (isNaN(amount) || amount <= 0) {
    return res.status(400).json({ error: 'Montant invalide' });
  }

  user.balanceGNF += amount;
  console.log(`[DEPOSIT] ${amount} GNF via ${operator} (${phoneNumber}) for user ${user.username}. New balance: ${user.balanceGNF} GNF`);

  res.json({
    success: true,
    message: `Dépôt de ${amount.toLocaleString()} GNF réussi via ${operator}`,
    newBalanceGNF: user.balanceGNF
  });
});

// API for Mobile Money Withdrawal
app.post('/api/wallet/withdraw', (req, res) => {
  const { userId, amountGNF, phoneNumber } = req.body;
  const user = users.get(userId || 'user_123');

  if (!user) return res.status(404).json({ error: 'User not found' });
  const amount = Number(amountGNF);
  if (isNaN(amount) || amount <= 0 || user.balanceGNF < amount) {
    return res.status(400).json({ error: 'Solde insuffisant ou montant invalide' });
  }

  user.balanceGNF -= amount;
  console.log(`[WITHDRAW] ${amount} GNF to ${phoneNumber} for user ${user.username}. New balance: ${user.balanceGNF} GNF`);

  res.json({
    success: true,
    message: `Retrait de ${amount.toLocaleString()} GNF en cours vers ${phoneNumber}`,
    newBalanceGNF: user.balanceGNF
  });
});

// API to register for 32-player tournament (Entry fee: 10,000 GNF)
app.post('/api/tournament/join', (req, res) => {
  const { userId, tournamentId } = req.body;
  const user = users.get(userId || 'user_123');

  if (!user) return res.status(404).json({ error: 'User not found' });

  const ENTRY_FEE = 10000;
  if (user.balanceGNF < ENTRY_FEE) {
    return res.status(400).json({ error: 'Solde insuffisant (10,000 GNF requis)' });
  }

  user.balanceGNF -= ENTRY_FEE;
  res.json({
    success: true,
    message: 'Inscription validée au tournoi 32 joueurs',
    newBalanceGNF: user.balanceGNF
  });
});

// Socket.io for Real-Time Multiplayer & RNG Casino/Races
io.on('connection', (socket) => {
  console.log(`Client connected: ${socket.id}`);

  socket.on('join_game', ({ gameId, userId }) => {
    socket.join(gameId);
    io.to(gameId).emit('player_joined', { userId, message: `${userId} a rejoint la partie.` });
  });

  socket.on('player_move', ({ gameId, moveData }) => {
    socket.to(gameId).emit('opponent_move', moveData);
  });

  socket.on('place_bet', ({ userId, gameType, stakeGNF, selection }) => {
    const user = users.get(userId || 'user_123');
    if (!user || user.balanceGNF < stakeGNF) {
      socket.emit('bet_result', { success: false, error: 'Solde insuffisant' });
      return;
    }

    user.balanceGNF -= stakeGNF;
    const isWin = Math.random() < 0.35;
    const multiplier = gameType === 'roulette' ? 2 : (gameType === 'race' ? 5 : 3);
    const winAmount = isWin ? stakeGNF * multiplier : 0;
    user.balanceGNF += winAmount;

    socket.emit('bet_result', {
      success: true,
      isWin,
      winAmount,
      newBalanceGNF: user.balanceGNF
    });
  });

  socket.on('disconnect', () => {
    console.log(`Client disconnected: ${socket.id}`);
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`WinnerLife Guinée Authoritative Backend running on port ${PORT}`);
});
