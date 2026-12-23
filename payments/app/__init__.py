"""Service d'agrégation de paiements WinnerLife.

Le backend Node reste l'unique autorité du portefeuille. Ce service Python
orchestre les opérations Mobile Money (Orange Money via API officielle, ou
fournisseur sandbox de test), valide les paiements reçus par webhook signé ou
interrogation de statut, puis demande au backend de créditer, confirmer ou
rembourser la transaction.
"""

__version__ = "1.0.0"
