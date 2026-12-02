# WinnerLife Backend (Node.js & Socket.io)

This backend serves as the authoritative game server for **WinnerLife Guinée**, handling:
1. **Wallet & GNF Transactions**: Managing player balances, entry fees (10,000 GNF for 32-player tournaments).
2. **Real-Time Multiplayer (Socket.io)**: Authoritative state sync for 3D Checkers (Dames) and 3D Chess (Échecs).
3. **Server-Side RNG & Betting**: Secure calculation for Roulette, Casino, Formule 1, Moto GP, and Jockeys bets.

## How to Run

1. Make sure you have Node.js installed.
2. Open terminal in the `backend` folder:
   ```bash
   npm install
   npm start
   ```
3. Server runs on `http://localhost:3000`.
