# Version 0.8.0

Les serveurs sont mémorisés : passer de Local à Cloud ou à Proxmox ne
redemande plus de connexion. Client plus léger sur les trois systèmes, et
suite de l'audit de sécurité.

Connexions mémorisées
- Changer de mode garde la session. Le dernier inventaire connu s'affiche
  tout de suite, puis se met à jour en arrière-plan.
- Au redémarrage de l'application, la reconnexion est silencieuse.
- Serveur injoignable, en erreur (5xx) ou qui limite les requêtes (429) : la
  session est conservée, l'écran dit « Serveur injoignable » avec un bouton
  Réessayer et des essais automatiques de plus en plus espacés. Le formulaire
  de connexion ne revient que si le serveur refuse vraiment la session
  (appareil révoqué, compte désactivé) ; l'adresse et le compte y sont
  déjà remplis.
- Plusieurs serveurs Virtua, VDM et Proxmox : une carte par serveur sur les
  pages de mode et de connexion, à renommer ou à oublier, et un menu dans
  l'en-tête pour passer de l'un à l'autre.
- « Changer de mode » et « Se déconnecter de ce serveur » sont deux actions
  séparées. La seconde révoque l'appareil et demande confirmation.
- La session de la version 0.7 est reprise sans se reconnecter.

Identifiants
- Un jeton par serveur, dans le trousseau du système, lié à son adresse : il
  n'est jamais envoyé à un autre hôte, même par une redirection. Le mot de
  passe d'un serveur Virtua n'est jamais enregistré.
- Linux sans service de secrets (AuxiNux OS) : fichier privé 0600 dans les
  données de l'application, au lieu du stockage de la page web.
- Le nouveau jeton est enregistré avant d'être utilisé. Une réponse perdue en
  route ne ferme plus la session avec un serveur Virtua récent.
- Proxmox : le ticket est renouvelé sans intervention. « Rester connecté »
  garde le mot de passe ou le secret du jeton, dans le trousseau seulement :
  sans trousseau, il faut le retaper à chaque lancement.

Mode Cloud
- L'inventaire est lu souvent pendant une opération, rarement au repos, et plus
  du tout quand la fenêtre est masquée : environ 9 requêtes par minute au
  repos au lieu de 40.
- Les connexions HTTPS sont réutilisées au lieu d'être rouvertes à chaque
  requête, et chaque requête a un délai maximal.
- Une actualisation sans changement ne redessine plus rien.

Consoles
- Une console coupée se reconnecte seule (sept essais), avec un nouveau
  ticket. SPICE ne le fait que dans la fenêtre active : QEMU ne sert qu'un
  client SPICE à la fois.
- La console s'ouvre directement dans le bon mode, et une machine arrêtée est
  annoncée comme telle.
- Terminal : taille envoyée dès l'ouverture, Entrée rouvre une session fermée.
- Le son SPICE de secours fonctionne à nouveau (il était bloqué par la
  politique de sécurité de la page).

Mode Local
- L'inventaire n'attend plus les agents invités : l'interface ne se fige plus
  quand une VM n'a pas d'agent.
- Importer, exporter, réinitialiser ou convertir une machine ne bloque plus le
  reste de l'application.
- « Redémarrer » demande d'abord l'arrêt à l'invité et ne force qu'ensuite.
- Un export, un import ou une conversion interrompus ne laissent plus de
  fichier à moitié écrit à la place du bon.
- Les téléchargements repris vérifient que le fichier n'a pas changé sur le
  serveur.
- Un instantané dont le fichier est momentanément absent (disque externe
  débranché) n'est plus effacé de la liste.
- Les fichiers `.vmtmp` et les modèles importés ne peuvent plus désigner un
  fichier de l'ordinateur hôte.
- Windows : les dossiers du PATH contenant des espaces ou des variables sont
  trouvés.
- Linux avec une carte NVIDIA : le rendu DMA-BUF de WebKitGTK, source d'écrans
  vides, est désactivé seulement quand c'est elle qui affiche.

Interface
- Les pages et les consoles se chargent à la demande : 292 Ko de code au
  lancement au lieu de 1 205 Ko.
- Dans les listes, un clic sélectionne la ligne ; le nom ou un double-clic
  ouvre la machine. Les boutons agissent toujours sur leur propre ligne.

Le client reste compatible avec les serveurs Virtua plus anciens.
