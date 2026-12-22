"""Service Python d'IA autonome WinnerLife.

Le service lit des sources publiques de football (ESPN), prépare les matchs à
venir, pousse les scores en direct et règle les matchs terminés via les routes
d'administration du backend Node. Il ne touche jamais directement aux soldes :
le backend reste la seule autorité sur les cotes figées, les mises et les
gains.
"""

__version__ = "1.0.0"
