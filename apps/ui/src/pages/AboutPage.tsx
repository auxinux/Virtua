import { useTranslation } from "react-i18next";

/**
 * About page: developer credit, patch notes (since 0.1.0) and a short help
 * section. Long-form content is kept bilingual in-component and switched on the
 * active language so EN stays fully EN and FR fully FR.
 */
export default function AboutPage() {
  const { i18n } = useTranslation();
  const fr = (i18n.language ?? "EN").toUpperCase().startsWith("FR");
  const L = (en: string, frStr: string) => (fr ? frStr : en);

  const releases: Array<{ v: string; items: string[] }> = [
    {
      v: "0.10.0",
      items: fr
        ? [
            "VDM : nouvelle interface dans le style de Virtua, plus épurée, pensée pour plusieurs nœuds. Tableau de bord par nœud et vue d'ensemble de tous les stockages.",
            "VDM : clair ou sombre, français ou anglais, sur ordinateur, portable, tablette et téléphone.",
            "Les nœuds et les machines gardent le même ordre à chaque actualisation.",
            "VDM, détail d'une VM : les totaux de disque et de réseau n'étaient pas des débits ; ils sont maintenant affichés comme des totaux.",
            "Rappel : « apt upgrade » ne met pas le VDM à jour. Lancez ensuite « sudo vos vdm update » sur l'hôte qui le porte.",
          ]
        : [
            "VDM: new interface in the style of Virtua, cleaner, made for several nodes. Dashboard by node and an overview of all storages.",
            "VDM: light or dark, French or English, on desktop, laptop, tablet and phone.",
            "Nodes and machines keep the same order at every refresh.",
            "VDM, VM details: the disk and network totals were shown as rates; they are now shown as totals.",
            "Reminder: \"apt upgrade\" does not update the VDM. Run \"sudo vos vdm update\" afterwards on the host that runs it.",
          ],
    },
    {
      v: "0.9.1",
      items: fr
        ? [
            "Console des VM : la dernière ligne n'est plus cachée sous la fenêtre, en plein écran non plus. La console ne change plus la résolution de la VM. Si l'affichage est encore coupé, redémarrez la VM une fois.",
            "Nouveau bouton « Adapter la résolution » dans la console d'une VM, pour les bureaux graphiques.",
            "Rappel : « apt upgrade » ne met pas le VDM à jour. Lancez ensuite « vos vdm update » sur l'hôte qui le porte.",
          ]
        : [
            "VM console: the last line is no longer hidden below the window, in full screen either. The console no longer changes the resolution of the VM. If the picture is still cut, restart the VM once.",
            "New \"Match window size\" button in the console of a VM, for graphical desktops.",
            "Reminder: \"apt upgrade\" does not update the VDM. Run \"vos vdm update\" afterwards on the host that runs it.",
          ],
    },
    {
      v: "0.9.0",
      items: fr
        ? [
            "Nouvelle interface, faite pour l'ordinateur, le portable, la tablette et le téléphone : menu groupé, recherche globale (Ctrl+K), panneau des tâches et listes déroulantes avec filtre.",
            "Garde-fou : supprimer une machine ou un RAID et éteindre l'hôte demandent de taper le nom ; arrêt forcé, réinitialisation et fermeture de SSH demandent une confirmation.",
            "Console VNC : reconnexion automatique après une coupure et barre de touches sur les écrans tactiles ; bouton Reconnecter pour SPICE.",
            "Mises à jour sans risque : la nouvelle version est construite à côté, la base est copiée, et l'ancienne version revient toute seule si le panneau ne répond pas.",
            "Accès distant : les bannissements automatiques après des échecs de connexion s'appliquent enfin ; un nouveau pont réseau ou un changement de mode SSH ne peut plus couper le serveur.",
            "Sécurité : sauvegardes piégées, volumes Docker et disques d'autres utilisateurs, consoles restées ouvertes, double authentification contournée depuis Desktop — tous corrigés. Mettez à jour tous vos hôtes et le VDM.",
            "Données : disques utilisés jamais formatés, disques partagés conservés, envois trop gros refusés au lieu d'être coupés, migrations VDM vérifiées avant de toucher à la source.",
            "Plus rapide : listes et statistiques lues avec beaucoup moins de processus, interface compressée.",
            "Virtua Desktop 0.8.0 : les serveurs sont mémorisés, passer de Local à Cloud ne redemande plus de connexion ; reconnexion automatique des consoles et démarrage plus léger.",
          ]
        : [
            "New interface made for desktop, laptop, tablet and phone: grouped menu, global search (Ctrl+K), task panel and drop-down lists with a filter.",
            "Safeguards: deleting a machine or a RAID array and shutting the host down ask you to type the name; force stop, reset and closing SSH ask for confirmation.",
            "VNC console: automatic reconnection after a cut and a key bar on touch screens; a Reconnect button for SPICE.",
            "Safe updates: the new version is built beside the running one, the database is copied, and the previous version comes back by itself if the panel does not answer.",
            "Remote access: automatic bans after failed logins now really apply; a new network bridge or an SSH mode change can no longer cut the server off.",
            "Security: crafted backups, other users' Docker volumes and disks, consoles left open, second factor skipped from Desktop — all fixed. Update every host and the VDM.",
            "Data: disks in use are never formatted, shared disks are kept, oversized uploads are refused instead of cut, VDM migrations are verified before the source is touched.",
            "Faster: lists and statistics read with far fewer processes, compressed interface.",
            "Virtua Desktop 0.8.0: servers are remembered, switching between Local and Cloud no longer asks you to sign in; consoles reconnect by themselves and startup is lighter.",
          ],
    },
    {
      v: "0.8.20",
      items: fr
        ? [
            "Suite de l'audit de sécurité — mettez à jour tous vos hôtes et le VDM.",
            "Pare-feu : le bannissement web (trop d'échecs de connexion) s'applique aussi quand SSH est fermé. Les IP de confiance et les adresses des administrateurs connectés n'en sont jamais touchées.",
            "Docker : les utilisateurs non administrateurs ne peuvent plus lancer de conteneur privilégié, en réseau hôte ou avec des montages sensibles ; Compose, prune, volumes et réseaux sont réservés aux administrateurs.",
            "Création rapide : mot de passe invité aléatoire pour chaque VM (plus de virtua / virtua), affiché dans les notes de la VM.",
            "Stockage et réseau : seuls les montages créés par Virtua sont démontés ; fstab par UUID avec nofail ; le pont qui porte votre connexion ne peut plus être supprimé.",
            "VDM : premier mot de passe aléatoire, certificat des nœuds épinglé, jetons d'adhésion à durée limitée, consoles réservées aux comptes non lecture seule.",
            "Installateur relançable sans danger (plus d'effacement automatique, ufw et Docker respectés) ; virtua ne boucle plus à 100 % de CPU après une mise à jour.",
          ]
        : [
            "Security audit follow-up — update every host and the VDM.",
            "Firewall: web bans (too many failed logins) also apply while SSH is closed. Trusted IPs and the addresses of logged-in admins are never affected.",
            "Docker: non-admin users can no longer run privileged, host-network or sensitive-bind containers; Compose, prune, volumes and networks are admin-only.",
            "Quick create: random guest password for each VM (no more virtua / virtua), shown in the VM notes.",
            "Storage and network: only mounts Virtua created are unmounted; fstab by UUID with nofail; the bridge carrying your connection can no longer be deleted.",
            "VDM: random first password, node certificates pinned, time-limited join tokens, consoles only for non read-only accounts.",
            "Installer safe to re-run (no automatic wipe, ufw and Docker respected); virtua no longer spins at 100% CPU after an update.",
          ],
    },
    {
      v: "0.8.19",
      items: fr
        ? [
            "Pare-feu : l'interface web ne peut jamais être fermée par une règle. Une redirection de port sur le port du panneau (8441, 443/80 en HTTPS) est refusée et jamais appliquée. Seul un bannissement peut fermer le site, et seulement pour l'adresse bannie.",
            "SSH se ferme uniquement par « Close SSH Port » (avec confirmation et retour arrière automatique) : une redirection du port SSH est refusée tant que SSH est ouvert.",
          ]
        : [
            "Firewall: the web interface can never be closed by a rule. A port forward on the panel port (8441, 443/80 with HTTPS) is refused and never applied. Only a ban can close the site, and only for the banned address.",
            "SSH is closed only with \"Close SSH Port\" (confirmation and automatic rollback): forwarding the SSH port is refused while SSH is open.",
          ],
    },
    {
      v: "0.8.18",
      items: fr
        ? [
            "Correctif de sécurité (audit complet) : console root de l'hôte, jeton de nœud et secrets, Docker Compose, configuration LXC, restauration de sauvegarde, disques de VM existants, plantage par WebSocket — tous corrigés. Mettez à jour tous vos hôtes.",
            "Accès distant garanti : SSH et l'interface web ne sont jamais limités ni bannis sur simple trafic. Un bannissement ne vient que d'échecs de connexion et ne ferme qu'une porte : trop d'échecs SSH → SSH fermé pour cette IP, le web reste ouvert ; trop d'échecs web → web fermé, SSH reste ouvert.",
            "Port SSH personnalisé détecté et toujours ouvert, même s'il change. Le verrouillage après des mots de passe erronés ne vise plus que l'adresse fautive, plus tout le compte.",
            "Nouvelle installation : plus de admin/admin123. Le mot de passe initial est aléatoire, à lire en SSH : sudo cat /var/lib/auxinuxvirtual/initial-admin-password.",
            "Corrigé : « supprimer la VM sans ses disques » supprimait les disques ; un runner indisponible pouvait effacer propriétaires et ACL ; apt purge supprimait les disques des VM ; la mise à jour se relançait à chaque redémarrage.",
          ]
        : [
            "Security fix (full audit): host root console, node token and secrets, Docker Compose, LXC config, backup restore, existing VM disks, WebSocket crash — all fixed. Update every host.",
            "Remote access guaranteed: SSH and the web UI are never rate-limited or banned on traffic alone. Bans only come from failed logins and close one door: too many SSH failures → SSH closed for that IP, the web stays open; too many web failures → web closed, SSH stays open.",
            "Custom SSH port detected and always open, even when it changes. The lock after wrong passwords now targets the failing address only, not the whole account.",
            "Fresh install: no more admin/admin123. The initial password is random, read it over SSH: sudo cat /var/lib/auxinuxvirtual/initial-admin-password.",
            "Fixed: \"delete the VM but keep its disks\" deleted the disks; an unavailable runner could wipe owners and ACLs; apt purge deleted VM disks; the update re-ran at every reboot.",
          ],
    },
    {
      v: "0.8.17",
      items: fr
        ? [
            "Pare-feu — protection anti-abus : une IP qui tente trop de connexions sur SSH ou RDP (XRDP de l'hôte, consoles RDP des VM), qui inonde un port ouvert ou qui balaie des ports fermés est bannie automatiquement (1 h par défaut, IPv4 et IPv6 /64). Seuils réglables dans Réseau → Pare-feu.",
            "Vous n'êtes jamais bloqué : une connexion réussie (web ou Desktop) exempte votre adresse pendant 7 jours et lève un bannissement ; liste de sources de confiance jamais bannies ; impossible de bannir l'adresse depuis laquelle vous êtes connecté. Secours : sudo virtua firewall unban <ip>.",
            "Liste des IP bannies avec « Unban », bannissement manuel et compteurs dans la page Pare-feu. Les bannissements survivent au Resync, au redémarrage et aux mises à jour.",
            "RDP des VM : « Préparer RDP » ne rouvre plus une règle que vous avez désactivée ou restreinte à une source. Nouveaux réglages : ouverture automatique et source par défaut des règles RDP.",
          ]
        : [
            "Firewall — abuse protection: an IP making too many connections to SSH or RDP (host XRDP, VM RDP consoles), flooding an open port or scanning closed ports is banned automatically (1 h by default, IPv4 and IPv6 /64). Thresholds are set in Network → Firewall.",
            "You never lock yourself out: a successful login (web or Desktop) exempts your address for 7 days and lifts a ban; trusted sources are never banned; the address you are connected from cannot be banned. Recovery: sudo virtua firewall unban <ip>.",
            "Banned IPs with \"Unban\", manual bans and counters on the Firewall page. Bans survive Resync, reboots and updates.",
            "VM RDP: \"Prepare RDP\" no longer re-opens a rule you disabled or restricted to a source. New settings: automatic opening and default source for RDP rules.",
          ],
    },
    {
      v: "0.8.16",
      items: fr
        ? [
            "CORRECTIF DE SÉCURITÉ PRIORITAIRE — pare-feu de l'hôte : l'installeur, relancé à chaque mise à jour, ajoutait en tête d'INPUT des règles ACCEPT (8441, 80, 443, 3389) qui passaient avant la politique Virtua. Des ports étaient joignables depuis Internet sans apparaître dans l'interface. L'installeur n'ouvre plus aucun port ; les anciennes règles sont retirées une fois et consignées.",
            "Le refus par défaut vit maintenant dans une table nftables (IPv4 et IPv6) : une règle ajoutée par un autre logiciel, quel que soit son ordre, ne peut plus ouvrir un port refusé par Virtua. Application atomique, vérifiée, rechargée au démarrage et surveillée.",
            "Chaque changement fait depuis la page Pare-feu doit être confirmé par le navigateur ; sinon il est annulé automatiquement en 45 s. L'interface web et SSH restent toujours accessibles.",
            "La page Pare-feu affiche ce que le noyau applique réellement : état « appliquée / NON appliquée » de chaque règle, règles effectives et paquets bloqués, règles d'autres logiciels présentes dans INPUT, écart configuration/noyau.",
            "Le service xrdp de la distribution (port 3389, inutile à Virtua) est désactivé. Sources IPv6 acceptées dans les règles, interfaces de confiance (ex. wt0 pour NetBird), port 80 ouvert seulement pendant un défi Let's Encrypt. Pare-feu activé par défaut sur une nouvelle installation.",
          ]
        : [
            "PRIORITY SECURITY FIX — host firewall: the installer, re-run on every update, put ACCEPT rules (8441, 80, 443, 3389) at the top of INPUT, evaluated before the Virtua policy. Ports were reachable from the Internet without showing in the UI. The installer no longer opens any port; the old rules are removed once and logged.",
            "The default deny now lives in an nftables table (IPv4 and IPv6): a rule added by other software, in any order, can no longer open a port Virtua refuses. Applied atomically, verified, reloaded at boot and watched.",
            "Every change made from the Firewall page must be confirmed by the browser, otherwise it is reverted automatically within 45 s. The web UI and SSH always stay reachable.",
            "The Firewall page shows what the kernel really enforces: \"applied / NOT applied\" per rule, effective rules and blocked packets, other software's rules in INPUT, configuration/kernel drift.",
            "The distribution's xrdp service (port 3389, not used by Virtua) is disabled. IPv6 sources in rules, trusted interfaces (e.g. wt0 for NetBird), port 80 open only during a Let's Encrypt challenge. Firewall on by default for new installations.",
          ],
    },
    {
      v: "0.8.15",
      items: fr
        ? [
            "Création rapide Windows 11 : une ISO publiée (24H2, 25H2…) est choisie avant une build Insider, dans la bibliothèque puis sur le dépôt. La build Insider 26300 du dépôt bloquait l'installation automatique à l'étape « OOBEZDP ».",
          ]
        : [
            "Windows 11 quick create: a released ISO (24H2, 25H2…) is picked before an Insider build, from the library then the depot. The depot's Insider build 26300 stopped the unattended install at the \"OOBEZDP\" step.",
          ],
    },
    {
      v: "0.8.14",
      items: fr
        ? [
            "Création rapide Windows 11 : la touche envoyée pour « Press any key to boot from CD » est maintenant F12 au lieu d'Entrée. Sur un nœud rapide, l'installation copiait déjà ses fichiers pendant ces 25 secondes, et un Entrée appuyait sur « Annuler ».",
          ]
        : [
            "Windows 11 quick create: the key sent for \"Press any key to boot from CD\" is now F12 instead of Enter. On a fast node Setup was already copying files during those 25 seconds, and an Enter pressed \"Cancel\".",
          ],
    },
    {
      v: "0.8.13",
      items: fr
        ? [
            "Les conteneurs LXC sont maintenant non privilégiés : le root du conteneur est un utilisateur sans droits sur l'hôte (plage /etc/subuid de root). Valable pour les nouveaux conteneurs, les restaurations de sauvegarde locale et les restaurations PBS / Proxmox.",
            "Conteneurs privilégiés existants : bouton « Convertir en non privilégié » sur la fiche du conteneur (arrêté). Les propriétaires des fichiers sont décalés sur place ; bits setuid et capacités de fichiers conservés. Faites un instantané avant.",
            "Sauvegarde PBS d'un conteneur non privilégié au format Proxmox (unprivileged: 1), restaurable telle quelle par Proxmox VE.",
            "Santé : le nombre de mises à jour disponibles comptait la bannière de connexion VirtuaOS (20 « paquets » fantômes). Seuls les vrais paquets sont comptés.",
          ]
        : [
            "LXC containers are now unprivileged: container root is an unprivileged user on the host (root's /etc/subuid range). Applies to new containers, local backup restores and PBS / Proxmox restores.",
            "Existing privileged containers: \"Convert to unprivileged\" button on the container page (stopped). File owners are shifted in place; setuid bits and file capabilities are kept. Take a snapshot first.",
            "PBS backup of an unprivileged container in Proxmox's format (unprivileged: 1), restorable as-is by Proxmox VE.",
            "Health: the available update count included the VirtuaOS login banner (20 phantom \"packages\"). Only real packages are counted.",
          ],
    },
    {
      v: "0.8.12",
      items: fr
        ? [
            "Virtua Desktop en mode Cloud a maintenant les nouveautés de la 0.8.11 : type de machine, modèle de processeur (80286 → Pentium 4) et vitesse d'époque, disque IDE, cartes NE2000/PCnet, disquettes de la bibliothèque, création rapide Windows 11 / Debian 13 et VM jetables.",
            "Sécurité : modifier une VM depuis Virtua Desktop exige maintenant le droit « modifier les VM », comme dans l'interface web (seule la permission sur la VM était vérifiée).",
          ]
        : [
            "Virtua Desktop in Cloud mode now has the 0.8.11 features: machine type, CPU model (80286 → Pentium 4) and period speed, IDE disk, NE2000/PCnet cards, library floppies, Windows 11 / Debian 13 quick create and disposable VMs.",
            "Security: changing a VM from Virtua Desktop now requires the \"modify VMs\" right, as in the web interface (only the per-VM permission was checked).",
          ],
    },
    {
      v: "0.8.11",
      items: fr
        ? [
            "Nouveau : création rapide (VM → Création rapide). Windows 11 (4 vCPU, 4 Go, 80 Go) ou Debian 13 (2 vCPU, 4 Go, 60 Go) installés sans aucune question, compte virtua / virtua. Debian : dernier installateur officiel vérifié ; Windows : ISO de la bibliothèque ou du dépôt AuxiNux, pilotes VirtIO, UEFI + Secure Boot + TPM.",
            "Nouveau (bêta) : VM jetables (VM → Jetables). Une VM prête en quelques secondes, copiée d'une base installée ; à l'arrêt : jeter, repartir à neuf, garder ou convertir en VM normale. Sandbox stricte et option sans réseau. Les bases se font à partir d'une VM arrêtée ou s'importent du dépôt (.vmtmp).",
            "Vieux ordinateurs : type de machine modifiable (q35 ou pc / i440FX), modèle de processeur (80286 → Pentium 4, Core 2, Skylake, EPYC…), option « Vitesse d'époque » (émulation à peu près à la vitesse du processeur choisi, pour les jeux DOS), disque IDE, cartes réseau NE2000 et AMD PCnet. Préréglage « ancien ordinateur (DOS / Windows 9x) ».",
            "Le modèle de processeur choisi est conservé à chaque démarrage (il était remplacé par celui de l'hôte).",
          ]
        : [
            "New: quick create (VM → Quick create). Windows 11 (4 vCPU, 4 GB, 80 GB) or Debian 13 (2 vCPU, 4 GB, 60 GB) installed with no question at all, account virtua / virtua. Debian: latest official installer, verified; Windows: ISO from the library or the AuxiNux depot, VirtIO drivers, UEFI + Secure Boot + TPM.",
            "New (beta): disposable VMs (VM → Disposable). A VM ready in seconds, copied from an installed base; on stop: discard, start over, keep or convert into a normal VM. Strict sandbox and no-network option. Bases are made from a stopped VM or imported from the depot (.vmtmp).",
            "Old computers: editable machine type (q35 or pc / i440FX), CPU model (80286 → Pentium 4, Core 2, Skylake, EPYC…), \"period speed\" option (emulated at roughly the chosen CPU's speed, for DOS games), IDE disk, NE2000 and AMD PCnet network cards. \"Old computer (DOS / Windows 9x)\" preset.",
            "The chosen CPU model is kept on every start (it used to be replaced by the host's).",
          ],
    },
    {
      v: "0.8.10",
      items: fr
        ? [
            "Nouveau : disquettes virtuelles (.img, .ima, .vfd, .flp jusqu'à 2,88 Mo). Elles ont leur onglet « Floppy » dans le stockage, à côté des ISO : envoi, import par URL, suppression.",
            "Lecteur A: sur les VM : choix d'une disquette à la création et option de démarrage « Disquette » ; dans l'onglet Matériel, Insérer / Éjecter / Retirer le lecteur. Si la VM tourne et a déjà un lecteur A:, la disquette se change à chaud ; sinon le lecteur apparaît au prochain arrêt/démarrage complet.",
            "Les disquettes sont refusées clairement sur ARM (pas de contrôleur de disquette) et le démarrage sur disquette en UEFI (le micrologiciel UEFI ne sait pas démarrer une disquette).",
            "VDM : disquettes dans la bibliothèque, à la création des VM et dans le panneau matériel, sur tous les nœuds.",
          ]
        : [
            "New: virtual floppy disks (.img, .ima, .vfd, .flp up to 2.88 MB). They have their own \"Floppy\" tab in storage, next to ISOs: upload, URL import, delete.",
            "Drive A: on VMs: pick a floppy at creation and a \"Floppy\" boot option; on the Hardware tab, Insert / Eject / Remove drive. A running VM that already has a drive A: swaps floppies live; otherwise the drive appears after the next full stop/start.",
            "Floppies are clearly refused on ARM (no floppy controller), and so is booting from a floppy under UEFI (UEFI firmware cannot boot a floppy).",
            "VDM: floppies in the library, at VM creation and in the hardware panel, on every node.",
          ],
    },
    {
      v: "0.8.9",
      items: fr
        ? [
            "Nouveau (bêta) : Proxmox Backup Server dans le VDM. Les datastores PBS se déclarent une seule fois dans le VDM (Backups → Proxmox Backup Server) et servent à tout le datacenter.",
            "Sauvegarde vers PBS de n'importe quelle VM ou conteneur LXC de n'importe quel nœud, depuis la barre d'outils ou le menu contextuel (« Back up to PBS »). Le VDM suit la progression de la tâche du nœud.",
            "Restauration d'un snapshot PBS sur le nœud de votre choix : pool de stockage, correspondance des bridges réseau, nom, démarrage automatique. Le VDM vérifie que la machine existe à la fin.",
            "Tâches planifiées multi-nœuds : toutes les VM et/ou tous les conteneurs du datacenter ou une sélection, jours et heure, rétention appliquée après chaque sauvegarde. Une machine à la fois ; les nœuds hors ligne sont signalés (« partiel »).",
            "État de proxmox-backup-client sur chaque nœud, avec installation en un clic depuis le VDM.",
          ]
        : [
            "New (beta): Proxmox Backup Server in VDM. PBS datastores are declared once in VDM (Backups → Proxmox Backup Server) and serve the whole datacenter.",
            "Back up any VM or LXC container of any node to PBS from the toolbar or the context menu (\"Back up to PBS\"). VDM follows the node task's progress.",
            "Restore a PBS snapshot to the node of your choice: storage pool, network bridge mapping, name, autostart. VDM checks that the guest exists at the end.",
            "Multi-node scheduled jobs: all VMs and/or containers of the datacenter or a selection, days and time, retention applied after each backup. One guest at a time; offline nodes are reported (\"partial\").",
            "proxmox-backup-client status on every node, with one-click install from VDM.",
          ],
    },
    {
      v: "0.8.8",
      items: fr
        ? [
            "Nouveau (bêta) : sauvegarde vers un Proxmox Backup Server. Sur l'onglet Backups d'une VM ou d'un conteneur, « Back up to PBS » envoie la machine vers le PBS choisi. Après la première sauvegarde, seuls les blocs modifiés sont envoyés (déduplication PBS).",
            "Sauvegardes planifiées vers PBS (Stockage → Backups) : toutes les VM et/ou tous les conteneurs (y compris ceux créés plus tard) ou une sélection, jours et heure au choix, rétention (dernières, quotidiennes, hebdomadaires, mensuelles) appliquée après chaque sauvegarde. Une tâche manquée pendant un arrêt du serveur est rattrapée au redémarrage.",
            "Une VM en marche reste en marche : ses disques sont figés sur des calques temporaires pendant l'envoi, comme pour le backup local à chaud. Un conteneur en marche est archivé à chaud.",
            "Les sauvegardes sont au format Proxmox VE : elles se restaurent dans Virtua, mais aussi dans un vrai Proxmox VE.",
          ]
        : [
            "New (beta): back up to a Proxmox Backup Server. On a VM or container Backups tab, \"Back up to PBS\" sends the guest to the chosen PBS. After the first backup, only changed chunks are sent (PBS deduplication).",
            "Scheduled backups to PBS (Storage → Backups): all VMs and/or containers (including ones created later) or a selection, chosen days and time, retention (last, daily, weekly, monthly) applied after each backup. A run missed while the server was down catches up when it comes back.",
            "A running VM keeps running: its disks are frozen on temporary overlays during the upload, like the local live backup. A running container is archived live.",
            "Backups use the Proxmox VE format: they restore in Virtua, and in a real Proxmox VE too.",
          ],
    },
    {
      v: "0.8.7",
      items: fr
        ? [
            "Nouveau (bêta) : restauration depuis un Proxmox Backup Server. Dans Stockage → Backups, un administrateur connecte un ou plusieurs PBS (jeton d'API, empreinte du certificat, namespace), parcourt les sauvegardes de VM et de conteneurs Proxmox VE et les restaure comme machines Virtua. Pratique pour un plan de secours pendant une migration Proxmox.",
            "VM restaurées depuis PBS : CPU, RAM, BIOS/UEFI et Secure Boot, entrées de démarrage UEFI, TPM (neuf), tous les disques en qcow2, cartes réseau avec leurs adresses MAC, ordre de démarrage et UUID d'origine (activation Windows). Chaque pont Proxmox (vmbr0…) est associé à un pont de l'hôte.",
            "Conteneurs restaurés depuis PBS : CPU, RAM, swap, réseau (IP fixe ou DHCP), DNS et nesting. Un conteneur non privilégié chez Proxmox tourne en privilégié dans Virtua.",
            "Ce qui ne peut pas être repris (passthrough PCI/USB, tags VLAN, contenu du TPM, points de montage hors sauvegarde) est signalé avant la restauration. Les sauvegardes PBS chiffrées ne sont pas encore prises en charge.",
            "Le client proxmox-backup-client s'installe d'un clic depuis le dépôt AuxiNux, qui garde une copie à jour du dépôt officiel Proxmox ; il suit ensuite les mises à jour apt normales du nœud.",
          ]
        : [
            "New (beta): restore from a Proxmox Backup Server. In Storage → Backups, an administrator connects one or more PBS (API token, certificate fingerprint, namespace), browses Proxmox VE VM and container backups and restores them as Virtua guests. Handy as a fallback during a Proxmox migration.",
            "VMs restored from PBS keep CPU, RAM, BIOS/UEFI and Secure Boot, UEFI boot entries, a (fresh) TPM, every disk as qcow2, NICs with their MAC addresses, boot order and the original UUID (Windows activation). Each Proxmox bridge (vmbr0…) is mapped to a host bridge.",
            "Containers restored from PBS keep CPU, RAM, swap, network (static IP or DHCP), DNS and nesting. An unprivileged Proxmox container runs privileged in Virtua.",
            "What cannot be carried over (PCI/USB passthrough, VLAN tags, TPM contents, mount points outside the backup) is listed before restoring. Encrypted PBS backups are not supported yet.",
            "proxmox-backup-client installs in one click from the AuxiNux depot, which keeps an up-to-date copy of Proxmox's official repository; it then follows the node's regular apt updates.",
          ],
    },
    {
      v: "0.8.6",
      items: fr
        ? [
            "Snapshots LXC : la création n'échoue plus avec « Runner timeout for action: lxc_snapshot_create » après 2 minutes. Un snapshot copie tout le système de fichiers du conteneur ; le panneau abandonnait au bout de 120 s alors que la copie continuait en arrière-plan et ralentissait tout backup lancé juste après. La tâche affiche maintenant la vraie progression (Go copiés / Go total).",
            "Backups VM et LXC : le niveau de compression zstd par défaut passe de 9 à 3. Le niveau 9 rendait les gros backups limités par le processeur, à quelques Mo/s sur un hôte chargé ; le niveau 3 suit la vitesse du disque. Le niveau 9 reste disponible dans la fenêtre de backup.",
          ]
        : [
            "LXC snapshots: creation no longer fails with \"Runner timeout for action: lxc_snapshot_create\" after 2 minutes. A snapshot copies the container's whole filesystem; the panel gave up after 120 s while the copy kept running in the background, slowing down any backup started right after. The task now shows real progress (GB copied / GB total).",
            "VM and LXC backups: the default zstd compression level goes from 9 to 3. Level 9 made large backups CPU-bound, at a few MB/s on a loaded host; level 3 keeps up with the disk. Level 9 is still available in the backup dialog.",
          ],
    },
    {
      v: "0.8.5",
      items: fr
        ? [
            "VirtuaOS : nouvelle section Paramètres → VirtuaOS (administrateurs, uniquement sur un hôte VirtuaOS) pour choisir la branche VirtuaOS et le canal du noyau, PROD ou DEV. Le choix est inscrit dans /etc/virtuaos/channel, le même fichier que lit `vos`.",
            "Changer la branche VirtuaOS ne modifie que ce fichier ; la mise à niveau reste faite par `vos os upgrade`. La dernière version publiée sur la branche choisie est affichée.",
            "Changer le canal du noyau réécrit la source APT du noyau (suite kernel ou kernel-dev), installe le méta-paquet du canal et met GRUB à jour. Le retour en PROD purge les noyaux -dev seulement si un noyau PROD est bien présent dans /boot. Aucun redémarrage n'est lancé : une bannière « Redémarrage requis » reste affichée tant que le noyau actif ne correspond pas au canal choisi. Chaque changement est inscrit au journal d'audit.",
            "Tableau de bord : le noyau utilisé est affiché sous la version du système, avec un badge PROD/DEV pour les noyaux AuxiNux.",
            "Clic droit : un menu contextuel Virtua remplace celui du navigateur dans toute l'interface — sur une VM, un LXC ou un conteneur Docker : ouvrir, console, démarrer, arrêter, redémarrer, copier le nom ; ailleurs : copier/coller, liens et raccourcis de navigation. Les consoles gardent leur comportement habituel.",
            "Console texte : l'affichage ne s'écrit plus par-dessus lui-même. La police du terminal arrivait souvent après le premier calcul de la taille des caractères ; le terminal recalcule maintenant cette taille dès qu'elle est chargée. Rendu WebGL pour un défilement fluide, et la taille du terminal est transmise correctement aux nœuds distants.",
            "Console graphique des VM : le relais VNC/SPICE n'accumule plus les images quand le navigateur dessine moins vite que la VM (source du retard croissant), et le pointeur de la VM est de nouveau dessiné localement par le navigateur, sans attendre l'aller-retour réseau.",
          ]
        : [
            "VirtuaOS: new Settings → VirtuaOS section (administrators, only on a VirtuaOS host) to pick the VirtuaOS branch and the kernel channel, PROD or DEV. The choice is stored in /etc/virtuaos/channel, the same file `vos` reads.",
            "Changing the VirtuaOS branch only changes that file; upgrading is still done by `vos os upgrade`. The latest version published on the selected branch is shown.",
            "Changing the kernel channel rewrites the kernel APT source (suite kernel or kernel-dev), installs the channel's meta-package and updates GRUB. Going back to PROD purges the -dev kernels only once a PROD kernel is confirmed in /boot. No reboot is started: a \"Reboot required\" banner stays visible until the running kernel matches the selected channel. Every change is recorded in the audit log.",
            "Dashboard: the running kernel is shown under the system version, with a PROD/DEV badge for AuxiNux kernels.",
            "Right-click: a Virtua context menu replaces the browser's across the interface — on a VM, LXC or Docker container: open, console, start, stop, restart, copy name; elsewhere: copy/paste, links and navigation shortcuts. Consoles keep their usual behaviour.",
            "Text console: output no longer draws over itself. The terminal font often arrived after the character size was first measured; the terminal now re-measures as soon as it loads. WebGL rendering for smooth scrolling, and the terminal size now reaches remote nodes correctly.",
            "VM graphical console: the VNC/SPICE relay no longer piles up frames when the browser draws slower than the VM (the source of the growing lag), and the VM pointer is drawn locally by the browser again, without waiting for the network round-trip.",
          ],
    },
    {
      v: "0.8.4",
      items: fr
        ? [
            "Virtua Desktop (mode Cloud) : les consoles ouvertes depuis l'application sur Mac échouaient avec « AUXINUX_PUBLIC_HOST is required to build a reachable desktop WebSocket URL ».",
            "Cause : le nœud construisait l'adresse WebSocket de la console à partir de l'en-tête Origin. L'application Desktop y envoie l'origine de sa propre fenêtre (`tauri://localhost` sur Mac, `http://tauri.localhost` sur Windows), et non celle du serveur.",
            "Ces origines sont maintenant ignorées : l'adresse suit l'hôte réellement joint par le client (en-tête Host ou celui du proxy inverse). Le navigateur web n'est pas concerné.",
          ]
        : [
            "Virtua Desktop (Cloud mode): consoles opened from the Mac app failed with \"AUXINUX_PUBLIC_HOST is required to build a reachable desktop WebSocket URL\".",
            "Cause: the node built the console WebSocket address from the Origin header. The Desktop app sends its own window's origin there (`tauri://localhost` on Mac, `http://tauri.localhost` on Windows), not the server's.",
            "Those origins are now ignored: the address follows the host the client actually reached (Host header, or the reverse proxy's). The web browser is unaffected.",
          ],
    },
    {
      v: "0.8.3",
      items: fr
        ? [
            "Correctif critique LXC : Virtua ne modifie plus récursivement les permissions des systèmes de fichiers internes des conteneurs lorsqu'il normalise les permissions des pools de stockage.",
            "Cause : à chaque installation, mise à jour (apt upgrade) ou réparation, l'installateur appliquait `chown -R root:root` et `chmod -R 0755` à tout /var/lib/auxinuxvirtual, puis `root:libvirt-qemu` en mode 2775 à chaque répertoire des pools — y compris dans le rootfs des conteneurs créés sur un pool (d'où `sudo: /etc/sudoers.d is owned by gid 64055`).",
            "Protection : seuls la racine des pools, les pools et les répertoires menant à un disque de VM reçoivent désormais `root:libvirt-qemu` 2775. Tout rootfs LXC (nommé `rootfs`, déclaré dans une configuration LXC, ou ayant la forme d'une racine Linux) est exclu, et le runner refuse toute modification de permissions à l'intérieur d'un rootfs.",
            "Détection : les conteneurs et snapshots Virtua qui portent ces traces sont signalés dans le journal d'installation, le journal du runner et la page Santé. Rien n'est réparé automatiquement, car les propriétaires et modes d'origine ne sont plus connus : restaurez depuis une sauvegarde antérieure aux dégâts.",
            "Correctif critique : `install.sh -reset`, `-clean` et la reprise automatique après une installation interrompue supprimaient tout /var/lib/auxinuxvirtual, pools compris (disques de VM, rootfs LXC, sauvegardes, snapshots). Ils conservent maintenant pools/, snapshots/, images/, templates/ et compose/, comme l'annonçait l'aide.",
            "VM : attacher un disque existant ne transforme plus son répertoire (par exemple /dev) en `root:libvirt-qemu` 2775, et un chemin situé dans un rootfs LXC est refusé.",
            "Sauvegardes LXC : l'archive enregistre les propriétaires sous forme numérique et la restauration les applique tels quels, au lieu de les faire passer par les noms d'utilisateurs de l'hôte.",
            "Les clés privées SSL laissées lisibles (0755) par l'ancien chmod récursif retrouvent le mode 0600.",
          ]
        : [
            "Critical LXC fix: Virtua no longer recursively modifies container filesystem permissions while normalizing storage pool permissions.",
            "Cause: on every install, update (apt upgrade) or repair, the installer ran `chown -R root:root` and `chmod -R 0755` over all of /var/lib/auxinuxvirtual, then gave `root:libvirt-qemu` mode 2775 to every directory in the pools — including inside the rootfs of containers created on a pool (hence `sudo: /etc/sudoers.d is owned by gid 64055`).",
            "Protection: only the pools root, the pools and the directories leading to a VM disk now get `root:libvirt-qemu` 2775. Every LXC rootfs (named `rootfs`, declared in an LXC config, or shaped like a Linux root) is excluded, and the runner refuses any permission change inside a rootfs.",
            "Detection: containers and Virtua snapshots carrying those traces are reported in the install log, the runner journal and the Health page. Nothing is repaired automatically, since the original owners and modes are no longer known: restore from a backup taken before the damage.",
            "Critical fix: `install.sh -reset`, `-clean` and the automatic recovery after an interrupted install deleted all of /var/lib/auxinuxvirtual, pools included (VM disks, LXC root filesystems, backups, snapshots). They now keep pools/, snapshots/, images/, templates/ and compose/, as the help always said.",
            "VMs: attaching an existing disk no longer turns its directory (for example /dev) into `root:libvirt-qemu` 2775, and a path inside an LXC rootfs is refused.",
            "LXC backups: the archive stores owners numerically and restore applies them as-is, instead of mapping them through the host's user names.",
            "SSL private keys left readable (0755) by the old recursive chmod are back to 0600.",
          ],
    },
    {
      v: "0.8.2",
      items: fr
        ? [
            "VDM : le client Desktop peut enfin s'y connecter. Le VDM n'exposait aucune API Desktop, et sa protection CSRF rejetait toute tentative avec « Missing csrf secret » — le client authentifie par jeton porteur, pour lequel le CSRF ne s'applique pas.",
            "VDM : appairage d'un client Desktop depuis Configuration → Virtua Desktop Client. Code à usage unique valable 10 minutes, liste des appareils appairés avec leur dernière activité, et révocation immédiate.",
            "VDM : connecté à un VDM, le client Desktop voit les machines de tous les nœuds gérés, avec leur nœud d'origine. Inventaire, allumage/arrêt, snapshots, création, modification, suppression, tâches du gestionnaire et consoles terminal/VNC/SPICE relayées par le VDM.",
            "VDM : un compte `admin` peut tout faire depuis le client, un compte `viewer` consulte et ouvre les consoles — exactement les mêmes droits que dans le panneau web.",
            "VDM : un compte qui n'a pas encore changé son mot de passe temporaire est refusé avec un message explicite au lieu d'une erreur technique.",
            "Client Desktop 0.2.2 : la page Connexion affichait un formulaire factice; elle montre maintenant le serveur, son type (nœud ou VDM), le compte, le rôle, l'appareil enregistré, et permet de renommer l'appareil.",
          ]
        : [
            "VDM: the Desktop Client can finally connect to it. The VDM exposed no Desktop API, and its CSRF protection rejected every attempt with \"Missing csrf secret\" — the client authenticates with a bearer token, which CSRF does not apply to.",
            "VDM: pair a Desktop Client from Settings → Virtua Desktop Client. Single-use code valid for 10 minutes, list of paired devices with their last activity, and instant revocation.",
            "VDM: connected to a VDM, the Desktop Client sees the machines of every managed node, each tagged with its node. Inventory, power, snapshots, create, modify, delete, manager tasks, and terminal/VNC/SPICE consoles relayed by the VDM.",
            "VDM: an `admin` account can do everything from the client, a `viewer` account browses and opens consoles — exactly the rights it has in the web panel.",
            "VDM: an account that has not changed its temporary password yet is refused with a clear message instead of a technical error.",
            "Desktop Client 0.2.2: the Connection page showed a mock form; it now reports the server, its kind (node or VDM), the account, the role, the registered device, and lets you rename the device.",
          ],
    },
    {
      v: "0.8.1",
      items: fr
        ? [
            "Notes de version : les versions 0.7.44 à 0.7.82 étaient sorties sans entrée ici — cette page s'arrêtait à 0.7.43. L'historique est complété et de nouveau continu.",
          ]
        : [
            "Patch notes: versions 0.7.44 through 0.7.82 shipped without an entry here — this page stopped at 0.7.43. The history is backfilled and continuous again.",
          ],
    },
    {
      v: "0.8.0",
      items: fr
        ? [
            "Notes : la section Notes est maintenant dans l'onglet Résumé des VM, LXC et Docker (elle était dans Stats côté Docker).",
            "Nom d'affichage : un libellé optionnel peut être donné à une VM, un LXC ou un conteneur Docker sans toucher au nom réel — utile quand le nom ne peut pas changer.",
            "Docker : ajout du bouton Renommer, qui effectue un vrai `docker rename`. L'identifiant du conteneur ne change pas, donc notes, permissions et règles de pare-feu sont conservées.",
            "Console : correction de l'affichage entremêlé. Le terminal transmet maintenant sa taille réelle au PTY dès la connexion (il restait bloqué à 80x24) et ne force plus un retour chariot sur chaque saut de ligne.",
            "Barre latérale : les groupes VM, LXC et Docker sont repliables comme les sections Hôte, Ressources et Stockage, et leur état est mémorisé.",
            "VDM : notes, nom d'affichage et renommage disponibles depuis la vue datacenter, plus les mêmes correctifs de console et groupes repliables par nœud.",
            "Client Desktop 0.2.1 : compatibilité rétablie avec le serveur actuel, ajout de SPICE, du GPU et de l'audio, et stabilisation sur Windows, Linux et macOS. Il se construit par système d'exploitation et ne transite pas par apt.",
          ]
        : [
            "Notes: the Notes section now lives in the Summary tab for VMs, LXC and Docker (it was under Stats on the Docker side).",
            "Display name: an optional label can be given to a VM, LXC or Docker container without touching the real name — useful when the name can't change.",
            "Docker: added a Rename button performing a real `docker rename`. The container id is unchanged, so notes, permissions and firewall rules are preserved.",
            "Console: fixed the garbled, interleaved output. The terminal now sends its real size to the PTY on connect (it stayed stuck at 80x24) and no longer forces a carriage return on every line feed.",
            "Sidebar: the VM, LXC and Docker groups are collapsible like the Host, Resources and Storage sections, and their state is remembered.",
            "VDM: notes, display name and rename available from the datacenter view, plus the same console fixes and collapsible per-node groups.",
            "Desktop Client 0.2.1: compatibility restored with the current server, SPICE, GPU and audio added, and stabilised on Windows, Linux and macOS. It is built per operating system and does not ship through apt.",
          ],
    },
    {
      v: "0.7.82",
      items: fr
        ? [
            "Détection des pannes VM/LXC : redémarrage automatique optionnel et journal des causes d'arrêt.",
            "Un onglet Crashes par machine récapitule les événements et permet d'activer la reprise sur incident.",
          ]
        : [
            "VM/LXC crash detection: optional automatic restart plus a log of shutdown causes.",
            "A per-machine Crashes tab lists the events and lets you enable restart-on-crash.",
          ],
    },
    {
      v: "0.7.81",
      items: fr
        ? [
            "Stockage : partitionnement des disques depuis l'interface.",
            "Durcissement de sécurité sur les opérations disque destructives.",
          ]
        : [
            "Storage: disk partitioning from the interface.",
            "Security hardening on destructive disk operations.",
          ],
    },
    {
      v: "0.7.80",
      items: fr
        ? [
            "Stockage : formatage et effacement d'un disque depuis l'interface.",
          ]
        : [
            "Storage: format and wipe a disk from the interface.",
          ],
    },
    {
      v: "0.7.79",
      items: fr
        ? [
            "Stockage : création d'un pool directement sur un disque.",
            "Un nœud de périphérique est désormais refusé là où un chemin de pool est attendu.",
          ]
        : [
            "Storage: create a pool directly on a disk.",
            "A device node is now rejected where a pool path is expected.",
          ],
    },
    {
      v: "0.7.78",
      items: fr
        ? [
            "LXC : correction des snapshots, rollbacks et sauvegardes qui repartaient vides quand le rootfs vivait sur un pool.",
          ]
        : [
            "LXC: fixed snapshots, rollbacks and backups coming out empty when the rootfs lived on a pool.",
          ],
    },
    {
      v: "0.7.77",
      items: fr
        ? [
            "Stockage : le listing d'un pool ne montre plus que les fichiers appartenant réellement à Virtua.",
          ]
        : [
            "Storage: a pool listing now only shows files that actually belong to Virtua.",
          ],
    },
    {
      v: "0.7.76",
      items: fr
        ? [
            "VDM : les listes se rafraîchissent après une création, et l'édition matérielle est de nouveau accessible.",
            "Tests : `npx vitest run` est utilisable depuis la racine du dépôt.",
          ]
        : [
            "VDM: lists refresh after a creation, and hardware editing is reachable again.",
            "Tests: `npx vitest run` is usable from the repository root.",
          ],
    },
    {
      v: "0.7.75",
      items: fr
        ? [
            "VDM : correction des menus contextuels, modales repassées au premier plan et durcissement associé.",
          ]
        : [
            "VDM: fixed the context menus, brought modals back to the foreground, and hardened the surrounding code.",
          ],
    },
    {
      v: "0.7.74",
      items: fr
        ? [
            "Stockage : seuls les éléments gérés par Virtua sont listés dans un pool.",
            "VDM : correction du menu contextuel, du détail des tâches et de la migration par pool local.",
          ]
        : [
            "Storage: only Virtua-managed items are listed in a pool.",
            "VDM: fixed the context menu, task details and per-local-pool migration.",
          ],
    },
    {
      v: "0.7.73",
      items: fr
        ? [
            "Stockage : types et icônes distincts pour Docker, LXC et VM dans le listing des pools.",
            "LXC : déplacement du rootfs rendu robuste, avec rétrocompatibilité.",
          ]
        : [
            "Storage: distinct types and icons for Docker, LXC and VM in pool listings.",
            "LXC: made the rootfs move robust, with backward compatibility.",
          ],
    },
    {
      v: "0.7.72",
      items: fr
        ? [
            "LXC : le pool de stockage choisi est désormais respecté à la création des conteneurs.",
            "Correction du listing des conteneurs et volumes Docker, et de la taille LXC calculée sans parcours récursif.",
          ]
        : [
            "LXC: the chosen storage pool is now honored when creating containers.",
            "Fixed Docker container and volume listings, and LXC size computed without a recursive walk.",
          ],
    },
    {
      v: "0.7.71",
      items: fr
        ? [
            "VDM : les stockages ne sont plus mélangés, et les onglets ISO / Templates sont séparés.",
          ]
        : [
            "VDM: storages are no longer mixed together, and the ISO / Templates tabs are separated.",
          ],
    },
    {
      v: "0.7.70",
      items: fr
        ? [
            "VDM : visualisation de tout le contenu d'un stockage — LXC, VM, Docker, snapshots et sauvegardes.",
          ]
        : [
            "VDM: view a storage's full contents — LXC, VM, Docker, snapshots and backups.",
          ],
    },
    {
      v: "0.7.69",
      items: fr
        ? [
            "VDM : gestion complète des ISO, templates et images.",
            "Le menu Docker de la barre latérale devient repliable.",
          ]
        : [
            "VDM: full management of ISOs, templates and images.",
            "The sidebar's Docker menu is now collapsible.",
          ],
    },
    {
      v: "0.7.68",
      items: fr
        ? [
            "CLI : sous-commande `admin` pour réinitialiser, lister ou créer un compte administrateur.",
          ]
        : [
            "CLI: an `admin` subcommand to reset, list or create an administrator account.",
          ],
    },
    {
      v: "0.7.67",
      items: fr
        ? [
            "VDM : le pool local apparaît de nouveau dans le choix de stockage.",
          ]
        : [
            "VDM: the local pool shows up again in the storage picker.",
          ],
    },
    {
      v: "0.7.66",
      items: fr
        ? [
            "VDM : gestion des stockages ISO et templates, avec choix du stockage à la création.",
          ]
        : [
            "VDM: ISO and template storage management, with a storage choice at creation time.",
          ],
    },
    {
      v: "0.7.65",
      items: fr
        ? [
            "VDM : correction d'un dialogue qui restait ouvert, d'un menu contextuel vide et du bouton Add.",
          ]
        : [
            "VDM: fixed a dialog that stayed open, an empty context menu, and the Add button.",
          ],
    },
    {
      v: "0.7.64",
      items: fr
        ? [
            "VDM : refonte de l'interface sur cinq points et gestion des ISO entre nœuds.",
          ]
        : [
            "VDM: a five-point interface overhaul plus cross-node ISO management.",
          ],
    },
    {
      v: "0.7.63",
      items: fr
        ? [
            "VDM : le montage rclone est lancé détaché et le point de montage est sondé, ce qui supprime une course de 45 s.",
          ]
        : [
            "VDM: the rclone mount is launched detached and the mountpoint is polled, removing a 45s race.",
          ],
    },
    {
      v: "0.7.62",
      items: fr
        ? [
            "VDM : montage rclone borné dans le temps, contrôle préalable du S3 et ajout des dépendances rclone/fuse3.",
          ]
        : [
            "VDM: time-bounded rclone mount, an S3 pre-flight check, and the rclone/fuse3 dependencies added.",
          ],
    },
    {
      v: "0.7.61",
      items: fr
        ? [
            "VDM : remontage S3 fiabilisé, migration Docker avec caractères génériques et erreurs enfin visibles.",
          ]
        : [
            "VDM: reliable S3 remount, Docker migration with wildcards, and errors finally surfaced.",
          ],
    },
    {
      v: "0.7.60",
      items: fr
        ? [
            "VDM : la migration Docker restaure fidèlement un conteneur arrêté.",
          ]
        : [
            "VDM: Docker migration faithfully restores a stopped container.",
          ],
    },
    {
      v: "0.7.59",
      items: fr
        ? [
            "VDM : audit du montage S3, des logs, de la vue All Resources et de la migration/duplication Docker.",
          ]
        : [
            "VDM: audited the S3 mount, the logs, the All Resources view, and Docker migration/duplication.",
          ],
    },
    {
      v: "0.7.58",
      items: fr
        ? [
            "VDM : migration et duplication vers le stockage local du nœud cible.",
            "Navigation par stockage, avec affichage du contenu de chaque stockage.",
          ]
        : [
            "VDM: migrate and duplicate onto the target node's local storage.",
            "Storage-first navigation, showing each storage's contents.",
          ],
    },
    {
      v: "0.7.57",
      items: fr
        ? [
            "Correction de la création de VM sur un nœud distant : l'action runner `network_bridges` n'existait pas.",
          ]
        : [
            "Fixed VM creation on a remote node: the `network_bridges` runner action did not exist.",
          ],
    },
    {
      v: "0.7.56",
      items: fr
        ? [
            "VDM : correction d'une page blanche sur un Docker distant dont les ports arrivaient sous forme de tableau d'objets.",
          ]
        : [
            "VDM: fixed a blank page on a remote Docker container whose ports came back as an array of objects.",
          ],
    },
    {
      v: "0.7.55",
      items: fr
        ? [
            "VDM : la sonde de vivacité combine `findmnt` et un `readdir`, car `stat` voyait un dossier vide comme valide.",
          ]
        : [
            "VDM: the liveness probe now combines `findmnt` and a `readdir`, since `stat` saw an empty directory as valid.",
          ],
    },
    {
      v: "0.7.54",
      items: fr
        ? [
            "VDM : détection d'un montage mort par `stat`, `findmnt` listant encore le FUSE zombie.",
          ]
        : [
            "VDM: dead-mount detection via `stat`, since `findmnt` still listed the zombie FUSE mount.",
          ],
    },
    {
      v: "0.7.53",
      items: fr
        ? [
            "VDM : moins de bruit dans les LOGS — l'escalade VFS est persistée et les 4xx ne sont plus journalisés.",
          ]
        : [
            "VDM: less noise in LOGS — the VFS escalation is persisted and 4xx responses are no longer logged.",
          ],
    },
    {
      v: "0.7.52",
      items: fr
        ? [
            "VDM : correction d'un montage S3 mort (FUSE), d'une fuite d'identifiants et de la clé de chiffrement.",
            "Le statut de montage reflète le montage réel, avec remontage automatique ; un S3 en VFS off passe en écriture pour les sauvegardes.",
          ]
        : [
            "VDM: fixed a dead S3 mount (FUSE), a credentials leak, and the encryption key.",
            "Mount status reflects the real mount, with automatic remount; an S3 with VFS off escalates to writes for backups.",
          ],
    },
    {
      v: "0.7.51",
      items: fr
        ? [
            "VDM : système LOGS — journal opérationnel centralisé.",
          ]
        : [
            "VDM: LOGS system — a centralized operational journal.",
          ],
    },
    {
      v: "0.7.50",
      items: fr
        ? [
            "VDM : correction d'un montage S3 rejeté par le nœud et des erreurs Zod illisibles.",
          ]
        : [
            "VDM: fixed an S3 mount rejected by the node, and unreadable Zod errors.",
          ],
    },
    {
      v: "0.7.49",
      items: fr
        ? [
            "VDM : le bouton Add Storage n'est plus grisé pour un stockage S3.",
          ]
        : [
            "VDM: the Add Storage button is no longer greyed out for S3 storage.",
          ],
    },
    {
      v: "0.7.48",
      items: fr
        ? [
            "VDM : les métriques OS, disque, architecture et mémoire des LXC et VM ne s'affichent plus comme « - ».",
            "Correction de l'échappement du texte d'exemple dans la page Docker Compose.",
          ]
        : [
            "VDM: LXC and VM OS, disk, architecture and memory metrics no longer display as \"-\".",
            "Fixed placeholder escaping on the Docker Compose page.",
          ],
    },
    {
      v: "0.7.47",
      items: fr
        ? [
            "VDM : la modale New schedule s'affichait en permanence.",
          ]
        : [
            "VDM: the New schedule modal was permanently displayed.",
          ],
    },
    {
      v: "0.7.46",
      items: fr
        ? [
            "VDM : support du stockage objet S3 et refonte de la vue Backups.",
            "Documentation : nettoyage des README pour le projet public.",
          ]
        : [
            "VDM: S3 object storage support and a reworked Backups view.",
            "Docs: cleaned up the READMEs for the public project.",
          ],
    },
    {
      v: "0.7.45",
      items: fr
        ? [
            "Interface : upload d'un fichier docker-compose.yml, à la création comme à l'édition.",
          ]
        : [
            "Interface: upload a docker-compose.yml file, on both creation and editing.",
          ],
    },
    {
      v: "0.7.44",
      items: fr
        ? [
            "VDM : Docker avancé multi-nœuds — Compose, volumes, édition/recréation, exec et prune.",
          ]
        : [
            "VDM: advanced multi-node Docker — Compose, volumes, edit/recreate, exec and prune.",
          ],
    },
    {
      v: "0.7.43",
      items: fr
        ? [
            "Menu : accès direct à la vue Docker, Docker Compose et Volumes Docker depuis la barre latérale.",
          ]
        : [
            "Navigation: direct access to the Docker overview, Docker Compose and Docker Volumes from the sidebar.",
          ],
    },
    {
      v: "0.7.42",
      items: fr
        ? [
            "Correctif de version : la version affichée (CLI, interface web, À propos, VDM) est maintenant cohérente partout.",
            "Fonctions Docker avancées : édition complète des conteneurs, gestion Docker Compose persistante, volumes, exec et nettoyage — désormais visibles dans l'interface.",
          ]
        : [
            "Version fix: the displayed version (CLI, web UI, About, VDM) is now consistent everywhere.",
            "Advanced Docker features: full container editing, persistent Docker Compose management, volumes, exec and prune — now exposed in the UI.",
          ],
    },
    {
      v: "0.7.40",
      items: fr
        ? [
            "Les consoles VDM utilisent maintenant toute la fenêtre, prennent en charge le plein écran et peuvent être détachées dans une fenêtre de navigateur redimensionnable.",
            "VDM relaie maintenant les consoles SPICE et RDP des nœuds, et le résumé VM affiche les états réels des agents QEMU Guest et SPICE ainsi que les adresses IP invité.",
          ]
        : [
            "VDM consoles now use the full window, support fullscreen, and can be detached into a resizable browser window.",
            "VDM now relays node SPICE and RDP consoles, and the VM summary shows live QEMU Guest and SPICE agent states plus guest IP addresses.",
          ],
    },
    {
      v: "0.7.39",
      items: fr
        ? [
            "VDM centralisé : correction des actions VM/LXC, des erreurs d'opération invisibles et de l'authentification des consoles graphiques VNC.",
            "Le mot de passe administrateur temporaire doit maintenant être changé clairement avant d'accéder aux fonctions de gestion.",
          ]
        : [
            "Centralized VDM: fixed VM/LXC actions, invisible operation errors, and graphical VNC console authentication.",
            "The temporary administrator password must now be changed explicitly before management features can be accessed.",
          ],
    },
    {
      v: "0.7.38",
      items: fr
        ? ["Correction du démarrage VDM sous systemd : AF_NETLINK est maintenant autorisé pour que Node.js puisse lire les interfaces réseau; le diagnostic direct charge aussi les secrets du service."]
        : ["Fixed VDM startup under systemd: AF_NETLINK is now allowed so Node.js can read network interfaces; direct diagnostics also load the service secrets."],
    },
    {
      v: "0.7.37",
      items: fr
        ? [
            "Correction du service VDM inaccessible après une installation annoncée réussie : la restriction systemd incompatible avec le JIT Node.js est retirée et l'installateur exige maintenant une réponse HTTP réelle avant de terminer.",
            "Le lancement direct de diagnostic ne peut plus être tué puis présenté comme un service opérationnel; systemd et l'accès depuis l'hôte sont tous deux validés.",
          ]
        : [
            "Fixed VDM being unreachable after an installation reported as successful: the systemd restriction incompatible with the Node.js JIT is removed and the installer now requires a real HTTP response before completing.",
            "The diagnostic direct launch can no longer be killed and then reported as an operational service; both systemd and host access are validated.",
          ],
    },
    {
      v: "0.7.36",
      items: fr
        ? [
            "Correction du démarrage VDM dans son LXC : les permissions du runtime sous `/opt/auxinux-vdm` sont maintenant normalisées pour l'utilisateur système avant le démarrage du service, avec validation d'accès explicite.",
          ]
        : [
            "Fixed VDM startup in its LXC: runtime permissions under `/opt/auxinux-vdm` are now normalized for the system user before service startup, with an explicit access check.",
          ],
    },
    {
      v: "0.7.35",
      items: fr
        ? [
            "L'installation VDM configure maintenant le réseau du LXC avant tout appel APT, attend une adresse DHCP, une route par défaut et un DNS fonctionnel, puis réessaie les opérations APT transitoires.",
            "Une installation VDM interrompue après la création du LXC peut maintenant être reprise avec la même commande `vos vdm install`.",
          ]
        : [
            "VDM installation now configures LXC networking before any APT call, waits for DHCP address, default route, and working DNS, then retries transient APT operations.",
            "A VDM installation interrupted after LXC creation can now be resumed with the same `vos vdm install` command.",
          ],
    },
    {
      v: "0.7.34",
      items: fr
        ? [
            "L'installation VDM répare maintenant automatiquement un cache d'image LXC incomplet : le cache et le conteneur partiel sont nettoyés, puis l'image Debian est retéléchargée et la création réessayée une fois.",
          ]
        : [
            "VDM installation now automatically repairs an incomplete LXC image cache: the cache and partial container are cleaned, then the Debian image is downloaded again and creation is retried once.",
          ],
    },
    {
      v: "0.7.33",
      items: fr
        ? [
            "VDM devient administrable directement avec vos/virtuaos : installation unique par cluster, mise à jour, désinstallation, statut et déplacement vers un autre nœud.",
            "Mode haute disponibilité VDM optionnel : bascule Pacemaker vers un autre nœud lorsque le nœud actif tombe, avec validation du quorum, du fencing et du stockage partagé.",
            "Le panneau VDM permet d'activer ou désactiver la haute disponibilité, et l'installateur bloque désormais toute seconde instance VDM dans le même cluster.",
          ]
        : [
            "VDM can now be managed directly with vos/virtuaos: cluster-wide unique installation, update, uninstall, status, and move to another node.",
            "Optional VDM high availability mode: Pacemaker failover to another node when the active node fails, with quorum, fencing, and shared-storage validation.",
            "The VDM panel can enable or disable high availability, and the installer now blocks any second VDM instance in the same cluster.",
          ],
    },
    {
      v: "0.7.32",
      items: fr
        ? [
            "Auto-redimensionnement SPICE sous Windows : la mémoire vidéo QXL passe de 16 à 64 Mo (16 Mo plafonnait vers 1920×1080 et bloquait le resize au-delà) et QXL devient le modèle vidéo par défaut des VM Windows — le pilote virtio-gpu Windows a une liste de modes figée que l'agent SPICE ne peut pas piloter.",
          ]
        : [
            "SPICE auto-resize on Windows: QXL video memory raised from 16 to 64 MB (16 MB capped around 1920×1080 and blocked resizing beyond) and QXL becomes the default video model for Windows VMs — the Windows virtio-gpu driver has a fixed mode list the SPICE agent cannot drive.",
          ],
    },
    {
      v: "0.7.31",
      items: fr
        ? [
            "Le Résumé de VM affiche maintenant les adresses IP de l'invité (via l'agent QEMU, le bail DHCP ou l'ARP).",
            "Nouvelle section « Agents invité » dans les Statistiques en direct : état de l'agent QEMU (canal, connexion, réponse au ping) et de l'agent SPICE (canal spicevmc, connexion) — pour voir d'un coup d'œil si la communication fonctionne.",
          ]
        : [
            "The VM Summary now shows the guest's IP addresses (via QEMU agent, DHCP lease, or ARP).",
            "New \"Guest agents\" section in Live Statistics: QEMU agent status (channel, connection, ping response) and SPICE agent status (spicevmc channel, connection) — see at a glance whether communication works.",
          ],
    },
    {
      v: "0.7.30",
      items: fr
        ? [
            "Le redimensionnement automatique de l'écran (et le presse-papiers) fonctionne maintenant dans la console SPICE : le canal de l'agent invité (spicevmc) manquait dans le matériel virtuel des VM — les guest tools étaient installés mais muets. Ajouté automatiquement à chaque VM à son prochain démarrage complet.",
          ]
        : [
            "Automatic display resizing (and clipboard) now works in the SPICE console: the guest agent channel (spicevmc) was missing from the VMs' virtual hardware — guest tools were installed but mute. Added automatically to every VM on its next full start.",
          ],
    },
    {
      v: "0.7.29",
      items: fr
        ? [
            "Une VM endormie par son système invité (veille Windows, état « pmsuspended ») est maintenant réveillée par Démarrer/Reprendre, et Arrêter la réveille d'abord pour un arrêt propre.",
            "La veille S3/S4 est désormais retirée du matériel virtuel des VM : l'invité ne peut plus endormir la machine (appliqué aux VM existantes à leur prochain démarrage complet).",
          ]
        : [
            "A VM put to sleep by its guest OS (Windows idle sleep, \"pmsuspended\" state) is now woken up by Start/Resume, and Stop wakes it first for a clean shutdown.",
            "S3/S4 sleep is now removed from the VMs' virtual hardware: the guest can no longer put the machine to sleep (applied to existing VMs on their next full start).",
          ],
    },
    {
      v: "0.7.28",
      items: fr
        ? [
            "Démarrer une VM en pause la réactive maintenant (fini le blocage « Domain is already active » où ni Start ni Stop ne répondaient).",
            "Arrêter une VM en pause fonctionne : elle est réactivée pour un arrêt propre, ou éteinte immédiatement si elle ne peut pas reprendre.",
          ]
        : [
            "Starting a paused VM now resumes it (no more \"Domain is already active\" deadlock where neither Start nor Stop responded).",
            "Stopping a paused VM works: it is resumed for a clean shutdown, or powered off immediately when it cannot resume.",
          ],
    },
    {
      v: "0.7.27",
      items: fr
        ? [
            "La souris suit maintenant parfaitement dans les consoles graphiques (noVNC et SPICE) : chaque VM reçoit une tablette USB à coordonnées absolues, appliquée automatiquement aux VM existantes à leur prochain démarrage.",
            "Nouveau bouton « Guest Tools (VirtIO) » sur la page VM : insère virtio-win.iso dans le lecteur CD, en le téléchargeant automatiquement depuis le dépôt officiel Fedora s'il est absent du stockage ISO.",
          ]
        : [
            "The mouse now tracks perfectly in the graphical consoles (noVNC and SPICE): every VM gets an absolute-coordinate USB tablet, automatically applied to existing VMs on their next start.",
            "New \"Guest Tools (VirtIO)\" button on the VM page: inserts virtio-win.iso into the CD drive, downloading it automatically from the official Fedora repository when it is missing from ISO storage.",
          ],
    },
    {
      v: "0.7.26",
      items: fr
        ? [
            "Réparation automatique des bridges réseau : le nouveau service virtua-bridge-heal réassemble au démarrage et après chaque mise à jour les bridges gérés dont l'uplink a été détaché (plus de VM/LXC coupées après un update).",
            "Sous NetworkManager, les profils de bridge AuxiNux ont maintenant priorité sur le profil par défaut de la carte, qui ne peut plus voler l'uplink au démarrage.",
            "Le garde-fou réseau (netguard) ne démonte plus un bridge sain lorsque seul l'accès Internet est en panne au démarrage.",
            "La suppression d'une VM avec « effacer les disques » supprime réellement les fichiers de disque, et ne touche jamais aux ISO partagées.",
            "Le bus de disque suit maintenant le type d'OS choisi à la création d'une VM (Windows → SATA, Linux → VirtIO).",
          ]
        : [
            "Automatic network bridge repair: the new virtua-bridge-heal service reassembles managed bridges whose uplink was detached, at boot and after every update (no more VMs/LXC cut off after an update).",
            "Under NetworkManager, AuxiNux bridge profiles now take priority over the NIC's default profile, which can no longer steal the uplink at boot.",
            "The network watchdog (netguard) no longer tears down a healthy bridge when only Internet access is down at boot.",
            "Deleting a VM with \"delete disks\" checked now really removes the disk files, and never touches shared ISOs.",
            "The disk bus now follows the OS type selected at VM creation (Windows → SATA, Linux → VirtIO).",
          ],
    },
    {
      v: "0.7.25",
      items: fr
        ? [
            "Les canaux SPICE peuvent maintenant réutiliser leur ticket WebSocket afin que l'affichage, les entrées, le curseur et le son se connectent correctement.",
            "Les mises à jour de configuration QEMU conservent les mots de passe VNC et SPICE, et la gestion Secure Boot utilise maintenant un firmware OVMF adapté avec ses variables NVRAM.",
          ]
        : [
            "SPICE channels can now reuse their WebSocket ticket so display, input, cursor, and audio channels connect correctly.",
            "QEMU configuration updates now preserve VNC and SPICE passwords, and Secure Boot uses an appropriate OVMF firmware with its NVRAM variables.",
          ],
    },
    {
      v: "0.7.24",
      items: fr
        ? [
            "Les commandes SPICE Activer le son et Ctrl+Alt+Suppr sont maintenant placées dans la barre d'interface de la console plutôt que par-dessus l'écran de la VM.",
          ]
        : [
            "The SPICE Enable sound and Ctrl+Alt+Delete commands now live in the console interface toolbar instead of overlaying the VM display.",
          ],
    },
    {
      v: "0.7.23",
      items: fr
        ? [
            "Le bouton d'activation du son SPICE disparaît maintenant dès que la lecture audio fonctionne et reste affiché uniquement lorsque l'autoplay doit être débloqué.",
          ]
        : [
            "The SPICE sound activation button now disappears once audio playback works and remains visible only when autoplay must be unlocked.",
          ],
    },
    {
      v: "0.7.22",
      items: fr
        ? [
            "Le son SPICE utilise maintenant un décodeur Opus WebAssembly et Web Audio sur Safari, contournant le chemin MediaSource WebM silencieux malgré un périphérique audio fonctionnel dans la VM.",
          ]
        : [
            "SPICE sound now uses a WebAssembly Opus decoder and Web Audio on Safari, bypassing the silent WebM MediaSource path when the VM audio device is working.",
          ],
    },
    {
      v: "0.7.21",
      items: fr
        ? [
            "Correctif son SPICE web : QEMU force maintenant la compression playback Opus, seul mode audio pris en charge par le client navigateur.",
          ]
        : [
            "Web SPICE sound fix: QEMU now forces Opus playback compression, the only audio mode supported by the browser client.",
          ],
    },
    {
      v: "0.7.20",
      items: fr
        ? [
            "Correctif curseur : SPICE convertit maintenant les coordonnées de souris du canvas redimensionné vers la résolution native de la VM.",
            "Les consoles Graphique et SPICE masquent le curseur local superposé afin de ne conserver que le curseur de la VM.",
          ]
        : [
            "Cursor fix: SPICE now converts pointer coordinates from the scaled canvas to the VM's native resolution.",
            "Graphical and SPICE consoles hide the overlaid local cursor so only the VM cursor remains visible.",
          ],
    },
    {
      v: "0.7.19",
      items: fr
        ? [
            "Correctif SPICE audio : la comparaison du périphérique audio est maintenant indépendante du formatage XML de libvirt, supprimant la fausse demande de redémarrage répétée.",
          ]
        : [
            "SPICE audio fix: audio-device comparison is now independent of libvirt XML formatting, removing the repeated false restart requirement.",
          ],
    },
    {
      v: "0.7.18",
      items: fr
        ? [
            "SPICE fournit maintenant un périphérique audio ICH9 relié au backend audio SPICE de QEMU, avec lecture Opus et activation du son dans le navigateur.",
            "Le redimensionnement de la console est activé pour noVNC et SPICE; SPICE transmet la nouvelle géométrie à l'agent invité.",
            "RDP Remote désactive la compression bitmap et RDP pour éviter les déconnexions 0x407, tout en conservant la mise à l'échelle intelligente du framebuffer VNC.",
          ]
        : [
            "SPICE now provides an ICH9 audio device connected to QEMU's SPICE audio backend, with Opus playback and browser sound activation.",
            "Console resizing is enabled for noVNC and SPICE; SPICE forwards the new geometry to the guest agent.",
            "RDP Remote disables bitmap and RDP compression to prevent 0x407 disconnects while retaining smart scaling of the VNC framebuffer.",
          ],
    },
    {
      v: "0.7.17",
      items: fr
        ? [
            "La console SPICE web s'ajuste maintenant à son conteneur et prend en charge le plein écran ainsi que la fenêtre détachée.",
            "La vue Console permet de choisir Graphique ou SPICE, et le retour de SPICE vers Graphique ne provoque plus d'erreur de démontage du canvas.",
            "RDP Remote fournit directement le secret VNC à la passerelle xrdp afin d'éviter les échecs d'authentification causés par certains clients RDP.",
          ]
        : [
            "The web SPICE console now fits its container and supports fullscreen and detached-window modes.",
            "The Console view can switch between Graphical and SPICE, and returning from SPICE no longer triggers a canvas teardown error.",
            "RDP Remote now supplies the VNC secret directly to the xrdp gateway, avoiding authentication failures caused by some RDP clients.",
          ],
    },
    {
      v: "0.7.16",
      items: fr
        ? [
            "Publication des derniers correctifs locaux dans le paquet AuxiNux Virtua et le dépôt APT.",
          ]
        : [
            "Published the latest local fixes in the AuxiNux Virtua package and APT repository.",
          ],
    },
    {
      v: "0.7.15",
      items: fr
        ? [
            "Publication des derniers correctifs locaux dans le paquet AuxiNux Virtua et le dépôt APT.",
          ]
        : [
            "Published the latest local fixes in the AuxiNux Virtua package and APT repository.",
          ],
    },
    {
      v: "0.7.14",
      items: fr
        ? [
            "Publication du paquet AuxiNux Virtua avec les derniers correctifs locaux et métadonnées de version alignées pour le dépôt APT.",
          ]
        : [
            "Published the AuxiNux Virtua package with the latest local fixes and aligned version metadata for the APT repository.",
          ],
    },
    {
      v: "0.7.13",
      items: fr
        ? [
            "Correctif SPICE web : le proxy WebSocket conserve maintenant les premiers messages envoyés immédiatement à l'ouverture, ce qui évite le timeout de connexion du client SPICE.",
            "Le même tampon est appliqué au relais SPICE local et distant afin que la poignée de main soit transmise même pendant la préparation du runner ou du nœud distant.",
          ]
        : [
            "SPICE web fix: the WebSocket proxy now preserves the first messages sent immediately after opening, avoiding the SPICE client connection timeout.",
            "The same buffer is used for local and remote SPICE relays so the handshake is forwarded while the runner or remote node is being prepared.",
          ],
    },
    {
      v: "0.7.12",
      items: fr
        ? [
            "Les mots de passe console VNC et SPICE sont maintenant lus avec les informations de sécurité libvirt, ce qui les garde stables entre les tickets et évite les expirations SPICE.",
            "Les modifications XML VNC/SPICE concurrentes sont sérialisées par VM afin d'éviter qu'une définition libvirt écrase silencieusement l'autre.",
            "RDP conserve le redimensionnement xrdp côté serveur pour supporter les changements de résolution initiés par l'invité sans SIGSEGV en cours de session.",
          ]
        : [
            "VNC and SPICE console passwords are now read with libvirt security information, keeping them stable across tickets and avoiding SPICE timeouts.",
            "Concurrent VNC/SPICE XML updates are serialized per VM so one libvirt definition cannot silently overwrite another.",
            "RDP keeps xrdp server-side resizing enabled to support guest-initiated resolution changes without a mid-session SIGSEGV.",
          ],
    },
    {
      v: "0.7.11",
      items: fr
        ? [
            "RDP Remote détecte maintenant la résolution réelle de la console QEMU et l'inscrit dans le fichier `.rdp`, évitant le crash xrdp provoqué par un redimensionnement client/serveur.",
            "Nouvelle console SPICE directement dans le navigateur avec mise à l'échelle, son SPICE natif, mot de passe transparent et commande Ctrl+Alt+Suppr.",
            "La première activation SPICE sur une VM en marche indique correctement qu'un redémarrage est requis au lieu d'échouer pendant l'application du mot de passe.",
          ]
        : [
            "RDP Remote now detects the actual QEMU console resolution and writes it into the `.rdp` file, avoiding the xrdp crash caused by client/server resizing.",
            "New in-browser SPICE console with scaling, native SPICE audio, transparent password handling, and a Ctrl+Alt+Delete command.",
            "First-time SPICE activation on a running VM now correctly reports that a restart is required instead of failing while applying the password.",
          ],
    },
    {
      v: "0.7.10",
      items: fr
        ? [
            "Correctif RDP Remote : les passerelles xrdp configurées avec `security_layer=tls` déclarent maintenant explicitement `TLSv1.2` et `TLSv1.3`.",
            "Cette correction rétablit la négociation TLS et élimine l'échec immédiat de connexion RDP `0x204`.",
          ]
        : [
            "RDP Remote fix: xrdp gateways configured with `security_layer=tls` now explicitly enable `TLSv1.2` and `TLSv1.3`.",
            "This restores TLS negotiation and eliminates the immediate RDP connection failure `0x204`.",
          ],
    },
    {
      v: "0.7.9",
      items: fr
        ? [
            "Correctif de mise à jour pour npm 12 : l'installateur n'utilise plus le drapeau supprimé `--build-from-source` pendant la reconstruction des modules natifs.",
            "Les scripts d'installation vérifiés de `argon2`, `better-sqlite3`, `node-pty` et `esbuild` sont maintenant approuvés explicitement et épinglés par version.",
          ]
        : [
            "npm 12 update fix: the installer no longer uses the removed `--build-from-source` flag while rebuilding native modules.",
            "The reviewed install scripts for `argon2`, `better-sqlite3`, `node-pty`, and `esbuild` are now explicitly approved and pinned by version.",
          ],
    },
    {
      v: "0.7.8",
      items: fr
        ? [
            "Correctif RDP Remote : la passerelle xrdp rejoint maintenant QEMU par l'adresse IPv4-mappée `::ffff:127.0.0.1`, évitant la réécriture xrdp vers `::1` et les refus de connexion VNC.",
            "Le redimensionnement dynamique est désactivé entre xrdp et QEMU afin d'éliminer la boucle de resize qui figeait l'image; le fichier `.rdp` utilise maintenant une fenêtre avec mise à l'échelle intelligente.",
            "La passerelle force TLS et désactive la compression bulk MPPC pour réduire les déconnexions `data encryption error 0x407`.",
          ]
        : [
            "RDP Remote fix: the xrdp gateway now reaches QEMU through the IPv4-mapped `::ffff:127.0.0.1` address, avoiding xrdp's rewrite to `::1` and VNC connection refusals.",
            "Dynamic resizing is disabled between xrdp and QEMU to eliminate the resize loop that froze the display; the `.rdp` file now uses a window with smart sizing.",
            "The gateway enforces TLS and disables bulk MPPC compression to reduce `data encryption error 0x407` disconnects.",
          ],
    },
    {
      v: "0.7.7",
      items: fr
        ? [
            "RDP Remote utilise maintenant une passerelle xrdp dédiée par VM sur un port persistant, sans modifier ni redémarrer le service xrdp système partagé.",
            "Le profil RDP demande le mot de passe console propre à la VM avant d'ouvrir sa console QEMU/VNC; le secret est affiché uniquement après `Prepare RDP profile` aux utilisateurs autorisés.",
            "La passerelle est resynchronisée au redémarrage de la VM et nettoyée lors de sa suppression ou de son renommage.",
          ]
        : [
            "RDP Remote now uses a dedicated xrdp gateway per VM on a persistent port, without modifying or restarting the shared system xrdp service.",
            "The RDP profile requests the VM-specific console password before opening its QEMU/VNC console; the secret is shown only after `Prepare RDP profile` to authorized users.",
            "The gateway is resynchronized when the VM restarts and cleaned up when the VM is deleted or renamed.",
          ],
    },
    {
      v: "0.7.6",
      items: fr
        ? [
            "Correctif RDP Remote : le fichier `.rdp` sélectionne maintenant directement la section xrdp de la VM via le champ `domain`, ce qui évite l'écran de choix de session xrdp dans les clients compatibles.",
            "Virtua détecte maintenant les profils xrdp obsolètes quand QEMU change de port VNC après un redémarrage et demande de relancer `Prepare RDP profile` au lieu de télécharger un `.rdp` cassé.",
          ]
        : [
            "RDP Remote fix: the `.rdp` file now directly selects the VM xrdp section through the `domain` field, avoiding the xrdp session picker on compatible clients.",
            "Virtua now detects stale xrdp profiles when QEMU changes VNC port after a restart and asks to run `Prepare RDP profile` again instead of downloading a broken `.rdp`.",
          ],
    },
    {
      v: "0.7.5",
      items: fr
        ? [
            "Correctif RDP Remote : Virtua lit maintenant l'auth VNC live de QEMU (`query-vnc`) avant d'écrire le profil xrdp.",
            "Si QEMU annonce `auth:none`, le profil xrdp est généré sans mot de passe VNC, ce qui évite l'échec `VNC error 1 after security negotiation` observé avec `libvnc.so`.",
          ]
        : [
            "RDP Remote fix: Virtua now reads QEMU's live VNC auth (`query-vnc`) before writing the xrdp profile.",
            "When QEMU reports `auth:none`, the xrdp profile is generated without a VNC password, avoiding the `VNC error 1 after security negotiation` failure seen with `libvnc.so`.",
          ],
    },
    {
      v: "0.7.4",
      items: fr
        ? [
            "Correctif RDP Remote : Virtua applique maintenant le mot de passe VNC en live via QMP (`set_password` + `expire_password never`) avec fallback HMP, pour que QEMU utilise réellement le même secret que le profil xrdp.",
            "Après mise à jour, le bouton Prepare RDP profile régénère un profil cohérent entre libvirt, QEMU et xrdp.",
          ]
        : [
            "RDP Remote fix: Virtua now applies the VNC password live through QMP (`set_password` + `expire_password never`) with an HMP fallback, so QEMU actually uses the same secret as the xrdp profile.",
            "After upgrading, Prepare RDP profile regenerates a consistent profile across libvirt, QEMU, and xrdp.",
          ],
    },
    {
      v: "0.7.3",
      items: fr
        ? [
            "Correctif console : le mot de passe VNC interne généré pour RDP Remote respecte maintenant la limite libvirt/QEMU de 8 caractères, ce qui répare la console Graphical/noVNC cassée par `unsupported configuration: VNC password is 24 characters long`.",
            "Le panneau RDP Remote affiche maintenant clairement les erreurs de préparation/téléchargement au lieu de donner l'impression que le bouton ne fait rien.",
          ]
        : [
            "Console fix: the internal VNC password generated for RDP Remote now respects libvirt/QEMU's 8-character limit, fixing Graphical/noVNC failures with `unsupported configuration: VNC password is 24 characters long`.",
            "The RDP Remote panel now clearly displays prepare/download errors instead of making the button look inactive.",
          ],
    },
    {
      v: "0.7.2",
      items: fr
        ? [
            "Correctif RDP Remote : Virtua protège maintenant la console VNC QEMU avec un mot de passe interne par VM lors de la préparation RDP, puis injecte ce mot de passe dans le profil xrdp.",
            "La console web noVNC reçoit le même mot de passe via son ticket console authentifié, afin de continuer à fonctionner après l'activation du mode RDP Remote.",
          ]
        : [
            "RDP Remote fix: Virtua now protects the QEMU VNC console with an internal per-VM password during RDP preparation, then injects that password into the xrdp profile.",
            "The web noVNC console receives the same password through its authenticated console ticket, so it keeps working after RDP Remote is enabled.",
          ],
    },
    {
      v: "0.7.1",
      items: fr
        ? [
            "Correctif RDP Remote : les profils xrdp écrivent maintenant un nom de module valide (`libxrdp-vnc.so` ou `libvnc.so`) au lieu d'un chemin absolu refusé par xrdp.",
            "Le bouton Prepare RDP profile crée aussi une règle firewall Virtua liée à la VM pour le port xrdp, et l'installateur ouvre `3389/tcp` pour les firewalls système simples.",
          ]
        : [
            "RDP Remote fix: xrdp profiles now write a valid module name (`libxrdp-vnc.so` or `libvnc.so`) instead of an absolute path rejected by xrdp.",
            "Prepare RDP profile also creates a VM-linked Virtua firewall rule for the xrdp port, and the installer opens `3389/tcp` for simple host firewalls.",
          ],
    },
    {
      v: "0.7.0",
      items: fr
        ? [
            "Console majeure : les consoles texte LXC/Docker restent en xterm.js, les consoles graphiques web VM restent en noVNC, et les VM gagnent un mode RDP Remote.",
            "RDP Remote prépare un profil xrdp côté host vers la console QEMU/VNC de la VM et télécharge un fichier `.rdp`, sans serveur RDP à installer dans l'invité.",
            "Le panneau RDP vérifie les prérequis du host (`xrdp`, module VNC, service actif, VM en marche) et affiche les limites clairement.",
          ]
        : [
            "Major console update: LXC/Docker text consoles stay on xterm.js, VM web graphics stay on noVNC, and VMs gain an RDP Remote mode.",
            "RDP Remote prepares a host-side xrdp profile to the VM's QEMU/VNC console and downloads an `.rdp` file, without installing an RDP server in the guest.",
            "The RDP panel checks host prerequisites (`xrdp`, VNC module, active service, running VM) and surfaces limitations clearly.",
          ],
    },
    {
      v: "0.6.27",
      items: fr
        ? [
            "LXC GPU partagé : ajout de la détection des GPU du host et d'un panneau d'attache/détache dans l'onglet Resources des conteneurs.",
            "Support initial de /dev/dri pour Intel/AMD et de /dev/nvidia* pour NVIDIA, utile pour Ollama et les workloads GPU en conteneur.",
          ]
        : [
            "Shared LXC GPU: added host GPU detection plus an attach/detach panel in the container Resources tab.",
            "Initial support for /dev/dri on Intel/AMD and /dev/nvidia* on NVIDIA, useful for Ollama and GPU workloads in containers.",
          ],
    },
    {
      v: "0.6.26",
      items: fr
        ? [
            "Sécurité LXC : correction d'une faille où certaines écritures dans le rootfs pouvaient suivre des symlinks contrôlés par le conteneur.",
            "Les mises à jour hostname, DNS, réseau et sources APT des LXC passent maintenant par des helpers anti-symlink, avec validation stricte des serveurs DNS.",
          ]
        : [
            "LXC security: fixed a flaw where some rootfs writes could follow symlinks controlled by the container.",
            "LXC hostname, DNS, network, and APT source updates now use anti-symlink helpers, with strict DNS server validation.",
          ],
    },
    {
      v: "0.6.25",
      items: fr
        ? [
            "Interface : ajout du bouton Renommer sur les pages détail VM et LXC.",
            "Le renommage met à jour le nom réel de la VM/LXC ainsi que les ACL, snapshots, backups et règles firewall liées.",
          ]
        : [
            "Interface: added a Rename button on VM and LXC detail pages.",
            "Renaming updates the real VM/LXC name plus linked ACLs, snapshots, backups, and firewall rules.",
          ],
    },
    {
      v: "0.6.24",
      items: fr
        ? [
            "LXC : le hostname interne du conteneur est maintenant synchronisé avec le nom choisi à la création, au restore et au renommage.",
            "Les fichiers `/etc/hostname` et `/etc/hosts` du rootfs ne restent plus bloqués à la valeur générique `lxcname` des templates.",
          ]
        : [
            "LXC: the container's internal hostname is now synchronized with the chosen name on create, restore, and rename.",
            "The rootfs `/etc/hostname` and `/etc/hosts` files no longer stay stuck on the template's generic `lxcname` value.",
          ],
    },
    {
      v: "0.6.23",
      items: fr
        ? [
            "Bridge réseau : correction de la création persistante via NetworkManager qui échouait avec `bridge.forward-delay value '0' is out of range`.",
            "Virtua ne force plus `bridge.forward-delay=0` dans `nmcli`; NetworkManager conserve sa valeur valide par défaut selon l’état STP.",
          ]
        : [
            "Network bridge: fixed persistent bridge creation through NetworkManager failing with `bridge.forward-delay value '0' is out of range`.",
            "Virtua no longer forces `bridge.forward-delay=0` in `nmcli`; NetworkManager keeps its valid default value based on STP state.",
          ],
    },
    {
      v: "0.6.22",
      items: fr
        ? [
            "Bridge réseau : correction du rollback automatique quand un bridge avec uplink physique est créé en IPv4 statique sans gateway saisie.",
            "En mode Static IPv4 + Physical Uplink, Virtua réutilise maintenant automatiquement la gateway actuelle de l’uplink avant de déplacer l’IP sur le bridge.",
            "L’interface précise que la gateway peut rester vide dans ce cas; si aucune gateway n’est fournie ni détectable, une erreur claire est affichée.",
          ]
        : [
            "Network bridge: fixed automatic rollback when creating a bridge with a physical uplink in static IPv4 mode without entering a gateway.",
            "In Static IPv4 + Physical Uplink mode, Virtua now automatically reuses the uplink's current gateway before moving the IP onto the bridge.",
            "The UI now explains that the gateway may be left empty in this case; if no gateway is provided or detectable, a clear error is shown.",
          ],
    },
    {
      v: "0.6.21",
      items: fr
        ? [
            "USB persistant : les imprimantes USB passées à une VM ou un LXC ne dépendent plus du Bus/Device volatile après redémarrage ou rebranchement.",
            "CUPS en LXC : le montage USB persistant expose `/dev/bus/usb`, ce qui évite de devoir rattacher l’imprimante quand son adresse USB change.",
            "Paramètres SSH : nouveau panneau Accès SSH avec modes clé uniquement, clé + login/mot de passe ou login/mot de passe uniquement, génération de clé administrateur et téléchargement de la clé privée.",
          ]
        : [
            "Persistent USB: USB printers passed through to a VM or LXC no longer depend on the volatile Bus/Device address after reboot or replug.",
            "CUPS in LXC: persistent USB mounting exposes `/dev/bus/usb`, avoiding manual re-attach when the printer USB address changes.",
            "SSH settings: new SSH Access panel with key-only, key + password login, or password-only login modes, admin key generation, and private-key download.",
          ],
    },
    {
      v: "0.6.20",
      items: fr
        ? [
            "Périphériques USB host : ajout de la détection USB et de l'attache/détache vers VM QEMU/libvirt et conteneurs LXC.",
            "Cas imprimante/CUPS : un LXC peut recevoir une imprimante USB du host via `/dev/bus/usb`, avec affichage des périphériques déjà assignés.",
          ]
        : [
            "Host USB devices: added USB discovery plus attach/detach actions for QEMU/libvirt VMs and LXC containers.",
            "Printer/CUPS workflow: an LXC can receive a host USB printer through `/dev/bus/usb`, with attached-device status shown in the UI.",
          ],
    },
    {
      v: "0.6.19",
      items: fr
        ? [
            "Boot UEFI : correction du boot primaire sur les VM dont le XML libvirt utilise `<os firmware='efi'>`; le choix CD-ROM/ISO est maintenant réellement écrit et relu après refresh.",
            "Correction post-déploiement : les VM UEFI déjà existantes peuvent maintenant passer de `hd` à `cdrom` via l'édition des ressources ou l'insertion ISO.",
          ]
        : [
            "UEFI boot: fixed primary boot updates for VMs whose libvirt XML uses `<os firmware='efi'>`; CD-ROM/ISO selection is now actually written and read back after refresh.",
            "Post-deploy fix: existing UEFI VMs can now switch from `hd` to `cdrom` through resource edit or ISO insertion.",
          ],
    },
    {
      v: "0.6.18",
      items: fr
        ? [
            "Boot ISO : correction de l'écriture persistante du périphérique de démarrage; le choix manuel CD-ROM/ISO est maintenant appliqué sur le XML libvirt inactif relu après refresh.",
            "Attache ISO : les nouveaux lecteurs CD-ROM utilisent maintenant un target SATA libre au lieu de forcer `sda`, ce qui évite les conflits et les états ambigus avec les disques existants.",
          ]
        : [
            "ISO boot: fixed persistent boot-device writes; manual CD-ROM/ISO selection is now applied to the inactive libvirt XML that the UI reads after refresh.",
            "ISO attach: new CD-ROM devices now use a free SATA target instead of forcing `sda`, avoiding conflicts and ambiguous states with existing disks.",
          ],
    },
    {
      v: "0.6.17",
      items: fr
        ? [
            "Disques VM : l'ajout d'un disque existant liste maintenant seulement les disques VM disponibles et non attachés, avec résolution serveur par pool.",
            "Boot ISO : insérer un ISO force maintenant le démarrage primaire sur CD-ROM/ISO et l'affichage lit la configuration persistante pour respecter les changements manuels après refresh.",
          ]
        : [
            "VM disks: attaching an existing disk now lists only available, unattached VM disks, resolved server-side by storage pool.",
            "ISO boot: inserting an ISO now sets CD-ROM/ISO as the primary boot device, and the UI reads persistent configuration so manual boot changes survive refresh.",
          ],
    },
    {
      v: "0.6.16",
      items: fr
        ? [
            "Création et destruction de VM : possibilité d'attacher un disque existant à la création, de choisir l'effacement du disque lors de la suppression et de sélectionner un disque existant dans l'ajout de matériel.",
            "Topologie CPU et workflow de boot : correction du suivi du périphérique de boot pour éviter les valeurs visuellement figées après refresh.",
          ]
        : [
            "VM create/delete workflow: you can now attach an existing disk during creation, choose whether to delete the disk when removing a VM, and attach an existing disk from hardware edit.",
            "CPU topology and boot workflow: fixed boot device tracking so the UI no longer appears stuck after a refresh.",
          ],
    },
    {
      v: "0.6.15",
      items: fr
        ? [
            "Correctif paquet Debian : le post-installation installe maintenant le placeholder `virtua` dans `/usr/bin/virtua` et ne crée `/usr/local/bin/virtua` qu'en best-effort, évitant l'échec `Aucun fichier ou dossier de ce nom` sur des images minimales.",
            "Le paquet peut maintenant terminer sa configuration et lancer le provisioning Virtua en arrière-plan sur VirtuaOS/Debian 13.",
          ]
        : [
            "Debian package fix: post-install now installs the `virtua` placeholder in `/usr/bin/virtua` and creates `/usr/local/bin/virtua` only as best-effort, avoiding `No such file or directory` failures on minimal images.",
            "The package can now finish configuration and start Virtua provisioning in the background on VirtuaOS/Debian 13.",
          ],
    },
    {
      v: "0.6.14",
      items: fr
        ? [
            "Correctif login/CSRF : les cookies de session utilisent maintenant le mode secure automatique, ce qui évite l'erreur `Missing csrf secret` sur le port HTTP local `:8441` quand HTTPS est aussi disponible.",
            "Le paramètre `AUXINUX_SECURE_COOKIE=1|0` reste disponible pour forcer explicitement le comportement en production ou derrière un proxy.",
          ]
        : [
            "Login/CSRF fix: session cookies now use automatic secure mode, avoiding `Missing csrf secret` on the local HTTP `:8441` port when HTTPS is also available.",
            "`AUXINUX_SECURE_COOKIE=1|0` remains available to explicitly force the behavior in production or behind a proxy.",
          ],
    },
    {
      v: "0.6.13",
      items: fr
        ? [
            "Audit de sécurité : correction d'un risque critique d'attachement ISO par chemin serveur arbitraire et activation réelle de la protection CSRF sur les routes mutantes.",
            "Robustesse CLI : `virtua <type> autostart <id>` sans argument affiche maintenant le statut au lieu d'activer l'autostart par défaut.",
            "Performance VM : activation des IOThreads pour disques virtio-blk et du multiqueue virtio-net afin d'améliorer les performances disque/réseau des VM.",
          ]
        : [
            "Security audit: fixed a critical arbitrary server-path ISO attachment risk and enabled actual CSRF protection on mutating routes.",
            "CLI robustness: `virtua <type> autostart <id>` without an argument now shows status instead of enabling autostart by default.",
            "VM performance: enabled IOThreads for virtio-blk disks and virtio-net multiqueue to improve VM disk/network throughput.",
          ],
    },
    {
      v: "0.6.12",
      items: fr
        ? [
            "Virtua CLI : `autostart` est maintenant disponible pour `vm`, `lxc` et `docker` avec la forme `virtua <type> autostart <id> [on|off|status]`.",
            "`virtua gui` reste dans l'interface `dialog` après les actions simples et affiche les résultats dans une boîte de message au lieu de retomber sur l'écran terminal.",
            "Docker mappe Autostart sur la restart policy Docker (`unless-stopped` quand activé, `no` quand désactivé).",
          ]
        : [
            "Virtua CLI: `autostart` is now available for `vm`, `lxc`, and `docker` as `virtua <type> autostart <id> [on|off|status]`.",
            "`virtua gui` stays inside the `dialog` interface after simple actions and shows results in a message box instead of dropping back to the terminal screen.",
            "Docker maps Autostart to the Docker restart policy (`unless-stopped` when enabled, `no` when disabled).",
          ],
    },
    {
      v: "0.6.11",
      items: fr
        ? [
            "Virtua CLI : ajout de `virtua vm autostart <nom> [on|off|status]` pour gérer le démarrage automatique sans passer par `virsh`.",
            "`virtua gui` est maintenant branché sur une interface terminal `dialog` minimale pour consulter l'état, lister les ressources et lancer les actions courantes.",
          ]
        : [
            "Virtua CLI: added `virtua vm autostart <name> [on|off|status]` to manage VM autostart without using `virsh` directly.",
            "`virtua gui` is now wired to a minimal `dialog` terminal UI for status, resource listing, and common actions.",
          ],
    },
    {
      v: "0.6.10",
      items: fr
        ? [
            "VM : l'option Autostart peut maintenant être modifiée après création depuis la fenêtre Edit Resources.",
            "Le changement applique directement `virsh autostart` ou `virsh autostart --disable` via le serveur Virtua existant.",
          ]
        : [
            "VM: Autostart can now be changed after creation from the Edit Resources dialog.",
            "The change applies `virsh autostart` or `virsh autostart --disable` through the existing Virtua server path.",
          ],
    },
    {
      v: "0.6.9",
      items: fr
        ? [
            "Correctif performance VM : Virtua force maintenant une topologie CPU libvirt cohérente `1 socket, N cores, 1 thread` au lieu de laisser QEMU/libvirt exposer une topologie socket/core ambiguë.",
            "Les VM créées, importées ou restaurées utilisent `host-passthrough` avec une topologie alignée sur le nombre de vCPU choisi.",
            "Changer le nombre de vCPU dans la configuration réécrit aussi la topologie CPU pour éviter les configurations héritées sous-optimales.",
          ]
        : [
            "VM performance fix: Virtua now forces a coherent libvirt CPU topology `1 socket, N cores, 1 thread` instead of leaving QEMU/libvirt to expose an ambiguous socket/core layout.",
            "Created, imported, or restored VMs use `host-passthrough` with a topology aligned to the selected vCPU count.",
            "Changing the vCPU count in VM configuration also rewrites CPU topology to avoid suboptimal legacy layouts.",
          ],
    },
    {
      v: "0.6.8",
      items: fr
        ? [
            "Correctif libvirt : les disques VM et ISO gérés par Virtua sont maintenant accessibles par le processus QEMU/libvirt.",
            "Les pools de stockage héritent du groupe `libvirt-qemu` quand disponible; les qcow2 et les ISO sont normalisés en permissions sûres pour éviter `Permission non accordée` au démarrage.",
            "L'install/upgrade répare aussi les permissions et les règles AppArmor libvirt pour `/var/lib/auxinuxvirtual/pools`, ainsi que les dossiers ISO `/var/lib/libvirt/images/isos`.",
          ]
        : [
            "Libvirt fix: VM disks and ISO media managed by Virtua are now accessible to the QEMU/libvirt process.",
            "Storage pools inherit the `libvirt-qemu` group when available; qcow2 files and ISOs are normalized with safe permissions to avoid `Permission denied` on VM start.",
            "Install/upgrade also repairs permissions and libvirt AppArmor rules for `/var/lib/auxinuxvirtual/pools`, plus ISO folders under `/var/lib/libvirt/images/isos`.",
          ],
    },
    {
      v: "0.6.7",
      items: fr
        ? [
            "Support serveur SPICE pour Desktop NG : nouveau ticket `/api/desktop/resources/:id/console/spice-ticket` et WebSocket public `/api/ws/spice`.",
            "Les VM créées ou importées reçoivent maintenant une console SPICE libvirt liée à `127.0.0.1`, avec VNC conservé en fallback.",
            "Transport SPICE expérimental : Virtua relaie le socket QEMU via WebSocket authentifié, sans clipboard/USB/audio/resize avancé pour l'instant.",
          ]
        : [
            "Server-side SPICE support for Desktop NG: new `/api/desktop/resources/:id/console/spice-ticket` ticket and public `/api/ws/spice` WebSocket.",
            "Created or imported VMs now receive a libvirt SPICE console bound to `127.0.0.1`, while VNC remains available as fallback.",
            "Experimental SPICE transport: Virtua relays the QEMU socket through an authenticated WebSocket, without clipboard/USB/audio/advanced resize yet.",
          ],
    },
    {
      v: "0.6.6",
      items: fr
        ? [
            "Correctif console Desktop NG : les WebSockets `/api/ws/term` et `/api/ws/vnc` sont maintenant relayés aussi sur le listener HTTPS public.",
            "Diagnostic plus clair : un accès HTTP normal aux endpoints WebSocket retourne `426 Upgrade Required` au lieu d'un 404 ambigu.",
            "Documentation ajoutée pour vérifier le reverse proxy WebSocket et les en-têtes `Upgrade` / `Connection`.",
          ]
        : [
            "Desktop NG console fix: `/api/ws/term` and `/api/ws/vnc` WebSockets are now forwarded on the public HTTPS listener too.",
            "Clearer diagnostics: a plain HTTP request to WebSocket endpoints now returns `426 Upgrade Required` instead of an ambiguous 404.",
            "Documentation added for checking WebSocket reverse proxy forwarding and `Upgrade` / `Connection` headers.",
          ],
    },
    {
      v: "0.6.5",
      items: fr
        ? [
            "Alignement de l'API Desktop serveur avec le nouveau client Rust NG.",
            "Tickets console Desktop renforcés : contexte utilisateur, appareil, ressource et mode conservé côté serveur.",
            "URLs WebSocket Desktop sécurisées : refus des liens localhost non joignables sans `AUXINUX_PUBLIC_HOST`.",
            "Validation confirmée côté serveur avant toute ouverture VM, LXC ou Docker depuis le client desktop.",
          ]
        : [
            "Server Desktop API aligned with the new Rust NG client.",
            "Hardened Desktop console tickets: user, device, resource and mode context kept server-side.",
            "Safer Desktop WebSocket URLs: localhost links are rejected unless `AUXINUX_PUBLIC_HOST` is configured.",
            "Server-side validation confirmed before opening any VM, LXC or Docker from the desktop client.",
          ],
    },
    {
      v: "0.6.4",
      items: fr
        ? [
            "Correctif création VM : évite le conflit de périphérique SDA quand un disque SATA et un ISO/CD-ROM sont utilisés ensemble.",
            "Sélection du bridge réseau corrigée : la liste des bridges est disponible sans dépendre de l'activation de la section Réseau.",
            "Stabilisation post-déploiement de la création VM avec disque, ISO et choix du bus.",
          ]
        : [
            "VM creation fix: avoids the SDA device conflict when a SATA disk and an ISO/CD-ROM are used together.",
            "Network bridge selection fixed: the bridge list is available without depending on the Network section being enabled.",
            "Post-deploy stabilization for VM creation with disk, ISO and bus selection.",
          ],
    },
    {
      v: "0.6.3",
      items: fr
        ? [
            "Téléchargement admin des templates depuis la page Templates.",
            "Export/partage de template VM plus complet : le téléchargement VM inclut l'archive .tar.gz et son JSON sidecar.",
            "Correctifs VM hardware : switch UEFI/BIOS, détachement disque, ajout disque, disque optionnel et choix du bus disque.",
            "Modernisation visuelle UI/CLI : Mode Simple, animations et rendu CLI plus lisible.",
          ]
        : [
            "Admin template downloads from the Templates page.",
            "More complete VM template export/sharing: VM downloads include the .tar.gz archive and its JSON sidecar.",
            "VM hardware fixes: UEFI/BIOS switch, disk detach, disk attach, optional disk and disk bus selection.",
            "UI/CLI visual modernization: Simple Mode, animations and a clearer CLI output.",
          ],
    },
    {
      v: "0.6.2",
      items: fr
        ? [
            "Vue Stockage dans la barre latérale : affiche maintenant les pools, les ISO/Templates et la section Templates.",
            "Clonage de VM directement depuis la page de détail (bouton Copier).",
            "Export d'une VM en template (admin) : génère un archive .tar.gz + JSON sidecar au format dépôt.",
            "Version unique : le CLI, l'interface web et le paquet lisent tous la même source (package.json).",
          ]
        : [
            "Storage sidebar: now shows pools, ISO/Templates and the Templates section.",
            "Clone VM directly from the detail page (Copy button).",
            "Export VM as template (admin): generates a .tar.gz archive + JSON sidecar in depot format.",
            "Single version source: CLI, web UI and package all read from the same source (package.json).",
          ],
    },
    {
      v: "0.6.1",
      items: fr
        ? [
            "Catalogue de templates depuis le dépôt (VM Templates + ISO) avec modal de prévisualisation.",
            "Boutons Reset forcé (hard reset) et Forcer l'arrêt (virsh destroy) sur la page VM.",
            "Statistiques CPU/RAM collapsibles dans la console — affichées inline quand réduites.",
            "Lien Templates dans la barre latérale (section Stockage).",
            "Section source de création de VM toujours visible (même avec ?node=).",
          ]
        : [
            "Template catalog from depot (VM Templates + ISO) with preview modal.",
            "Force Reset (hard reset) and Force Stop (virsh destroy) buttons on the VM detail page.",
            "Collapsible CPU/RAM stats strip in console — shown inline when collapsed.",
            "Templates link in the sidebar (Storage section).",
            "VM creation source section always visible (even with ?node= param).",
          ],
    },
    {
      v: "0.6.0",
      items: fr
        ? [
            "Rafraîchissement visuel de l'interface Virtua.",
            "Amélioration de la page détail VM avec cartes de synthèse réseau et stockage.",
            "Correctifs packaging Debian pour la publication du dépôt VIRTUA.",
          ]
        : [
            "Visual refresh of the Virtua interface.",
            "Improved VM detail page with network and storage summary cards.",
            "Debian packaging fixes for publishing the VIRTUA repository.",
          ],
    },
    {
      v: "0.5.0",
      items: fr
        ? [
            "CLI bilingue (anglais / français) avec « virtua setlang FR | EN ».",
            "Nouvelles commandes CLI : version, health, list, set, console, clone, et une interface interactive (gui / menu).",
            "Correctif majeur : le pont réseau de l'hôte survit désormais aux redémarrages sur toutes les piles (ifupdown, netplan, NetworkManager), avec préservation de l'IPv6.",
            "Cette page « À propos » avec les notes de version et l'aide.",
          ]
        : [
            "Bilingual CLI (English / French) with “virtua setlang FR | EN”.",
            "New CLI commands: version, health, list, set, console, clone, and an interactive interface (gui / menu).",
            "Major fix: the host network bridge now survives reboots on every stack (ifupdown, netplan, NetworkManager), with IPv6 preserved.",
            "This “About” page with patch notes and help.",
          ],
    },
    {
      v: "0.4.0",
      items: fr
        ? [
            "Sauvegardes et snapshots à chaud (LXC / VM) sans gel de la machine.",
            "Sauvegardes compressées en zstd (plus petites et plus rapides) avec restauration souple (telle quelle ou modifiée).",
            "Barres de progression de sauvegarde réelles (octets réellement traités).",
            "Page Journaux avec onglets Tâches, Audit et Sécurité (évènements de sécurité immuables).",
            "Templates de VM et d'ISO.",
          ]
        : [
            "Hot backups and snapshots (LXC / VM) without freezing the machine.",
            "Backups compressed with zstd (smaller and faster) with flexible restore (as-is or modified).",
            "Real backup progress bars (actual bytes processed).",
            "Logs page with Tasks, Audit and Security tabs (immutable security events).",
            "VM and ISO templates.",
          ],
    },
    {
      v: "0.3.0",
      items: fr
        ? [
            "Réseau OVH / cloud : IP failover, pont avec MAC épinglée et garde-fous anti-lockout.",
            "Gestion du pare-feu.",
            "Vue multi-nœuds / datacenter.",
          ]
        : [
            "OVH / cloud networking: failover IP, bridge with pinned MAC and anti-lockout safeguards.",
            "Firewall management.",
            "Multi-node / datacenter view.",
          ],
    },
    {
      v: "0.2.0",
      items: fr
        ? [
            "Renforcement de la sécurité : journal d'audit, accès par rôles (ACL), MFA.",
            "Comptes et permissions par utilisateur.",
          ]
        : [
            "Security hardening: audit log, role-based access (ACL), MFA.",
            "Per-user accounts and permissions.",
          ],
    },
    {
      v: "0.1.0",
      items: fr
        ? [
            "Première version : gestion des machines virtuelles (KVM/QEMU), conteneurs LXC et Docker.",
            "Interface web avec console live (noVNC / SPICE).",
            "Pools de stockage et bibliothèque d'ISO.",
          ]
        : [
            "First release: manage virtual machines (KVM/QEMU), LXC containers and Docker.",
            "Web interface with live console (noVNC / SPICE).",
            "Storage pools and ISO library.",
          ],
    },
  ];

  const help: Array<{ title: string; body: string }> = fr
    ? [
        { title: "Machines", body: "Créez, démarrez, arrêtez et clonez vos VM, conteneurs LXC et Docker depuis le menu de gauche." },
        { title: "Console", body: "Ouvrez une console texte ou graphique sur n'importe quelle machine pour y travailler directement." },
        { title: "Stockage", body: "Gérez les pools de stockage, la bibliothèque d'ISO/templates et les disques virtuels." },
        { title: "Réseau", body: "Configurez les ponts, le NAT et le pare-feu de l'hôte." },
        { title: "Sauvegardes & snapshots", body: "Protégez et restaurez vos machines, à chaud, avec compression zstd." },
        { title: "Tout en terminal", body: "Tout est aussi accessible via la commande « virtua ». Essayez « virtua --help » ou l'interface « virtua gui »." },
      ]
    : [
        { title: "Machines", body: "Create, start, stop and clone your VMs, LXC containers and Docker from the left menu." },
        { title: "Console", body: "Open a text or graphical console on any machine to work on it directly." },
        { title: "Storage", body: "Manage storage pools, the ISO/template library and virtual disks." },
        { title: "Network", body: "Configure the host bridges, NAT and firewall." },
        { title: "Backups & snapshots", body: "Protect and restore your machines, hot, with zstd compression." },
        { title: "Everything in the terminal", body: "Everything is also available through the “virtua” command. Try “virtua --help” or the “virtua gui” interface." },
      ];

  return (
    <div className="max-w-3xl mx-auto p-6 space-y-8">
      <header>
        <h1 className="text-2xl font-semibold text-text-100">{L("About", "À propos")}</h1>
        <p className="text-sm text-text-500 mt-1">AuxiNux Virtua Control · v{__APP_VERSION__}</p>
      </header>

      {/* Developer */}
      <section className="rounded-lg border border-surface-600 bg-surface-800/50 p-5">
        <h2 className="text-xs font-semibold uppercase tracking-wide text-text-500 mb-2">{L("Developer", "Développeur")}</h2>
        <p className="text-text-100 font-medium">André Porlier <span className="text-text-500">(AuxiNux)</span></p>
      </section>

      {/* Patch notes */}
      <section>
        <h2 className="text-lg font-semibold text-text-100 mb-3">{L("Patch notes", "Notes de version")}</h2>
        <div className="space-y-4">
          {releases.map((r) => (
            <div key={r.v} className="rounded-lg border border-surface-600 bg-surface-800/50 p-4">
              <div className="flex items-center gap-2 mb-2">
                <span className="text-sm font-semibold text-accent-400">v{r.v}</span>
              </div>
              <ul className="list-disc list-inside space-y-1 text-sm text-text-300">
                {r.items.map((item, i) => <li key={i}>{item}</li>)}
              </ul>
            </div>
          ))}
        </div>
      </section>

      {/* Help */}
      <section>
        <h2 className="text-lg font-semibold text-text-100 mb-1">{L("Help", "Aide")}</h2>
        <p className="text-sm text-text-500 mb-3">
          {L(
            "Virtua manages virtualization on your server from one place — virtual machines, LXC containers and Docker, with their storage, network, backups and consoles.",
            "Virtua gère la virtualisation de votre serveur depuis un seul endroit — machines virtuelles, conteneurs LXC et Docker, avec leur stockage, réseau, sauvegardes et consoles.",
          )}
        </p>
        <div className="grid gap-3 sm:grid-cols-2">
          {help.map((h) => (
            <div key={h.title} className="rounded-lg border border-surface-600 bg-surface-800/50 p-4">
              <h3 className="text-sm font-semibold text-text-100 mb-1">{h.title}</h3>
              <p className="text-sm text-text-400">{h.body}</p>
            </div>
          ))}
        </div>
      </section>
    </div>
  );
}
