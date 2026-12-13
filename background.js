/**
 * @fileoverview Service Worker principal (Manifest V3) pour Check Anime & Scans.
 * Gère les alarmes, le menu contextuel, la synchronisation et la persistance.
 */

import { checkBookmarksForUpdates, restoreDomainRulesFromStorage, isBookmarkMigrationIgnored, migrateStoredUrlsAndBookmarks } from './background/scraper.js';
import { syncStorageWithGist } from './background/gist-sync.js';
import { CONSTANTS, extractEpisodeNumber, updateBadgeCount, getAppSettings, getDomainRoot } from './utils.js';

// Restauration immédiate des règles de redirection multi-domaines au réveil du Service Worker
restoreDomainRulesFromStorage().catch(() => {});

// Initialisation à l'installation ou mise à jour de l'extension
chrome.runtime.onInstalled.addListener(async () => {
    console.log("Extension installée, configuration de l'alarme et des menus.");
    await restoreDomainRulesFromStorage();
    await restoreBadge();
    setupAlarm();
    setupContextMenus();
    await checkBookmarksForUpdates();
    await syncStorageWithGist();
});

// Initialisation au démarrage du navigateur
chrome.runtime.onStartup.addListener(async () => {
    await restoreDomainRulesFromStorage();
    await restoreBadge();
    setupAlarm();
    await checkBookmarksForUpdates();
    await syncStorageWithGist();
});

/**
 * Restaure immédiatement le badge depuis le stockage local au réveil du navigateur
 */
async function restoreBadge() {
    try {
        const localData = await chrome.storage.local.get(null);
        await updateBadgeCount(localData);
    } catch (e) {
        // Ignorer
    }
}

/**
 * Configuration des menus contextuels de clic droit
 */
function setupContextMenus() {
    chrome.contextMenus.removeAll(() => {
        if (chrome.runtime.lastError) {
            // Consomme l'erreur éventuelle de purge
        }
        chrome.contextMenus.create({
            id: 'add-anime',
            title: 'Ajouter aux Animes',
            contexts: ['page']
        }, () => {
            if (chrome.runtime.lastError) {
                // Ignore l'erreur silencieusement si déjà existant
            }
        });
        chrome.contextMenus.create({
            id: 'add-scan',
            title: 'Ajouter aux Scans',
            contexts: ['page']
        }, () => {
            if (chrome.runtime.lastError) {
                // Ignore l'erreur silencieusement si déjà existant
            }
        });
    });
}

// Gestion des actions du menu contextuel
chrome.contextMenus.onClicked.addListener(async (info, tab) => {
    if (!tab?.url) return;
    const targetFolder = info.menuItemId === 'add-anime' ? 'ANIMES' : 'SCANS';
    
    try {
        const bookmarks = await chrome.bookmarks.getTree();
        let folderId = null;
        
        function findFolder(nodes) {
            for (const node of nodes) {
                if (node.title && node.title.toUpperCase() === targetFolder && !node.url) {
                    folderId = node.id;
                    return true;
                }
                if (node.children && findFolder(node.children)) {
                    return true;
                }
            }
            return false;
        }
        
        findFolder(bookmarks);
        
        if (folderId) {
            await chrome.bookmarks.create({
                parentId: folderId,
                title: tab.title || 'Nouveau favori',
                url: tab.url
            });
            chrome.notifications.create({
                type: 'basic',
                iconUrl: CONSTANTS.DEFAULT_ICON,
                title: 'Ajout réussi',
                message: `« ${tab.title || tab.url} » a été ajouté à vos favoris ${targetFolder} !`
            });
            checkBookmarksForUpdates();
        } else {
            chrome.notifications.create({
                type: 'basic',
                iconUrl: CONSTANTS.DEFAULT_ICON,
                title: 'Dossier introuvable',
                message: `Le dossier « ${targetFolder} » n'existe pas dans vos favoris Chrome.`
            });
        }
    } catch (error) {
        console.error("Erreur lors de l'ajout via menu contextuel:", error);
    }
});

/**
 * Configure l'alarme périodique de vérification en arrière-plan
 */
async function setupAlarm() {
    try {
        const settings = await getAppSettings();
        chrome.alarms.create(CONSTANTS.ALARM_NAME, { periodInMinutes: settings.checkInterval });
        console.log(`Alarme configurée toutes les ${settings.checkInterval} minutes.`);
    } catch (e) {
        chrome.alarms.create(CONSTANTS.ALARM_NAME, { periodInMinutes: CONSTANTS.DEFAULT_INTERVAL_MINUTES });
    }
}

// Déclencheur d'alarme
chrome.alarms.onAlarm.addListener(async (alarm) => {
    if (alarm.name === CONSTANTS.ALARM_NAME) {
        await checkBookmarksForUpdates();
        await syncStorageWithGist();
    }
});

// Écouteur central de messages inter-processus
chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
    if (request.action === 'forceCheck') {
        checkBookmarksForUpdates().then(() => syncStorageWithGist()).then(() => sendResponse({ status: 'done' }));
        return true;
    }
    
    if (request.action === 'syncGist') {
        syncStorageWithGist().then((result) => sendResponse(result));
        return true;
    }
    
    if (request.action === 'reconfigureAlarm') {
        setupAlarm().then(() => sendResponse({ status: 'alarm_updated' }));
        return true;
    }
    
    if (request.action === 'isTabMonitored') {
        const tabUrl = sender.tab ? sender.tab.url : '';
        if (!tabUrl) {
            sendResponse({ monitored: false });
            return false;
        }
        chrome.storage.local.get(null).then((data) => {
            let isMonitored = false;
            for (const key in data) {
                const item = data[key];
                if (item?.url && isMatchingBookmarkUrl(item.url, tabUrl)) {
                    isMonitored = true;
                    break;
                }
            }
            sendResponse({ monitored: isMonitored });
        }).catch(() => {
            sendResponse({ monitored: false });
        });
        return true;
    }

    if (request.action === 'markAsRead' || request.action === 'markAsReadVideo') {
        handleMarkAsRead(request, sender);
    }
});

/**
 * Vérifie si une URL de favori correspond à l'URL de l'onglet actif
 * @param {string} favUrlStr 
 * @param {string} currentUrlStr 
 * @returns {boolean}
 */
function isMatchingBookmarkUrl(favUrlStr, currentUrlStr) {
    try {
        const favUrl = new URL(favUrlStr);
        const currentUrl = new URL(currentUrlStr);

        // Cas 1 : Anime-Sama (support multi-domaines .fr, .si, .me, etc. et slugs de catalogue)
        if (favUrl.hostname.includes('anime-sama') && currentUrl.hostname.includes('anime-sama')) {
            const favSlug = favUrl.pathname.match(/\/catalogue\/([^/]+)/i);
            const currSlug = currentUrl.pathname.match(/\/catalogue\/([^/]+)/i);
            if (favSlug && currSlug) {
                return favSlug[1].toLowerCase() === currSlug[1].toLowerCase();
            }
            const cleanFav = favUrl.pathname.replace(/\/$/, '');
            return currentUrl.pathname.includes(cleanFav);
        }

        // Cas 2 : Webtoons
        if (favUrl.hostname.includes('webtoons.com') && currentUrl.hostname.includes('webtoons.com')) {
            const favTitleNo = favUrl.searchParams.get('title_no');
            const currentTitleNo = currentUrl.searchParams.get('title_no');
            if (favTitleNo && currentTitleNo && favTitleNo === currentTitleNo) {
                return true;
            }
            const basePath = favUrl.pathname.replace(/\/list\/?$/, '');
            return currentUrl.pathname.includes(basePath);
        }

        // Cas 3 : Autres plateformes
        if (favUrl.hostname === currentUrl.hostname) {
            const cleanFavPath = favUrl.pathname.replace(/\/$/, '');
            return currentUrl.pathname.includes(cleanFavPath);
        }

        return false;
    } catch {
        return false;
    }
}

/**
 * Marque un élément comme lu et synchronise les états
 */
async function handleMarkAsRead(request, sender) {
    const tabUrl = sender.tab ? sender.tab.url : request.url;
    if (!tabUrl) return;

    let progressText = request.progressText;

    if (request.action === 'markAsReadVideo' && sender.tab) {
        try {
            // Envoi ciblé au top frame (frameId: 0) qui contient le DOM principal d'Anime-Sama
            const response = await chrome.tabs.sendMessage(sender.tab.id, { action: "getAnimeSamaEpisode" }, { frameId: 0 });
            if (response?.episodeText) {
                progressText = response.episodeText;
            }
        } catch (e) {
            console.log("Erreur de récupération d'épisode vidéo:", e);
        }
    }

    try {
        const data = await chrome.storage.local.get(null);
        let matchedKey = null;
        let matchedItem = null;

        for (const key in data) {
            const item = data[key];
            if (item?.url && isMatchingBookmarkUrl(item.url, tabUrl)) {
                matchedKey = key;
                matchedItem = item;
                break;
            }
        }

        if (matchedItem && matchedKey) {
            matchedItem.userProgress = progressText || matchedItem.latestState;
            matchedItem.updatedAt = Date.now();
            
            const numUser = extractEpisodeNumber(matchedItem.userProgress);
            const numLatest = extractEpisodeNumber(matchedItem.latestState);
            
            if (numUser >= numLatest && numUser > 0) {
                matchedItem.isNew = false;
            } else if (matchedItem.userProgress === matchedItem.latestState) {
                matchedItem.isNew = false;
            } else if (!numLatest && progressText) {
                matchedItem.isNew = false;
            } else {
                matchedItem.isNew = (numUser < numLatest);
            }

            await chrome.storage.local.set({ [matchedKey]: matchedItem });
            
            // Mise à jour centralisée du badge
            const updatedData = await chrome.storage.local.get(null);
            await updateBadgeCount(updatedData);

            // Confirmation visuelle discrète dans l'onglet
            if (sender.tab?.id) {
                chrome.tabs.sendMessage(sender.tab.id, {
                    action: 'readingProgressToast',
                    text: `${matchedItem.title || 'Animé'} : ${matchedItem.userProgress} validé`
                }, { frameId: 0 }).catch(() => {});
            }

            // Propagation asynchrone vers le Gist
            syncStorageWithGist().catch(e => console.error("Erreur synchro Gist après lecture:", e));
        }
    } catch (error) {
        console.error("Erreur lors du marquage comme lu:", error);
    }
}

let _bookmarkSyncDebounce = null;

/**
 * Réconcilie automatiquement le stockage local et le Gist distant dès qu'un favori Chrome est modifié/supprimé/créé/déplacé.
 */
function handleBookmarksChanged() {
    if (_bookmarkSyncDebounce) {
        clearTimeout(_bookmarkSyncDebounce);
    }
    _bookmarkSyncDebounce = setTimeout(async () => {
        _bookmarkSyncDebounce = null;
        try {
            await checkBookmarksForUpdates();
            await syncStorageWithGist();
        } catch (error) {
            console.error("Erreur lors de la réconciliation automatique des favoris:", error);
        }
    }, 400);
}

// Détection automatique de la suppression, déplacement, modification ou création d'un favori Chrome
chrome.bookmarks.onRemoved.addListener(handleBookmarksChanged);
chrome.bookmarks.onMoved.addListener(handleBookmarksChanged);
chrome.bookmarks.onChanged.addListener((bookmarkId) => {
    if (isBookmarkMigrationIgnored(bookmarkId)) return;
    handleBookmarksChanged();
});
chrome.bookmarks.onCreated.addListener(handleBookmarksChanged);

// Capture en direct des redirections inter-domaines dans les onglets Chrome (ex: anime-sama.to/catalogue/xxx -> anime-sama.tv/)
/** @type {Map<number, { root: string, host: string, pathname: string, search: string, hash: string, ts: number }>} */
const _pendingTabRedirects = new Map();

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
    if (!changeInfo?.url || !changeInfo.url.startsWith('http')) return;
    try {
        const now = Date.now();
        // Purge opportuniste des entrées expirées (> 60s)
        if (_pendingTabRedirects.size > 20) {
            for (const [id, entry] of _pendingTabRedirects) {
                if (now - entry.ts > 60000) _pendingTabRedirects.delete(id);
            }
        }

        const parsed = new URL(changeInfo.url);
        const host = parsed.hostname.toLowerCase();
        if (!host.includes('anime-sama') || host === 'anime-sama.pw') return;
        const root = getDomainRoot(host);
        const pending = _pendingTabRedirects.get(tabId);

        if (parsed.pathname.length > 1) {
            // Si une redirection inter-domaines a conservé le chemin, migrer tout de même les favoris/liens
            if (pending && pending.root === root && pending.host !== host && (now - pending.ts) < 20000) {
                migrateStoredUrlsAndBookmarks(root, host)
                    .then(() => syncStorageWithGist())
                    .catch(() => {});
            }
            // Mémoriser le chemin cible avant une éventuelle redirection vers la racine d'un nouveau domaine
            _pendingTabRedirects.set(tabId, {
                root,
                host,
                pathname: parsed.pathname,
                search: parsed.search,
                hash: parsed.hash,
                ts: now
            });
            return;
        }

        // L'onglet vient d'atterrir sur la racine '/' : vérifier s'il s'agit d'une redirection depuis un autre domaine
        if (pending && pending.root === root && pending.host !== host && (now - pending.ts) < 20000) {
            _pendingTabRedirects.delete(tabId);
            const restoredUrl = `${parsed.protocol}//${host}${pending.pathname}${pending.search}${pending.hash}`;
            chrome.tabs.update(tabId, { url: restoredUrl }).catch(() => {});
            migrateStoredUrlsAndBookmarks(root, host)
                .then(() => syncStorageWithGist())
                .catch(() => {});
        }
    } catch {
        // Ignorer URL non parseable
    }
});

chrome.tabs.onRemoved.addListener((tabId) => {
    _pendingTabRedirects.delete(tabId);
});
