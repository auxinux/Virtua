# Changelog — AuxiNux Virtua

Les notes détaillées de chaque version (FR/EN) sont aussi dans l'interface
(page « À propos »). Ce fichier consigne en priorité les correctifs de sécurité.

## 0.8.17 — 2026-12-10 — Protection anti-abus (bannissement automatique par IP)

Complète le correctif 0.8.16. Activée par défaut dès que le pare-feu est actif.

- **Bannissement automatique** dans la table nftables `inet auxinux_virtua`
  (IPv4 par adresse, IPv6 par /64) :
  - force brute : plus de 15 nouvelles connexions/min sur SSH ou RDP
    (3389-3489 : XRDP de l'hôte et consoles RDP des VM) ;
  - inondation : plus de 300 nouvelles connexions/min sur n'importe quel port ouvert ;
  - balayage : plus de 15 ports **fermés** distincts/min (une URL mal tapée ne bannit pas).
  Bannissement d'une heure par défaut ; tous les seuils sont réglables.
- **L'administrateur n'est jamais bloqué** :
  - jamais comptées ni bannies : sources de confiance (liste blanche
    IPv4/IPv6/CIDR), interfaces de confiance (NetBird…), ponts des invités, localhost ;
  - une connexion réussie (web ou Desktop) exempte son adresse pendant
    7 jours (réglable) et lève un bannissement existant ;
  - l'API refuse de bannir l'adresse du navigateur qui fait la demande.
- Bannissements, exemptions et compteurs survivent à Resync, au redémarrage,
  à la mise à jour et au retour arrière automatique.
- Page Pare-feu : carte « Abuse protection » (seuils, liste blanche, IP
  bannies avec « Unban », bannissement manuel, compteurs, « votre IP »).
- Secours en console/SSH : `sudo virtua firewall status | bans | unban <ip> | trust <ip> [jours] | ban <ip> [minutes]`.
- **RDP des VM** : « Préparer RDP » ne rouvre plus une règle que
  l'administrateur a désactivée ou restreinte à une source (avant, il remettait
  `enabled = 1` et effaçait la source). Nouveaux réglages : ouverture
  automatique ou non, source par défaut des nouvelles règles RDP.

## 0.8.16 — 2026-12-10 — CORRECTIF DE SÉCURITÉ PRIORITAIRE (pare-feu de l'hôte)

**Gravité : critique. Mettre à jour tous les hôtes : `apt update && apt upgrade`.**

### Problème

Des ports de l'hôte étaient joignables depuis Internet alors que le pare-feu
Virtua était activé et que l'interface n'affichait aucune règle les autorisant.
Constaté sur un hôte VirtuaOS :

```
-P INPUT ACCEPT
-A INPUT -p tcp -m tcp --dport 3389 -j ACCEPT
-A INPUT -p tcp -m tcp --dport 443 -j ACCEPT
-A INPUT -p tcp -m tcp --dport 80 -j ACCEPT
-A INPUT -p tcp -m tcp --dport 8441 -j ACCEPT
-A INPUT -j AUXINUX_INPUT        ← la règle DROP finale arrive trop tard
```

Le port 3389 (service `xrdp` de la distribution, connexion PAM) a attiré des
connexions automatisées massives : un processus xrdp par tentative, forte
charge disque, charge système 17 → 1,3 après blocage manuel, puis plantage.

### Cause (Virtua)

1. `INSTALL/install.sh` (`configure_firewall`), exécuté à **chaque**
   installation et à **chaque** `apt upgrade` (postinst → service
   `auxinux-virtua-setup`), insérait en **tête** d'INPUT
   (`iptables -I INPUT`) des ACCEPT pour 8441, 80, 443 et 3389, sans
   l'accord de l'administrateur et sans les afficher.
2. Le runner (`ensureJump`) vérifiait seulement que le saut vers
   `AUXINUX_INPUT` existait, **jamais sa position** : après une mise à jour,
   les ACCEPT de l'installeur passaient avant la politique Virtua. Resync ne
   corrigeait rien.
3. Aucune protection IPv6 (seulement `iptables`).
4. Le paquet `xrdp`, installé pour les consoles RDP par VM, laissait actif
   le service système sur 3389, inutile à Virtua (qui lance ses propres
   passerelles `virtua-rdp@<vm>` sur 3390-3489).

### Correctif

- **Couche de refus nftables non contournable** : table `inet auxinux_virtua`,
  chaîne `input` en `policy drop`, IPv4 **et** IPv6. En netfilter, un paquet
  doit être accepté par *toutes* les chaînes de base d'un hook : un ACCEPT
  ajouté ailleurs (iptables, ip6tables, ufw, Docker, autre table nft, quelle
  que soit sa priorité) ne peut plus ouvrir un port que Virtua refuse.
- **Application atomique** : validation préalable (`nft -c`,
  `iptables-restore --test`), remplacement de la table en une seule
  transaction, relecture du noyau et retour arrière immédiat si l'état
  diffère, garde-fous refusant toute configuration sans le port de l'interface
  web, sans SSH (sauf fermeture explicite) ou sans refus par défaut.
- **Retour arrière automatique** : tout changement fait depuis la page
  Pare-feu doit être confirmé par le navigateur sous 45 s ; sinon le noyau
  (runner + minuterie `systemd-run` de secours) et la base (API) reviennent à
  l'état précédent. L'interface web et SSH ne peuvent jamais être retirés.
- **Miroir iptables d'acceptation seule** (`AUXINUX_INPUT`, forcé en
  position 1, IPv4 + IPv6, jamais de DROP) : les règles Virtua restent
  effectives derrière une politique DROP tierce (base VirtuaOS, règles admin).
- **FORWARD distinct d'INPUT** : les redirections vers VM/LXC restent dans
  `AUXINUX_FORWARD` / `AUXINUX_PREROUTING` / `AUXINUX_OUTPUT` (IPv4),
  désormais limitées à la cible (plus d'ACCEPT ESTABLISHED global).
- **Persistance** : `auxinux-virtua-firewall.service` recharge la table au
  démarrage avant le réseau (`Before=network-pre.target`), suit les
  redémarrages/rechargements de `nftables.service` ; un chien de garde
  (60 s) recharge la table si elle disparaît (`nft flush ruleset`, etc.).
- **Installeur** : n'ouvre plus aucun port. Avec ufw, seuls 8441/tcp et
  22/tcp sont garantis ; les règles ufw 80/443/3389 ajoutées par les
  anciennes versions (reconnues à leur commentaire) sont retirées.
- **xrdp système** désactivé une fois (`systemctl disable --now xrdp
  xrdp-sesman`, marqueur `/var/lib/auxinuxvirtual/.system-xrdp-disabled-0.8.16`) ;
  un administrateur qui le réactive est respecté, et 3389 reste fermé sans
  règle explicite.
- **Interface fidèle au noyau** : statut « appliqué / NON appliqué » par
  règle lu dans le noyau, liste des règles effectives et de leurs compteurs,
  règles tierces présentes dans INPUT (marquées « bloquée par Virtua » ou
  « EXPOSÉE »), écart configuration/noyau signalé, ports toujours autorisés
  affichés avec leur raison (8441, 443/80 si HTTPS actif, SSH).
- **Let's Encrypt HTTP-01** : le port 80 n'est ouvert que pendant le défi,
  puis refermé.
- **Interfaces de confiance** (ex. `wt0` pour NetBird) configurables ; ponts
  invités (`virbr*`, `lxcbr*`, `vnet-*`) limités à DHCP/DNS vers l'hôte.
- **Sources IPv6** acceptées dans les règles (`2001:db8::/32`).
- **Nouvelle installation** : pare-feu activé par défaut. Une installation
  existante garde son choix (aucune coupure de service à la mise à jour).

### Migration des installations existantes (automatique)

Au premier passage du runner 0.8.16 (démarrage de l'API) :

- les quatre ACCEPT exacts laissés par l'ancien installeur
  (`-A INPUT -p tcp -m tcp --dport {3389,80,443,<port API>} -j ACCEPT`) sont
  retirés **une seule fois** et consignés dans
  `/var/lib/auxinuxvirtual/firewall/migration-0.8.16.log` (visible dans
  l'interface) ; les règles semblables ajoutées ensuite par un administrateur
  ne sont plus jamais touchées ;
- l'ancienne chaîne `AUXINUX_INPUT` (avec DROP) est reconstruite en miroir
  d'acceptation et remise en tête d'INPUT ;
- si le pare-feu était activé, la table nftables est chargée et persistée.

Les chaînes de Docker, libvirt, NetBird, ufw, fail2ban et VirtuaOS ne sont
jamais modifiées ni supprimées.

### Vérification

- `apps/runner/src/handlers/firewall.test.ts` (30 tests),
  `apps/api/src/firewallState.test.ts` (4 tests).
- `apps/runner/test/firewall-netns.sh` : 38 contrôles sur un vrai noyau, dans
  des espaces de noms réseau jetables (aucun accès root, aucun impact sur le
  pare-feu de la machine) — reproduction de l'incident, ports bloqués/ouverts
  en IPv4 et IPv6, tentatives de contournement, redirection vers une VM
  derrière la politique FORWARD DROP de Docker, cohérence interface/noyau,
  Resync idempotent, redémarrage simulé, chien de garde, retour arrière,
  injection, mise à jour par l'installeur, désactivation.

Rapport technique complet : `docs/security/2026-12-10-firewall-input-bypass.md`.
