# Version 0.7.4

Correctifs de sécurité issus de l'audit du 2026-12-10. Agent Virtua 0.2.1.

Connexion au serveur
- Plus aucun repli automatique de HTTPS vers HTTP : si le serveur ne répond
  qu'en clair, le message le dit et il faut taper http:// soi-même. Une
  adresse https:// enregistrée n'est jamais réécrite en http://.
- Une adresse http:// explicite (hors boucle locale) affiche un avertissement
  sur la page de connexion : mot de passe et jetons passent en clair.
- La page de connexion n'est plus pré-remplie avec une adresse de serveur.

VM locales (macOS et Linux)
- Les canaux de contrôle des VM (QMP, agent invité QEMU, Agent Virtua, VNC)
  ne sont plus des ports TCP 127.0.0.1 sans authentification, mais des
  sockets Unix dans un dossier privé (0700). Windows garde la boucle locale.
- Le mot de passe SPICE n'apparaît plus sur la ligne de commande de QEMU
  (fichier secret 0600).

Modèles importés
- Le disque doit être un chemin relatif dans l'archive et un qcow2 autonome
  (sans fichier de base ni fichier de données externe).

Mode Unifié
- La liste des applications de l'invité est validée (plus de caractères de
  contrôle ni d'options FreeRDP injectées).
- FreeRDP partage ~/VirtuaShare (0700) au lieu de tout le dossier personnel.
- L'installateur de l'Agent Virtua est déposé sous Program Files et son
  SHA-256 est vérifié avant de s'exécuter en SYSTEM.

Agent Virtua 0.2.1
- Le tube de l'assistant de session n'est ouvert qu'à l'utilisateur et au
  processus de l'assistant.
