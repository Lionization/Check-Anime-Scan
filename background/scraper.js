/**
 * @fileoverview Logique de scraping concurrente et résiliente pour Check Anime & Scans.
 */

import { parseAnimeSama, extractEpsMaxEpisode, extractAnimeSamaSeasonUrls } from './adapters/anime-sama.js';
import { parseWebtoons } from './adapters/webtoons.js';
import { parseMangago } from './adapters/mangago.js';
import { 
    CONSTANTS, 
    decodeHTMLEntities, 
    cleanTitle, 
    extractEpisodeNumber, 
    updateBadgeCount, 
    findTargetBookmarkFolders,
    getAppSettings,
    runWithConcurrency,
    isItemUnread,
    isTechnicalStorageKey,
    getActiveDomains,
    saveActiveDomain,
    applyActiveDomain
} from '../utils.js';

// Mémoïsation du domaine actif Anime-Sama découvert dynamiquement par redirection réseau
let _activeAnimeSamaDomain = null;
let _statusPageCheckedAt = 0;
let _statusDiscoveryPromise = null;
let _dnrSyncQueue = Promise.resolve();
const _recentlyMigratedBookmarkIds = new Set();

/**
 * Indique si une modification de favori Chrome provient d'une migration interne de domaine.
 * Permet d'éviter un redéclenchement en boucle de chrome.bookmarks.onChanged.
 * @param {string} bookmarkId
 * @returns {boolean}
 */
export function isBookmarkMigrationIgnored(bookmarkId) {
    return _recentlyMigratedBookmarkIds.has(bookmarkId);
}

/**
 * Met à jour dynamiquement les règles Chrome declarativeNetRequest de manière sérialisée (anti-race condition) pour :
 * 1) Rediriger de manière transparente tout ancien domaine vers le domaine actif en conservant le chemin complet.
 * 2) Injecter le header Referer correspondant au domaine actif.
 * @param {Record<string, string>} activeDomains Table { racine: 'domaine-actif.tld' }
 */
export async function syncDynamicDomainRules(activeDomains) {
    if (!chrome?.declarativeNetRequest?.updateDynamicRules) return;
    if (!activeDomains || typeof activeDomains !== 'object') return;

    const snapshot = { ...activeDomains };
    _dnrSyncQueue = _dnrSyncQueue.then(async () => {
        try {
            const existingRules = await chrome.declarativeNetRequest.getDynamicRules();
            const removeRuleIds = existingRules
                .filter(r => r.id >= 100 && r.id < 200)
                .map(r => r.id);

            const addRules = [];
            let ruleIndex = 0;

            for (const [domainRoot, activeHost] of Object.entries(snapshot)) {
                if (!/^[a-z0-9-]+$/i.test(domainRoot) || !/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(activeHost)) {
                    continue;
                }
                const cleanRoot = domainRoot.toLowerCase();
                const cleanHost = activeHost.toLowerCase();
                const escapedRoot = cleanRoot.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
                const redirectRuleId = 100 + (ruleIndex * 2);
                const refererRuleId = 101 + (ruleIndex * 2);

                const excludedDomains = [cleanHost];
                if (cleanRoot === 'anime-sama') {
                    excludedDomains.push('anime-sama.pw');
                }

                // Règle de redirection locale conservant intégralement le chemin (/catalogue/...)
                addRules.push({
                    id: redirectRuleId,
                    priority: 2,
                    action: {
                        type: 'redirect',
                        redirect: {
                            regexSubstitution: `https://${cleanHost}\\1`
                        }
                    },
                    condition: {
                        regexFilter: `^https?://(?:www\\.)?${escapedRoot}\\.[a-z0-9.-]+(/.*)?$`,
                        excludedRequestDomains: excludedDomains,
                        resourceTypes: ['main_frame', 'sub_frame']
                    }
                });

                // Règle d'injection du Referer sur le domaine actif
                addRules.push({
                    id: refererRuleId,
                    priority: 1,
                    action: {
                        type: 'modifyHeaders',
                        requestHeaders: [
                            { header: 'Referer', operation: 'set', value: `https://${cleanHost}/` }
                        ]
                    },
                    condition: {
                        urlFilter: `||${cleanRoot}.*`,
                        resourceTypes: ['xmlhttprequest', 'other', 'sub_frame']
                    }
                });

                ruleIndex++;
                if (ruleIndex >= 45) break;
            }

            await chrome.declarativeNetRequest.updateDynamicRules({
                removeRuleIds,
                addRules
            });
        } catch (e) {
            console.warn('Impossible de mettre à jour les règles DNR dynamiques:', e);
        }
    });

    return _dnrSyncQueue;
}

/**
 * Restaure les règles de redirection dynamiques depuis chrome.storage.local au réveil du Service Worker.
 */
export async function restoreDomainRulesFromStorage() {
    const domains = await getActiveDomains();
    if (domains['anime-sama']) {
        _activeAnimeSamaDomain = domains['anime-sama'];
    }
    if (Object.keys(domains).length > 0) {
        await syncDynamicDomainRules(domains);
    }
}

/**
 * Enregistre un nouveau domaine actif confirmé et synchronise les règles DNR.
 * @param {string} domainRoot
 * @param {string} activeHost
 */
export async function registerConfirmedActiveDomain(domainRoot, activeHost) {
    if (!domainRoot || !activeHost) return;
    const cleanHost = activeHost.toLowerCase();
    if (cleanHost === 'anime-sama.pw') return;

    if (domainRoot === 'anime-sama') {
        if (_activeAnimeSamaDomain === cleanHost) return;
        _activeAnimeSamaDomain = cleanHost;
    }
    const updatedDomains = await saveActiveDomain(domainRoot, cleanHost);
    await syncDynamicDomainRules(updatedDomains);
}

/**
 * Migre immédiatement les URLs stockées (chrome.storage.local) et les favoris Chrome vers un domaine actif confirmé.
 * @param {string} domainRoot Racine de domaine (ex: 'anime-sama')
 * @param {string} activeHost Domaine actif (ex: 'anime-sama.tv')
 */
export async function migrateStoredUrlsAndBookmarks(domainRoot, activeHost) {
    if (!domainRoot || !activeHost) return;
    await registerConfirmedActiveDomain(domainRoot, activeHost);
    const activeDomains = await getActiveDomains();

    try {
        // 1. Mise à jour immédiate de chrome.storage.local (popup)
        const storedAll = await chrome.storage.local.get(null);
        const storageUpdates = {};
        for (const [key, item] of Object.entries(storedAll)) {
            if (isTechnicalStorageKey(key) || !item || typeof item !== 'object' || !item.url) continue;
            const newUrl = applyActiveDomain(item.url, activeDomains);
            const newImg = item.image ? applyActiveDomain(item.image, activeDomains) : item.image;
            if (newUrl !== item.url || newImg !== item.image) {
                storageUpdates[key] = { ...item, url: newUrl, image: newImg };
            }
        }
        if (Object.keys(storageUpdates).length > 0) {
            await chrome.storage.local.set(storageUpdates);
        }

        // 2. Mise à jour immédiate des favoris Chrome dans les dossiers suivis
        if (chrome?.bookmarks?.getTree && chrome?.bookmarks?.update) {
            const settings = await getAppSettings();
            const bookmarks = await chrome.bookmarks.getTree();
            const targets = [];
            findTargetBookmarkFolders(bookmarks, settings.targetFolders, targets);
            for (const bm of targets) {
                if (!bm?.url) continue;
                const newBmUrl = applyActiveDomain(bm.url, activeDomains);
                if (newBmUrl !== bm.url) {
                    _recentlyMigratedBookmarkIds.add(bm.id);
                    setTimeout(() => _recentlyMigratedBookmarkIds.delete(bm.id), 3000);
                    await chrome.bookmarks.update(bm.id, { url: newBmUrl });
                }
            }
        }
    } catch (e) {
        console.warn('Erreur lors de la migration immédiate des URLs/favoris:', e);
    }
}

/**
 * Interroge la page officielle de statut Anime-Sama en dernier recours si un domaine est bloqué sans redirection.
 * Mutualise la promesse en cours pour les appels concurrents.
 * @returns {Promise<string|null>} Nom d'hôte actif découvert (ex: 'anime-sama.tv')
 */
async function discoverAnimeSamaDomainFromStatusPage() {
    if (_statusDiscoveryPromise) {
        return _statusDiscoveryPromise;
    }
    // Limiter à une requête toutes les 5 minutes maximum
    if (Date.now() - _statusPageCheckedAt < 5 * 60 * 1000) {
        return _activeAnimeSamaDomain;
    }
    _statusPageCheckedAt = Date.now();

    _statusDiscoveryPromise = (async () => {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 5000);
        try {
            const res = await fetch('https://anime-sama.pw/', {
                signal: controller.signal,
                headers: {
                    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36'
                },
                redirect: 'follow'
            });
            if (!res.ok) return null;
            const html = await res.text();
            const matches = html.matchAll(/https?:\/\/(?:www\.)?(anime-sama\.[a-z]{2,10})\b/gi);
            for (const m of matches) {
                const candidate = m[1].toLowerCase();
                if (candidate !== 'anime-sama.pw') {
                    return candidate;
                }
            }
            return null;
        } catch {
            return null;
        } finally {
            clearTimeout(timer);
            _statusDiscoveryPromise = null;
        }
    })();

    return _statusDiscoveryPromise;
}

/**
 * Parcourt les favoris configurés en parallèle, extrait les derniers chapitres/épisodes et met à jour le storage et le badge.
 */
export async function checkBookmarksForUpdates() {
    try {
        const settings = await getAppSettings();
        const bookmarks = await chrome.bookmarks.getTree();
        const targets = [];
        findTargetBookmarkFolders(bookmarks, settings.targetFolders, targets);
        
        const updates = {};
        const storedAll = await chrome.storage.local.get(null);
        const activeDomains = await getActiveDomains();
        if (activeDomains['anime-sama']) {
            _activeAnimeSamaDomain = activeDomains['anime-sama'];
            await syncDynamicDomainRules(activeDomains);
        }

        // Traitement parallèle par lots de 5 requêtes simultanées
        await runWithConcurrency(targets, 5, async (bookmark) => {
            if (!bookmark?.url) return;

            const isScan = bookmark.category === 'SCANS' || /scan/i.test(bookmark.title || '') || /scan/i.test(bookmark.url || '');
            const scrapedResult = await scrapePage(bookmark.url, isScan);
            const title = cleanTitle(bookmark.title);
            const rawState = typeof scrapedResult === 'string' ? scrapedResult : scrapedResult?.text;
            let currentState = rawState ? decodeHTMLEntities(rawState) : '';
            let imageUrl = typeof scrapedResult === 'object' && scrapedResult?.image ? scrapedResult.image : null;

            // Récupération de l'état stocké précédemment
            const stored = storedAll[bookmark.id];
            let userProgress = '';
            let isNew = false;

            if (stored) {
                if (!imageUrl && stored.image) {
                    imageUrl = stored.image;
                }
                userProgress = stored.userProgress || stored.lastState || '';
                if (!currentState || currentState === 'En attente') {
                    if (stored.latestState && stored.latestState !== 'En attente') {
                        currentState = stored.latestState;
                    } else if (userProgress) {
                        currentState = userProgress;
                    } else {
                        currentState = 'Non commencé';
                    }
                }
            } else {
                // Nouvel animé ou scan ajouté
                userProgress = '';
                currentState = currentState || 'Non commencé';
                isNew = Boolean(scrapedResult && currentState !== 'Non commencé');
            }

            if (stored && currentState && userProgress !== currentState) {
                const numUser = extractEpisodeNumber(userProgress);
                const numCurrent = extractEpisodeNumber(currentState);

                if (numCurrent > numUser && numCurrent > 0) {
                    if (!stored?.isNew && settings.notificationsEnabled) {
                        chrome.notifications.create({
                            type: 'basic',
                            iconUrl: imageUrl || CONSTANTS.DEFAULT_ICON,
                            title: 'Nouveau Chapitre / Épisode !',
                            message: `${title} - ${currentState} est disponible.`
                        });
                    }
                    isNew = true;
                } else if (numCurrent < numUser && numCurrent > 0) {
                    if (numUser > 10000 && numCurrent < 10000) {
                        userProgress = currentState;
                    } else {
                        isNew = false;
                        currentState = userProgress;
                    }
                } else {
                    isNew = isItemUnread({ userProgress, latestState: currentState, isNew: stored?.isNew });
                }
            } else if (stored) {
                isNew = isItemUnread({ userProgress, latestState: currentState, isNew: stored?.isNew });
            }

            // Gestion intelligente du timestamp : on conserve la date précédente sauf si une nouveauté est détectée
            let itemTimestamp = stored?.timestamp || Date.now();
            if (isNew && !stored?.isNew) {
                itemTimestamp = Date.now();
            } else if (stored?.latestState && stored.latestState !== currentState) {
                itemTimestamp = Date.now();
            }

            const latestDomains = _activeAnimeSamaDomain
                ? { ...activeDomains, 'anime-sama': _activeAnimeSamaDomain }
                : activeDomains;
            const resolvedUrl = scrapedResult?.resolvedUrl || applyActiveDomain(bookmark.url, latestDomains);

            // Mise à jour automatique du favori Chrome (changement d'hôte uniquement pour préserver le chemin exact du favori)
            if (resolvedUrl && resolvedUrl !== bookmark.url && chrome?.bookmarks?.update) {
                try {
                    const origBmUrl = new URL(bookmark.url);
                    const newHost = new URL(resolvedUrl).hostname.toLowerCase();
                    if (origBmUrl.hostname.toLowerCase() !== newHost && newHost !== 'anime-sama.pw') {
                        origBmUrl.hostname = newHost;
                        _recentlyMigratedBookmarkIds.add(bookmark.id);
                        setTimeout(() => _recentlyMigratedBookmarkIds.delete(bookmark.id), 3000);
                        await chrome.bookmarks.update(bookmark.id, { url: origBmUrl.href });
                        bookmark.url = origBmUrl.href;
                    }
                } catch (bmErr) {
                    console.warn('Impossible de mettre à jour le favori Chrome:', bmErr);
                }
            }

            updates[bookmark.id] = {
                title: title,
                url: resolvedUrl,
                category: bookmark.category,
                userProgress: userProgress,
                latestState: currentState,
                image: imageUrl ? applyActiveDomain(imageUrl, latestDomains) : imageUrl,
                isNew: isNew,
                timestamp: itemTimestamp
            };
        });

        // Passe de réconciliation finale : si un domaine actif a été découvert pendant le lot, réécrire tous les éléments concernés
        const finalActiveDomains = await getActiveDomains();
        if (Object.keys(finalActiveDomains).length > 0) {
            for (const bookmark of targets) {
                if (!bookmark?.url || !updates[bookmark.id]) continue;
                const updatedUrl = applyActiveDomain(updates[bookmark.id].url, finalActiveDomains);
                if (updatedUrl !== updates[bookmark.id].url) {
                    updates[bookmark.id].url = updatedUrl;
                }
                if (updates[bookmark.id].image) {
                    updates[bookmark.id].image = applyActiveDomain(updates[bookmark.id].image, finalActiveDomains);
                }
                const updatedBmUrl = applyActiveDomain(bookmark.url, finalActiveDomains);
                if (updatedBmUrl !== bookmark.url && chrome?.bookmarks?.update) {
                    try {
                        _recentlyMigratedBookmarkIds.add(bookmark.id);
                        setTimeout(() => _recentlyMigratedBookmarkIds.delete(bookmark.id), 3000);
                        await chrome.bookmarks.update(bookmark.id, { url: updatedBmUrl });
                    } catch {
                        // Ignorer
                    }
                }
            }
        }

        // Sauvegarde de l'état local
        await chrome.storage.local.set(updates);

        // Nettoyage des favoris supprimés
        const currentData = await chrome.storage.local.get(null);
        const validIds = targets.map(b => b.id);
        const keysToRemove = Object.keys(currentData).filter(key => !isTechnicalStorageKey(key) && !validIds.includes(key));
        if (keysToRemove.length > 0) {
            await chrome.storage.local.remove(keysToRemove);
            for (const key of keysToRemove) {
                delete currentData[key];
            }
        }

        // Mise à jour centralisée du badge
        await updateBadgeCount(currentData);

    } catch (error) {
        console.error("Erreur lors de la vérification des favoris:", error);
    } finally {
        await closeOffscreenDocument();
    }
}

/**
 * Scrape une page Anime-Sama de façon directe, résiliente et avec support des redirections de domaine.
 * @param {string} rawUrl 
 * @param {boolean} [isScan=false]
 * @returns {Promise<{ text: string, image?: string|null, resolvedUrl?: string }|null>}
 */
async function scrapeAnimeSama(rawUrl, isScan = false, allowStatusFallback = true) {
    const isScanTarget = isScan || rawUrl.includes('/scan/');
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 6000);

    try {
        const origUrlObj = new URL(rawUrl);
        let fetchUrl = rawUrl;

        // Pré-optimisation : si le domaine Anime-Sama diffère du domaine actif découvert dynamiquement, tenter directement le domaine actif
        if (_activeAnimeSamaDomain && origUrlObj.hostname.includes('anime-sama') && origUrlObj.hostname !== _activeAnimeSamaDomain) {
            const preOptimized = new URL(rawUrl);
            preOptimized.hostname = _activeAnimeSamaDomain;
            fetchUrl = preOptimized.href;
        }

        let response = await fetch(fetchUrl, {
            signal: controller.signal,
            headers: {
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
                'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8'
            },
            redirect: 'follow'
        }).catch(async () => {
            // Repli sur l'URL brute d'origine si l'hôte en cache échoue
            return await fetch(rawUrl, {
                signal: controller.signal,
                headers: {
                    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
                    'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8'
                },
                redirect: 'follow'
            });
        });

        // En cas de redirection (ex: anime-sama.si -> anime-sama.to racine sans pathname)
        let effectiveUrl = response.url;
        const effUrlObj = new URL(effectiveUrl);
        if ((effUrlObj.pathname === '/' || effUrlObj.pathname === '') && origUrlObj.pathname.length > 1) {
            effUrlObj.pathname = origUrlObj.pathname;
            effUrlObj.search = origUrlObj.search;
            effectiveUrl = effUrlObj.href;
            response = await fetch(effectiveUrl, {
                signal: controller.signal,
                headers: {
                    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
                    'Referer': response.url
                },
                redirect: 'follow'
            });
            effectiveUrl = response.url;
        }

        // Mémorisation immédiate UNIQUEMENT si une vraie redirection HTTP vers un nouvel hôte Anime-Sama a eu lieu
        // (un 200 OK sur l'ancien hôte peut être une page de redirection JS : on attend la validation du contenu)
        const origHost = origUrlObj.hostname.toLowerCase();
        const finalHost = new URL(effectiveUrl).hostname.toLowerCase();
        const wasRedirectedToNewHost = finalHost !== origHost && finalHost.includes('anime-sama') && finalHost !== 'anime-sama.pw';
        if (wasRedirectedToNewHost && finalHost !== _activeAnimeSamaDomain) {
            await registerConfirmedActiveDomain('anime-sama', finalHost);
        }

        clearTimeout(timeoutId);
        if (!response.ok) {
            if (allowStatusFallback) {
                const discoveredHost = await discoverAnimeSamaDomainFromStatusPage();
                if (discoveredHost && discoveredHost !== _activeAnimeSamaDomain) {
                    await registerConfirmedActiveDomain('anime-sama', discoveredHost);
                }
                if (discoveredHost && discoveredHost !== finalHost) {
                    const retryUrlObj = new URL(rawUrl);
                    retryUrlObj.hostname = discoveredHost;
                    if (retryUrlObj.href !== effectiveUrl) {
                        return await scrapeAnimeSama(retryUrlObj.href, isScan, false);
                    }
                }
            }
            const offscreenRes = await scrapeAnimeSamaViaOffscreen(effectiveUrl);
            if (offscreenRes && typeof offscreenRes === 'object') {
                return { ...offscreenRes, resolvedUrl: effectiveUrl };
            }
            if (typeof offscreenRes === 'string') {
                return { text: offscreenRes, resolvedUrl: effectiveUrl };
            }
            return null;
        }
        const htmlText = await response.text();

        // Détection élargie d'une redirection client HTML/JS (<meta refresh>, location.replace/assign/href)
        if (allowStatusFallback && htmlText.length < 30000) {
            const clientRedirectMatch = htmlText.match(/(?:http-equiv=["']refresh["'][^>]*url=|(?:window\.)?location(?:\.href)?\s*=\s*["']|(?:window\.)?location\.(?:replace|assign)\s*\(\s*["'])(https?:\/\/(?:www\.)?(anime-sama\.[a-z]{2,10})[^"'\s>)]*)/i);
            if (clientRedirectMatch) {
                const targetHost = clientRedirectMatch[2].toLowerCase();
                if (targetHost !== finalHost && targetHost !== 'anime-sama.pw') {
                    await registerConfirmedActiveDomain('anime-sama', targetHost);
                    const retryUrlObj = new URL(rawUrl);
                    retryUrlObj.hostname = targetHost;
                    return await scrapeAnimeSama(retryUrlObj.href, isScan, false);
                }
            }
        }

        // 1. Essai avec parseAnimeSama standard (couverture + grille ctGrille/ct-ep + éventuel select/options)
        const parsed = parseAnimeSama(htmlText);
        let coverImage = typeof parsed === 'object' && parsed?.image ? parsed.image : null;
        let detectedText = typeof parsed === 'string' ? parsed : parsed?.text;

        // Image de secours dans imgOeuvre si non trouvée
        if (!coverImage) {
            const coverMatch = htmlText.match(/<img[^>]+(?:id=["']imgOeuvre["'][^>]*src=["']([^"']+)["']|src=["']([^"']+)["'][^>]*id=["']imgOeuvre["'])/i);
            if (coverMatch) {
                coverImage = coverMatch[1] || coverMatch[2];
            }
        }

        // 2. Inspection du script episodes.js s'il est présent (liste maîtresse multi-lecteurs eps1, eps2, eps3...)
        const epScriptMatch = htmlText.match(/<script[^>]+src=['"]([^'"]*episodes\.js[^'"]*)['"]/i) ||
                             htmlText.match(/src=['"]([^'"]*episodes\.js(?:\?[^'"]*)?)['"]/i);
        if (epScriptMatch) {
            try {
                const epUrl = new URL(epScriptMatch[1], effectiveUrl).href;
                const epRes = await fetch(epUrl, {
                    headers: {
                        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
                        'Referer': effectiveUrl
                    }
                });
                if (epRes.ok) {
                    const epCode = await epRes.text();
                    const maxEpCount = extractEpsMaxEpisode(epCode);
                    if (maxEpCount > 0) {
                        const curNum = extractEpisodeNumber(detectedText);
                        if (maxEpCount > curNum) {
                            detectedText = `Épisode ${maxEpCount}`;
                        }
                    }
                }
            } catch (e) {
                // Ignorer
            }
        }

        // 3. Si c'est une page de scans Anime-Sama, interroger l'API get_nb_chap_et_img.php
        if ((!detectedText || extractEpisodeNumber(detectedText) === 0) && effectiveUrl.includes('/scan/')) {
            const titreMatch = htmlText.match(/<h[1-3][^>]+id=["']titreOeuvre["'][^>]*>([\s\S]*?)<\/h[1-3]>/i);
            if (titreMatch) {
                try {
                    const nomOeuvre = titreMatch[1].trim();
                    const apiUrl = new URL(`/s2/scans/get_nb_chap_et_img.php?oeuvre=${encodeURIComponent(nomOeuvre)}`, effectiveUrl).href;
                    const apiRes = await fetch(apiUrl, {
                        headers: {
                            'User-Agent': 'Mozilla/5.0',
                            'Referer': effectiveUrl
                        }
                    });
                    if (apiRes.ok) {
                        const data = await apiRes.json();
                        const keys = Object.keys(data).map(Number).filter(n => !isNaN(n));
                        if (keys.length > 0) {
                            const maxChap = Math.max(...keys);
                            detectedText = `Chapitre ${maxChap}`;
                        }
                    }
                } catch (e) {
                    // Ignorer
                }
            }
        }

        // 4. Si page catalogue pure (ex: /catalogue/<slug>/), suivre les liens de saisons (privilégier scans si demandé)
        if (!effectiveUrl.includes('/saison') && !effectiveUrl.includes('/scan/')) {
            const foundSeasons = extractAnimeSamaSeasonUrls(htmlText, effectiveUrl, isScanTarget);
            for (const subUrl of foundSeasons) {
                const subScraped = await scrapeAnimeSama(subUrl, isScanTarget);
                if (subScraped && subScraped.text && extractEpisodeNumber(subScraped.text) > 0) {
                    return {
                        text: subScraped.text,
                        image: coverImage || subScraped.image,
                        resolvedUrl: subScraped.resolvedUrl || subUrl
                    };
                }
            }
        }

        // 5. Plancher de secours pour les lecteurs de saisons actifs
        if (!detectedText) {
            const hasEpisodeIndicator = htmlText.includes('episodes.js') || 
                                       htmlText.includes('selectEpisodes') || 
                                       htmlText.includes('ctGrille') ||
                                       /finirListe\s*\(/i.test(htmlText);
            if (hasEpisodeIndicator) {
                detectedText = 'Épisode 1';
            }
        }

        if (detectedText) {
            if (finalHost.includes('anime-sama') && finalHost !== 'anime-sama.pw' && finalHost !== _activeAnimeSamaDomain) {
                await registerConfirmedActiveDomain('anime-sama', finalHost);
            }
            return { text: detectedText, image: coverImage, resolvedUrl: effectiveUrl };
        }

        if (coverImage) {
            if (finalHost.includes('anime-sama') && finalHost !== 'anime-sama.pw' && finalHost !== _activeAnimeSamaDomain) {
                await registerConfirmedActiveDomain('anime-sama', finalHost);
            }
            return { text: 'Non commencé', image: coverImage, resolvedUrl: effectiveUrl };
        }

        // Aucun contenu Anime-Sama détecté (probable page de redirection JS/interstitielle) : interroger la page de statut officielle
        if (allowStatusFallback) {
            const discoveredHost = await discoverAnimeSamaDomainFromStatusPage();
            if (discoveredHost && discoveredHost !== finalHost) {
                await registerConfirmedActiveDomain('anime-sama', discoveredHost);
                const retryUrlObj = new URL(rawUrl);
                retryUrlObj.hostname = discoveredHost;
                return await scrapeAnimeSama(retryUrlObj.href, isScan, false);
            }
        }

        return await scrapeAnimeSamaViaOffscreen(effectiveUrl);
    } catch (e) {
        clearTimeout(timeoutId);
        // En cas de strike / DNS mort / timeout : découvrir le domaine actif via la page de statut officielle
        if (allowStatusFallback) {
            try {
                const origHost = new URL(rawUrl).hostname.toLowerCase();
                const discoveredHost = await discoverAnimeSamaDomainFromStatusPage();
                if (discoveredHost && discoveredHost !== origHost) {
                    await registerConfirmedActiveDomain('anime-sama', discoveredHost);
                    const retryUrlObj = new URL(rawUrl);
                    retryUrlObj.hostname = discoveredHost;
                    return await scrapeAnimeSama(retryUrlObj.href, isScan, false);
                }
            } catch {
                // Ignorer et passer au fallback offscreen
            }
        }
        // Fallback rapide de secours si nécessaire via offscreen
        return await scrapeAnimeSamaViaOffscreen(rawUrl);
    }
}

/**
 * Effectue la requête HTTP avec timeout AbortController et délègue au bon adaptateur
 * @param {string} url URL cible
 * @param {boolean} [isScan=false] Indique si la ressource est un scan
 * @returns {Promise<{ text: string, image?: string }|string|null>}
 */
async function scrapePage(url, isScan = false) {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 8000); // 8 secondes max par requête

    try {
        if (url.includes('anime-sama.')) {
            clearTimeout(timeoutId);
            return await scrapeAnimeSama(url, isScan);
        }

        const response = await fetch(url, { 
            cache: 'no-cache',
            signal: controller.signal 
        });
        clearTimeout(timeoutId);

        const text = await response.text();
        
        if (url.includes('webtoons.com')) {
            return parseWebtoons(text);
        }
        if (url.includes('mangago.me')) {
            return parseMangago(text);
        }
        
        return null;
    } catch (e) {
        clearTimeout(timeoutId);
        if (e.name !== 'AbortError') {
            console.warn(`Impossible de scraper l'URL: ${url}`, e);
        }
        return null;
    }
}

// Verrous et file d'attente pour le document Offscreen (Chromium n'autorise qu'un seul document offscreen)
let creatingOffscreenPromise = null;
let offscreenScrapeQueue = Promise.resolve();

/**
 * Configure le document invisible Offscreen si nécessaire de manière thread-safe (singleton)
 * @param {string} path Chemin du document HTML offscreen
 */
async function setupOffscreenDocument(path) {
    if (await chrome.offscreen.hasDocument()) return;
    
    if (!creatingOffscreenPromise) {
        creatingOffscreenPromise = chrome.offscreen.createDocument({
            url: path,
            reasons: ['DOM_PARSER'],
            justification: 'Scraping de pages avec protection navigateur'
        }).finally(() => {
            creatingOffscreenPromise = null;
        });
    }
    
    await creatingOffscreenPromise;
}

/**
 * Ferme le document invisible Offscreen pour libérer les ressources mémoires
 */
export async function closeOffscreenDocument() {
    try {
        if (chrome.offscreen && await chrome.offscreen.hasDocument()) {
            await chrome.offscreen.closeDocument();
        }
    } catch (e) {
        // Ignorer si déjà fermé ou indisponible
    }
}

/**
 * Exécute le scraping Anime-Sama via le document Offscreen isolé avec file d'attente séquentielle
 * @param {string} url URL de la page Anime-Sama
 * @returns {Promise<{ text: string, image?: string }|string|null>}
 */
async function scrapeAnimeSamaViaOffscreen(url) {
    return new Promise((resolve) => {
        offscreenScrapeQueue = offscreenScrapeQueue.then(async () => {
            try {
                await setupOffscreenDocument('offscreen/offscreen.html');
                
                const result = await new Promise((res) => {
                    const guardTimer = setTimeout(() => res(null), 3500);
                    chrome.runtime.sendMessage({
                        action: 'scrapeViaOffscreen',
                        url: url
                    }, (response) => {
                        clearTimeout(guardTimer);
                        if (chrome.runtime.lastError || !response?.result) {
                            res(null);
                        } else {
                            res(response.result);
                        }
                    });
                });
                resolve(result);
            } catch (e) {
                console.error("Erreur lors du scraping Offscreen:", e);
                resolve(null);
            }
        });
    });
}
