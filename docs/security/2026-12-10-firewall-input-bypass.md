# Rapport technique — contournement du pare-feu de l'hôte (Virtua ≤ 0.8.15)

- **Date** : 2026-12-10
- **Gravité** : critique (exposition publique non autorisée de ports de l'hôte,
  déni de service effectif)
- **Corrigé dans** : AuxiNux Virtua **0.8.16**
- **Composants** : Virtua (installeur, runner, API, interface web) ; VirtuaOS
  (pare-feu de base, recommandations en §7)

---

## 1. Constat

Sur un hôte VirtuaOS intégrant Virtua, la chaîne `INPUT` contenait :

```
-P INPUT ACCEPT
-A INPUT -p tcp -m tcp --dport 3389 -j ACCEPT
-A INPUT -p tcp -m tcp --dport 443 -j ACCEPT
-A INPUT -p tcp -m tcp --dport 80 -j ACCEPT
-A INPUT -p tcp -m tcp --dport 8441 -j ACCEPT
-A INPUT -j AUXINUX_INPUT
```

`AUXINUX_INPUT` (pare-feu Virtua) se termine par `-j DROP`, mais les quatre
ACCEPT sont évalués avant : le paquet est accepté et n'atteint jamais la
politique Virtua. Le port 3389 était public sans aucune règle visible dans
l'interface. Des connexions automatisées massives sur 3389 ont multiplié les
processus xrdp, saturé le stockage et fait monter la charge à 17,19 (1,28
après blocage manuel), jusqu'au plantage.

## 2. Cause exacte

### 2.1 Qui crée les règles, et quand — `INSTALL/install.sh`

Fonction `configure_firewall()` (branche « pas d'ufw »), versions ≤ 0.8.15 :

```bash
iptables -C INPUT -p tcp --dport "${AUXINUX_PORT}" -j ACCEPT \
    || iptables -I INPUT -p tcp --dport "${AUXINUX_PORT}" -j ACCEPT
iptables -C INPUT -p tcp --dport 80   -j ACCEPT || iptables -I INPUT -p tcp --dport 80   -j ACCEPT
iptables -C INPUT -p tcp --dport 443  -j ACCEPT || iptables -I INPUT -p tcp --dport 443  -j ACCEPT
iptables -C INPUT -p tcp --dport 3389 -j ACCEPT || iptables -I INPUT -p tcp --dport 3389 -j ACCEPT
```

`-I INPUT` sans numéro insère en position 1 : l'ordre d'insertion
8441 → 80 → 443 → 3389 produit exactement l'ordre constaté
3389 / 443 / 80 / 8441 (signature reproduite à l'identique par le test T0).

Cette fonction s'exécute :

- à la première installation (`apt install auxinux-virtua`) ;
- **à chaque mise à jour du paquet** : `postinst` → `auxinux-virtua-setup.service`
  → `run-setup.sh` → `install.sh -update` → `main()` → `configure_firewall`.

### 2.2 Pourquoi la politique Virtua ne reprenait jamais la main — runner

`apps/runner/src/handlers/network.ts` (≤ 0.8.15) :

```ts
async function ensureJump(table, parent, chain) {
  const exists = await iptablesTry(table, "-C", parent, "-j", chain);
  if (!exists) await iptables(table, "-I", parent, "1", "-j", chain);
}
```

Le saut n'est inséré en tête que s'il **n'existe pas**. Séquence fatale :

1. l'admin active le pare-feu → saut `AUXINUX_INPUT` en position 1 (correct) ;
2. `apt upgrade` → l'installeur insère ses 4 ACCEPT **au-dessus** ;
3. l'API redémarre → `syncFirewallState()` → `ensureJump` voit que le saut
   existe et ne fait rien. « Resync » idem. La politique est contournée pour
   toujours.

### 2.3 Facteurs aggravants

| Facteur | Effet |
|---|---|
| Aucune règle `ip6tables` | Tout l'hôte ouvert en IPv6 (test T0b) |
| Service `xrdp` de Debian actif sur 3389 | Paquet installé par `install_optional_packages … xrdp`, service jamais désactivé alors que Virtua utilise ses propres passerelles `virtua-rdp@<vm>` (3390-3489). Connexion PAM pour tout compte de l'hôte, un processus par tentative |
| Interface « Protected ports: 8441, 22 » codé en dur, badge « Ready » pour toute règle active | L'interface décrivait la base de données, pas le noyau |
| `AUXINUX_FORWARD` : ACCEPT `RELATED,ESTABLISHED` global en tête de FORWARD | Contournait les règles FORWARD de Docker/libvirt pour tout flux établi |
| Pas de persistance au démarrage | Hôte ouvert entre le boot et le démarrage de l'API |
| Base VirtuaOS (`virtuaos-firewall`) | Ouvre 80, 443 et 3390:3489 à tous, invisible dans Virtua (§7) |

### 2.4 Responsabilité

- **Virtua** : cause directe (installeur) et cause de persistance (runner).
- **VirtuaOS** : pas à l'origine des 4 règles (sa base ajoute `VIRTUAOS-INPUT`
  **en fin** d'INPUT et n'ouvre pas 3389) ; la politique `-P INPUT ACCEPT`
  constatée montre que sa base n'était pas active sur cet hôte. Elle expose en
  revanche 80/443/3390-3489 sans que Virtua les affiche — à corriger côté
  VirtuaOS (§7).

## 3. Nouvelle architecture (0.8.16)

```
                       hook input (IPv4 + IPv6)
 ┌───────────────────────────────────────────────────────────────────────┐
 │ table inet auxinux_virtua / chain input  — policy DROP   (Virtua)     │ ← refus par défaut,
 │   established, invalid→drop, lo, icmp/icmpv6, DHCP client             │   non contournable
 │   ponts invités (virbr*, lxcbr*, vnet-*) : DHCP/DNS seulement         │
 │   interfaces de confiance (ex. wt0)       SSH        interface web    │
 │   règles explicites (virtua:rule:<id>, virtua:auto:…)                 │
 │   counter drop "virtua:system:default-deny"                           │
 ├───────────────────────────────────────────────────────────────────────┤
 │ iptables/ip6tables filter INPUT (autres logiciels)                    │
 │   -A INPUT -j AUXINUX_INPUT   ← position 1, ACCEPT seulement + RETURN │ ← miroir Virtua
 │   LIBVIRT_INP, NETBIRD…, ufw, fail2ban, VIRTUAOS-INPUT, …             │
 └───────────────────────────────────────────────────────────────────────┘
   Un paquet doit être accepté par TOUTES les chaînes de base : un ACCEPT
   tiers ne compense jamais le DROP de la table Virtua.

 FORWARD (IPv4) : AUXINUX_FORWARD (position 1, cible uniquement) + nat
 AUXINUX_PREROUTING/AUXINUX_OUTPUT (DNAT). Les VM/LXC/Docker routés par
 l'hôte ne sont pas filtrés par les règles INPUT de l'hôte.
```

Choix de conception :

- **nftables natif pour le refus** : seule façon de garantir qu'aucune règle
  tierce, quel que soit son ordre ou sa priorité, ne rouvre un port. Une table
  `inet` couvre IPv4 et IPv6 en une seule politique.
- **Miroir iptables d'acceptation** : sans lui, une politique DROP tierce
  (base VirtuaOS, règles de l'admin) rendrait les règles Virtua inopérantes
  (intersection des politiques). Il n'élargit rien : la table nft s'applique
  toujours.
- **FORWARD reste en iptables** : il doit franchir la politique FORWARD DROP
  posée par Docker, ce que seul un ACCEPT iptables peut faire.
- **Étiquettes** `virtua:<type>:<clé>` sur chaque règle : l'état affiché est
  relu dans le noyau.

## 4. Fichiers modifiés

| Fichier | Modification |
|---|---|
| `apps/runner/src/handlers/firewall.ts` (nouveau) | Générateur pur (nft, iptables-restore), validation stricte des entrées, garde-fous d'accès admin, application atomique + vérification + retour arrière, confirmation/rollback (minuterie interne + `systemd-run`), persistance (`/var/lib/auxinuxvirtual/firewall/`), unité `auxinux-virtua-firewall.service`, migration unique des règles héritées, statut relu du noyau, chien de garde |
| `apps/runner/src/handlers/network.ts` | Ancienne implémentation iptables supprimée ; délégation au module |
| `apps/runner/src/runner.ts` | Démarrage du chien de garde |
| `apps/runner/src/handlers/system.ts` | Contrôle de santé « SSH protégé » lu dans la table nft |
| `apps/api/src/server.ts` | Ports web toujours autorisés (8441, 443/80 si HTTPS), synchro sérialisée, changements confirmés avec annulation en base, `POST /api/firewall/confirm`, statut fidèle, ouverture temporaire du port 80 pour ACME HTTP-01, réconciliation périodique |
| `apps/api/src/firewallState.ts` (nouveau) | Correspondance règle ↔ noyau (« appliquée / NON appliquée / inactive »), ports réellement ouverts |
| `apps/api/src/db.ts` | Pare-feu activé par défaut sur une **nouvelle** base seulement |
| `packages/shared/src/{types,schemas}/firewall.ts` | Statut enrichi, sources IPv6, interfaces de confiance, schéma de confirmation |
| `apps/ui/src/components/firewall/FirewallRulesPanel.tsx` | Statut noyau, état par règle, règles effectives + compteurs, règles tierces, journal de migration, interfaces de confiance, confirmation automatique |
| `INSTALL/install.sh` | `configure_firewall` n'ouvre plus rien ; nettoyage des règles ufw héritées ; `disable_system_xrdp_once` |
| `apps/runner/src/handlers/firewall.test.ts`, `apps/api/src/firewallState.test.ts` (nouveaux) | Tests unitaires |
| `apps/runner/test/firewall-netns.{sh,mts}` (nouveaux) | Tests d'intégration sur noyau réel |
| `CHANGELOG.md`, `apps/ui/src/pages/AboutPage.tsx` | Notes de version |

## 5. Résultats des tests

### 5.1 Intégration sur noyau réel — `apps/runner/test/firewall-netns.sh`

Exécuté sans root dans `unshare -rn` (namespaces réseau jetables) avec
nftables 1.1.3 et iptables-nft de Debian 13 ; trois namespaces : « Internet »
(10.99.0.2 / fd99::2), « hôte » (10.99.0.1 / fd99::1), « VM » (10.99.1.2).
Connexions TCP réelles. Chaînes Docker (DOCKER-USER, DOCKER-FORWARD, FORWARD
DROP, nat DOCKER), libvirt (LIBVIRT_INP) et NetBird (table nft `ip netbird`)
simulées. **Aucune règle n'a été appliquée au pare-feu de la machine de
développement ni d'aucun serveur.**

```
PASS T0  reported bug reproduced: 3389/80/443 reachable despite AUXINUX_INPUT DROP (IPv4)
PASS T0b pre-0.8.16: IPv6 had no protection at all
PASS T1  apply succeeds (validated with nft -c / iptables-restore --test, then atomic load)
PASS T1a only allowed ports reachable (IPv4 + IPv6): 22, 8441, 5000 open; 80/443/3389/8081 + disabled rule 5003 closed
PASS T1b source-restricted rules: 5001 (other IPv4 source) closed; 5002 open in IPv6 only
PASS T1c IPv4 rule for 5002 not created (IPv6-only source)
PASS T1d VM port forward works through Docker's FORWARD DROP policy (B → host:8080 → guest:80)
PASS T1e legacy installer ACCEPT rules removed (one-shot migration, logged)
PASS T1f AUXINUX_INPUT mirror is first in INPUT (IPv4 + IPv6) and never drops
PASS T1g third-party chains untouched (DOCKER-USER, DOCKER-FORWARD, LIBVIRT_INP, nat DOCKER, FORWARD policy, nft table netbird)
PASS T2  ACCEPTs inserted before every chain (iptables, ip6tables, other nft table at priority -300) cannot open 3389/443
PASS T3a status reads the kernel: enforced, in sync, IPv4+IPv6
PASS T3b every reachable port has an effective rule; disabled rule absent
PASS T3c forward rule reported as applied
PASS T3d third-party ACCEPT 3389 listed and flagged
PASS T3e default-deny counter counts the dropped probes
PASS T3f UI ↔ kernel: no open port is hidden from the UI; every enabled rule shown as applied
PASS T4a Resync x2: identical kernel ruleset (nft + iptables + ip6tables)
PASS T4b Resync does not delete third-party rules after the one-shot migration
PASS T4c …and that third-party ACCEPT still does not open the port
PASS T5a boot ruleset + systemd unit written
PASS T5b simulated reboot: no rule at all before the boot unit runs (3389 open)
PASS T5c boot unit alone restores default-deny before the API starts
PASS T5d API startup sync restores mirror + forwards
PASS T5e table removed behind Virtua's back → port exposed
PASS T5f watchdog reloads the persisted ruleset
PASS T6a risky change applied with a confirmation deadline
PASS T6b backup rollback armed through systemd-run
PASS T6c not confirmed → previous rules restored automatically (SSH reachable again)
PASS T6d late confirmation is refused and reports the rollback
PASS T6e the unconfirmed change never reached the boot ruleset
PASS T6f confirmed change is kept and persisted
PASS T7  injection attempts rejected, kernel unchanged
PASS T8  config without web ports: 8441 still allowed (invariant)
PASS T9  install.sh configure_firewall (run on every apt upgrade) adds no INPUT rule
PASS T9b after update: still closed
PASS T10 disabled: deny table and forward chains removed, mirror keeps only the web UI, boot file removed
PASS T10b third-party chains still untouched at the end

38/38 checks passed
```

Correspondance avec les exigences de validation :

| Exigence | Tests |
|---|---|
| Blocage des ports non autorisés | T1a, T1b, T1c, T8 |
| Impossibilité de contourner | T2, T4c, T7 |
| Cohérence interface ↔ règles effectives | T3a–T3f (+ `firewallState.test.ts`) |
| Persistance | T5a–T5f, T6e |
| Compatibilité services tiers | T1d, T1g, T4b, T10b |
| Conservation des accès administratifs | T1a (22, 8441), T6a–T6f, T8 |
| Pas de régression après Resync / redémarrage / mise à jour | T4a, T5c–T5d, T9, T9b |

### 5.2 Tests unitaires

- `apps/runner/src/handlers/firewall.test.ts` : 30 tests (génération nft,
  refus par défaut, sources par famille, ponts invités, garde-fous d'accès
  admin, rejet des injections, miroir sans DROP, FORWARD ciblé, reconnaissance
  exacte des règles de l'incident, analyse d'un listing nft réel, unité de
  démarrage).
- `apps/api/src/firewallState.test.ts` : 4 tests (état par règle, jamais
  « appliquée » si le pare-feu n'est pas en vigueur, ports réellement ouverts).
- Suites existantes : voir §5.3.

### 5.3 Suites complètes et build

`npm run build` (tous les workspaces) : OK. `npm test` : toutes les suites
vertes — shared 131, api 78 (dont 4 nouveaux), runner 202 + 1 ignoré
(dont 30 nouveaux), vdm 47, vdm-ui 56. Typecheck `tsc --noEmit` de api,
runner, ui : OK.

## 6. Compatibilité

| Composant | Comportement |
|---|---|
| Debian 13 autonome | nftables (déjà installé par l'installeur), iptables-nft ou legacy indifféremment |
| VirtuaOS | Coexiste avec `VIRTUAOS-INPUT` : les règles Virtua passent la politique DROP de base grâce au miroir ; la table Virtua reste prioritaire en refus |
| Docker | Ports publiés = DNAT → FORWARD, non concernés par INPUT ; chaînes `DOCKER*` jamais touchées ; ports publiés en IPv6 via docker-proxy autorisés par les règles auto existantes |
| libvirt | `LIBVIRT_*` et tables nft `libvirt_*` jamais touchées ; DHCP/DNS des réseaux NAT autorisés sur `virbr*` / `vnet-*` |
| LXC | DHCP/DNS sur `lxcbr*` |
| NetBird | Table/chaînes NetBird intactes ; le trafic `wt0` vers l'hôte suit la politique Virtua (SSH + web), ou est entièrement autorisé si `wt0` est déclaré interface de confiance |
| ufw / fail2ban | Intacts ; un bannissement fail2ban (DROP) reste effectif quelle que soit sa table |
| `nftables.service` | `flush ruleset` à son arrêt/redémarrage : l'unité Virtua suit (`PartOf`, `ReloadPropagatedFrom`) + chien de garde |

Limites connues (inchangées) : redirections de ports IPv4 uniquement ;
SPICE direct via fichier `.vv` (`remote-viewer` → port SPICE de l'hôte) exige
une règle explicite quand le pare-feu est actif (les consoles du navigateur
passent par l'API).

## 7. Corrections à transmettre à l'agent de développement VirtuaOS

Dépôt : `VirtuaOS/` — fichiers `livecd/includes.chroot/usr/local/sbin/virtuaos-firewall`,
`livecd/hooks/normal/0450-firewall.hook.chroot`,
`releases/1.0.4/etc/virtuaos/firewall.conf.dist`.

1. **Ne plus ouvrir publiquement 80, 443 et 3390:3489 par défaut.**
   `ALLOW_TCP="22 80 443 8441 3390:3489"` → `ALLOW_TCP="22 8441"`.
   Virtua 0.8.16 ouvre lui-même 443/80 quand son HTTPS est actif et chaque
   port RDP de VM par une règle explicite visible dans l'interface ; la plage
   3390:3489 ouverte d'office exposait toute console préparée sans que
   l'interface Virtua le montre.
2. **Ne plus faire confiance aux ponts invités sur tous les ports.**
   `TRUSTED_IFACES="virbr+ lxcbr+ docker0 br-+"` donne aux VM/conteneurs un
   accès complet aux services de l'hôte. Remplacer par des règles DHCP/DNS
   (`-i virbr+ -p udp -m multiport --dports 53,67`, `-p tcp --dport 53`), comme
   Virtua.
3. **Mettre à jour le commentaire de coexistence** de `virtuaos-firewall` :
   `AUXINUX_INPUT` ne contient plus de DROP (miroir d'acceptation seulement,
   placé en tête) ; le refus Virtua est la table nftables `inet auxinux_virtua`.
   Garder `VIRTUAOS-INPUT` **ajouté en fin** d'INPUT (`-A`) ; ne jamais
   l'insérer en tête.
4. **Migration des hôtes VirtuaOS existants** (paquet/hook de mise à jour
   1.0.5) :
   - retirer de `/etc/iptables/rules.v4` les lignes exactes
     `-A INPUT -p tcp -m tcp --dport (3389|80|443|8441) -j ACCEPT` si un
     `netfilter-persistent save` les y a figées, puis régénérer avec
     `virtuaos-firewall write` et appliquer `virtuaos-firewall apply` ;
   - réécrire `/etc/virtuaos/firewall.conf` s'il est identique au défaut
     d'origine (sinon le laisser et avertir) ;
   - vérifier que la politique INPUT est bien DROP en IPv4 et IPv6 après
     `netfilter-persistent reload` (l'hôte de l'incident était en
     `-P INPUT ACCEPT` : base absente ou jamais chargée).
5. **Ne jamais appeler `netfilter-persistent save`** depuis un script
   VirtuaOS : il figerait les chaînes dynamiques de Docker et de Virtua.
   `rules.v4/v6` doivent rester générés uniquement par `virtuaos-firewall`.
6. **Ne pas activer `nftables.service`** avec le `/etc/nftables.conf` de Debian
   (`flush ruleset` efface Docker, libvirt et les règles de base) ; si c'est
   nécessaire, retirer `flush ruleset` de ce fichier.
7. **Installeur VirtuaOS** : le pare-feu Virtua est désormais activé par défaut
   sur une nouvelle base de données ; garder le paquet `nftables` dans
   `00-base.list.chroot` (déjà présent) et ne rien ajouter qui ouvre des
   ports dans INPUT.
8. **Vérification à ajouter** à `virtuaos-status` : afficher
   `nft list chain inet auxinux_virtua input | head -3` et signaler toute
   règle `-j ACCEPT` avec `--dport` placée avant `-j AUXINUX_INPUT`.

## 8. Actions recommandées sur l'hôte touché

1. `apt update && apt upgrade` (Virtua 0.8.16).
2. Page **Réseau → Pare-feu** : vérifier « Enforced — default deny (IPv4 + IPv6) »
   et « Kernel matches configuration » ; lire le journal de migration.
3. Si l'hôte avait le pare-feu désactivé : l'activer (l'interface web et SSH
   restent toujours accessibles ; sans confirmation, retour arrière en 45 s).
4. Vérifier que `xrdp.service` est désactivé (`systemctl is-enabled xrdp`).
5. Contrôler les journaux d'authentification de la période d'exposition
   (`journalctl -u xrdp -u xrdp-sesman`, `lastb`) : les tentatives xrdp
   passaient par PAM avec les comptes de l'hôte.

## 9. Complément 0.8.17 — protection anti-abus

Ajoutée à la même table `inet auxinux_virtua`, donc soumise aux mêmes
garanties (application atomique, vérification noyau, confirmation 45 s,
rechargement au démarrage, surveillance).

```
input (policy drop)
  ct state established,related accept
  iif lo accept
  jump protect                     ← avant toute règle d'ouverture
  … ports autorisés …
  ct state new jump scan           ← juste avant le refus final
protect
  iifname <ponts invités / interfaces de confiance> return
  ip saddr @trust4 return          ← sources de confiance (réglage)
  ip saddr @login4 return          ← adresses ayant ouvert une session
  ip saddr @banned4 drop
  tcp dport { SSH, 3389-3489 }  add @brute4 { ip saddr limit rate over N/minute } → add @banned4, drop
                                add @flood4 { ip saddr limit rate over M/minute } → add @banned4, drop
  (seuls les paquets non « established » arrivent ici)
scan
  ip saddr . th dport ≠ @scanp4 → mémorise le couple ; plus de K ports fermés/min → add @banned4, drop
```

(même chose en IPv6 avec une clé /64.)

Points de conception :

- Les ensembles `banned*` et `login*` ainsi que les compteurs sont relus avant
  chaque application et réinjectés dans la nouvelle table : un Resync, une
  mise à jour ou un retour arrière ne libère personne et n'oublie pas
  l'administrateur.
- L'adresse prise en compte est le pair TCP vu par le noyau. Derrière un
  reverse proxy local, seul le dernier saut `X-Forwarded-For` (ajouté par ce
  proxy) est utilisé : les sauts précédents sont fournis par le client.
- La détection de balayage compte des **ports fermés distincts** : des
  requêtes répétées vers un port ouvert ou fermé ne déclenchent rien.
- « Préparer RDP » ne remet plus `enabled = 1` ni `source_cidr = NULL` sur
  une règle RDP existante : la restriction choisie dans la page Pare-feu est
  conservée.

Tests : `apps/runner/test/firewall-netns.sh` (vrai noyau, namespaces
jetables) — 52/52, dont T11a-n : bannissement sur tous les ports, source de
confiance jamais bannie, exemption après connexion, débannissement par
connexion, balayage, URL mal tapée non bannie, IPv6 /64, persistance après
Resync et retour arrière, compteurs, refus de bannir loopback.

Pour VirtuaOS : rien à changer de plus que §7. Ne pas ajouter de fail2ban
sur 3389/22 en parallèle sans liste blanche : il ignorerait les exemptions
de Virtua.
