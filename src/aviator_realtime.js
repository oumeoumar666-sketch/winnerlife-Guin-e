'use strict';

// Diffusion temps réel d'Aviator.
//
// Le moteur reste la seule source de vérité : ce module ne calcule aucun gain
// et ne lit aucun pari envoyé par le client. Il abonne les sockets à une salle
// commune puis pousse un état *personnalisé* (son propre pari, son solde) à
// chaque spectateur. Les mises et encaissements passent toujours par l'API
// HTTP, qui prévient le hub après une écriture réussie.

const AVIATOR_ROOM = 'aviator';

function createAviatorRealtime({ io, engine, store, logger = console }) {
  if (!io) throw new TypeError('createAviatorRealtime : io requis');
  if (!engine) throw new TypeError('createAviatorRealtime : engine requis');

  let disposed = false;
  // Les diffusions sont enchaînées : un état plus récent ne peut pas être
  // livré avant un état plus ancien (mise puis encaissement, par exemple).
  let queue = Promise.resolve();

  async function stateFor(userId, now) {
    let balanceGNF = null;
    if (userId) {
      try {
        balanceGNF = await store.getWallet(userId);
      } catch (error) {
        logger.error('[aviator] solde temps réel :', error);
      }
    }
    return {
      ...engine.snapshot(now, userId),
      balanceGNF,
    };
  }

  async function sendState(reason) {
    if (disposed) return;
    let sockets;
    try {
      sockets = await io.in(AVIATOR_ROOM).fetchSockets();
    } catch (error) {
      logger.error('[aviator] lecture de la salle :', error);
      return;
    }
    if (!sockets || sockets.length === 0) return;

    const now = engine.now();
    const balances = new Map();
    for (const socket of sockets) {
      const userId = socket.data?.userId ?? null;
      let balanceGNF = null;
      if (userId) {
        if (!balances.has(userId)) {
          try {
            balances.set(userId, await store.getWallet(userId));
          } catch (error) {
            logger.error('[aviator] solde temps réel :', error);
            balances.set(userId, null);
          }
        }
        balanceGNF = balances.get(userId);
      }
      try {
        socket.emit('aviator_state', {
          ...engine.snapshot(now, userId),
          balanceGNF,
          reason,
        });
      } catch (error) {
        logger.error('[aviator] envoi état :', error);
      }
    }
  }

  /** Diffuse l'état courant à la salle Aviator. */
  function publish(payload = null) {
    if (disposed) return Promise.resolve();
    const reason =
      typeof payload === 'string'
        ? payload
        : typeof payload?.reason === 'string'
          ? payload.reason
          : 'update';
    queue = queue
      .then(() => sendState(reason))
      .catch((error) => {
        logger.error('[aviator] diffusion temps réel :', error);
      });
    return queue;
  }

  const onConnection = (socket) => {
    const reply = (ack, payload) => {
      if (typeof ack === 'function') ack(payload);
    };

    // S'abonner ne demande pas de jeton : l'état public (manche, crashs,
    // paris) est visible par tous. Sans jeton, aucun solde ni pari personnel
    // n'est ajouté. Le middleware de `realtime.js` a déjà posé `userId` quand
    // le jeton est valide.
    socket.on('aviator_subscribe', async (payload = {}, ack) => {
      try {
        socket.join(AVIATOR_ROOM);
        const userId = socket.data?.userId ?? null;
        const state = await stateFor(userId, engine.now());
        socket.emit('aviator_state', state);
        reply(ack, { success: true });
      } catch (error) {
        logger.error('[aviator] abonnement :', error);
        const message = 'Aviator est momentanément indisponible.';
        socket.emit('aviator_error', {
          code: 'aviator_unavailable',
          message,
        });
        reply(ack, {
          success: false,
          code: 'aviator_unavailable',
          message,
        });
      }
    });

    socket.on('aviator_unsubscribe', (payload = {}, ack) => {
      socket.leave(AVIATOR_ROOM);
      reply(ack, { success: true });
    });
  };

  io.on('connection', onConnection);

  return {
    publish,
    dispose() {
      disposed = true;
      io.off?.('connection', onConnection);
    },
  };
}

module.exports = { AVIATOR_ROOM, createAviatorRealtime };
