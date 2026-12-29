import React, { createContext, useContext, useMemo, useState, ReactNode } from "react";

export type Language = "fr" | "en";

type Dictionary = Record<string, string>;

const translations: Record<Language, Dictionary> = {
  fr: {
    // Layout
    "nav.console": "Console",
    "nav.dashboard": "Dashboard",
    "nav.inventory": "Inventaire",
    "nav.vm": "VM",
    "nav.lxc": "LXC",
    "nav.docker": "Docker",
    "nav.tasks": "Tâches",
    "nav.settings": "Connexion",
    "nav.local_settings": "Configuration",
    "nav.storage": "Stockage",
    "nav.unified": "Mode Unifié",
    "nav.disposable": "Jetables",
    "layout.nodes": "Noeuds",
    "layout.no_connection": "Aucune connexion",
    "layout.local_mode": "Virtua Local",
    "layout.remote_mode": "Mode frame local",
    "layout.subtitle_local": "sync",
    "layout.subtitle_remote": "Console texte et graphique pour Docker, LXC et VM",
    "layout.active_operations": "opération(s) active(s)",
    "layout.logout": "Déconnexion",
    "layout.back_choice": "Retour au choix",
    "layout.expand": "Agrandir",
    "layout.collapse": "Réduire",

    // General
    "general.cancel": "Annuler",
    "general.search": "Rechercher...",
    "general.all": "Tout",
    "general.address": "Adresse",
    "general.owner": "Propriétaire",
    "general.uptime": "Uptime",
    "general.cpu": "CPU",
    "general.ram": "RAM",
    "general.storage": "Stockage",
    "general.unknown": "inconnu",
    "general.yes": "Oui",
    "general.no": "Non",
    "general.authorized": "autorisé",
    "general.denied": "refusé",

    // Dashboard
    "dash.title": "Vue d'ensemble",
    "dash.desc_local": "État local de cet ordinateur et des VM gérées par Virtua Desktop.",
    "dash.desc_remote": "Pilotage des ressources Virtua accessibles à cette session.",
    "dash.session": "Session",
    "dash.offline": "hors ligne",
    "dash.nodes_avail": "noeuds disponibles",
    "dash.vms": "machines virtuelles",
    "dash.lxcs": "conteneurs système",
    "dash.dockers": "conteneurs applicatifs",
    "dash.node_state": "État des noeuds",
    "dash.local_node_state": "État du noeud local",
    "dash.computer": "Ordinateur",
    "dash.cores": "Cores",
    "dash.recent_tasks": "Dernières tâches",
    "dash.no_tasks": "Aucune tâche récente.",

    // Console
    "console.title": "Consoles",
    "console.admin_access": "ADMIN / accès complet",
    "console.user_access": "Machines associées",
    "console.guest_agent": "Agent invité",
    "console.term_text": "Terminal texte",
    "console.term_graphical": "Console graphique",
    "console.no_perm": "Vous n'avez pas la permission console sur cette machine.",
    "console.no_machine": "Aucune machine accessible.",
    "console.start": "Démarrer",
    "console.stop": "Arrêter",
    "console.restart": "Redémarrer",
    "console.config": "Configuration",
    "console.power": "Alimentation",
    "console.stop_title": "Arrêter",
    "console.stop_desc": "Choisis comment Virtua Desktop doit arrêter cette machine.",
    "console.stop_os": "Envoyer un signal à l'OS",
    "console.stop_os_desc": "Demande un arrêt propre. L'OS invité peut prendre quelques secondes.",
    "console.stop_force": "Fermer la machine maintenant",
    "console.stop_force_desc": "Force la fermeture QEMU. Équivalent à couper le courant.",
    "console.connected": "Connecté",
    "console.disconnected": "Déconnecté",
    "console.error": "Erreur WebSocket console",
    "console.show_list": "Afficher la liste des machines",
    "console.hide_list": "Replier la liste des machines",
    "console.show_details": "Afficher les barres d'information",
    "console.hide_details": "Replier les barres d'information",
    "console.enter_focus": "Mode console : replier toutes les barres",
    "console.exit_focus": "Quitter le mode console",

    // Auth / Usage Mode
    "auth.connect": "Se connecter",
    "auth.username": "Nom d'utilisateur",
    "auth.password": "Mot de passe",
    "auth.endpoint": "Adresse du serveur",
    "mode.title": "Comment voulez-vous utiliser Virtua ?",
    "mode.local": "Mode Local",
    "mode.local_desc": "Gérer les VM, LXC et conteneurs Docker de cet ordinateur. Recommandé.",
    "mode.remote": "Mode Client",
    "mode.remote_desc": "Se connecter à un serveur Virtua ou à un VDM (Cloud)",
    "mode.proxmox": "Proxmox VE",
    "mode.proxmox_desc": "Se connecter directement à un serveur Proxmox VE 9 : VM, conteneurs, consoles.",
    "mode.not_avail": "Non disponible sur cet appareil",

    // Saved servers
    "conn.saved": "Serveurs enregistrés",
    "conn.this_computer": "Cet ordinateur",
    "conn.open": "Ouvrir",
    "conn.password_needed": "Mot de passe requis",
    "conn.session_kept": "Connexion mémorisée",
    "conn.last_used": "Utilisé",
    "conn.rename": "Renommer",
    "conn.forget": "Oublier ce serveur",
    "conn.forget_ask": "Oublier ce serveur ? Sa session est fermée et sa carte retirée d'ici.",
    "conn.save": "Enregistrer",
    "conn.add": "Ajouter un serveur…",
    "conn.add_proxmox": "Ajouter un serveur Proxmox VE…",
    "conn.change_mode": "Changer de mode…",
    "conn.change_mode_hint": "Votre session reste ouverte.",
    "conn.switch": "Changer de serveur",
    "conn.manage": "Un serveur s'ouvre d'un clic. « Oublier » ferme aussi sa session.",
    "conn.sign_out": "Se déconnecter de ce serveur",
    "conn.sign_out_title": "Se déconnecter de",
    "conn.sign_out_desc": "Cet appareil est révoqué sur le serveur : il faudra entrer votre mot de passe pour revenir. Pour seulement passer en mode Local ou voir un autre serveur, utilisez «\u00a0Changer de mode\u00a0» : la session reste ouverte.",
    "conn.sign_out_confirm": "Se déconnecter",
    "conn.sign_out_offline": "Le serveur n'a pas répondu : la session est oubliée ici, mais révoquez aussi cet appareil depuis son interface web.",
    "conn.connecting": "Connexion à",
    "conn.starting": "Démarrage…",
    "conn.unreachable": "Serveur injoignable",
    "conn.unreachable_desc": "Votre session est conservée : elle reprendra dès que le serveur répondra.",
    "conn.local_problem": "Mode local indisponible pour l'instant",
    "conn.retry_in": "Nouvel essai dans",
    "conn.retrying": "Nouvel essai…",
    "conn.retry": "Réessayer",
    "conn.stale": "Affichage du dernier état connu.",
    "conn.back": "Retour au choix du mode",
    "conn.reconnect_to": "Rouvrir la session sur",
    "conn.other_server": "Autre serveur",
    "conn.new_server": "Nouveau serveur",
    "layout.to_local": "Passer en mode Local (la session reste ouverte)",
    "layout.to_remote": "Revenir au serveur",

    // Resources / Inventory
    "res.inventory": "Inventaire",
    "res.add": "Ajouter",
    "res.delete": "Supprimer",
    "res.state": "État",
    "res.name": "Nom",
    "res.node": "Noeud",
    "res.ip": "IP",
    "res.kind": "Type",
    "res.actions": "Actions",

    // Statuses
    "status.online": "En ligne",
    "status.offline": "Hors ligne",
    "status.running": "En cours",
    "status.stopped": "Arrêté",
  },
  en: {
    // Layout
    "nav.console": "Console",
    "nav.dashboard": "Dashboard",
    "nav.inventory": "Inventory",
    "nav.vm": "VM",
    "nav.lxc": "LXC",
    "nav.docker": "Docker",
    "nav.tasks": "Tasks",
    "nav.settings": "Connection",
    "nav.local_settings": "Configuration",
    "nav.storage": "Storage",
    "nav.unified": "Unified mode",
    "nav.disposable": "Disposable",
    "layout.nodes": "Nodes",
    "layout.no_connection": "No connection",
    "layout.local_mode": "Virtua Local",
    "layout.remote_mode": "Local frame mode",
    "layout.subtitle_local": "sync",
    "layout.subtitle_remote": "Text and graphical console for Docker, LXC and VM",
    "layout.active_operations": "active operation(s)",
    "layout.logout": "Logout",
    "layout.back_choice": "Back to choice",
    "layout.expand": "Expand",
    "layout.collapse": "Collapse",

    // General
    "general.cancel": "Cancel",
    "general.search": "Search...",
    "general.all": "All",
    "general.address": "Address",
    "general.owner": "Owner",
    "general.uptime": "Uptime",
    "general.cpu": "CPU",
    "general.ram": "RAM",
    "general.storage": "Storage",
    "general.unknown": "unknown",
    "general.yes": "Yes",
    "general.no": "No",
    "general.authorized": "authorized",
    "general.denied": "denied",

    // Dashboard
    "dash.title": "Overview",
    "dash.desc_local": "Local state of this computer and VMs managed by Virtua Desktop.",
    "dash.desc_remote": "Management of Virtua resources accessible to this session.",
    "dash.session": "Session",
    "dash.offline": "offline",
    "dash.nodes_avail": "available nodes",
    "dash.vms": "virtual machines",
    "dash.lxcs": "system containers",
    "dash.dockers": "application containers",
    "dash.node_state": "Nodes State",
    "dash.local_node_state": "Local Node State",
    "dash.computer": "Computer",
    "dash.cores": "Cores",
    "dash.recent_tasks": "Recent tasks",
    "dash.no_tasks": "No recent tasks.",

    // Console
    "console.title": "Consoles",
    "console.admin_access": "ADMIN / full access",
    "console.user_access": "Associated machines",
    "console.guest_agent": "Guest Agent",
    "console.term_text": "Text terminal",
    "console.term_graphical": "Graphical console",
    "console.no_perm": "You do not have console permission on this machine.",
    "console.no_machine": "No accessible machine.",
    "console.start": "Start",
    "console.stop": "Stop",
    "console.restart": "Restart",
    "console.config": "Configuration",
    "console.power": "Power",
    "console.stop_title": "Stop",
    "console.stop_desc": "Choose how Virtua Desktop should stop this machine.",
    "console.stop_os": "Send OS signal",
    "console.stop_os_desc": "Requests a clean shutdown. The guest OS may take a few seconds.",
    "console.stop_force": "Close machine now",
    "console.stop_force_desc": "Forces QEMU closure. Equivalent to pulling the plug.",
    "console.connected": "Connected",
    "console.disconnected": "Disconnected",
    "console.error": "Console WebSocket error",
    "console.show_list": "Show the machine list",
    "console.hide_list": "Fold the machine list",
    "console.show_details": "Show the information bars",
    "console.hide_details": "Fold the information bars",
    "console.enter_focus": "Console mode: fold every bar",
    "console.exit_focus": "Leave console mode",

    // Auth / Usage Mode
    "auth.connect": "Connect",
    "auth.username": "Username",
    "auth.password": "Password",
    "auth.endpoint": "Server Address",
    "mode.title": "How do you want to use Virtua?",
    "mode.local": "Local Mode",
    "mode.local_desc": "Manage the VMs, LXC and Docker containers of this computer. Recommended.",
    "mode.remote": "Client Mode",
    "mode.remote_desc": "Connect to a Virtua server or a VDM (Cloud)",
    "mode.proxmox": "Proxmox VE",
    "mode.proxmox_desc": "Connect straight to a Proxmox VE 9 server: VMs, containers, consoles.",
    "mode.not_avail": "Not available on this device",

    // Saved servers
    "conn.saved": "Saved servers",
    "conn.this_computer": "This computer",
    "conn.open": "Open",
    "conn.password_needed": "Password required",
    "conn.session_kept": "Connection remembered",
    "conn.last_used": "Used",
    "conn.rename": "Rename",
    "conn.forget": "Forget this server",
    "conn.forget_ask": "Forget this server? Its session is closed and its card removed from here.",
    "conn.save": "Save",
    "conn.add": "Add a server…",
    "conn.add_proxmox": "Add a Proxmox VE server…",
    "conn.change_mode": "Change mode…",
    "conn.change_mode_hint": "Your session stays open.",
    "conn.switch": "Switch server",
    "conn.manage": "A server opens in one click. “Forget” also closes its session.",
    "conn.sign_out": "Sign out from this server",
    "conn.sign_out_title": "Sign out from",
    "conn.sign_out_desc": "This device is revoked on the server: you will need your password to come back. To just go to Local mode or see another server, use “Change mode”: the session stays open.",
    "conn.sign_out_confirm": "Sign out",
    "conn.sign_out_offline": "The server did not answer: the session is forgotten here, but also revoke this device from its web interface.",
    "conn.connecting": "Connecting to",
    "conn.starting": "Starting…",
    "conn.unreachable": "Server unreachable",
    "conn.unreachable_desc": "Your session is kept: it resumes as soon as the server answers.",
    "conn.local_problem": "Local mode unavailable for now",
    "conn.retry_in": "Next try in",
    "conn.retrying": "Trying again…",
    "conn.retry": "Retry",
    "conn.stale": "Showing the last known state.",
    "conn.back": "Back to mode selection",
    "conn.reconnect_to": "Reopen the session on",
    "conn.other_server": "Other server",
    "conn.new_server": "New server",
    "layout.to_local": "Go to Local mode (the session stays open)",
    "layout.to_remote": "Back to the server",

    // Resources / Inventory
    "res.inventory": "Inventory",
    "res.add": "Add",
    "res.delete": "Delete",
    "res.state": "State",
    "res.name": "Name",
    "res.node": "Node",
    "res.ip": "IP",
    "res.kind": "Kind",
    "res.actions": "Actions",

    // Statuses
    "status.online": "Online",
    "status.offline": "Offline",
    "status.running": "Running",
    "status.stopped": "Stopped",
  },
};

type LanguageContextType = {
  language: Language;
  setLanguage: (lang: Language) => void;
  t: (key: string, fallback?: string) => string;
};

const LanguageContext = createContext<LanguageContextType | undefined>(undefined);

export function LanguageProvider({ children }: { children: ReactNode }) {
  const [language, setLangState] = useState<Language>(() => {
    const stored = localStorage.getItem("virtua-lang");
    if (stored === "fr" || stored === "en") return stored;
    return navigator.language.startsWith("fr") ? "fr" : "en";
  });

  // One value per language: `t` is a dependency of many memos.
  const value = useMemo<LanguageContextType>(() => ({
    language,
    setLanguage: (lang) => {
      localStorage.setItem("virtua-lang", lang);
      setLangState(lang);
    },
    t: (key, fallback) => translations[language][key] || fallback || key,
  }), [language]);

  return (
    <LanguageContext.Provider value={value}>
      {children}
    </LanguageContext.Provider>
  );
}

export function useLanguage() {
  const context = useContext(LanguageContext);
  if (!context) {
    throw new Error("useLanguage must be used within a LanguageProvider");
  }
  return context;
}
