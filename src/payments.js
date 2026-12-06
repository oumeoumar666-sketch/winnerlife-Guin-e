'use strict';

// Instructions de paiement Mobile Money.
//
// Le serveur ne demande JAMAIS le code secret de l'opérateur : il fournit
// seulement le numéro marchand et le code USSD à composer. Le joueur valide
// son transfert dans l'interface Orange Money, puis revient saisir
// l'identifiant de la transaction. L'administrateur vérifie l'encaissement
// avant de créditer le portefeuille.

const ORANGE_MONEY = 'Orange Money';
const MTN_MONEY = 'MTN Mobile Money';

// Numéro marchand Orange Money utilisé par défaut. Il peut être remplacé par
// la variable d'environnement ORANGE_MERCHANT_NUMBER sans reconstruire l'API.
const DEFAULT_ORANGE_MERCHANT = '610828649';

// Un identifiant Orange Money contient des lettres, des chiffres et parfois
// des séparateurs. On refuse les espaces, les symboles et les valeurs trop
// courtes pour éviter les références fantaisistes.
const REFERENCE_RE = /^[A-Z0-9][A-Z0-9._-]{3,63}$/;

function cleanMerchantNumber(value) {
  const digits = String(value ?? '').replace(/[^0-9]/g, '');
  return /^[0-9]{6,15}$/.test(digits) ? digits : null;
}

function orangeMerchantNumber() {
  return cleanMerchantNumber(
    process.env.ORANGE_MERCHANT_NUMBER || DEFAULT_ORANGE_MERCHANT,
  );
}

function mtnMerchantNumber() {
  return cleanMerchantNumber(process.env.MTN_MERCHANT_NUMBER);
}

/** Configuration publique : aucun secret, uniquement les numéros marchands. */
function publicPaymentConfig() {
  return {
    operators: [
      {
        name: ORANGE_MONEY,
        key: 'orange_money',
        merchantNumber: orangeMerchantNumber(),
        ussdAvailable: Boolean(orangeMerchantNumber()),
      },
      {
        name: MTN_MONEY,
        key: 'mtn_momo',
        merchantNumber: mtnMerchantNumber(),
        ussdAvailable: false,
      },
    ],
    referenceRequired: true,
    secretCodeNotice:
      'Ne saisissez jamais votre code secret Mobile Money dans WinnerLife.',
  };
}

/**
 * Instructions renvoyées avec un dépôt en attente.
 *
 * Le code USSD est calculé côté serveur à partir du numéro marchand configuré
 * et du montant : l'application ne peut pas substituer un autre destinataire.
 */
function depositInstructions({ operator, amountGNF }) {
  const amount = Number(amountGNF);
  const name = String(operator ?? '').trim();
  const orange = orangeMerchantNumber();
  const mtn = mtnMerchantNumber();

  if (name === ORANGE_MONEY || name.toLowerCase() === 'orange_money') {
    if (orange) {
      const ussdCode = `*144*1*1*${orange}*${amount}#`;
      return {
        operator: ORANGE_MONEY,
        available: true,
        merchantNumber: orange,
        ussdCode,
        referenceRequired: true,
        instructions: [
          `Composez ${ussdCode} sur votre téléphone.`,
          `Validez le transfert de ${amount} GNF vers le ${orange}.`,
          'Revenez dans WinnerLife et saisissez l’identifiant de la transaction indiqué dans le SMS Orange Money.',
          'Ne saisissez jamais votre code secret dans WinnerLife : il se saisit uniquement dans l’écran Orange Money.',
        ],
      };
    }
  }

  if (name === MTN_MONEY || name.toLowerCase() === 'mtn_momo') {
    return {
      operator: MTN_MONEY,
      available: false,
      merchantNumber: mtn,
      ussdCode: null,
      referenceRequired: true,
      instructions: [
        mtn
          ? `Effectuez le transfert vers le numéro marchand ${mtn}.`
          : 'Effectuez le transfert Mobile Money auprès de votre opérateur.',
        'Revenez dans WinnerLife et saisissez l’identifiant de la transaction.',
        'Un administrateur vérifiera l’encaissement avant de créditer votre compte.',
      ],
    };
  }

  return {
    operator: name || null,
    available: false,
    merchantNumber: null,
    ussdCode: null,
    referenceRequired: true,
    instructions: [
      'Effectuez le transfert Mobile Money auprès de votre opérateur.',
      'Revenez dans WinnerLife et saisissez l’identifiant de la transaction.',
      'Un administrateur vérifiera l’encaissement avant de créditer votre compte.',
    ],
  };
}

/** Normalise un identifiant de transaction, ou renvoie null s'il est invalide. */
function normalizePaymentReference(value) {
  const reference = String(value ?? '')
    .trim()
    .replace(/\s+/g, '')
    .toUpperCase();
  return REFERENCE_RE.test(reference) ? reference : null;
}

module.exports = {
  ORANGE_MONEY,
  MTN_MONEY,
  DEFAULT_ORANGE_MERCHANT,
  depositInstructions,
  publicPaymentConfig,
  normalizePaymentReference,
};
