# Correctifs de sécurité — audit du 2026-12-10 (Virtua ≤ 0.8.17)

- **Date** : 2026-12-10
- **Gravité** : critique (élévation de privilèges d'un compte non administrateur
  jusqu'à root sur l'hôte ; déni de service sans authentification)
- **Corrigé dans** : AuxiNux Virtua **0.8.18**
- **Action** : mettre à jour tous les hôtes (`apt update && apt upgrade`).

Les failles ci-dessous concernent surtout les installations où des comptes
**non administrateurs** existent, ou dont le port de l'interface est joignable
depuis Internet.

---

## 1. Élévation de privilèges (compte non administrateur → root)

| Faille | Correctif |
|---|---|
| `POST /api/nodes/<nœud>/host/console-ticket` n'exigeait que la section « datacenter » : shell root de l'hôte | Réservé aux administrateurs ; le rôle est revérifié à l'ouverture de la console (compte suspendu, supprimé ou rétrogradé entre-temps → refus) |
| `GET /api/nodes` renvoyait le jeton de nœud (accès à toutes les routes `/api/internal`) | Le jeton n'est plus jamais sérialisé (`hasAuthToken` à la place) |
| `GET /api/settings` renvoyait les secrets (jeton de nœud, secret Desktop, SMTP, Twilio) | Secrets retirés des réponses et ignorés par le `PUT` générique |
| Docker Compose / prune / volumes / réseaux / suppression d'images : simple connexion suffisante | Administrateurs seulement |
| `ipv4`, `ipv4Gateway`, pont, MAC LXC non validés : une fin de ligne ajoutait une ligne à la config LXC (`lxc.hook.*`) | Formats stricts dans les schémas **et** dans le runner ; tout caractère de contrôle refusé |
| Restauration de sauvegarde : nom et champs insérés tels quels (chemins, XML libvirt, config LXC), sans droit de création ni quota | Schéma strict, validation dans le runner, droit de création + quota vérifiés |
| Création de VM avec `existingPath` arbitraire (fichier de l'hôte repris par libvirt-qemu puis supprimé avec la VM) | Le disque doit être une image dans un pool de stockage, non utilisée par une autre machine |

**Recommandation** : si des comptes non administrateurs existaient, considérez
que le jeton de nœud a pu être lu ; vérifiez le journal d'audit.

## 2. Déni de service sans authentification

- Une requête d'upgrade WebSocket avec une URL invalide arrêtait l'API (et le
  VDM). Corrigé ; une trame WebSocket mal formée ne peut plus non plus arrêter
  le processus. Une erreur isolée est journalisée sans arrêter le service ;
  une rafale d'erreurs provoque un redémarrage propre par systemd.
- Sessions conservées en mémoire sans limite : chaque requête sans cookie en
  créait une. Les sessions anonymes expirent après 30 min et sont évincées en
  premier ; une session connectée n'est jamais évincée par un afflux anonyme.
- `trustProxy: true` : n'importe quel client choisissait son adresse via
  `X-Forwarded-For` et contournait les limites de tentatives de connexion.
  Seul un proxy local est désormais cru (`AUXINUX_TRUST_PROXY` pour un proxy
  distant).

## 3. Verrouillage de l'administrateur

- Le verrouillage après 10 mots de passe erronés bloquait **tout le compte** :
  un inconnu pouvait bloquer l'administrateur. Il ne vise plus que le couple
  (compte, adresse IP).
- Protection anti-abus du pare-feu (0.8.17) : les seuils de débit sur SSH et
  l'interface web, ainsi que la détection de balayage, pouvaient être
  déclenchés par des paquets à adresse source falsifiée. Ils sont supprimés ;
  les bannissements reposent sur des échecs de connexion réels et ne ferment
  qu'une porte à la fois (SSH **ou** web), jamais les deux.
- Nouvelle installation : le compte `admin / admin123` est remplacé par un mot
  de passe aléatoire lisible en root
  (`/var/lib/auxinuxvirtual/initial-admin-password`, mode 0600).

## 4. Garanties vérifiées (banc de test noyau réel, `firewall-netns.sh`, 58/58)

- 120 connexions rapides sur SSH et l'interface depuis une même IP : toutes
  acceptées, aucun bannissement.
- Bannissement SSH : l'interface web reste joignable depuis cette IP, et
  inversement.
- Aucun bannissement web tant que SSH est fermé dans le pare-feu.
- Adresse d'une connexion administrateur réussie et sources de confiance :
  jamais bannies.
- Port SSH déplacé (2222) : détecté et ouvert par le chien de garde, jamais
  refermé par un Resync.
- État 0.8.16 rechargé correctement ; Resync, redémarrage et retour arrière
  conservent les bannissements.
