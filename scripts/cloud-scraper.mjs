/**
 * @fileoverview Script autonome de scraping cloud exécutable via Node.js ou GitHub Actions.
 * Scrape les séries configurées dans le Gist secret et pousse les nouveautés automatiquement.
 */

import { parseAnimeSama, extractEpsMaxEpisode, extractAnimeSamaSeasonUrls } from '../background/adapters/anime-sama.js';
import { parseWebtoons } from '../background/adapters/webtoons.js';
import { parseMangago } from '../background/adapters/mangago.js';
import { extractEpisodeNumber, applyActiveDomain } from '../utils.js';
import webpush from 'web-push';

const GIST_ID = process.env.GIST_ID;
const GIST_TOKEN = process.env.GIST_TOKEN;
const GIST_FILENAME = 'suivi.json';
const GITHUB_API_URL = 'https://api.github.com/gists';

const VAPID_PUBLIC_KEY = process.env.VAPID_PUBLIC_KEY || 'BFdc6qHW_0VONqmpkv2Qy6lbV5Tp4U3xdG2gOPCNKaqPfmPbsLK8upQXLnus7cFx1pGJV7HXddnw4y_wtgvVHMg';
const VAPID_PRIVATE_KEY = process.env.VAPID_PRIVATE_KEY;
const VAPID_SUBJECT = process.env.VAPID_SUBJECT || 'mailto:check-anime-scan@example.com';

if (VAPID_PRIVATE_KEY) {
    webpush.setVapidDetails(VAPID_SUBJECT, VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY);
}

if (!GIST_ID || !GIST_TOKEN) {
    console.log("Variables GIST_ID ou GIST_TOKEN absentes. Arrêt du scraper cloud.");
    process.exit(0);
}

/**
 * Effectue une requête HTTP avec timeout et renvoie le HTML ainsi que l'URL finale résolue
 * @param {string} url 
 * @param {string} [referer]
 * @returns {Promise<{ html: string, finalUrl: string }|null>}
 */
async function fetchPage(url, referer = undefined) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 9000);

    try {
        const headers = {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
            'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
            'Accept-Language': 'fr-FR,fr;q=0.9,en-US;q=0.8,en;q=0.7'
        };
        if (referer) headers['Referer'] = referer;

        const response = await fetch(url, {
            signal: controller.signal,
            headers,
            redirect: 'follow'
        });

        if (!response.ok) return null;
        return { html: await response.text(), finalUrl: response.url || url };
    } catch {
        return null;
    } finally {
        clearTimeout(timer);
    }
}

let _cloudStatusPageChecked = false;

/**
 * Découvre le domaine actif Anime-Sama via la page de statut officielle en cas de strike sans redirection
 * @returns {Promise<string|null>}
 */
async function discoverAnimeSamaDomainFromStatusPage() {
    if (_cloudStatusPageChecked) return null;
    _cloudStatusPageChecked = true;
    const res = await fetchPage('https://anime-sama.pw/');
    if (!res?.html) return null;
    const matches = res.html.matchAll(/https?:\/\/(?:www\.)?(anime-sama\.[a-z]{2,10})\b/gi);
    for (const m of matches) {
        const candidate = m[1].toLowerCase();
        if (candidate !== 'anime-sama.pw') return candidate;
    }
    return null;
}

/**
 * Scrape une URL via les adaptateurs existants avec support des redirections de domaine
 * @param {string} rawUrl 
 * @param {boolean} [isScan=false]
 * @param {Record<string, string>} [activeDomains={}]
 * @returns {Promise<{ text: string, image?: string|null, resolvedUrl?: string }|null>}
 */
async function scrapeUrl(rawUrl, isScan = false, activeDomains = {}) {
    const isScanTarget = isScan || rawUrl.includes('/scan/');
    const origUrlObj = new URL(rawUrl);
    const optimizedUrl = applyActiveDomain(rawUrl, activeDomains);

    let fetched = await fetchPage(optimizedUrl);
    if (!fetched && optimizedUrl !== rawUrl) {
        fetched = await fetchPage(rawUrl);
    }

    // Repli page de statut en cas de strike sec Anime-Sama
    if (!fetched && rawUrl.includes('anime-sama')) {
        const discovered = await discoverAnimeSamaDomainFromStatusPage();
        if (discovered) {
            activeDomains['anime-sama'] = discovered;
            const retryUrl = new URL(rawUrl);
            retryUrl.hostname = discovered;
            fetched = await fetchPage(retryUrl.href);
        }
    }

    if (!fetched) return null;

    let { html, finalUrl: effectiveUrl } = fetched;

    // En cas de redirection vers la racine (ex: anime-sama.to/catalogue/xxx -> anime-sama.tv/), réinjecter le pathname
    if (rawUrl.includes('anime-sama')) {
        const effUrlObj = new URL(effectiveUrl);
        if ((effUrlObj.pathname === '/' || effUrlObj.pathname === '') && origUrlObj.pathname.length > 1) {
            effUrlObj.pathname = origUrlObj.pathname;
            effUrlObj.search = origUrlObj.search;
            const redirectedFetched = await fetchPage(effUrlObj.href, effectiveUrl);
            if (redirectedFetched) {
                html = redirectedFetched.html;
                effectiveUrl = redirectedFetched.finalUrl;
            }
        }

        const finalHost = new URL(effectiveUrl).hostname.toLowerCase();
        if (finalHost.includes('anime-sama') && finalHost !== 'anime-sama.pw') {
            activeDomains['anime-sama'] = finalHost;
        }
    }

    if (effectiveUrl.includes('anime-sama')) {
        let res = parseAnimeSama(html);
        let epText = typeof res === 'string' ? res : res?.text;
        let coverImg = typeof res === 'object' && res?.image ? res.image : null;

        const epScriptMatch = html.match(/<script[^>]+src=['"]([^'"]*episodes\.js[^'"]*)['"]/i) ||
                             html.match(/src=['"]([^'"]*episodes\.js(?:\?[^'"]*)?)['"]/i);
        if (epScriptMatch) {
            try {
                const epUrl = new URL(epScriptMatch[1], effectiveUrl).href;
                const epFetched = await fetchPage(epUrl, effectiveUrl);
                if (epFetched?.html) {
                    const maxEpCount = extractEpsMaxEpisode(epFetched.html);
                    if (maxEpCount > 0) {
                        const curNum = extractEpisodeNumber(epText);
                        if (maxEpCount > curNum) {
                            const epType = isScanTarget ? "Chapitre" : "Épisode";
                            epText = `${epType} ${maxEpCount}`;
                        }
                    }
                }
            } catch (e) {
                // Ignorer
            }
        }

        // Si page catalogue pure, suivre les liens de saisons (privilégier scans si demandé)
        if (!effectiveUrl.includes('/saison') && !effectiveUrl.includes('/scan/')) {
            const foundSeasons = extractAnimeSamaSeasonUrls(html, effectiveUrl, isScanTarget);
            for (const subUrl of foundSeasons) {
                const subScraped = await scrapeUrl(subUrl, isScanTarget, activeDomains);
                if (subScraped && subScraped.text && extractEpisodeNumber(subScraped.text) > 0) {
                    return {
                        text: subScraped.text,
                        image: coverImg || subScraped.image,
                        resolvedUrl: subScraped.resolvedUrl || effectiveUrl
                    };
                }
            }
        }

        if (epText) {
            return { text: epText, image: coverImg, resolvedUrl: effectiveUrl };
        }
        return res ? (typeof res === 'string' ? { text: res, resolvedUrl: effectiveUrl } : { ...res, resolvedUrl: effectiveUrl }) : null;
    }

    if (effectiveUrl.includes('webtoons.com')) {
        const res = parseWebtoons(html);
        return typeof res === 'string' ? { text: res } : res;
    }

    if (effectiveUrl.includes('mangago.me')) {
        const res = parseMangago(html);
        return typeof res === 'string' ? { text: res } : res;
    }

    return null;
}

async function run() {
    console.log("Récupération du Gist...");
    const res = await fetch(`${GITHUB_API_URL}/${GIST_ID}`, {
        headers: {
            'Authorization': `Bearer ${GIST_TOKEN}`,
            'Accept': 'application/vnd.github+json',
            'X-GitHub-Api-Version': '2022-11-28'
        }
    });

    if (!res.ok) {
        console.error(`Erreur HTTP Gist: ${res.status}`);
        process.exit(1);
    }

    const gist = await res.json();
    const fileObj = gist?.files?.[GIST_FILENAME];
    if (!fileObj || !fileObj.content) {
        console.log("Fichier suivi.json vide ou absent.");
        process.exit(0);
    }

    const parsed = JSON.parse(fileObj.content);
    const items = parsed.items || parsed.mangas || parsed || {};
    const activeDomains = (parsed._activeDomains && typeof parsed._activeDomains === 'object') ? { ...parsed._activeDomains } : {};
    const initialDomainsSnapshot = JSON.stringify(activeDomains);
    const entries = Object.entries(items);

    if (entries.length === 0) {
        console.log("Aucun manga à scraper dans le Gist.");
        process.exit(0);
    }

    console.log(`Analyse de ${entries.length} séries en cours...`);
    let hasChanges = false;
    const newReleases = [];

    for (const [key, item] of entries) {
        const targetUrl = item.url || key;
        if (!targetUrl || !targetUrl.startsWith('http')) continue;

        const isScan = item.category === 'SCANS' || /scan/i.test(item.title || '') || /scan/i.test(targetUrl);
        let scraped = null;
        try {
            scraped = await scrapeUrl(targetUrl, isScan, activeDomains);
        } catch (scrapeErr) {
            // Isolation par série : une erreur sur un site ne doit pas interrompre la routine complète
            console.error(`Erreur de scraping (${item.title || key}):`, scrapeErr?.message || scrapeErr);
            continue;
        }
        if (!scraped || !scraped.text) continue;

        // Mise à jour de l'URL active si le domaine a migré (ex: .to -> .tv)
        if (scraped.resolvedUrl && scraped.resolvedUrl !== item.url) {
            item.url = scraped.resolvedUrl;
            hasChanges = true;
        }

        const currentLatestNum = extractEpisodeNumber(item.latestState);
        const newLatestNum = extractEpisodeNumber(scraped.text);

        if (newLatestNum > currentLatestNum) {
            console.log(`Nouveauté détectée sur ${item.title || key} : ${scraped.text} (précédent: ${item.latestState})`);
            item.latestState = scraped.text;
            item.isNew = true;
            if (scraped.image && !item.image) {
                item.image = scraped.image;
            }
            item.updatedAt = Date.now();
            hasChanges = true;
            newReleases.push({
                title: item.title || key,
                state: scraped.text,
                url: item.url || targetUrl
            });
        }
    }

    if (JSON.stringify(activeDomains) !== initialDomainsSnapshot) {
        hasChanges = true;
    }

    // Toujours enregistrer le passage du robot cloud et les éventuelles nouveautés
    console.log("Enregistrement du passage cloud et synchronisation Gist...");
    const payload = {
        version: 1,
        updatedAt: hasChanges ? Date.now() : (parsed.updatedAt || Date.now()),
        lastCloudCheckAt: Date.now(),
        _pushSubscription: parsed._pushSubscription || null,
        _activeDomains: Object.keys(activeDomains).length > 0 ? activeDomains : undefined,
        items: items
    };

    const patchRes = await fetch(`${GITHUB_API_URL}/${GIST_ID}`, {
        method: 'PATCH',
        headers: {
            'Authorization': `Bearer ${GIST_TOKEN}`,
            'Accept': 'application/vnd.github+json',
            'Content-Type': 'application/json',
            'X-GitHub-Api-Version': '2022-11-28'
        },
        body: JSON.stringify({
            files: {
                [GIST_FILENAME]: {
                    content: JSON.stringify(payload, null, 2)
                }
            }
        })
    });

    if (patchRes.ok) {
        console.log("Gist mis à jour avec succès.");

        // Envoi des notifications Web Push sur le smartphone si nouveautés détectées
        if (newReleases.length > 0 && parsed._pushSubscription && VAPID_PRIVATE_KEY) {
            console.log(`Envoi de ${newReleases.length} notification(s) Web Push vers votre smartphone...`);
            for (const rel of newReleases) {
                try {
                    await webpush.sendNotification(
                        parsed._pushSubscription,
                        JSON.stringify({
                            title: `Nouveau scan / anime !`,
                            body: `${rel.title} — ${rel.state}`,
                            url: rel.url,
                            mangaTitle: rel.title
                        })
                    );
                    console.log(`Notification envoyée avec succès pour : ${rel.title}`);
                } catch (pushErr) {
                    console.error(`Erreur notification (${rel.title}):`, pushErr.message);
                    if (pushErr.statusCode === 410 || pushErr.statusCode === 404) {
                        console.log("Abonnement Web Push expiré ou révoqué par le terminal.");
                    }
                }
            }
        }
    } else {
        console.error("Échec de la mise à jour du Gist:", patchRes.status);
    }
}

run().catch((e) => {
    console.error("Erreur fatale scraper cloud:", e);
    process.exit(1);
});
