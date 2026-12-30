# Version 0.8.1

Les listes ne bougent plus toutes seules.

- En mode Cloud sur un VDM, les nœuds et les machines gardent le même ordre à
  chaque actualisation, dans l'inventaire comme dans la console : par nœud,
  puis par type, puis par nom. Avant, l'ordre suivait celui des réponses des
  nœuds et changeait aussi quand une machine démarrait ou s'arrêtait.
- Même correction en mode Proxmox.
- La correction est dans le client : elle agit aussi avec un VDM plus ancien.
